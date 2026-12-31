/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { classNameFactory } from "@utils/css";
import { copyWithToast, openUserProfile } from "@utils/discord";
import { ModalCloseButton, ModalContent, ModalHeader, ModalRoot, ModalSize, openModal } from "@utils/modal";
import { findByPropsLazy } from "@webpack";
import { ChannelStore, ContextMenuApi, Menu, PermissionsBits, PermissionStore, SelectedChannelStore, showToast, useCallback, useEffect, useMemo, useRef, UserStore, useState, useStateFromStores } from "@webpack/common";
import type { KeyboardEvent, MouseEvent, PointerEvent } from "react";

import { openActivity } from "./activities";
import { ChatView } from "./chatView";
import { createEngine, Engine, LoadedReplay } from "./engine";
import { setExcluded, useExcluded } from "./excluded";
import { openExportModal } from "./export";
import { ChatIcon, DeafenIcon, FolderIcon, JoinIcon, LeaveIcon, MicOffIcon, PauseIcon, PlayIcon, StarIcon, TrashIcon, VideoIcon, VoiceChannelIcon, VolumeIcon, VolumeOffIcon } from "./icons";
import { LiveIdentity, useLiveIdentity } from "./identity";
import { Native } from "./ipc";
import { evenVolumes, measureVoices } from "./levels";
import { decodeOpus } from "./opus";
import { DEFAULT_SOUND_MS, downloadSound, emojiUrl, playSound, soundDuration } from "./soundboard";
import { ACTIVITY_KEY, activityRows, ActivityRow, audibleSources, buildChat, buildLanes, ChatMessage, formatDate, formatTime, intersect, isInside, isListenerOnly, Lane, markedMoments, MEDIA_KEY, mediaSegments, mergeSegments, MOMENT_LEAD_MS, othersVolumeAt, padSegments, pickTickStep, plainText, screenKey, Segment, SOUNDBOARD_KEY, SoundboardPlay, soundboardSegments, SPEECH_PAD_AFTER_MS, SPEECH_PAD_BEFORE_MS, subtract } from "./timeline";
import type { ReplayMeta, ReplaySummary, Room } from "./types";

const cl = classNameFactory("vc-vr-");
const SEEK_STEP_S = 5;
// Solo playback starts slightly before each turn and runs slightly past it so syllables are not cut off
const SOLO_PRE_ROLL_MS = 150;
const SOLO_POST_ROLL_MS = 150;
// Discord turns the speaking indicator off at every pause between words. Pauses up to this long play through as one phrase
const PHRASE_GAP_MS = 1200;
// Shorter solo fragments sound like stutter rather than speech
const MIN_SOLO_SEGMENT_MS = 600;
// Volumes and solo while Discord is minimized
const HIDDEN_TICK_MS = 100;
const SPEEDS = [1, 1.5, 2];
// Shorter silences are part of a conversation
const MIN_SILENCE_MS = 1500;
// Part of the timeline that a room name above it takes up
const LABEL_SHARE = 0.17;

// Kept across replays until Discord restarts
let lastSpeed = 1;
let lastSkipsSilence = false;
let lastShowsSounds = false;
let lastShowsLegend = false;

// Screen share audio is never the person's own voice, so it counts as someone else in a solo, even their own
function othersSpeaking(lane: Lane, lanes: Lane[], soundboard: Segment[] = []) {
    return mergeSegments([...lanes.filter(l => l !== lane).flatMap(l => l.speaking), ...lanes.flatMap(l => l.screenAudio), ...soundboard], 0);
}

// The mix holds everyone at once, so the only way to hear one person alone is to play just the moments nobody else talks
function computeSoloSegments(lane: Lane, lanes: Lane[], hasYou: boolean, includeOverlaps: boolean, blanked: Segment[], soundboard: Segment[]) {
    const phrases = padSegments(mergeSegments(lane.speaking, PHRASE_GAP_MS), SOLO_PRE_ROLL_MS, SOLO_POST_ROLL_MS);
    // Your own mic is a separate track, so other people never leak into a solo of yourself
    if (lane.isSelf && hasYou) return phrases;
    if (includeOverlaps) return subtract(phrases, blanked);

    const others = padSegments(othersSpeaking(lane, lanes, soundboard), SPEECH_PAD_BEFORE_MS, SPEECH_PAD_AFTER_MS);
    return subtract(subtract(phrases, others), blanked).filter(s => s.end - s.start >= MIN_SOLO_SEGMENT_MS);
}

// Room changes and time spent out of voice, drawn as vertical lines across the timeline
interface Marker {
    t: number;
    kind: "room" | "gap" | "moment";
    label: string;
    title: string;
}

const toInt16 = (bytes: Uint8Array) => {
    const aligned = bytes.byteOffset % 2 ? bytes.slice() : bytes;
    return new Int16Array(aligned.buffer, aligned.byteOffset, aligned.byteLength >> 1);
};

async function loadReplay(id: string): Promise<LoadedReplay> {
    const replay = await Native.readReplay(id);
    const { meta } = replay;
    if (!replay.compressed) return { meta, mix: toInt16(replay.mix), you: replay.you && toInt16(replay.you) };

    const [others, you] = await Promise.all([decodeOpus(replay.others), replay.you && decodeOpus(replay.you)]);
    // Everything after this works with the mix, so your voice goes back in. Values too loud for 16 bits are cut off, as when it was recorded
    if (you) for (let i = 0; i < others.length; i++) others[i] = Math.max(-32768, Math.min(32767, others[i] + Math.round(you[i] * meta.micGain)));
    return { meta, mix: others, you };
}

const VoiceActions = findByPropsLazy("selectVoiceChannel", "selectChannel");

// Like Discord, servers without a picture show the first letter of each word
function GuildIcon({ icon, name, size }: { icon?: string | null; name: string; size: number; }) {
    const style = { width: size, height: size, fontSize: Math.round(size * 0.4) };
    if (icon) return <img className={cl("guild-icon")} src={icon} alt="" style={style} />;
    const initials = name.split(/\s+/).filter(Boolean).map(w => w[0]).join("").slice(0, 3) || "#";
    return <div className={cl("guild-icon", "guild-icon-fallback")} style={style} aria-hidden="true">{initials}</div>;
}

function roomState({ channelId, channelName }: Room) {
    const channel = channelId ? ChannelStore.getChannel(channelId) : null;
    if (!channelId) return { canJoin: false, hint: "This replay was saved before rooms were tracked" };
    if (!channel) return { canJoin: false, hint: `${channelName} no longer exists or you cannot see it` };
    if (SelectedChannelStore.getVoiceChannelId() === channelId) return { canJoin: false, hint: `You are in ${channelName}`, isConnected: true };
    if (!channel.isPrivate() && !PermissionStore.can(PermissionsBits.CONNECT, channel)) return { canJoin: false, hint: `You do not have permission to join ${channelName}` };
    return { canJoin: true, hint: `Join ${channelName}` };
}

// One button however many rooms there were, so the timeline keeps the space
function RoomsButton({ rooms }: { rooms: Room[]; }) {
    useStateFromStores([ChannelStore, SelectedChannelStore, PermissionStore], () => rooms.map(r => roomState(r).hint).join());
    // A replay that went A → B → A lists A once
    const unique = rooms.filter((room, i) => rooms.findIndex(r => r.channelId === room.channelId && r.channelName === room.channelName) === i);

    if (unique.length === 1) {
        const { canJoin, hint, isConnected } = roomState(unique[0]);
        return (
            <Button size="small" variant={isConnected ? "secondary" : "positive"} disabled={!canJoin} title={hint} onClick={() => VoiceActions.selectVoiceChannel(unique[0].channelId)}>
                {isConnected ? "Connected" : "Join"}
            </Button>
        );
    }
    return (
        <Button
            size="small"
            variant="secondary"
            title="Join one of the rooms of this replay"
            aria-haspopup="menu"
            onClick={(e: MouseEvent) => ContextMenuApi.openContextMenu(e, () => (
                <Menu.Menu navId="vc-vr-rooms" onClose={ContextMenuApi.closeContextMenu} aria-label="Rooms of this replay">
                    {unique.map((room, i) => {
                        const { canJoin, isConnected } = roomState(room);
                        return (
                            <Menu.MenuItem
                                key={i}
                                id={`vc-vr-room-${i}`}
                                label={`${isConnected ? "Connected to" : "Join"} ${room.channelName}`}
                                disabled={!canJoin}
                                action={() => VoiceActions.selectVoiceChannel(room.channelId)}
                            />
                        );
                    })}
                </Menu.Menu>
            ))}
        >
            <VoiceChannelIcon size={16} /> {unique.length} Rooms
        </Button>
    );
}

const percent = (ms: number, durationMs: number) => `${Math.min(100, Math.max(0, ms / durationMs * 100))}%`;
const spanStyle = (segment: Segment, durationMs: number) => ({
    left: percent(segment.start, durationMs),
    width: percent(segment.end - segment.start, durationMs)
});

function Avatar({ src, name, talking }: { src: string | null; name: string; talking: boolean; }) {
    const className = cl("avatar", talking && "avatar-talking");
    return src
        ? <img className={className} src={src} alt="" />
        : <div className={cl("avatar", "avatar-fallback", talking && "avatar-talking")} aria-hidden="true">{name.charAt(0).toUpperCase()}</div>;
}

function openProfile(userId: string) {
    openUserProfile(userId).catch(() => showToast({ text: "Discord could not open this profile", variant: "critical" }));
}

function openSoundMenu(e: MouseEvent, play: SoundboardPlay, jump: () => void) {
    ContextMenuApi.openContextMenu(e, () => (
        <Menu.Menu navId="vc-vr-sound" onClose={ContextMenuApi.closeContextMenu} aria-label={play.name}>
            <Menu.MenuItem id="vc-vr-sound-play" label="Play Sound Alone" action={() => playSound(play)} />
            <Menu.MenuItem id="vc-vr-sound-jump" label="Jump to When It Played" action={jump} />
            <Menu.MenuGroup>
                <Menu.MenuItem id="vc-vr-sound-download" label="Download Sound" action={() => downloadSound(play)} />
                <Menu.MenuItem id="vc-vr-sound-name" label={`Copy Name (${play.name})`} action={() => copyWithToast(play.name, "Sound name copied")} />
            </Menu.MenuGroup>
        </Menu.Menu>
    ));
}

function PersonMenu({ userId, identity, onShowPerson }: { userId: string; identity: LiveIdentity; onShowPerson(userId: string): void; }) {
    const isOn = useExcluded(userId);
    return (
        <Menu.Menu navId="vc-vr-person" onClose={ContextMenuApi.closeContextMenu} aria-label={identity.name}>
            <Menu.MenuItem id="vc-vr-person-profile" label="Open Profile" action={() => openProfile(userId)} />
            <Menu.MenuItem id="vc-vr-person-replays" label="Show All Replays With This Person" action={() => onShowPerson(userId)} />
            <Menu.MenuGroup>
                <Menu.MenuItem id="vc-vr-person-username" label={`Copy Username (@${identity.username})`} action={() => copyWithToast(identity.username, "Username copied")} />
                {userId !== UserStore.getCurrentUser()?.id && (
                    <Menu.MenuCheckboxItem id="vc-vr-person-exclude" label="Don't Record Their Voice" checked={isOn} action={() => setExcluded(userId, identity.name, !isOn)} />
                )}
                <Menu.MenuItem id="vc-vr-person-id" label="Copy User ID" action={() => copyWithToast(userId, "User ID copied")} />
                {identity.renamedFrom && (
                    <Menu.MenuItem id="vc-vr-person-old-name" label={`Copy Name at Recording (${identity.renamedFrom})`} action={() => copyWithToast(identity.renamedFrom!, "Name copied")} />
                )}
            </Menu.MenuGroup>
        </Menu.Menu>
    );
}

const openPersonMenu = (e: MouseEvent, userId: string, identity: LiveIdentity, onShowPerson: (userId: string) => void) =>
    ContextMenuApi.openContextMenu(e, () => <PersonMenu userId={userId} identity={identity} onShowPerson={onShowPerson} />);

function VolumeControl({ label, value, disabled, title, onChange }: { label: string; value: number; disabled?: boolean; title?: string; onChange(value: number): void; }) {
    const [lastAudible, setLastAudible] = useState(100);
    const muted = value === 0;

    return (
        <div className={cl("volume", disabled && "volume-disabled")} title={title}>
            <button
                className={cl("volume-mute")}
                aria-label={muted ? `Unmute ${label}` : `Mute ${label}`}
                aria-pressed={muted}
                disabled={disabled}
                onClick={() => {
                    if (!muted) setLastAudible(value);
                    onChange(muted ? lastAudible || 100 : 0);
                }}
            >
                {muted ? <VolumeOffIcon size={14} /> : <VolumeIcon size={14} />}
            </button>
            <input
                type="range"
                min={0}
                max={200}
                step={5}
                value={value}
                disabled={disabled}
                aria-label={`Volume of ${label}`}
                aria-valuetext={`${value}%`}
                style={{ "--vr-volume": `${value / 2}%` } as any}
                onChange={e => onChange(Number(e.target.value))}
            />
            <span className={cl("volume-value")}>{value}%</span>
        </div>
    );
}

interface LaneRowProps {
    lane: Lane;
    // Server whose nicknames are shown
    guildId: string | null;
    ms: number;
    durationMs: number;
    solo: string | null;
    canSolo: boolean;
    overlaps: Segment[];
    blanked: Segment[];
    excluded: Segment[];
    markers: Marker[];
    volume: number;
    screenVolume: number;
    onScreenVolume(value: number): void;
    volumeDisabled: boolean;
    onVolume(value: number): void;
    onSolo(id: string): void;
    onSeekMs(ms: number): void;
    onShowPerson(userId: string): void;
    // Messages they sent in the voice channel's chat during the replay
    messages: ChatMessage[];
    onShowMessage(message: ChatMessage): void;
}

const NO_MESSAGES: ChatMessage[] = [];

function LaneRow({ lane, guildId, ms, durationMs, solo, canSolo, overlaps, blanked, excluded, markers, volume, screenVolume, onScreenVolume, volumeDisabled, onVolume, onSolo, onSeekMs, onShowPerson, messages, onShowMessage }: LaneRowProps) {
    const { participant } = lane;
    const identity = useLiveIdentity(participant, guildId);
    const talking = isInside(lane.speaking, ms);
    const present = isInside(lane.present, ms);
    const deafened = isInside(lane.deafened, ms);
    const isLeftOut = !lane.isSelf && lane.speaking.length > 0 && !subtract(lane.speaking, excluded).length;
    const muted = isInside(lane.muted, ms);
    const isSolo = solo === participant.id;

    // Clicking a speaking bar jumps to the start of that turn, anywhere else seeks to the clicked spot
    const onTrackPointerDown = (e: PointerEvent<HTMLDivElement>) => {
        const rect = e.currentTarget.getBoundingClientRect();
        const clicked = (e.clientX - rect.left) / rect.width * durationMs;
        const turn = lane.speaking.find(s => clicked >= s.start && clicked < s.end);
        onSeekMs(turn ? Math.max(0, turn.start - SOLO_PRE_ROLL_MS) : clicked);
    };

    return (
        <div className={cl("lane", talking && "lane-talking", !present && "lane-absent", isSolo && "lane-solo")}>
            <div className={cl("lane-info")} onContextMenu={e => openPersonMenu(e, participant.id, identity, onShowPerson)}>
                <button className={cl("lane-profile")} onClick={() => openProfile(participant.id)} title={`Open ${identity.name}'s profile`} aria-label={`Open ${identity.name}'s profile`}>
                    <Avatar src={identity.avatar} name={identity.name} talking={talking} />
                </button>
                <div className={cl("lane-names")}>
                    <span className={cl("lane-name")}>
                        <button className={cl("lane-name-button")} onClick={() => openProfile(participant.id)} title={`@${identity.username} · right click to copy`}>
                            {identity.name}
                        </button>
                        {lane.isSelf && <span className={cl("lane-you")}>you</span>}
                        {isInside(lane.streaming, ms) && <span className={cl("lane-live")} title="Sharing their screen">LIVE</span>}
                        {identity.renamedFrom && <span className={cl("lane-renamed")} title="Their name when this was recorded">was {identity.renamedFrom}</span>}
                    </span>
                    <span className={cl("lane-sub")}>
                        {deafened
                            ? <><DeafenIcon size={12} /> Deafened</>
                            : muted
                                ? <><MicOffIcon size={12} /> Muted</>
                                : !present
                                    ? "Not in the call"
                                    : isLeftOut ? "Voice not recorded" : `Talked ${formatTime(lane.talkMs)}`}
                    </span>
                    <VolumeControl
                        label={participant.name}
                        value={volume}
                        disabled={volumeDisabled}
                        title={volumeDisabled ? "Your voice was not recorded in this replay" : undefined}
                        onChange={onVolume}
                    />
                    {lane.screenAudio.length > 0 && !lane.isSelf && (
                        <div className={cl("screen-volume")} title="Audio from their screen share, like a game or music">
                            <span className={cl("screen-volume-label")}>Screen</span>
                            <VolumeControl label={`${participant.name}'s screen audio`} value={screenVolume} onChange={onScreenVolume} />
                        </div>
                    )}
                </div>
                <button
                    className={cl("solo")}
                    aria-pressed={isSolo}
                    disabled={!canSolo}
                    title={canSolo ? `Only play the moments ${participant.name} is talking` : "Nothing to play for this person"}
                    onClick={() => onSolo(participant.id)}
                >
                    Solo
                </button>
            </div>
            <div className={cl("track", lane.screenAudio.length > 0 && "track-split")} onPointerDown={onTrackPointerDown}>
                {lane.watched.map((s, i) => (
                    <div key={`w${i}`} className={cl("band-watched")} style={spanStyle(s, durationMs)} title={`You watched their screen ${formatTime(s.start)} – ${formatTime(s.end)}, so its audio is in the recording`} />
                ))}
                {lane.present.map((s, i) => <div key={`p${i}`} className={cl("band-present")} style={spanStyle(s, durationMs)} />)}
                {lane.streaming.map((s, i) => (
                    <div key={`v${i}`} className={cl("band-live")} style={spanStyle(s, durationMs)} title={`Sharing their screen ${formatTime(s.start)} – ${formatTime(s.end)}`} />
                ))}
                {lane.audience.map((s, i) => (
                    <div key={`l${i}`} className={cl("band-audience")} style={spanStyle(s, durationMs)} title={`In the stage audience ${formatTime(s.start)} – ${formatTime(s.end)}`} />
                ))}
                {lane.camera.map((s, i) => (
                    <div key={`c${i}`} className={cl("band-camera")} style={spanStyle(s, durationMs)} title={`Camera on ${formatTime(s.start)} – ${formatTime(s.end)}`} />
                ))}
                {lane.screenAudio.map((s, i) => (
                    <div key={`a${i}`} className={cl("screen-audio")} style={spanStyle(s, durationMs)} title={`Audio from ${participant.name}'s screen ${formatTime(s.start)} – ${formatTime(s.end)}`} />
                ))}
                {!lane.isSelf && blanked.map((s, i) => (
                    <div key={`b${i}`} className={cl("band-blanked")} style={spanStyle(s, durationMs)} title="Not recorded: you were playing a replay in the viewer here" />
                ))}
                {!lane.isSelf && excluded.map((s, i) => (
                    <div key={`x${i}`} className={cl("band-blanked")} style={spanStyle(s, durationMs)} title="Not recorded: somebody you left out of recordings was talking here" />
                ))}
                {lane.muted.map((s, i) => (
                    <div key={`m${i}`} className={cl("band-muted")} style={spanStyle(s, durationMs)} title={`Muted ${formatTime(s.start)} – ${formatTime(s.end)}`} />
                ))}
                {lane.deafened.map((s, i) => (
                    <div key={`d${i}`} className={cl("band-deafened")} style={spanStyle(s, durationMs)} title={`Deafened ${formatTime(s.start)} – ${formatTime(s.end)}`} />
                ))}
                {lane.speaking.map((s, i) => (
                    <div key={`s${i}`} className={cl("speech")} style={spanStyle(s, durationMs)} title={`${participant.name} talking ${formatTime(s.start)} – ${formatTime(s.end)}`} />
                ))}
                {overlaps.map((s, i) => (
                    <div key={`o${i}`} className={cl("overlap")} style={spanStyle(s, durationMs)} title="Someone else was talking at the same time" />
                ))}
                {lane.joins.map(t => (
                    <div key={`j${t}`} className={cl("marker", "marker-join")} style={{ left: percent(t, durationMs) }} title={`Joined at ${formatTime(t)}`}><JoinIcon size={10} /></div>
                ))}
                {lane.leaves.map(t => (
                    <div key={`l${t}`} className={cl("marker", "marker-leave")} style={{ left: percent(t, durationMs) }} title={`Left at ${formatTime(t)}`}><LeaveIcon size={10} /></div>
                ))}
                {lane.media.map((m, i) => (
                    <div
                        key={`md${i}`}
                        className={cl("band-media")}
                        style={spanStyle(m, durationMs)}
                        title={`You played ${m.name}${m.channelName ? ` from #${m.channelName}` : ""} · ${formatTime(m.start)} – ${formatTime(m.end)}. Its sound is in the recording`}
                    >
                        {m.preview && <img src={m.preview} alt="" />}
                        <span>▶ {m.name}</span>
                    </div>
                ))}
                {lane.typing.map((s, i) => (
                    <div key={`ty${i}`} className={cl("band-typing")} style={spanStyle(s, durationMs)} title={`Typing in the chat ${formatTime(s.start)} – ${formatTime(s.end)}`} />
                ))}
                {messages.map(m => (
                    <button
                        key={m.id}
                        className={cl("chat-marker", m.deletedAt != null && "chat-marker-deleted")}
                        style={{ left: percent(m.t, durationMs) }}
                        title={`${formatTime(m.t)} · ${plainText(m.content) || m.attachments.map(a => a.name).join(", ") || m.stickers.map(st => `Sticker: ${st.label}`).join(", ") || "Message"}${m.edits.length ? " (edited)" : ""}${m.deletedAt != null ? " (deleted)" : ""}`}
                        aria-label={`Show message sent at ${formatTime(m.t)}`}
                        onPointerDown={e => e.stopPropagation()}
                        onClick={() => onShowMessage(m)}
                    >
                        <ChatIcon size={12} />
                    </button>
                ))}
                {lane.soundboard.map((play, i) => (
                    <button
                        key={`sb${i}`}
                        className={cl("sound-marker")}
                        style={{ left: percent(play.t, durationMs) }}
                        title={`${play.name} · played at ${formatTime(play.t)} · click to hear it alone, right click for more`}
                        aria-label={`Play ${play.name} alone`}
                        onPointerDown={e => e.stopPropagation()}
                        onClick={() => playSound(play)}
                        onContextMenu={e => openSoundMenu(e, play, () => onSeekMs(play.t))}
                    >
                        {play.emojiId ? <img src={emojiUrl(play.emojiId)} alt="" /> : <span>{play.emoji ?? "🔊"}</span>}
                    </button>
                ))}
                {markers.map(m => <div key={`${m.kind}${m.t}`} className={cl("marker-line", `marker-line-${m.kind}`)} style={{ left: percent(m.t, durationMs) }} title={m.title} />)}
                <div className={cl("playhead")} />
            </div>
        </div>
    );
}

// Its own row, as an activity usually goes on for longer than anything a person does
function ActivityLane({ row, durationMs, onSeekMs }: { row: ActivityRow; durationMs: number; onSeekMs(ms: number): void; }) {
    return (
        <div className={cl("lane", "lane-activity")}>
            <div className={cl("lane-info")}>
                {row.icon ? <img className={cl("activity-icon")} src={row.icon} alt="" /> : <span className={cl("activity-icon")} aria-hidden="true">🎮</span>}
                <div className={cl("lane-names")}>
                    <span className={cl("lane-name")} title={row.name}>{row.name}</span>
                    <span className={cl("lane-sub")} title={row.people.join(", ")}>
                        {row.people.length > 2 ? `${row.people.slice(0, 2).join(", ")} +${row.people.length - 2}` : row.people.join(", ")}
                    </span>
                </div>
                <button className={cl("solo")} title={`Open ${row.name} in the voice channel you are in`} onClick={() => openActivity(row.applicationId, row.name)}>
                    Open
                </button>
            </div>
            <div
                className={cl("track")}
                onPointerDown={e => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    onSeekMs((e.clientX - rect.left) / rect.width * durationMs);
                }}
            >
                {row.segments.map((s, i) => (
                    <div key={i} className={cl("band-activity")} style={spanStyle(s, durationMs)} title={`${row.name} ${formatTime(s.start)} – ${formatTime(s.end)}`}>{row.name}</div>
                ))}
                {row.heard.map((s, i) => (
                    <div key={`h${i}`} className={cl("band-activity-heard")} style={spanStyle(s, durationMs)} title={`You took part ${formatTime(s.start)} – ${formatTime(s.end)}, so its sound is in the recording`} />
                ))}
            </div>
        </div>
    );
}

function SeekBar({ engine, ms, durationMs }: { engine: Engine; ms: number; durationMs: number; }) {
    const seekTo = (e: PointerEvent<HTMLDivElement>) => {
        const rect = e.currentTarget.getBoundingClientRect();
        engine.seek((e.clientX - rect.left) / rect.width * engine.duration);
    };

    const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
        const actions: Record<string, () => void> = {
            ArrowLeft: () => engine.seek(engine.now() - SEEK_STEP_S),
            ArrowRight: () => engine.seek(engine.now() + SEEK_STEP_S),
            Home: () => engine.seek(0),
            End: () => engine.seek(engine.duration)
        };
        if (!actions[e.key]) return;
        e.preventDefault();
        e.stopPropagation();
        actions[e.key]();
    };

    return (
        <div
            className={cl("seek")}
            role="slider"
            tabIndex={0}
            aria-label="Playback position"
            aria-valuemin={0}
            aria-valuemax={Math.round(durationMs / 1000)}
            aria-valuenow={Math.round(ms / 1000)}
            aria-valuetext={`${formatTime(ms)} of ${formatTime(durationMs)}`}
            onPointerDown={e => {
                e.currentTarget.setPointerCapture(e.pointerId);
                seekTo(e);
            }}
            onPointerMove={e => e.currentTarget.hasPointerCapture(e.pointerId) && seekTo(e)}
            onKeyDown={onKeyDown}
        >
            <div className={cl("seek-rail")}>
                <div className={cl("seek-fill")} />
            </div>
            <div className={cl("seek-thumb")} />
        </div>
    );
}

function Player({ data, onDeleted, onShowPerson }: { data: LoadedReplay; onDeleted(): void; onShowPerson(userId: string): void; }) {
    const { meta } = data;
    const { durationMs } = meta;
    const lanes = useMemo(() => buildLanes(meta), [meta]);
    const chat = useMemo(() => buildChat(meta), [meta]);
    const participants = useMemo(() => new Map(meta.participants.map(p => [p.id, p])), [meta]);
    const chatByUser = useMemo(() => {
        const byUser = new Map<string, ChatMessage[]>();
        for (const m of chat) if (m.sentInReplay) byUser.set(m.userId, [...byUser.get(m.userId) ?? [], m]);
        return byUser;
    }, [chat]);
    const [tab, setTab] = useState<"timeline" | "chat">("timeline");
    const [focusMessage, setFocusMessage] = useState<string | null>(null);
    const engine = useMemo(() => createEngine(data), [data]);
    const rootRef = useRef<HTMLDivElement>(null);

    const [tenths, setTenths] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [volumes, setVolumes] = useState<Record<string, number>>({});
    const [otherSounds, setOtherSounds] = useState(100);
    const [solo, setSolo] = useState<string | null>(null);
    const [includeOverlaps, setIncludeOverlaps] = useState(false);
    // A stage can have hundreds of listeners who never spoke; they stay folded so the speakers are easy to find
    const listenerLanes = useMemo(() => lanes.filter(isListenerOnly), [lanes]);
    const [showAudience, setShowAudience] = useState(false);
    const [confirmDelete, setConfirmDelete] = useState(false);

    const ms = tenths * 100;
    const blanked = useMemo(() => meta.blanked ?? [], [meta]);
    const excluded = useMemo(() => meta.excluded ?? [], [meta]);
    const silenced = useMemo(() => mergeSegments([...blanked, ...excluded], 0), [blanked, excluded]);
    // Nicknames come from the first server of the replay
    const nicknameGuildId = meta.rooms?.find(r => r.guildId)?.guildId ?? null;
    const rooms = useMemo<Room[]>(
        () => meta.rooms?.length ? meta.rooms : [{ t: 0, channelId: "", guildName: meta.guildName, channelName: meta.channelName }],
        [meta]
    );
    const moments = useMemo(() => markedMoments(meta), [meta]);
    const markers = useMemo<Marker[]>(() => {
        const list: Marker[] = [
            ...rooms.slice(1).map(r => ({
                t: r.t,
                kind: "room" as const,
                label: `→ ${r.channelName}`,
                title: `Moved to ${r.guildName ? `${r.guildName} - ` : ""}${r.channelName}`
            })),
            ...(meta.gaps ?? []).map(g => ({
                t: g.t,
                kind: "gap" as const,
                label: `Cut ${formatTime(g.durationMs)}`,
                title: `Nothing was recorded for ${formatTime(g.durationMs)}, as you were out of voice or had stopped the recording. That time is cut from the audio`
            }))
        ].sort((a, b) => a.t - b.t);

        // A label only shows when it has room after the last one. The others are still named when you point at their line
        let last = -Infinity;
        const labeled = list.map(m => {
            if (m.t - last < meta.durationMs * LABEL_SHARE) return { ...m, label: "" };
            last = m.t;
            return m;
        });
        return [...labeled, ...moments.map(t => ({ t, kind: "moment" as const, label: "", title: `You marked this moment at ${formatTime(t)}` }))];
    }, [meta, rooms, moments]);
    const [soundDurations, setSoundDurations] = useState<Record<string, number>>({});
    useEffect(() => {
        let cancelled = false;
        const ids = [...new Set<string>(lanes.flatMap(l => l.soundboard.map(s => s.soundId)))];
        Promise.all(ids.map(async id => [id, await soundDuration(id)] as const))
            .then(entries => !cancelled && setSoundDurations(Object.fromEntries(entries)));
        return () => { cancelled = true; };
    }, [lanes]);
    const soundboard = useMemo(() => soundboardSegments(lanes, soundDurations, DEFAULT_SOUND_MS), [lanes, soundDurations]);
    const media = useMemo(() => mediaSegments(lanes), [lanes]);
    const activities = useMemo(() => activityRows(lanes), [lanes]);
    // Sounds that are nobody's voice: a solo skips them like it skips other people
    const extraSounds = useMemo(() => mergeSegments([...soundboard, ...media], 0), [soundboard, media]);

    const soloLane = lanes.find(l => l.participant.id === solo) ?? null;
    const soloSegments = useMemo(
        () => soloLane ? computeSoloSegments(soloLane, lanes, meta.hasYou, includeOverlaps, silenced, extraSounds) : [],
        [soloLane, lanes, meta.hasYou, includeOverlaps, silenced, extraSounds]
    );
    const soloOverlaps = useMemo(() => {
        if (!soloLane) return [];
        return intersect(soloLane.speaking, othersSpeaking(soloLane, lanes, extraSounds));
    }, [soloLane, lanes, extraSounds]);
    // Solo segments are padded, so only the talking inside them counts
    const soloPlayedMs = soloLane ? intersect(soloLane.speaking, soloSegments).reduce((sum, s) => sum + s.end - s.start, 0) : 0;
    const audibleLanes = useMemo(() => audibleSources(lanes, soundboard, media), [lanes, soundboard, media]);
    const selfId = lanes.find(l => l.isSelf)?.participant.id;

    const [showsSounds, setShowsSounds] = useState(lastShowsSounds);
    const [showsLegend, setShowsLegend] = useState(lastShowsLegend);
    const [speed, setSpeed] = useState(lastSpeed);
    const [skipsSilence, setSkipsSilence] = useState(lastSkipsSilence);
    useEffect(() => {
        lastSpeed = speed;
        engine.setSpeed(speed);
    }, [engine, speed]);

    // Somebody you turned down to 0 is silence too
    const heardSegments = useMemo(() => {
        if (!skipsSilence) return [];
        const isMuted = ({ id }: { id: string; }) => (volumes[id] ?? 100) === 0;
        const muted = mergeSegments(audibleLanes.filter(s => isMuted(s) && !s.isBackground).flatMap(s => s.speech), 0);
        const others = subtract(subtract(mergeSegments(audibleLanes.filter(s => !isMuted(s)).flatMap(s => s.speech), 0), muted), silenced);
        const self = lanes.find(l => l.isSelf);
        const mine = self && meta.hasYou && !isMuted(self.participant) ? padSegments(self.speaking, SPEECH_PAD_BEFORE_MS, SPEECH_PAD_AFTER_MS) : [];
        return mergeSegments([...others, ...mine], MIN_SILENCE_MS);
    }, [skipsSilence, volumes, audibleLanes, lanes, meta, silenced]);

    // Only when asked for, and it can be taken back. People turned down to 0 stay that way
    const [evened, setEvened] = useState<Record<string, { set: number; original: number; }> | null>(null);
    // Leaves alone what was changed by hand since
    const undoEven = () => {
        setVolumes(v => ({ ...v, ...Object.fromEntries(Object.entries(evened!).filter(([id, { set }]) => v[id] === set).map(([id, { original }]) => [id, original])) }));
        setEvened(null);
    };
    const [isMeasuring, setIsMeasuring] = useState(false);
    const evenOut = async () => {
        setIsMeasuring(true);
        const levels = await measureVoices(data, lanes.filter(l => volumes[l.participant.id] !== 0), extraSounds);
        setIsMeasuring(false);
        // The sliders could be moved while it listened
        const current = live.current.volumes;
        const even = Object.fromEntries(Object.entries(evenVolumes(levels)).filter(([id]) => (current[id] ?? 100) === (volumes[id] ?? 100)));
        if (!Object.keys(even).length) return showToast({ text: "That needs at least two people who also talk while nobody else does", variant: "critical" });
        setEvened(before => ({ ...before, ...Object.fromEntries(Object.entries(even).map(([id, set]) => {
            const last = before?.[id];
            const now = volumes[id] ?? 100;
            return [id, { set, original: last && last.set === now ? last.original : now }];
        })) }));
        setVolumes(v => ({ ...v, ...even }));
    };

    const live = useRef({ soloSegments, soloSelf: false, solo, volumes, otherSounds });
    live.current = { soloSegments: soloLane ? soloSegments : heardSegments, soloSelf: !!soloLane?.isSelf && meta.hasYou, solo, volumes, otherSounds };

    useEffect(() => () => engine.dispose(), [engine]);

    useEffect(() => {
        let frame = 0;
        const update = () => {
            let t = engine.now();
            const state = live.current;
            const tMs = t * 1000;
            const othersVolume = othersVolumeAt(audibleLanes, tMs, state.volumes, state.otherSounds);
            const youVolume = selfId ? (state.volumes[selfId] ?? 100) / 100 : 1;

            if (state.solo) engine.setGains(state.soloSelf ? 0 : 1, state.soloSelf ? youVolume || 1 : 0);
            else engine.setGains(othersVolume, youVolume);

            if (engine.playing) {
                const segments = state.soloSegments;
                // Solo mode skips straight to the next moment the chosen person talks alone, and skipping silence to the next sound. Segments already include the pre-roll
                if (segments.length && !segments.some(s => tMs >= s.start - 30 && tMs < s.end)) {
                    const next = segments.find(s => s.start > tMs);
                    engine.seek(next ? next.start / 1000 : engine.duration);
                    t = engine.now();
                }
            }
            return t;
        };
        const tick = () => {
            const t = update();
            // It also ends on its own
            setPlaying(engine.playing);
            rootRef.current?.style.setProperty("--vr-progress", String(engine.duration ? t / engine.duration : 0));
            const nextTenths = Math.floor(t * 10);
            setTenths(prev => prev === nextTenths ? prev : nextTenths);
            frame = requestAnimationFrame(tick);
        };
        frame = requestAnimationFrame(tick);
        const hiddenTimer = setInterval(() => document.hidden && update(), HIDDEN_TICK_MS);
        return () => {
            cancelAnimationFrame(frame);
            clearInterval(hiddenTimer);
        };
    }, [engine, audibleLanes, selfId]);

    const togglePlay = useCallback(() => {
        if (engine.playing) engine.pause();
        else engine.play();
        setPlaying(engine.playing);
    }, [engine]);

    const toggleSolo = (id: string) => {
        const next = solo === id ? null : id;
        setSolo(next);
        const lane = lanes.find(l => l.participant.id === next);
        const segments = lane ? computeSoloSegments(lane, lanes, meta.hasYou, includeOverlaps, silenced, soundboard) : [];
        if (segments.length) {
            const current = engine.now() * 1000;
            const turn = segments.find(s => s.end > current) ?? segments[0];
            engine.seek(turn.start / 1000);
            if (!engine.playing) {
                engine.play();
                setPlaying(true);
            }
        }
    };

    const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
        const tag = (e.target as HTMLElement).tagName;
        if (tag === "INPUT" || tag === "BUTTON") return;
        if (e.key === " ") {
            e.preventDefault();
            togglePlay();
        } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            engine.seek(engine.now() + (e.key === "ArrowLeft" ? -SEEK_STEP_S : SEEK_STEP_S));
        }
    };

    const onDelete = async () => {
        if (!confirmDelete) return setConfirmDelete(true);
        engine.pause();
        await Native.deleteReplay(meta.id);
        onDeleted();
    };

    const guildNames = [...new Set(rooms.map(r => r.guildName).filter(Boolean))].join(", ");
    const speakingNow = lanes.filter(l => isInside(l.speaking, ms));
    const labeled = markers.filter(m => m.label);
    const tickStep = pickTickStep(durationMs);
    const ticks: number[] = [];
    for (let t = 0; t <= durationMs; t += tickStep) ticks.push(t);

    const showMessage = (message: ChatMessage) => {
        engine.seek(message.t / 1000);
        setFocusMessage(message.id);
        setTab("chat");
    };

    const renderLane = (lane: Lane) => (
        <LaneRow
            key={lane.participant.id}
            lane={lane}
            guildId={nicknameGuildId}
            onShowPerson={onShowPerson}
            ms={ms}
            durationMs={durationMs}
            solo={solo}
            canSolo={lane.isSelf ? lane.speaking.length > 0 && meta.hasYou : subtract(lane.speaking, silenced).length > 0}
            overlaps={lane === soloLane ? soloOverlaps : []}
            blanked={blanked}
            excluded={excluded}
            markers={markers}
            volume={volumes[lane.participant.id] ?? 100}
            screenVolume={volumes[screenKey(lane.participant.id)] ?? 100}
            onScreenVolume={value => setVolumes(v => ({ ...v, [screenKey(lane.participant.id)]: value }))}
            volumeDisabled={lane.isSelf && !meta.hasYou}
            onVolume={value => setVolumes(v => ({ ...v, [lane.participant.id]: value }))}
            onSolo={toggleSolo}
            onSeekMs={t => engine.seek(t / 1000)}
            messages={chatByUser.get(lane.participant.id) ?? NO_MESSAGES}
            onShowMessage={showMessage}
        />
    );

    return (
        <div className={cl("player")} ref={rootRef} onKeyDown={onKeyDown} tabIndex={-1}>
            <header className={cl("player-head")}>
                <div className={cl("player-heading")}>
                    <h2 className={cl("player-title")} title={rooms.map(r => r.channelName).join(" → ")}>{rooms.map(r => r.channelName).join(" → ")}</h2>
                    <div className={cl("player-sub")}>
                        {`${formatDate(meta.createdAt)} · ${formatTime(durationMs)} · `}{lanes.length} {lanes.length === 1 ? "person" : "people"}{guildNames && ` · ${guildNames}`}
                    </div>
                </div>
                <div className={cl("player-actions")}>
                    <RoomsButton rooms={rooms} />
                    <Button size="small" onClick={() => { engine.pause(); setPlaying(false); openExportModal({ meta, mix: data.mix, you: data.you, lanes, volumes, otherSounds, soundDurations }); }}>
                        <VideoIcon size={16} /> Export
                    </Button>
                    <Button size="small" variant="secondary" onClick={() => Native.showReplay(meta.id)}>
                        <FolderIcon size={16} /> Show File
                    </Button>
                    <Button
                        size="small"
                        variant={confirmDelete ? "dangerPrimary" : "dangerSecondary"}
                        onClick={onDelete}
                        onBlur={() => setConfirmDelete(false)}
                    >
                        <TrashIcon size={16} /> {confirmDelete ? "Confirm Delete" : "Delete"}
                    </Button>
                </div>
            </header>

            <div className={cl("transport")}>
                <button className={cl("play")} onClick={togglePlay} aria-label={playing ? "Pause" : "Play"}>
                    {playing ? <PauseIcon size={20} /> : <PlayIcon size={20} />}
                </button>
                <span className={cl("time")}>{formatTime(ms)} <span className={cl("time-total")}>/ {formatTime(durationMs)}</span></span>
                <div className={cl("speeds")} role="radiogroup" aria-label="Playback speed">
                    {SPEEDS.map(value => (
                        <button key={value} type="button" role="radio" aria-checked={value === speed} className={cl("speed", value === speed && "speed-on")} onClick={() => setSpeed(value)}>
                            {value}x
                        </button>
                    ))}
                </div>
                <SeekBar engine={engine} ms={ms} durationMs={durationMs} />
                <button type="button" className={cl("even")} aria-expanded={showsSounds} title="Volumes of the soundboard, videos and other sounds" onClick={() => setShowsSounds(lastShowsSounds = !showsSounds)}>
                    Sounds {showsSounds ? "▴" : "▾"}
                </button>
                {showsSounds && (
                    <div className={cl("sounds")}>
                        <div className={cl("tracks")}>
                            <span className={cl("tracks-label")}>Other sounds</span>
                            <VolumeControl
                                label="other sounds"
                                value={otherSounds}
                                title="Audio while nobody is talking, like notification sounds and the soundboard"
                                onChange={setOtherSounds}
                            />
                        </div>
                        {soundboard.length > 0 && (
                            <div className={cl("tracks")}>
                                <span className={cl("tracks-label")}>Soundboard</span>
                                <VolumeControl
                                    label="soundboard sounds"
                                    value={volumes[SOUNDBOARD_KEY] ?? 100}
                                    title="Soundboard sounds played in the call"
                                    onChange={value => setVolumes(v => ({ ...v, [SOUNDBOARD_KEY]: value }))}
                                />
                            </div>
                        )}
                        {media.length > 0 && (
                            <div className={cl("tracks")}>
                                <span className={cl("tracks-label")}>Videos</span>
                                <VolumeControl
                                    label="videos you played"
                                    value={volumes[MEDIA_KEY] ?? 100}
                                    title="Sound of videos and audio files you played from the chat"
                                    onChange={value => setVolumes(v => ({ ...v, [MEDIA_KEY]: value }))}
                                />
                            </div>
                        )}
                        {activities.some(row => row.heard.length) && (
                            <div className={cl("tracks")}>
                                <span className={cl("tracks-label")}>Activities</span>
                                <VolumeControl
                                    label="activities"
                                    value={volumes[ACTIVITY_KEY] ?? 100}
                                    title="Sound of the activity you had open, while nobody is talking over it"
                                    onChange={value => setVolumes(v => ({ ...v, [ACTIVITY_KEY]: value }))}
                                />
                            </div>
                        )}
                    </div>
                )}
            </div>

            <div className={cl("now")}>
                {chat.length > 0 && (
                    <div className={cl("tabs")} role="tablist" aria-label="Replay view">
                        <button role="tab" aria-selected={tab === "timeline"} className={cl("tab", tab === "timeline" && "tab-on")} onClick={() => setTab("timeline")}>
                            Timeline
                        </button>
                        <button role="tab" aria-selected={tab === "chat"} className={cl("tab", tab === "chat" && "tab-on")} onClick={() => { setFocusMessage(null); setTab("chat"); }}>
                            <ChatIcon size={14} /> Chat · {chat.filter(m => m.sentInReplay).length}
                        </button>
                    </div>
                )}
                <span className={cl("now-text")}>
                    {soloLane
                        ? soloLane.isSelf && meta.hasYou
                            ? <>Solo: <b>{soloLane.participant.name}</b>. Playing only your own mic track.</>
                            : includeOverlaps
                                ? <>Solo: <b>{soloLane.participant.name}</b>. All their turns play, so you will hear others in the yellow parts.</>
                                : soloSegments.length
                                    ? <>Solo: <b>{soloLane.participant.name}</b> alone. {soloOverlaps.length ? `${formatTime(soloPlayedMs)} of ${formatTime(soloLane.talkMs)} plays; yellow parts are skipped because others talked over them.` : "Everything they said plays."}</>
                                    : <>Solo: <b>{soloLane.participant.name}</b> never talks alone in this replay. Turn on talked-over parts to hear them.</>
                        : speakingNow.length
                            ? <>Talking now: <b>{speakingNow.map(l => l.participant.name).join(", ")}</b></>
                            : "Nobody is talking right now"}
                </span>
                {soloLane && !(soloLane.isSelf && meta.hasYou) && (
                    <label className={cl("track-toggle")}>
                        <input type="checkbox" checked={includeOverlaps} onChange={e => setIncludeOverlaps(e.target.checked)} />
                        Include talked-over parts
                    </label>
                )}
                {!soloLane && (
                    <label className={cl("track-toggle")} title="Jumps over the parts where nobody talks and nothing plays">
                        <input type="checkbox" checked={skipsSilence} onChange={e => setSkipsSilence(lastSkipsSilence = e.target.checked)} />
                        Skip silence
                    </label>
                )}
            </div>

            {moments.length > 0 && (
                <div className={cl("moments")}>
                    <span>Your moments</span>
                    {moments.map(t => (
                        <button key={t} type="button" className={cl("moment")} title="Go to 10 seconds before it" onClick={() => engine.seek(Math.max(0, t - MOMENT_LEAD_MS) / 1000)}>
                            <StarIcon size={12} /> {formatTime(t)}
                        </button>
                    ))}
                </div>
            )}

            {tab === "chat" && chat.length > 0 ? (
                <ChatView messages={chat} lanes={lanes} participants={participants} guildId={nicknameGuildId} ms={ms} focusId={focusMessage} onSeekMs={t => engine.seek(t / 1000)} />
            ) : lanes.length ? (
                <div className={cl("timeline")}>
                    <div className={cl("axis")}>
                        <div className={cl("axis-spacer")}>
                            <button type="button" className={cl("even")} disabled={isMeasuring} title="Raises quiet people and lowers loud ones. You can still change everyone yourself" onClick={evenOut}>
                                {isMeasuring ? "Listening…" : "Even out volumes"}
                            </button>
                            {evened && (
                                <button type="button" className={cl("even")} title="Back to the volumes from before" onClick={undoEven}>
                                    Undo
                                </button>
                            )}
                            <button type="button" className={cl("even", "legend-toggle")} aria-expanded={showsLegend} title="What the colors and signs mean" onClick={() => setShowsLegend(lastShowsLegend = !showsLegend)}>
                                Legend
                            </button>
                        </div>
                        <div className={cl("axis-track")}>
                            {labeled.map(m => (
                                <span key={`${m.kind}${m.t}`} className={cl("axis-marker", `axis-marker-${m.kind}`)} style={{ left: percent(m.t, durationMs) }} title={m.title}>
                                    {m.label}
                                </span>
                            ))}
                            {ticks.map(t => <span key={t} className={cl("tick")} style={{ left: percent(t, durationMs) }}>{!labeled.some(m => t > m.t - durationMs * 0.12 && t < m.t + durationMs * 0.08) && formatTime(t)}</span>)}
                        </div>
                    </div>
                    <div className={cl("lanes")}>
                        {activities.map(row => <ActivityLane key={row.applicationId} row={row} durationMs={durationMs} onSeekMs={t => engine.seek(t / 1000)} />)}
                        {lanes.filter(l => !listenerLanes.includes(l)).map(renderLane)}
                        {listenerLanes.length > 0 && (
                            <button className={cl("audience-toggle")} onClick={() => setShowAudience(v => !v)} aria-expanded={showAudience}>
                                <span className={cl("audience-faces")}>
                                    {listenerLanes.slice(0, 5).map(l => l.participant.avatar
                                        ? <img key={l.participant.id} src={l.participant.avatar} alt="" />
                                        : <span key={l.participant.id}>{l.participant.name.charAt(0).toUpperCase()}</span>)}
                                </span>
                                <span className={cl("audience-label")}>
                                    Audience · {listenerLanes.length} {listenerLanes.length === 1 ? "listener" : "listeners"} who never spoke
                                </span>
                                <span className={cl("audience-action")}>{showAudience ? "Hide" : "Show"}</span>
                            </button>
                        )}
                        {showAudience && listenerLanes.map(renderLane)}
                    </div>
                    {showsLegend && <div className={cl("legend")}>
                        <span><i className={cl("swatch", "swatch-speech")} /> Talking</span>
                        <span><i className={cl("swatch", "swatch-muted")} /> Muted</span>
                        <span><i className={cl("swatch", "swatch-deafened")} /> Deafened</span>
                        <span><i className={cl("swatch", "swatch-overlap")} /> Talked over (solo)</span>
                        <span><JoinIcon size={10} /> Joined <LeaveIcon size={10} /> Left</span>
                        {blanked.length > 0 && <span><i className={cl("swatch", "swatch-blanked")} /> Not recorded (replay playing)</span>}
                        {excluded.length > 0 && <span><i className={cl("swatch", "swatch-blanked")} /> Not recorded (somebody left out was talking)</span>}
                        {lanes.some(l => l.streaming.length || l.screenAudio.length) && <>
                            <span><i className={cl("swatch", "swatch-live")} /> Screen share</span>
                            <span><i className={cl("swatch", "swatch-screen-audio")} /> Screen audio</span>
                            <span><i className={cl("swatch", "swatch-watched")} /> You watched</span>
                        </>}
                        {lanes.some(l => l.audience.length) && <span><i className={cl("swatch", "swatch-audience")} /> In the stage audience</span>}
                        {soundboard.length > 0 && <span>🔊 Soundboard (click to hear it alone)</span>}
                        {chat.length > 0 && <span><ChatIcon size={10} /> Chat message <i className={cl("swatch", "swatch-typing")} /> Typing</span>}
                        {media.length > 0 && <span><i className={cl("swatch", "swatch-media")} /> Video you played (its sound)</span>}
                        {activities.length > 0 && <span><i className={cl("swatch", "swatch-activity")} /> Activity <i className={cl("swatch", "swatch-activity-heard")} /> Its sound is in the recording</span>}
                        <span className={cl("legend-keys")}>Volumes apply while that person talks · overlapping speech uses the lowest volume</span>
                    </div>}
                </div>
            ) : (
                <div className={cl("empty")}>No voice activity was recorded in this replay.</div>
            )}
        </div>
    );
}

function ReplayLoader({ id, onDeleted, onShowPerson }: { id: string; onDeleted(): void; onShowPerson(userId: string): void; }) {
    const [data, setData] = useState<LoadedReplay | null>(null);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        loadReplay(id)
            .then(replay => !cancelled && setData(replay))
            .catch(e => !cancelled && setError(e instanceof Error ? e.message : String(e)));
        return () => { cancelled = true; };
    }, [id]);

    if (error) return <div className={cl("empty")}>This replay could not be opened: {error}</div>;
    if (!data) return <div className={cl("empty")}>Loading replay…</div>;
    return <Player data={data} onDeleted={onDeleted} onShowPerson={onShowPerson} />;
}

const dayKey = (t: number) => new Date(t).toDateString();
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function dayLabel(t: number) {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    if (dayKey(t) === dayKey(Date.now())) return "Today";
    if (dayKey(t) === dayKey(yesterday.getTime())) return "Yesterday";
    return new Date(t).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
}

// Replays are grouped by the day they were recorded, newest day first, with how much was recorded that day
function ReplayList({ replays, selected, onSelect }: { replays: ReplaySummary[] | null; selected: string | null; onSelect(id: string): void; }) {
    const days: { key: string; start: number; replays: ReplaySummary[]; }[] = [];
    for (const replay of replays ?? []) {
        const start = replay.startedAt;
        const day = days.find(d => d.key === dayKey(start));
        if (day) day.replays.push(replay);
        else days.push({ key: dayKey(start), start, replays: [replay] });
    }
    return (
        <nav className={cl("list")} aria-label="Saved replays">
            {days.map(day => [
                <div key={`day-${day.key}`} className={cl("list-day")}>
                    <span>{dayLabel(day.start)}</span>
                    <span className={cl("list-day-total")}>{day.replays.length} · {formatTime(day.replays.reduce((sum, r) => sum + r.durationMs, 0))}</span>
                </div>,
                ...day.replays.map(replay => (
                <button
                    key={replay.id}
                    className={cl("list-item", replay.id === selected && "list-item-selected")}
                    aria-current={replay.id === selected}
                    onClick={() => onSelect(replay.id)}
                >
                    <GuildIcon icon={replay.guilds[0]?.icon} name={replay.guilds[0]?.name ?? replay.title} size={36} />
                    <span className={cl("list-text")}>
                        <span className={cl("list-channel")}>
                            {replay.recovered && <span className={cl("badge")}>Recovered</span>}
                            {replay.auto && !replay.recovered && <span className={cl("badge", "badge-auto")} title="Saved automatically. Deleted after the time set in the settings">Auto</span>}
                            {replay.title}
                            {replay.moments > 0 && <span className={cl("list-moments")} title={`${replay.moments} marked ${replay.moments === 1 ? "moment" : "moments"}`}><StarIcon size={11} /> {replay.moments}</span>}
                        </span>
                        <span className={cl("list-guild")}>{replay.guildName || "Direct call"}</span>
                        <span className={cl("list-meta")}>{clock.format(replay.startedAt)} – {clock.format(replay.createdAt)} · {formatTime(replay.durationMs)}</span>
                    </span>
                </button>
                ))
            ])}
        </nav>
    );
}

interface ServerEntry {
    key: string;
    name: string;
    icon: string | null;
    count: number;
}

function ServerFilter({ servers, total, filter, onFilter }: { servers: ServerEntry[]; total: number; filter: string | null; onFilter(key: string | null): void; }) {
    return (
        <div className={cl("servers")} role="tablist" aria-label="Filter replays by server">
            <button
                role="tab"
                aria-selected={filter == null}
                className={cl("server", filter == null && "server-selected")}
                title={`All servers · ${total} replays`}
                onClick={() => onFilter(null)}
            >
                <span className={cl("server-all")}>All</span>
                <span className={cl("server-count")}>{total}</span>
            </button>
            {servers.map(server => (
                <button
                    key={server.key}
                    role="tab"
                    aria-selected={filter === server.key}
                    aria-label={server.name}
                    className={cl("server", filter === server.key && "server-selected")}
                    title={`${server.name} · ${server.count} ${server.count === 1 ? "replay" : "replays"}`}
                    onClick={() => onFilter(server.key)}
                >
                    <GuildIcon icon={server.icon} name={server.name} size={36} />
                    <span className={cl("server-count")}>{server.count}</span>
                </button>
            ))}
        </div>
    );
}

type PersonSummary = ReplaySummary["people"][number];

// Matches the name saved with the replay and the name the account has today, so renamed people are still found
function personMatches(person: PersonSummary, needle: string) {
    if (/^\d+$/.test(needle)) return person.id.startsWith(needle);
    const user = UserStore.getUser(person.id);
    return [person.name, person.username, user?.username, user?.globalName].some(n => n?.toLowerCase().includes(needle));
}

function PersonBadge({ person }: { person: PersonSummary; }) {
    const identity = useLiveIdentity({ ...person, avatar: null }, null);
    return (
        <span className={cl("person")}>
            <Avatar src={identity.avatar} name={identity.name} talking={false} />
            <span className={cl("person-names")}>
                <span className={cl("person-name")}>{identity.name}</span>
                <span className={cl("person-username")}>@{identity.username}</span>
            </span>
        </span>
    );
}

function PersonSearch({ replays, query, person, onQuery, onPerson }: {
    replays: ReplaySummary[];
    query: string;
    person: string | null;
    onQuery(query: string): void;
    onPerson(userId: string | null): void;
}) {
    const needle = query.trim().toLowerCase().replace(/^@/, "");

    const suggestions = useMemo(() => {
        if (!needle) return [];
        const found = new Map<string, PersonSummary & { count: number; }>();
        for (const replay of replays) {
            for (const p of replay.people) {
                if (!personMatches(p, needle)) continue;
                const entry = found.get(p.id) ?? { ...p, count: 0 };
                entry.count++;
                found.set(p.id, entry);
            }
        }
        return [...found.values()].sort((a, b) => b.count - a.count).slice(0, 6);
    }, [replays, needle]);

    if (person) {
        const pinned = replays.flatMap(r => r.people).find(p => p.id === person) ?? { id: person, name: person, username: person };
        return (
            <div className={cl("person-pinned")}>
                <PersonBadge person={pinned} />
                <button className={cl("person-clear")} aria-label="Show replays of everyone" title="Show replays of everyone" onClick={() => onPerson(null)}>×</button>
            </div>
        );
    }

    return (
        <div className={cl("search")}>
            <input
                className={cl("search-input")}
                type="search"
                placeholder="Find a person by name or ID"
                aria-label="Find a person by name, username or user ID"
                value={query}
                onChange={e => onQuery(e.target.value)}
                onKeyDown={e => {
                    if (e.key === "Escape" && query) {
                        e.stopPropagation();
                        onQuery("");
                    } else if (e.key === "Enter" && suggestions[0]) {
                        onPerson(suggestions[0].id);
                    }
                }}
            />
            {needle && (
                <div className={cl("suggestions")} role="listbox" aria-label="People">
                    {suggestions.map(p => (
                        <button key={p.id} role="option" aria-selected={false} className={cl("suggestion")} onClick={() => onPerson(p.id)} title={`Show the ${p.count} replays with this person`}>
                            <PersonBadge person={p} />
                            <span className={cl("suggestion-count")}>{p.count}</span>
                        </button>
                    ))}
                    {!suggestions.length && <div className={cl("suggestion-empty")}>No one by that name or ID</div>}
                </div>
            )}
        </div>
    );
}

// Kept across openings of the viewer
let lastServerFilter: string | null = null;

function ReplayViewer({ modalProps, initialId }: { modalProps: any; initialId?: string; }) {
    const [replays, setReplays] = useState<ReplaySummary[] | null>(null);
    const [selected, setSelected] = useState<string | null>(initialId ?? null);
    const [filter, setFilter] = useState<string | null>(initialId ? null : lastServerFilter);
    const [query, setQuery] = useState("");
    const [person, setPerson] = useState<string | null>(null);

    const reload = useCallback(async () => {
        setReplays(await Native.listReplays());
    }, []);

    useEffect(() => { reload(); }, [reload]);

    const servers = useMemo(() => {
        const map = new Map<string, ServerEntry>();
        for (const replay of replays ?? []) {
            for (const guild of replay.guilds) {
                const entry = map.get(guild.key) ?? { ...guild, count: 0 };
                entry.count++;
                entry.icon ??= guild.icon;
                map.set(guild.key, entry);
            }
        }
        return [...map.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    }, [replays]);

    // A filter for a server whose replays were all deleted falls back to everything
    const activeFilter = filter != null && servers.some(s => s.key === filter) ? filter : null;
    const needle = query.trim().toLowerCase().replace(/^@/, "");
    // Server and person filters combine. While typing, replays with anyone matching the search stay visible
    const visible = useMemo(
        () => replays?.filter(r =>
            (activeFilter == null || r.guilds.some(g => g.key === activeFilter))
            && (person ? r.people.some(p => p.id === person) : !needle || r.people.some(p => personMatches(p, needle)))
        ) ?? null,
        [replays, activeFilter, person, needle]
    );
    const activeServer = servers.find(s => s.key === activeFilter);

    useEffect(() => {
        if (!visible) return;
        setSelected(current => current && visible.some(r => r.id === current) ? current : visible[0]?.id ?? null);
    }, [visible]);

    const showPerson = (userId: string | null) => {
        setPerson(userId);
        setQuery("");
    };

    const chooseFilter = (key: string | null) => {
        lastServerFilter = key;
        setFilter(key);
    };

    return (
        <ModalRoot {...modalProps} size={ModalSize.LARGE} className={cl("modal")}>
            <ModalHeader className={cl("header")}>
                <h1 className={cl("title")}>Voice Replays</h1>
                <ModalCloseButton onClick={modalProps.onClose} />
            </ModalHeader>
            <ModalContent className={cl("content")}>
                {replays?.length === 0 ? (
                    <div className={cl("empty", "empty-large")}>
                        No replays yet. Click the replay button next to mute, or press your save shortcut, while you are in a voice channel.
                    </div>
                ) : (
                    <div className={cl("layout")}>
                        <div className={cl("sidebar")}>
                            <PersonSearch replays={replays ?? []} query={query} person={person} onQuery={setQuery} onPerson={showPerson} />
                            {servers.length > 1 && <ServerFilter servers={servers} total={replays?.length ?? 0} filter={activeFilter} onFilter={chooseFilter} />}
                            <div className={cl("sidebar-title")}>
                                {activeServer ? activeServer.name : "All servers"}
                                <span className={cl("sidebar-count")}>{visible?.length ?? 0}</span>
                            </div>
                            <ReplayList replays={visible} selected={selected} onSelect={setSelected} />
                        </div>
                        {selected
                            ? <ReplayLoader key={selected} id={selected} onDeleted={reload} onShowPerson={showPerson} />
                            : <div className={cl("empty")}>Loading…</div>}
                    </div>
                )}
            </ModalContent>
        </ModalRoot>
    );
}

const SafeViewer = ErrorBoundary.wrap(ReplayViewer, { noop: false });

export function openReplayViewer(replayId?: string) {
    openModal(props => <SafeViewer modalProps={props} initialId={replayId} />);
}
