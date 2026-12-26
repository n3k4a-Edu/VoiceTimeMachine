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
let parts = [], isOn = false;
function take() { const taken = parts; parts = []; return taken; }
function setOn(on) { isOn = on; }
const ready = (async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    const context = new AudioContext({ sampleRate: ${SAMPLE_RATE} }), source = context.createMediaStreamSource(stream), processor = context.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = ({ inputBuffer }) => {
        if (!isOn) return;
        const input = inputBuffer.getChannelData(0), pcm = Int16Array.from(input, sample => Math.max(-1, Math.min(1, sample)) * 32767);
        parts.push({ startMs: Date.now() - input.length * 1000 / ${SAMPLE_RATE}, pcm: new Uint8Array(pcm.buffer).toBase64() });
    };
    source.connect(processor);
    processor.connect(context.destination);
    // Chromium drops what nothing refers to
    window.nodes = [source, processor];
    return true;
})();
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
    if (!parts.length) return;
    pushMic(NO_EVENT, parts[0].startMs, Buffer.concat(parts.map(({ pcm }) => Buffer.from(pcm, "base64"))));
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
