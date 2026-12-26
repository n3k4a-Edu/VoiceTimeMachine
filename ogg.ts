/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A minimal Ogg Opus reader and writer for one mono track that is fully in memory

const SAMPLE_RATE = 48000;
const PACKETS_PER_PAGE = 16;
const FLAG_CONTINUED = 1;
const FLAG_FIRST = 2;
const FLAG_LAST = 4;
const SERIAL = 1;

export interface OpusTrack {
    // Samples the decoder produces before the real audio starts
    preSkip: number;
    // Length of the real audio
    frames: number;
    packets: Uint8Array[];
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
    let value = i << 24;
    for (let bit = 0; bit < 8; bit++) value = value & 0x80000000 ? value << 1 ^ 0x04C11DB7 : value << 1;
    return value >>> 0;
});

function crc(bytes: Uint8Array) {
    let value = 0;
    for (const byte of bytes) value = value << 8 ^ CRC_TABLE[value >>> 24 ^ byte];
    return value >>> 0;
}

function encodePage(packets: Uint8Array[], sequence: number, granule: number, flags: number) {
    // A packet is cut into pieces of 255 bytes, and a shorter piece (even an empty one) ends it
    const lacing = packets.flatMap(packet => [...Array<number>(Math.floor(packet.length / 255)).fill(255), packet.length % 255]);
    if (lacing.length > 255) throw new Error("Too much audio for one Ogg page");

    const headerLength = 27 + lacing.length;
    const page = new Uint8Array(headerLength + packets.reduce((sum, packet) => sum + packet.length, 0));
    const view = new DataView(page.buffer);
    page.set(new TextEncoder().encode("OggS"));
    page[5] = flags;
    view.setBigInt64(6, BigInt(granule), true);
    view.setUint32(14, SERIAL, true);
    view.setUint32(18, sequence, true);
    page[26] = lacing.length;
    page.set(lacing, 27);
    let offset = headerLength;
    for (const packet of packets) {
        page.set(packet, offset);
        offset += packet.length;
    }
    view.setUint32(22, crc(page), true);
    return page;
}

function opusHead(preSkip: number) {
    const head = new Uint8Array(19);
    const view = new DataView(head.buffer);
    head.set(new TextEncoder().encode("OpusHead"));
    head[8] = 1;
    head[9] = 1;
    view.setUint16(10, preSkip, true);
    view.setUint32(12, SAMPLE_RATE, true);
    return head;
}

function opusTags() {
    const vendor = new TextEncoder().encode("VoiceTimeMachine");
    const tags = new Uint8Array(16 + vendor.length);
    tags.set(new TextEncoder().encode("OpusTags"));
    new DataView(tags.buffer).setUint32(8, vendor.length, true);
    tags.set(vendor, 12);
    return tags;
}

export function writeOgg({ preSkip, frames, packets }: OpusTrack, packetFrames: number) {
    const pages = [encodePage([opusHead(preSkip)], 0, 0, FLAG_FIRST), encodePage([opusTags()], 1, 0, 0)];
    for (let i = 0; i < packets.length; i += PACKETS_PER_PAGE) {
        const end = Math.min(packets.length, i + PACKETS_PER_PAGE);
        const isLast = end === packets.length;
        // The last position tells players where the audio really ends, since packets have a fixed length
        const granule = isLast ? preSkip + frames : end * packetFrames;
        pages.push(encodePage(packets.slice(i, end), pages.length, granule, isLast ? FLAG_LAST : 0));
    }
    const file = new Uint8Array(pages.reduce((sum, page) => sum + page.length, 0));
    let offset = 0;
    for (const page of pages) {
        file.set(page, offset);
        offset += page.length;
    }
    return file;
}

// Throws on anything damaged or cut off, so a broken file is never mistaken for a short one
export function readOgg(file: Uint8Array): OpusTrack {
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const packets: Uint8Array[] = [];
    let granule = 0;
    let sequence = 0;
    let isComplete = false;

    for (let offset = 0; offset < file.length; sequence++) {
        if (offset + 27 > file.length || view.getUint32(offset) !== 0x4F676753) throw new Error("The recording is damaged");
        const lacing = file.subarray(offset + 27, offset + 27 + file[offset + 26]);
        const bodyStart = offset + 27 + file[offset + 26];
        const end = bodyStart + lacing.reduce((sum, length) => sum + length, 0);
        if (end > file.length || view.getUint32(offset + 18, true) !== sequence || file[offset + 5] & FLAG_CONTINUED) throw new Error("The recording is damaged");

        const page = file.slice(offset, end);
        page.fill(0, 22, 26);
        if (crc(page) !== view.getUint32(offset + 22, true)) throw new Error("The recording is damaged");

        granule = Number(view.getBigInt64(offset + 6, true));
        isComplete = (file[offset + 5] & FLAG_LAST) !== 0;
        let start = bodyStart;
        let length = 0;
        for (const piece of lacing) {
            length += piece;
            if (piece === 255) continue;
            packets.push(file.subarray(start, start + length));
            start += length;
            length = 0;
        }
        offset = end;
    }

    if (!isComplete || packets.length < 3) throw new Error("The recording is cut off");
    const [head, , ...audio] = packets;
    const preSkip = new DataView(head.buffer, head.byteOffset).getUint16(10, true);
    return { preSkip, frames: granule - preSkip, packets: audio };
}
