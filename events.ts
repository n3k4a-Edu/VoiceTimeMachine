/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { findStoreLazy } from "@webpack";
import { ChannelStore, GuildMemberStore, UserStore, VoiceStateStore } from "@webpack/common";

import { isExcluded } from "./excluded";
import type { Participant, ReplayEvent, VoiceFlags } from "./types";

const FLUSH_INTERVAL_MS = 500;
// Speaking flags: 1 = voice, 2 = soundshare (screen share audio), 4 = priority speaker
const SPEAKING_VOICE = 1;
const SPEAKING_SOUNDSHARE = 2;

interface ActiveStream {
    streamType: string;
    guildId: string | null;
    channelId: string;
    ownerId: string;
}

const ApplicationStreamingStore = findStoreLazy("ApplicationStreamingStore") as {
    getAllActiveStreamsForChannel(channelId: string): ActiveStream[];
    getViewerIds(streamKey: string): string[];
};

const SpeakingStore = findStoreLazy("SpeakingStore") as { isSpeaking(userId: string): boolean; };

interface Sinks {
    pushEvents(events: ReplayEvent[]): Promise<unknown>;
    pushParticipants(participants: Participant[]): Promise<unknown>;
}

interface VoiceStateLike {
    userId: string;
    channelId?: string | null;
    mute?: boolean;
    deaf?: boolean;
    selfMute?: boolean;
    selfDeaf?: boolean;
    selfVideo?: boolean;
    selfStream?: boolean;
    suppress?: boolean;
}

let sinks: Sinks | null = null;
let channelId: string | null = null;
let guildId: string | null = null;
let queue: ReplayEvent[] = [];
let flushTimer: ReturnType<typeof setInterval> | null = null;
const lastVoice = new Map<string, VoiceFlags>();
const speaking = new Map<string, boolean>();
const screenAudio = new Map<string, boolean>();
const watching = new Map<string, boolean>();
const knownParticipants = new Set<string>();
const channelChangeListeners = new Set<() => void>();

function flush() {
    if (!sinks || !queue.length) return;
    const batch = queue;
    queue = [];
    sinks.pushEvents(batch).catch(() => { });
}

const sameFlags = (a: VoiceFlags, b: VoiceFlags) =>
    a.inChannel === b.inChannel && a.mute === b.mute && a.deaf === b.deaf && a.selfMute === b.selfMute
    && a.selfDeaf === b.selfDeaf && a.video === b.video && a.stream === b.stream && a.suppress === b.suppress;

const flagsOf = (state: VoiceStateLike, inChannel: boolean): VoiceFlags => ({
    inChannel,
    mute: !!state.mute,
    deaf: !!state.deaf,
    selfMute: !!state.selfMute,
    selfDeaf: !!state.selfDeaf,
    video: !!state.selfVideo,
    stream: !!state.selfStream,
    suppress: !!state.suppress
});

export function blobToDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });
}

// Avatars are embedded so replays still show the right picture after someone changes theirs
async function resolveParticipant(userId: string, inGuild: string | null) {
    const user = UserStore.getUser(userId);
    const nick = inGuild ? GuildMemberStore.getNick(inGuild, userId) : null;

    let avatar: string | null = null;
    try {
        const url = user?.getAvatarURL(inGuild ?? undefined, 64, false);
        if (url) avatar = await blobToDataUrl(await (await fetch(url)).blob());
    } catch { }

    sinks?.pushParticipants([{
        id: userId,
        name: nick || user?.globalName || user?.username || "Unknown user",
        username: user?.username ?? userId,
        avatar
    }]).catch(() => { });
}

export function ensureParticipant(userId: string) {
    if (knownParticipants.has(userId)) return;
    knownParticipants.add(userId);
    resolveParticipant(userId, guildId);
}

function recordToggle(state: Map<string, boolean>, type: "speaking" | "screen-audio" | "watching", userId: string, on: boolean) {
    if ((state.get(userId) ?? false) === on) return;
    state.set(userId, on);
    queue.push({ t: Date.now(), type, userId, on });
    // Their voice has to be out of the recording before it is written anywhere
    if (type === "speaking" && isExcluded(userId)) flush();
}

const recordSpeaking = (userId: string, on: boolean) => recordToggle(speaking, "speaking", userId, on);

// Everything tied to a person's screen share ends when they stop sharing or leave
function endScreenShare(userId: string) {
    recordToggle(screenAudio, "screen-audio", userId, false);
    recordToggle(watching, "watching", userId, false);
}

const streamKeyOf = (s: ActiveStream) => s.streamType === "guild" ? `guild:${s.guildId}:${s.channelId}:${s.ownerId}` : `call:${s.channelId}:${s.ownerId}`;

function recordVoice(userId: string, flags: VoiceFlags) {
    const previous = lastVoice.get(userId);
    if (previous && sameFlags(previous, flags)) return;

    lastVoice.set(userId, flags);
    queue.push({ t: Date.now(), type: "voice", userId, ...flags });
    ensureParticipant(userId);
    if (!flags.inChannel) recordSpeaking(userId, false);
    if (!flags.inChannel || !flags.stream) endScreenShare(userId);
}

export const recordingChannel = () => channelId;
export const recordingGuild = () => guildId;

// For events recorded elsewhere, like chat. Dropped while no voice channel is being recorded
export function pushEvent(event: ReplayEvent) {
    if (!channelId) return;
    queue.push(event);
    ensureParticipant(event.userId);
}

// Runs before the recorded channel changes or recording stops, while the old channel is still current
export function onRecordingChannelChange(listener: () => void) {
    channelChangeListeners.add(listener);
}

export function startEvents(newSinks: Sinks) {
    sinks = newSinks;
    if (!flushTimer) flushTimer = setInterval(flush, FLUSH_INTERVAL_MS);
}

export function stopEvents() {
    channelChangeListeners.forEach(listener => listener());
    if (flushTimer) clearInterval(flushTimer);
    flushTimer = null;
    flush();
    sinks = null;
    channelId = null;
    lastVoice.clear();
    speaking.clear();
    screenAudio.clear();
    watching.clear();
    knownParticipants.clear();
}

// Records who is in the channel right now. freshSession means the native buffer was just cleared and needs a new snapshot
export function setEventChannel(id: string | null, freshSession: boolean) {
    if (id === channelId && !freshSession) return;
    channelChangeListeners.forEach(listener => listener());

    if (channelId && channelId !== id) {
        for (const [userId, flags] of lastVoice) if (flags.inChannel) recordVoice(userId, { ...flags, inChannel: false });
    }

    channelId = id;
    guildId = id ? ChannelStore.getChannel(id)?.guild_id ?? null : null;
    lastVoice.clear();
    speaking.clear();
    screenAudio.clear();
    watching.clear();
    // Names and avatars can differ per server
    knownParticipants.clear();
    // Recording stops right after this, and what arrives later is dropped
    if (!id) return flush();

    for (const state of Object.values(VoiceStateStore.getVoiceStatesForChannel(id) ?? {}) as VoiceStateLike[]) {
        recordVoice(state.userId, flagsOf(state, true));
        // Discord only tells when that changes, and somebody can be in the middle of a sentence
        if (SpeakingStore.isSpeaking(state.userId)) recordSpeaking(state.userId, true);
    }

    // Streams you were already watching before capture started
    try {
        const me = UserStore.getCurrentUser()?.id;
        for (const stream of ApplicationStreamingStore.getAllActiveStreamsForChannel(id) ?? []) {
            if (me && ApplicationStreamingStore.getViewerIds(streamKeyOf(stream)).includes(me)) recordToggle(watching, "watching", stream.ownerId, true);
        }
    } catch { }
}

export function onVoiceStateUpdates(voiceStates: VoiceStateLike[]) {
    if (!channelId) return;

    for (const state of voiceStates) {
        if (state.channelId === channelId) {
            recordVoice(state.userId, flagsOf(state, true));
        } else {
            const previous = lastVoice.get(state.userId);
            if (previous?.inChannel) recordVoice(state.userId, { ...previous, inChannel: false });
        }
    }
}

export function onSpeaking(userId: string, speakingFlags: number, context: string) {
    if (!channelId || !lastVoice.get(userId)?.inChannel) return;

    // Screen share audio arrives on the stream connection, or flagged as soundshare on the voice connection
    const isStream = context !== "default";
    const screenOn = isStream ? speakingFlags !== 0 : (speakingFlags & SPEAKING_SOUNDSHARE) !== 0;
    if (isStream || screenOn || screenAudio.get(userId)) recordToggle(screenAudio, "screen-audio", userId, screenOn);

    if (!isStream) recordSpeaking(userId, (speakingFlags & SPEAKING_VOICE) !== 0);
}

export interface SoundboardEffect {
    channelId: string;
    userId: string;
    soundId?: string;
    soundName?: string;
    soundVolume?: number;
    emoji?: { id?: string | null; name?: string | null; } | null;
}

export function onSoundboard({ channelId: effectChannel, userId, soundId, soundName, soundVolume, emoji }: SoundboardEffect) {
    if (!channelId || effectChannel !== channelId || !soundId) return;
    ensureParticipant(userId);
    queue.push({
        t: Date.now(),
        type: "soundboard",
        userId,
        soundId: String(soundId),
        name: soundName || "Sound",
        emoji: emoji?.name ?? null,
        emojiId: emoji?.id ?? null,
        volume: soundVolume ?? 1
    });
}

// STREAM_WATCH, STREAM_CLOSE and STREAM_DELETE carry keys like "guild:<guild>:<channel>:<owner>"
export function onStreamWatch(streamKey: string | undefined, on: boolean) {
    if (!channelId || !streamKey) return;
    const parts = streamKey.split(":");
    if (parts[parts.length - 2] !== channelId) return;

    const ownerId = parts[parts.length - 1];
    recordToggle(watching, "watching", ownerId, on);
    if (!on) recordToggle(screenAudio, "screen-audio", ownerId, false);
}
