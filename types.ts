/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export interface VoiceFlags {
    inChannel: boolean;
    mute: boolean;
    deaf: boolean;
    selfMute: boolean;
    selfDeaf: boolean;
    video: boolean;
    stream: boolean;
}

export type ReplayEvent =
    | { t: number; type: "speaking"; userId: string; on: boolean; }
    | ({ t: number; type: "voice"; userId: string; } & VoiceFlags);

export interface Participant {
    id: string;
    name: string;
    username: string;
    avatar: string | null;
}

export interface ReplayConfig {
    maxSeconds: number;
    saveFolder: string;
    trimSilence: boolean;
    micVolume: number;
    guildName: string;
    channelName: string;
    selfId: string;
}

export interface ReplayMeta {
    version: 1;
    id: string;
    guildName: string;
    channelName: string;
    createdAt: number;
    startedAt: number;
    durationMs: number;
    hasYou: boolean;
    micGain: number;
    selfId: string;
    participants: Participant[];
    // Times are milliseconds from the start of the audio. Events at t=0 describe the state when the replay starts
    events: ReplayEvent[];
    // Ranges where Discord audio was silenced because the replay viewer itself was playing and would have been recorded
    blanked?: { start: number; end: number; }[];
}

export interface ReplaySummary {
    id: string;
    guildName: string;
    channelName: string;
    createdAt: number;
    durationMs: number;
    participantCount: number;
}

export interface SaveResult {
    id: number;
    ok: boolean;
    replayId?: string;
    path?: string;
    seconds?: number;
    error?: string;
}

export interface ReplayStatus {
    capturing: boolean;
    error: string | null;
    bufferedSeconds: number;
    maxSeconds: number;
    lastSave: SaveResult | null;
    hotkeyError: string | null;
}
