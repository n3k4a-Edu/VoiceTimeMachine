/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Native } from "./ipc";

const playing = new Set<unknown>();

// Whatever the plugin plays comes out of Discord, so the recorder leaves it out until the last of it has stopped
export function setPlayback(owner: unknown, isPlaying: boolean) {
    const before = playing.size > 0;
    if (isPlaying) playing.add(owner);
    else playing.delete(owner);
    if (playing.size > 0 !== before) Native.setViewerPlayback(!before);
}
