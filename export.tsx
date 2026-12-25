/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { classNameFactory } from "@utils/css";
import { ModalCloseButton, ModalContent, ModalHeader, ModalRoot, ModalSize, openModal } from "@utils/modal";
import { showToast, useEffect, useMemo, useRef, UserStore, useState } from "@webpack/common";

import { Native } from "./ipc";
import { openSendPicker, sendToVoiceChat } from "./send";
import { formatTime, Lane } from "./timeline";
import type { ReplayMeta } from "./types";
import { exportVideo } from "./video";

const cl = classNameFactory("vc-vr-");
const MB = 1024 * 1024;
// Discord's upload limits by Nitro tier (none, Classic, Nitro, Basic)
const UPLOAD_LIMITS_MB: Record<number, number> = { 0: 10, 1: 50, 2: 500, 3: 50 };
// Stay a little under the limit, Discord counts the whole request
const BUDGET_SHARE = 0.95;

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
    | { kind: "done"; file: File; url: string; audioBitrate: number; savedPath: string | null; }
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
    const [phase, setPhase] = useState<Phase>({ kind: "idle" });
    const abort = useRef<AbortController | null>(null);

    const limitMb = UPLOAD_LIMITS_MB[UserStore.getCurrentUser()?.premiumType ?? 0] ?? 10;
    const voiceChannelIds = useMemo(() => [...new Set((meta.rooms ?? []).map(r => r.channelId).filter(Boolean))], [meta]);
    const lastRoom = meta.rooms?.[meta.rooms.length - 1];

    const startMs = parseTime(from);
    const endMs = parseTime(to);
    const rangeValid = startMs != null && endMs != null && endMs - startMs >= 1000 && endMs <= meta.durationMs + 999;

    // Closing the dialog stops a running export
    useEffect(() => () => abort.current?.abort(), []);
    const previewUrl = phase.kind === "done" ? phase.url : null;
    useEffect(() => () => { if (previewUrl) URL.revokeObjectURL(previewUrl); }, [previewUrl]);

    const create = async () => {
        if (!rangeValid) return;
        const controller = new AbortController();
        abort.current = controller;
        setPhase({ kind: "working", stage: "Starting", fraction: 0 });

        try {
            const result = await exportVideo({
                ...request,
                startMs: startMs!,
                endMs: Math.min(endMs!, meta.durationMs),
                budgetBytes: limitMb * MB * BUDGET_SHARE,
                signal: controller.signal,
                onProgress: (stage, fraction) => setPhase({ kind: "working", stage, fraction })
            });
            const file = new File([result.blob], `${meta.id}.webm`, { type: "video/webm" });
            setPhase({ kind: "done", file, url: URL.createObjectURL(result.blob), audioBitrate: result.audioBitrate, savedPath: null });
        } catch (e) {
            if (controller.signal.aborted) setPhase({ kind: "idle" });
            else setPhase({ kind: "error", message: e instanceof Error ? e.message : String(e) });
        }
    };

    const save = async () => {
        if (phase.kind !== "done") return;
        const path = await Native.saveVideo(meta.id, new Uint8Array(await phase.file.arrayBuffer()));
        setPhase({ ...phase, savedPath: path });
        showToast({ text: "Video saved next to the replay", variant: "success" });
    };

    return (
        <ModalRoot {...modalProps} size={ModalSize.MEDIUM} className={cl("export")}>
            <ModalHeader className={cl("header")}>
                <h1 className={cl("title")}>Export Video</h1>
                <ModalCloseButton onClick={modalProps.onClose} />
            </ModalHeader>
            <ModalContent className={cl("export-content")}>
                {(phase.kind === "idle" || phase.kind === "error") && (
                    <>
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
                        <ul className={cl("export-notes")}>
                            <li>Sized to fit your {limitMb} MB Discord upload limit. Audio quality adapts to the length.</li>
                            <li>Shows who is talking, joining and leaving, with the real time of every moment.</li>
                            <li>Uses the volumes you set in the viewer.</li>
                        </ul>
                        {!rangeValid && <div className={cl("export-error")}>Enter a range of at least one second inside 0:00 – {formatTime(meta.durationMs)}.</div>}
                        {phase.kind === "error" && <div className={cl("export-error")}>{phase.message}</div>}
                        <div className={cl("export-actions")}>
                            <Button variant="secondary" onClick={modalProps.onClose}>Cancel</Button>
                            <Button disabled={!rangeValid} onClick={create}>Create Video</Button>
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

                {phase.kind === "done" && (
                    <>
                        <video className={cl("export-preview")} src={phase.url} controls />
                        <div className={cl("export-stage")}>
                            {(phase.file.size / MB).toFixed(1)} MB · audio {Math.round(phase.audioBitrate / 1000)} kbps
                            {phase.savedPath && <> · saved</>}
                        </div>
                        <div className={cl("export-actions")}>
                            {phase.savedPath
                                ? <Button variant="secondary" onClick={() => Native.showVideo(meta.id)}>Show File</Button>
                                : <Button variant="secondary" onClick={save}>Save File</Button>}
                            {lastRoom?.channelId && (
                                <Button
                                    variant="secondary"
                                    onClick={() => {
                                        if (!sendToVoiceChat(phase.file, lastRoom.channelId)) showToast({ text: "You cannot send files in that voice channel's chat", variant: "critical" });
                                    }}
                                >
                                    Send to {lastRoom.channelName}
                                </Button>
                            )}
                            <Button onClick={() => openSendPicker(phase.file, voiceChannelIds)}>Send to…</Button>
                        </div>
                    </>
                )}
            </ModalContent>
        </ModalRoot>
    );
}

const SafeExportModal = ErrorBoundary.wrap(ExportModal, { noop: false });

export function openExportModal(request: ExportRequest) {
    openModal(props => <SafeExportModal modalProps={props} request={request} />);
}
