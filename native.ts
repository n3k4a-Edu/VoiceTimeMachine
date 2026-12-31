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
import { mkdir, open, readdir, readFile, rename, rm, rmdir, writeFile } from "fs/promises";
import { basename, dirname, join } from "path";

import { audioFile, bufferedMs, Chunk, createBufferState, DATA_FOLDER, dayFolder, eraseExcluded, eventKey, EXCLUDED_MARGIN_MS, lastRecordedEnd, readMeta, recordedMsBetween, replayFrames, ReplayPaths, replayPaths, saveState, trimState, updateExcluded, WAV_HEADER_SIZE } from "./buffer";
import { clearSpool, deleteRecovery, findRecovery, flushSpool, loadRecovery, spoolChunk, spoolEvents } from "./spool";
import { target } from "./target";
import type { AudioTrack, CompressJob, Participant, RecordingChoice, RecoveryInfo, ReplayConfig, ReplayEvent, ReplayStatus, ReplaySummary, Room, SaveResult } from "./types";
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
// Your voice arrives up to 10 seconds late when Discord is busy, so an automatic part ends a little in the past
const SETTLE_MS = 11_000;
// Audio that automatic saving did not save yet is kept at least this long, even with a shorter buffer
const UNSAVED_LIMIT_MS = 10 * 60_000;
// The recorder asks for new audio many times a second, so a longer pause means that the computer slept
const SLEEP_MS = 30_000;
const EXCLUDED_RECENT_MS = 5000;
const STARTING_MS = 3000;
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
// End of the part that is being saved. Events from before it that arrive now belong to the next part
let autoSavingUntil = 0;
let lastPollAt = 0;
// The last time the computer slept in a call. By the clock, the audio from before is older than the buffer keeps
let slept: { at: number; wokeAt: number; } | null = null;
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
let lastMoment: ReplayStatus["lastMoment"] = null;
// Kept here so that reloading Discord does not start a recording you stopped
let recordingChoice: RecordingChoice = { id: 0, isOn: null, at: 0 };
let isOpening = false;
const shortcuts = { save: "", moment: "", recording: "" };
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

function trimCutoff() {
    const now = Date.now();
    if (config.autoSaveMinutes && slept && autoSavedUntil < slept.at && now - slept.wokeAt < UNSAVED_LIMIT_MS) return -Infinity;
    const cutoff = now - config.maxSeconds * 1000 - 1000;
    if (!config.autoSaveMinutes) return cutoff;
    return Math.min(cutoff, Math.max(autoSavedUntil, now - Math.max(config.maxSeconds * 1000, UNSAVED_LIMIT_MS)));
}

const trimLive = () => trimState(live, trimCutoff());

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

const excludedMargin = () => config.excludedUsers?.length ? EXCLUDED_MARGIN_MS : 0;

function closeRecording(end = Date.now()) {
    const last = live.recorded[live.recorded.length - 1];
    if (last && last.end == null) last.end = Math.max(last.start, end - excludedMargin());
}

function stopTimers() {
    if (pollTimer) clearInterval(pollTimer);
    if (spoolTimer) clearInterval(spoolTimer);
    if (autoTimer) clearInterval(autoTimer);
    pollTimer = spoolTimer = autoTimer = null;
}

function spoolNow() {
    eraseExcluded(live, Date.now());
    return flushSpool(live, participants, config, autoSavedUntil, trimCutoff());
}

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

async function canGrow(id: string) {
    const paths = replayPaths(replayFolder(), id);
    return existsSync(paths.wav) && await readMeta(paths).then(() => true, () => false);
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
            if (meta.client !== config.client || meta.selfId !== config.selfId || !existsSync(replayPaths(folder, id).wav)) continue;
            if (nextBoundary(meta.startedAt, config.autoSaveMinutes * 60_000) !== boundary) continue;
            if (!best || meta.createdAt > best.createdAt) best = { id, createdAt: meta.createdAt };
        } catch { }
    }
    return best?.id;
}

// With `until`, everything up to then is saved, however little it is
async function runAutoSave(until?: number) {
    try {
        if (capturing) poll();
        const end = until ?? (capturing ? Date.now() - SETTLE_MS : lastRecordedEnd(live));
        const from = Math.max(autoSavedUntil, live.recorded[0]?.start ?? end);
        const boundary = nextBoundary(from, config.autoSaveMinutes * 60_000);
        const partEnd = Math.min(end, boundary);
        const crossing = end >= boundary;
        // Gone when it was deleted or moved, or when another folder was chosen
        let appendTo = autoFile?.until === boundary && await canGrow(autoFile.id) ? autoFile.id : undefined;
        const pending = recordedMsBetween(live, autoSavedUntil, partEnd);
        // The buffer must still hold the part when it is written, so small buffers flush sooner
        const flushMs = Math.min(AUTO_FLUSH_MS, config.maxSeconds * 800);
        if (!crossing && pending < (until != null ? (appendTo ? 1 : AUTO_SAVE_MIN_FINAL_MS) : flushMs)) return;

        if (pending > 0) {
            autoSavingUntil = partEnd;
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

// One save stops at the end of its period, and a call can end right after one
async function saveUntil(until: number) {
    let before: number;
    do {
        before = autoSavedUntil;
        await runAutoSave(until);
    } while (autoSavedUntil > before && autoSavedUntil < until && !lastAutoSaveError);
}

function autoSave(until?: number): Promise<void> {
    if (!config.autoSaveMinutes) return Promise.resolve();
    if (autoSaving && until == null) return autoSaving;

    const current: Promise<void> = (autoSaving ?? Promise.resolve())
        .then(() => until == null ? runAutoSave() : saveUntil(until))
        .finally(() => { if (autoSaving === current) autoSaving = null; });
    return autoSaving = current;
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

async function removeReplayFiles(folder: string, id: string, withExports: boolean) {
    const paths = replayPaths(folder, id);
    await rm(paths.wav, { force: true });
    await rm(paths.ogg.mix, { force: true });
    if (withExports) for (const file of await exportsOf(paths)) await rm(file, { force: true });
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
            // What was exported from it was saved by hand
            await removeReplayFiles(folder, id, false);
        } catch { }
    }
}

// The call went on without this computer, so the time in between is cut like time out of voice
function wakeUp(sleptAt: number, now: number) {
    closeRecording(sleptAt);
    live.recorded.push({ start: now, end: null });
    slept = { at: sleptAt, wokeAt: now };
    autoSave(sleptAt);
}

// What was still on when the last recording ended. Without this, people from then would be in the next one
function endOldStates(t: number) {
    const states = new Map([...live.baseline.values(), ...live.events].map(event => [eventKey(event), event]));
    const ended = [...states.values()].flatMap<ReplayEvent>(event => {
        if (event.type === "voice") return event.inChannel ? [{ ...event, t, inChannel: false }] : [];
        return "on" in event && event.on ? [{ ...event, t, on: false } as ReplayEvent] : [];
    });
    live.events.push(...ended);
    spoolEvents(ended);
}

function poll() {
    if (!addon) return;

    const { recording, error, runs } = addon.drain();
    storeRuns(runs);

    const now = Date.now();
    if (capturing && now - lastPollAt > SLEEP_MS) wakeUp(lastPollAt, now);
    lastPollAt = now;

    if (error) captureError = error;
    if (!recording && capturing) {
        capturing = false;
        closeRecording();
        stopTimers();
        autoSave(lastRecordedEnd(live)).then(spoolNow);
    }

    // Somebody still talking may have stopped a moment ago
    eraseExcluded(live, now - EXCLUDED_MARGIN_MS, now - EXCLUDED_RECENT_MS);
    if (capturing) trimLive();
}

// choiceId is the choice this follows. After a newer one it does nothing, so a recording that was just stopped stays off
export async function start(_: IpcMainInvokeEvent, choiceId?: number): Promise<{ ok: boolean; fresh?: boolean; isOutdated?: boolean; error?: string; }> {
    const isOutdated = () => choiceId != null && choiceId !== recordingChoice.id;
    if (isOutdated()) return { ok: true, isOutdated: true };
    if (capturing) return { ok: true, fresh: false };

    isOpening = true;
    try {
        await loadAddon().open(target.pid);
    } catch (e) {
        captureError = e instanceof Error ? e.message : String(e);
        return { ok: false, error: captureError };
    } finally {
        isOpening = false;
    }
    if (isOutdated()) {
        addon!.close();
        addon!.drain();
        return { ok: true, isOutdated: true };
    }

    captureError = null;
    capturing = true;
    lastPollAt = Date.now();
    trimLive();
    endOldStates(lastPollAt);
    live.recorded.push({ start: lastPollAt, end: null });
    updateExcluded(live, config.excludedUsers ?? [], lastPollAt);
    noteRoom();
    pollTimer = setInterval(poll, POLL_INTERVAL_MS);
    spoolTimer = setInterval(spoolNow, SPOOL_INTERVAL_MS);
    autoTimer = setInterval(() => autoSave(), AUTO_SAVE_CHECK_MS);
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
    await autoSave(lastRecordedEnd(live));
    await spoolNow();
}

export function configure(_: IpcMainInvokeEvent, newConfig: Partial<ReplayConfig>) {
    const before = config.excludedUsers?.join() ?? "";
    config = { ...config, ...newConfig };
    if ((config.excludedUsers?.join() ?? "") !== before) {
        if (capturing) poll();
        const now = Date.now();
        // Somebody allowed again in the middle of talking was still left out until now
        for (const range of live.excluded) range.end ??= now;
        updateExcluded(live, config.excludedUsers ?? [], now);
        // The copy for after a crash has to know too, also when nothing is recorded anymore
        if (live.recorded.length) spoolNow();
    }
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
    // A message with a picture arrives after the picture has loaded, when its part can already be saved
    const events = config.autoSaveMinutes ? newEvents.map(e => e.t > autoSavingUntil ? e : { ...e, t: autoSavingUntil + 1 }) : newEvents;
    const isLate = events.some(e => e.t < (live.events[live.events.length - 1]?.t ?? 0));
    live.events.push(...events);
    if (isLate) live.events.sort((a, b) => a.t - b.t);
    spoolEvents(events);
    if (events.some(e => config.excludedUsers?.includes(e.userId) && (e.type === "speaking" || e.type === "voice"))) updateExcluded(live, config.excludedUsers!, Date.now());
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
            endMs: capturing ? Date.now() - excludedMargin() : lastRecordedEnd(live),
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

export function markMoment(_: IpcMainInvokeEvent) {
    lastMoment = { id: (lastMoment?.id ?? 0) + 1, ok: capturing };
    pushEvents(_, [{ t: Date.now(), type: "moment", userId: config.selfId }]);
}

export const getRecordingChoice = (_: IpcMainInvokeEvent) => recordingChoice;

export function setRecordingChoice(_: IpcMainInvokeEvent, isOn: boolean | null) {
    return recordingChoice = { id: recordingChoice.id + 1, isOn, at: Date.now() };
}

// Discord was reloaded while recording went on. Who was talking is not known anymore until it is told again
export function attach(_: IpcMainInvokeEvent) {
    if (!capturing) return;
    const now = Date.now();
    endOldStates(now);
    updateExcluded(live, config.excludedUsers ?? [], now);
}

// Stopping happens right here. Starting is up to the renderer, which also opens the microphone
async function toggleFromHotkey() {
    // A second press right after the first takes it back, although nothing is recorded yet
    const isStarting = isOpening || recordingChoice.isOn === true && Date.now() - recordingChoice.at < STARTING_MS;
    const isOn = !capturing && !isStarting;
    const canStart = !isOn || !!config.canRecord;
    if (canStart) {
        setRecordingChoice(null!, isOn);
        if (!isOn) await stop(null!);
    }
    if (BrowserWindow.getFocusedWindow() || !Notification.isSupported()) return;
    new Notification({
        title: !canStart ? "Nothing to record" : isOn ? "Starting to record" : "Recording stopped",
        body: !canStart ? "Join a voice channel first" : isOn ? "Press the shortcut again to stop" : "Press the shortcut again to start",
        silent: true
    }).show();
}

function markFromHotkey() {
    markMoment(null!);
    if (BrowserWindow.getFocusedWindow() || !Notification.isSupported()) return;
    new Notification({
        title: lastMoment!.ok ? "Moment marked" : "Nothing is being recorded",
        body: !lastMoment!.ok ? "Join a voice channel first" : config.autoSaveMinutes ? "You find it in the replay viewer" : "Save the replay to keep it",
        silent: true
    }).show();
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
                auto: !!meta.auto,
                moments: meta.events.filter(e => e.type === "moment").length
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

    const end = WAV_HEADER_SIZE + await replayFrames(paths, meta) * 2;
    const mixWav = (await readFile(paths.wav)).subarray(0, end);
    const youWav = meta.hasYou && existsSync(paths.you) ? (await readFile(paths.you)).subarray(0, end) : null;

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
        if (skip.includes(id) || keptAsWav.has(paths.wav) || !existsSync(paths.wav)) continue;
        try {
            const meta = await readMeta(paths);
            const { compressAfter, createdAt, hasYou } = meta;
            if (compressAfter == null) keptAsWav.add(paths.wav);
            else if (Date.now() > compressAfter + COMPRESS_DELAY_MS) return { id, createdAt, hasYou: hasYou && existsSync(paths.you), frames: await replayFrames(paths, meta) };
        } catch { }
    }
    return null;
}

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
        // It was deleted, or something was added to it
        await autoSaving;
        if (!existsSync(paths.wav)) return false;
        const meta = await readMeta(paths);
        if (meta.createdAt !== createdAt || await replayFrames(paths, meta) !== frames) return false;

        // The WAV files go last, so there is a complete recording at every moment
        for (const track of wanted) await rename(temporary(track), paths.ogg[track]);
        await rm(paths.wav);
        await rm(paths.you, { force: true });
        return true;
    } finally {
        for (const track of wanted) await rm(temporary(track), { force: true });
    }
}

// Exported files sit next to the replay with the same name. A part of it says which: "<replay> [1-00 to 2-30].webm".
// Sound always has something in the brackets, as "<replay>.ogg" is the recording itself once it is compressed
const CLIP = /^[\d.-]+ to [\d.-]+$/;
const EXPORT_NAME = /^( \[(sound|[\d.-]+ to [\d.-]+)\])?( \[\d+\])?\.webm$|^ \[(sound|[\d.-]+ to [\d.-]+)\]( \[\d+\])?\.ogg$/;
let lastExport: string | null = null;

export async function saveExport(_: IpcMainInvokeEvent, id: string, clip: string, isSound: boolean, data: Uint8Array) {
    if (clip && !CLIP.test(clip)) throw new Error("Invalid clip name");
    const label = clip || (isSound ? "sound" : "");
    const extension = isSound ? "ogg" : "webm";
    const base = replayPaths(replayFolder(), id).wav.replace(/\.wav$/, label && ` [${label}]`);
    let path = `${base}.${extension}`;
    for (let n = 2; existsSync(path); n++) path = `${base} [${n}].${extension}`;
    await writeFile(path, data, { flag: "wx" });
    return lastExport = path;
}

export function showExport(_: IpcMainInvokeEvent) {
    if (lastExport && existsSync(lastExport)) shell.showItemInFolder(lastExport);
}

async function exportsOf({ wav }: ReplayPaths) {
    const folder = dirname(wav);
    const name = basename(wav, ".wav");
    const names = await readdir(folder).catch(() => [] as string[]);
    return names.filter(file => file.startsWith(name) && EXPORT_NAME.test(file.slice(name.length))).map(file => join(folder, file));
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
    await removeReplayFiles(replayFolder(), id, true);
}

export function showReplay(_: IpcMainInvokeEvent, id: string) {
    const file = audioFile(replayPaths(replayFolder(), id));
    if (file) shell.showItemInFolder(file);
}

const MODIFIER = /^(ctrl|control|cmdorctrl|commandorcontrol|cmd|command|alt|option|altgr|shift|super|meta)$/i;

// Electron leaves out what it does not know, so "Strg+Q" would take the letter Q away from every app
function isUsable(accelerator: string) {
    const modifiers = accelerator.split("+").map(part => part.trim());
    const key = modifiers.pop()!;
    return modifiers.every(m => MODIFIER.test(m)) && (key.length > 1 || key !== "" && modifiers.some(m => !/^shift$/i.test(m)));
}

export function setRecordingHotkey(_: IpcMainInvokeEvent, accelerator: string) {
    return useShortcut("recording", accelerator, toggleFromHotkey);
}

function useShortcut(kind: keyof typeof shortcuts, accelerator: string, action: () => void) {
    if (shortcuts[kind]) globalShortcut.unregister(shortcuts[kind]);
    shortcuts[kind] = "";

    accelerator = accelerator.trim();
    if (!accelerator) return null;
    if (!isUsable(accelerator)) return `"${accelerator}" is not a valid shortcut.`;

    try {
        if (!globalShortcut.register(accelerator, action)) return `"${accelerator}" is already used by another app.`;
    } catch {
        return `"${accelerator}" is not a valid shortcut.`;
    }
    shortcuts[kind] = accelerator;
    return null;
}

export function setHotkey(_: IpcMainInvokeEvent, accelerator: string) {
    return hotkeyError = useShortcut("save", accelerator, saveFromHotkey);
}

export function setMomentHotkey(_: IpcMainInvokeEvent, accelerator: string) {
    return useShortcut("moment", accelerator, markFromHotkey);
}

export function getStatus(_: IpcMainInvokeEvent): ReplayStatus {
    const end = capturing ? Date.now() : lastRecordedEnd(live);
    return {
        capturing,
        error: captureError,
        bufferedSeconds: end ? bufferedMs(live, end, config.maxSeconds * 1000) / 1000 : 0,
        maxSeconds: config.maxSeconds,
        lastSave,
        lastMoment,
        recording: recordingChoice,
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
    setMomentHotkey(_, "");
    setRecordingHotkey(_, "");
    setRecordingChoice(_, null);
    await stop(_);
    Object.assign(live, createBufferState());
    autoSavedUntil = autoSavingUntil = 0;
    autoFile = null;
    slept = null;
    await clearSpool();
}
