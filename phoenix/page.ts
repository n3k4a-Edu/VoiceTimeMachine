/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { pathToFileURL } from "url";

import type { ReplayEvent, ReplayMeta } from "../types";

const STYLE = `:root { color-scheme: dark; } * { box-sizing: border-box; } body { margin: 0 auto; padding: 24px; max-width: 1100px; color: #dbdee1; background: #1e1f22; font: 15px/22px "gg sans", "Noto Sans", "Segoe UI", sans-serif; }
h1 { margin: 0; font-size: 22px; line-height: 30px; } p { margin: 4px 0 0; color: #a4a8b0; } audio { width: 100%; margin: 20px 0; }
.lane { display: grid; grid-template-columns: 180px 1fr; gap: 12px; align-items: center; padding: 6px 0; } .who { display: flex; gap: 8px; align-items: center; min-width: 0; } .who span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } .who img { width: 28px; height: 28px; border-radius: 50%; }
.track { position: relative; height: 24px; border-radius: 6px; background: #2b2d31; overflow: hidden; cursor: pointer; } .track div { position: absolute; top: 0; bottom: 0; background: #23a55a; } .track .muted { background: #4e5058; } .track .sound { width: 4px; background: #f0b232; } .track .now { width: 2px; background: #fff; }
.key { display: flex; flex-wrap: wrap; gap: 16px; margin: 8px 0 24px; color: #a4a8b0; font-size: 13px; } .key i { display: inline-block; width: 12px; height: 12px; margin-right: 6px; border-radius: 3px; vertical-align: -1px; }
ol { margin: 0; padding: 0; list-style: none; } li { display: grid; grid-template-columns: 64px 1fr; gap: 12px; padding: 6px 8px; border-radius: 6px; } li.past { background: #2b2d31; } li button { align-self: start; padding: 0; border: 0; color: #00a8fc; background: none; font: inherit; text-align: left; cursor: pointer; } li button:focus-visible { outline: 2px solid #00a8fc; }
li div { min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; } li b { color: #f2f3f5; } li img { display: block; max-width: min(320px, 100%); max-height: 240px; margin-top: 6px; border-radius: 8px; } li i { color: #a4a8b0; }`;

/** Everything from Discord is only ever put into the page as text. */
const SCRIPT = String.raw`const { replay, lines } = JSON.parse(document.getElementById("data").textContent), $ = id => document.getElementById(id), audio = document.querySelector("audio");
const make = (tag, props = {}, ...children) => { const element = Object.assign(document.createElement(tag), props); element.append(...children); return element; };
const clock = ms => { const s = Math.floor(ms / 1000), pad = n => String(n).padStart(2, "0"); return (s >= 3600 ? Math.floor(s / 3600) + ":" + pad(Math.floor(s / 60) % 60) : Math.floor(s / 60)) + ":" + pad(s % 60); };
const seek = ms => { audio.currentTime = ms / 1000; audio.play(); }, percent = ms => Math.min(100, ms / replay.durationMs * 100) + "%";
const nows = [];
for (const { name, avatar, parts, sounds } of replay.people) {
    const track = make("div", { className: "track", onclick: event => { const box = track.getBoundingClientRect(); seek((event.clientX - box.left) / box.width * replay.durationMs); } });
    for (const { from, to, isMuted } of parts) { const part = make("div", { className: isMuted ? "muted" : "", title: clock(from) + " to " + clock(to) + (isMuted ? ", muted" : "") }); part.style.left = percent(from); part.style.width = percent(to - from); track.append(part); }
    for (const { t, name } of sounds) { const mark = make("div", { className: "sound", title: name + " at " + clock(t) }); mark.style.left = percent(t); track.append(mark); }
    const now = make("div", { className: "now" }); nows.push(now); track.append(now);
    $("lanes").append(make("div", { className: "lane" }, make("div", { className: "who" }, avatar ? make("img", { src: avatar, alt: "" }) : "", make("span", { textContent: name, title: name })), track));
}
const rows = lines.map(({ t, name, text, note, pictures }) => { const row = make("li", {}, make("button", { type: "button", textContent: clock(t), onclick: () => seek(t) }), make("div", {}, make("b", { textContent: name + " " }), note ? make("i", { textContent: note + " " }) : "", text, ...pictures.map(src => make("img", { src, alt: "" })))); $("chat").append(row); return row; });
if (!rows.length) $("chat").append(make("li", {}, "", make("i", { textContent: "Nothing was written in this channel." })));
const update = () => { const ms = audio.currentTime * 1000; for (const now of nows) now.style.left = percent(ms); rows.forEach((row, i) => row.classList.toggle("past", lines[i].t <= ms && (lines[i + 1]?.t ?? Infinity) > ms)); };
audio.ontimeupdate = update; update();`;

/** When someone was in the call, and whether they were muted then. */
function partsOf(events: ReplayEvent[], userId: string, durationMs: number) {
    const parts: { from: number; to: number; isMuted: boolean; }[] = [];
    for (const event of events) {
        if (event.type !== "voice" || event.userId !== userId) continue;
        const last = parts.at(-1);
        if (last?.to === Infinity) last.to = event.t;
        if (event.inChannel) parts.push({ from: event.t, to: Infinity, isMuted: event.mute || event.deaf || event.selfMute || event.selfDeaf || !!event.suppress });
    }
    return parts.map(part => ({ ...part, to: Math.min(part.to, durationMs) })).filter(({ from, to }) => to > from);
}

function linesOf({ events, participants }: ReplayMeta) {
    const names = new Map(participants.map(({ id, name }) => [id, name]));
    const plain = (text: string) => text.replace(/<a?:(\w+):\d+>/g, ":$1:");
    return events.flatMap(event => {
        const line = { t: event.t, name: names.get(event.userId) ?? "Unknown user", text: "", note: "", pictures: [] as string[] };
        if (event.type === "message") {
            const visuals = [...event.attachments.map(({ name, preview }) => ({ label: name, preview })), ...event.stickers, ...event.embeds];
            const labels = visuals.filter(({ preview }) => !preview).map(({ label }) => `[${label}]`);
            return [{ ...line, text: [plain(event.content), ...labels].filter(Boolean).join("\n"), note: event.replyTo ? `replies to ${names.get(event.replyTo.userId) ?? "someone"}:` : "", pictures: visuals.flatMap(({ preview }) => preview ?? []) }];
        }
        if (event.type === "message-edit") return [{ ...line, text: plain(event.content), note: "changed a message to:" }];
        if (event.type === "message-delete") return [{ ...line, text: plain(event.content), note: "deleted a message:" }];
        if (event.type === "soundboard") return [{ ...line, note: `played ${event.name} ${event.emojiId ? "" : event.emoji ?? ""}`.trim() }];
        if (event.type === "voice" && event.t > 0 && !event.inChannel) return [{ ...line, note: "left" }];
        return [];
    });
}

const escape = (text: string) => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

/** A page with the sound, who was in the call when, and the chat. It works without Discord and N3kCord. */
export function createPage(meta: ReplayMeta, sound: string) {
    const rooms = (meta.rooms?.length ? meta.rooms : [meta]).map(({ guildName, channelName }) => [guildName, channelName].filter(Boolean).join(" - ")), title = rooms.join(", ");
    const people = meta.participants.map(({ id, name, avatar }) => ({
        name, avatar, parts: partsOf(meta.events, id, meta.durationMs),
        sounds: meta.events.flatMap(event => event.type === "soundboard" && event.userId === id ? [{ t: event.t, name: event.name }] : [])
    })).filter(({ parts, sounds }) => parts.length || sounds.length);
    const data = JSON.stringify({ replay: { durationMs: meta.durationMs, people }, lines: linesOf(meta) }).replace(/</g, "\\u003c");
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; media-src file:; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><title>${escape(title)}</title><style>${STYLE}</style></head><body>
<h1>${escape(title)}</h1><p>${escape(new Date(meta.startedAt).toLocaleString())}</p><audio controls src="${escape(pathToFileURL(sound).href)}"></audio>
<div id="lanes"></div><div class="key"><span><i style="background: #23a55a"></i>In the call</span><span><i style="background: #4e5058"></i>Muted</span><span><i style="background: #f0b232"></i>Soundboard</span></div>
<ol id="chat"></ol><script type="application/json" id="data">${data}</script><script>${SCRIPT}</script></body></html>`;
}
