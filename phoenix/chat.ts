/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { ChatAttachment, ChatEmoji, ChatVisual } from "../types";
import { type Call, currentCall, load, loadPicture, nameOf, record, setTyping } from "./call";

const EMOJI = /<(a?):(\w+):(\d+)>/g;
const PREVIEW_SIZE = 400;
const LOTTIE = 3, GIF = 4;
const MAX_SEEN = 1000;

/** Whose messages these were and what they said, as a deleted one does not say it any more. */
const seen = new Map<string, { userId: string; content: string; hasEmbeds: boolean; }>();
export const forgetMessages = () => seen.clear();

function readable(content: string, { context, guildId }: Call) {
    const { cache } = context;
    return content
        .replace(/<@!?(\d+)>/g, (_, id) => `@${nameOf(context, id, guildId) ?? "unknown"}`)
        .replace(/<@&(\d+)>/g, (_, id) => `@${(guildId && cache.guilds.get(guildId)?.roles.get(id)?.name) || "role"}`)
        .replace(/<#(\d+)>/g, (_, id) => `#${cache.channels.get(id)?.name ?? "channel"}`)
        .replace(/<t:(\d+)(?::\w)?>/g, (_, seconds) => new Date(Number(seconds) * 1000).toLocaleString());
}

function sized(url: string, width?: number, height?: number) {
    const scale = width && height ? Math.min(1, PREVIEW_SIZE / Math.max(width, height)) : 0;
    const size = scale ? `width=${Math.round(width! * scale)}&height=${Math.round(height! * scale)}` : `width=${PREVIEW_SIZE}`;
    return `${url}${url.includes("?") ? "&" : "?"}${size}&format=webp`;
}

async function readAttachment({ filename, content_type: type = "", url, proxy_url: proxy, size, width, height }: any): Promise<ChatAttachment> {
    const kind = (["image", "video", "audio"] as const).find(kind => type.startsWith(`${kind}/`)) ?? "file";
    return { name: filename, kind, url, size, preview: proxy && (kind === "image" || kind === "video") ? await loadPicture(sized(proxy, width, height)) : null };
}

async function readEmbed({ type, title, provider, url, thumbnail, image }: any): Promise<ChatVisual[]> {
    const label = type === "gifv" ? "GIF" : type === "image" ? "Image" : title || (type === "video" ? "Video" : provider?.name || url);
    if (!label) return [];
    const picture = thumbnail?.proxy_url ?? image?.proxy_url;
    return [{ label, preview: picture && ["gifv", "image", "video"].includes(type) ? await loadPicture(sized(picture)) : null }];
}

async function readSticker({ id, name, format_type: format }: any): Promise<ChatVisual> {
    if (format === LOTTIE) return { label: name, preview: null, lottie: (await load(`https://discord.com/stickers/${id}.json`))?.data.toString() ?? null };
    return { label: name, preview: await loadPicture(`https://media.discordapp.net/stickers/${id}.${format === GIF ? "gif" : "png"}?size=160`) };
}

function readEmojis(content: string): Promise<ChatEmoji[]> {
    const found = new Map([...content.matchAll(EMOJI)].map(([, animated, name, id]) => [id, { id, name, animated: animated === "a" }]));
    return Promise.all([...found.values()].map(async emoji => ({ ...emoji, image: await loadPicture(`https://cdn.discordapp.com/emojis/${emoji.id}.${emoji.animated ? "gif" : "webp"}?size=48`) })));
}

const all = async <T, R>(items: T[] | undefined, read: (item: T) => Promise<R>) => Promise.all((items ?? []).map(read));

function remember(id: string, message: { userId: string; content: string; hasEmbeds: boolean; }) {
    seen.set(id, message);
    if (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value!);
}

/** The pictures are loaded first, and the message keeps the time at which it came. */
async function onCreate(message: any, call: Call) {
    const t = Date.now(), userId = message.author.id, content = readable(message.content ?? "", call), reply = message.referenced_message;
    setTyping(userId, false);
    remember(message.id, { userId, content, hasEmbeds: !!message.embeds?.length });
    const [attachments, stickers, embeds, emojis] = await Promise.all([all(message.attachments, readAttachment), all(message.sticker_items, readSticker), all(message.embeds, readEmbed), readEmojis(content)]);
    if (currentCall() !== call) return;
    record({
        type: "message", userId, messageId: message.id, content, attachments, stickers, embeds: embeds.flat(), emojis,
        replyTo: reply?.author ? { userId: reply.author.id, content: readable(reply.content ?? "", call).replace(EMOJI, ":$2:").slice(0, 200) } : null
    }, t);
}

async function onUpdate(message: any, call: Call) {
    const t = Date.now(), messageId = message.id, before = seen.get(messageId), userId = message.author?.id ?? before?.userId;
    if (!userId) return;
    const content = message.content == null ? before?.content ?? "" : readable(message.content, call);
    const isEdited = message.content != null && before?.content !== content, hasNewEmbeds = !!before && !before.hasEmbeds && !!message.embeds?.length;
    remember(messageId, { userId, content, hasEmbeds: hasNewEmbeds || !!before?.hasEmbeds });
    if (isEdited) {
        const emojis = await readEmojis(content);
        if (currentCall() === call) record({ type: "message-edit", userId, messageId, content, emojis }, t);
    }
    if (hasNewEmbeds) {
        const embeds = (await all(message.embeds, readEmbed)).flat();
        if (embeds.length && currentCall() === call) record({ type: "message-embeds", userId, messageId, embeds }, t);
    }
}

function onDelete(ids: string[]) {
    for (const messageId of ids) {
        const message = seen.get(messageId);
        if (message) record({ type: "message-delete", userId: message.userId, messageId, content: message.content });
        seen.delete(messageId);
    }
}

export const CHAT_EVENTS = ["MESSAGE_CREATE", "MESSAGE_UPDATE", "MESSAGE_DELETE", "MESSAGE_DELETE_BULK", "TYPING_START", "MESSAGE_REACTION_ADD", "MESSAGE_REACTION_REMOVE"];

/** Ids are bigints on some connections. */
const withTextIds = (value: unknown) => JSON.parse(JSON.stringify(value, (_, part) => typeof part === "bigint" ? String(part) : part));

/** Records what happens in the chat of the recorded channel. */
export function onChat(t: string, raw: any) {
    const call = currentCall();
    if (!call || String(raw.channel_id) !== call.channelId) return;
    const d = withTextIds(raw);
    switch (t) {
        case "MESSAGE_CREATE": return void (d.author && onCreate(d, call));
        case "MESSAGE_UPDATE": return void onUpdate(d, call);
        case "MESSAGE_DELETE": return onDelete([d.id]);
        case "MESSAGE_DELETE_BULK": return onDelete(d.ids);
        case "TYPING_START": return setTyping(d.user_id, true);
        case "MESSAGE_REACTION_ADD":
        case "MESSAGE_REACTION_REMOVE":
            return record({ type: "reaction", userId: d.user_id, messageId: d.message_id, emoji: d.emoji?.name ?? "❔", emojiId: d.emoji?.id ?? null, animated: !!d.emoji?.animated, added: t === "MESSAGE_REACTION_ADD" });
    }
}
