/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { DEAFEN_PATH, MIC_OFF_PATH, SCREEN_PATH, VOICE_CHANNEL_PATH } from "./icons";
import { resolveIdentity } from "./identity";
import { lottieFrames } from "./lottie";
import { encodeOpus } from "./opus";
import { DEFAULT_SOUND_MS } from "./soundboard";
import { ACTIVITY_KEY, buildChat, ChatMessage, contentAt, EMOJI_TOKEN, formatTime, heardActivities, isInside, Lane, MEDIA_KEY, mediaSegments, mergeSegments, onlyEmoji, reactionsAt, screenKey, Segment, SOUNDBOARD_KEY, soundboardSegments } from "./timeline";
import type { ReplayMeta, Room } from "./types";
import { MuxFrame, muxWebM } from "./webm";

// Everything is laid out on a 1280x720 page and scaled to the chosen resolution
const WIDTH = 1280;
const HEIGHT = 720;
const SAMPLE_RATE = 48000;
const KEYFRAME_EVERY_MS = 15_000;
const MIN_AUDIO_BITRATE = 12_000;
// When audio is automatic it stops here: mono speech gains little above it, and lighter files upload faster
const AUTO_AUDIO_MAX = 64_000;

export interface VideoQuality {
    height: 480 | 720 | 1080;
    // The picture only changes when someone talks, joins, leaves or the clock ticks, so only those moments become frames.
    // They are snapped to 1000 / fps ms, so a higher fps makes talking rings follow the voice more closely
    fps: number;
    // VP9 quantizer, 0 (best) to 63. Every frame gets the same quality however long it stays on screen, which a bitrate
    // target can't do here: frames are sparse, so it would starve each one to a few KB
    quantizer: number;
    // null picks the best quality that still fits the upload limit
    audioBitrate: number | null;
}
// WebM container overhead and rounding, kept out of the upload budget
const OVERHEAD = 0.03;
const GAIN_BLOCK = 480;
const FEED_ITEMS = 8;
const FEED_BOTTOM = 590;
// Where the chat panel starts in the right column when the replay has chat
const CHAT_TOP = 318;
const CHAT_PICTURES = 3;
// Videos and audio played from the chat, the same amber the viewer marks them with
const MEDIA_COLOR = "#f0b232";
const ACTIVITY_COLOR = "#2dc7a4";
const ANIMATE_MS = 4000;
const MAX_ANIMATION_FRAMES = 120;
const CHAT_PICTURE_H = 64;
// Most people the video draws at once; everyone past this is a "+N"
const MAX_VISIBLE = 200;
// Below this tile height names stop being readable, so a crowd switches to small pictures
const MIN_TILE_H = 70;
const MIN_FACE = 24;
const AUDIENCE_FACE = 30;
const AUDIENCE_STEP = 35;
const AUDIENCE_MAX_ROWS = 8;
const AUDIENCE_PER_ROW = Math.floor((880 - 28 + AUDIENCE_STEP - AUDIENCE_FACE) / AUDIENCE_STEP);
const FONT = "\"gg sans\", \"Noto Sans\", \"Helvetica Neue\", Arial, sans-serif";
const EMOJI_FONT = `"Segoe UI Emoji", "Noto Color Emoji", ${FONT}`;

const COLORS = {
    background: "#111214",
    panel: "rgba(255, 255, 255, 0.045)",
    text: "#f2f3f5",
    muted: "#b5bac1",
    subtle: "#80848e",
    green: "#23a55a",
    red: "#f23f43",
    accent: "#5865f2",
    screen: "#9b59f2",
    ringGap: "#1e1f22",
    track: "rgba(255, 255, 255, 0.12)"
};

type Colors = typeof COLORS;

interface Theme {
    colors: Colors;
    gradient: { angle: number; stops: { color: string; at: number; }[]; } | null;
}

// How much of a Nitro theme's base color covers its gradient: enough to keep text readable, little enough to keep the colors
const THEME_VEIL = 0.55;
const SIDE_ANGLES: Record<string, number> = {
    "top": 0, "right": 90, "bottom": 180, "left": 270,
    "top right": 45, "right top": 45, "bottom right": 135, "right bottom": 135,
    "bottom left": 225, "left bottom": 225, "top left": 315, "left top": 315
};

// Splits on commas that are not inside parentheses
function splitTopLevel(value: string) {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < value.length; i++) {
        if (value[i] === "(") depth++;
        else if (value[i] === ")") depth--;
        else if (value[i] === "," && !depth) {
            parts.push(value.slice(start, i).trim());
            start = i + 1;
        }
    }
    parts.push(value.slice(start).trim());
    return parts;
}

function parseAngle(value: string) {
    if (value.startsWith("to ")) return SIDE_ANGLES[value.slice(3)] ?? 180;
    const n = parseFloat(value);
    if (value.endsWith("turn")) return n * 360;
    if (value.endsWith("grad")) return n * 0.9;
    if (value.endsWith("rad")) return n * 180 / Math.PI;
    return n;
}

// Reads the first linear-gradient of a computed background-image, which is what Discord's Nitro themes use
function parseLinearGradient(value: string): Theme["gradient"] {
    const open = value.indexOf("linear-gradient(");
    if (open < 0) return null;
    let depth = 0;
    let end = -1;
    for (let i = open + "linear-gradient".length; i < value.length; i++) {
        if (value[i] === "(") depth++;
        else if (value[i] === ")" && --depth === 0) {
            end = i;
            break;
        }
    }
    if (end < 0) return null;

    const parts = splitTopLevel(value.slice(open + "linear-gradient(".length, end));
    const angle = /^(-?[\d.]+(deg|turn|grad|rad)|to .+)$/.test(parts[0]) ? parseAngle(parts.shift()!) : 180;
    const stops = parts.map(part => {
        const match = /^(.+?)\s+(-?[\d.]+)%$/.exec(part);
        return match ? { color: match[1], at: parseFloat(match[2]) / 100 as number | null } : { color: part, at: null as number | null };
    });
    if (stops.length < 2) return null;

    // Stops without a position spread evenly between their neighbours, and positions never go backwards
    stops[0].at ??= 0;
    stops[stops.length - 1].at ??= 1;
    for (let i = 1; i < stops.length - 1; i++) {
        if (stops[i].at != null) continue;
        let next = i;
        while (stops[next].at == null) next++;
        const from = stops[i - 1].at!;
        const to = stops[next].at!;
        for (let k = i; k < next; k++) stops[k].at = from + (to - from) * (k - i + 1) / (next - i + 1);
    }
    let last = 0;
    return { angle, stops: stops.map(s => ({ color: s.color, at: last = Math.min(1, Math.max(last, s.at!)) })) };
}

// Reads the Discord theme in use, Nitro gradient themes included, so the video looks like the app.
// A hidden element resolves Discord's color variables into plain colors the canvas understands
function readTheme(): Theme {
    const probe = document.createElement("div");
    probe.style.display = "none";
    document.body.appendChild(probe);
    const check = document.createElement("canvas").getContext("2d")!;
    const color = (value: string, fallback: string) => {
        probe.style.color = "";
        probe.style.color = value;
        const resolved = getComputedStyle(probe).color;
        check.fillStyle = "#010203";
        check.fillStyle = resolved;
        return resolved && check.fillStyle !== "#010203" ? resolved : fallback;
    };

    probe.style.backgroundImage = "var(--custom-theme-background, none)";
    const gradient = document.documentElement.classList.contains("custom-theme-background")
        ? parseLinearGradient(getComputedStyle(probe).backgroundImage)
        : null;
    const usableGradient = gradient && gradient.stops.every(s => color(s.color, "") !== "") ? gradient : null;
    const base = usableGradient ? "var(--custom-theme-base-color, #111214)" : "var(--background-base-lower, #111214)";

    const colors: Colors = {
        background: color(base, COLORS.background),
        panel: color("var(--background-mod-subtle, rgba(255, 255, 255, 0.045))", COLORS.panel),
        text: color("var(--text-strong, #f2f3f5)", COLORS.text),
        muted: color("var(--text-muted, #b5bac1)", COLORS.muted),
        subtle: color(`color-mix(in oklab, var(--text-muted, #b5bac1) 70%, ${base})`, COLORS.subtle),
        green: color("var(--status-positive, #23a55a)", COLORS.green),
        red: color("var(--status-danger, #f23f43)", COLORS.red),
        accent: color("var(--brand-500, #5865f2)", COLORS.accent),
        screen: COLORS.screen,
        ringGap: color(base, COLORS.ringGap),
        track: color("var(--background-mod-strong, rgba(255, 255, 255, 0.12))", COLORS.track)
    };
    probe.remove();
    return { colors, gradient: usableGradient };
}

// Drawn once per export: a Nitro theme's gradient under a veil of its base color, otherwise the theme's own background
function paintBackdrop({ colors, gradient }: Theme, width: number, height: number) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = colors.background;
    ctx.fillRect(0, 0, width, height);

    if (gradient) {
        // Same geometry as CSS: the gradient line runs through the center, long enough to reach the corners
        const rad = gradient.angle * Math.PI / 180;
        const dx = Math.sin(rad);
        const dy = -Math.cos(rad);
        const half = (Math.abs(width * dx) + Math.abs(height * dy)) / 2;
        const fill = ctx.createLinearGradient(width / 2 - dx * half, height / 2 - dy * half, width / 2 + dx * half, height / 2 + dy * half);
        for (const stop of gradient.stops) fill.addColorStop(stop.at, stop.color);
        ctx.fillStyle = fill;
        ctx.fillRect(0, 0, width, height);
        ctx.globalAlpha = THEME_VEIL;
        ctx.fillStyle = colors.background;
        ctx.fillRect(0, 0, width, height);
        ctx.globalAlpha = 1;
    } else {
        const shade = ctx.createLinearGradient(0, 0, width, height);
        shade.addColorStop(0, "rgba(255, 255, 255, 0.03)");
        shade.addColorStop(1, "rgba(0, 0, 0, 0.12)");
        ctx.fillStyle = shade;
        ctx.fillRect(0, 0, width, height);
    }
    return canvas;
}

export interface ExportOptions {
    meta: ReplayMeta;
    mix: Int16Array;
    you: Int16Array | null;
    lanes: Lane[];
    startMs: number;
    endMs: number;
    // Same rules as playback: a person's volume applies while they talk, the lowest wins when people overlap
    volumes: Record<string, number>;
    otherSounds: number;
    soundDurations: Record<string, number>;
    budgetBytes: number;
    quality: VideoQuality;
    onProgress(stage: string, fraction: number): void;
    signal: AbortSignal;
}

// The same sound without a picture, much smaller and done in moments
export async function exportSound(options: ExportOptions): Promise<ExportResult> {
    const { startMs, endMs, budgetBytes, quality, onProgress, signal } = options;
    const durationMs = endMs - startMs;
    const audioBitrate = quality.audioBitrate ?? soundBitrate(budgetBytes, durationMs);
    const mixer = mixForExport(options);
    let done = 0;
    const file = await encodeOpus(async (_, frames) => {
        const pcm = Int16Array.from(mixer.next(frames), value => Math.round(value * 32767));
        done += frames;
        return pcm;
    }, mixer.frames, audioBitrate, async () => {
        onProgress("Encoding audio", done / mixer.frames);
        await new Promise(r => setTimeout(r, 0));
        if (signal.aborted) throw new DOMException("Export cancelled", "AbortError");
    });
    if (signal.aborted) throw new DOMException("Export cancelled", "AbortError");
    return { blob: new Blob([file as BlobPart], { type: "audio/ogg" }), durationMs, audioBitrate };
}

const fittingBitrate = (bytes: number, durationMs: number) => Math.max(MIN_AUDIO_BITRATE, Math.min(AUTO_AUDIO_MAX, Math.floor(bytes * 8 / (durationMs / 1000))));

export const soundBitrate = (budgetBytes: number, durationMs: number) => fittingBitrate(budgetBytes * (1 - OVERHEAD), durationMs);

export interface ExportResult {
    blob: Blob;
    durationMs: number;
    audioBitrate: number;
}

interface FeedItem {
    t: number;
    text: string;
    color: string;
}

async function loadImage(src: string | null | undefined) {
    if (!src) return null;
    try {
        return await createImageBitmap(await (await fetch(src)).blob());
    } catch {
        return null;
    }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
}

function fitText(ctx: CanvasRenderingContext2D, value: string, maxWidth: number) {
    if (ctx.measureText(value).width <= maxWidth) return value;
    let cut = value;
    while (cut.length > 1 && ctx.measureText(cut + "…").width > maxWidth) cut = cut.slice(0, -1);
    return cut + "…";
}

// An animated picture decoded into frames, or a Lottie sticker drawn on demand
interface Moving {
    durationMs: number;
    width: number;
    height: number;
    frame(ms: number): CanvasImageSource;
}
type Picture = ImageBitmap | Moving;

const isMoving = (picture: Picture | undefined): picture is Moving => !!picture && "frame" in picture;
// Animations move for a few seconds after they were sent and then rest on their first frame, so a sticker
// left on screen doesn't turn every following moment into new video frames
const pictureAt = (picture: Picture, elapsed: number) => isMoving(picture) ? picture.frame(elapsed < ANIMATE_MS ? elapsed : 0) : picture;
const emojiCdn = (id: string, animated: boolean) => `https://cdn.discordapp.com/emojis/${id}.${animated ? "gif" : "webp"}?size=48`;

async function decodeAnimation(src: string): Promise<Moving | null> {
    try {
        const blob = await (await fetch(src)).blob();
        if (typeof ImageDecoder === "undefined" || !await ImageDecoder.isTypeSupported(blob.type)) return null;
        const decoder = new ImageDecoder({ data: await blob.arrayBuffer(), type: blob.type });
        await decoder.tracks.ready;
        await decoder.completed;
        const count = Math.min(decoder.tracks.selectedTrack?.frameCount ?? 1, MAX_ANIMATION_FRAMES);
        if (count < 2) {
            decoder.close();
            return null;
        }
        const frames: { at: number; bitmap: ImageBitmap; }[] = [];
        let at = 0;
        for (let i = 0; i < count; i++) {
            const { image } = await decoder.decode({ frameIndex: i });
            frames.push({ at, bitmap: await createImageBitmap(image) });
            at += (image.duration ?? 0) / 1000 || 100;
            image.close();
        }
        decoder.close();
        const total = at;
        return {
            durationMs: total,
            width: frames[0].bitmap.width,
            height: frames[0].bitmap.height,
            frame: ms => frames.findLast(f => f.at <= ms % total)!.bitmap
        };
    } catch {
        return null;
    }
}

type Run = { text: string; } | { emoji: string; name: string; };

// Splits on spaces and line breaks, keeping them, so lines can wrap between words
const words = (text: string): Run[] => text.split(/(\n|[^\S\n]+)/).filter(Boolean).map(part => ({ text: part }));

// Lays out text with custom emoji in it: emoji take a square the size of the text and wrap like words
function layoutRich(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number, emojiSize: number) {
    const tokens: Run[] = [];
    let last = 0;
    for (const match of text.matchAll(EMOJI_TOKEN)) {
        tokens.push(...words(text.slice(last, match.index)));
        tokens.push({ emoji: match[3], name: match[2] });
        last = match.index! + match[0].length;
    }
    tokens.push(...words(text.slice(last)));

    const width = (run: Run) => "emoji" in run ? emojiSize + 2 : ctx.measureText(run.text).width;
    const lines: Run[][] = [[]];
    let used = 0;
    for (let token of tokens) {
        if ("text" in token && token.text === "\n") {
            lines.push([]);
            used = 0;
            continue;
        }
        if (used + width(token) > maxWidth && lines[lines.length - 1].length) {
            if ("text" in token && !token.text.trim()) continue;
            lines.push([]);
            used = 0;
        }
        if ("text" in token && width(token) > maxWidth) token = { text: fitText(ctx, token.text, maxWidth) };
        lines[lines.length - 1].push(token);
        used += width(token);
    }
    if (lines.length > maxLines) {
        lines.length = maxLines;
        lines[maxLines - 1].push({ text: "…" });
    }
    return lines;
}

// Breaks text into lines at spaces; the last line gets an ellipsis if text is left over
function wrapText(ctx: CanvasRenderingContext2D, value: string, maxWidth: number, maxLines: number) {
    const lines: string[] = [];
    let rest = value.split(" ");
    while (rest.length && lines.length < maxLines - 1) {
        let count = rest.length;
        while (count > 1 && ctx.measureText(rest.slice(0, count).join(" ")).width > maxWidth) count--;
        lines.push(fitText(ctx, rest.slice(0, count).join(" "), maxWidth));
        rest = rest.slice(count);
    }
    if (rest.length) lines.push(fitText(ctx, rest.join(" "), maxWidth));
    return lines;
}

// Uses the first label that fits, so narrow tiles get the short wording
function drawPill(ctx: CanvasRenderingContext2D, labels: string[], cx: number, y: number, maxWidth: number, color: string, background: string, icon?: Path2D) {
    ctx.font = `700 13px ${FONT}`;
    const iconSize = icon ? 16 : 0;
    const widthOf = (label: string) => ctx.measureText(label).width + 20 + (icon ? iconSize + 6 : 0);
    const text = labels.find(label => widthOf(label) <= maxWidth);
    if (!text) return;
    const width = widthOf(text);
    const x = cx - width / 2;
    roundRect(ctx, x, y, width, 26, 13);
    ctx.fillStyle = background;
    ctx.fill();
    if (icon) drawIcon(ctx, icon, x + 10, y + 5, iconSize, color);
    ctx.fillStyle = color;
    ctx.textAlign = "left";
    ctx.fillText(text, x + 10 + (icon ? iconSize + 6 : 0), y + 18);
}

function drawIcon(ctx: CanvasRenderingContext2D, path: Path2D, x: number, y: number, size: number, color: string) {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(size / 24, size / 24);
    ctx.fillStyle = color;
    ctx.fill(path);
    ctx.restore();
}

function drawPicture(ctx: CanvasRenderingContext2D, image: ImageBitmap | null, fallback: string, x: number, y: number, size: number, radius: number) {
    ctx.save();
    roundRect(ctx, x, y, size, size, radius);
    ctx.clip();
    if (image) {
        ctx.drawImage(image, x, y, size, size);
    } else {
        ctx.fillStyle = "#4e5058";
        ctx.fillRect(x, y, size, size);
        ctx.fillStyle = COLORS.text;
        ctx.font = `600 ${Math.round(size * 0.42)}px ${FONT}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(fallback.charAt(0).toUpperCase(), x + size / 2, y + size / 2 + 1);
    }
    ctx.restore();
}

interface Box {
    x: number;
    y: number;
    w: number;
    h: number;
}

// Picks the column count that gives the biggest cells of the given width:height shape
function fitGrid(count: number, box: Box, gap: number, aspect: number) {
    let best = { columns: 1, rows: 1, h: 0 };
    for (let columns = 1; columns <= Math.max(1, count); columns++) {
        const rows = Math.ceil(count / columns);
        const h = Math.min((box.w - gap * (columns - 1)) / columns / aspect, (box.h - gap * (rows - 1)) / rows);
        if (h > best.h) best = { columns, rows, h };
    }
    return best;
}

// Collects every moment the picture changes, snapped to stepMs and limited to the exported range
function frameTimes(lanes: Lane[], rooms: Room[], chat: ChatMessage[], motion: number[], startMs: number, endMs: number, soundDurations: Record<string, number>, stepMs: number) {
    const times = new Set<number>([startMs]);
    const add = (t: number) => {
        if (t < startMs || t >= endMs) return;
        // Never before the change itself, which would draw how it was before
        times.add(startMs + Math.ceil((t - startMs) / stepMs) * stepMs);
    };

    for (let t = Math.ceil(startMs / 1000) * 1000; t < endMs; t += 1000) add(t);
    for (let t = startMs; t < endMs; t += KEYFRAME_EVERY_MS) add(t);
    for (const room of rooms) add(room.t);
    for (const lane of lanes) {
        for (const segment of [...lane.speaking, ...lane.present, ...lane.muted, ...lane.deafened, ...lane.streaming, ...lane.screenAudio, ...lane.watched, ...lane.audience, ...lane.typing, ...lane.media, ...lane.activities]) {
            add(segment.start);
            add(segment.end);
        }
        for (const play of lane.soundboard) {
            add(play.t);
            add(play.t + (soundDurations[play.soundId] ?? DEFAULT_SOUND_MS));
        }
    }

    for (const sent of motion) for (let t = sent; t <= sent + ANIMATE_MS; t += stepMs) add(t);
    for (const message of chat) {
        add(message.t);
        message.edits.forEach(e => add(e.t));
        if (message.deletedAt != null) add(message.deletedAt);
        message.reactions.forEach(r => add(r.t));
    }
    return [...times].filter(t => t < endMs).sort((a, b) => a - b);
}

// Segments still open when the replay ends are closed at its end, which is not a real stop.
// Stage listeners come and go in crowds, so their joins and leaves stay out of the feed
function buildFeed(lanes: Lane[], rooms: Room[], names: Map<string, string>, replayEnd: number, colors: Colors) {
    const feed: FeedItem[] = [];
    for (const lane of lanes) {
        const name = names.get(lane.participant.id) ?? lane.participant.name;
        const listening = (t: number) => isInside(lane.audience, t);
        for (const t of lane.joins) if (!listening(t)) feed.push({ t, text: `${name} joined`, color: colors.green });
        for (const t of lane.leaves) if (!listening(t - 1)) feed.push({ t, text: `${name} left`, color: colors.red });
        for (const s of lane.audience) {
            if (s.start > 0 && !lane.joins.includes(s.start)) feed.push({ t: s.start, text: `${name} moved to the audience`, color: colors.subtle });
            if (s.end < replayEnd && !lane.leaves.includes(s.end)) feed.push({ t: s.end, text: `${name} became a speaker`, color: colors.green });
        }
        for (const s of lane.muted) if (s.start > 0) feed.push({ t: s.start, text: `${name} muted`, color: colors.muted });
        for (const s of lane.deafened) if (s.start > 0) feed.push({ t: s.start, text: `${name} deafened`, color: colors.muted });
        for (const s of lane.streaming) {
            if (s.start > 0) feed.push({ t: s.start, text: `${name} started sharing their screen`, color: colors.red });
            if (s.end < replayEnd) feed.push({ t: s.end, text: `${name} stopped sharing`, color: colors.subtle });
        }
        for (const play of lane.soundboard) feed.push({ t: play.t, text: `${name} played ${play.emoji ?? "🔊"} ${play.name}`, color: colors.accent });
        for (const play of lane.media) {
            const who = lane.isSelf ? "You" : name;
            feed.push({ t: play.start, text: `${who} played the ${play.kind} ${play.name}`, color: MEDIA_COLOR });
            if (play.end < replayEnd) feed.push({ t: play.end, text: `${who} stopped ${play.name}`, color: colors.subtle });
        }
        for (const play of lane.activities) {
            const who = lane.isSelf ? "You" : name;
            if (play.start > 0) feed.push({ t: play.start, text: `${who} opened ${play.name}`, color: ACTIVITY_COLOR });
            if (play.end < replayEnd) feed.push({ t: play.end, text: `${who} left ${play.name}`, color: colors.subtle });
        }
        for (const s of lane.watched) {
            if (s.start > 0) feed.push({ t: s.start, text: `You started watching ${name}`, color: colors.screen });
            if (s.end < replayEnd) feed.push({ t: s.end, text: `You stopped watching ${name}`, color: colors.subtle });
        }
    }
    for (const room of rooms.slice(1)) feed.push({ t: room.t, text: `Moved to ${room.channelName}`, color: colors.accent });
    return feed.sort((a, b) => a.t - b.t);
}

// A stage can hold hundreds of people, so pictures load a few at a time
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>) {
    const results = new Array<R>(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            results[i] = await fn(items[i]);
        }
    }));
    return results;
}

export async function exportVideo(options: ExportOptions): Promise<ExportResult> {
    const { meta, lanes, startMs, endMs, budgetBytes, quality, onProgress, signal } = options;
    const durationMs = endMs - startMs;
    const rooms: Room[] = meta.rooms?.length ? meta.rooms : [{ t: 0, channelId: "", guildName: meta.guildName, channelName: meta.channelName }];
    const gaps = meta.gaps ?? [];
    const guildId = rooms.find(r => r.guildId)?.guildId ?? null;
    const isStage = lanes.some(l => l.audience.length);
    const theme = readTheme();
    const { colors } = theme;

    onProgress("Loading pictures", 0);
    await document.fonts.load(`600 20px ${FONT}`).catch(() => { });

    const identities = new Map(lanes.map(l => [l.participant.id, resolveIdentity(l.participant, guildId, 128)]));
    const names = new Map([...identities].map(([id, identity]) => [id, identity.name]));
    let loaded = 0;
    const avatars = new Map(await mapLimit(lanes, 12, async l => {
        const live = await loadImage(identities.get(l.participant.id)?.avatar);
        onProgress("Loading pictures", (++loaded / lanes.length) * 0.05);
        return [l.participant.id, live ?? await loadImage(l.participant.avatar)] as const;
    }));
    const guildIcons = new Map(await Promise.all(rooms.map(async r => [r.channelId + r.t, await loadImage(r.guildIcon)] as const)));

    const icons = { micOff: new Path2D(MIC_OFF_PATH), deafen: new Path2D(DEAFEN_PATH), voice: new Path2D(VOICE_CHANNEL_PATH), screen: new Path2D(SCREEN_PATH) };
    const activity = mergeSegments(lanes.flatMap(l => l.speaking), 0);
    const feed = buildFeed(lanes, rooms, names, meta.durationMs, colors);
    const chat = buildChat(meta);
    // Pictures sent in the chat, from the copies kept with the replay: Lottie and animated stickers as animations
    const stopLotties: (() => void)[] = [];
    const visualPictures = new Map<object, Picture>();
    await mapLimit(chat.flatMap(m => [...m.attachments, ...m.stickers, ...m.embeds]), 6, async visual => {
        let picture: Picture | null = null;
        if ("lottie" in visual && visual.lottie) {
            const frames = lottieFrames(visual.lottie, 160);
            if (frames) {
                stopLotties.push(frames.destroy);
                picture = { durationMs: frames.durationMs, width: 160, height: 160, frame: ms => (frames.draw(ms), frames.canvas) };
            }
        }
        if (!picture && "animated" in visual && visual.animated) picture = await decodeAnimation(visual.animated);
        if (!picture && visual.preview) picture = await loadImage(visual.preview);
        if (picture) visualPictures.set(visual, picture);
    });

    // Custom emoji in messages and reactions, from the copies kept with the replay or else Discord
    const emojiSources = new Map<string, { src: string; animated: boolean; }>();
    for (const message of chat) {
        for (const e of message.emojis) emojiSources.set(e.id, { src: e.image ?? emojiCdn(e.id, e.animated), animated: e.animated });
        for (const text of [message.content, ...message.edits.map(e => e.content)]) {
            for (const [, a, , id] of text.matchAll(EMOJI_TOKEN)) if (!emojiSources.has(id)) emojiSources.set(id, { src: emojiCdn(id, a === "a"), animated: a === "a" });
        }
        for (const r of message.reactions) if (r.emojiId && !emojiSources.has(r.emojiId)) emojiSources.set(r.emojiId, { src: emojiCdn(r.emojiId, !!r.animated), animated: !!r.animated });
    }
    const emojiPictures = new Map<string, Picture>();
    await mapLimit([...emojiSources], 6, async ([id, { src, animated }]) => {
        const picture = (animated ? await decodeAnimation(src) : null) ?? await loadImage(src);
        if (picture) emojiPictures.set(id, picture);
    });
    // Moments right after a moving sticker or emoji was sent get every frame, so it plays
    const motion = chat.filter(m =>
        [...m.attachments, ...m.stickers, ...m.embeds].some(v => isMoving(visualPictures.get(v)))
        || [m.content, ...m.edits.map(e => e.content)].some(text => [...text.matchAll(EMOJI_TOKEN)].some(match => isMoving(emojiPictures.get(match[3]))))
    ).map(m => m.t);
    // Time out of voice is cut from the audio, so the wall clock jumps forward at each gap
    const wallClock = (t: number) => meta.startedAt + t + gaps.filter(g => g.t <= t).reduce((sum, g) => sum + g.durationMs, 0);
    const clockFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" });

    const canvas = document.createElement("canvas");
    const scale = quality.height / HEIGHT;
    // VP8 needs even dimensions
    canvas.width = Math.round(WIDTH * scale / 2) * 2;
    canvas.height = quality.height;
    const ctx = canvas.getContext("2d", { alpha: false })!;
    ctx.setTransform(canvas.width / WIDTH, 0, 0, scale, 0, 0);
    const backdrop = paintBackdrop(theme, canvas.width, canvas.height);
    const everListeners = lanes.filter(l => l.audience.length).length;

    // Clipping a picture is slow and a crowd draws hundreds per frame, so each picture is drawn once per size
    const pictures = new Map<string, HTMLCanvasElement>();
    const drawFacePicture = (lane: Lane, x: number, y: number, size: number) => {
        const px = Math.max(8, Math.round(size * scale));
        const key = `${lane.participant.id}:${px}`;
        let picture = pictures.get(key);
        if (!picture) {
            picture = document.createElement("canvas");
            picture.width = picture.height = px;
            drawPicture(picture.getContext("2d")!, avatars.get(lane.participant.id) ?? null, names.get(lane.participant.id) ?? lane.participant.name, 0, 0, px, px / 2);
            pictures.set(key, picture);
        }
        ctx.drawImage(picture, x, y, size, size);
    };

    const draw = (t: number) => {
        const room = [...rooms].reverse().find(r => r.t <= t) ?? rooms[0];
        const present = lanes.filter(l => isInside(l.present, t) || (!l.present.length && isInside(l.speaking, t)));
        const listeners = present.filter(l => isInside(l.audience, t));
        const speakers = present.filter(l => !isInside(l.audience, t));
        const soundNow = (lane: Lane) => lane.soundboard.findLast(p => t >= p.t && t < p.t + (options.soundDurations[p.soundId] ?? DEFAULT_SOUND_MS));

        ctx.drawImage(backdrop, 0, 0, WIDTH, HEIGHT);
        ctx.textBaseline = "alphabetic";

        // Header: server picture, room, server and a replay badge
        drawPicture(ctx, guildIcons.get(room.channelId + room.t) ?? null, room.guildName || "#", 40, 30, 64, 18);
        drawIcon(ctx, icons.voice, 122, 40, 26, colors.muted);
        ctx.textAlign = "left";
        ctx.fillStyle = colors.text;
        ctx.font = `700 32px ${FONT}`;
        ctx.fillText(fitText(ctx, room.channelName, 660), 156, 64);
        ctx.fillStyle = colors.muted;
        ctx.font = `500 19px ${FONT}`;
        ctx.fillText(fitText(ctx, room.guildName || "Direct call", 700), 124, 94);

        ctx.font = `700 15px ${FONT}`;
        const badge = "REPLAY";
        const badgeWidth = ctx.measureText(badge).width + 40;
        roundRect(ctx, WIDTH - 40 - badgeWidth, 34, badgeWidth, 30, 15);
        ctx.fillStyle = "rgba(242, 63, 67, 0.16)";
        ctx.fill();
        ctx.fillStyle = colors.red;
        ctx.beginPath();
        ctx.arc(WIDTH - 40 - badgeWidth + 16, 49, 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.textAlign = "right";
        ctx.fillText(badge, WIDTH - 52, 55);
        ctx.fillStyle = colors.muted;
        ctx.font = `500 16px ${FONT}`;
        ctx.fillText(isStage ? `${speakers.length} on stage · ${listeners.length} listening` : `${present.length} in voice`, WIDTH - 40, 92);

        const gap = 14;
        const busy = (l: Lane) => isInside(l.speaking, t) || isInside(l.screenAudio, t) || !!soundNow(l);
        // When not everyone fits, whoever is making sound right now goes first, then you, then talk-time order.
        // The picked people keep their usual order so the picture doesn't reshuffle
        const pick = (people: Lane[], count: number) => {
            if (people.length <= count) return people;
            const ranked = [...people].sort((a, b) => Number(busy(b)) - Number(busy(a)) || Number(b.isSelf) - Number(a.isSelf));
            const chosen = new Set(ranked.slice(0, Math.max(0, count)));
            return people.filter(l => chosen.has(l));
        };
        const tileCount = (lane: Lane) => isInside(lane.streaming, t) ? 2 : 1;
        const nameOf = (lane: Lane) => names.get(lane.participant.id) ?? lane.participant.name;

        // On a stage the audience rows are sized from everyone who was ever a listener, so the layout stays put
        const speakerLimit = Math.min(speakers.length, MAX_VISIBLE);
        const audienceRows = isStage ? Math.max(1, Math.min(AUDIENCE_MAX_ROWS, Math.ceil(Math.min(everListeners, MAX_VISIBLE - speakerLimit) / AUDIENCE_PER_ROW))) : 0;
        const audienceH = isStage ? 46 + audienceRows * AUDIENCE_STEP : 0;
        const area: Box = { x: 40, y: 130, w: 880, h: 450 - (isStage ? audienceH + 14 : 0) };

        const drawLive = (x: number, y: number) => {
            ctx.font = `800 13px ${FONT}`;
            const liveWidth = ctx.measureText("LIVE").width + 16;
            roundRect(ctx, x + 10, y + 10, liveWidth, 22, 6);
            ctx.fillStyle = colors.red;
            ctx.fill();
            ctx.fillStyle = "#fff";
            ctx.textAlign = "center";
            ctx.fillText("LIVE", x + 10 + liveWidth / 2, y + 26);
        };

        const drawTileFrame = (x: number, y: number, w: number, h: number, glow: string | null, fill: string | CanvasGradient, idleBorder?: string) => {
            ctx.save();
            roundRect(ctx, x, y, w, h, 16);
            ctx.fillStyle = fill;
            if (glow) {
                ctx.shadowColor = glow;
                ctx.shadowBlur = 24;
            }
            ctx.fill();
            ctx.restore();
            if (!glow && !idleBorder) return;
            roundRect(ctx, x + 1.5, y + 1.5, w - 3, h - 3, 15);
            ctx.strokeStyle = glow ?? idleBorder!;
            ctx.lineWidth = glow ? 3 : 1.5;
            ctx.stroke();
        };

        // Sound from a screen share is green like a voice, with a ring around the screen the way a talking avatar gets one
        const drawScreenTile = (lane: Lane, x: number, y: number, w: number, h: number) => {
            const screenAudio = isInside(lane.screenAudio, t);
            const watching = isInside(lane.watched, t);
            const name = nameOf(lane);
            const compact = h < 130;

            const fill = ctx.createLinearGradient(x, y, x, y + h);
            fill.addColorStop(0, screenAudio ? "rgba(35, 165, 90, 0.16)" : "rgba(155, 89, 242, 0.14)");
            fill.addColorStop(1, "rgba(0, 0, 0, 0.35)");
            drawTileFrame(x, y, w, h, screenAudio ? colors.green : null, fill, "rgba(155, 89, 242, 0.3)");
            drawLive(x, y);

            const size = Math.min(h * (compact ? 0.4 : 0.36), 90);
            const cx = x + w / 2;
            const cy = y + h * (compact ? 0.4 : 0.36);
            if (screenAudio) {
                const pad = Math.max(6, size * 0.14);
                roundRect(ctx, cx - size / 2 - pad, cy - size / 2 - pad, size + pad * 2, size + pad * 2, size * 0.22);
                ctx.fillStyle = "rgba(35, 165, 90, 0.18)";
                ctx.fill();
                ctx.strokeStyle = colors.green;
                ctx.lineWidth = compact ? 3 : 4;
                ctx.stroke();
            }
            drawIcon(ctx, icons.screen, cx - size / 2, cy - size / 2, size, screenAudio ? colors.text : colors.subtle);
            drawFacePicture(lane, cx + size * 0.18, cy + size * 0.02, size * 0.42);

            ctx.textAlign = "center";
            ctx.fillStyle = colors.text;
            ctx.font = `600 ${Math.round(Math.max(13, Math.min(19, size * 0.22)))}px ${FONT}`;
            const label = lane.isSelf ? "Your screen" : `${name}'s screen`;
            if (compact) {
                ctx.fillText(fitText(ctx, label, w - 24), cx, y + h - 12);
                return;
            }
            ctx.fillText(fitText(ctx, label, w - 28), cx, cy + size / 2 + Math.max(26, size * 0.36));

            // Says plainly whether the screen's sound is in the recording, and if not, why
            const pillY = Math.min(y + h - 36, cy + size / 2 + Math.max(38, size * 0.54));
            const maxWidth = w - 24;
            if (screenAudio) drawPill(ctx, ["Screen audio"], cx, pillY, maxWidth, "#fff", colors.green, icons.voice);
            else if (lane.isSelf) drawPill(ctx, ["Your stream audio isn't recorded", "Not recorded"], cx, pillY, maxWidth, colors.subtle, "rgba(0, 0, 0, 0.4)");
            else if (watching) drawPill(ctx, ["Watching · no sound right now", "No sound"], cx, pillY, maxWidth, colors.muted, "rgba(0, 0, 0, 0.4)");
            else drawPill(ctx, ["Not watching · audio not recorded", "Not recorded"], cx, pillY, maxWidth, colors.subtle, "rgba(0, 0, 0, 0.4)");
        };

        const drawPersonTile = (lane: Lane, x: number, y: number, w: number, h: number) => {
            const talking = isInside(lane.speaking, t);
            const name = nameOf(lane) + (lane.isSelf ? " (you)" : "");
            const compact = h < 130;

            drawTileFrame(x, y, w, h, talking ? colors.green : null, colors.panel);
            if (isInside(lane.streaming, t)) drawLive(x, y);
            // The emoji of a soundboard sound stays on the tile while the sound plays
            const sound = soundNow(lane);
            if (sound) {
                ctx.font = `${Math.round(Math.min(34, h * 0.2))}px ${EMOJI_FONT}`;
                ctx.textAlign = "right";
                ctx.fillText(sound.emoji ?? "🔊", x + w - 10, y + h - 10);
            }

            const size = Math.min(h * 0.5, 120);
            const cx = x + w / 2;
            const cy = y + h * 0.42;
            drawFacePicture(lane, cx - size / 2, cy - size / 2, size);
            if (talking) {
                ctx.beginPath();
                ctx.arc(cx, cy, size / 2 + 5, 0, Math.PI * 2);
                ctx.strokeStyle = colors.green;
                ctx.lineWidth = compact ? 3 : 4;
                ctx.stroke();
            }

            ctx.textAlign = "center";
            ctx.fillStyle = colors.text;
            ctx.font = `600 ${Math.round(Math.max(13, Math.min(22, size * 0.2)))}px ${FONT}`;
            ctx.fillText(fitText(ctx, name, w - 28), cx, Math.min(y + h - 10, cy + size / 2 + Math.max(22, size * 0.3)));

            // A video or audio file playing from the chat: its name on top, so its sound is not taken for the person
            const media = lane.media.find(m => t >= m.start && t < m.end);
            if (media) {
                ctx.font = `700 ${compact ? 11 : 13}px ${FONT}`;
                const label = fitText(ctx, `▶ ${media.name}`, w - 120);
                const pillW = ctx.measureText(label).width + 16;
                const pillH = compact ? 18 : 22;
                roundRect(ctx, x + (w - pillW) / 2, y + 10, pillW, pillH, 6);
                ctx.fillStyle = MEDIA_COLOR;
                ctx.fill();
                ctx.fillStyle = "#1e1f22";
                ctx.textAlign = "center";
                ctx.fillText(label, x + w / 2, y + 10 + pillH * 0.72);
            }

            // Typing in the chat: three dots in the corner, like Discord's typing indicator
            if (isInside(lane.typing, t)) {
                const pillW = compact ? 34 : 42;
                const pillH = compact ? 16 : 20;
                const px = x + 10;
                const py = y + h - pillH - 10;
                roundRect(ctx, px, py, pillW, pillH, pillH / 2);
                ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
                ctx.fill();
                ctx.fillStyle = colors.text;
                for (let i = 0; i < 3; i++) {
                    ctx.beginPath();
                    ctx.arc(px + pillW / 2 + (i - 1) * pillW * 0.24, py + pillH / 2, pillH * 0.13, 0, Math.PI * 2);
                    ctx.fill();
                }
            }

            const deafened = isInside(lane.deafened, t);
            if (deafened || isInside(lane.muted, t)) {
                const badgeSize = compact ? 24 : 30;
                drawBadge(x + w - badgeSize - 8, y + 8, badgeSize, deafened ? icons.deafen : icons.micOff, colors.red, "rgba(0, 0, 0, 0.55)");
            }
        };

        const drawBadge = (x: number, y: number, size: number, icon: Path2D, color: string, background: string) => {
            ctx.beginPath();
            ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
            ctx.fillStyle = background;
            ctx.fill();
            drawIcon(ctx, icon, x + size * 0.2, y + size * 0.2, size * 0.6, color);
        };

        const drawMore = (x: number, y: number, size: number, count: number) => {
            ctx.beginPath();
            ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
            ctx.fillStyle = "#4e5058";
            ctx.fill();
            ctx.textAlign = "center";
            ctx.fillStyle = colors.text;
            ctx.font = `700 ${Math.round(Math.max(9, Math.min(20, size * (count > 99 ? 0.28 : 0.34))))}px ${FONT}`;
            ctx.fillText(`+${count}`, x + size / 2, y + size / 2 + size * 0.11);
        };

        // A small round picture for crowds: green ring while talking, badges for mute, screen share and soundboard
        const drawFace = (lane: Lane, x: number, y: number, size: number) => {
            const talking = isInside(lane.speaking, t);
            const screenAudio = isInside(lane.screenAudio, t);
            const ring = Math.max(2, size * 0.08);
            drawFacePicture(lane, x + ring, y + ring, size - ring * 2);
            if (talking || screenAudio) {
                ctx.beginPath();
                ctx.arc(x + size / 2, y + size / 2, size / 2 - ring / 2, 0, Math.PI * 2);
                ctx.strokeStyle = colors.green;
                ctx.lineWidth = ring;
                ctx.stroke();
            }
            const badge = Math.max(12, size * 0.4);
            const deafened = isInside(lane.deafened, t);
            if (deafened || isInside(lane.muted, t)) drawBadge(x + size - badge * 0.85, y + size - badge * 0.85, badge, deafened ? icons.deafen : icons.micOff, colors.red, colors.ringGap);
            if (isInside(lane.streaming, t)) drawBadge(x + size - badge * 0.85, y - badge * 0.15, badge, icons.screen, "#fff", screenAudio ? colors.green : colors.red);
            const sound = soundNow(lane);
            if (sound) {
                ctx.font = `${Math.round(badge)}px ${EMOJI_FONT}`;
                ctx.textAlign = "left";
                ctx.fillText(sound.emoji ?? "🔊", x - badge * 0.15, y + size);
            }
        };

        const listNames = (people: Lane[]) => people.slice(0, 4).map(nameOf).join(", ") + (people.length > 4 ? ` +${people.length - 4}` : "");

        // Few people get big tiles with names. When tiles would be too small to read, everyone becomes a small picture
        // and a caption names whoever is making sound. Returns how many people were drawn
        const drawPeople = (people: Lane[], box: Box) => {
            if (!people.length) {
                ctx.textAlign = "center";
                ctx.fillStyle = colors.subtle;
                ctx.font = `500 20px ${FONT}`;
                ctx.fillText(isStage ? "Nobody is on stage" : "Nobody is in voice", box.x + box.w / 2, box.y + box.h / 2);
                return 0;
            }

            const tiles = people.flatMap(lane => tileCount(lane) === 2 ? [{ lane, screen: false }, { lane, screen: true }] : [{ lane, screen: false }]);
            const tileGrid = fitGrid(tiles.length, box, gap, 1.6);
            if (tileGrid.h >= MIN_TILE_H) {
                const w = (box.w - gap * (tileGrid.columns - 1)) / tileGrid.columns;
                const { h } = tileGrid;
                const top = box.y + (box.h - (h * tileGrid.rows + gap * (tileGrid.rows - 1))) / 2;
                tiles.forEach(({ lane, screen }, i) => {
                    const x = box.x + (i % tileGrid.columns) * (w + gap);
                    const y = top + Math.floor(i / tileGrid.columns) * (h + gap);
                    (screen ? drawScreenTile : drawPersonTile)(lane, x, y, w, h);
                });
                return people.length;
            }

            const faceGap = 6;
            const caption = 30;
            const faces: Box = { ...box, h: box.h - caption - 8 };
            const fitCount = Math.floor((faces.w + faceGap) / (MIN_FACE + faceGap)) * Math.floor((faces.h + faceGap) / (MIN_FACE + faceGap));
            const capacity = Math.max(1, Math.min(MAX_VISIBLE, fitCount));
            const shown = pick(people, people.length > capacity ? capacity - 1 : capacity);
            const hidden = people.length - shown.length;
            const grid = fitGrid(shown.length + (hidden ? 1 : 0), faces, faceGap, 1);
            const size = Math.min(grid.h, 110);
            const left = faces.x + (faces.w - (grid.columns * size + faceGap * (grid.columns - 1))) / 2;
            const top = faces.y + (faces.h - (grid.rows * size + faceGap * (grid.rows - 1))) / 2;
            const at = (i: number) => [left + (i % grid.columns) * (size + faceGap), top + Math.floor(i / grid.columns) * (size + faceGap)] as const;
            shown.forEach((lane, i) => drawFace(lane, ...at(i), size));
            if (hidden) drawMore(...at(shown.length), size, hidden);

            const talking = people.filter(l => isInside(l.speaking, t));
            const screens = people.filter(l => isInside(l.screenAudio, t));
            const typers = people.filter(l => isInside(l.typing, t));
            const parts = [
                talking.length && `Talking: ${listNames(talking)}`,
                screens.length && `Screen audio: ${listNames(screens)}`,
                typers.length && `Typing: ${listNames(typers)}`,
                ...people.flatMap(l => l.media.filter(m => t >= m.start && t < m.end).map(m => `▶ ${m.name}`)),
                ...new Set(people.flatMap(l => l.activities.filter(a => t >= a.start && t < a.end).map(a => `🎮 ${a.name}`)))
            ].filter(Boolean) as string[];
            const captionY = box.y + box.h - 10;
            roundRect(ctx, box.x, captionY - 22, box.w, caption, 10);
            ctx.fillStyle = "rgba(0, 0, 0, 0.3)";
            ctx.fill();
            ctx.beginPath();
            ctx.arc(box.x + 16, captionY - 7, 5, 0, Math.PI * 2);
            ctx.fillStyle = parts.length ? colors.green : colors.subtle;
            ctx.fill();
            ctx.textAlign = "left";
            ctx.fillStyle = parts.length ? colors.text : colors.subtle;
            ctx.font = `600 15px ${FONT}`;
            ctx.fillText(fitText(ctx, parts.length ? parts.join("  ·  ") : "Nobody is talking", box.w - 40), box.x + 30, captionY - 2);
            return shown.length;
        };

        // The voice channel's chat at this moment: newest at the bottom, edits and deletes as they happened, then who is typing
        const drawRichLine = (line: Run[], x: number, y: number, emojiSize: number, elapsed: number, strike: boolean) => {
            let cx = x;
            for (const run of line) {
                if ("text" in run) {
                    ctx.fillText(run.text, cx, y);
                    cx += ctx.measureText(run.text).width;
                    continue;
                }
                const picture = emojiPictures.get(run.emoji);
                if (picture) ctx.drawImage(pictureAt(picture, elapsed), cx + 1, y - emojiSize * 0.8, emojiSize, emojiSize);
                else ctx.fillText(`:${run.name}:`, cx, y);
                cx += picture ? emojiSize + 2 : ctx.measureText(`:${run.name}:`).width;
            }
            if (strike) ctx.fillRect(x, y - 5, cx - x, 1.5);
        };

        const drawChat = (x: number, w: number) => {
            const top = CHAT_TOP;
            const bottom = FEED_BOTTOM;
            roundRect(ctx, x, top, w, bottom - top, 12);
            ctx.fillStyle = colors.panel;
            ctx.fill();
            ctx.textAlign = "left";
            ctx.fillStyle = colors.subtle;
            ctx.font = `700 13px ${FONT}`;
            ctx.fillText("CHAT", x, top - 8);

            const typers = lanes.filter(l => isInside(l.typing, t));
            let y = bottom - 10;
            if (typers.length) {
                ctx.font = `600 12px ${FONT}`;
                ctx.fillStyle = colors.muted;
                for (let i = 0; i < 3; i++) {
                    ctx.beginPath();
                    ctx.arc(x + 16 + i * 7, y - 5, 2.5, 0, Math.PI * 2);
                    ctx.fill();
                }
                const who = typers.slice(0, 2).map(nameOf).join(", ") + (typers.length > 2 ? ` +${typers.length - 2}` : "");
                ctx.fillText(fitText(ctx, `${who} ${typers.length === 1 ? "is" : "are"} typing…`, w - 50), x + 40, y);
                y -= 22;
            }

            const textX = x + 44;
            const textW = w - 56;
            const shown = chat.filter(m => m.t <= t && m.sentInReplay);
            for (let i = shown.length - 1; i >= 0; i--) {
                const message = shown[i];
                const elapsed = t - message.t;
                const deleted = message.deletedAt != null && message.deletedAt <= t;
                const edited = message.edits.some(e => e.t <= t);
                const content = contentAt(message, t);
                // Things with a picture are drawn as pictures, the rest are named
                const visuals = [...message.attachments, ...message.stickers, ...message.embeds];
                const pictures = visuals.map(v => visualPictures.get(v)).filter((p): p is Picture => !!p).slice(0, CHAT_PICTURES);
                const extras = visuals.filter(v => !visualPictures.has(v)).map(v => "kind" in v ? `📎 ${v.name}` : message.stickers.includes(v) ? `Sticker: ${v.label}` : v.label);
                const reactionText = reactionsAt(message, t).map(r => `${r.emojiId ? `<${r.animated ? "a" : ""}:${r.emoji}:${r.emojiId}>` : r.emoji} ${r.users.size}`).join("   ");

                const jumbo = onlyEmoji(content);
                const emojiSize = jumbo ? 32 : 18;
                const lineHeight = jumbo ? 36 : 18;
                ctx.font = jumbo ? `500 28px ${EMOJI_FONT}` : `500 14px ${FONT}`;
                const lines = content ? layoutRich(ctx, content, textW, jumbo ? 2 : 3, emojiSize) : [];
                ctx.font = `500 14px ${FONT}`;
                const extraLine = extras.length ? fitText(ctx, extras.join(" · "), textW) : null;
                const height = 22 + lines.length * lineHeight + (extraLine ? 18 : 0) + (pictures.length ? CHAT_PICTURE_H + 8 : 0) + (reactionText ? 20 : 0) + 8;
                if (y - height < top + 8) break;
                const lane = lanes.find(l => l.participant.id === message.userId);
                let lineY = y - height + 18;

                if (lane) drawFacePicture(lane, x + 12, lineY - 13, 24);
                ctx.textAlign = "left";
                ctx.fillStyle = colors.text;
                ctx.font = `700 14px ${FONT}`;
                const name = fitText(ctx, lane ? nameOf(lane) : "Someone", textW - 90);
                ctx.fillText(name, textX, lineY);
                const nameWidth = ctx.measureText(name).width;
                ctx.fillStyle = deleted ? colors.red : colors.subtle;
                ctx.font = `500 11px ${FONT}`;
                ctx.fillText(deleted ? "deleted" : `${new Date(wallClock(message.t)).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}${edited ? " · edited" : ""}`, textX + nameWidth + 8, lineY);

                ctx.font = jumbo ? `500 28px ${EMOJI_FONT}` : `500 14px ${FONT}`;
                ctx.fillStyle = deleted ? colors.subtle : colors.text;
                for (const line of lines) {
                    lineY += lineHeight;
                    drawRichLine(line, textX, lineY, emojiSize, elapsed, deleted);
                }
                ctx.font = `500 14px ${FONT}`;
                if (extraLine) {
                    lineY += 18;
                    ctx.fillStyle = colors.muted;
                    ctx.fillText(extraLine, textX, lineY);
                }
                if (pictures.length) {
                    let px = textX;
                    const py = lineY + 8;
                    for (const picture of pictures) {
                        const pw = Math.min(CHAT_PICTURE_H * 1.8, picture.width * CHAT_PICTURE_H / picture.height, textX + textW - px);
                        if (pw < 24) break;
                        const source = pictureAt(picture, elapsed);
                        ctx.save();
                        roundRect(ctx, px, py, pw, CHAT_PICTURE_H, 6);
                        ctx.clip();
                        // Moving stickers keep their whole shape; photos fill the box like object-fit: cover
                        const scale = isMoving(picture)
                            ? Math.min(pw / picture.width, CHAT_PICTURE_H / picture.height)
                            : Math.max(pw / picture.width, CHAT_PICTURE_H / picture.height);
                        ctx.drawImage(source, px + (pw - picture.width * scale) / 2, py + (CHAT_PICTURE_H - picture.height * scale) / 2, picture.width * scale, picture.height * scale);
                        ctx.restore();
                        if (deleted) {
                            ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
                            ctx.fillRect(px, py, pw, CHAT_PICTURE_H);
                        }
                        px += pw + 6;
                    }
                    lineY += CHAT_PICTURE_H + 8;
                }
                if (reactionText) {
                    lineY += 20;
                    ctx.font = `500 13px ${EMOJI_FONT}`;
                    ctx.fillStyle = colors.muted;
                    const [reactionLine] = layoutRich(ctx, reactionText, textW, 1, 16);
                    drawRichLine(reactionLine, textX, lineY, 16, elapsed, false);
                }
                y -= height;
            }
            if (!shown.length) {
                ctx.fillStyle = colors.subtle;
                ctx.font = `500 14px ${FONT}`;
                ctx.fillText("No messages yet", x + 16, top + 28);
            }
        };

        const speakersShown = drawPeople(speakers, area);

        // Stage audience: rows of small pictures, up to the video's limit, then a count for the rest
        if (isStage) {
            const stripY = area.y + area.h + 14;
            roundRect(ctx, area.x, stripY, area.w, audienceH, 14);
            ctx.fillStyle = colors.panel;
            ctx.fill();
            ctx.textAlign = "left";
            ctx.fillStyle = colors.subtle;
            ctx.font = `700 13px ${FONT}`;
            ctx.fillText("AUDIENCE", area.x + 16, stripY + 27);
            const labelWidth = ctx.measureText("AUDIENCE").width;
            ctx.fillStyle = colors.text;
            ctx.font = `600 15px ${FONT}`;
            ctx.fillText(`${listeners.length} listening`, area.x + 26 + labelWidth, stripY + 27);

            const capacity = Math.max(1, Math.min(audienceRows * AUDIENCE_PER_ROW, MAX_VISIBLE - speakersShown));
            const shown = listeners.slice(0, listeners.length > capacity ? capacity - 1 : capacity);
            const at = (i: number) => [area.x + 14 + (i % AUDIENCE_PER_ROW) * AUDIENCE_STEP, stripY + 40 + Math.floor(i / AUDIENCE_PER_ROW) * AUDIENCE_STEP] as const;
            shown.forEach((lane, i) => drawFacePicture(lane, ...at(i), AUDIENCE_FACE));
            if (listeners.length > shown.length) drawMore(...at(shown.length), AUDIENCE_FACE, listeners.length - shown.length);
            if (!listeners.length) {
                ctx.fillStyle = colors.subtle;
                ctx.font = `500 14px ${FONT}`;
                ctx.fillText("Nobody in the audience", area.x + 16, stripY + 62);
            }
        }

        // Activity feed: what happened most recently, with the real time it happened.
        // With chat in the replay, the column splits and the lower part shows the chat like Discord does
        const feedX = 950;
        const feedBottom = chat.length ? CHAT_TOP - 24 : FEED_BOTTOM;
        ctx.textAlign = "left";
        ctx.fillStyle = colors.subtle;
        ctx.font = `700 13px ${FONT}`;
        ctx.fillText("ACTIVITY", feedX, 148);
        const recent = feed.filter(f => f.t <= t).slice(-FEED_ITEMS).reverse();
        // Long lines wrap instead of being cut, so items grow and fewer fit when names are long
        let feedY = 166;
        for (const item of recent) {
            ctx.font = `600 15px ${FONT}`;
            const lines = wrapText(ctx, item.text, 266, 2);
            const height = 30 + lines.length * 19;
            if (feedY + height > feedBottom) break;
            roundRect(ctx, feedX, feedY, 290, height, 10);
            ctx.fillStyle = colors.panel;
            ctx.fill();
            ctx.fillStyle = item.color;
            ctx.fillRect(feedX, feedY + 10, 3, height - 20);
            ctx.fillStyle = colors.text;
            lines.forEach((line, i) => ctx.fillText(line, feedX + 14, feedY + 21 + i * 19));
            ctx.fillStyle = colors.subtle;
            ctx.font = `500 12px ${FONT}`;
            ctx.fillText(new Date(wallClock(item.t)).toLocaleTimeString(), feedX + 14, feedY + 21 + (lines.length - 1) * 19 + 18);
            feedY += height + 8;
        }
        if (!recent.length) {
            ctx.fillStyle = colors.subtle;
            ctx.font = `500 14px ${FONT}`;
            ctx.fillText("Nothing yet", feedX, 180);
        }

        if (chat.length) drawChat(feedX, 290);

        // Progress bar with speech activity, elapsed time and the real clock time
        roundRect(ctx, 40, 610, WIDTH - 80, 76, 16);
        ctx.fillStyle = "rgba(0, 0, 0, 0.28)";
        ctx.fill();

        const elapsed = t - startMs;
        ctx.textAlign = "left";
        ctx.fillStyle = colors.text;
        ctx.font = `600 20px ${FONT}`;
        ctx.fillText(`${formatTime(elapsed)} / ${formatTime(durationMs)}`, 64, 656);

        const bar = { x: 230, y: 644, w: 680, h: 10 };
        roundRect(ctx, bar.x, bar.y, bar.w, bar.h, 5);
        ctx.fillStyle = colors.track;
        ctx.fill();
        ctx.save();
        roundRect(ctx, bar.x, bar.y, bar.w, bar.h, 5);
        ctx.clip();
        const toX = (ms: number) => bar.x + Math.min(1, Math.max(0, (ms - startMs) / durationMs)) * bar.w;
        ctx.fillStyle = "rgba(35, 165, 90, 0.45)";
        for (const s of activity) if (s.end > startMs && s.start < endMs) ctx.fillRect(toX(s.start), bar.y, Math.max(1, toX(s.end) - toX(s.start)), bar.h);
        ctx.fillStyle = "rgba(255, 255, 255, 0.35)";
        ctx.fillRect(bar.x, bar.y, toX(t) - bar.x, bar.h);
        ctx.restore();
        for (const r of rooms.slice(1)) {
            if (r.t <= startMs || r.t >= endMs) continue;
            ctx.fillStyle = colors.accent;
            ctx.fillRect(toX(r.t) - 1, bar.y - 5, 2, bar.h + 10);
        }
        ctx.beginPath();
        ctx.arc(toX(t), bar.y + bar.h / 2, 8, 0, Math.PI * 2);
        ctx.fillStyle = "#fff";
        ctx.fill();

        ctx.textAlign = "right";
        ctx.fillStyle = colors.text;
        ctx.font = `600 18px ${FONT}`;
        ctx.fillText(clockFormat.format(wallClock(t)), WIDTH - 64, 656);
        ctx.fillStyle = colors.subtle;
        ctx.font = `500 12px ${FONT}`;
        ctx.fillText("Voice Time Machine", WIDTH - 64, 676);
    };

    // Video
    const videoConfig: VideoEncoderConfig = { codec: "vp09.00.40.08", width: canvas.width, height: canvas.height, bitrateMode: "quantizer", framerate: quality.fps, latencyMode: "quality", contentHint: "text" };
    if (!(await VideoEncoder.isConfigSupported(videoConfig)).supported) throw new Error(`This Discord version cannot encode ${quality.height}p video. Try a lower resolution`);

    const frames: MuxFrame[] = [];
    let encoderError: Error | null = null;
    const videoEncoder = new VideoEncoder({
        output: chunk => {
            const data = new Uint8Array(chunk.byteLength);
            chunk.copyTo(data);
            frames.push({ track: "video", timestampMs: chunk.timestamp / 1000, key: chunk.type === "key", data });
        },
        error: e => { encoderError = e as Error; }
    });
    videoEncoder.configure(videoConfig);

    const times = frameTimes(lanes, rooms, chat, motion, startMs, endMs, options.soundDurations, Math.round(1000 / quality.fps));
    let nextKey = startMs;
    for (let i = 0; i < times.length; i++) {
        if (signal.aborted || encoderError) break;
        const t = times[i];
        const next = times[i + 1] ?? endMs;
        draw(t);

        const frame = new VideoFrame(canvas, { timestamp: (t - startMs) * 1000, duration: (next - t) * 1000 });
        const keyFrame = t >= nextKey;
        if (keyFrame) nextKey = t + KEYFRAME_EVERY_MS;
        // TypeScript's DOM types predate per-codec encode options
        videoEncoder.encode(frame, { keyFrame, vp9: { quantizer: quality.quantizer } } as VideoEncoderEncodeOptions);
        frame.close();

        if (i % 25 === 0) {
            onProgress("Drawing video", (i / times.length) * 0.7);
            while (videoEncoder.encodeQueueSize > 8) await new Promise(r => setTimeout(r, 5));
            await new Promise(r => setTimeout(r, 0));
        }
    }
    await videoEncoder.flush().catch(() => { });
    videoEncoder.close();
    stopLotties.forEach(stop => stop());
    if (signal.aborted) throw new DOMException("Export cancelled", "AbortError");
    if (encoderError) throw encoderError;

    // Automatic audio takes whatever room is left in the upload budget. A file that can't fit is still made,
    // so it can be saved even when it is too big to send
    const videoBytes = frames.reduce((n, f) => n + f.data.length, 0);
    const audioBitrate = quality.audioBitrate ?? fittingBitrate(budgetBytes * (1 - OVERHEAD) - videoBytes, durationMs);

    onProgress("Mixing audio", 0.72);
    const mixer = mixForExport(options);

    const audioConfig: AudioEncoderConfig = { codec: "opus", sampleRate: SAMPLE_RATE, numberOfChannels: 1, bitrate: audioBitrate };
    if (!(await AudioEncoder.isConfigSupported(audioConfig)).supported) throw new Error("This Discord version cannot encode Opus audio");

    let opusHead: Uint8Array | null = null;
    const audioEncoder = new AudioEncoder({
        output: (chunk, metadata) => {
            const description = metadata?.decoderConfig?.description;
            if (description && !opusHead) opusHead = toBytes(description);
            const data = new Uint8Array(chunk.byteLength);
            chunk.copyTo(data);
            frames.push({ track: "audio", timestampMs: chunk.timestamp / 1000, key: true, data });
        },
        error: e => { encoderError = e as Error; }
    });
    audioEncoder.configure(audioConfig);

    for (let offset = 0; offset < mixer.frames; offset += SAMPLE_RATE) {
        if (signal.aborted || encoderError) break;
        const slice = mixer.next(Math.min(mixer.frames - offset, SAMPLE_RATE));
        audioEncoder.encode(new AudioData({ format: "f32", sampleRate: SAMPLE_RATE, numberOfFrames: slice.length, numberOfChannels: 1, timestamp: offset / SAMPLE_RATE * 1_000_000, data: slice }));
        if ((offset / SAMPLE_RATE) % 20 === 0) {
            onProgress("Encoding audio", 0.75 + (offset / mixer.frames) * 0.22);
            await new Promise(r => setTimeout(r, 0));
        }
    }
    await audioEncoder.flush().catch(() => { });
    audioEncoder.close();
    if (signal.aborted) throw new DOMException("Export cancelled", "AbortError");
    if (encoderError) throw encoderError;

    onProgress("Packing video", 0.98);
    const head: Uint8Array = opusHead ?? defaultOpusHead();
    const preSkip = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint16(10, true);
    const blob = muxWebM({ width: canvas.width, height: canvas.height, videoCodec: "V_VP9", opusHead: head, codecDelayNs: preSkip / SAMPLE_RATE * 1e9, durationMs, frames });

    onProgress("Done", 1);
    return { blob, durationMs, audioBitrate };
}

function toBytes(source: AllowSharedBufferSource) {
    return ArrayBuffer.isView(source)
        ? new Uint8Array(source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength))
        : new Uint8Array(source.slice(0));
}

// libopus pre-skip, used when the encoder does not report its own header
function defaultOpusHead() {
    const head = new Uint8Array(19);
    head.set(new TextEncoder().encode("OpusHead"));
    const view = new DataView(head.buffer);
    head[8] = 1;
    head[9] = 1;
    view.setUint16(10, 312, true);
    view.setUint32(12, SAMPLE_RATE, true);
    return head;
}

// Applies the viewer's volumes to the exported range, one piece after the other, as an hour of finished audio would take most of a gigabyte.
// Segments are swept in order, so this stays linear in the audio length
function mixForExport({ meta, mix, you, lanes, startMs, endMs, volumes, otherSounds, soundDurations }: ExportOptions) {
    const from = Math.round(startMs * SAMPLE_RATE / 1000);
    const to = Math.min(mix.length, Math.round(endMs * SAMPLE_RATE / 1000));
    let position = from;

    // Each person's voice and their screen share audio are separate sources with their own volume
    const widen = (segments: Segment[]) => segments.map(s => ({ start: s.start - 250, end: s.end + 300 }));
    const speech = lanes.filter(l => !l.isSelf).flatMap(l => [
        { volume: (volumes[l.participant.id] ?? 100) / 100, segments: widen(l.speaking), index: 0 },
        { volume: (volumes[screenKey(l.participant.id)] ?? 100) / 100, segments: widen(l.screenAudio), index: 0 }
    ]);
    speech.push({ volume: (volumes[SOUNDBOARD_KEY] ?? 100) / 100, segments: soundboardSegments(lanes, soundDurations, DEFAULT_SOUND_MS), index: 0 });
    speech.push({ volume: (volumes[MEDIA_KEY] ?? 100) / 100, segments: mediaSegments(lanes), index: 0 });
    const self = lanes.find(l => l.isSelf);
    const youVolume = self ? (volumes[self.participant.id] ?? 100) / 100 : 1;
    const otherVolume = otherSounds / 100;
    // It goes on under the voices, so its volume only applies while nothing else is heard
    const activity = { volume: (volumes[ACTIVITY_KEY] ?? 100) / 100, segments: heardActivities(lanes), index: 0 };

    const next = (frames: number) => {
        const start = position;
        const stop = position = start + frames;
        const out = new Float32Array(frames);
        for (let block = start; block < stop; block += GAIN_BLOCK) {
            const ms = block * 1000 / SAMPLE_RATE;
            let othersGain = Infinity;
            for (const s of speech) {
                while (s.index < s.segments.length && s.segments[s.index].end <= ms) s.index++;
                const current = s.segments[s.index];
                if (current && current.start <= ms) othersGain = Math.min(othersGain, s.volume);
            }
            while (activity.index < activity.segments.length && activity.segments[activity.index].end <= ms) activity.index++;
            const background = activity.segments[activity.index];
            if (othersGain === Infinity) othersGain = background && background.start <= ms ? activity.volume : otherVolume;

            const end = Math.min(stop, block + GAIN_BLOCK);
            for (let i = block; i < end; i++) {
                const mine = you ? you[i] : 0;
                const others = mix[i] - Math.round(mine * meta.micGain);
                const value = (others * othersGain + mine * youVolume) / 32768;
                out[i - start] = value > 1 ? 1 : value < -1 ? -1 : value;
            }
        }
        return out;
    };
    return { frames: Math.max(0, to - from), next };
}
