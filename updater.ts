/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Main process only. Vencord updates itself but not userplugins, so the plugin looks for its own releases

import { execFile as execFileCallback } from "child_process";
import { existsSync } from "fs";
import { readdir } from "fs/promises";
import { join } from "path";
import { promisify } from "util";

import type { UpdateInfo } from "./types";

const VERSION = "1.1.0";
const REPO = "n3k4a-Edu/VoiceTimeMachine";
export const RELEASES_URL = `https://github.com/${REPO}/releases/latest`;

const execFile = promisify(execFileCallback);
const VENCORD_DIR = join(__dirname, "..");

function isNewer(version: string) {
    const parse = (v: string) => v.split(".").map(Number);
    const latest = parse(version);
    const current = parse(VERSION);
    const at = latest.findIndex((part, i) => part !== (current[i] ?? 0));
    return at !== -1 && latest[at] > (current[at] ?? 0);
}

// The folder this plugin was cloned into. Missing when it was downloaded as a ZIP or added by another installer
async function findCheckout() {
    const userplugins = join(VENCORD_DIR, "src", "userplugins");
    const names = await readdir(userplugins).catch(() => [] as string[]);
    return names.map(name => join(userplugins, name)).find(dir => existsSync(join(dir, ".git")) && existsSync(join(dir, "voice_capture.node")));
}

export async function findUpdate(): Promise<UpdateInfo | null> {
    const response = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { accept: "application/vnd.github+json" } });
    if (!response.ok) return null;
    const { tag_name } = await response.json() as { tag_name: string; };
    const version = tag_name.replace(/^v/, "");
    if (!/^\d+(\.\d+)*$/.test(version) || !isNewer(version)) return null;
    return { version, canInstall: await findCheckout() != null };
}

export async function pullAndBuild() {
    const checkout = await findCheckout();
    if (!checkout) throw new Error("The plugin's folder is not a git clone.");
    await execFile("git", ["pull", "--ff-only"], { cwd: checkout });
    const { stderr } = await execFile("node", ["scripts/build/build.mjs", ...IS_DEV ? ["--dev"] : []], { cwd: VENCORD_DIR });
    if (stderr.includes("Build failed")) throw new Error("Vencord could not be built with the new version.");
}
