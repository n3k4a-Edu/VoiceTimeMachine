/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { setPlayback } from "./playback";
import { createStretcher, PIECE_FRAMES } from "./stretch";
import type { ReplayMeta } from "./types";

const SAMPLE_RATE = 48000;
const FADE_S = 0.012;
const GAIN_SMOOTHING_S = 0.03;
// Audio is prepared for playing in blocks of this length, this many ahead
const BLOCK_S = 5;
const BLOCKS_AHEAD = 3;
const FILL_MS = 1000;
// Closer to the end than this counts as the end
const END_S = 0.05;
// Time to prepare the first block. One that starts late would still sound while the next one begins
const LEAD_S = 0.05;

export interface LoadedReplay {
    meta: ReplayMeta;
    mix: Int16Array;
    you: Int16Array | null;
}

export interface Engine {
    duration: number;
    readonly playing: boolean;
    now(): number;
    play(from?: number): void;
    pause(): void;
    seek(seconds: number): void;
    setGains(others: number, you: number): void;
    // Voices keep their pitch
    setSpeed(speed: number): void;
    dispose(): void;
}

// The mix contains your own voice, so "Others" is the mix minus your track. That keeps disk usage at two files per replay.
// Browsers play audio as 32-bit samples, which takes over a gigabyte for an hour, so only the next few seconds are converted
export function createEngine({ meta, mix, you }: LoadedReplay): Engine {
    const context = new AudioContext({ sampleRate: SAMPLE_RATE });
    const duration = mix.length / SAMPLE_RATE;

    const othersGain = context.createGain();
    const youGain = context.createGain();
    othersGain.connect(context.destination);
    youGain.connect(context.destination);

    const createBlock = (frames: number, valueAt: (i: number) => number) => {
        const buffer = context.createBuffer(1, frames, SAMPLE_RATE);
        const data = buffer.getChannelData(0);
        for (let i = 0; i < frames; i++) data[i] = valueAt(i) / 32768;
        return buffer;
    };
    const othersAt = you ? (i: number) => mix[i] - Math.round((you[i] ?? 0) * meta.micGain) : (i: number) => mix[i];
    const youAt = (i: number) => you?.[i] ?? 0;

    interface Run {
        sources: Set<AudioBufferSourceNode>;
        fades: GainNode[];
        timer: ReturnType<typeof setInterval>;
    }
    let run: Run | null = null;
    let lastOthers = 1;
    let lastYou = 1;
    let startedAt = 0;
    let offset = 0;
    let playing = false;
    let speed = 1;

    // Short fades avoid clicks when solo playback jumps between turns
    const stopRun = () => {
        if (!run) return;
        const { sources, fades, timer } = run;
        run = null;
        clearInterval(timer);
        const t = context.currentTime;
        for (const fade of fades) {
            fade.gain.cancelScheduledValues(t);
            fade.gain.setValueAtTime(fade.gain.value, t);
            fade.gain.linearRampToValueAtTime(0, t + FADE_S);
        }
        for (const source of sources) {
            source.onended = () => {
                source.disconnect();
                sources.delete(source);
                if (!sources.size) fades.forEach(fade => fade.disconnect());
            };
            try { source.stop(t + FADE_S); } catch { }
        }
    };

    const now = () => playing ? Math.min(offset + Math.max(0, context.currentTime - startedAt) * speed, duration) : offset;

    const pause = () => {
        offset = now();
        stopRun();
        setPlayback(context, false);
        playing = false;
    };

    const finish = () => {
        pause();
        offset = duration;
    };

    const play = (from = now()) => {
        if (from >= duration - END_S) from = 0;
        stopRun();
        context.resume();
        // Blocks only join without a click when each starts exactly on a sample
        startedAt = Math.ceil((context.currentTime + LEAD_S) * SAMPLE_RATE) / SAMPLE_RATE;
        offset = from;

        const tracks = [{ gain: othersGain, sampleAt: othersAt }, ...you ? [{ gain: youGain, sampleAt: youAt }] : []].map(({ gain, sampleAt }) => {
            const fade = context.createGain();
            fade.gain.setValueAtTime(0, startedAt);
            fade.gain.linearRampToValueAtTime(1, startedAt + FADE_S);
            fade.connect(gain);
            return { fade, sampleAt };
        });
        const first = Math.floor(from * SAMPLE_RATE);
        const total = Math.ceil((mix.length - first) / speed);
        const nextPiece = speed === 1 ? null : createStretcher(mix, first, speed);
        // Counts what is played, which is less than what is in the recording when it plays faster
        let next = 0;
        const fill = () => {
            const wanted = (context.currentTime - startedAt + BLOCKS_AHEAD * BLOCK_S) * SAMPLE_RATE;
            while (next < total && next < wanted) {
                const frames = Math.min(BLOCK_S * SAMPLE_RATE, total - next);
                const isLast = next + frames === total;
                const start = first + next;
                const pieces = nextPiece && Array.from({ length: Math.ceil(frames / PIECE_FRAMES) }, nextPiece);
                for (const { fade, sampleAt } of tracks) {
                    const source = context.createBufferSource();
                    source.buffer = createBlock(frames, pieces ? i => {
                        const { from, to } = pieces[Math.floor(i / PIECE_FRAMES)];
                        const at = i % PIECE_FRAMES;
                        return ((sampleAt(from + at) || 0) * (PIECE_FRAMES - at) + (sampleAt(to + at) || 0) * at) / PIECE_FRAMES;
                    } : i => sampleAt(start + i));
                    source.connect(fade);
                    current.sources.add(source);
                    source.onended = () => {
                        source.disconnect();
                        current.sources.delete(source);
                        // Not left to the drawing below, which stops while Discord is minimized
                        if (isLast && run === current) finish();
                    };
                    source.start(startedAt + next / SAMPLE_RATE);
                }
                next += frames;
            }
        };
        const current: Run = { sources: new Set(), fades: tracks.map(({ fade }) => fade), timer: setInterval(fill, FILL_MS) };
        run = current;
        fill();
        // Tell the recorder, otherwise this playback ends up inside the next replay
        setPlayback(context, true);
        playing = true;
    };

    return {
        duration,
        get playing() { return playing; },
        now,
        play,
        pause,
        seek(seconds) {
            const target = Math.min(Math.max(seconds, 0), duration);
            // Playing from the very end would start over
            if (playing && target >= duration - END_S) finish();
            else if (playing) play(target);
            else offset = target;
        },
        setSpeed(value) {
            if (value === speed) return;
            const position = now();
            speed = value;
            if (playing) play(position);
        },
        setGains(othersValue, youValue) {
            // Called every frame, so only schedule a ramp when the target actually changes
            const t = context.currentTime;
            if (othersValue !== lastOthers) othersGain.gain.setTargetAtTime(othersValue, t, GAIN_SMOOTHING_S);
            if (youValue !== lastYou) youGain.gain.setTargetAtTime(youValue, t, GAIN_SMOOTHING_S);
            lastOthers = othersValue;
            lastYou = youValue;
        },
        dispose() {
            pause();
            context.close().catch(() => { });
        }
    };
}
