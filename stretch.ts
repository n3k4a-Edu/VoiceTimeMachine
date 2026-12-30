/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Plays speech faster without making it higher: it is put together from short overlapping pieces, each taken
// from where the sound continues the piece before it best

const PIECE = 960;
const SEARCH = 480;
// Comparing every few samples finds nearly the same place, and the second look finds the exact one
const COARSE = 8;

// One piece of output is `out[i] = from[i] fading into to[i]`, both positions in the recording
export interface Piece {
    from: number;
    to: number;
}

export function createStretcher(mix: Int16Array, start: number, speed: number) {
    let count = 0;
    // Where the last piece would simply go on
    let onward = start;

    const difference = (a: number, b: number, step: number, limit: number) => {
        let sum = 0;
        for (let i = 0; i < PIECE && sum < limit; i += step) sum += Math.abs((mix[a + i] ?? 0) - (mix[b + i] ?? 0));
        return sum;
    };
    const closest = (center: number, reach: number, step: number) => {
        let best = center;
        let least = difference(onward, center, step, Infinity);
        for (let distance = step; distance <= reach; distance += step) {
            for (const at of [center - distance, center + distance]) {
                if (at < 0) continue;
                const value = difference(onward, at, step, least);
                if (value < least) {
                    least = value;
                    best = at;
                }
            }
        }
        return best;
    };

    return (): Piece => {
        const wanted = Math.round(start + count++ * PIECE * speed);
        const to = closest(closest(wanted, SEARCH, COARSE), COARSE - 1, 1);
        const piece = { from: onward, to };
        onward = to + PIECE;
        return piece;
    };
}

export const PIECE_FRAMES = PIECE;
