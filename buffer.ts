/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Main process only: imported by native.ts and spool.ts, never by the renderer

import { existsSync } from "fs";
import { mkdir, open, readFile, rename, stat, writeFile } from "fs/promises";
import { join } from "path";

import type { Participant, ReplayConfig, ReplayEvent, ReplayMeta, Room } from "./types";

export const SAMPLE_RATE = 48000;
export const DATA_FOLDER = ".replay-data";
export const WAV_HEADER_SIZE = 44;
// Packets closer than this to the expected position are treated as contiguous, which hides timestamp jitter
const CONTIGUOUS_TOLERANCE_MS = 15;
const SILENCE_THRESHOLD = 48;
const SILENCE_PADDING_MS = 250;
// Output latency means the viewer's audio reaches the capture a little after play and keeps coming briefly after pause
const VIEWER_PAD_BEFORE_MS = 100;
const VIEWER_PAD_AFTER_MS = 400;
// Discord tells that somebody talks a little after their voice was already heard
const EXCLUDED_PAD_BEFORE_MS = 500;
// The newest sound may hold a voice that Discord has not told about yet, so it is not saved while somebody is left out
export const EXCLUDED_MARGIN_MS = 1500;
const EXCLUDED_PAD_AFTER_MS = 400;

export interface Chunk {
    startMs: number;
    pcm: Int16Array;
}

interface Range {
    start: number;
    end: number;
}

export interface OpenRange {
    start: number;
    end: number | null;
}

export interface BufferState {
    loopback: Chunk[];
    mic: Chunk[];
    events: ReplayEvent[];
    // Latest event per user and type that was trimmed from the buffer, so the state at the start of a replay is still known
    baseline: Map<string, ReplayEvent>;
    // When capture was running. Time between ranges was spent out of voice and is cut from saved replays
    recorded: OpenRange[];
    // When the replay viewer was playing. Its audio is in the loopback capture and gets silenced
    viewerPlayback: OpenRange[];
    // When somebody who must not be recorded was talking. Everyone else is silenced with them, as all voices are in one track
    excluded: OpenRange[];
    rooms: Room[];
}

export const createBufferState = (): BufferState => ({
    loopback: [], mic: [], events: [], baseline: new Map(), recorded: [], viewerPlayback: [], excluded: [], rooms: []
});

export const msToFrames = (ms: number) => Math.round(ms * SAMPLE_RATE / 1000);
export const framesToMs = (frames: number) => frames * 1000 / SAMPLE_RATE;
export const chunkEnd = (chunk: Chunk) => chunk.startMs + framesToMs(chunk.pcm.length);
// What an event is about. A newer one with the same key replaces it
export const eventKey = (event: ReplayEvent) => `${event.type}:${event.userId}${event.type === "activity" ? `:${event.applicationId}` : ""}`;
const closeRanges = (ranges: OpenRange[], end: number): Range[] =>
    ranges.map(r => ({ start: r.start, end: r.end ?? end })).filter(r => r.end > r.start);

function mergeRanges(ranges: OpenRange[]) {
    const merged: OpenRange[] = [];
    for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
        const last = merged[merged.length - 1];
        if (!last || last.end != null && range.start > last.end) merged.push({ ...range });
        else if (last.end != null) last.end = range.end == null ? null : Math.max(last.end, range.end);
    }
    return merged;
}

// Works out again when the people who must not be recorded talked. What was already silenced stays silent
export function updateExcluded(state: BufferState, userIds: string[], now: number) {
    const known = state.excluded.map(r => ({ start: r.start, end: r.end ?? now }));
    const talking = new Set<string>();
    const ranges: OpenRange[] = [];
    const wanted = new Set(userIds);
    const from = state.recorded[0]?.start ?? now;
    for (const event of [...state.baseline.values(), ...state.events]) {
        if (!wanted.has(event.userId)) continue;
        const isOn = event.type === "speaking" ? event.on : event.type === "voice" && !event.inChannel ? false : null;
        if (isOn == null || isOn === talking.has(event.userId)) continue;
        const t = Math.max(from, event.t);
        if (isOn) {
            if (!talking.size) ranges.push({ start: t - EXCLUDED_PAD_BEFORE_MS, end: null });
            talking.add(event.userId);
        } else {
            talking.delete(event.userId);
            if (!talking.size) ranges[ranges.length - 1].end = t + EXCLUDED_PAD_AFTER_MS;
        }
    }
    // An open range is worked out again above, and may have ended before now
    state.excluded = mergeRanges([...known.filter((r, i) => state.excluded[i].end != null || !wanted.size), ...ranges]);
}

// Takes the sound out of the buffer itself, so it never reaches a file
export function eraseExcluded({ loopback, excluded }: BufferState, now: number, since = -Infinity) {
    for (const range of excluded) {
        const end = range.end ?? now;
        if (end < since) continue;
        for (let i = loopback.length - 1; i >= 0; i--) {
            const chunk = loopback[i];
            if (chunkEnd(chunk) <= range.start) break;
            if (chunk.startMs < end) chunk.pcm.fill(0, Math.max(0, msToFrames(range.start - chunk.startMs)), Math.max(0, msToFrames(end - chunk.startMs)));
        }
    }
}

function trimChunks(chunks: Chunk[], cutoff: number) {
    let drop = 0;
    while (drop < chunks.length && chunkEnd(chunks[drop]) < cutoff) drop++;
    if (drop) chunks.splice(0, drop);
}

export function trimState(state: BufferState, cutoff: number) {
    trimChunks(state.loopback, cutoff);
    trimChunks(state.mic, cutoff);

    let drop = 0;
    while (drop < state.events.length && state.events[drop].t < cutoff) {
        state.baseline.set(eventKey(state.events[drop]), state.events[drop]);
        drop++;
    }
    if (drop) state.events.splice(0, drop);

    for (const key of ["recorded", "viewerPlayback", "excluded"] as const) {
        state[key] = state[key].filter(r => r.end == null || r.end >= cutoff);
        if (state[key][0] && state[key][0].start < cutoff) state[key][0].start = cutoff;
    }

    // Keep the room that was active at the cutoff so the oldest audio still has a name
    let lastBefore = -1;
    for (let i = 0; i < state.rooms.length && state.rooms[i].t < cutoff; i++) lastBefore = i;
    if (lastBefore > 0) state.rooms.splice(0, lastBefore);
}

export function bufferedMs(state: BufferState, end: number, maxMs: number) {
    return closeRanges(state.recorded, end)
        .reduce((sum, r) => sum + Math.max(0, Math.min(r.end, end) - Math.max(r.start, end - maxMs)), 0);
}

export function recordedMsBetween(state: BufferState, from: number, to: number) {
    return closeRanges(state.recorded, to)
        .reduce((sum, r) => sum + Math.max(0, Math.min(r.end, to) - Math.max(r.start, from)), 0);
}

export function lastRecordedEnd(state: BufferState) {
    const last = state.recorded[state.recorded.length - 1];
    return last ? last.end ?? Date.now() : 0;
}

// Places chunks on a timeline of the given length. Gaps become silence and slightly jittered chunks are laid back to back
function renderTrack(chunks: Chunk[], startMs: number, frames: number) {
    const track = new Int16Array(frames);
    let cursor = -Infinity;
    let cursorFrame = 0;

    for (const chunk of chunks) {
        let offset = Math.abs(chunk.startMs - cursor) <= CONTIGUOUS_TOLERANCE_MS
            ? cursorFrame
            : msToFrames(chunk.startMs - startMs);

        let source = chunk.pcm;
        if (offset < 0) {
            source = source.subarray(-offset);
            offset = 0;
        }
        if (offset < frames && source.length) {
            track.set(source.subarray(0, frames - offset), offset);
        }

        cursorFrame = offset + source.length;
        cursor = chunkEnd(chunk);
    }

    return track;
}

function mix(loopback: Int16Array, mic: Int16Array | null, micGain: number) {
    if (!mic || micGain === 0) return loopback;

    const out = new Int16Array(loopback.length);
    for (let i = 0; i < out.length; i++) {
        const value = loopback[i] + mic[i] * micGain;
        out[i] = value > 32767 ? 32767 : value < -32768 ? -32768 : value;
    }
    return out;
}

function silenceBounds(pcm: Int16Array): [number, number] | null {
    let first = 0;
    while (first < pcm.length && Math.abs(pcm[first]) < SILENCE_THRESHOLD) first++;
    if (first === pcm.length) return null;

    let last = pcm.length - 1;
    while (last > first && Math.abs(pcm[last]) < SILENCE_THRESHOLD) last--;

    const padding = msToFrames(SILENCE_PADDING_MS);
    return [Math.max(0, first - padding), Math.min(pcm.length, last + 1 + padding)];
}

// A crash halfway leaves the old file instead of half of a new one
export async function writeAtomic(file: string, data: string | Buffer) {
    await writeFile(`${file}.tmp`, data);
    await rename(`${file}.tmp`, file);
}

function wavHeader(dataSize: number) {
    const header = Buffer.alloc(WAV_HEADER_SIZE);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + dataSize, 4);
    header.write("WAVE", 8);
    header.write("fmt ", 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(SAMPLE_RATE, 24);
    header.writeUInt32LE(SAMPLE_RATE * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(dataSize, 40);
    return header;
}

export const encodeWav = (pcm: Int16Array) => Buffer.concat([wavHeader(pcm.length * 2), Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]);

function formatDate(date: Date) {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

const sanitize = (name: string) => name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "").replace(/\s+/g, " ").trim().slice(0, 120) || "Voice";

// "Server - Room", or "Server - Room + Other Room" when a replay spans several rooms
export function roomsLabel(rooms: { guildName: string; channelName: string; }[]) {
    if (!rooms.length) return "Voice";

    const names: string[] = [];
    let lastGuild: string | null = null;
    for (const room of rooms) {
        names.push(room.guildName && room.guildName !== lastGuild ? `${room.guildName} - ${room.channelName}` : room.channelName);
        lastGuild = room.guildName;
    }
    return names.length > 3 ? `${names[0]} + ${names.length - 1} more` : names.join(" + ");
}

// Replays are kept in a folder per day: ids look like "2026-12-24/<name>". Older replays have no day folder
const REPLAY_ID = /^(?:\d{4}-\d{2}-\d{2}\/)?[^/\\]+$/;

export function dayFolder(t: number) {
    const date = new Date(t);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function replayPaths(folder: string, id: string) {
    // Ids come from the renderer, so never let them point outside the replay folder
    const name = id.split("/").pop() ?? "";
    if (!REPLAY_ID.test(id) || !name || name.startsWith(".")) throw new Error("Invalid replay id");
    const data = join(folder, DATA_FOLDER, id);
    return {
        wav: join(folder, `${id}.wav`), data, meta: join(data, "meta.json"), you: join(data, "you.wav"),
        // What takes the place of the WAV files once the replay is compressed
        ogg: { mix: join(folder, `${id}.ogg`), others: join(data, "others.ogg"), you: join(data, "you.ogg") }
    };
}

export type ReplayPaths = ReturnType<typeof replayPaths>;

// While a replay is being compressed both files exist for a moment, and the WAV one is complete
export function audioFile({ wav, ogg }: ReplayPaths) {
    return [wav, ogg.mix].find(existsSync) ?? null;
}

// How much of the WAV file belongs to the replay
export async function replayFrames({ wav }: ReplayPaths, { frames }: ReplayMeta) {
    return Math.min(frames ?? Infinity, Math.floor(((await stat(wav)).size - WAV_HEADER_SIZE) / 2));
}

export const readMeta = async (paths: ReplayPaths): Promise<ReplayMeta> => JSON.parse(await readFile(paths.meta, "utf8"));

export interface SaveOptions {
    config: ReplayConfig;
    folder: string;
    participants: Map<string, Participant>;
    // Newest moment to save. Now while capturing, otherwise when capture stopped
    endMs: number;
    // Oldest moment to save. Automatic saving uses it so consecutive parts neither overlap nor leave a hole
    fromMs?: number;
    seconds?: number;
    recovered?: boolean;
    auto?: boolean;
    // An automatic replay still growing: the part is added to its end instead of becoming a new replay
    appendTo?: string;
    compressAfter?: number;
}

// "empty", "short" and "silent" mean there was nothing worth saving, anything else is a real failure
export type SaveOutput =
    | { ok: true; replayId: string; path: string; seconds: number; }
    | { ok: false; error: string; code?: "empty" | "short" | "silent"; };

export async function saveState(state: BufferState, { config, folder, participants, endMs, fromMs: windowStart = -Infinity, seconds, recovered, auto, appendTo, compressAfter }: SaveOptions): Promise<SaveOutput> {
    const ranges = closeRanges(state.recorded, endMs)
        .map(r => ({ start: Math.max(r.start, windowStart), end: Math.min(r.end, endMs) }))
        .filter(r => r.end > r.start);
    if (!ranges.length) return { ok: false, code: "empty", error: "Nothing has been recorded yet. Join a voice channel first." };

    // Walk back from the newest audio until the wanted length is collected. Time spent out of voice does not count
    // An automatic part has its own start, and may be longer than the buffer when a save was late
    const hasOwnStart = auto && !recovered || windowStart > 0;
    const wantedMs = hasOwnStart ? Infinity : Math.min(seconds ?? config.maxSeconds, config.maxSeconds) * 1000;
    const pieces: Range[] = [];
    let remaining = wantedMs;
    for (let i = ranges.length - 1; i >= 0 && remaining > 0; i--) {
        const take = Math.min(ranges[i].end - ranges[i].start, remaining);
        pieces.unshift({ start: ranges[i].end - take, end: ranges[i].end });
        remaining -= take;
    }

    const pieceFrames = pieces.map(p => msToFrames(p.end - p.start));
    const totalFrames = pieceFrames.reduce((a, b) => a + b, 0);
    if (totalFrames < SAMPLE_RATE / 2 && !appendTo) return { ok: false, code: "short", error: "Less than half a second is buffered." };

    const viewer = closeRanges(state.viewerPlayback, endMs)
        .map(r => ({ start: r.start - VIEWER_PAD_BEFORE_MS, end: r.end + VIEWER_PAD_AFTER_MS }));

    const excludedRanges = closeRanges(state.excluded, endMs);

    // Each recorded piece is rendered on its own and the pieces are laid end to end, which removes the time out of voice
    const loopback = new Int16Array(totalFrames);
    let mic: Int16Array | null = null;
    const offsets: number[] = [];
    let offset = 0;
    pieces.forEach((piece, i) => {
        offsets.push(offset);
        const inPiece = (chunk: Chunk) => chunkEnd(chunk) > piece.start && chunk.startMs < piece.end;

        const track = renderTrack(state.loopback.filter(inPiece), piece.start, pieceFrames[i]);
        for (const v of [...viewer, ...excludedRanges]) {
            const start = Math.max(v.start, piece.start);
            const end = Math.min(v.end, piece.end);
            if (end > start) track.fill(0, msToFrames(start - piece.start), msToFrames(end - piece.start));
        }
        loopback.set(track, offset);

        const micChunks = state.mic.filter(inPiece);
        if (micChunks.length) {
            mic ??= new Int16Array(totalFrames);
            mic.set(renderTrack(micChunks, piece.start, pieceFrames[i]), offset);
        }
        offset += pieceFrames[i];
    });

    // A growing replay has one mic volume, since your voice is later taken out of the whole mix with it
    const micGain = appendTo ? (await readMeta(replayPaths(folder, appendTo))).micGain : config.micVolume / 100;
    const mixed = mix(loopback, mic, micGain);

    // A growing automatic replay keeps its silences so its clock stays right, and keeps its tail for the next part.
    // Only the very start of a new one is trimmed
    let [from, to] = [0, mixed.length];
    if (config.trimSilence && !appendTo) {
        const bounds = silenceBounds(mixed);
        if (!bounds) return { ok: false, code: "silent", error: `The last ${Math.round(framesToMs(totalFrames) / 1000)} seconds were completely silent.` };
        [from, to] = auto ? [bounds[0], mixed.length] : bounds;
    }

    const fromMs = framesToMs(from);
    const durationMs = Math.round(framesToMs(to - from));
    // Maps a wall clock time onto the saved audio. Times out of voice snap to where the audio continues
    const toAudioMs = (t: number) => {
        for (let i = 0; i < pieces.length; i++) {
            if (t < pieces[i].start) return framesToMs(offsets[i]);
            if (t <= pieces[i].end) return framesToMs(offsets[i]) + t - pieces[i].start;
        }
        return framesToMs(totalFrames);
    };
    const place = (t: number) => Math.round(Math.min(durationMs, Math.max(0, toAudioMs(t) - fromMs)));
    const first = pieces[0].start;
    const last = pieces[pieces.length - 1].end;

    const stateAtStart = new Map(state.baseline);
    for (const event of state.events) {
        if (event.t > first) break;
        stateAtStart.set(eventKey(event), event);
    }
    // A part added to a growing replay continues its state, so it only needs what happened since the last part
    const metaEvents: ReplayEvent[] = appendTo
        ? state.events.filter(e => e.t > windowStart && e.t <= last).map(e => ({ ...e, t: place(e.t) }))
        : [
            ...[...stateAtStart.values()]// A soundboard play is a moment, not a state, so it never carries over to the start of a replay
            .filter(e => e.type === "voice" ? e.inChannel : "on" in e && e.on).map(e => ({ ...e, t: 0 })),
            ...state.events.filter(e => e.t > first && e.t <= last).map(e => ({ ...e, t: place(e.t) }))
        ];

    const roomAtStart = [...state.rooms].reverse().find(r => r.t <= first) ?? state.rooms[0];
    const rooms: Room[] = [];
    for (const room of [roomAtStart, ...state.rooms.filter(r => r.t > first && r.t <= last)]) {
        if (room && rooms[rooms.length - 1]?.channelId !== room.channelId) rooms.push({ ...room, t: rooms.length ? place(room.t) : 0 });
    }

    const placed = (silent: Range[]) => silent
        .flatMap(v => pieces.map(p => ({ start: Math.max(v.start, p.start), end: Math.min(v.end, p.end) })))
        .filter(r => r.end > r.start)
        .map(r => ({ start: place(r.start), end: place(r.end) }))
        .filter(r => r.end > r.start);
    const blanked = placed(viewer);
    const excluded = placed(excludedRanges);
    const gaps = pieces.slice(1).map((piece, i) => ({ t: place(piece.start), durationMs: Math.round(piece.start - pieces[i].end) }));

    const userIds = new Set(metaEvents.filter(e => e.type !== "moment").map(e => e.userId));
    if (mic) userIds.add(config.selfId);
    const partParticipants = [...userIds].map(id => participants.get(id) ?? { id, name: "Unknown user", username: id, avatar: null });
    const partGaps = gaps.filter(g => g.durationMs >= 1000 && g.t > 0 && g.t < durationMs);

    if (appendTo) {
        return appendPart(folder, appendTo, {
            mixed: mixed.subarray(from, to),
            mic: mic ? (mic as Int16Array).subarray(from, to) : null,
            durationMs,
            createdAt: last,
            events: metaEvents,
            rooms,
            blanked,
            excluded,
            gaps: partGaps,
            firstMs: first,
            participants: partParticipants
        });
    }

    const lastRoom = rooms[rooms.length - 1];
    const baseName = sanitize(`${recovered ? "Recovered - " : ""}${roomsLabel(rooms)} - ${formatDate(new Date(last))}`);
    const day = dayFolder(first);

    await mkdir(join(folder, DATA_FOLDER, day), { recursive: true });
    await mkdir(join(folder, day), { recursive: true });
    let replayId = `${day}/${baseName}`;
    for (let n = 2; existsSync(replayPaths(folder, replayId).wav) || existsSync(replayPaths(folder, replayId).data); n++) replayId = `${day}/${baseName} (${n})`;
    const paths = replayPaths(folder, replayId);

    const meta: ReplayMeta = {
        version: 1,
        id: replayId,
        guildName: lastRoom?.guildName ?? "",
        channelName: lastRoom?.channelName ?? "Voice",
        createdAt: last,
        startedAt: Math.round(first + fromMs),
        durationMs,
        frames: to - from,
        hasYou: mic != null,
        micGain,
        selfId: config.selfId,
        client: config.client,
        participants: partParticipants,
        events: metaEvents,
        blanked,
        excluded,
        rooms,
        // Capture restarts within a second (settings changes, quick reconnects) are not worth a marker,
        // and gaps at the very start or end only touch audio that silence trimming removed
        gaps: partGaps,
        recovered,
        auto,
        compressAfter
    };

    await writeFile(paths.wav, encodeWav(mixed.subarray(from, to)), { flag: "wx" });
    await mkdir(paths.data, { recursive: true });
    if (mic) await writeFile(paths.you, encodeWav((mic as Int16Array).subarray(from, to)));
    await writeAtomic(paths.meta, JSON.stringify(meta));

    return { ok: true, replayId, path: paths.wav, seconds: Math.round(durationMs / 1000) };
}

interface Part {
    mixed: Int16Array;
    mic: Int16Array | null;
    durationMs: number;
    createdAt: number;
    events: ReplayEvent[];
    rooms: Room[];
    blanked: Range[];
    excluded: Range[];
    gaps: { t: number; durationMs: number; }[];
    // Clock time the part's audio starts. Time since the replay's last audio has none, like time out of voice or Discord restarting
    firstMs: number;
    participants: Participant[];
}

// Writes PCM after the first `frames` samples. Whatever an attempt that failed left there is replaced, so nothing is saved twice.
// Your mic track can be new or too short, since you may talk for the first time partway, and then starts with silence
async function writeWavPart(path: string, frames: number, pcm: Int16Array) {
    const handle = await open(path, existsSync(path) ? "r+" : "w+");
    try {
        const start = WAV_HEADER_SIZE + frames * 2;
        await handle.truncate(start);
        await handle.write(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), 0, pcm.byteLength, start);
        await handle.write(wavHeader(frames * 2 + pcm.byteLength), 0, WAV_HEADER_SIZE, 0);
    } finally {
        await handle.close();
    }
}

// Adds a part to the end of a growing automatic replay: its audio after the audio, its events shifted by the length already there
async function appendPart(folder: string, id: string, part: Part): Promise<SaveOutput> {
    const paths = replayPaths(folder, id);
    const meta = await readMeta(paths);
    const offset = meta.durationMs;
    const frames = await replayFrames(paths, meta);
    // Clock time the replay's audio reached so far, before this part moves it on
    const previousEnd = meta.createdAt;
    const shift = <T extends { t: number; }>(item: T) => ({ ...item, t: item.t + offset });

    await writeWavPart(paths.wav, frames, part.mixed);
    if (part.mic || existsSync(paths.you)) await writeWavPart(paths.you, frames, part.mic ?? new Int16Array(part.mixed.length));
    meta.frames = frames + part.mixed.length;

    meta.durationMs += part.durationMs;
    meta.createdAt = part.createdAt;
    meta.hasYou ||= part.mic != null;
    meta.events.push(...part.events.map(shift));
    meta.rooms ??= [];
    for (const room of part.rooms) if (meta.rooms[meta.rooms.length - 1]?.channelId !== room.channelId) meta.rooms.push(shift(room));
    const lastRoom = meta.rooms[meta.rooms.length - 1];
    if (lastRoom) [meta.guildName, meta.channelName] = [lastRoom.guildName, lastRoom.channelName];
    meta.blanked = [...meta.blanked ?? [], ...part.blanked.map(r => ({ start: r.start + offset, end: r.end + offset }))];
    meta.excluded = [...meta.excluded ?? [], ...part.excluded.map(r => ({ start: r.start + offset, end: r.end + offset }))];
    meta.gaps = [
        ...meta.gaps ?? [],
        ...part.firstMs - previousEnd >= 1000 ? [{ t: offset, durationMs: Math.round(part.firstMs - previousEnd) }] : [],
        ...part.gaps.map(shift)
    ];
    for (const person of part.participants) {
        const known = meta.participants.findIndex(p => p.id === person.id);
        if (known < 0) meta.participants.push(person);
        else meta.participants[known] = person;
    }
    await writeAtomic(paths.meta, JSON.stringify(meta));
    return { ok: true, replayId: id, path: paths.wav, seconds: Math.round(meta.durationMs / 1000) };
}
