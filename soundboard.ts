/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { showToast } from "@webpack/common";

import { Native } from "./ipc";
import type { SoundboardPlay } from "./timeline";

// Used until the real length of a sound is known
export const DEFAULT_SOUND_MS = 2000;

export const soundUrl = (soundId: string) => `https://cdn.discordapp.com/soundboard-sounds/${soundId}`;
export const emojiUrl = (emojiId: string) => `https://cdn.discordapp.com/emojis/${emojiId}.webp?size=32`;

const durations = new Map<string, Promise<number>>();
let decoder: OfflineAudioContext | null = null;

// The original file tells how long the sound plays, which is how long it is audible in the recording
export function soundDuration(soundId: string) {
    let duration = durations.get(soundId);
    if (!duration) {
        duration = fetch(soundUrl(soundId))
            .then(r => r.arrayBuffer())
            .then(data => (decoder ??= new OfflineAudioContext(1, 1, 48000)).decodeAudioData(data))
            .then(buffer => buffer.duration * 1000)
            .catch(() => DEFAULT_SOUND_MS);
        durations.set(soundId, duration);
    }
    return duration;
}

let playing: HTMLAudioElement | null = null;

// Plays the clean original file. It runs inside Discord, so the recorder is told to leave it out like viewer playback
export function playSound(play: SoundboardPlay) {
    playing?.pause();
    const audio = new Audio(soundUrl(play.soundId));
    audio.volume = Math.min(1, Math.max(0, play.volume));
    // pause arrives late for a sound replaced by a new one, so only the current sound may end the recording gap
    const done = () => {
        if (playing !== audio) return;
        playing = null;
        Native.setViewerPlayback(false);
    };
    audio.onended = done;
    audio.onpause = done;
    audio.onerror = () => {
        done();
        showToast({ text: "This sound is no longer available on Discord", variant: "critical" });
    };
    playing = audio;
    Native.setViewerPlayback(true);
    audio.play().catch(done);
}

export async function downloadSound(play: SoundboardPlay) {
    try {
        const response = await fetch(soundUrl(play.soundId));
        if (!response.ok) throw new Error(String(response.status));
        const extension = response.headers.get("content-type")?.includes("ogg") ? "ogg" : "mp3";
        const path = await Native.saveSound(`${play.name}.${extension}`, new Uint8Array(await response.arrayBuffer()));
        if (path) showToast({ text: `Saved ${play.name}`, variant: "success" });
    } catch {
        showToast({ text: "This sound is no longer available on Discord", variant: "critical" });
    }
}
