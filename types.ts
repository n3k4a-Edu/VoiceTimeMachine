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
    // A stage listener; missing in replays made before stage support
    suppress?: boolean;
}

export interface ChatAttachment {
    name: string;
    kind: "image" | "video" | "audio" | "file";
    // Discord's attachment links expire after about a day, so pictures also keep a small copy in preview
    url: string;
    size: number;
    preview: string | null;
}

// A GIF, image link or sticker, with a small copy of its picture when it has one.
// Animated stickers also keep the animation: the file itself, or Lottie's JSON for Discord's drawn stickers
export interface ChatVisual {
    label: string;
    preview: string | null;
    animated?: string | null;
    lottie?: string | null;
}

// A custom emoji used in a message; the text keeps Discord's <:name:id> token where it sits
export interface ChatEmoji {
    id: string;
    name: string;
    animated: boolean;
    image: string | null;
}

// A video or audio file you played inside Discord. Its sound comes out of Discord, so it is in the recording
export interface MediaInfo {
    name: string;
    kind: "video" | "audio";
    channelName: string | null;
    authorId: string | null;
    preview: string | null;
}

// One of Discord's Activities, like Watch Together
export interface ActivityInfo {
    name: string;
    icon: string | null;
}

export type ReplayEvent =
    | { t: number; type: "speaking"; userId: string; on: boolean; }
    // Audio from the person's screen share playing. Only reaches the recording while you watch their stream
    | { t: number; type: "screen-audio"; userId: string; on: boolean; }
    // You watching the person's screen share
    | { t: number; type: "watching"; userId: string; on: boolean; }
    // A soundboard sound the person played. The original file can be fetched by soundId
    | { t: number; type: "soundboard"; userId: string; soundId: string; name: string; emoji: string | null; emojiId: string | null; volume: number; }
    | ({ t: number; type: "voice"; userId: string; } & VoiceFlags)
    // Text chat of the voice channel. Mentions are stored already turned into names
    | { t: number; type: "message"; userId: string; messageId: string; content: string; attachments: ChatAttachment[]; stickers: ChatVisual[]; embeds: ChatVisual[]; emojis: ChatEmoji[]; replyTo: { userId: string; content: string; } | null; }
    | { t: number; type: "message-edit"; userId: string; messageId: string; content: string; emojis: ChatEmoji[]; }
    // Link previews and GIFs usually load a moment after the message itself
    | { t: number; type: "message-embeds"; userId: string; messageId: string; embeds: ChatVisual[]; }
    // Carries the text as it was, since the message itself may be from before the replay
    | { t: number; type: "message-delete"; userId: string; messageId: string; content: string; }
    | { t: number; type: "typing"; userId: string; on: boolean; }
    | { t: number; type: "reaction"; userId: string; messageId: string; emoji: string; emojiId: string | null; animated?: boolean; added: boolean; }
    // playId tells apart several plays; info comes with the start of each one
    | { t: number; type: "media"; userId: string; playId: string; on: boolean; info?: MediaInfo; }
    // The person taking part in an activity of the voice channel. isHeard is set for the one open in your own Discord, as its sound is in the recording
    | { t: number; type: "activity"; userId: string; applicationId: string; on: boolean; isHeard?: boolean; info?: ActivityInfo; }
    // You marked this moment to find it again
    | { t: number; type: "moment"; userId: string; };

export interface Participant {
    id: string;
    name: string;
    username: string;
    avatar: string | null;
}

export interface Room {
    t: number;
    channelId: string;
    guildId?: string | null;
    guildName: string;
    channelName: string;
    // Embedded as a data URL so the picture survives the server changing it or you leaving it
    guildIcon?: string | null;
}

export interface ReplayConfig {
    maxSeconds: number;
    saveFolder: string;
    trimSilence: boolean;
    micVolume: number;
    channelId: string | null;
    guildId: string | null;
    guildName: string;
    channelName: string;
    guildIcon: string | null;
    selfId: string;
    // 0 turns automatic saving off
    autoSaveMinutes: number;
    // 0 keeps automatic saves forever
    autoDeleteDays: number;
    // Turn automatic saves into small Opus files once they are complete
    compress?: boolean;
    // Set where it is not Discord Classic, so that two Discords never write to one file
    client?: "phoenix";
    // User ids of people whose voice is never recorded
    excludedUsers?: string[];
    // Whether there is anything to record right now: a voice channel, or always
    canRecord?: boolean;
}

export interface ReplayMeta {
    version: 1;
    id: string;
    // The last room of the replay. `rooms` has every room when the replay spans several
    guildName: string;
    channelName: string;
    createdAt: number;
    startedAt: number;
    durationMs: number;
    // Samples in the audio. Anything after them in the file is from a part that was not written completely. Missing in older replays
    frames?: number;
    hasYou: boolean;
    micGain: number;
    selfId: string;
    client?: "phoenix";
    participants: Participant[];
    // Times are milliseconds from the start of the audio. Events at t=0 describe the state when the replay starts
    events: ReplayEvent[];
    // Ranges where Discord audio was silenced because the replay viewer itself was playing and would have been recorded
    blanked?: { start: number; end: number; }[];
    // Ranges where everybody but you was silenced, because somebody who must not be recorded was talking
    excluded?: { start: number; end: number; }[];
    rooms?: Room[];
    // Points where you were out of voice or had stopped the recording. That time is cut from the audio, so `t` is where the audio continues
    gaps?: { t: number; durationMs: number; }[];
    recovered?: boolean;
    // Saved by automatic saving rather than by hand. Only these are ever deleted automatically
    auto?: boolean;
    // Clock time when nothing is added to this replay anymore, so it can be compressed. Missing when it stays a WAV file
    compressAfter?: number;
}

// A finished replay whose WAV files wait to be compressed
export interface CompressJob {
    id: string;
    createdAt: number;
    frames: number;
    hasYou: boolean;
}

// "others" is everyone but you. It is kept apart, since taking your voice out of a compressed mix would leave noise
export type AudioTrack = "mix" | "others" | "you";

export interface ReplaySummary {
    id: string;
    title: string;
    guildName: string;
    // Every server the replay touched, in order. `key` is the server id, or its name for replays saved before ids were stored
    guilds: { key: string; name: string; icon: string | null; }[];
    // When its audio starts and ends. Gaps (time out of voice) make that longer than its duration
    startedAt: number;
    createdAt: number;
    durationMs: number;
    participantCount: number;
    // Everyone in the replay, without avatars to keep the list small
    people: { id: string; name: string; username: string; }[];
    recovered: boolean;
    auto: boolean;
    // How many moments you marked in it
    moments: number;
}

export interface SaveResult {
    id: number;
    ok: boolean;
    replayId?: string;
    path?: string;
    seconds?: number;
    error?: string;
}

export interface UpdateInfo {
    version: string;
    // False when the plugin's folder is not a git clone, so the new version has to be downloaded by hand
    canInstall: boolean;
}

export interface RecoveryInfo {
    seconds: number;
    label: string;
    closedAt: number;
}

// Starting or stopping by hand. It counts for the call it was made in, and null leaves it to the settings
export interface RecordingChoice {
    id: number;
    isOn: boolean | null;
    at: number;
}

export interface ReplayStatus {
    capturing: boolean;
    error: string | null;
    bufferedSeconds: number;
    maxSeconds: number;
    lastSave: SaveResult | null;
    recording: RecordingChoice;
    lastMoment: { id: number; ok: boolean; } | null;
    hotkeyError: string | null;
    recovery: RecoveryInfo | null;
    autoSave: { minutes: number; lastAt: number | null; lastError: string | null; };
}
