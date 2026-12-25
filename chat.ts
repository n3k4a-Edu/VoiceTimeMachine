/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChannelStore, GuildMemberStore, GuildRoleStore, MessageStore, UserStore } from "@webpack/common";

import { blobToDataUrl, ensureParticipant, onRecordingChannelChange, pushEvent, recordingChannel, recordingGuild } from "./events";
import type { ChatAttachment, ChatVisual } from "./types";

// Discord re-sends typing every few seconds while someone types and drops the indicator after 10 s without one
const TYPING_TIMEOUT_MS = 10_000;
const MAX_CONTENT = 2000;
const MAX_REPLY_QUOTE = 200;
// Pictures are kept as small copies: big enough to see what was sent, small enough to keep replays light
const PREVIEW_SIZE = 400;
const PREVIEW_TIMEOUT_MS = 8000;
// Sticker formats: 1 PNG, 2 APNG, 3 Lottie (an animation file, no picture), 4 GIF
const LOTTIE_STICKER = 3;

// Messages arrive as raw gateway JSON
export interface RawMessage {
    id: string;
    channel_id?: string;
    content?: string;
    author?: { id: string; };
    attachments?: { filename: string; content_type?: string; size: number; url: string; proxy_url?: string; width?: number; height?: number; }[];
    sticker_items?: { id: string; name: string; format_type?: number; }[];
    embeds?: { type?: string; title?: string; url?: string; provider?: { name?: string; }; thumbnail?: { proxy_url?: string; url?: string; }; image?: { proxy_url?: string; url?: string; }; }[];
    referenced_message?: RawMessage | null;
}

export interface RawEmoji {
    id?: string | null;
    name?: string | null;
}

const typing = new Map<string, ReturnType<typeof setTimeout>>();
// Author and text of messages seen while recording, so an edit or delete can say whose message it was and what it said
const seen = new Map<string, { userId: string; content: string; hasEmbeds: boolean; }>();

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

// Asks Discord's media proxy for a resized picture, so big uploads are not downloaded whole
function sizedUrl(url: string, width?: number, height?: number) {
    const scale = width && height ? Math.min(1, PREVIEW_SIZE / Math.max(width, height)) : 1;
    const params = width && height ? `width=${Math.round(width * scale)}&height=${Math.round(height * scale)}` : `width=${PREVIEW_SIZE}`;
    return `${url}${url.includes("?") ? "&" : "?"}${params}&format=webp`;
}

// Discord's file links expire after about a day, so a small copy of every picture is kept with the replay.
// Videos and GIFs keep their first frame
async function makePreview(url: string | undefined): Promise<string | null> {
    if (!url) return null;
    try {
        const response = await Promise.race([
            fetch(url),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), PREVIEW_TIMEOUT_MS))
        ]);
        if (!response.ok) return null;
        const bitmap = await createImageBitmap(await response.blob());
        const scale = Math.min(1, PREVIEW_SIZE / Math.max(bitmap.width, bitmap.height));
        const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
        canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close();
        return await blobToDataUrl(await canvas.convertToBlob({ type: "image/webp", quality: 0.8 }));
    } catch {
        return null;
    }
}

async function readAttachment(a: NonNullable<RawMessage["attachments"]>[number]): Promise<ChatAttachment> {
    const kind = attachmentKind(a.content_type);
    const hasPicture = (kind === "image" || kind === "video") && a.proxy_url;
    return {
        name: a.filename,
        kind,
        url: a.url,
        size: a.size,
        preview: hasPicture ? await makePreview(sizedUrl(a.proxy_url!, a.width, a.height)) : null
    };
}

async function readEmbed(embed: NonNullable<RawMessage["embeds"]>[number]): Promise<ChatVisual | null> {
    const label = describeEmbed(embed);
    if (!label) return null;
    const picture = embed.thumbnail?.proxy_url ?? embed.image?.proxy_url;
    const visual = embed.type === "gifv" || embed.type === "image" || embed.type === "video";
    return { label, preview: visual && picture ? await makePreview(sizedUrl(picture)) : null };
}

async function readSticker(sticker: NonNullable<RawMessage["sticker_items"]>[number]): Promise<ChatVisual> {
    const preview = sticker.format_type === LOTTIE_STICKER
        ? null
        : await makePreview(`https://media.discordapp.net/stickers/${sticker.id}.${sticker.format_type === 4 ? "gif" : "png"}?size=160`);
    return { label: sticker.name, preview };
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

// Pictures are copied before the message is recorded; it keeps the time it arrived
export async function onMessageCreate(channelId: string, message: RawMessage | undefined, optimistic?: boolean) {
    if (optimistic || !message?.author || channelId !== recordingChannel()) return;
    const t = Date.now();
    const userId = message.author.id;
    const guildId = recordingGuild();
    stopTyping(userId);

    const content = readable(message.content ?? "", guildId);
    seen.set(message.id, { userId, content, hasEmbeds: !!message.embeds?.length });
    const reply = message.referenced_message;
    if (reply?.author) ensureParticipant(reply.author.id);

    const [attachments, stickers, embeds] = await Promise.all([
        Promise.all((message.attachments ?? []).map(readAttachment)),
        Promise.all((message.sticker_items ?? []).map(readSticker)),
        Promise.all((message.embeds ?? []).map(readEmbed))
    ]);
    if (channelId !== recordingChannel()) return;

    pushEvent({
        t,
        type: "message",
        userId,
        messageId: message.id,
        content,
        attachments,
        stickers,
        embeds: embeds.filter((e): e is ChatVisual => !!e),
        replyTo: reply?.author ? { userId: reply.author.id, content: readable(reply.content ?? "", guildId).slice(0, MAX_REPLY_QUOTE) } : null
    });
}

// Updates bring edits, and also link previews and GIFs that load after the message was sent
export async function onMessageUpdate(message: RawMessage | undefined) {
    const channelId = recordingChannel();
    if (!message || message.channel_id !== channelId) return;
    const known = seen.get(message.id);
    const userId = message.author?.id ?? known?.userId;
    if (!userId) return;
    const t = Date.now();

    if (message.content != null) {
        const content = readable(message.content, recordingGuild());
        if (known?.content !== content) {
            if (known) known.content = content;
            else seen.set(message.id, { userId, content, hasEmbeds: false });
            pushEvent({ t, type: "message-edit", userId, messageId: message.id, content });
        }
    }

    if (known && !known.hasEmbeds && message.embeds?.length) {
        known.hasEmbeds = true;
        const embeds = (await Promise.all(message.embeds.map(readEmbed))).filter((e): e is ChatVisual => !!e);
        if (embeds.length && recordingChannel() === channelId) pushEvent({ t, type: "message-embeds", userId, messageId: message.id, embeds });
    }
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
