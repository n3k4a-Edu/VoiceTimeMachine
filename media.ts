/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChannelStore, MessageStore, UserStore } from "@webpack/common";

import { makePreview, sizedUrl } from "./chat";
import { pushEvent } from "./events";
import type { MediaInfo } from "./types";

// Videos and audio files played inside Discord come out of the app itself, so their sound lands in the recording.
// Their play and pause are recorded so that sound can be labelled and turned down on its own
const MEDIA_EVENTS = ["play", "pause", "ended", "emptied", "volumechange"];
// Messages are rendered as <li id="chat-messages-<channel>-<message>">
const MESSAGE_ID = /^chat-messages-(\d+)-(\d+)$/;

const playing = new Map<HTMLMediaElement, string>();
let plays = 0;

const audible = (el: HTMLMediaElement) => !el.paused && !el.ended && !el.muted && el.volume > 0;

async function describe(el: HTMLMediaElement): Promise<MediaInfo> {
    const src = el.currentSrc || el.src;
    const fileName = decodeURIComponent(new URL(src, location.href).pathname.split("/").pop() || "");
    const match = MESSAGE_ID.exec(el.closest("li[id^='chat-messages-']")?.id ?? "");
    const message = match ? MessageStore.getMessage(match[1], match[2]) : null;
    const attachment = message?.attachments.find(a => a.url.split("?")[0].endsWith(`/${encodeURIComponent(fileName)}`) || a.filename === fileName);
    const kind = el instanceof HTMLVideoElement ? "video" : "audio";

    return {
        name: attachment?.filename || fileName || (kind === "video" ? "Video" : "Audio"),
        kind,
        channelName: match ? ChannelStore.getChannel(match[1])?.name ?? null : null,
        authorId: message?.author.id ?? null,
        preview: kind === "video" && attachment?.proxy_url ? await makePreview(sizedUrl(attachment.proxy_url, attachment.width, attachment.height)) : null
    };
}

async function update(el: HTMLMediaElement) {
    const userId = UserStore.getCurrentUser()?.id;
    if (!userId) return;
    const playId = playing.get(el);

    if (audible(el) && !playId) {
        const id = `${Date.now()}-${++plays}`;
        playing.set(el, id);
        const t = Date.now();
        pushEvent({ t, type: "media", userId, playId: id, on: true, info: await describe(el) });
    } else if (!audible(el) && playId) {
        playing.delete(el);
        pushEvent({ t: Date.now(), type: "media", userId, playId, on: false });
    }
}

// Media events don't bubble, but a capturing listener on the document still sees every one of them
function onMediaEvent(e: Event) {
    if (e.target instanceof HTMLMediaElement) update(e.target);
}

export function startMediaWatch() {
    for (const type of MEDIA_EVENTS) document.addEventListener(type, onMediaEvent, true);
}

export function stopMediaWatch() {
    for (const type of MEDIA_EVENTS) document.removeEventListener(type, onMediaEvent, true);
    playing.clear();
}
