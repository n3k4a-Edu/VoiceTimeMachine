/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { BrowserWindow } from "electron";
import { mkdir, writeFile } from "fs/promises";
import { join } from "path";

import { DATA_DIR } from "@main/utils/constants";

import { SAMPLE_RATE } from "../buffer";
import { pushMic } from "../native";
import { NO_EVENT } from "./call";

const TAKE_MS = 500;

/** Keeps what the microphone hears until it is taken. A window has to do this, as Node cannot open a microphone. */
const PAGE = `<!doctype html><meta charset="utf-8"><title>VoiceTimeMachine</title><script>
let parts = [], onSince = Infinity, stream = null, opens = 0, timer;
function take() { const taken = parts; parts = []; return taken; }
// Only what is heard from now on, not what still waits to be read
function setOn(on) { onSince = on ? Math.min(onSince, performance.now()) : Infinity; }
async function open() {
    const current = ++opens;
    // autoGainControl would turn down the microphone in Windows itself and leave it there
    const opened = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 1 } });
    if (current !== opens) return opened.getTracks().forEach(track => track.stop());
    stream = opened;
    const reader = new MediaStreamTrackProcessor({ track: opened.getAudioTracks()[0], maxBufferSize: 1000 }).readable.getReader();
    // The time each piece was heard at counts, not when it arrives. See micReader.ts
    let nextMs = 0;
    (async () => {
        for (let piece = await reader.read(); !piece.done; piece = await reader.read()) {
            const { timestamp, numberOfFrames: count, sampleRate } = piece.value, input = new Float32Array(count), ratio = sampleRate / ${SAMPLE_RATE};
            piece.value.copyTo(input, { planeIndex: 0, format: "f32-planar" });
            piece.value.close();
            const heardMs = timestamp / 1000 + Date.now() - performance.now(), startMs = Math.abs(heardMs - nextMs) > 40 ? heardMs : nextMs;
            const pcm = Int16Array.from({ length: Math.round(count / ratio) }, (_, i) => Math.max(-1, Math.min(1, input[Math.min(count - 1, Math.floor(i * ratio))])) * 32767);
            nextMs = startMs + pcm.length * 1000 / ${SAMPLE_RATE};
            if (timestamp / 1000 >= onSince) parts.push({ startMs, pcm: new Uint8Array(pcm.buffer).toBase64() });
        }
    })().catch(() => { }).finally(() => { if (stream === opened) reopen(1000); });
}
// After the microphone was unplugged or another one became the default. Windows reports one change several times
function reopen(delay) {
    clearTimeout(timer);
    timer = setTimeout(() => {
        const old = stream;
        stream = null;
        old?.getTracks().forEach(track => track.stop());
        open().catch(() => reopen(5000));
    }, delay);
}
const ready = open().then(() => { navigator.mediaDevices.addEventListener("devicechange", () => reopen(1000)); return true; });
ready.catch(() => { });
</script>`;

interface Part { startMs: number; pcm: string; }

let window: BrowserWindow | null = null;
let timer: ReturnType<typeof setInterval> | undefined;
let isMuted = false;

const run = (code: string) => window && !window.isDestroyed() ? window.webContents.executeJavaScript(code) : Promise.resolve(null);
const applyMute = () => run(`setOn(${!isMuted})`).catch(() => { });

async function take() {
    const parts: Part[] = await run("take()").catch(() => null) ?? [];
    let batch: { startMs: number; endMs: number; pcm: Buffer[]; } | undefined;
    const push = () => batch && pushMic(NO_EVENT, batch.startMs, Buffer.concat(batch.pcm));
    for (const part of parts) {
        const pcm = Buffer.from(part.pcm, "base64");
        if (!batch || Math.abs(part.startMs - batch.endMs) > 1) {
            push();
            batch = { startMs: part.startMs, endMs: part.startMs, pcm: [] };
        }
        batch.pcm.push(pcm);
        batch.endMs += pcm.length / 2 * 1000 / SAMPLE_RATE;
    }
    push();
}

export function setMicMuted(muted: boolean) {
    if (isMuted === muted) return;
    isMuted = muted;
    // What was said before belongs to one part, and what comes after a pause to another
    void take().then(applyMute);
}

export async function startMic() {
    if (window) return;
    const opened = window = new BrowserWindow({
        show: false, skipTaskbar: true, focusable: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: "voice-time-machine", backgroundThrottling: false, autoplayPolicy: "no-user-gesture-required" }
    });
    const { session } = opened.webContents;
    session.setPermissionRequestHandler((_contents, permission, allow) => allow(permission === "media"));
    session.setPermissionCheckHandler((_contents, permission) => permission === "media");
    opened.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    const file = join(DATA_DIR, "voiceTimeMachine", "microphone.html");
    try {
        await mkdir(join(DATA_DIR, "voiceTimeMachine"), { recursive: true });
        await writeFile(file, PAGE);
        await opened.loadFile(file);
        await opened.webContents.executeJavaScript("ready");
        if (window !== opened) return;
        await applyMute();
        timer = setInterval(take, TAKE_MS);
    } catch (error) {
        if (window !== opened) return;
        window = null;
        opened.destroy();
        throw error;
    }
}

export async function stopMic() {
    clearInterval(timer);
    await take();
    const closed = window;
    window = null;
    closed?.destroy();
}
