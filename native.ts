/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { DATA_DIR } from "@main/utils/constants";
import { createHash } from "crypto";
import { app, BrowserWindow, dialog, globalShortcut, IpcMainInvokeEvent, Notification, shell } from "electron";
import addonBase64 from "file://voice_capture.node?base64";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { mkdir, writeFile } from "fs/promises";
import { join } from "path";

const SAMPLE_RATE = 48000;
const POLL_INTERVAL_MS = 250;
// Packets closer than this to the expected position are treated as contiguous, which hides timestamp jitter
const CONTIGUOUS_TOLERANCE_MS = 15;
const SILENCE_THRESHOLD = 48;
const SILENCE_PADDING_MS = 250;

// Unbroken audio. Silence is the gap between two runs
interface CaptureRun {
    startMs: number;
    samples: Int16Array;
}

interface CaptureAddon {
    open(pid: number): Promise<void>;
    drain(): { recording: boolean; error: string | null; runs: CaptureRun[]; };
    close(): void;
}

interface Chunk {
    startMs: number;
    pcm: Int16Array;
}

export interface ReplayConfig {
    maxSeconds: number;
    saveFolder: string;
    trimSilence: boolean;
    micVolume: number;
    label: string;
}

export interface SaveResult {
    id: number;
    ok: boolean;
    path?: string;
    seconds?: number;
    error?: string;
}

export interface ReplayStatus {
    capturing: boolean;
    error: string | null;
    bufferedSeconds: number;
    maxSeconds: number;
    lastSave: SaveResult | null;
    hotkeyError: string | null;
}

let addon: CaptureAddon | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let capturing = false;
let captureError: string | null = null;
let sessionStart = 0;
let sessionEnd = 0;
let loopbackChunks: Chunk[] = [];
let micChunks: Chunk[] = [];
let lastSave: SaveResult | null = null;
let saveCounter = 0;
let hotkey = "";
let hotkeyError: string | null = null;

let config: ReplayConfig = {
    maxSeconds: 300,
    saveFolder: "",
    trimSilence: true,
    micVolume: 100,
    label: "Voice"
};

function loadAddon() {
    if (addon) return addon;

    const bytes = Buffer.from(addonBase64, "base64");
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const dir = join(DATA_DIR, "voiceTimeMachine");
    // A loaded .node file is locked on Windows, so every build gets its own file name
    const file = join(dir, `voice_capture-${hash}.node`);

    if (!existsSync(file)) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, bytes);
    }

    const module = { exports: {} as CaptureAddon };
    process.dlopen(module, file);
    return addon = module.exports;
}

const msToFrames = (ms: number) => Math.round(ms * SAMPLE_RATE / 1000);
const framesToMs = (frames: number) => frames * 1000 / SAMPLE_RATE;
const chunkEnd = (chunk: Chunk) => chunk.startMs + framesToMs(chunk.pcm.length);

function trimChunks(chunks: Chunk[], cutoff: number) {
    let drop = 0;
    while (drop < chunks.length && chunkEnd(chunks[drop]) < cutoff) drop++;
    if (drop) chunks.splice(0, drop);
}

function trimBuffers() {
    if (!capturing) return;
    const cutoff = Date.now() - config.maxSeconds * 1000 - 1000;
    trimChunks(loopbackChunks, cutoff);
    trimChunks(micChunks, cutoff);
}

function storeRuns(runs: CaptureRun[]) {
    for (const { startMs, samples } of runs) loopbackChunks.push({ startMs, pcm: samples });
}

function poll() {
    if (!addon) return;

    const { recording, error, runs } = addon.drain();
    storeRuns(runs);

    if (error) captureError = error;
    if (!recording && capturing) {
        capturing = false;
        sessionEnd = Date.now();
        stopPolling();
    }

    trimBuffers();
}

function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
}

export async function start(_: IpcMainInvokeEvent) {
    if (capturing) return { ok: true };

    try {
        await loadAddon().open(process.pid);
    } catch (e) {
        captureError = e instanceof Error ? e.message : String(e);
        return { ok: false, error: captureError };
    }

    loopbackChunks = [];
    micChunks = [];
    captureError = null;
    capturing = true;
    sessionStart = Date.now();
    sessionEnd = 0;
    pollTimer = setInterval(poll, POLL_INTERVAL_MS);
    return { ok: true };
}

// The buffer is kept after stopping so the last moments of a call can still be saved after leaving it
export async function stop(_: IpcMainInvokeEvent) {
    if (!capturing) return;

    stopPolling();
    capturing = false;
    if (addon) {
        addon.close();
        storeRuns(addon.drain().runs);
    }
    sessionEnd = Date.now();
}

export function configure(_: IpcMainInvokeEvent, newConfig: Partial<ReplayConfig>) {
    config = { ...config, ...newConfig };
    trimBuffers();
}

export function pushMic(_: IpcMainInvokeEvent, startMs: number, pcm: Uint8Array) {
    if (!capturing || pcm.byteLength < 2) return;
    const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength >> 1).slice();
    micChunks.push({ startMs, pcm: samples });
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

function trimSilence(pcm: Int16Array) {
    let first = 0;
    while (first < pcm.length && Math.abs(pcm[first]) < SILENCE_THRESHOLD) first++;
    if (first === pcm.length) return null;

    let last = pcm.length - 1;
    while (last > first && Math.abs(pcm[last]) < SILENCE_THRESHOLD) last--;

    const padding = msToFrames(SILENCE_PADDING_MS);
    return pcm.subarray(Math.max(0, first - padding), Math.min(pcm.length, last + 1 + padding));
}

function encodeWav(pcm: Int16Array) {
    const dataSize = pcm.length * 2;
    const header = Buffer.alloc(44);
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
    return Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, dataSize)]);
}

function timestamp(date: Date) {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

const sanitize = (name: string) => name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "").trim().slice(0, 60) || "Voice";

export function getDefaultFolder(_?: IpcMainInvokeEvent) {
    return join(app.getPath("documents"), "Voice Replays");
}

async function saveReplay(seconds?: number): Promise<SaveResult> {
    const id = ++saveCounter;

    try {
        if (capturing) poll();

        if (!sessionStart) return { id, ok: false, error: "Nothing has been recorded yet. Join a voice channel first." };

        // Works in short sessions too: saves whatever is buffered instead of waiting for the full duration to pass
        const endMs = capturing ? Date.now() : sessionEnd;
        const wantedSeconds = Math.min(seconds ?? config.maxSeconds, config.maxSeconds);
        const startMs = Math.max(endMs - wantedSeconds * 1000, sessionStart);
        const frames = msToFrames(endMs - startMs);

        if (frames < SAMPLE_RATE / 2) return { id, ok: false, error: "Less than half a second is buffered." };

        const inRange = (chunk: Chunk) => chunkEnd(chunk) > startMs && chunk.startMs < endMs;
        const loopback = renderTrack(loopbackChunks.filter(inRange), startMs, frames);
        const micSource = micChunks.filter(inRange);
        const mic = micSource.length ? renderTrack(micSource, startMs, frames) : null;

        let pcm: Int16Array | null = mix(loopback, mic, config.micVolume / 100);
        if (config.trimSilence) {
            pcm = trimSilence(pcm);
            if (!pcm) return { id, ok: false, error: `The last ${Math.round(framesToMs(frames) / 1000)} seconds were completely silent.` };
        }

        const folder = config.saveFolder || getDefaultFolder();
        await mkdir(folder, { recursive: true });

        const baseName = `${sanitize(config.label)}_${timestamp(new Date(endMs))}`;
        let path = join(folder, `${baseName}.wav`);
        for (let n = 2; existsSync(path); n++) path = join(folder, `${baseName} (${n}).wav`);
        await writeFile(path, encodeWav(pcm), { flag: "wx" });

        return { id, ok: true, path, seconds: Math.round(framesToMs(pcm.length) / 1000) };
    } catch (e) {
        return { id, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
}

export async function save(_: IpcMainInvokeEvent, seconds?: number) {
    return lastSave = await saveReplay(seconds);
}

async function saveFromHotkey() {
    lastSave = await saveReplay();

    // Toasts only show inside Discord, so fall back to a system notification while it is in the background
    if (BrowserWindow.getFocusedWindow() || !Notification.isSupported()) return;

    const { path, ok, error, seconds } = lastSave;
    const notification = new Notification({
        title: ok ? "Voice replay saved" : "Voice replay failed",
        body: ok ? `${seconds}s saved to ${path}` : error,
        silent: true
    });
    if (ok && path) notification.on("click", () => shell.showItemInFolder(path));
    notification.show();
}

export function setHotkey(_: IpcMainInvokeEvent, accelerator: string) {
    if (hotkey) globalShortcut.unregister(hotkey);
    hotkey = "";
    hotkeyError = null;

    accelerator = accelerator.trim();
    if (!accelerator) return null;

    try {
        if (!globalShortcut.register(accelerator, saveFromHotkey)) {
            hotkeyError = `"${accelerator}" is already used by another app.`;
        } else {
            hotkey = accelerator;
        }
    } catch {
        hotkeyError = `"${accelerator}" is not a valid shortcut.`;
    }

    return hotkeyError;
}

export function getStatus(_: IpcMainInvokeEvent): ReplayStatus {
    const end = capturing ? Date.now() : sessionEnd;
    return {
        capturing,
        error: captureError,
        bufferedSeconds: sessionStart ? Math.min((end - sessionStart) / 1000, config.maxSeconds) : 0,
        maxSeconds: config.maxSeconds,
        lastSave,
        hotkeyError
    };
}

export async function chooseFolder(_: IpcMainInvokeEvent) {
    const result = await dialog.showOpenDialog({
        title: "Choose where voice replays are saved",
        defaultPath: config.saveFolder || getDefaultFolder(),
        properties: ["openDirectory", "createDirectory"]
    });
    return result.canceled ? null : result.filePaths[0];
}

export async function openFolder(_: IpcMainInvokeEvent) {
    const folder = config.saveFolder || getDefaultFolder();
    await mkdir(folder, { recursive: true });
    await shell.openPath(folder);
}

export function showFile(_: IpcMainInvokeEvent, path: string) {
    if (path === lastSave?.path) shell.showItemInFolder(path);
}

export async function shutdown(_: IpcMainInvokeEvent) {
    setHotkey(_, "");
    await stop(_);
    loopbackChunks = [];
    micChunks = [];
    sessionStart = 0;
}
