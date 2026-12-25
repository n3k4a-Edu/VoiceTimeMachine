/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// A minimal WebM (Matroska) writer for one video and one Opus track that are already encoded and fully in memory

export interface MuxFrame {
    track: "video" | "audio";
    timestampMs: number;
    key: boolean;
    data: Uint8Array;
}

export interface MuxOptions {
    width: number;
    height: number;
    videoCodec: "V_VP8" | "V_VP9";
    opusHead: Uint8Array;
    // Opus encoder delay (pre-skip) in nanoseconds
    codecDelayNs: number;
    durationMs: number;
    frames: MuxFrame[];
}

const VIDEO_TRACK = 1;
const AUDIO_TRACK = 2;
// SimpleBlock timecodes are int16 milliseconds relative to their cluster
const MAX_CLUSTER_SPAN_MS = 30_000;

type Bytes = Uint8Array;
const text = new TextEncoder();

function concat(parts: Bytes[]) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

// Big-endian unsigned integer, using exactly `length` bytes when given
function uint(value: number, length?: number) {
    let n = length ?? 1;
    if (length == null) while (value >= 2 ** (8 * n)) n++;
    const out = new Uint8Array(n);
    for (let i = n - 1; i >= 0; i--) {
        out[i] = value % 256;
        value = Math.floor(value / 256);
    }
    return out;
}

function float64(value: number) {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setFloat64(0, value);
    return out;
}

// Element sizes are EBML variable length integers: a marker bit followed by the value
function size(value: number) {
    let length = 1;
    while (value >= 2 ** (7 * length) - 1) length++;
    const out = uint(value, length);
    out[0] |= 1 << (8 - length);
    return out;
}

// Element ids already include their marker bits
function element(id: number, ...children: Bytes[]) {
    const body = concat(children);
    return concat([uint(id), size(body.length), body]);
}

const uintElement = (id: number, value: number) => element(id, uint(value));
const stringElement = (id: number, value: string) => element(id, text.encode(value));

const ID = {
    EBML: 0x1A45DFA3, EBMLVersion: 0x4286, EBMLReadVersion: 0x42F7, EBMLMaxIDLength: 0x42F2, EBMLMaxSizeLength: 0x42F3,
    DocType: 0x4282, DocTypeVersion: 0x4287, DocTypeReadVersion: 0x4285,
    Segment: 0x18538067, SeekHead: 0x114D9B74, Seek: 0x4DBB, SeekID: 0x53AB, SeekPosition: 0x53AC,
    Info: 0x1549A966, TimecodeScale: 0x2AD7B1, Duration: 0x4489, MuxingApp: 0x4D80, WritingApp: 0x5741,
    Tracks: 0x1654AE6B, TrackEntry: 0xAE, TrackNumber: 0xD7, TrackUID: 0x73C5, TrackType: 0x83, FlagLacing: 0x9C,
    CodecID: 0x86, CodecPrivate: 0x63A2, CodecDelay: 0x56AA, SeekPreRoll: 0x56BB,
    Video: 0xE0, PixelWidth: 0xB0, PixelHeight: 0xBA, Audio: 0xE1, SamplingFrequency: 0xB5, Channels: 0x9F,
    Cluster: 0x1F43B675, Timecode: 0xE7, SimpleBlock: 0xA3,
    Cues: 0x1C53BB6B, CuePoint: 0xBB, CueTime: 0xB3, CueTrackPositions: 0xB7, CueTrack: 0xF7, CueClusterPosition: 0xF1
};

function simpleBlock(frame: MuxFrame, clusterStart: number) {
    const header = new Uint8Array(4);
    header[0] = 0x80 | (frame.track === "video" ? VIDEO_TRACK : AUDIO_TRACK);
    new DataView(header.buffer).setInt16(1, Math.round(frame.timestampMs - clusterStart));
    header[3] = frame.key ? 0x80 : 0;
    return element(ID.SimpleBlock, header, frame.data);
}

export function muxWebM({ width, height, videoCodec, opusHead, codecDelayNs, durationMs, frames }: MuxOptions): Blob {
    const header = element(ID.EBML,
        uintElement(ID.EBMLVersion, 1),
        uintElement(ID.EBMLReadVersion, 1),
        uintElement(ID.EBMLMaxIDLength, 4),
        uintElement(ID.EBMLMaxSizeLength, 8),
        stringElement(ID.DocType, "webm"),
        uintElement(ID.DocTypeVersion, 4),
        uintElement(ID.DocTypeReadVersion, 2)
    );

    const info = element(ID.Info,
        uintElement(ID.TimecodeScale, 1_000_000),
        element(ID.Duration, float64(durationMs)),
        stringElement(ID.MuxingApp, "VoiceTimeMachine"),
        stringElement(ID.WritingApp, "VoiceTimeMachine")
    );

    const tracks = element(ID.Tracks,
        element(ID.TrackEntry,
            uintElement(ID.TrackNumber, VIDEO_TRACK),
            uintElement(ID.TrackUID, VIDEO_TRACK),
            uintElement(ID.TrackType, 1),
            uintElement(ID.FlagLacing, 0),
            stringElement(ID.CodecID, videoCodec),
            element(ID.Video, uintElement(ID.PixelWidth, width), uintElement(ID.PixelHeight, height))
        ),
        element(ID.TrackEntry,
            uintElement(ID.TrackNumber, AUDIO_TRACK),
            uintElement(ID.TrackUID, AUDIO_TRACK),
            uintElement(ID.TrackType, 2),
            uintElement(ID.FlagLacing, 0),
            stringElement(ID.CodecID, "A_OPUS"),
            element(ID.CodecPrivate, opusHead),
            uintElement(ID.CodecDelay, Math.round(codecDelayNs)),
            uintElement(ID.SeekPreRoll, 80_000_000),
            element(ID.Audio, element(ID.SamplingFrequency, float64(48000)), uintElement(ID.Channels, 1))
        )
    );

    // A new cluster starts at every video keyframe, so each cue points at a cluster that can be decoded on its own
    const sorted = [...frames].sort((a, b) => a.timestampMs - b.timestampMs || (a.track === "video" ? -1 : 1));
    const clusters: { start: number; blocks: Bytes[]; cue: boolean; }[] = [];
    for (const frame of sorted) {
        let current = clusters[clusters.length - 1];
        const videoKey = frame.track === "video" && frame.key;
        if (!current || videoKey || frame.timestampMs - current.start > MAX_CLUSTER_SPAN_MS) {
            current = { start: Math.round(frame.timestampMs), blocks: [], cue: videoKey };
            clusters.push(current);
        }
        current.blocks.push(simpleBlock(frame, current.start));
    }
    const clusterBytes = clusters.map(c => element(ID.Cluster, uintElement(ID.Timecode, c.start), ...c.blocks));

    // Seek positions are written with a fixed width, so the SeekHead size is known before the positions are
    const seekEntry = (id: number, position: number) => element(ID.Seek, element(ID.SeekID, uint(id)), element(ID.SeekPosition, uint(position, 8)));
    const seekHeadLength = element(ID.SeekHead, seekEntry(ID.Info, 0), seekEntry(ID.Tracks, 0), seekEntry(ID.Cues, 0)).length;

    const infoPosition = seekHeadLength;
    const tracksPosition = infoPosition + info.length;
    let position = tracksPosition + tracks.length;
    const cuePoints: Bytes[] = [];
    clusters.forEach((cluster, i) => {
        if (cluster.cue) {
            cuePoints.push(element(ID.CuePoint,
                uintElement(ID.CueTime, cluster.start),
                element(ID.CueTrackPositions, uintElement(ID.CueTrack, VIDEO_TRACK), uintElement(ID.CueClusterPosition, position))
            ));
        }
        position += clusterBytes[i].length;
    });
    const cues = element(ID.Cues, ...cuePoints);
    const seekHead = element(ID.SeekHead, seekEntry(ID.Info, infoPosition), seekEntry(ID.Tracks, tracksPosition), seekEntry(ID.Cues, position));

    const segment = element(ID.Segment, seekHead, info, tracks, ...clusterBytes, cues);
    return new Blob([header, segment], { type: "video/webm" });
}
