/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const SAMPLES_PER_MS = 48;
export const PEAK_MS = 50;
// Looking at every fourth sample finds the same peaks in a quarter of the time
const STRIDE = 4;
// Peaks per piece of work, so an hour of sound does not freeze Discord
const PIECE = 2000;

// The loudest moment of every 50 ms, from 0 to 255. Quiet voices are drawn larger than they are, as they are still worth finding
export async function loudness(pcm: Int16Array, signal: AbortSignal) {
    const size = PEAK_MS * SAMPLES_PER_MS;
    const peaks = new Uint8Array(Math.ceil(pcm.length / size));
    for (let i = 0; i < peaks.length; i++) {
        if (i % PIECE === 0 && i) await new Promise(resolve => setTimeout(resolve));
        signal.throwIfAborted();
        let peak = 0;
        for (let at = i * size, end = Math.min(at + size, pcm.length); at < end; at += STRIDE) {
            const value = Math.abs(pcm[at]);
            if (value > peak) peak = value;
        }
        peaks[i] = Math.round(Math.sqrt(peak / 32768) * 255);
    }
    return peaks;
}
