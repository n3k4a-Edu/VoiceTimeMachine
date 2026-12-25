/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChannelStore, MessageStore, UserStore } from "@webpack/common";

import { makePreview, sizedUrl } from "./chat";
import { pushEvent, recordingChannel } from "./events";
import type { MediaInfo } from "./types";

// Videos and audio files played from the voice channel's own chat come out of Discord, so their sound lands in the recording.
// Their play and pause are recorded so that sound can be labelled and turned down on its own. Like the chat, other channels are left out
const MEDIA_EVENTS = ["play", "pause", "ended", "emptied", "volumechange"];
// Messages are rendered as <li id="chat-messages-<channel>-<message>">
const MESSAGE_ID = /^chat-messages-(\d+)-(\d+)$/;

const SWEEP_MS = 1000;

const playing = new Map<HTMLMediaElement, string>();
let plays = 0;
let sweepTimer: ReturnType<typeof setInterval> | null = null;

// A message scrolled out of view takes its video out of the page, which stops it without an event we can see
const audible = (el: HTMLMediaElement) => el.isConnected && !el.paused && !el.ended && !el.muted && el.volume > 0;

const messageOf = (el: HTMLMediaElement) => MESSAGE_ID.exec(el.closest("li[id^='chat-messages-']")?.id ?? "");

async function describe(el: HTMLMediaElement, channelId: string, messageId: string): Promise<MediaInfo> {
    const src = el.currentSrc || el.src;
    const fileName = decodeURIComponent(new URL(src, location.href).pathname.split("/").pop() || "");
    const message = MessageStore.getMessage(channelId, messageId);
    const attachment = message?.attachments.find(a => a.url.split("?")[0].endsWith(`/${encodeURIComponent(fileName)}`) || a.filename === fileName);
    const kind = el instanceof HTMLVideoElement ? "video" : "audio";

    return {
        name: attachment?.filename || fileName || (kind === "video" ? "Video" : "Audio"),
        kind,
        channelName: ChannelStore.getChannel(channelId)?.name ?? null,
        authorId: message?.author.id ?? null,
        preview: kind === "video" && attachment?.proxy_url ? await makePreview(sizedUrl(attachment.proxy_url, attachment.width, attachment.height)) : null
    };
}

async function update(el: HTMLMediaElement) {
    const userId = UserStore.getCurrentUser()?.id;
    if (!userId) return;
    const playId = playing.get(el);

    if (audible(el) && !playId) {
        const match = messageOf(el);
        if (!match || match[1] !== recordingChannel()) return;
        const id = `${Date.now()}-${++plays}`;
        playing.set(el, id);
        const t = Date.now();
        pushEvent({ t, type: "media", userId, playId: id, on: true, info: await describe(el, match[1], match[2]) });
    } else if (!audible(el) && playId) {
        playing.delete(el);
        pushEvent({ t: Date.now(), type: "media", userId, playId, on: false });
    }
}

// Media events don't bubble, but a capturing listener on the document still sees every one of them
// The plugin's own previews are left out, they are not part of the call
function onMediaEvent(e: Event) {
    if (e.target instanceof HTMLMediaElement && !e.target.closest("[class*='vc-vr-']")) update(e.target);
}

export function startMediaWatch() {
    for (const type of MEDIA_EVENTS) document.addEventListener(type, onMediaEvent, true);
    sweepTimer ??= setInterval(() => [...playing.keys()].forEach(update), SWEEP_MS);
}

export function stopMediaWatch() {
    for (const type of MEDIA_EVENTS) document.removeEventListener(type, onMediaEvent, true);
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = null;
    playing.clear();
}
