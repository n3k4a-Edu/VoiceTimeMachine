/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChannelStore, GuildMemberStore, GuildRoleStore, MessageStore, UserStore } from "@webpack/common";

import { ensureParticipant, onRecordingChannelChange, pushEvent, recordingChannel, recordingGuild } from "./events";
import type { ChatAttachment } from "./types";

// Discord re-sends typing every few seconds while someone types and drops the indicator after 10 s without one
const TYPING_TIMEOUT_MS = 10_000;
const MAX_CONTENT = 2000;
const MAX_REPLY_QUOTE = 200;

// Messages arrive as raw gateway JSON
export interface RawMessage {
    id: string;
    channel_id?: string;
    content?: string;
    author?: { id: string; };
    attachments?: { filename: string; content_type?: string; size: number; url: string; }[];
    sticker_items?: { name: string; }[];
    embeds?: { type?: string; title?: string; url?: string; provider?: { name?: string; }; }[];
    referenced_message?: RawMessage | null;
}

export interface RawEmoji {
    id?: string | null;
    name?: string | null;
}

const typing = new Map<string, ReturnType<typeof setTimeout>>();
// Author and text of messages seen while recording, so an edit or delete can say whose message it was and what it said
const seen = new Map<string, { userId: string; content: string; }>();

function nameOf(userId: string, guildId: string | null) {
    const user = UserStore.getUser(userId);
    return (guildId && GuildMemberStore.getNick(guildId, userId)) || user?.globalName || user?.username || "unknown";
}

// Turns mentions, channel links, custom emoji and timestamps into the text Discord shows for them
function readable(content: string, guildId: string | null) {
    return content
        .replace(/<@!?(\d+)>/g, (_, id: string) => `@${nameOf(id, guildId)}`)
        .replace(/<@&(\d+)>/g, (_, id: string) => `@${(guildId && GuildRoleStore.getRole(guildId, id)?.name) || "role"}`)
        .replace(/<#(\d+)>/g, (_, id: string) => `#${ChannelStore.getChannel(id)?.name ?? "channel"}`)
        .replace(/<a?:(\w+):\d+>/g, ":$1:")
        .replace(/<t:(\d+)(?::\w)?>/g, (_, seconds: string) => new Date(Number(seconds) * 1000).toLocaleString())
        .slice(0, MAX_CONTENT);
}

function attachmentKind(contentType = ""): ChatAttachment["kind"] {
    if (contentType.startsWith("image/")) return "image";
    if (contentType.startsWith("video/")) return "video";
    if (contentType.startsWith("audio/")) return "audio";
    return "file";
}

// GIFs, images and link previews, described the way someone would say what was sent
function describeEmbed(embed: NonNullable<RawMessage["embeds"]>[number]) {
    if (embed.type === "gifv") return "GIF";
    if (embed.type === "image") return "Image";
    if (embed.type === "video") return embed.title || "Video";
    return embed.title || embed.provider?.name || embed.url || null;
}

function startTyping(userId: string) {
    const timer = typing.get(userId);
    if (timer) clearTimeout(timer);
    else pushEvent({ t: Date.now(), type: "typing", userId, on: true });
    typing.set(userId, setTimeout(() => stopTyping(userId), TYPING_TIMEOUT_MS));
}

function stopTyping(userId: string) {
    const timer = typing.get(userId);
    if (!timer) return;
    clearTimeout(timer);
    typing.delete(userId);
    pushEvent({ t: Date.now(), type: "typing", userId, on: false });
}

// Whoever was typing stops with the old channel, and its messages are no longer ours to follow
onRecordingChannelChange(() => {
    [...typing.keys()].forEach(stopTyping);
    seen.clear();
});

export function onMessageCreate(channelId: string, message: RawMessage | undefined, optimistic?: boolean) {
    if (optimistic || !message?.author || channelId !== recordingChannel()) return;
    const userId = message.author.id;
    const guildId = recordingGuild();
    stopTyping(userId);

    const content = readable(message.content ?? "", guildId);
    seen.set(message.id, { userId, content });
    const reply = message.referenced_message;
    if (reply?.author) ensureParticipant(reply.author.id);

    pushEvent({
        t: Date.now(),
        type: "message",
        userId,
        messageId: message.id,
        content,
        attachments: (message.attachments ?? []).map(a => ({ name: a.filename, kind: attachmentKind(a.content_type), url: a.url, size: a.size })),
        stickers: (message.sticker_items ?? []).map(s => s.name),
        embeds: (message.embeds ?? []).map(describeEmbed).filter((e): e is string => !!e),
        replyTo: reply?.author ? { userId: reply.author.id, content: readable(reply.content ?? "", guildId).slice(0, MAX_REPLY_QUOTE) } : null
    });
}

// Updates also arrive when only a link preview loads; those carry no text and are not edits
export function onMessageUpdate(message: RawMessage | undefined) {
    if (!message || message.channel_id !== recordingChannel() || message.content == null) return;
    const known = seen.get(message.id);
    const content = readable(message.content, recordingGuild());
    const userId = message.author?.id ?? known?.userId;
    if (!userId || known?.content === content) return;

    seen.set(message.id, { userId, content });
    pushEvent({ t: Date.now(), type: "message-edit", userId, messageId: message.id, content });
}

export function onMessageDelete(channelId: string, messageIds: string[]) {
    if (channelId !== recordingChannel()) return;
    for (const messageId of messageIds) {
        const stored = MessageStore.getMessage(channelId, messageId);
        const known = seen.get(messageId) ?? (stored && { userId: stored.author.id, content: readable(stored.content, recordingGuild()) });
        if (!known) continue;
        seen.delete(messageId);
        pushEvent({ t: Date.now(), type: "message-delete", userId: known.userId, messageId, content: known.content });
    }
}

export function onTyping(channelId: string, userId: string | undefined, on: boolean) {
    if (!userId || channelId !== recordingChannel()) return;
    if (on) startTyping(userId);
    else stopTyping(userId);
}

export function onReaction(channelId: string, messageId: string, userId: string | undefined, emoji: RawEmoji | undefined, added: boolean) {
    if (!userId || channelId !== recordingChannel()) return;
    pushEvent({ t: Date.now(), type: "reaction", userId, messageId, emoji: emoji?.name ?? "❔", emojiId: emoji?.id ?? null, added });
}
