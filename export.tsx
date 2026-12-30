/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { classNameFactory } from "@utils/css";
import { ModalCloseButton, ModalContent, ModalHeader, ModalRoot, ModalSize, openModal } from "@utils/modal";
import { showToast, useEffect, useMemo, useRef, UserStore, useState } from "@webpack/common";

import { Native } from "./ipc";
import { setPlayback } from "./playback";
import { openSendPicker, sendToVoiceChat } from "./send";
import { formatExact, formatTime, Lane } from "./timeline";
import { MIN_CLIP_MS, Trimmer } from "./trimmer";
import type { ReplayMeta } from "./types";
import { exportSound, exportVideo, soundBitrate, VideoQuality } from "./video";

const cl = classNameFactory("vc-vr-");
const MB = 1024 * 1024;
// Discord's upload limits by Nitro tier (none, Classic, Nitro, Basic)
const UPLOAD_LIMITS_MB: Record<number, number> = { 0: 10, 1: 50, 2: 500, 3: 50 };
// Stay a little under the limit, Discord counts the whole request
const BUDGET_SHARE = 0.95;

type Format = "Video" | "Sound only";
const FORMATS: Format[] = ["Video", "Sound only"];

const QUALITY_KEY = "VoiceTimeMachine_exportQuality";

interface QualityChoice {
    height: VideoQuality["height"];
    fps: number;
    audio: number | null;
}

const PRESETS: { label: string; hint: string; choice: QualityChoice; }[] = [
    { label: "Light", hint: "480p, smallest file", choice: { height: 480, fps: 10, audio: null } },
    { label: "Standard", hint: "720p, sharp and small", choice: { height: 720, fps: 10, audio: null } },
    { label: "High", hint: "1080p, smoother, clearer audio", choice: { height: 1080, fps: 20, audio: 96_000 } },
    { label: "Best", hint: "1080p, 30 fps, best audio", choice: { height: 1080, fps: 30, audio: 128_000 } }
];
const RESOLUTIONS: QualityChoice["height"][] = [480, 720, 1080];
const SMOOTHNESS = [10, 20, 30];
const AUDIO = [null, 32_000, 64_000, 96_000, 128_000];
// Low enough that text and gradients stay clean at every resolution; the resolution is what makes files smaller
const QUANTIZER = 20;
// What a room usually costs per second at that quality, only for the size estimate
const TYPICAL_VIDEO_BITRATE: Record<number, number> = { 480: 30_000, 720: 60_000, 1080: 120_000 };

const toQuality = ({ height, fps, audio }: QualityChoice): VideoQuality => ({ height, fps, quantizer: QUANTIZER, audioBitrate: audio });
const sameChoice = (a: QualityChoice, b: QualityChoice) => a.height === b.height && a.fps === b.fps && a.audio === b.audio;

function Choices<T>({ label, options, value, render, onChange }: { label: string; options: T[]; value: T | null; render(option: T): string; onChange(option: T): void; }) {
    return (
        <div className={cl("choice-row")}>
            <span className={cl("choice-label")}>{label}</span>
            <div className={cl("choices")} role="radiogroup" aria-label={label}>
                {options.map(option => (
                    <button
                        key={render(option)}
                        type="button"
                        role="radio"
                        aria-checked={option === value}
                        className={cl("choice", option === value && "choice-on")}
                        onClick={() => onChange(option)}
                    >
                        {render(option)}
                    </button>
                ))}
            </div>
        </div>
    );
}

export interface ExportRequest {
    meta: ReplayMeta;
    mix: Int16Array;
    you: Int16Array | null;
    lanes: Lane[];
    volumes: Record<string, number>;
    otherSounds: number;
    // Length of each soundboard sound by id, for how long it is audible
    soundDurations: Record<string, number>;
}

type Phase =
    | { kind: "idle"; }
    | { kind: "working"; stage: string; fraction: number; }
    | { kind: "done"; file: File; url: string; audioBitrate: number; quality: QualityChoice; clip: string; isSound: boolean; savedPath: string | null; }
    | { kind: "error"; message: string; };

// Accepts "m:ss", "h:mm:ss" or plain seconds
function parseTime(value: string) {
    const parts = value.trim().split(":").map(Number);
    if (!parts.length || parts.some(n => !Number.isFinite(n) || n < 0)) return null;
    return parts.reduce((total, n) => total * 60 + n, 0) * 1000;
}

function ExportModal({ modalProps, request }: { modalProps: any; request: ExportRequest; }) {
    const { meta } = request;
    const [from, setFrom] = useState("0:00");
    const [to, setTo] = useState(formatTime(meta.durationMs));
    const [format, setFormat] = useState<Format>("Video");
    const isSound = format === "Sound only";
    const [phase, setPhase] = useState<Phase>({ kind: "idle" });
    const [choice, setChoice] = useState<QualityChoice>(PRESETS[1].choice);
    const abort = useRef<AbortController | null>(null);

    // The last quality used is remembered for next time
    useEffect(() => {
        DataStore.get<QualityChoice>(QUALITY_KEY).then(saved => {
            if (saved && RESOLUTIONS.includes(saved.height) && SMOOTHNESS.includes(saved.fps) && AUDIO.includes(saved.audio)) setChoice(saved);
        });
    }, []);
    const pickChoice = (next: QualityChoice) => {
        setChoice(next);
        DataStore.set(QUALITY_KEY, next);
    };
    const preset = PRESETS.find(p => sameChoice(p.choice, choice));

    const limitMb = UPLOAD_LIMITS_MB[UserStore.getCurrentUser()?.premiumType ?? 0] ?? 10;
    const voiceChannelIds = useMemo(() => [...new Set((meta.rooms ?? []).map(r => r.channelId).filter(Boolean))], [meta]);
    const lastRoom = meta.rooms?.[meta.rooms.length - 1];

    const startMs = parseTime(from);
    const endMs = parseTime(to);
    const rangeValid = startMs != null && endMs != null && endMs - startMs >= MIN_CLIP_MS && endMs <= meta.durationMs + 999;

    // Video is kept at one quality, so its size follows how much happens on screen; more fps adds frames while people talk
    const seconds = rangeValid ? (Math.min(endMs!, meta.durationMs) - startMs!) / 1000 : 0;
    const quality = toQuality(choice);
    const typicalMb = seconds * ((isSound ? 0 : TYPICAL_VIDEO_BITRATE[choice.height] * (1 + (choice.fps - 10) / 40)) + (quality.audioBitrate ?? (isSound && seconds ? soundBitrate(limitMb * MB * BUDGET_SHARE, seconds * 1000) : 64_000))) / 8 / MB;
    const audioMb = quality.audioBitrate ? seconds * quality.audioBitrate / 8 / MB : 0;

    // Closing the dialog stops a running export
    useEffect(() => () => abort.current?.abort(), []);
    const previewOwner = abort;
    const previewUrl = phase.kind === "done" ? phase.url : null;
    useEffect(() => () => {
        if (!previewUrl) return;
        URL.revokeObjectURL(previewUrl);
        setPlayback(previewOwner, false);
    }, [previewUrl]);

    const create = async () => {
        if (!rangeValid) return;
        const controller = new AbortController();
        abort.current = controller;
        setPhase({ kind: "working", stage: "Starting", fraction: 0 });

        try {
            const result = await (isSound ? exportSound : exportVideo)({
                ...request,
                startMs: startMs!,
                endMs: Math.min(endMs!, meta.durationMs),
                budgetBytes: limitMb * MB * BUDGET_SHARE,
                quality,
                signal: controller.signal,
                onProgress: (stage, fraction) => setPhase({ kind: "working", stage, fraction })
            });
            // Ids can start with their day folder, which a file name can't hold
            const isWhole = startMs === 0 && endMs! >= Math.floor(meta.durationMs / 1000) * 1000;
            const clip = isWhole ? "" : `${formatExact(startMs!)} to ${formatExact(endMs!)}`.replaceAll(":", "-");
            const file = new File([result.blob], `${meta.id.split("/").pop()}${clip && ` [${clip}]`}.${isSound ? "ogg" : "webm"}`, { type: result.blob.type });
            setPhase({ kind: "done", file, url: URL.createObjectURL(result.blob), audioBitrate: result.audioBitrate, quality: choice, clip, isSound, savedPath: null });
        } catch (e) {
            if (controller.signal.aborted) setPhase({ kind: "idle" });
            else setPhase({ kind: "error", message: e instanceof Error ? e.message : String(e) });
        }
    };

    const save = async () => {
        if (phase.kind !== "done") return;
        try {
            const path = await Native.saveExport(meta.id, phase.clip, phase.isSound, new Uint8Array(await phase.file.arrayBuffer()));
            setPhase({ ...phase, savedPath: path });
            showToast({ text: "Saved next to the replay", variant: "success" });
        } catch (e) {
            showToast({ text: `It could not be saved: ${e instanceof Error ? e.message : e}`, variant: "critical" });
        }
    };

    return (
        <ModalRoot {...modalProps} size={ModalSize.MEDIUM} className={cl("export")}>
            <ModalHeader className={cl("header")}>
                <h1 className={cl("title")}>Export</h1>
                <ModalCloseButton onClick={modalProps.onClose} />
            </ModalHeader>
            <ModalContent className={cl("export-content")}>
                {(phase.kind === "idle" || phase.kind === "error") && (
                    <>
                        <Trimmer
                            {...request}
                            startMs={Math.min(startMs ?? 0, meta.durationMs)}
                            endMs={Math.min(endMs ?? meta.durationMs, meta.durationMs)}
                            onStart={ms => setFrom(formatExact(ms))}
                            onEnd={ms => setTo(formatExact(ms))}
                        />
                        <div className={cl("export-range")}>
                            <label className={cl("export-field")}>
                                <span>From</span>
                                <input className={cl("search-input")} value={from} onChange={e => setFrom(e.target.value)} aria-label="Start time" />
                            </label>
                            <label className={cl("export-field")}>
                                <span>To</span>
                                <input className={cl("search-input")} value={to} onChange={e => setTo(e.target.value)} aria-label="End time" />
                            </label>
                        </div>
                        <div className={cl("quality")}>
                            <Choices<Format> label="Make a" options={FORMATS} value={format} render={f => f} onChange={setFormat} />
                            {!isSound && <>
                                <Choices label="Quality" options={PRESETS} value={preset ?? null} render={p => p.label} onChange={p => pickChoice(p.choice)} />
                                <div className={cl("quality-hint")}>{preset ? preset.hint : "Custom"}</div>
                                <Choices label="Resolution" options={RESOLUTIONS} value={choice.height} render={h => `${h}p`} onChange={height => pickChoice({ ...choice, height })} />
                                <Choices label="Smoothness" options={SMOOTHNESS} value={choice.fps} render={fps => `${fps} fps`} onChange={fps => pickChoice({ ...choice, fps })} />
                            </>}
                            <Choices label="Audio" options={AUDIO} value={choice.audio} render={a => a ? `${a / 1000} kbps` : "Auto"} onChange={audio => pickChoice({ ...choice, audio })} />
                            {rangeValid && (
                                <div className={cl("quality-estimate")}>
                                    Usually about {typicalMb < 1 ? typicalMb.toFixed(1) : Math.round(typicalMb)} MB.{!isSound && " Quiet moments take almost no space; lots of talking, chat pictures or crowds make it bigger."}
                                    {audioMb > limitMb * BUDGET_SHARE
                                        ? <b className={cl("quality-warning")}> The audio alone is over your {limitMb} MB upload limit, so you can save it but not send it.</b>
                                        : typicalMb > limitMb * BUDGET_SHARE && <span className={cl("quality-warning")}> It may go over your {limitMb} MB upload limit; you can still save it.</span>}
                                </div>
                            )}
                        </div>
                        <ul className={cl("export-notes")}>
                            <li>{choice.audio ? `Audio at ${choice.audio / 1000} kbps.` : `Auto audio picks the best quality that fits your ${limitMb} MB upload limit.`}</li>
                            <li>{isSound ? "An Ogg file with no picture, which plays in Discord and most players." : "Shows who is talking, joining and leaving, with the real time of every moment."}</li>
                            <li>Uses the volumes you set in the viewer.</li>
                        </ul>
                        {!rangeValid && <div className={cl("export-error")}>Enter a range of at least one second inside 0:00 – {formatTime(meta.durationMs)}.</div>}
                        {phase.kind === "error" && <div className={cl("export-error")}>{phase.message}</div>}
                        <div className={cl("export-actions")}>
                            <Button variant="secondary" onClick={modalProps.onClose}>Cancel</Button>
                            <Button disabled={!rangeValid} onClick={create}>{isSound ? "Create Sound File" : "Create Video"}</Button>
                        </div>
                    </>
                )}

                {phase.kind === "working" && (
                    <>
                        <div className={cl("export-stage")}>{phase.stage}… {Math.round(phase.fraction * 100)}%</div>
                        <div className={cl("export-progress")} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(phase.fraction * 100)}>
                            <div className={cl("export-progress-fill")} style={{ width: `${phase.fraction * 100}%` }} />
                        </div>
                        <div className={cl("export-actions")}>
                            <Button variant="secondary" onClick={() => abort.current?.abort()}>Cancel</Button>
                        </div>
                    </>
                )}

                {phase.kind === "done" && (() => {
                    const Preview = phase.isSound ? "audio" : "video";
                    const tooBig = phase.file.size > limitMb * MB * BUDGET_SHARE;
                    return <>
                        <Preview className={cl("export-preview")} src={phase.url} controls onPlay={() => setPlayback(previewOwner, true)} onPause={() => setPlayback(previewOwner, false)} onEnded={() => setPlayback(previewOwner, false)} />
                        <div className={cl("export-stage")}>
                            {!phase.isSound && `${phase.quality.height}p · ${phase.quality.fps} fps · `}{(phase.file.size / MB).toFixed(1)} MB · audio {Math.round(phase.audioBitrate / 1000)} kbps
                            {phase.savedPath && <> · saved</>}
                        </div>
                        {tooBig && (
                            <div className={cl("export-error")}>
                                This is over your {limitMb} MB upload limit, so Discord won't send it. Save the file, or go back and pick a lower quality or a shorter part.
                            </div>
                        )}
                        <div className={cl("export-actions")}>
                            {phase.savedPath
                                ? <Button variant="secondary" onClick={() => Native.showExport()}>Show File</Button>
                                : <Button variant="secondary" onClick={save}>Save File</Button>}
                            <Button variant="secondary" onClick={() => setPhase({ kind: "idle" })}>Change Quality</Button>
                            {lastRoom?.channelId && (
                                <Button
                                    variant="secondary"
                                    disabled={tooBig}
                                    onClick={() => {
                                        if (!sendToVoiceChat(phase.file, lastRoom.channelId)) showToast({ text: "You cannot send files in that voice channel's chat", variant: "critical" });
                                    }}
                                >
                                    Send to {lastRoom.channelName}
                                </Button>
                            )}
                            <Button disabled={tooBig} onClick={() => openSendPicker(phase.file, voiceChannelIds)}>Send to…</Button>
                        </div>
                    </>;
                })()}
            </ModalContent>
        </ModalRoot>
    );
}

const SafeExportModal = ErrorBoundary.wrap(ExportModal, { noop: false });

export function openExportModal(request: ExportRequest) {
    openModal(props => <SafeExportModal modalProps={props} request={request} />);
}
