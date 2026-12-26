/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { Context } from "@n3kcord/phoenix";

import { pushEvents, pushParticipants } from "../native";
import type { ReplayEvent, VoiceFlags } from "../types";

type AnyContext = Context<any>;
/** An event without its time. */
type Happening = ReplayEvent extends infer E ? E extends ReplayEvent ? Omit<E, "t"> : never : never;

const DISCORD_HOST = /(?:^|\.)(?:discordapp\.com|discordapp\.net|discord\.com)$/;
const FETCH_MS = 8000;
/** Bigger pictures are left out, so that they cannot bloat a replay. */
const MAX_PICTURE = 600 * 1024;
const TYPING_MS = 10_000;

/** The functions of native.ts are made for calls from Discord's window, which come with an event. Here there is none. */
export const NO_EVENT = null as any;

/** The call that is recorded now. */
export interface Call { context: AnyContext; channelId: string; guildId: string | null; }
let call: Call | null = null;
const voices = new Map<string, VoiceFlags>();
const known = new Set<string>();
const typing = new Map<string, () => void>();
const watched = new Set<string>();

export const currentCall = () => call;

/** Loads something from Discord. Null when that does not work or it is too big. */
export async function load(url: string): Promise<{ type: string; data: Buffer; } | null> {
    try {
        if (!DISCORD_HOST.test(new URL(url).hostname)) return null;
        const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(FETCH_MS) });
        if (!response.ok || Number(response.headers.get("content-length")) > MAX_PICTURE) return null;
        const data = Buffer.from(await response.arrayBuffer());
        return data.length > MAX_PICTURE ? null : { type: response.headers.get("content-type")?.split(";")[0] ?? "", data };
    } catch {
        return null;
    }
}

export async function loadPicture(url: string | null | undefined) {
    const file = url ? await load(url) : null;
    return file && /^image\/(?:png|jpeg|webp|gif)$/.test(file.type) ? `data:${file.type};base64,${file.data.toString("base64")}` : null;
}

export function nameOf({ cache }: AnyContext, userId: string, guildId: string | null) {
    const user = cache.users.get(userId);
    return (guildId && cache.member(guildId, userId)?.nick) || user?.global_name || user?.username || null;
}

async function introduce({ context, guildId }: Call, userId: string) {
    if (known.has(userId)) return;
    known.add(userId);
    const user = context.cache.users.get(userId), member = guildId ? context.cache.member(guildId, userId) : null;
    const participant = { id: userId, name: nameOf(context, userId, guildId) ?? "Unknown user", username: user?.username ?? userId };
    // Without a picture first, as the call can be saved before it is here
    pushParticipants(NO_EVENT, [{ ...participant, avatar: null }]);
    const base = "https://cdn.discordapp.com";
    const url = member?.avatar ? `${base}/guilds/${guildId}/users/${userId}/avatars/${member.avatar}.webp?size=64`
        : user?.avatar ? `${base}/avatars/${userId}/${user.avatar}.webp?size=64`
            : `${base}/embed/avatars/${(BigInt(userId) >> 22n) % 6n}.png`;
    const avatar = await loadPicture(url);
    // The name can be another one in the next call
    if (avatar && known.has(userId)) pushParticipants(NO_EVENT, [{ ...participant, avatar }]);
}

export function record(event: Happening, t = Date.now()) {
    if (!call) return;
    void introduce(call, event.userId);
    pushEvents(NO_EVENT, [{ ...event, t } as ReplayEvent]);
}

const flagsOf = (state: any): VoiceFlags => ({
    inChannel: true, mute: !!state.mute, deaf: !!state.deaf, selfMute: !!state.self_mute, selfDeaf: !!state.self_deaf,
    video: !!state.self_video, stream: !!state.self_stream, suppress: !!state.suppress
});

function setVoice(userId: string, flags: VoiceFlags | null) {
    const before = voices.get(userId);
    if (!flags && !before || JSON.stringify(flags) === JSON.stringify(before)) return;
    if (flags) voices.set(userId, flags);
    else voices.delete(userId);
    record({ type: "voice", userId, ...flags ?? { ...before!, inChannel: false } });
    if (!flags?.stream) setWatching(userId, false);
}

function setWatching(userId: string, on: boolean) {
    if (watched.has(userId) === on) return;
    if (on) watched.add(userId);
    else watched.delete(userId);
    record({ type: "watching", userId, on });
}

export function setTyping(userId: string, on: boolean) {
    const cancel = typing.get(userId);
    cancel?.();
    typing.delete(userId);
    if (on && call) typing.set(userId, call.context.after(TYPING_MS, () => setTyping(userId, false)));
    if (on !== !!cancel) record({ type: "typing", userId, on });
}

/** Ends what goes on in the call before, and notes who is in the new one. The recorder has to run already. */
export function followCall(next: Call | null) {
    for (const userId of [...typing.keys()]) setTyping(userId, false);
    for (const userId of [...voices.keys()]) setVoice(userId, null);
    known.clear();
    watched.clear();
    call = next;
    if (next) for (const [userId, state] of next.context.cache.voiceStates) if (state.channel_id === next.channelId) setVoice(userId, flagsOf(state));
}

/** Looks at everyone again after voice states changed. */
export function updateVoices() {
    if (!call) return;
    const { context: { cache }, channelId } = call;
    for (const userId of [...voices.keys()]) if (cache.voiceStates.get(userId)?.channel_id !== channelId) setVoice(userId, null);
    for (const [userId, state] of cache.voiceStates) if (state.channel_id === channelId) setVoice(userId, flagsOf(state));
}

/** Discord sends this when the user starts or stops watching a stream. The key ends with the channel and the streamer. */
export function onStream(key: unknown, on: boolean) {
    const [channelId, ownerId] = String(key).split(":").slice(-2);
    if (call && channelId === call.channelId && ownerId !== call.context.selfId) setWatching(ownerId, on);
}

export function onSoundboard(effect: any) {
    if (!call || String(effect.channel_id) !== call.channelId || effect.sound_id == null) return;
    record({
        type: "soundboard", userId: String(effect.user_id), soundId: String(effect.sound_id), name: effect.sound_name || "Sound",
        emoji: effect.emoji?.name ?? null, emojiId: effect.emoji?.id == null ? null : String(effect.emoji.id), volume: effect.sound_volume ?? 1
    });
}
