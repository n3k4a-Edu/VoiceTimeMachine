/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";
import { findStoreLazy } from "@webpack";
import { MediaEngineStore, UserStore } from "@webpack/common";

const SAMPLE_RATE = 48000;
const BUFFER_FRAMES = 4096;
const SEND_INTERVAL_MS = 500;
// Discord's speaking state lags the actual audio a little, so keep a short pre-roll and hangover
const PRE_ROLL_BUFFERS = 3;
const HANGOVER_MS = 300;

interface InputDevice {
    id?: string;
    name?: string;
}

const CHANGE_DELAY_MS = 1000;

const logger = new Logger("VoiceTimeMachine");
const SpeakingStore = findStoreLazy("SpeakingStore") as { isSpeaking(userId: string): boolean; };

type PushMic = (startMs: number, pcm: Uint8Array) => Promise<unknown>;

let stream: MediaStream | null = null;
let device: InputDevice = {};
let onTrackEnded = () => { };
let context: AudioContext | null = null;
// Chromium garbage collects audio nodes nothing in JS references, which silently stops onaudioprocess
let nodes: AudioNode[] = [];
let sendTimer: ReturnType<typeof setInterval> | null = null;
let flushPending: (() => void) | null = null;
let generation = 0;

function isTransmitting() {
    try {
        if (MediaEngineStore.isSelfMute() || MediaEngineStore.isSelfDeaf()) return false;
        return SpeakingStore.isSpeaking(UserStore.getCurrentUser().id);
    } catch {
        return false;
    }
}

// Discord's device ids come from its native voice engine, so match the selected device to the browser one by name
async function findInputDevice(): Promise<InputDevice> {
    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const selected = MediaEngineStore.getInputDevices()[MediaEngineStore.getInputDeviceId()];
        // The default device has a fixed id, and only its name tells which microphone it is right now
        const standard = { name: devices.find(d => d.kind === "audioinput" && d.deviceId === "default")?.label };
        if (!selected || selected.index === -1) return standard;

        const match = devices.find(d => d.kind === "audioinput" && d.deviceId !== "default" && d.deviceId !== "communications" && (d.label === selected.name || d.label.includes(selected.name)));
        return match ? { id: match.deviceId, name: match.label } : standard;
    } catch {
        return {};
    }
}

function toPcm16(input: Float32Array) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
        const s = input[i];
        out[i] = s >= 1 ? 32767 : s <= -1 ? -32768 : s * 32767;
    }
    return out;
}

export async function startMic(pushMic: PushMic) {
    if (stream) return;
    const startGeneration = ++generation;

    let newStream: MediaStream;
    const newDevice = await findInputDevice();
    try {
        newStream = await navigator.mediaDevices.getUserMedia({
            audio: {
                deviceId: newDevice.id ? { exact: newDevice.id } : undefined,
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
                channelCount: 1
            }
        });
    } catch (e) {
        logger.error("Could not open the microphone", e);
        return;
    }

    // stopMic ran while the mic was opening
    if (startGeneration !== generation) {
        newStream.getTracks().forEach(t => t.stop());
        return;
    }

    stream = newStream;
    device = newDevice;
    stream.getAudioTracks()[0]?.addEventListener("ended", () => onTrackEnded());
    context = new AudioContext({ sampleRate: SAMPLE_RATE });
    const source = context.createMediaStreamSource(stream);
    // ScriptProcessor is deprecated but works without loading a worklet module, which Discord's CSP may block
    const processor = context.createScriptProcessor(BUFFER_FRAMES, 1, 1);
    const silentSink = context.createGain();
    silentSink.gain.value = 0;

    const bufferMs = BUFFER_FRAMES * 1000 / SAMPLE_RATE;
    const preRoll: { startMs: number; pcm: Int16Array; }[] = [];
    let pending: { startMs: number; parts: Int16Array[]; frames: number; } | null = null;
    let liveUntil = 0;

    const queue = (startMs: number, pcm: Int16Array) => {
        const expected = pending ? pending.startMs + pending.frames * 1000 / SAMPLE_RATE : 0;
        if (!pending || Math.abs(startMs - expected) > bufferMs / 2) {
            flush();
            pending = { startMs, parts: [], frames: 0 };
        }
        pending.parts.push(pcm);
        pending.frames += pcm.length;
    };

    const flush = () => {
        if (!pending) return;
        const pcm = new Int16Array(pending.frames);
        let offset = 0;
        for (const part of pending.parts) {
            pcm.set(part, offset);
            offset += part.length;
        }
        pushMic(pending.startMs, new Uint8Array(pcm.buffer)).catch(() => { });
        pending = null;
    };

    processor.onaudioprocess = e => {
        const now = Date.now();
        const startMs = now - bufferMs - (context!.baseLatency ?? 0) * 1000;
        const pcm = toPcm16(e.inputBuffer.getChannelData(0));

        const wasLive = now <= liveUntil;
        if (isTransmitting()) liveUntil = now + HANGOVER_MS;

        if (now <= liveUntil) {
            if (!wasLive) for (const chunk of preRoll) queue(chunk.startMs, chunk.pcm);
            preRoll.length = 0;
            queue(startMs, pcm);
        } else {
            preRoll.push({ startMs, pcm });
            if (preRoll.length > PRE_ROLL_BUFFERS) preRoll.shift();
        }
    };

    source.connect(processor);
    processor.connect(silentSink);
    silentSink.connect(context.destination);
    nodes = [source, processor, silentSink];

    flushPending = flush;
    sendTimer = setInterval(flush, SEND_INTERVAL_MS);
}

// Whether Discord uses another microphone by now than the one that is recorded
export async function isMicOutdated() {
    if (stream?.getAudioTracks()[0]?.readyState !== "live") return true;
    const { id, name } = await findInputDevice();
    return id !== device.id || name !== device.name;
}

// Tells when a microphone was plugged in, unplugged or chosen in Discord. Windows reports one change several times
export function watchMicDevices(onChange: () => void) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = () => {
        clearTimeout(timer);
        timer = setTimeout(onChange, CHANGE_DELAY_MS);
    };
    let selected = MediaEngineStore.getInputDeviceId();
    const onStoreChange = () => {
        const current = MediaEngineStore.getInputDeviceId();
        if (current !== selected) changed();
        selected = current;
    };

    onTrackEnded = changed;
    navigator.mediaDevices.addEventListener("devicechange", changed);
    MediaEngineStore.addChangeListener(onStoreChange);
    return () => {
        clearTimeout(timer);
        onTrackEnded = () => { };
        navigator.mediaDevices.removeEventListener("devicechange", changed);
        MediaEngineStore.removeChangeListener(onStoreChange);
    };
}

export function stopMic() {
    generation++;
    if (sendTimer) clearInterval(sendTimer);
    sendTimer = null;
    flushPending?.();
    flushPending = null;
    nodes.forEach(node => node.disconnect());
    nodes = [];
    stream?.getTracks().forEach(t => t.stop());
    stream = null;
    context?.close().catch(() => { });
    context = null;
}
