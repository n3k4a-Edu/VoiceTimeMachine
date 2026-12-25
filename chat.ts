/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChannelStore, GuildMemberStore, GuildRoleStore, MessageStore, UserStore } from "@webpack/common";

import { blobToDataUrl, ensureParticipant, onRecordingChannelChange, pushEvent, recordingChannel, recordingGuild } from "./events";
import { lottieFrames } from "./lottie";
import type { ChatAttachment, ChatEmoji, ChatVisual } from "./types";

// Discord re-sends typing every few seconds while someone types and drops the indicator after 10 s without one
const TYPING_TIMEOUT_MS = 10_000;
const MAX_CONTENT = 2000;
const MAX_REPLY_QUOTE = 200;
// Pictures are kept as small copies: big enough to see what was sent, small enough to keep replays light
const PREVIEW_SIZE = 400;
const PREVIEW_TIMEOUT_MS = 8000;
// Sticker formats: 1 PNG, 2 APNG, 3 Lottie (Discord's drawn animations, a JSON file), 4 GIF
const APNG_STICKER = 2;
const LOTTIE_STICKER = 3;
const GIF_STICKER = 4;
// Animated files bigger than this keep only their first frame, so a sticker spam can't bloat a replay
const MAX_ANIMATION_BYTES = 600 * 1024;
const EMOJI_SIZE = 48;
const EMOJI_TOKEN = /<(a?):(\w+):(\d+)>/g;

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
    animated?: boolean;
}

const typing = new Map<string, ReturnType<typeof setTimeout>>();
// Author and text of messages seen while recording, so an edit or delete can say whose message it was and what it said
const seen = new Map<string, { userId: string; content: string; hasEmbeds: boolean; }>();

function nameOf(userId: string, guildId: string | null) {
    const user = UserStore.getUser(userId);
    return (guildId && GuildMemberStore.getNick(guildId, userId)) || user?.globalName || user?.username || "unknown";
}

// Turns mentions, channel links and timestamps into the text Discord shows for them.
// Custom emoji keep their <:name:id> token, so they can be drawn as pictures where they sit
function readable(content: string, guildId: string | null) {
    return content
        .replace(/<@!?(\d+)>/g, (_, id: string) => `@${nameOf(id, guildId)}`)
        .replace(/<@&(\d+)>/g, (_, id: string) => `@${(guildId && GuildRoleStore.getRole(guildId, id)?.name) || "role"}`)
        .replace(/<#(\d+)>/g, (_, id: string) => `#${ChannelStore.getChannel(id)?.name ?? "channel"}`)
        .replace(/<t:(\d+)(?::\w)?>/g, (_, seconds: string) => new Date(Number(seconds) * 1000).toLocaleString())
        .slice(0, MAX_CONTENT);
}

async function fetchBlob(url: string) {
    const response = await Promise.race([
        fetch(url),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), PREVIEW_TIMEOUT_MS))
    ]);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.blob();
}

// Keeps a copy of each custom emoji, animated ones as their animation, in case the emoji is deleted later
function readEmojis(content: string): Promise<ChatEmoji[]> {
    const found = new Map<string, { name: string; animated: boolean; }>();
    for (const [, animated, name, id] of content.matchAll(EMOJI_TOKEN)) found.set(id, { name, animated: animated === "a" });
    return Promise.all([...found].map(async ([id, { name, animated }]) => {
        let image: string | null = null;
        try {
            const blob = await fetchBlob(`https://cdn.discordapp.com/emojis/${id}.${animated ? "gif" : "webp"}?size=${EMOJI_SIZE}`);
            if (blob.size <= MAX_ANIMATION_BYTES) image = await blobToDataUrl(blob);
        } catch { }
        return { id, name, animated, image };
    }));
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
export function sizedUrl(url: string, width?: number, height?: number) {
    const scale = width && height ? Math.min(1, PREVIEW_SIZE / Math.max(width, height)) : 1;
    const params = width && height ? `width=${Math.round(width * scale)}&height=${Math.round(height * scale)}` : `width=${PREVIEW_SIZE}`;
    return `${url}${url.includes("?") ? "&" : "?"}${params}&format=webp`;
}

// Discord's file links expire after about a day, so a small copy of every picture is kept with the replay.
// Videos and GIFs keep their first frame
export async function makePreview(url: string | undefined): Promise<string | null> {
    if (!url) return null;
    try {
        return await previewOf(await fetchBlob(url));
    } catch {
        return null;
    }
}

async function previewOf(source: Blob | HTMLCanvasElement): Promise<string | null> {
    try {
        const bitmap = await createImageBitmap(source);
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

// Static stickers keep a picture. Animated ones also keep the animation: the APNG or GIF file, or the Lottie JSON
// Discord draws its own stickers from, with a first frame rendered for places that can't animate
async function readSticker(sticker: NonNullable<RawMessage["sticker_items"]>[number]): Promise<ChatVisual> {
    const label = sticker.name;
    try {
        if (sticker.format_type === LOTTIE_STICKER) {
            const json = await (await fetchBlob(`https://discord.com/stickers/${sticker.id}.json`)).text();
            if (json.length > MAX_ANIMATION_BYTES) return { label, preview: null };
            const frames = lottieFrames(json, 160);
            frames?.draw(0);
            const preview = frames ? await previewOf(frames.canvas) : null;
            frames?.destroy();
            return { label, preview, lottie: json };
        }
        const animated = sticker.format_type === APNG_STICKER || sticker.format_type === GIF_STICKER;
        const blob = await fetchBlob(`https://media.discordapp.net/stickers/${sticker.id}.${sticker.format_type === GIF_STICKER ? "gif" : "png"}?size=160${animated ? "&animated=true" : ""}`);
        return {
            label,
            preview: await previewOf(blob),
            animated: animated && blob.size <= MAX_ANIMATION_BYTES ? await blobToDataUrl(blob) : null
        };
    } catch {
        return { label, preview: null };
    }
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

    const [attachments, stickers, embeds, emojis] = await Promise.all([
        Promise.all((message.attachments ?? []).map(readAttachment)),
        Promise.all((message.sticker_items ?? []).map(readSticker)),
        Promise.all((message.embeds ?? []).map(readEmbed)),
        readEmojis(content)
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
        emojis,
        replyTo: reply?.author ? { userId: reply.author.id, content: readable(reply.content ?? "", guildId).replace(EMOJI_TOKEN, ":$2:").slice(0, MAX_REPLY_QUOTE) } : null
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
            const emojis = await readEmojis(content);
            if (recordingChannel() === channelId) pushEvent({ t, type: "message-edit", userId, messageId: message.id, content, emojis });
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
    pushEvent({ t: Date.now(), type: "reaction", userId, messageId, emoji: emoji?.name ?? "❔", emojiId: emoji?.id ?? null, animated: !!emoji?.animated, added });
}
