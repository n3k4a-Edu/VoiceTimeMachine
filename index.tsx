/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { Paragraph } from "@components/Paragraph";
import { openPluginModal } from "@components/settings";
import { Logger } from "@utils/Logger";
import { relaunch } from "@utils/native";
import definePlugin, { OptionType } from "@utils/types";
import { findComponentByCodeLazy } from "@webpack";
import { ChannelStore, ContextMenuApi, GuildStore, IconUtils, Menu, SelectedChannelStore, showToast, useEffect, UserStore, useState } from "@webpack/common";
import type { MouseEvent } from "react";

import { refreshActivities, startActivityWatch, stopActivityWatch } from "./activities";
import { onMessageCreate, onMessageDelete, onMessageUpdate, onReaction, onTyping, RawEmoji, RawMessage } from "./chat";
import { blobToDataUrl, onSoundboard, onSpeaking, onStreamWatch, onVoiceStateUpdates, setEventChannel, SoundboardEffect, startEvents, stopEvents } from "./events";
import { startCompressing, stopCompressing } from "./compress";
import { ClockIcon, FileIcon, FolderIcon, ReplayIcon, SaveIcon, SettingsIcon, StarIcon, TrashIcon } from "./icons";
import { Native } from "./ipc";
import { startMediaWatch, stopMediaWatch } from "./media";
import { isMicOutdated, startMic, stopMic, watchMicDevices } from "./mic";
import managedStyle from "./style.css?managed";
import type { ReplayStatus, SaveResult, UpdateInfo } from "./types";
import { openReplayViewer } from "./viewer";

const PanelButton = findComponentByCodeLazy(".GREEN,positionKeyStemOverride:");
const logger = new Logger("VoiceTimeMachine");

// Discord can stay open for days, so starting is not enough
const UPDATE_CHECK_MS = 3 * 60 * 60_000;
// The menu looks again when the last check is older than this
const UPDATE_STALE_MS = 10 * 60_000;
const DURATIONS = [30, 60, 120, 300, 600, 900, 1800];

const settings = definePluginSettings({
    duration: {
        type: OptionType.SELECT,
        description: "How much audio the replay buffer keeps",
        options: DURATIONS.map(value => ({ label: formatDuration(value), value, default: value === 300 })),
        onChange: pushConfig
    },
    recordMode: {
        type: OptionType.SELECT,
        description: "When the buffer records",
        options: [
            { label: "Only while in a voice channel", value: "voice", default: true },
            { label: "Always (also captures Discord sounds outside calls)", value: "always" }
        ],
        onChange: syncCapture
    },
    includeMic: {
        type: OptionType.BOOLEAN,
        description: "Include your own voice. Only records while Discord is actually sending your mic (respects mute and push to talk)",
        default: true,
        onChange: syncCapture
    },
    micVolume: {
        type: OptionType.SLIDER,
        description: "Volume of your own voice in saved replays (%)",
        markers: [0, 50, 100, 150, 200],
        default: 100,
        stickToMarkers: false,
        onChange: pushConfig
    },
    trimSilence: {
        type: OptionType.BOOLEAN,
        description: "Cut silence at the start and end of saved replays",
        default: true,
        onChange: pushConfig
    },
    autoSave: {
        type: OptionType.SELECT,
        description: "Keep recording and save on its own: one file per hour (or the length below), in a folder per day. The file grows every 5 minutes, a new one starts on the hour and at midnight",
        options: [
            { label: "Off (save by hand)", value: 0 },
            { label: "One file every 15 minutes", value: 15 },
            { label: "One file every 30 minutes", value: 30 },
            { label: "One file every hour", value: 60, default: true },
            { label: "One file every 2 hours", value: 120 }
        ],
        onChange: pushConfig
    },
    autoDelete: {
        type: OptionType.SELECT,
        description: "Delete automatic saves after this long. Replays you save yourself are never deleted",
        options: [
            { label: "Never", value: 0 },
            { label: "1 day", value: 1 },
            { label: "3 days", value: 3 },
            { label: "7 days", value: 7, default: true },
            { label: "30 days", value: 30 }
        ],
        onChange: () => {
            pushConfig();
            Native.cleanupAutoSaves();
        }
    },
    compress: {
        type: OptionType.BOOLEAN,
        description: "Make automatic saves about 5 to 10 times smaller once their file is complete, by turning them from WAV into Opus (.ogg). Replays you save yourself stay WAV",
        default: true,
        onChange: pushConfig
    },
    hotkey: {
        type: OptionType.STRING,
        description: "Shortcut that saves a replay, even while Discord is in the background (e.g. Ctrl+Alt+Shift+R). Leave empty to disable",
        default: "Ctrl+Alt+Shift+R",
        onChange: applyHotkey
    },
    momentHotkey: {
        type: OptionType.STRING,
        description: "Shortcut that marks this moment, so you find it again in a long recording. Works while Discord is in the background. Leave empty to disable",
        default: "Ctrl+Alt+Shift+M",
        onChange: applyHotkey
    },
    showButton: {
        type: OptionType.BOOLEAN,
        description: "Show the replay button next to mute and deafen. Right click it for more options",
        default: true
    },
    checkUpdates: {
        type: OptionType.BOOLEAN,
        description: "Look for a new version of this plugin on GitHub when Discord starts, and every few hours",
        default: true
    },
    saveFolder: {
        type: OptionType.STRING,
        description: "Folder replays are saved to",
        default: "",
        hidden: true
    },
    folder: {
        type: OptionType.COMPONENT,
        component: () => <FolderSetting />
    }
});

let running = false;
let voiceChannelId: string | null = null;
let status: ReplayStatus | null = null;
let statusTimer: ReturnType<typeof setInterval> | null = null;
let lastSeenSaveId = -1;
let lastSeenMomentId = -1;
let lastAutoError: string | null = null;
let update: UpdateInfo | null = null;
let updateCheckedAt = 0;
let unwatchMic = () => { };
let updateTimer: ReturnType<typeof setInterval> | null = null;
let updateState: "available" | "installing" | "installed" = "available";
const statusListeners = new Set<() => void>();

function formatDuration(seconds: number) {
    seconds = Math.round(seconds);
    if (seconds < 60) return `${seconds} seconds`;
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    if (rest) return `${minutes}:${String(rest).padStart(2, "0")} minutes`;
    return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

const formatClock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

const guildIcons = new Map<string, string | null>();

// Embedded like avatars, so replays keep the server picture. Pushes the config again once it has loaded
async function loadGuildIcon(guildId: string) {
    if (guildIcons.has(guildId)) return;
    guildIcons.set(guildId, null);

    const guild = GuildStore.getGuild(guildId);
    const url = guild?.icon && IconUtils.getGuildIconURL({ id: guild.id, icon: guild.icon, size: 64, canAnimate: false });
    if (!url) return;

    try {
        guildIcons.set(guildId, await blobToDataUrl(await (await fetch(url)).blob()));
        if (running) pushConfig();
    } catch { }
}

function getChannelNames() {
    const channel = voiceChannelId ? ChannelStore.getChannel(voiceChannelId) : null;
    if (!channel) return { channelId: null, guildId: null, guildName: "", channelName: "Voice", guildIcon: null };

    const guild = channel.guild_id ? GuildStore.getGuild(channel.guild_id) : null;
    if (guild) loadGuildIcon(guild.id);
    return {
        channelId: channel.id,
        guildId: guild?.id ?? null,
        guildName: guild?.name ?? "",
        channelName: channel.name || "Call",
        guildIcon: guild ? guildIcons.get(guild.id) ?? null : null
    };
}

function pushConfig() {
    const { duration, saveFolder, trimSilence, micVolume, autoSave, autoDelete, compress } = settings.store;
    Native.configure({
        maxSeconds: duration,
        saveFolder,
        trimSilence,
        micVolume,
        autoSaveMinutes: autoSave,
        autoDeleteDays: autoDelete,
        compress,
        selfId: UserStore.getCurrentUser()?.id ?? "",
        ...getChannelNames()
    });
}

async function applyHotkey() {
    // Both let go first, as one may want the keys the other had
    await Native.setMomentHotkey("");
    const errors = [await Native.setHotkey(settings.store.hotkey), await Native.setMomentHotkey(settings.store.momentHotkey)].filter(Boolean);
    if (errors.length) showToast({ text: `Voice Time Machine: ${errors.join(" ")}`, variant: "critical" });
}

let syncQueue = Promise.resolve();

// Voice events and setting changes often arrive together. Running syncs one at a time prevents opening the mic or capture twice
function syncCapture() {
    syncQueue = syncQueue.then(syncCaptureNow).catch(e => logger.error("Failed to update capture", e));
    return syncQueue;
}

// Without this, your voice would be missing after a headset is unplugged or changed during a call
function syncMic() {
    syncQueue = syncQueue.then(async () => {
        const isWanted = () => running && voiceChannelId && settings.store.includeMic;
        // All of that can change while it looks
        if (!isWanted() || !await isMicOutdated() || !isWanted()) return;
        stopMic();
        await startMic(Native.pushMic);
    }).catch(e => logger.error("Failed to change the microphone", e));
}

async function syncCaptureNow() {
    if (!running) return;
    pushConfig();

    const shouldRecord = settings.store.recordMode === "always" || voiceChannelId != null;
    if (!shouldRecord) {
        stopMic();
        setEventChannel(null, false);
        await Native.stop();
        return refreshStatus();
    }

    const result = await Native.start();
    if (!running) return;

    if (!result.ok) {
        logger.error("Capture failed to start:", result.error);
        showToast({ text: `Voice Time Machine could not start: ${result.error}`, variant: "critical" });
        return refreshStatus();
    }

    setEventChannel(voiceChannelId, !!result.fresh);
    refreshActivities();
    if (settings.store.includeMic && voiceChannelId) await startMic(Native.pushMic);
    else stopMic();

    refreshStatus();
}

function announceSave(result: SaveResult) {
    if (result.id <= lastSeenSaveId) return;
    lastSeenSaveId = result.id;

    if (result.ok) showToast({ text: `Saved ${formatDuration(result.seconds ?? 0)} replay. Right click the replay button to view it`, variant: "success" });
    else showToast({ text: `Voice Time Machine: ${result.error}`, variant: "critical", duration: 5000 });
}

async function refreshStatus() {
    try {
        status = await Native.getStatus();
    } catch {
        return;
    }

    // Saves made through the global hotkey only show up here
    if (status.lastSave) {
        if (lastSeenSaveId === -1) lastSeenSaveId = status.lastSave.id;
        else announceSave(status.lastSave);
    } else if (lastSeenSaveId === -1) {
        lastSeenSaveId = 0;
    }

    const momentId = status.lastMoment?.id ?? 0;
    if (lastSeenMomentId !== -1 && momentId > lastSeenMomentId) {
        if (!status.lastMoment!.ok) showToast({ text: "Nothing is being recorded, so there is no moment to mark", variant: "critical" });
        else showToast({ text: status.autoSave.minutes ? "Moment marked" : "Moment marked. Save the replay to keep it", variant: "success" });
    }
    lastSeenMomentId = momentId;

    // Automatic saves are silent, only a failure is worth interrupting for
    const autoError = status.autoSave.lastError;
    if (autoError && autoError !== lastAutoError) showToast({ text: `Voice Time Machine could not save automatically: ${autoError}`, variant: "critical", duration: 6000 });
    lastAutoError = autoError;

    statusListeners.forEach(listener => listener());
}

function useStatus() {
    const [, forceUpdate] = useState(0);
    useEffect(() => {
        const listener = () => forceUpdate(n => n + 1);
        statusListeners.add(listener);
        return () => void statusListeners.delete(listener);
    }, []);
    return status;
}

async function saveReplay(seconds?: number) {
    announceSave(await Native.save(seconds));
    refreshStatus();
}

async function saveRecovered(auto = false) {
    const result = await Native.saveRecovery(auto);
    if (result) announceSave(result);
    refreshStatus();
    return result;
}

async function announceRecovery() {
    pushConfig();
    let info = await Native.checkRecovery();
    // With automatic saving on, nothing should depend on a click, so the leftover audio is saved right away.
    // Several Discords can have been closed at once
    while (info && settings.store.autoSave) {
        const result = await saveRecovered(true);
        if (result && !result.ok) return;
        info = await Native.checkRecovery();
    }
    if (!info) return;
    showToast({ text: `Discord closed while recording. ${formatDuration(info.seconds)} recovered, right click the replay button to save it`, variant: "default", duration: 8000 });
}

async function checkUpdate() {
    if (!settings.store.checkUpdates || updateState !== "available") return;
    updateCheckedAt = Date.now();
    const found = await Native.checkUpdate();
    if (!found || found.version === update?.version || updateState !== "available") return;
    update = found;
    showToast({ text: `Voice Time Machine ${update.version} is out. Right click the replay button to update`, variant: "default", duration: 6000 });
}

async function installUpdate() {
    if (updateState === "installed") return relaunch();
    if (updateState === "installing") return;
    if (!update?.canInstall) return Native.openReleases();

    updateState = "installing";
    showToast({ text: "Updating Voice Time Machine...", variant: "default" });
    const { ok, error } = await Native.installUpdate();
    updateState = ok ? "installed" : "available";
    if (ok) showToast({ text: "Voice Time Machine is updated. Restart Discord to use the new version", variant: "success", duration: 6000 });
    else showToast({ text: `Voice Time Machine could not update: ${error}`, variant: "critical", duration: 8000 });
}

function FolderSetting() {
    const { saveFolder } = settings.use(["saveFolder"]);
    const [defaultFolder, setDefaultFolder] = useState("");

    useEffect(() => {
        Native.getDefaultFolder().then(setDefaultFolder);
    }, []);

    const setFolder = (folder: string) => {
        settings.store.saveFolder = folder;
        pushConfig();
    };

    return (
        <div>
            <Paragraph>Replays are saved to <b>{saveFolder || defaultFolder}</b></Paragraph>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
                <Button size="small" onClick={() => openReplayViewer()}>
                    Open Replay Viewer
                </Button>
                <Button size="small" variant="secondary" onClick={async () => {
                    const folder = await Native.chooseFolder();
                    if (folder) setFolder(folder);
                }}>
                    Change Folder
                </Button>
                <Button size="small" variant="secondary" onClick={() => Native.openFolder()}>
                    Open Folder
                </Button>
                {saveFolder && (
                    <Button size="small" variant="secondary" onClick={() => setFolder("")}>
                        Reset
                    </Button>
                )}
            </div>
        </div>
    );
}

function PanelIcon() {
    const capturing = useStatus()?.capturing ?? false;

    return (
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
            <path
                fill="currentColor"
                d="M12 2a10 10 0 1 1-9.95 11h2.02A8 8 0 1 0 6.34 6.34L9 9H2V2l2.93 2.93A9.97 9.97 0 0 1 12 2Z"
            />
            <circle cx="12" cy="12" r="3.5" fill={capturing ? "var(--status-danger)" : "currentColor"} />
        </svg>
    );
}

function ReplayMenu() {
    const [, setVersion] = useState(update?.version);
    useEffect(() => {
        if (Date.now() - updateCheckedAt > UPDATE_STALE_MS) checkUpdate().then(() => setVersion(update?.version));
    }, []);

    const maxSeconds = status?.maxSeconds ?? settings.store.duration;
    const buffered = Math.min(status?.bufferedSeconds ?? 0, maxSeconds);
    const lastReplayId = status?.lastSave?.ok ? status.lastSave.replayId : undefined;
    // Longer clips than what is buffered would just save the same audio as "Save Replay"
    const shorterClips = DURATIONS.filter(seconds => seconds < buffered);

    const heading = status?.capturing
        ? `Recording · ${formatClock(buffered)} buffered${status.autoSave.minutes ? " · auto-save on" : ""}`
        : buffered
            ? `Stopped · ${formatClock(buffered)} from the last call`
            : "Not recording";

    return (
        <Menu.Menu navId="vc-voice-time-machine" onClose={ContextMenuApi.closeContextMenu} aria-label="Voice Time Machine">
            {update && (
                <Menu.MenuItem
                    id="vc-vr-update"
                    label={updateState === "installed" ? "Restart Discord to Finish Updating" : updateState === "installing" ? "Updating..." : `Update to ${update.version}`}
                    color="brand"
                    disabled={updateState === "installing"}
                    action={installUpdate}
                />
            )}
            {status?.recovery && (
                <Menu.MenuGroup label={`Recovered · ${formatClock(status.recovery.seconds)} from before Discord closed`}>
                    <Menu.MenuItem
                        id="vc-vr-save-recovered"
                        label="Save Recovered Audio"
                        leadingAccessory={{ type: "icon", icon: SaveIcon }}
                        action={() => saveRecovered()}
                    />
                    <Menu.MenuItem
                        id="vc-vr-discard-recovered"
                        label="Discard Recovered Audio"
                        color="danger"
                        leadingAccessory={{ type: "icon", icon: TrashIcon }}
                        action={async () => {
                            await Native.discardRecovery();
                            refreshStatus();
                        }}
                    />
                </Menu.MenuGroup>
            )}
            <Menu.MenuGroup label={heading}>
                <Menu.MenuItem
                    id="vc-vr-save"
                    label={buffered ? `Save Replay (${formatClock(buffered)})` : "Save Replay"}
                    leadingAccessory={{ type: "icon", icon: SaveIcon }}
                    disabled={!buffered}
                    action={() => saveReplay()}
                />
                <Menu.MenuItem id="vc-vr-save-short" label="Save Shorter Clip" leadingAccessory={{ type: "icon", icon: ClockIcon }} disabled={!shorterClips.length}>
                    {shorterClips.map(seconds => (
                        <Menu.MenuItem
                            key={seconds}
                            id={`vc-vr-save-${seconds}`}
                            label={`Last ${formatDuration(seconds)}`}
                            action={() => saveReplay(seconds)}
                        />
                    ))}
                </Menu.MenuItem>
                <Menu.MenuItem
                    id="vc-vr-mark"
                    label="Mark This Moment"
                    leadingAccessory={{ type: "icon", icon: StarIcon }}
                    disabled={!status?.capturing}
                    action={async () => {
                        await Native.markMoment();
                        refreshStatus();
                    }}
                />
                <Menu.MenuItem id="vc-vr-viewer" label="Open Replay Viewer" leadingAccessory={{ type: "icon", icon: ReplayIcon }} action={() => openReplayViewer()} />
            </Menu.MenuGroup>
            <Menu.MenuGroup>
                {lastReplayId && (
                    <Menu.MenuItem id="vc-vr-last" label="View Last Replay" leadingAccessory={{ type: "icon", icon: FileIcon }} action={() => openReplayViewer(lastReplayId)} />
                )}
                <Menu.MenuItem id="vc-vr-folder" label="Open Replays Folder" leadingAccessory={{ type: "icon", icon: FolderIcon }} action={() => Native.openFolder()} />
                <Menu.MenuItem id="vc-vr-settings" label="Voice Time Machine Settings" leadingAccessory={{ type: "icon", icon: SettingsIcon }} action={() => openPluginModal(plugin)} />
            </Menu.MenuGroup>
        </Menu.Menu>
    );
}

function ReplayButton(props: { nameplate?: unknown; }) {
    const { showButton } = settings.use(["showButton"]);
    const current = useStatus();

    if (!showButton || !current) return null;

    const buffered = formatDuration(current.bufferedSeconds);
    const tooltipText = current.error && !current.capturing
        ? `Voice Time Machine error: ${current.error}`
        : current.capturing
            ? `Save voice replay (${buffered} buffered). Right click for more`
            : current.bufferedSeconds
                ? `Save voice replay (${buffered} from the last call). Right click for more`
                : "Voice Time Machine. Right click to open your replays";

    return (
        <PanelButton
            tooltipText={tooltipText}
            icon={PanelIcon}
            redGlow={!!current.error && !current.capturing}
            plated={props?.nameplate != null}
            onClick={() => current.bufferedSeconds ? saveReplay() : openReplayViewer()}
            onContextMenu={(e: MouseEvent) => ContextMenuApi.openContextMenu(e, () => <ReplayMenu />)}
        />
    );
}

const plugin = definePlugin({
    name: "VoiceTimeMachine",
    description: "Keeps the last minutes of your voice channel in a buffer. Save them with one click and review who talked, muted, joined or left in a timeline viewer",
    authors: [{ name: "N3K4A", id: 358977666482831371n }],
    settings,
    managedStyle,

    patches: [
        {
            find: "#{intl::USER_PROFILE_ACCOUNT_POPOUT_BUTTON_A11Y_LABEL}",
            replacement: {
                // Same spot GameActivityToggle uses. The lookahead skips buttons other plugins already inserted there
                match: /children:\[(?=(?:[^,]{1,150}?\(arguments\[0\]\),)*.{0,25}?accountContainerRef)/,
                replace: "children:[$self.ReplayButton(arguments[0]),"
            }
        }
    ],

    flux: {
        VOICE_CHANNEL_SELECT({ channelId }: { channelId: string | null; }) {
            voiceChannelId = channelId ?? null;
            syncCapture();
        },
        RTC_CONNECTION_STATE({ state, context }: { state: string; context: string; }) {
            if (context !== "default" || (state !== "RTC_CONNECTED" && state !== "RTC_DISCONNECTED")) return;
            const current = SelectedChannelStore.getVoiceChannelId() ?? null;
            if (current === voiceChannelId) return;
            voiceChannelId = current;
            syncCapture();
        },
        VOICE_STATE_UPDATES({ voiceStates }: { voiceStates: Parameters<typeof onVoiceStateUpdates>[0]; }) {
            onVoiceStateUpdates(voiceStates);
        },
        SPEAKING({ userId, speakingFlags, context }: { userId: string; speakingFlags: number; context: string; }) {
            onSpeaking(userId, speakingFlags, context);
        },
        STREAM_WATCH({ streamKey }: { streamKey?: string; }) {
            onStreamWatch(streamKey, true);
        },
        STREAM_CLOSE({ streamKey }: { streamKey?: string; }) {
            onStreamWatch(streamKey, false);
        },
        STREAM_DELETE({ streamKey }: { streamKey?: string; }) {
            onStreamWatch(streamKey, false);
        },
        VOICE_CHANNEL_EFFECT_SEND(effect: SoundboardEffect) {
            onSoundboard(effect);
        },
        MESSAGE_CREATE({ channelId, message, optimistic }: { channelId: string; message?: RawMessage; optimistic?: boolean; }) {
            onMessageCreate(channelId, message, optimistic);
        },
        MESSAGE_UPDATE({ message }: { message?: RawMessage; }) {
            onMessageUpdate(message);
        },
        MESSAGE_DELETE({ channelId, id }: { channelId: string; id: string; }) {
            onMessageDelete(channelId, [id]);
        },
        MESSAGE_DELETE_BULK({ channelId, ids }: { channelId: string; ids: string[]; }) {
            onMessageDelete(channelId, ids);
        },
        TYPING_START({ channelId, userId }: { channelId: string; userId?: string; }) {
            onTyping(channelId, userId, true);
        },
        TYPING_STOP({ channelId, userId }: { channelId: string; userId?: string; }) {
            onTyping(channelId, userId, false);
        },
        // Your own typing is only announced locally
        TYPING_START_LOCAL({ channelId }: { channelId: string; }) {
            onTyping(channelId, UserStore.getCurrentUser()?.id, true);
        },
        TYPING_STOP_LOCAL({ channelId }: { channelId: string; }) {
            onTyping(channelId, UserStore.getCurrentUser()?.id, false);
        },
        MESSAGE_REACTION_ADD({ channelId, messageId, userId, emoji }: { channelId: string; messageId: string; userId?: string; emoji?: RawEmoji; }) {
            onReaction(channelId, messageId, userId, emoji, true);
        },
        MESSAGE_REACTION_REMOVE({ channelId, messageId, userId, emoji }: { channelId: string; messageId: string; userId?: string; emoji?: RawEmoji; }) {
            onReaction(channelId, messageId, userId, emoji, false);
        }
    },

    start() {
        running = true;
        voiceChannelId = SelectedChannelStore.getVoiceChannelId() ?? null;
        startEvents({ pushEvents: Native.pushEvents, pushParticipants: Native.pushParticipants });
        startMediaWatch();
        startActivityWatch();
        unwatchMic = watchMicDevices(syncMic);
        applyHotkey();
        syncCapture();
        statusTimer = setInterval(refreshStatus, 1000);
        announceRecovery().then(() => Native.cleanupAutoSaves());
        startCompressing();
        checkUpdate();
        updateTimer = setInterval(checkUpdate, UPDATE_CHECK_MS);
    },

    stop() {
        running = false;
        if (statusTimer) clearInterval(statusTimer);
        statusTimer = null;
        if (updateTimer) clearInterval(updateTimer);
        updateTimer = null;
        stopCompressing();
        unwatchMic();
        stopMic();
        stopMediaWatch();
        stopActivityWatch();
        stopEvents();
        Native.shutdown();
        status = null;
        lastSeenSaveId = -1;
        lastSeenMomentId = -1;
    },

    ReplayButton: ErrorBoundary.wrap(ReplayButton, { noop: true })
});

export default plugin;
