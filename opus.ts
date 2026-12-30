/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Turns PCM into Opus and back with the browser's codecs. Renderer only

import { readOgg, writeOgg } from "./ogg";

const SAMPLE_RATE = 48000;
const PACKET_MS = 60;
const PACKET_FRAMES = SAMPLE_RATE * PACKET_MS / 1000;
const READ_FRAMES = SAMPLE_RATE * 10;
// A decoder that starts in the middle needs a moment of audio before its output is right
const WARM_UP_PACKETS = 2;
const DECODERS = 6;
const QUEUE_LIMIT = 200;
const MAX_WAITING_BLOCKS = 1;
// Encoder delay when the encoder does not report its own
const DEFAULT_PRE_SKIP = 312;

export type ReadPcm = (offset: number, frames: number) => Promise<Int16Array>;

export async function encodeOpus(read: ReadPcm, frames: number, bitrate: number, rest: () => Promise<void>) {
    const packets: Uint8Array[] = [];
    let preSkip = DEFAULT_PRE_SKIP;
    let failure: unknown = null;

    const encoder = new AudioEncoder({
        output: (chunk, metadata) => {
            const description = metadata?.decoderConfig?.description;
            if (description) {
                const head = ArrayBuffer.isView(description) ? new DataView(description.buffer, description.byteOffset) : new DataView(description);
                preSkip = head.getUint16(10, true);
            }
            const packet = new Uint8Array(chunk.byteLength);
            chunk.copyTo(packet);
            packets.push(packet);
        },
        error: e => { failure = e; }
    });

    try {
        encoder.configure({ codec: "opus", sampleRate: SAMPLE_RATE, numberOfChannels: 1, bitrate, opus: { frameDuration: PACKET_MS * 1000 } } as AudioEncoderConfig);
        // The encoder delays the audio by preSkip, so silence at the end pushes the last samples out
        const total = Math.ceil((frames + PACKET_FRAMES) / PACKET_FRAMES) * PACKET_FRAMES;
        for (let offset = 0; offset < total && !failure; offset += READ_FRAMES) {
            const block = new Int16Array(Math.min(READ_FRAMES, total - offset));
            if (offset < frames) block.set(await read(offset, Math.min(block.length, frames - offset)));
            encoder.encode(new AudioData({ format: "s16", sampleRate: SAMPLE_RATE, numberOfFrames: block.length, numberOfChannels: 1, timestamp: offset / SAMPLE_RATE * 1_000_000, data: block }));
            while (encoder.encodeQueueSize > MAX_WAITING_BLOCKS && !failure) await new Promise(r => setTimeout(r, 5));
            await rest();
        }
        if (failure) throw failure;
        await encoder.flush();
        if (failure) throw failure;
    } finally {
        if (encoder.state !== "closed") encoder.close();
    }
    return writeOgg({ preSkip, frames, packets }, PACKET_FRAMES);
}

// Hands over the audio in pieces, in no fixed order, so checking a long recording does not need all of it in memory
async function decodePieces(file: Uint8Array, decoders: number, onPiece: (start: number, samples: Float32Array) => void) {
    const { preSkip, frames, packets } = readOgg(file);
    let decoded = 0;

    const decodePart = async (from: number, to: number) => {
        let failure: unknown = null;
        const decoder = new AudioDecoder({
            output: data => {
                const index = Math.round(data.timestamp / 1000 / PACKET_MS);
                if (index >= from) {
                    const samples = new Float32Array(data.numberOfFrames);
                    data.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
                    const start = index * PACKET_FRAMES - preSkip;
                    onPiece(Math.max(0, start), samples.subarray(Math.max(0, -start), Math.max(0, frames - start)));
                    decoded++;
                }
                data.close();
            },
            error: e => { failure = e; }
        });
        try {
            decoder.configure({ codec: "opus", sampleRate: SAMPLE_RATE, numberOfChannels: 1 });
            for (let i = Math.max(0, from - WARM_UP_PACKETS); i < to && !failure; i++) {
                decoder.decode(new EncodedAudioChunk({ type: "key", timestamp: i * PACKET_MS * 1000, data: packets[i] }));
                while (decoder.decodeQueueSize > QUEUE_LIMIT && !failure) await new Promise(r => decoder.addEventListener("dequeue", r, { once: true }));
            }
            if (failure) throw failure;
            await decoder.flush();
            if (failure) throw failure;
        } finally {
            if (decoder.state !== "closed") decoder.close();
        }
    };

    const size = Math.ceil(packets.length / decoders);
    await Promise.all(Array.from({ length: decoders }, (_, i) => [i * size, Math.min(packets.length, (i + 1) * size)])
        .filter(([from, to]) => to > from)
        .map(([from, to]) => decodePart(from, to)));
    if (decoded !== packets.length) throw new Error("The recording could not be read completely");
    return frames;
}

export async function decodeOpus(file: Uint8Array) {
    const pcm = new Int16Array(readOgg(file).frames);
    await decodePieces(file, DECODERS, (start, samples) => {
        for (let i = 0; i < samples.length; i++) {
            const value = samples[i] * 32768;
            pcm[start + i] = value > 32767 ? 32767 : value < -32768 ? -32768 : value;
        }
    });
    return pcm;
}

// Loudness of every second, which survives compression while damage, shifts and missing parts change it
export function createLoudness(frames: number) {
    const energy = new Float64Array(Math.ceil(frames / SAMPLE_RATE));
    return {
        add(start: number, samples: ArrayLike<number>, scale: number) {
            for (let i = 0; i < samples.length; i++) energy[Math.floor((start + i) / SAMPLE_RATE)] += (samples[i] * scale) ** 2;
        },
        levels: () => Array.from(energy, sum => Math.sqrt(sum / SAMPLE_RATE))
    };
}

export async function measureOpus(file: Uint8Array) {
    const { frames } = readOgg(file);
    const loudness = createLoudness(frames);
    await decodePieces(file, 1, (start, samples) => loudness.add(start, samples, 1));
    return { frames, levels: loudness.levels() };
}
