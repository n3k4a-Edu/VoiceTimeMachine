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
import { mkdir, open, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "fs/promises";
import { basename, join } from "path";

import { audioFile, bufferedMs, Chunk, createBufferState, DATA_FOLDER, dayFolder, lastRecordedEnd, readMeta, recordedMsBetween, replayPaths, saveState, trimState, WAV_HEADER_SIZE } from "./buffer";
import { clearSpool, deleteRecovery, findRecovery, flushSpool, loadRecovery, spoolChunk, spoolEvents } from "./spool";
import { target } from "./target";
import type { AudioTrack, CompressJob, Participant, RecoveryInfo, ReplayConfig, ReplayEvent, ReplayStatus, ReplaySummary, Room, SaveResult } from "./types";
import { findUpdate, pullAndBuild, RELEASES_URL } from "./updater";

const POLL_INTERVAL_MS = 250;
const SPOOL_INTERVAL_MS = 10_000;
const AUTO_SAVE_CHECK_MS = 15_000;
// Leaving voice saves the rest of the call when at least this much is left
const AUTO_SAVE_MIN_FINAL_MS = 5_000;
// Automatic saving keeps one file per period (an hour by default). New audio is added to its end this often,
// so little is lost if Discord closes, without the buffer having to hold the whole period
const AUTO_FLUSH_MS = 5 * 60_000;
// Leaves time for the last part of a period, which is written a moment after the period ends
const COMPRESS_DELAY_MS = 2 * 60_000;
const DAY_FOLDER = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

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

let addon: CaptureAddon | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let spoolTimer: ReturnType<typeof setInterval> | null = null;
let autoTimer: ReturnType<typeof setInterval> | null = null;
// Everything recorded before this was already saved by automatic saving
let autoSavedUntil = 0;
// The automatic replay still growing, and the clock time when it ends and the next one begins
let autoFile: { id: string; until: number; } | null = null;
let autoSaving: Promise<void> | null = null;
let lastAutoSaveAt: number | null = null;
let lastAutoSaveError: string | null = null;
let capturing = false;
let captureError: string | null = null;
// Survives leaving and rejoining voice. Only data older than the buffer length is dropped
const live = createBufferState();
const participants = new Map<string, Participant>();
let recovery: { dir: string; info: RecoveryInfo; } | null = null;
let lastSave: SaveResult | null = null;
let saveCounter = 0;
let hotkey = "";
let hotkeyError: string | null = null;

let config: ReplayConfig = {
    maxSeconds: 300,
    saveFolder: "",
    trimSilence: true,
    micVolume: 100,
    channelId: null,
    guildId: null,
    guildName: "",
    channelName: "Voice",
    guildIcon: null,
    selfId: "",
    autoSaveMinutes: 0,
    autoDeleteDays: 7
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

const trimLive = () => trimState(live, Date.now() - config.maxSeconds * 1000 - 1000);

function addChunk(kind: "loopback" | "mic", chunk: Chunk) {
    live[kind].push(chunk);
    spoolChunk(kind, chunk);
}

// Starts a new room entry whenever capture runs in a different channel than the last one.
// The server icon arrives a moment later, so the current room is updated in place
function noteRoom() {
    const { channelId, guildId, guildName, channelName, guildIcon } = config;
    if (!capturing || !channelId) return;

    const last = live.rooms[live.rooms.length - 1];
    if (last?.channelId === channelId) Object.assign(last, { guildId, guildName, channelName, guildIcon: guildIcon ?? last.guildIcon });
    else live.rooms.push({ t: Date.now(), channelId, guildId, guildName, channelName, guildIcon });
}

function storeRuns(runs: CaptureRun[]) {
    for (const { startMs, samples } of runs) addChunk("loopback", { startMs, pcm: samples });
}

function closeRecording() {
    const last = live.recorded[live.recorded.length - 1];
    if (last && last.end == null) last.end = Date.now();
}

function stopTimers() {
    if (pollTimer) clearInterval(pollTimer);
    if (spoolTimer) clearInterval(spoolTimer);
    if (autoTimer) clearInterval(autoTimer);
    pollTimer = spoolTimer = autoTimer = null;
}

const spoolNow = () => flushSpool(live, participants, config, autoSavedUntil);

// Saves everything recorded since the last automatic save once a full part is ready, or whatever is left when `final`
// Periods follow the clock (on the hour for hourly files) and always end at midnight, so every day is separate
function nextBoundary(t: number, periodMs: number) {
    const dayStart = new Date(t);
    dayStart.setHours(0, 0, 0, 0);
    const midnight = new Date(dayStart);
    midnight.setDate(midnight.getDate() + 1);
    const next = dayStart.getTime() + (Math.floor((t - dayStart.getTime()) / periodMs) + 1) * periodMs;
    return Math.min(next, midnight.getTime());
}

function isReplayThere(id: string) {
    const { wav, meta } = replayPaths(replayFolder(), id);
    return existsSync(wav) && existsSync(meta);
}

// After Discord restarts (an update, a crash, closing it) recording continues in this period's file instead of starting another
async function findPeriodFile(boundary: number, from: number) {
    const folder = replayFolder();
    const day = dayFolder(from);
    let best: { id: string; createdAt: number; } | undefined;
    for (const name of await readdir(join(folder, DATA_FOLDER, day)).catch(() => [] as string[])) {
        const id = `${day}/${name}`;
        try {
            const meta = await readMeta(replayPaths(folder, id));
            if (!meta.auto || meta.recovered || meta.createdAt > from) continue;
            // Another Discord or account may still write to its own file
            if (meta.client !== config.client || meta.selfId !== config.selfId || !isReplayThere(id)) continue;
            if (nextBoundary(meta.startedAt, config.autoSaveMinutes * 60_000) !== boundary) continue;
            if (!best || meta.createdAt > best.createdAt) best = { id, createdAt: meta.createdAt };
        } catch { }
    }
    return best?.id;
}

async function runAutoSave(final: boolean) {
    try {
        if (capturing) poll();
        const end = capturing ? Date.now() : lastRecordedEnd(live);
        const from = Math.max(autoSavedUntil, live.recorded[0]?.start ?? end);
        const boundary = nextBoundary(from, config.autoSaveMinutes * 60_000);
        const partEnd = Math.min(end, boundary);
        const crossing = end >= boundary;
        // Gone when it was deleted or moved, or when another folder was chosen
        let appendTo = autoFile?.until === boundary && isReplayThere(autoFile.id) ? autoFile.id : undefined;
        const pending = recordedMsBetween(live, autoSavedUntil, partEnd);
        // The buffer must still hold the part when it is written, so small buffers flush sooner
        const flushMs = Math.min(AUTO_FLUSH_MS, config.maxSeconds * 800);
        if (!crossing && pending < (final ? (appendTo ? 1 : AUTO_SAVE_MIN_FINAL_MS) : flushMs)) return;

        if (pending > 0) {
            appendTo ??= await findPeriodFile(boundary, from);
            const result = await saveState(live, { config, folder: replayFolder(), participants, endMs: partEnd, fromMs: autoSavedUntil, auto: true, appendTo, compressAfter: config.compress ? boundary : undefined });
            // A failed write is retried at the next check. Silent or empty parts are skipped for good
            if (!result.ok && !result.code) {
                lastAutoSaveError = result.error;
                return;
            }
            if (result.ok) {
                autoFile = { id: result.replayId, until: boundary };
                lastAutoSaveAt = Date.now();
            }
        }

        autoSavedUntil = partEnd;
        // The rest after the boundary starts the next file at the next check
        if (crossing) autoFile = null;
        lastAutoSaveError = null;
        await cleanupAutoSaves();
    } catch (e) {
        lastAutoSaveError = e instanceof Error ? e.message : String(e);
    }
}

function autoSave(final: boolean): Promise<void> {
    if (!config.autoSaveMinutes) return Promise.resolve();
    if (autoSaving) return autoSaving;
    // Cleared in .finally, after the assignment. Clearing inside runAutoSave would happen before it when it returns early
    autoSaving = runAutoSave(final).finally(() => { autoSaving = null; });
    return autoSaving;
}

// Every replay id: ones in day folders ("2026-12-24/<name>") and older ones saved straight in the folder
async function replayIds(folder: string) {
    let entries: string[];
    try {
        entries = await readdir(join(folder, DATA_FOLDER));
    } catch {
        return [];
    }
    const ids = await Promise.all(entries.map(async entry => {
        if (!DAY_FOLDER.test(entry)) return [entry];
        return (await readdir(join(folder, DATA_FOLDER, entry)).catch(() => [] as string[])).map(name => `${entry}/${name}`);
    }));
    return ids.flat();
}

async function removeReplayFiles(folder: string, id: string) {
    const paths = replayPaths(folder, id);
    await rm(paths.wav, { force: true });
    await rm(paths.ogg.mix, { force: true });
    await rm(videoPath(id), { force: true });
    await rm(paths.data, { recursive: true, force: true });
    // An emptied day folder goes too
    const day = id.includes("/") ? id.split("/")[0] : null;
    if (day) {
        await rmdir(join(folder, day)).catch(() => { });
        await rmdir(join(folder, DATA_FOLDER, day)).catch(() => { });
    }
}

// Only replays saved automatically are deleted. Anything saved by hand is kept forever
export async function cleanupAutoSaves(_?: IpcMainInvokeEvent) {
    if (!config.autoDeleteDays) return;

    const folder = replayFolder();
    const cutoff = Date.now() - config.autoDeleteDays * DAY_MS;
    for (const id of await replayIds(folder)) {
        try {
            const meta = await readMeta(replayPaths(folder, id));
            if (!meta.auto || meta.createdAt >= cutoff || id === autoFile?.id) continue;
            await removeReplayFiles(folder, id);
        } catch { }
    }
}

function poll() {
    if (!addon) return;

    const { recording, error, runs } = addon.drain();
    storeRuns(runs);

    if (error) captureError = error;
    if (!recording && capturing) {
        capturing = false;
        closeRecording();
        stopTimers();
        autoSave(true).then(spoolNow);
    }

    if (capturing) trimLive();
}

export async function start(_: IpcMainInvokeEvent): Promise<{ ok: boolean; fresh?: boolean; error?: string; }> {
    if (capturing) return { ok: true, fresh: false };

    try {
        await loadAddon().open(target.pid);
    } catch (e) {
        captureError = e instanceof Error ? e.message : String(e);
        return { ok: false, error: captureError };
    }

    captureError = null;
    capturing = true;
    trimLive();
    live.recorded.push({ start: Date.now(), end: null });
    noteRoom();
    pollTimer = setInterval(poll, POLL_INTERVAL_MS);
    spoolTimer = setInterval(spoolNow, SPOOL_INTERVAL_MS);
    autoTimer = setInterval(() => autoSave(false), AUTO_SAVE_CHECK_MS);
    return { ok: true, fresh: true };
}

// The buffer is kept after stopping, so the end of a call can still be saved and rejoining continues it
export async function stop(_: IpcMainInvokeEvent) {
    if (!capturing) return;

    stopTimers();
    capturing = false;
    if (addon) {
        addon.close();
        storeRuns(addon.drain().runs);
    }
    closeRecording();
    await autoSave(true);
    await spoolNow();
}

export function configure(_: IpcMainInvokeEvent, newConfig: Partial<ReplayConfig>) {
    config = { ...config, ...newConfig };
    noteRoom();
    if (capturing) trimLive();
}

export function pushMic(_: IpcMainInvokeEvent, startMs: number, pcm: Uint8Array) {
    if (!capturing || pcm.byteLength < 2) return;
    const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength >> 1).slice();
    addChunk("mic", { startMs, pcm: samples });
}

export function pushEvents(_: IpcMainInvokeEvent, newEvents: ReplayEvent[]) {
    if (!capturing) return;
    live.events.push(...newEvents);
    spoolEvents(newEvents);
}

export function pushParticipants(_: IpcMainInvokeEvent, newParticipants: Participant[]) {
    for (const participant of newParticipants) participants.set(participant.id, participant);
}

export function setViewerPlayback(_: IpcMainInvokeEvent, playing: boolean) {
    const last = live.viewerPlayback[live.viewerPlayback.length - 1];
    const open = last != null && last.end == null;
    if (playing && !open) live.viewerPlayback.push({ start: Date.now(), end: null });
    else if (!playing && open) last.end = Date.now();
}

export function getDefaultFolder(_?: IpcMainInvokeEvent) {
    return join(app.getPath("documents"), "Voice Replays");
}

const replayFolder = () => config.saveFolder || getDefaultFolder();

async function saveReplay(seconds?: number): Promise<SaveResult> {
    const id = ++saveCounter;
    try {
        if (capturing) poll();
        const result = await saveState(live, {
            config,
            folder: replayFolder(),
            participants,
            endMs: capturing ? Date.now() : lastRecordedEnd(live),
            seconds
        });
        return { id, ...result };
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

export async function checkRecovery(_: IpcMainInvokeEvent) {
    recovery = await findRecovery();
    return recovery?.info ?? null;
}

export async function saveRecovery(_: IpcMainInvokeEvent, auto = false): Promise<SaveResult | null> {
    const id = ++saveCounter;
    if (!recovery) return lastSave = { id, ok: false, error: "There is no recovered audio to save." };

    try {
        const loaded = await loadRecovery(recovery.dir);
        const result = await saveState(loaded.state, {
            // Keep the length that was set when the audio was recorded, but use the current folder and silence setting
            config: { ...loaded.config, saveFolder: config.saveFolder, trimSilence: config.trimSilence },
            folder: replayFolder(),
            participants: loaded.participants,
            endMs: loaded.endMs,
            fromMs: loaded.autoSavedUntil,
            recovered: true,
            auto,
            compressAfter: auto && config.compress ? Date.now() : undefined
        });
        // Silent or very short audio can never be saved, so it would be offered forever
        const isWorthless = !result.ok && result.code != null;
        if (result.ok || isWorthless) {
            await deleteRecovery(recovery.dir);
            recovery = null;
        }
        // Nobody asked for an automatic save, so there is nothing to tell
        if (auto && isWorthless) return null;
        return lastSave = { id, ...result };
    } catch (e) {
        return lastSave = { id, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
}

export async function discardRecovery(_: IpcMainInvokeEvent) {
    if (!recovery) return;
    await deleteRecovery(recovery.dir);
    recovery = null;
}

export async function listReplays(_: IpcMainInvokeEvent): Promise<ReplaySummary[]> {
    const folder = replayFolder();
    const ids = await replayIds(folder);

    const summaries = await Promise.all(ids.map(async id => {
        try {
            const paths = replayPaths(folder, id);
            if (!audioFile(paths)) return null;
            const meta = await readMeta(paths);
            const rooms: Partial<Room>[] = meta.rooms?.length ? meta.rooms : [{ guildName: meta.guildName, channelName: meta.channelName }];
            const guilds: ReplaySummary["guilds"] = [];
            for (const room of rooms) {
                const key = room.guildId || room.guildName || "dm";
                const known = guilds.find(g => g.key === key);
                if (!known) guilds.push({ key, name: room.guildName || "Direct calls", icon: room.guildIcon ?? null });
                else known.icon ??= room.guildIcon ?? null;
            }
            return {
                id,
                title: rooms.map(r => r.channelName).join(" → "),
                guildName: [...new Set(rooms.map(r => r.guildName).filter(Boolean))].join(", "),
                guilds,
                startedAt: meta.startedAt ?? meta.createdAt - meta.durationMs,
                createdAt: meta.createdAt,
                durationMs: meta.durationMs,
                participantCount: meta.participants.length,
                people: meta.participants.map(({ id, name, username }) => ({ id, name, username })),
                recovered: !!meta.recovered,
                auto: !!meta.auto
            };
        } catch {
            return null;
        }
    }));

    const found = summaries.filter(s => s != null);

    // Older replays only stored the server name. Group them with the server id that a newer replay used for the same name
    const isId = (key: string) => /^\d{15,}$/.test(key);
    const byName = new Map<string, { key: string; icon: string | null; }>();
    for (const guild of found.flatMap(s => s.guilds)) {
        if (isId(guild.key) && !byName.get(guild.name)?.icon) byName.set(guild.name, { key: guild.key, icon: guild.icon });
    }
    for (const guild of found.flatMap(s => s.guilds)) {
        const match = byName.get(guild.name);
        if (!isId(guild.key) && match) {
            guild.key = match.key;
            guild.icon ??= match.icon;
        }
    }

    return found.sort((a, b) => b.createdAt - a.createdAt);
}

export async function readReplay(_: IpcMainInvokeEvent, id: string) {
    const paths = replayPaths(replayFolder(), id);
    const meta = await readMeta(paths);
    if (!existsSync(paths.wav)) {
        const { mix, others, you } = paths.ogg;
        const hasYou = meta.hasYou && existsSync(others) && existsSync(you);
        return { meta, compressed: true as const, others: new Uint8Array(await readFile(hasYou ? others : mix)), you: hasYou ? new Uint8Array(await readFile(you)) : null };
    }

    const mixWav = await readFile(paths.wav);
    const youWav = meta.hasYou && existsSync(paths.you) ? await readFile(paths.you) : null;

    return {
        meta,
        compressed: false as const,
        mix: new Uint8Array(mixWav.buffer, mixWav.byteOffset + WAV_HEADER_SIZE, mixWav.byteLength - WAV_HEADER_SIZE),
        you: youWav && new Uint8Array(youWav.buffer, youWav.byteOffset + WAV_HEADER_SIZE, youWav.byteLength - WAV_HEADER_SIZE)
    };
}

// Replays that never get compressed, so their data is not read again at every check
const keptAsWav = new Set<string>();

// The renderer has the Opus encoder, so it asks for work, reads the audio in blocks and hands the finished files back
export async function nextToCompress(_: IpcMainInvokeEvent, skip: string[]): Promise<CompressJob | null> {
    if (!config.compress) return null;

    const folder = replayFolder();
    for (const id of await replayIds(folder)) {
        const paths = replayPaths(folder, id);
        if (skip.includes(id) || keptAsWav.has(paths.wav) || id === autoFile?.id || !existsSync(paths.wav)) continue;
        try {
            const { compressAfter, createdAt, hasYou } = await readMeta(paths);
            if (compressAfter == null) keptAsWav.add(paths.wav);
            else if (Date.now() > compressAfter + COMPRESS_DELAY_MS) return { id, createdAt, hasYou: hasYou && existsSync(paths.you), frames: await wavFrames(paths.wav) };
        } catch { }
    }
    return null;
}

const wavFrames = async (path: string) => Math.floor(((await stat(path)).size - WAV_HEADER_SIZE) / 2);

async function readWavBlock(path: string, offset: number, frames: number) {
    const block = new Int16Array(frames);
    const handle = await open(path, "r");
    try {
        await handle.read(new Uint8Array(block.buffer), 0, frames * 2, WAV_HEADER_SIZE + offset * 2);
    } finally {
        await handle.close();
    }
    return block;
}

export async function readTrack(_: IpcMainInvokeEvent, id: string, track: AudioTrack, offset: number, frames: number) {
    const paths = replayPaths(replayFolder(), id);
    const block = await readWavBlock(track === "you" ? paths.you : paths.wav, offset, frames);
    if (track === "others") {
        const { micGain } = await readMeta(paths);
        const you = await readWavBlock(paths.you, offset, frames);
        // The same subtraction as in the viewer. A mix that was cut off at full volume can land outside of 16 bits
        for (let i = 0; i < frames; i++) block[i] = Math.max(-32768, Math.min(32767, block[i] - Math.round(you[i] * micGain)));
    }
    return new Uint8Array(block.buffer);
}

export async function storeCompressed(_: IpcMainInvokeEvent, { id, createdAt, frames, hasYou }: CompressJob, tracks: Partial<Record<AudioTrack, Uint8Array>>) {
    const paths = replayPaths(replayFolder(), id);
    const wanted: AudioTrack[] = hasYou ? ["others", "you", "mix"] : ["mix"];
    const temporary = (track: AudioTrack) => join(paths.data, `${track}-${process.pid}.tmp`);

    try {
        for (const track of wanted) {
            const data = tracks[track];
            if (!data?.length) throw new Error(`The ${track} track is missing`);
            await writeFile(temporary(track), data);
            if (!(await readFile(temporary(track))).equals(data)) throw new Error("The compressed file was not written correctly");
        }
        // It was deleted, or another Discord added to it
        if (!existsSync(paths.wav) || (await readMeta(paths)).createdAt !== createdAt || await wavFrames(paths.wav) !== frames) return false;

        // The WAV files go last, so there is a complete recording at every moment
        for (const track of wanted) await rename(temporary(track), paths.ogg[track]);
        await rm(paths.wav);
        await rm(paths.you, { force: true });
        return true;
    } finally {
        for (const track of wanted) await rm(temporary(track), { force: true });
    }
}

// Exported videos sit next to the replay's WAV with the same name
const videoPath = (id: string) => replayPaths(replayFolder(), id).wav.replace(/\.wav$/, ".webm");

export async function saveVideo(_: IpcMainInvokeEvent, id: string, data: Uint8Array) {
    const path = videoPath(id);
    await writeFile(path, data);
    return path;
}

export function showVideo(_: IpcMainInvokeEvent, id: string) {
    const path = videoPath(id);
    if (existsSync(path)) shell.showItemInFolder(path);
}

export async function saveSound(_: IpcMainInvokeEvent, fileName: string, data: Uint8Array) {
    const safeName = basename(fileName).replace(/[<>:"/\\|?*\x00-\x1f]/g, "") || "sound.mp3";
    const result = await dialog.showSaveDialog({
        title: "Save soundboard sound",
        defaultPath: join(app.getPath("downloads"), safeName),
        filters: [{ name: "Audio", extensions: ["mp3", "ogg"] }]
    });
    if (result.canceled || !result.filePath) return null;
    await writeFile(result.filePath, data);
    return result.filePath;
}

export async function deleteReplay(_: IpcMainInvokeEvent, id: string) {
    if (id === autoFile?.id) autoFile = null;
    await removeReplayFiles(replayFolder(), id);
}

export function showReplay(_: IpcMainInvokeEvent, id: string) {
    const file = audioFile(replayPaths(replayFolder(), id));
    if (file) shell.showItemInFolder(file);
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
    const end = capturing ? Date.now() : lastRecordedEnd(live);
    return {
        capturing,
        error: captureError,
        bufferedSeconds: end ? bufferedMs(live, end, config.maxSeconds * 1000) / 1000 : 0,
        maxSeconds: config.maxSeconds,
        lastSave,
        hotkeyError,
        recovery: recovery?.info ?? null,
        autoSave: { minutes: config.autoSaveMinutes, lastAt: lastAutoSaveAt, lastError: lastAutoSaveError }
    };
}

export async function chooseFolder(_: IpcMainInvokeEvent) {
    const result = await dialog.showOpenDialog({
        title: "Choose where voice replays are saved",
        defaultPath: replayFolder(),
        properties: ["openDirectory", "createDirectory"]
    });
    return result.canceled ? null : result.filePaths[0];
}

export const checkUpdate = (_: IpcMainInvokeEvent) => findUpdate().catch(() => null);

export async function installUpdate(_: IpcMainInvokeEvent) {
    try {
        await pullAndBuild();
        return { ok: true };
    } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
}

export const openReleases = (_: IpcMainInvokeEvent) => shell.openExternal(RELEASES_URL);

export async function openFolder(_: IpcMainInvokeEvent) {
    await mkdir(replayFolder(), { recursive: true });
    await shell.openPath(replayFolder());
}

// Only runs when the plugin is turned off, so nothing needs to be recovered afterwards
export async function shutdown(_: IpcMainInvokeEvent) {
    setHotkey(_, "");
    await stop(_);
    Object.assign(live, createBufferState());
    autoSavedUntil = 0;
    autoFile = null;
    await clearSpool();
}
