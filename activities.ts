/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { findByCodeLazy, findStoreLazy } from "@webpack";
import { ApplicationStore, ChannelStore, SelectedChannelStore, showToast, UserStore } from "@webpack/common";

import { makePreview } from "./chat";
import { onRecordingChannelChange, pushEvent, recordingChannel } from "./events";
import type { ActivityInfo } from "./types";

// Discord's Activities, like Watch Together, run inside Discord, so their sound lands in the recording while you take part.
// Who takes part in which one is recorded, so that sound has a name and a volume of its own

const NAME_WAIT_MS = 500;
const NAME_TRIES = 10;

interface EmbeddedActivity {
    applicationId: string;
    userIds: Set<string>;
}

const EmbeddedActivitiesStore = findStoreLazy("EmbeddedActivitiesStore") as {
    getEmbeddedActivitiesForChannel(channelId: string): EmbeddedActivity[];
    // Only the one that is open in this Discord, not on your phone
    getSelfEmbeddedActivityForChannel(channelId: string): EmbeddedActivity | null;
    addChangeListener(listener: () => void): void;
    removeChangeListener(listener: () => void): void;
};
// Asks for permissions and shows Discord's own messages when it cannot be opened
const launchActivity = findByCodeLazy('"EMBEDDED_ACTIVITY_LAUNCH_START"') as (options: { channelId: string; applicationId: string; isStart: boolean; analyticsLocations: string[]; locationObject: object; }) => Promise<boolean>;

interface Part {
    applicationId: string;
    userId: string;
    isHeard: boolean;
}

const active = new Map<string, Part>();
const infos = new Map<string, Promise<ActivityInfo>>();

async function load(applicationId: string): Promise<ActivityInfo> {
    // Discord learns the name of one that somebody else started a little later
    let app = ApplicationStore.getApplication(applicationId);
    for (let i = 0; i < NAME_TRIES && !app; i++) {
        await new Promise(resolve => setTimeout(resolve, NAME_WAIT_MS));
        app = ApplicationStore.getApplication(applicationId);
    }
    if (!app) infos.delete(applicationId);
    return {
        name: app?.name ?? "Activity",
        icon: await makePreview(app?.icon ? `https://cdn.discordapp.com/app-icons/${applicationId}/${app.icon}.png?size=64` : undefined)
    };
}

function describe(applicationId: string) {
    let info = infos.get(applicationId);
    if (!info) infos.set(applicationId, info = load(applicationId));
    return info;
}

function end(key: string) {
    const part = active.get(key)!;
    active.delete(key);
    pushEvent({ t: Date.now(), type: "activity", userId: part.userId, applicationId: part.applicationId, on: false });
}

function update() {
    const channelId = recordingChannel();
    if (!channelId) return;
    const me = UserStore.getCurrentUser()?.id;
    const mine = EmbeddedActivitiesStore.getSelfEmbeddedActivityForChannel(channelId)?.applicationId;

    const now = new Map<string, Part>();
    for (const { applicationId, userIds } of EmbeddedActivitiesStore.getEmbeddedActivitiesForChannel(channelId)) {
        for (const userId of userIds) {
            const isHeard = userId === me && applicationId === mine;
            now.set(`${applicationId} ${userId} ${isHeard}`, { applicationId, userId, isHeard });
        }
    }
    for (const key of [...active.keys()]) if (!now.has(key)) end(key);
    for (const [key, part] of now) {
        if (active.has(key)) continue;
        active.set(key, part);
        const t = Date.now();
        describe(part.applicationId).then(info => {
            // It ended, or you left the channel, while its picture loaded
            if (active.get(key) === part && recordingChannel() === channelId) pushEvent({ t, type: "activity", ...part, on: true, info });
        });
    }
}

onRecordingChannelChange(() => [...active.keys()].forEach(end));

export function startActivityWatch() {
    EmbeddedActivitiesStore.addChangeListener(update);
    update();
}

export function stopActivityWatch() {
    EmbeddedActivitiesStore.removeChangeListener(update);
    active.clear();
}

// After the recorded channel changed, as the activities in it were there before
export const refreshActivities = update;

// Joins the one that already runs in your voice channel, or starts it there
export async function openActivity(applicationId: string, name: string) {
    const channelId = SelectedChannelStore.getVoiceChannelId();
    if (!channelId || !ChannelStore.getChannel(channelId)) return showToast({ text: `Join a voice channel first, then open ${name} from here`, variant: "critical" });
    const isStart = !EmbeddedActivitiesStore.getEmbeddedActivitiesForChannel(channelId).some(a => a.applicationId === applicationId);
    try {
        await launchActivity({ channelId, applicationId, isStart, analyticsLocations: [], locationObject: {} });
    } catch {
        showToast({ text: `Discord could not open ${name}`, variant: "critical" });
    }
}
