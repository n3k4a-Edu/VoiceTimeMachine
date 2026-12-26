/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Reads a microphone with the time each piece was heard at. The time it arrives here says little,
// since a busy Discord gets several pieces at once. Renderer only

const SAMPLE_RATE = 48000;
// 10 ms each, so nothing is lost while Discord is busy for up to 10 seconds
const QUEUE_PIECES = 1000;
// A larger difference between the audio and the clock is a real gap
const MAX_CLOCK_GAP_MS = 40;
// Audio that arrives later than this waited for a busy Discord
const LATE_MS = 200;
// Time for Discord to learn what happened meanwhile, such as muting
const CATCH_UP_MS = 100;

type OnAudio = (startMs: number, samples: Float32Array, isLate: boolean) => void;

declare const MediaStreamTrackProcessor: new (options: { track: MediaStreamTrack; maxBufferSize: number; }) => { readable: ReadableStream<AudioData>; };

function resample(input: Float32Array, rate: number) {
    if (rate === SAMPLE_RATE) return input;
    const output = new Float32Array(Math.round(input.length * SAMPLE_RATE / rate));
    for (let i = 0; i < output.length; i++) {
        const position = i * rate / SAMPLE_RATE;
        const index = Math.floor(position);
        const next = input[Math.min(index + 1, input.length - 1)];
        output[i] = input[index] + (next - input[index]) * (position - index);
    }
    return output;
}

export function readMicrophone(track: MediaStreamTrack, onAudio: OnAudio) {
    const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: QUEUE_PIECES }).readable.getReader();
    let nextMs = 0;
    let wasLate = false;

    (async () => {
        for (let piece = await reader.read(); !piece.done; piece = await reader.read()) {
            const { timestamp, numberOfFrames, sampleRate } = piece.value;
            const input = new Float32Array(numberOfFrames);
            piece.value.copyTo(input, { planeIndex: 0, format: "f32-planar" });
            piece.value.close();

            // Timestamps are on the clock of performance.now(), which does not follow changes of the system clock
            const heardMs = timestamp / 1000 + Date.now() - performance.now();
            const isLate = performance.now() - timestamp / 1000 > LATE_MS;
            if (isLate && !wasLate) await new Promise(r => setTimeout(r, CATCH_UP_MS));
            wasLate = isLate;

            const startMs = Math.abs(heardMs - nextMs) > MAX_CLOCK_GAP_MS ? heardMs : nextMs;
            const samples = resample(input, sampleRate);
            nextMs = startMs + samples.length * 1000 / SAMPLE_RATE;
            onAudio(startMs, samples, isLate);
        }
    })().catch(() => { });

    return () => void reader.cancel().catch(() => { });
}
