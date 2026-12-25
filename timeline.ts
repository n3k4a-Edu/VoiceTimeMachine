/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { Participant, ReplayMeta } from "./types";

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
    soundboard: SoundboardPlay[];
    joins: number[];
    leaves: number[];
    talkMs: number;
}

type SegmentKey = "speaking" | "muted" | "deafened" | "present" | "streaming" | "camera" | "screenAudio" | "watched" | "audience";
const SEGMENT_KEYS: SegmentKey[] = ["speaking", "muted", "deafened", "present", "streaming", "camera", "screenAudio", "watched", "audience"];

// Short pauses inside a sentence would otherwise split one turn into many tiny bars
const MERGE_GAP_MS = 350;

export function formatTime(ms: number) {
    const total = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function formatDate(timestamp: number) {
    return new Date(timestamp).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

// Volume key for a person's screen share audio, next to their user id for their voice
export const screenKey = (userId: string) => `screen:${userId}`;
// Volume key shared by every soundboard sound
export const SOUNDBOARD_KEY = "soundboard";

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

export function buildLanes(meta: ReplayMeta): Lane[] {
    const lanes = new Map<string, Lane>();
    const open = new Map<string, Partial<Record<SegmentKey, number>>>();
    const participants = new Map(meta.participants.map(p => [p.id, p]));

    const getLane = (userId: string) => {
        let lane = lanes.get(userId);
        if (!lane) {
            lane = {
                participant: participants.get(userId) ?? { id: userId, name: "Unknown user", username: userId, avatar: null },
                isSelf: userId === meta.selfId,
                speaking: [], muted: [], deafened: [], present: [], streaming: [], camera: [], screenAudio: [], watched: [], audience: [], soundboard: [],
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
