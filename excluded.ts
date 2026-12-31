/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Settings, useSettings } from "@api/Settings";
import { showToast } from "@webpack/common";

// People whose voice is never recorded, as user ids in a hidden setting

const store = () => Settings.plugins.VoiceTimeMachine as { excludedUsers?: string; };

export const parseExcluded = (list = "") => list.split(",").filter(Boolean);
export const isExcluded = (userId: string) => parseExcluded(store().excludedUsers).includes(userId);

// For menus, which stay open after a click
export function useExcluded(userId: string) {
    useSettings(["plugins.VoiceTimeMachine.excludedUsers"]);
    return isExcluded(userId);
}

export function setExcluded(userId: string, name: string, isOn: boolean) {
    const others = parseExcluded(store().excludedUsers).filter(id => id !== userId);
    store().excludedUsers = (isOn ? [...others, userId] : others).join(",");
    showToast({ text: isOn ? `${name} is not recorded anymore, and is removed from what was not saved yet` : `${name} is recorded again`, variant: "success" });
}
