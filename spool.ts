/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Main process only. Mirrors the replay buffer to disk so it survives Discord crashing or closing

import { DATA_DIR } from "@main/utils/constants";
import { mkdir, readdir, readFile, rm, unlink } from "fs/promises";
import { uptime } from "os";
import { join } from "path";

import { BufferState, Chunk, chunkEnd, createBufferState, eventKey, EXCLUDED_MARGIN_MS, lastRecordedEnd, OpenRange, recordedMsBetween, roomsLabel, writeAtomic } from "./buffer";
import type { Participant, RecoveryInfo, ReplayConfig, ReplayEvent, Room } from "./types";

const SPOOL_DIR = join(DATA_DIR, "voiceTimeMachine", "spool");
// Each Discord run writes its own folder, so anything else in SPOOL_DIR belongs to a run that ended
const RUN_DIR = join(SPOOL_DIR, `${Date.now()}-${process.pid}`);
const MAX_RECOVERY_AGE_MS = 24 * 60 * 60 * 1000;

interface SpoolMeta {
    savedAt: number;
    config: ReplayConfig;
    recorded: OpenRange[];
    viewerPlayback: OpenRange[];
    // Missing in copies from before people could be left out
    excluded?: OpenRange[];
    rooms: Room[];
    baseline: ReplayEvent[];
    participants: Participant[];
    // Everything before this was already saved by automatic saving
    autoSavedUntil?: number;
}

interface Pending {
    loopback: Chunk[];
    mic: Chunk[];
    events: ReplayEvent[];
}

let pending: Pending = { loopback: [], mic: [], events: [] };
const segments: { file: string; newest: number; }[] = [];
let sequence = 0;
let flushChain = Promise.resolve();

export function spoolChunk(kind: "loopback" | "mic", chunk: Chunk) {
    pending[kind].push(chunk);
}

export function spoolEvents(events: ReplayEvent[]) {
    pending.events.push(...events);
}

// Segment layout: uint32 header length, JSON header, then the PCM of every chunk in header order
function encodeSegment({ loopback, mic, events }: Pending) {
    const header = Buffer.from(JSON.stringify({
        loopback: loopback.map(c => [c.startMs, c.pcm.length]),
        mic: mic.map(c => [c.startMs, c.pcm.length]),
        events
    }));
    const length = Buffer.alloc(4);
    length.writeUInt32LE(header.length);
    const pcm = [...loopback, ...mic].map(c => Buffer.from(c.pcm.buffer, c.pcm.byteOffset, c.pcm.byteLength));
    return Buffer.concat([length, header, ...pcm]);
}

function decodeSegment(data: Buffer) {
    const headerLength = data.readUInt32LE(0);
    const header: { loopback: [number, number][]; mic: [number, number][]; events: ReplayEvent[]; } = JSON.parse(data.toString("utf8", 4, 4 + headerLength));
    let offset = 4 + headerLength;

    const read = (list: [number, number][]) => list.map(([startMs, frames]) => {
        // Copy out, since the offset into the file is not guaranteed to be 2 byte aligned
        const pcm = new Int16Array(data.buffer.slice(data.byteOffset + offset, data.byteOffset + offset + frames * 2));
        offset += frames * 2;
        return { startMs, pcm };
    });

    return { loopback: read(header.loopback), mic: read(header.mic), events: header.events };
}

async function flushNow(state: BufferState, participants: Map<string, Participant>, config: ReplayConfig, autoSavedUntil: number, cutoff: number) {
    await mkdir(RUN_DIR, { recursive: true });

    const batch = pending;
    pending = { loopback: [], mic: [], events: [] };
    if (batch.loopback.length || batch.mic.length || batch.events.length) {
        const file = join(RUN_DIR, `segment-${String(sequence++).padStart(6, "0")}.bin`);
        await writeAtomic(file, encodeSegment(batch));
        const newest = Math.max(0, ...batch.loopback.map(chunkEnd), ...batch.mic.map(chunkEnd), ...batch.events.map(e => e.t));
        segments.push({ file, newest });
    }

    const meta: SpoolMeta = {
        savedAt: Date.now(),
        config,
        recorded: state.recorded,
        viewerPlayback: state.viewerPlayback,
        excluded: state.excluded,
        rooms: state.rooms,
        baseline: [...state.baseline.values()],
        participants: [...participants.values()],
        autoSavedUntil
    };
    await writeAtomic(join(RUN_DIR, "state.json"), JSON.stringify(meta));

    // Segments older than the buffer window can never be part of a replay again
    while (segments.length && segments[0].newest < cutoff - 5000) {
        await unlink(segments.shift()!.file).catch(() => { });
    }
}

export function flushSpool(state: BufferState, participants: Map<string, Participant>, config: ReplayConfig, autoSavedUntil: number, cutoff: number) {
    // Flushes never overlap, and a failed one only costs the audio of that interval
    flushChain = flushChain.then(() => flushNow(state, participants, config, autoSavedUntil, cutoff)).catch(() => { });
    return flushChain;
}

export async function clearSpool() {
    await flushChain;
    pending = { loopback: [], mic: [], events: [] };
    segments.length = 0;
    await rm(RUN_DIR, { recursive: true, force: true });
}

async function readSpoolMeta(dir: string): Promise<SpoolMeta | null> {
    try {
        return JSON.parse(await readFile(join(dir, "state.json"), "utf8"));
    } catch {
        return null;
    }
}

// Stable, PTB and Canary share this folder, and each of them names its own after its process
function isRunning(entry: string) {
    const [startedAt, pid] = entry.split("-").map(Number);
    // Windows gives the number of an ended process to another one, above all after a restart
    if (startedAt < Date.now() - uptime() * 1000) return false;
    try {
        return process.kill(pid, 0);
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === "EPERM";
    }
}

function rangesUpTo(ranges: OpenRange[], end: number) {
    return ranges.map(r => ({ start: r.start, end: r.end ?? end }));
}

// Finds the newest audio left behind by an earlier run. Old or empty leftovers are deleted, and others wait for their turn
export async function findRecovery(): Promise<{ dir: string; info: RecoveryInfo; } | null> {
    let entries: string[];
    try {
        entries = await readdir(SPOOL_DIR);
    } catch {
        return null;
    }

    let best: { dir: string; info: RecoveryInfo; } | null = null;
    for (const entry of entries) {
        const dir = join(SPOOL_DIR, entry);
        if (dir === RUN_DIR) continue;

        const meta = await readSpoolMeta(dir);
        const age = meta ? Date.now() - meta.savedAt : Infinity;
        if (isRunning(entry) && (!meta || age <= MAX_RECOVERY_AGE_MS)) continue;
        const state = { ...createBufferState(), recorded: meta ? rangesUpTo(meta.recorded, meta.savedAt) : [] };
        const end = lastRecordedEnd(state);
        // Only audio that automatic saving did not already save is worth recovering
        const from = meta?.autoSavedUntil || end - (meta?.config.maxSeconds ?? 0) * 1000;
        const seconds = meta ? recordedMsBetween(state, from, end) / 1000 : 0;

        if (!meta || age > MAX_RECOVERY_AGE_MS || seconds < 1) {
            await rm(dir, { recursive: true, force: true }).catch(() => { });
            continue;
        }

        const info = { seconds, label: roomsLabel(meta.rooms), closedAt: meta.savedAt };
        if (!best || info.closedAt > best.info.closedAt) best = { dir, info };
    }
    return best;
}

export async function loadRecovery(dir: string) {
    const meta = await readSpoolMeta(dir);
    if (!meta) throw new Error("The recovered audio is no longer available");

    const state = createBufferState();
    // The run ended without closing its ranges, so they end at the last time state was written
    // Somebody left out may have begun to talk right before it, without Discord telling yet
    state.recorded = rangesUpTo(meta.recorded, meta.savedAt - (meta.config.excludedUsers?.length ? EXCLUDED_MARGIN_MS : 0));
    state.viewerPlayback = rangesUpTo(meta.viewerPlayback, meta.savedAt);
    state.excluded = rangesUpTo(meta.excluded ?? [], meta.savedAt);
    state.rooms = meta.rooms;
    for (const event of meta.baseline) state.baseline.set(eventKey(event), event);

    const files = (await readdir(dir)).filter(f => f.startsWith("segment-") && f.endsWith(".bin")).sort();
    for (const file of files) {
        try {
            const segment = decodeSegment(await readFile(join(dir, file)));
            state.loopback.push(...segment.loopback);
            state.mic.push(...segment.mic);
            state.events.push(...segment.events);
        } catch {
            // A segment cut off by the crash is skipped, the rest of the audio is still usable
        }
    }
    state.events.sort((a, b) => a.t - b.t);

    return {
        state,
        config: meta.config,
        participants: new Map(meta.participants.map(p => [p.id, p])),
        endMs: lastRecordedEnd(state),
        autoSavedUntil: meta.autoSavedUntil ?? 0
    };
}

export async function deleteRecovery(dir: string) {
    await rm(dir, { recursive: true, force: true });
}

