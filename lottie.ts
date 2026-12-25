/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { findByPropsLazy } from "@webpack";

interface LottieAnimation {
    totalFrames: number;
    frameRate: number;
    goToAndStop(frame: number, isFrame: boolean): void;
    destroy(): void;
}

interface LottieParams {
    animationData: unknown;
    renderer: "svg" | "canvas";
    loop?: boolean;
    autoplay?: boolean;
    container?: Element;
    rendererSettings?: { context?: CanvasRenderingContext2D; clearCanvas?: boolean; preserveAspectRatio?: string; };
}

// The lottie-web library Discord draws its own animated stickers with
const lottie = findByPropsLazy("loadAnimation") as { loadAnimation(params: LottieParams): LottieAnimation; };

export function loadLottie(params: LottieParams) {
    try {
        return lottie.loadAnimation(params);
    } catch {
        return null;
    }
}

// Draws a Lottie sticker into a canvas one frame at a time, for pictures and for the video export
export function lottieFrames(json: string, size: number) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const context = canvas.getContext("2d")!;
    let data: unknown;
    try {
        data = JSON.parse(json);
    } catch {
        return null;
    }
    const animation = loadLottie({ animationData: data, renderer: "canvas", loop: false, autoplay: false, rendererSettings: { context, clearCanvas: true, preserveAspectRatio: "xMidYMid meet" } });
    if (!animation) return null;
    return {
        canvas,
        durationMs: animation.totalFrames / animation.frameRate * 1000,
        draw(ms: number) {
            context.clearRect(0, 0, size, size);
            animation.goToAndStop(Math.floor(ms / 1000 * animation.frameRate) % Math.max(1, Math.floor(animation.totalFrames)), true);
        },
        destroy: () => animation.destroy()
    };
}
