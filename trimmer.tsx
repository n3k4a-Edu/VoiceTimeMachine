/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { classNameFactory } from "@utils/css";
import { useEffect, useMemo, useRef, useState } from "@webpack/common";
import type { KeyboardEvent, PointerEvent } from "react";

import { createEngine } from "./engine";
import { MinusIcon, PauseIcon, PlayIcon, PlusIcon, StarIcon } from "./icons";
import { DEFAULT_SOUND_MS } from "./soundboard";
import { audibleSources, formatExact, formatTime, isInside, Lane, markedMoments, mediaSegments, othersVolumeAt, soundboardSegments } from "./timeline";
import type { ReplayMeta } from "./types";
import { loudness, PEAK_MS } from "./waveform";

const cl = classNameFactory("vc-vr-");
const BAR_PX = 3;
const HEIGHT_PX = 72;
// Shortest part of the recording that fills the whole width
const MIN_VIEW_MS = 5000;
const ZOOM_STEP = 2;
// After moving the end, playing starts this long before it, so you hear what the clip ends with
const END_PREVIEW_MS = 3000;
// The part of the recording a marked moment stands for
const MOMENT_BEFORE_MS = 30_000;
const MOMENT_AFTER_MS = 5000;
export const MIN_CLIP_MS = 1000;

interface TrimmerProps {
    meta: ReplayMeta;
    mix: Int16Array;
    you: Int16Array | null;
    lanes: Lane[];
    volumes: Record<string, number>;
    otherSounds: number;
    soundDurations: Record<string, number>;
    startMs: number;
    endMs: number;
    onStart(ms: number): void;
    onEnd(ms: number): void;
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

export function Trimmer({ meta, mix, you, lanes, volumes, otherSounds, soundDurations, startMs, endMs, onStart, onEnd }: TrimmerProps) {
    const { durationMs } = meta;
    const engine = useMemo(() => createEngine({ meta, mix, you }), [meta, mix, you]);
    const sources = useMemo(() => audibleSources(lanes, soundboardSegments(lanes, soundDurations, DEFAULT_SOUND_MS), mediaSegments(lanes)), [lanes, soundDurations]);
    const self = lanes.find(l => l.isSelf)?.participant.id;

    const [peaks, setPeaks] = useState<Uint8Array | null>(null);
    const [ms, setMs] = useState(startMs);
    const [playing, setPlaying] = useState(false);
    const [view, setView] = useState({ from: 0, length: durationMs });
    const [width, setWidth] = useState(0);
    const root = useRef<HTMLDivElement>(null);
    const canvas = useRef<HTMLCanvasElement>(null);
    // Only a playback that began before the end of the clip stops there, so the rest can be searched too
    const stopsAtEnd = useRef(false);
    const stopDrag = useRef(() => { });

    const live = useRef({ startMs, endMs });
    live.current = { startMs, endMs };

    const clampView = (from: number, length: number) => {
        const size = clamp(length, Math.min(MIN_VIEW_MS, durationMs), durationMs);
        return { from: clamp(from, 0, durationMs - size), length: size };
    };
    const zoom = (factor: number, center = isShown(ms) ? ms : view.from + view.length / 2) => setView(v => {
        const { length } = clampView(0, v.length / factor);
        return clampView(center - (center - v.from) / v.length * length, length);
    });
    const position = (t: number) => (t - view.from) / view.length * 100;
    const isShown = (t: number) => t >= view.from && t <= view.from + view.length;

    useEffect(() => () => engine.dispose(), [engine]);
    useEffect(() => () => stopDrag.current(), []);

    useEffect(() => {
        const abort = new AbortController();
        loudness(mix, abort.signal).then(setPeaks, () => { });
        return () => abort.abort();
    }, [mix]);

    useEffect(() => {
        const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
        observer.observe(root.current!);
        return () => observer.disconnect();
    }, []);

    const seek = (t: number) => {
        const target = clamp(t, 0, durationMs);
        engine.seek(target / 1000);
        stopsAtEnd.current = target < live.current.endMs;
        setMs(target);
    };

    useEffect(() => {
        const update = () => {
            const t = engine.now() * 1000;
            const you = self ? (volumes[self] ?? 100) / 100 : 1;
            engine.setGains(othersVolumeAt(sources, t, volumes, otherSounds), you);
            if (engine.playing && stopsAtEnd.current && t >= live.current.endMs) {
                engine.pause();
                engine.seek(live.current.startMs / 1000);
            }
            return engine.now() * 1000;
        };
        let frame = 0;
        const tick = () => {
            const t = update();
            setPlaying(engine.playing);
            if (engine.playing) {
                setMs(t);
                setView(v => t >= v.from && t <= v.from + v.length ? v : clampView(t, v.length));
            } else setMs(before => Math.abs(before - t) < 1 ? before : t);
            frame = requestAnimationFrame(tick);
        };
        frame = requestAnimationFrame(tick);
        // Drawing stops while Discord is minimized, but the clip still has to end where it ends
        const hidden = setInterval(() => document.hidden && update(), 100);
        return () => {
            cancelAnimationFrame(frame);
            clearInterval(hidden);
        };
    }, [engine, sources, volumes, otherSounds, self]);

    useEffect(() => {
        const element = canvas.current;
        if (!element || !peaks || !width) return;
        const scale = window.devicePixelRatio || 1;
        element.width = width * scale;
        element.height = HEIGHT_PX * scale;
        const context = element.getContext("2d")!;
        context.scale(scale, scale);
        const style = getComputedStyle(element);
        const inside = style.getPropertyValue("color"), outside = style.getPropertyValue("outline-color");
        for (let x = 0; x < width; x += BAR_PX) {
            const from = view.from + x / width * view.length;
            const to = from + BAR_PX / width * view.length;
            let peak = 0;
            for (let i = Math.floor(from / PEAK_MS); i <= Math.floor(to / PEAK_MS); i++) peak = Math.max(peak, peaks[i] ?? 0);
            const height = Math.max(2, peak / 255 * (HEIGHT_PX - 12));
            const isKept = to > startMs && from < endMs;
            context.fillStyle = isKept ? inside : outside;
            context.globalAlpha = isKept ? 0.9 : 0.35;
            context.fillRect(x, (HEIGHT_PX - height) / 2, BAR_PX - 1, height);
        }
    }, [peaks, width, view, startMs, endMs]);

    const timeAt = (e: { clientX: number; }) => {
        const rect = root.current!.getBoundingClientRect();
        return clamp(view.from + (e.clientX - rect.left) / rect.width * view.length, 0, durationMs);
    };
    const moveStart = (t: number) => onStart(clamp(t, 0, Math.max(0, live.current.endMs - MIN_CLIP_MS)));
    const moveEnd = (t: number) => onEnd(clamp(t, Math.min(durationMs, live.current.startMs + MIN_CLIP_MS), durationMs));

    // React adds its wheel listeners as passive ones, which cannot keep the window from scrolling
    const onWheel = useRef((_: WheelEvent) => { });
    onWheel.current = e => {
        e.preventDefault();
        if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) setView(v => clampView(v.from + Math.sign(e.deltaX || e.deltaY) * v.length / 10, v.length));
        else zoom(e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP, timeAt(e));
    };
    useEffect(() => {
        const element = root.current!;
        const listener = (e: WheelEvent) => onWheel.current(e);
        element.addEventListener("wheel", listener, { passive: false });
        return () => element.removeEventListener("wheel", listener);
    }, []);

    const toggle = () => {
        if (engine.playing) engine.pause();
        else {
            stopsAtEnd.current = engine.now() * 1000 < endMs - 50;
            engine.play();
        }
        setPlaying(engine.playing);
    };

    // Follows the pointer wherever it goes until it is let go
    const drag = (onMove: (t: number) => void, onDone = () => { }) => {
        stopDrag.current();
        const move = (e: globalThis.PointerEvent) => onMove(timeAt(e));
        const done = () => {
            stopDrag.current();
            onDone();
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", done);
        window.addEventListener("pointercancel", done);
        stopDrag.current = () => {
            stopDrag.current = () => { };
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", done);
            window.removeEventListener("pointercancel", done);
        };
    };

    const handle = (kind: "start" | "end") => {
        const value = kind === "start" ? startMs : endMs;
        const move = kind === "start" ? moveStart : moveEnd;
        const release = () => seek(kind === "start" ? live.current.startMs : Math.max(live.current.startMs, live.current.endMs - END_PREVIEW_MS));
        return isShown(value) && (
            <div
                className={cl("trim-handle", `trim-${kind}`)}
                style={{ left: `${position(value)}%` }}
                role="slider"
                tabIndex={0}
                aria-label={kind === "start" ? "Start of the clip" : "End of the clip"}
                aria-valuemin={0}
                aria-valuemax={Math.round(durationMs / 1000)}
                aria-valuenow={Math.round(value / 1000)}
                aria-valuetext={formatExact(value)}
                onPointerDown={e => {
                    e.stopPropagation();
                    engine.pause();
                    drag(move, release);
                }}
                onKeyDown={(e: KeyboardEvent) => {
                    const step = e.shiftKey ? 100 : 1000;
                    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                    e.preventDefault();
                    e.stopPropagation();
                    move(value + (e.key === "ArrowLeft" ? -step : step));
                }}
            />
        );
    };

    const moments = useMemo(() => markedMoments(meta), [meta]);
    const cutAround = (t: number) => {
        engine.pause();
        const second = Math.round(t / 1000) * 1000;
        const start = Math.max(0, second - MOMENT_BEFORE_MS);
        const end = Math.min(durationMs, second + MOMENT_AFTER_MS);
        onStart(start);
        onEnd(end);
        live.current = { startMs: start, endMs: end };
        seek(start);
        setView(clampView(start - MOMENT_AFTER_MS, end - start + 2 * MOMENT_AFTER_MS));
    };

    const talking = lanes.filter(l => isInside(l.speaking, ms)).map(l => l.participant.name);
    const percent = (t: number) => clamp(position(t), 0, 100);

    return (
        <div
            className={cl("trim")}
            onKeyDown={e => {
                if (e.key !== " " || (e.target as HTMLElement).tagName === "BUTTON") return;
                e.preventDefault();
                toggle();
            }}
        >
            <div
                ref={root}
                className={cl("trim-wave")}
                style={{ height: HEIGHT_PX }}
                onPointerDown={(e: PointerEvent) => {
                    seek(timeAt(e));
                    drag(seek);
                }}
            >
                <canvas ref={canvas} className={cl("trim-canvas")} aria-hidden="true" />
                <div className={cl("trim-kept")} style={{ left: `${percent(startMs)}%`, right: `${100 - percent(endMs)}%` }} />
                {moments.filter(isShown).map(t => <div key={t} className={cl("trim-moment")} style={{ left: `${position(t)}%` }} />)}
                {isShown(ms) && <div className={cl("trim-playhead")} style={{ left: `${position(ms)}%` }} />}
                {handle("start")}
                {handle("end")}
            </div>
            <div className={cl("trim-scale")}>
                <span>{formatExact(view.from)}</span>
                <span className={cl("trim-talking")}>{!peaks ? "Drawing the sound…" : talking.length ? <>Talking: <b>{talking.join(", ")}</b></> : "Nobody is talking here"}</span>
                <span>{formatExact(view.from + view.length)}</span>
            </div>
            {moments.length > 0 && (
                <div className={cl("moments")}>
                    <span>Cut around</span>
                    {moments.map(t => (
                        <button key={t} type="button" className={cl("moment")} title="From 30 seconds before this moment to 5 seconds after it" onClick={() => cutAround(t)}>
                            <StarIcon size={12} /> {formatTime(t)}
                        </button>
                    ))}
                </div>
            )}
            <div className={cl("trim-controls")}>
                <button type="button" className={cl("play")} onClick={toggle} aria-label={playing ? "Pause" : "Play"}>
                    {playing ? <PauseIcon size={20} /> : <PlayIcon size={20} />}
                </button>
                <span className={cl("time", "trim-time")}>{formatExact(ms, true)}</span>
                <Button size="small" variant="secondary" disabled={ms > endMs - MIN_CLIP_MS} onClick={() => moveStart(ms)}>Start Here</Button>
                <Button size="small" variant="secondary" disabled={ms < startMs + MIN_CLIP_MS} onClick={() => moveEnd(ms)}>End Here</Button>
                <span className={cl("trim-zoom")}>
                    <button type="button" aria-label="Zoom out" title="Zoom out" disabled={view.length >= durationMs} onClick={() => zoom(1 / ZOOM_STEP)}><MinusIcon size={16} /></button>
                    <button type="button" aria-label="Zoom in" title="Zoom in" disabled={view.length <= MIN_VIEW_MS} onClick={() => zoom(ZOOM_STEP)}><PlusIcon size={16} /></button>
                </span>
            </div>
        </div>
    );
}
