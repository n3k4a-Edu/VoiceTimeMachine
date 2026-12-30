/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { ActivityInfo, ChatAttachment, ChatEmoji, ChatVisual, MediaInfo, Participant, ReplayMeta } from "./types";

export interface Segment {
    start: number;
    end: number;
}

export interface SoundboardPlay {
    t: number;
    soundId: string;
    name: string;
    emoji: string | null;
    emojiId: string | null;
    volume: number;
}

export interface Lane {
    participant: Participant;
    isSelf: boolean;
    speaking: Segment[];
    muted: Segment[];
    deafened: Segment[];
    present: Segment[];
    // Screen sharing and camera, from the voice state
    streaming: Segment[];
    camera: Segment[];
    // Audio from their screen share playing, and when you watched it (only then is it in the recording)
    screenAudio: Segment[];
    watched: Segment[];
    // Stage listeners: in the room but not on stage
    audience: Segment[];
    // Typing in the voice channel's chat
    typing: Segment[];
    // Videos and audio files this person (you) played inside Discord
    media: MediaPlay[];
    // Discord's Activities the person took part in
    activities: ActivityPlay[];
    soundboard: SoundboardPlay[];
    joins: number[];
    leaves: number[];
    talkMs: number;
}

type SegmentKey = "speaking" | "muted" | "deafened" | "present" | "streaming" | "camera" | "screenAudio" | "watched" | "audience" | "typing";
const SEGMENT_KEYS: SegmentKey[] = ["speaking", "muted", "deafened", "present", "streaming", "camera", "screenAudio", "watched", "audience", "typing"];

// Short pauses inside a sentence would otherwise split one turn into many tiny bars
const MERGE_GAP_MS = 350;

// m:ss, and h:mm:ss from an hour up, since automatic replays are an hour long
export function formatTime(ms: number) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const seconds = String(total % 60).padStart(2, "0");
    if (total < 3600) return `${Math.floor(total / 60)}:${seconds}`;
    return `${Math.floor(total / 3600)}:${String(Math.floor(total / 60) % 60).padStart(2, "0")}:${seconds}`;
}

// With tenths of a second, for cutting. Whole seconds stay short unless they are always wanted
export function formatExact(ms: number, always = false) {
    const tenths = Math.max(0, Math.round(ms / 100));
    return formatTime(Math.floor(tenths / 10) * 1000) + (always || tenths % 10 ? `.${tenths % 10}` : "");
}

export function formatDate(timestamp: number) {
    return new Date(timestamp).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

// Volume key for a person's screen share audio, next to their user id for their voice
export const screenKey = (userId: string) => `screen:${userId}`;
// Volume key shared by every soundboard sound
export const SOUNDBOARD_KEY = "soundboard";
export const MEDIA_KEY = "media";
export const ACTIVITY_KEY = "activity";

export interface MediaPlay extends Segment, MediaInfo { }

export interface ActivityPlay extends Segment, ActivityInfo {
    applicationId: string;
    isHeard: boolean;
}

export interface ActivityRow extends ActivityInfo {
    applicationId: string;
    segments: Segment[];
    // When you took part yourself, so its sound is in the recording
    heard: Segment[];
    people: string[];
}

export function activityRows(lanes: Lane[]): ActivityRow[] {
    const rows = new Map<string, ActivityRow>();
    for (const { participant, activities } of lanes) {
        for (const { applicationId, name, icon, isHeard, start, end } of activities) {
            const row = rows.get(applicationId) ?? { applicationId, name, icon, segments: [], heard: [], people: [] };
            rows.set(applicationId, row);
            row.segments.push({ start, end });
            if (isHeard) row.heard.push({ start, end });
            if (!row.people.includes(participant.name)) row.people.push(participant.name);
        }
    }
    return [...rows.values()].map(row => ({ ...row, segments: mergeSegments(row.segments, 0), heard: mergeSegments(row.heard, 0) }))
        .sort((a, b) => a.segments[0].start - b.segments[0].start);
}

export const heardActivities = (lanes: Lane[]) => mergeSegments(activityRows(lanes).flatMap(row => row.heard), 0);

export const mediaSegments = (lanes: Lane[]) => mergeSegments(lanes.flatMap(l => l.media.map(({ start, end }) => ({ start, end }))), 0);

// When a soundboard sound is audible, using its length once known
export function soundboardSegments(lanes: Lane[], durations: Record<string, number>, fallbackMs: number) {
    return mergeSegments(lanes.flatMap(l => l.soundboard.map(s => ({ start: s.t, end: s.t + (durations[s.soundId] ?? fallbackMs) }))), 0);
}

export const isInside = (segments: Segment[], ms: number) => segments.some(s => ms >= s.start && ms < s.end);

export function mergeSegments(segments: Segment[], gap = MERGE_GAP_MS) {
    const merged: Segment[] = [];
    for (const segment of [...segments].sort((a, b) => a.start - b.start)) {
        const last = merged[merged.length - 1];
        if (last && segment.start - last.end <= gap) last.end = Math.max(last.end, segment.end);
        else merged.push({ ...segment });
    }
    return merged;
}

export function intersect(a: Segment[], b: Segment[]) {
    const result: Segment[] = [];
    for (const x of a) {
        for (const y of b) {
            const start = Math.max(x.start, y.start);
            const end = Math.min(x.end, y.end);
            if (end > start) result.push({ start, end });
        }
    }
    return mergeSegments(result, 0);
}

export function padSegments(segments: Segment[], before: number, after: number) {
    return mergeSegments(segments.map(s => ({ start: Math.max(0, s.start - before), end: s.end + after })), 0);
}

// Discord's speaking indicator trails the actual audio, so speech is widened by this much before deciding who is audible
export const SPEECH_PAD_BEFORE_MS = 250;
export const SPEECH_PAD_AFTER_MS = 300;

export interface AudibleSource {
    id: string;
    speech: Segment[];
    // Goes on under the voices for a long time, so its volume only applies while nothing else is heard
    isBackground?: boolean;
}

// Everything with a volume of its own in the mix, and when it is heard.
// Your own voice is not in the mix (Discord never plays it back), so only other people decide the mix volume
export function audibleSources(lanes: Lane[], soundboard: Segment[], media: Segment[]): AudibleSource[] {
    const activity = heardActivities(lanes);
    return lanes.filter(l => !l.isSelf).flatMap(l => [
        { id: l.participant.id, speech: padSegments(l.speaking, SPEECH_PAD_BEFORE_MS, SPEECH_PAD_AFTER_MS) },
        // Their screen share audio is a separate source with its own volume
        ...(l.screenAudio.length ? [{ id: screenKey(l.participant.id), speech: padSegments(l.screenAudio, SPEECH_PAD_BEFORE_MS, SPEECH_PAD_AFTER_MS) }] : [])
    ]).concat(
        soundboard.length ? [{ id: SOUNDBOARD_KEY, speech: soundboard }] : [],
        media.length ? [{ id: MEDIA_KEY, speech: media }] : [],
        activity.length ? [{ id: ACTIVITY_KEY, speech: activity, isBackground: true } as AudibleSource] : []
    );
}

// The mix is one track, so a person's volume can only apply while they are the one talking.
// When people overlap, the lowest volume wins so turning someone down never lets them through
export function othersVolumeAt(sources: AudibleSource[], ms: number, volumes: Record<string, number>, otherSounds: number) {
    const heard = sources.filter(source => isInside(source.speech, ms));
    const voices = heard.filter(source => !source.isBackground);
    const decisive = voices.length ? voices : heard;
    return (decisive.length ? Math.min(...decisive.map(({ id }) => volumes[id] ?? 100)) : otherSounds) / 100;
}

// Removes every part of `segments` that overlaps `remove`. Both lists must be sorted and non-overlapping
export function subtract(segments: Segment[], remove: Segment[]) {
    const result: Segment[] = [];
    for (const segment of segments) {
        let { start } = segment;
        for (const r of remove) {
            if (r.end <= start || r.start >= segment.end) continue;
            if (r.start > start) result.push({ start, end: r.start });
            start = Math.max(start, r.end);
            if (start >= segment.end) break;
        }
        if (start < segment.end) result.push({ start, end: segment.end });
    }
    return result;
}

// Pressing the shortcut comes after what was worth marking
export const MOMENT_LEAD_MS = 10_000;

export const markedMoments = (meta: ReplayMeta) => meta.events.filter(e => e.type === "moment").map(e => e.t).sort((a, b) => a - b);

export function buildLanes(meta: ReplayMeta): Lane[] {
    const lanes = new Map<string, Lane>();
    const open = new Map<string, Partial<Record<SegmentKey, number>>>();
    const participants = new Map(meta.participants.map(p => [p.id, p]));
    // Plays still going when the replay ends run to its end
    const openMedia = new Map<string, MediaPlay>();
    const openActivities = new Map<string, ActivityPlay>();

    const getLane = (userId: string) => {
        let lane = lanes.get(userId);
        if (!lane) {
            lane = {
                participant: participants.get(userId) ?? { id: userId, name: "Unknown user", username: userId, avatar: null },
                isSelf: userId === meta.selfId,
                speaking: [], muted: [], deafened: [], present: [], streaming: [], camera: [], screenAudio: [], watched: [], audience: [], typing: [], media: [], activities: [], soundboard: [],
                joins: [], leaves: [], talkMs: 0
            };
            lanes.set(userId, lane);
            open.set(userId, {});
        }
        return lane;
    };

    const toggle = (lane: Lane, key: SegmentKey, on: boolean, t: number) => {
        const opened = open.get(lane.participant.id)!;
        if (on && opened[key] == null) {
            opened[key] = t;
        } else if (!on && opened[key] != null) {
            if (t > opened[key]!) lane[key].push({ start: opened[key]!, end: t });
            opened[key] = undefined;
        }
    };

    for (const event of [...meta.events].sort((a, b) => a.t - b.t)) {
        if (event.type === "moment") continue;
        const lane = getLane(event.userId);
        if (event.type === "speaking") {
            toggle(lane, "speaking", event.on, event.t);
            continue;
        }
        if (event.type === "screen-audio") {
            toggle(lane, "screenAudio", event.on, event.t);
            continue;
        }
        if (event.type === "watching") {
            toggle(lane, "watched", event.on, event.t);
            continue;
        }
        if (event.type === "soundboard") {
            const { t, soundId, name, emoji, emojiId, volume } = event;
            lane.soundboard.push({ t, soundId, name, emoji, emojiId, volume });
            continue;
        }
        if (event.type === "typing") {
            toggle(lane, "typing", event.on, event.t);
            continue;
        }
        if (event.type === "media") {
            const play = openMedia.get(event.playId);
            if (event.on && !play && event.info) {
                const opened = { ...event.info, start: event.t, end: meta.durationMs };
                openMedia.set(event.playId, opened);
                lane.media.push(opened);
            } else if (!event.on && play) {
                play.end = event.t;
                openMedia.delete(event.playId);
            }
            continue;
        }
        if (event.type === "activity") {
            const key = `${event.userId} ${event.applicationId}`, play = openActivities.get(key);
            if (event.on && !play && event.info) {
                const opened = { ...event.info, applicationId: event.applicationId, isHeard: !!event.isHeard, start: event.t, end: meta.durationMs };
                openActivities.set(key, opened);
                lane.activities.push(opened);
            } else if (!event.on && play) {
                play.end = event.t;
                openActivities.delete(key);
            }
            continue;
        }
        // Messages, edits and reactions are shown from buildChat
        if (event.type !== "voice") continue;

        const wasPresent = open.get(event.userId)!.present != null;
        if (event.inChannel && !wasPresent && event.t > 0) lane.joins.push(event.t);
        if (!event.inChannel && wasPresent) lane.leaves.push(event.t);

        toggle(lane, "present", event.inChannel, event.t);
        toggle(lane, "muted", event.inChannel && (event.mute || event.selfMute), event.t);
        toggle(lane, "deafened", event.inChannel && (event.deaf || event.selfDeaf), event.t);
        toggle(lane, "streaming", event.inChannel && event.stream, event.t);
        toggle(lane, "camera", event.inChannel && event.video, event.t);
        toggle(lane, "audience", event.inChannel && !!event.suppress, event.t);
        if (!event.inChannel) toggle(lane, "speaking", false, event.t);
    }

    if (meta.hasYou) getLane(meta.selfId);

    for (const lane of lanes.values()) {
        const opened = open.get(lane.participant.id)!;
        for (const key of SEGMENT_KEYS) {
            if (opened[key] != null && meta.durationMs > opened[key]!) lane[key].push({ start: opened[key]!, end: meta.durationMs });
        }
        lane.speaking = mergeSegments(lane.speaking);
        lane.screenAudio = mergeSegments(lane.screenAudio);
        lane.talkMs = totalMs(lane.speaking);
    }

    return [...lanes.values()].sort((a, b) => b.talkMs - a.talkMs || a.participant.name.localeCompare(b.participant.name));
}

export function pickTickStep(durationMs: number) {
    const steps = [5, 10, 15, 30, 60, 120, 300, 600].map(s => s * 1000);
    return steps.find(step => durationMs / step <= 8) ?? 600000;
}

const totalMs = (segments: Segment[]) => segments.reduce((sum, s) => sum + s.end - s.start, 0);

// Stage listeners who never went on stage, talked or played a sound
export function isListenerOnly(lane: Lane) {
    return !lane.isSelf && lane.audience.length > 0 && !lane.speaking.length && !lane.soundboard.length && totalMs(lane.audience) >= totalMs(lane.present);
}

export interface ChatReaction {
    t: number;
    userId: string;
    emoji: string;
    emojiId: string | null;
    animated?: boolean;
    added: boolean;
}

export interface ChatMessage {
    id: string;
    t: number;
    userId: string;
    content: string;
    attachments: ChatAttachment[];
    stickers: ChatVisual[];
    embeds: ChatVisual[];
    emojis: ChatEmoji[];
    replyTo: { userId: string; content: string; } | null;
    // False for a message sent before the replay starts, known only from an edit, delete or reaction in it
    sentInReplay: boolean;
    edits: { t: number; content: string; }[];
    deletedAt: number | null;
    reactions: ChatReaction[];
}

// Folds edits, deletes and reactions into the messages they belong to, in the order they were sent
export function buildChat(meta: ReplayMeta): ChatMessage[] {
    const messages = new Map<string, ChatMessage>();
    const find = (messageId: string, userId: string, t: number, content = "") => {
        let message = messages.get(messageId);
        if (!message) {
            message = { id: messageId, t, userId, content, attachments: [], stickers: [], embeds: [], emojis: [], replyTo: null, sentInReplay: false, edits: [], deletedAt: null, reactions: [] };
            messages.set(messageId, message);
        }
        return message;
    };

    for (const event of [...meta.events].sort((a, b) => a.t - b.t)) {
        if (event.type === "message") {
            const { messageId, t, userId, content, attachments, stickers, embeds, emojis, replyTo } = event;
            messages.set(messageId, { id: messageId, t, userId, content, attachments, stickers, embeds, emojis: emojis ?? [], replyTo, sentInReplay: true, edits: [], deletedAt: null, reactions: [] });
        } else if (event.type === "message-embeds") {
            find(event.messageId, event.userId, event.t).embeds = event.embeds;
        } else if (event.type === "message-edit") {
            const message = find(event.messageId, event.userId, event.t);
            message.edits.push({ t: event.t, content: event.content });
            for (const emoji of event.emojis ?? []) if (!message.emojis.some(e => e.id === emoji.id)) message.emojis.push(emoji);
        } else if (event.type === "message-delete") {
            find(event.messageId, event.userId, event.t, event.content).deletedAt = event.t;
        } else if (event.type === "reaction") {
            const { t, userId, emoji, emojiId, animated, added } = event;
            find(event.messageId, "", t).reactions.push({ t, userId, emoji, emojiId, animated, added });
        }
    }
    return [...messages.values()].sort((a, b) => a.t - b.t);
}

// The text as it read at a moment of playback. Like Discord, a message that is only a GIF or image link shows the picture alone
export function contentAt(message: ChatMessage, t: number) {
    const text = message.edits.findLast(e => e.t <= t)?.content ?? message.content;
    return /^https?:\/\/\S+$/.test(text.trim()) && message.embeds.some(e => e.preview) ? "" : text;
}

// Reactions standing at a moment of playback, with who left each
export function reactionsAt(message: ChatMessage, t: number) {
    const standing = new Map<string, { emoji: string; emojiId: string | null; animated: boolean; users: Set<string>; }>();
    for (const r of message.reactions) {
        if (r.t > t) break;
        const key = r.emojiId ?? r.emoji;
        const entry = standing.get(key) ?? { emoji: r.emoji, emojiId: r.emojiId, animated: !!r.animated, users: new Set<string>() };
        if (r.added) entry.users.add(r.userId);
        else entry.users.delete(r.userId);
        standing.set(key, entry);
    }
    return [...standing.values()].filter(r => r.users.size);
}

export const EMOJI_TOKEN = /<(a?):(\w+):(\d+)>/g;

// For places that only take plain text, like tooltips
export const plainText = (text: string) => text.replace(EMOJI_TOKEN, ":$2:");

// Discord shows a message of only emoji (up to 27 of them) with big emoji
export function onlyEmoji(text: string) {
    const rest = text.replace(EMOJI_TOKEN, "").replace(/\p{Extended_Pictographic}|\u200d|\ufe0f|\p{Emoji_Modifier}|\s/gu, "");
    const count = (text.match(EMOJI_TOKEN)?.length ?? 0) + (text.replace(EMOJI_TOKEN, "").match(/\p{Extended_Pictographic}/gu)?.length ?? 0);
    return !rest && count > 0 && count <= 27;
}
