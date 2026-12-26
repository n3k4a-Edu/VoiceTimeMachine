/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { type Context, definePhoenixPlugin, type OverlayItem, type Settings } from "@n3kcord/phoenix";
import { shell } from "electron";
import { readFile, writeFile } from "fs/promises";
import { join } from "path";

import { audioFile, replayPaths } from "../buffer";
import { checkRecovery, checkUpdate, configure, discardRecovery, getDefaultFolder, getStatus, listReplays, openFolder, save, saveRecovery, setHotkey, shutdown, start as startRecorder, stop as stopRecorder } from "../native";
import { target } from "../target";
import type { ReplayMeta, SaveResult } from "../types";
import { currentCall, followCall, loadPicture, NO_EVENT, onSoundboard, onStream, updateVoices } from "./call";
import { CHAT_EVENTS, forgetMessages, onChat } from "./chat";
import { setMicMuted, startMic, stopMic } from "./mic";
import { createPage } from "./page";

const settings = {
    duration: {
        type: "select",
        description: "How much audio the replay buffer keeps",
        default: "300",
        options: [["30 seconds", 30], ["1 minute", 60], ["2 minutes", 120], ["5 minutes", 300], ["10 minutes", 600], ["15 minutes", 900], ["30 minutes", 1800]].map(([label, value]) => ({ label: String(label), value: String(value) }))
    },
    autoSave: {
        type: "select",
        description: "Keep recording and save on its own, in a folder per day. The file grows every 5 minutes",
        default: "60",
        options: [["Off (save by hand)", 0], ["One file every 15 minutes", 15], ["One file every 30 minutes", 30], ["One file every hour", 60], ["One file every 2 hours", 120]].map(([label, value]) => ({ label: String(label), value: String(value) }))
    },
    autoDelete: {
        type: "select",
        description: "Delete automatic saves after this long, also those of Discord Classic in the same folder. Replays you save yourself are never deleted",
        default: "0",
        options: [["Never", 0], ["1 day", 1], ["3 days", 3], ["7 days", 7], ["30 days", 30]].map(([label, value]) => ({ label: String(label), value: String(value) }))
    },
    hotkey: { type: "string", description: "Shortcut that saves a replay, also in a game. Leave empty to disable", default: "Ctrl+Alt+Shift+R" },
    includeMic: {
        type: "boolean",
        description: "Include your own voice, from the default microphone of Windows. Phoenix does not say when it sends your voice, so this records you whenever you are not muted, also while push to talk is not pressed",
        default: false
    },
    micVolume: { type: "number", description: "Volume of your own voice in saved replays (%)", default: 100, min: 0, max: 200 },
    trimSilence: { type: "boolean", description: "Cut silence at the start and end of saved replays", default: true },
    showRecording: { type: "boolean", description: "Show in a corner of Discord that it records", default: true },
    checkUpdates: { type: "boolean", description: "Look for a new version of this plugin on GitHub when Phoenix starts, and every few hours", default: true },
    saveFolder: { type: "string", description: "Folder replays are saved to. Without one it is Voice Replays in your documents, like in Discord Classic", default: "" }
} satisfies Settings;
type ReplayContext = Context<typeof settings>;

const VOICE_EVENTS = ["READY", "READY_SUPPLEMENTAL", "VOICE_STATE_UPDATE", "VOICE_STATE_UPDATE_BATCH", "PASSIVE_UPDATE_V2", "CALL_CREATE", "GUILD_DELETE", "CHANNEL_DELETE"];
/** How long a call goes on while Phoenix is not connected. */
const GRACE_MS = 15_000;
const WATCH_MS = 5000;
const UPDATE_CHECK_MS = 3 * 60 * 60_000;
const MAX_LISTED = 10;
const NAME = "VoiceTimeMachine";

const icons = new Map<string, string | null>();
/** Those without a connection, and whether their time is over. */
const offline = new Map<ReplayContext, boolean>();
/** What the user was told about this call, so that it is said once. */
const told = new Set<string>();
/** The channel in which recording did not start, which is tried again only when the user does something. */
let failed: string | null = null;
let isRecoveryChecked = false;
let hotkey: string | null = null;
let toldVersion: string | null = null;
let queue: Promise<unknown> = Promise.resolve();

/** The voice channel this Phoenix is in, and not another device of the same account. */
function channelOf(context: ReplayContext) {
    if (offline.get(context)) return null;
    const { cache, selfId } = context;
    const state = cache.voiceStates.get(selfId ?? "");
    return state?.channel_id && state.session_id === cache.sessionId ? { channelId: String(state.channel_id), state } : null;
}

function describeRoom({ cache }: ReplayContext, channelId: string) {
    const channel = cache.channels.get(channelId), guild = cache.guilds.get(channel?.guild_id);
    const people = channel?.recipient_ids?.map((id: string) => cache.users.get(id)?.global_name ?? cache.users.get(id)?.username).filter(Boolean).join(", ");
    return { channelId, guildId: guild?.id ?? null, guildName: guild?.name ?? "", channelName: channel?.name || people || "Call", guildIcon: icons.get(guild?.id ?? "") ?? null };
}

function setUp(context: ReplayContext) {
    const { duration, autoSave, autoDelete, micVolume, trimSilence, saveFolder } = context.settings, owner = currentCall()?.context ?? context, here = channelOf(owner);
    configure(NO_EVENT, {
        maxSeconds: Number(duration), autoSaveMinutes: Number(autoSave), autoDeleteDays: Number(autoDelete), micVolume, trimSilence, saveFolder: saveFolder.trim(), client: "phoenix",
        selfId: owner.selfId ?? "", ...here ? describeRoom(owner, here.channelId) : {}
    });
}

async function loadIcon(context: ReplayContext, guildId: string | null) {
    const guild = context.cache.guilds.get(guildId ?? "");
    if (!guild?.icon || icons.has(guild.id)) return;
    icons.set(guild.id, null);
    icons.set(guild.id, await loadPicture(`https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.webp?size=64`));
    if (currentCall()?.context === context) setUp(context);
}

function showState(context: ReplayContext) {
    const isShown = context.settings.showRecording && currentCall()?.context === context;
    if (isShown) context.overlay.show({ id: "recording", place: "top-right" as OverlayItem["place"], text: "🔴 Recording" });
    else context.overlay.hide("recording");
}

function tell(context: ReplayContext, text: string) {
    if (told.has(text)) return;
    told.add(text);
    context.notify(NAME, text);
}

async function leave() {
    followCall(null);
    told.clear();
    forgetMessages();
    await stopMic();
    await stopRecorder(NO_EVENT);
}

/** Brings the recorder to where the user is now. */
async function sync(context: ReplayContext, isOn: () => boolean) {
    const here = isOn() ? channelOf(context) : null, call = currentCall();
    if (!here) {
        if (call?.context === context) await leave();
        return showState(context);
    }
    if (call && call.context !== context) await leave();
    setUp(context);
    setMicMuted(offline.has(context) || !!(here.state.self_mute || here.state.self_deaf || here.state.mute || here.state.deaf || here.state.suppress));
    const pid = context.engine.client;
    if (!pid) return context.log("It is not known which process is Phoenix");
    target.pid = pid;
    // Does nothing while it records
    const { ok, fresh, error } = await startRecorder(NO_EVENT);
    failed = ok ? null : here.channelId;
    if (!ok) {
        if (currentCall()) await leave();
        showState(context);
        return tell(context, `The call is not recorded: ${error}`);
    }
    if (fresh || currentCall()?.channelId !== here.channelId) {
        const { guildId } = describeRoom(context, here.channelId);
        forgetMessages();
        followCall({ context, channelId: here.channelId, guildId });
        void loadIcon(context, guildId);
        watch(context);
    }
    showState(context);
    if (context.settings.includeMic) await startMic().catch(() => tell(context, "Your microphone could not be opened, so your own voice is not in the replays."));
    else await stopMic();
}

let cancelWatch = () => { };
/** Windows can end a recording, for example with another sound device, and automatic saving can fail. Nothing else would say so. */
function watch(context: ReplayContext) {
    cancelWatch();
    cancelWatch = context.after(WATCH_MS, () => {
        if (currentCall()?.context !== context) return;
        const { capturing, autoSave: { lastError } } = getStatus(NO_EVENT);
        if (lastError) tell(context, `Saving on its own did not work: ${lastError}`);
        if (!capturing) void update(context);
        watch(context);
    });
}

/** Those that run. A context is not used again after its plugin stopped. */
const running = new Set<ReplayContext>();
/** One after the other, as events come faster than a recording starts. */
function update(context: ReplayContext) {
    queue = queue.then(() => sync(context, () => running.has(context))).catch(error => context.log(`The recorder failed: ${error.message}`));
    return queue;
}

async function lookForUpdate(context: ReplayContext) {
    context.after(UPDATE_CHECK_MS, () => lookForUpdate(context));
    const update = context.settings.checkUpdates ? await checkUpdate(NO_EVENT) : null;
    if (!update || update.version === toldVersion) return;
    toldVersion = update.version;
    context.notify(NAME, `Version ${update.version} is out. Download it from github.com/n3k4a-Edu/VoiceTimeMachine and add its folder in N3kCord again.`);
}

function endOffline(context: ReplayContext) {
    if (!offline.has(context)) return;
    offline.set(context, true);
    void update(context);
}

function useHotkey(context: ReplayContext, wanted: string) {
    if (wanted === hotkey) return;
    hotkey = wanted;
    const error = setHotkey(NO_EVENT, wanted);
    if (error) context.notify(NAME, error);
}

const time = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
const describeSave = ({ ok, seconds = 0, path, error }: SaveResult) => ok ? `Saved ${time(seconds)} to \`${path!.replaceAll("`", "'")}\`\n-# \`.openreplay\` plays it.` : error ?? "It could not be saved.";
/** Not deleted ones, newest first. */
const numbered = async () => (await listReplays(NO_EVENT)).slice(0, 50);

export default definePhoenixPlugin({
    name: NAME,
    description: "Keeps the last minutes of your voice channel, with its chat, so that you can save what already happened: .replay or Ctrl+Alt+Shift+R. Phoenix does not say who speaks, so there is no solo. Tell people that you record",
    authors: ["N3K4A"],
    settings,
    needsCache: true,
    dispatches: [...VOICE_EVENTS, ...CHAT_EVENTS, "VOICE_CHANNEL_EFFECT_SEND", "STREAM_CREATE", "STREAM_DELETE", "GUILD_UPDATE", "CHANNEL_UPDATE"],

    start(context) {
        running.add(context);
        useHotkey(context, context.settings.hotkey.trim());
        if (!currentCall()) setUp(context);
        void update(context);
        void lookForUpdate(context);
        if (isRecoveryChecked) return;
        isRecoveryChecked = true;
        void checkRecovery(NO_EVENT).then(async found => {
            if (!found) return;
            if (context.settings.autoSave !== "0") {
                do {
                    const saved = await saveRecovery(NO_EVENT, true);
                    if (saved && !saved.ok) return;
                } while (await checkRecovery(NO_EVENT));
            } else context.notify(NAME, `Phoenix closed while it recorded. Send .replay recovered to save the last ${time(found.seconds)} from then.`);
        });
    },
    stop(context) {
        running.delete(context);
        offline.delete(context);
        if (!running.size) useHotkey(context, "");
        void update(context);
    },
    onSettingsChange(context) {
        useHotkey(context, context.settings.hotkey.trim());
        told.clear();
        // Also without a call, for the folder and the shortcut
        setUp(context);
        void update(context);
    },
    onConnection(isOpen, context) {
        if (isOpen) offline.delete(context);
        else {
            offline.set(context, false);
            // At once, and the call a little later
            if (currentCall()?.context === context) setMicMuted(true);
            context.after(GRACE_MS, () => endOffline(context));
        }
        void update(context);
    },
    async forget() {
        queue = queue.then(async () => {
            await shutdown(NO_EVENT);
            while (await checkRecovery(NO_EVENT)) await discardRecovery(NO_EVENT);
        });
        await queue;
    },

    onDispatch({ t, d }, context) {
        const isHere = currentCall()?.context === context;
        if (CHAT_EVENTS.includes(t!)) return void (isHere && onChat(t!, d));
        switch (t) {
            case "VOICE_CHANNEL_EFFECT_SEND": return void (isHere && onSoundboard(d));
            case "STREAM_CREATE": return void (isHere && onStream(d.stream_key, true));
            case "STREAM_DELETE": return void (isHere && onStream(d.stream_key, false));
        }
        // Another account took the place of those
        if (t === "READY") for (const other of offline.keys()) if (other !== context) endOffline(other);
        if (isHere) updateVoices();
        const here = channelOf(context), call = currentCall();
        // Other people's voice states are most of these events, and change nothing for the recorder
        const isOwn = t === "VOICE_STATE_UPDATE" && String(d.user_id) === context.selfId;
        const isRenamed = isHere && [call!.channelId, call!.guildId].includes(String(d.id));
        if (isOwn || isRenamed || (here?.channelId ?? null) !== (isHere ? call!.channelId : null) && here?.channelId !== failed) void update(context);
    },

    commands: [
        {
            name: "replay",
            description: "Saves what was just said in voice. With a number only that many seconds. \"recovered\" saves what was left when Phoenix closed",
            options: "[seconds | recovered]",
            async run([wanted], context) {
                if (wanted === "recovered") return describeSave((await saveRecovery(NO_EVENT))!);
                if (wanted !== undefined && !/^\d{1,4}$/.test(wanted) || wanted === "0") return false;
                setUp(context);
                return describeSave(await save(NO_EVENT, wanted === undefined ? undefined : Number(wanted)));
            }
        },
        {
            name: "replays",
            description: "Lists your last replays",
            async run() {
                const replays = await numbered(), { capturing, bufferedSeconds, error } = getStatus(NO_EVENT);
                const state = capturing ? `Recording, ${time(bufferedSeconds)} kept.` : error ? `Not recording: ${error}` : "Not recording.";
                const list = replays.slice(0, MAX_LISTED).map(({ title, guildName, startedAt, durationMs }, i) => `${i + 1}. ${[guildName, title].filter(Boolean).join(" - ").replace(/[\\*_`~|<>[\]()]/g, "\\$&")}, <t:${Math.floor(startedAt / 1000)}:f>, ${time(durationMs / 1000)}`);
                return [state, ...list.length ? list : ["There are no replays yet."], list.length ? "-# `.openreplay 1` plays the first one, `.openreplay folder` shows the files." : ""].filter(Boolean).join("\n");
            }
        },
        {
            name: "openreplay",
            description: "Plays a replay in your browser, with its chat and who was there. The number is that of .replays",
            options: "[number | folder]",
            async run([wanted = "1"], context) {
                if (wanted === "folder") {
                    await openFolder(NO_EVENT);
                    return "The folder is open.";
                }
                if (!/^\d{1,2}$/.test(wanted)) return false;
                const replay = (await numbered())[Number(wanted) - 1];
                if (!replay) return "There is no such replay. `.replays` lists them.";
                const paths = replayPaths(context.settings.saveFolder.trim() || getDefaultFolder(), replay.id), file = join(paths.data, "replay.html");
                const meta: ReplayMeta = JSON.parse(await readFile(paths.meta, "utf8"));
                await writeFile(file, createPage(meta, audioFile(paths) ?? paths.wav));
                const problem = await shell.openPath(file);
                return problem ? `It could not be opened: ${problem}` : "It is open in your browser.";
            }
        }
    ]
});
