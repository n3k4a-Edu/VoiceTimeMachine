/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Turns finished automatic saves into small Opus files, slowly and in the background

import { Logger } from "@utils/Logger";

import { Native } from "./ipc";
import { createLoudness, encodeOpus, measureOpus } from "./opus";
import type { AudioTrack, CompressJob } from "./types";

const logger = new Logger("VoiceTimeMachine");

const CHECK_MS = 5 * 60_000;
const FIRST_CHECK_MS = 60_000;
const BITRATE = 64_000;
// Pause after every 10 seconds of audio, so a game keeps the processor
const REST_MS = 250;
// Seconds quieter than this are close to silence, where Opus may change the level freely
const QUIET = 0.003;
const MAX_LEVEL_CHANGE = 2;
const MAX_CHANGED_SECONDS = 0.02;

let timer: ReturnType<typeof setTimeout> | null = null;
let generation = 0;
// Kept as WAV until Discord restarts, so a file that cannot be compressed is not tried over and over
const failed: string[] = [];

const rest = () => new Promise<void>(r => setTimeout(r, REST_MS));

export function isSameAudio(before: number[], after: number[]) {
    if (before.length !== after.length) return false;
    const changed = before.filter((level, i) => {
        const [low, high] = [Math.min(level, after[i]), Math.max(level, after[i])];
        return high > QUIET && high > low * MAX_LEVEL_CHANGE;
    }).length;
    return changed <= Math.max(1, before.length * MAX_CHANGED_SECONDS);
}

async function compressTrack({ id, frames }: CompressJob, track: AudioTrack, isCancelled: () => boolean) {
    const loudness = createLoudness(frames);
    const file = await encodeOpus(async (offset, count) => {
        if (isCancelled()) throw new Error("Stopped");
        const bytes = await Native.readTrack(id, track, offset, count);
        const samples = new Int16Array(bytes.slice().buffer);
        loudness.add(offset, samples, 1 / 32768);
        return samples;
    }, frames, BITRATE, rest);

    const result = await measureOpus(file);
    if (result.frames !== frames || !isSameAudio(loudness.levels(), result.levels)) throw new Error(`The compressed ${track} track does not match the recording`);
    return file;
}

async function compress(job: CompressJob, isCancelled: () => boolean) {
    const tracks: Partial<Record<AudioTrack, Uint8Array>> = {};
    for (const track of job.hasYou ? ["mix", "others", "you"] as const : ["mix"] as const) tracks[track] = await compressTrack(job, track, isCancelled);
    if (!isCancelled()) await Native.storeCompressed(job, tracks);
}

async function check(current: number) {
    const isCancelled = () => current !== generation;
    for (let job: CompressJob | null; !isCancelled() && (job = await Native.nextToCompress(failed));) {
        try {
            await compress(job, isCancelled);
        } catch (e) {
            if (isCancelled()) return;
            failed.push(job.id);
            logger.error(`Could not compress ${job.id}, it stays a WAV file`, e);
        }
    }
}

export function startCompressing() {
    const current = ++generation;
    const schedule = (delay: number) => {
        timer = setTimeout(async () => {
            await check(current).catch(e => logger.error("Could not look for recordings to compress", e));
            if (current === generation) schedule(CHECK_MS);
        }, delay);
    };
    schedule(FIRST_CHECK_MS);
}

export function stopCompressing() {
    generation++;
    if (timer) clearTimeout(timer);
    timer = null;
}
