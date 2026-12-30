/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Lane, padSegments, Segment, subtract } from "./timeline";
import type { ReplayMeta } from "./types";

const SAMPLES_PER_MS = 48;
const WINDOW = 50 * SAMPLES_PER_MS;
const STRIDE = 4;
const MIN_SPEECH_MS = 500;
// Pauses inside a turn are much quieter than the voice and would make it seem quieter than it is
const PAUSE_SHARE = 0.1;
const MIN_VOLUME = 20;
const MAX_VOLUME = 200;
const VOLUME_STEP = 5;
const WORK_MS = 12;
const OVERLAP_PAD_MS = 300;

interface Sound {
    meta: ReplayMeta;
    mix: Int16Array;
    you: Int16Array | null;
}

async function levelOf(segments: Segment[], sampleAt: (i: number) => number, length: number) {
    const powers: number[] = [];
    let workedSince = performance.now();
    for (const { start, end } of segments) {
        for (let at = Math.round(start * SAMPLES_PER_MS); at + WINDOW <= Math.min(length, end * SAMPLES_PER_MS); at += WINDOW) {
            let sum = 0;
            for (let i = at; i < at + WINDOW; i += STRIDE) sum += sampleAt(i) ** 2;
            powers.push(sum / (WINDOW / STRIDE));
        }
        if (performance.now() - workedSince > WORK_MS) {
            await new Promise(resolve => setTimeout(resolve));
            workedSince = performance.now();
        }
    }
    if (powers.length * WINDOW < MIN_SPEECH_MS * SAMPLES_PER_MS) return null;
    const average = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;
    const overall = average(powers);
    return overall > 0 ? Math.sqrt(average(powers.filter(p => p >= overall * PAUSE_SHARE))) : null;
}

// Volumes that make levels the same. The quietest person can only get twice as loud, so the others come down to meet them,
// but never so far that everything is hard to hear
export function evenVolumes(levels: Map<string, number>) {
    if (levels.size < 2) return {};
    const middle = Math.exp([...levels.values()].reduce((sum, level) => sum + Math.log(level), 0) / levels.size);
    const reachable = Math.min(...levels.values()) * MAX_VOLUME / 100;
    const target = Math.min(middle, Math.max(reachable, middle / 2));
    return Object.fromEntries([...levels].map(([id, level]) =>
        [id, Math.min(MAX_VOLUME, Math.max(MIN_VOLUME, Math.round(target / level * 100 / VOLUME_STEP) * VOLUME_STEP))]));
}

// Everybody but you is in one track, so a person's own level is only known from the moments they talk alone
export async function measureVoices({ meta, mix, you }: Sound, lanes: Lane[], extraSounds: Segment[]) {
    const levels = new Map<string, number>();
    const others = you ? (i: number) => mix[i] - Math.round((you[i] ?? 0) * meta.micGain) : (i: number) => mix[i];
    for (const lane of lanes) {
        if (!lane.speaking.length || lane.isSelf && !you) continue;
        const disturbing = lane.isSelf ? [] : [...lanes.filter(l => l !== lane && !l.isSelf).flatMap(l => l.speaking), ...lanes.flatMap(l => l.screenAudio), ...extraSounds];
        const alone = subtract(lane.speaking, padSegments(disturbing, OVERLAP_PAD_MS, OVERLAP_PAD_MS));
        const level = await levelOf(alone, lane.isSelf ? i => you![i] ?? 0 : others, mix.length);
        if (level) levels.set(lane.participant.id, level);
    }
    return levels;
}
