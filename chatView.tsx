/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { classNameFactory } from "@utils/css";
import { useEffect, useRef, useState } from "@webpack/common";

import { ChatIcon, FileIcon } from "./icons";
import { useLiveIdentity } from "./identity";
import { loadLottie } from "./lottie";
import { ChatMessage, contentAt, EMOJI_TOKEN, formatTime, isInside, Lane, onlyEmoji, plainText, reactionsAt } from "./timeline";
import type { ChatAttachment, ChatEmoji, ChatVisual, Participant } from "./types";

const cl = classNameFactory("vc-vr-");
const UNKNOWN: Participant = { id: "", name: "Someone", username: "", avatar: null };

const emojiCdn = (id: string, animated: boolean, size = 48) => `https://cdn.discordapp.com/emojis/${id}.webp?size=${size}${animated ? "&animated=true" : ""}`;

// Text with custom emoji drawn where they sit, from the copies kept with the replay
function RichText({ text, emojis }: { text: string; emojis: ChatEmoji[]; }) {
    const big = onlyEmoji(text);
    const parts: (string | { id: string; name: string; animated: boolean; })[] = [];
    let last = 0;
    for (const match of text.matchAll(EMOJI_TOKEN)) {
        parts.push(text.slice(last, match.index));
        parts.push({ animated: match[1] === "a", name: match[2], id: match[3] });
        last = match.index! + match[0].length;
    }
    parts.push(text.slice(last));
    return (
        <div className={cl("chat-content", big && "chat-jumbo")}>
            {parts.map((part, i) => {
                if (typeof part === "string") return part;
                const saved = emojis.find(e => e.id === part.id);
                return <img key={i} className={cl("chat-emoji")} src={saved?.image ?? emojiCdn(part.id, part.animated)} alt={`:${part.name}:`} title={`:${part.name}:`} />;
            })}
        </div>
    );
}

// Discord's drawn (Lottie) stickers play with the same library Discord uses for them
function LottieSticker({ json, label, preview }: { json: string; label: string; preview: string | null; }) {
    const ref = useRef<HTMLDivElement>(null);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
        if (!ref.current) return;
        let data: unknown;
        try {
            data = JSON.parse(json);
        } catch {
            setFailed(true);
            return;
        }
        const animation = loadLottie({ container: ref.current, renderer: "svg", loop: true, autoplay: true, animationData: data });
        if (!animation) setFailed(true);
        return () => animation?.destroy();
    }, [json]);
    if (failed) return preview ? <img src={preview} alt={label} /> : <span className={cl("chat-chip")}>Sticker: {label}</span>;
    return <div ref={ref} className={cl("chat-lottie")} title={label} />;
}

interface ChatViewProps {
    messages: ChatMessage[];
    lanes: Lane[];
    participants: Map<string, Participant>;
    guildId: string | null;
    ms: number;
    // A message picked from the timeline, scrolled to and highlighted
    focusId: string | null;
    onSeekMs(ms: number): void;
}

function formatSize(bytes: number) {
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function Name({ participant, guildId }: { participant: Participant; guildId: string | null; }) {
    return <>{useLiveIdentity(participant, guildId).name}</>;
}

function Avatar({ participant, guildId }: { participant: Participant; guildId: string | null; }) {
    const { avatar, name } = useLiveIdentity(participant, guildId);
    return avatar
        ? <img className={cl("chat-avatar")} src={avatar} alt="" />
        : <div className={cl("chat-avatar", "chat-avatar-fallback")} aria-hidden="true">{name.charAt(0).toUpperCase()}</div>;
}

// Pictures show from the copy kept with the replay, so they stay after Discord's link expires.
// Clicking opens the original while Discord still serves it
function Attachment({ attachment }: { attachment: ChatAttachment; }) {
    const [broken, setBroken] = useState(false);
    const src = attachment.preview ?? (attachment.kind === "image" ? attachment.url : null);
    if (src && !broken) {
        return (
            <a className={cl("chat-image")} href={attachment.url} target="_blank" rel="noreferrer" title={`${attachment.name} · ${formatSize(attachment.size)}`}>
                <img src={src} alt={attachment.name} loading="lazy" onError={() => setBroken(true)} />
                {attachment.kind === "video" && <span className={cl("chat-image-badge")}>▶ Video</span>}
            </a>
        );
    }
    return (
        <a className={cl("chat-file")} href={attachment.url} target="_blank" rel="noreferrer" title="Opens while Discord still keeps the file">
            <FileIcon size={16} />
            <span className={cl("chat-file-name")}>{attachment.name}</span>
            <span className={cl("chat-file-size")}>{attachment.kind} · {formatSize(attachment.size)}</span>
        </a>
    );
}

function Visual({ visual, kind }: { visual: ChatVisual; kind: "sticker" | "embed"; }) {
    if (visual.lottie) return <span className={cl("chat-sticker")}><LottieSticker json={visual.lottie} label={visual.label} preview={visual.preview} /></span>;
    const src = visual.animated ?? visual.preview;
    if (!src) return <span className={cl("chat-chip")}>{kind === "sticker" ? `Sticker: ${visual.label}` : visual.label}</span>;
    return (
        <span className={cl(kind === "sticker" ? "chat-sticker" : "chat-image")} title={visual.label}>
            <img src={src} alt={visual.label} loading="lazy" />
            {visual.label === "GIF" && <span className={cl("chat-image-badge")}>GIF</span>}
        </span>
    );
}

function Message({ message, ms, participants, guildId, focused, onSeekMs }: { message: ChatMessage; ms: number; participants: Map<string, Participant>; guildId: string | null; focused: boolean; onSeekMs(ms: number): void; }) {
    const author = participants.get(message.userId) ?? UNKNOWN;
    const future = message.t > ms;
    const deleted = message.deletedAt != null && message.deletedAt <= ms;
    const edits = message.edits.filter(e => e.t <= ms);
    const content = contentAt(message, ms);
    const reactions = reactionsAt(message, ms);
    const replyAuthor = message.replyTo && (participants.get(message.replyTo.userId) ?? UNKNOWN);

    return (
        <li
            className={cl("chat-message", future && "chat-future", deleted && "chat-deleted", focused && "chat-focused")}
            data-message-id={message.id}
        >
            <Avatar participant={author} guildId={guildId} />
            <div className={cl("chat-body")}>
                {message.replyTo && replyAuthor && (
                    <div className={cl("chat-reply")}>
                        ↪ <b><Name participant={replyAuthor} guildId={guildId} /></b> {plainText(message.replyTo.content) || "an attachment"}
                    </div>
                )}
                <div className={cl("chat-head")}>
                    <b className={cl("chat-name")}>{message.userId ? <Name participant={author} guildId={guildId} /> : "Someone"}</b>
                    <button className={cl("chat-time")} onClick={() => onSeekMs(message.t)} title="Jump to this moment">
                        {message.sentInReplay ? formatTime(message.t) : "sent before this replay"}
                    </button>
                    {edits.length > 0 && (
                        <span className={cl("chat-tag")} title={[message.content, ...edits.slice(0, -1).map(e => e.content)].map((text, i) => `${i ? `Edit ${i}` : "Original"}: ${plainText(text)}`).join("\n")}>
                            edited {edits.length > 1 ? `${edits.length} times` : `at ${formatTime(edits[edits.length - 1].t)}`}
                        </span>
                    )}
                    {deleted && <span className={cl("chat-tag", "chat-tag-deleted")}>deleted at {formatTime(message.deletedAt!)}</span>}
                    {future && message.sentInReplay && <span className={cl("chat-tag")}>later</span>}
                </div>
                {content && <RichText text={content} emojis={message.emojis} />}
                {!content && !message.sentInReplay && <div className={cl("chat-content", "chat-unknown")}>A message from before this replay</div>}
                {message.attachments.length > 0 && (
                    <div className={cl("chat-attachments")}>
                        {message.attachments.map((a, i) => <Attachment key={i} attachment={a} />)}
                    </div>
                )}
                {(message.stickers.length > 0 || message.embeds.length > 0) && (
                    <div className={cl("chat-attachments")}>
                        {message.stickers.map((s, i) => <Visual key={`s${i}`} visual={s} kind="sticker" />)}
                        {message.embeds.map((e, i) => <Visual key={`e${i}`} visual={e} kind="embed" />)}
                    </div>
                )}
                {reactions.length > 0 && (
                    <div className={cl("chat-chips")}>
                        {reactions.map(r => (
                            <span
                                key={r.emojiId ?? r.emoji}
                                className={cl("chat-reaction")}
                                title={[...r.users].map(id => participants.get(id)?.name ?? "Someone").join(", ")}
                            >
                                {r.emojiId ? <img src={message.emojis.find(e => e.id === r.emojiId)?.image ?? emojiCdn(r.emojiId, r.animated, 32)} alt={r.emoji} /> : r.emoji} {r.users.size}
                            </span>
                        ))}
                    </div>
                )}
            </div>
        </li>
    );
}

// The voice channel's chat as it read during the replay: later messages are dimmed, edits, deletes and reactions
// appear when playback reaches them, and the bottom line shows who is typing at that moment
export function ChatView({ messages, lanes, participants, guildId, ms, focusId, onSeekMs }: ChatViewProps) {
    const listRef = useRef<HTMLOListElement>(null);
    const lastShown = messages.findLast(m => m.t <= ms)?.id ?? null;
    const typing = lanes.filter(l => isInside(l.typing, ms));

    // Follows playback like a live chat, and jumps to a message picked on the timeline
    useEffect(() => {
        const id = focusId ?? lastShown;
        if (!id) return;
        listRef.current?.querySelector(`[data-message-id="${id}"]`)?.scrollIntoView({ block: "nearest" });
    }, [focusId, lastShown]);

    if (!messages.length) {
        return (
            <div className={cl("empty")}>
                <ChatIcon size={20} /> Nobody wrote in the voice channel's chat during this replay.
            </div>
        );
    }

    return (
        <div className={cl("chat")}>
            <ol className={cl("chat-list")} ref={listRef}>
                {messages.map(m => (
                    <Message key={m.id} message={m} ms={ms} participants={participants} guildId={guildId} focused={m.id === focusId} onSeekMs={onSeekMs} />
                ))}
            </ol>
            <div className={cl("chat-typing")} aria-live="polite">
                {typing.length > 0 && <>
                    <span className={cl("typing-dots")} aria-hidden="true"><i /><i /><i /></span>
                    <b>{typing.slice(0, 3).map(l => l.participant.name).join(", ")}</b>
                    {typing.length > 3 && ` and ${typing.length - 3} more`} {typing.length === 1 ? "is" : "are"} typing…
                </>}
            </div>
        </div>
    );
}
