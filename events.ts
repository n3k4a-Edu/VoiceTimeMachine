/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChannelStore, GuildMemberStore, UserStore, VoiceStateStore } from "@webpack/common";

import type { Participant, ReplayEvent, VoiceFlags } from "./types";

const FLUSH_INTERVAL_MS = 500;
// Speaking flags: 1 = voice, 2 = soundshare, 4 = priority speaker
const SPEAKING_VOICE = 1;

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
}

let sinks: Sinks | null = null;
let channelId: string | null = null;
let guildId: string | null = null;
let queue: ReplayEvent[] = [];
let flushTimer: ReturnType<typeof setInterval> | null = null;
const lastVoice = new Map<string, VoiceFlags>();
const speaking = new Map<string, boolean>();
const knownParticipants = new Set<string>();

function flush() {
    if (!sinks || !queue.length) return;
    const batch = queue;
    queue = [];
    sinks.pushEvents(batch).catch(() => { });
}

const sameFlags = (a: VoiceFlags, b: VoiceFlags) =>
    a.inChannel === b.inChannel && a.mute === b.mute && a.deaf === b.deaf && a.selfMute === b.selfMute
    && a.selfDeaf === b.selfDeaf && a.video === b.video && a.stream === b.stream;

const flagsOf = (state: VoiceStateLike, inChannel: boolean): VoiceFlags => ({
    inChannel,
    mute: !!state.mute,
    deaf: !!state.deaf,
    selfMute: !!state.selfMute,
    selfDeaf: !!state.selfDeaf,
    video: !!state.selfVideo,
    stream: !!state.selfStream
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

function ensureParticipant(userId: string) {
    if (knownParticipants.has(userId)) return;
    knownParticipants.add(userId);
    resolveParticipant(userId, guildId);
}

function recordSpeaking(userId: string, on: boolean) {
    if ((speaking.get(userId) ?? false) === on) return;
    speaking.set(userId, on);
    queue.push({ t: Date.now(), type: "speaking", userId, on });
}

function recordVoice(userId: string, flags: VoiceFlags) {
    const previous = lastVoice.get(userId);
    if (previous && sameFlags(previous, flags)) return;

    lastVoice.set(userId, flags);
    queue.push({ t: Date.now(), type: "voice", userId, ...flags });
    ensureParticipant(userId);
    if (!flags.inChannel) recordSpeaking(userId, false);
}

export function startEvents(newSinks: Sinks) {
    sinks = newSinks;
    if (!flushTimer) flushTimer = setInterval(flush, FLUSH_INTERVAL_MS);
}

export function stopEvents() {
    if (flushTimer) clearInterval(flushTimer);
    flushTimer = null;
    flush();
    sinks = null;
    channelId = null;
    lastVoice.clear();
    speaking.clear();
    knownParticipants.clear();
}

// Records who is in the channel right now. freshSession means the native buffer was just cleared and needs a new snapshot
export function setEventChannel(id: string | null, freshSession: boolean) {
    if (id === channelId && !freshSession) return;

    if (channelId && channelId !== id) {
        for (const [userId, flags] of lastVoice) if (flags.inChannel) recordVoice(userId, { ...flags, inChannel: false });
    }

    channelId = id;
    guildId = id ? ChannelStore.getChannel(id)?.guild_id ?? null : null;
    lastVoice.clear();
    speaking.clear();
    // Names and avatars can differ per server
    knownParticipants.clear();
    if (!id) return;

    for (const state of Object.values(VoiceStateStore.getVoiceStatesForChannel(id) ?? {}) as VoiceStateLike[]) {
        recordVoice(state.userId, flagsOf(state, true));
    }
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
    if (!channelId || context !== "default" || !lastVoice.get(userId)?.inChannel) return;
    recordSpeaking(userId, (speakingFlags & SPEAKING_VOICE) !== 0);
}
