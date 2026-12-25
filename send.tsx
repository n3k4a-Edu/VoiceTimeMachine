/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ErrorBoundary from "@components/ErrorBoundary";
import { classNameFactory } from "@utils/css";
import { closeAllModals, ModalCloseButton, ModalContent, ModalHeader, ModalRoot, ModalSize, openModal } from "@utils/modal";
import type { Channel } from "@vencord/discord-types";
import { DraftType } from "@vencord/discord-types/enums";
import { ChannelRouter, ChannelStore, GuildChannelStore, GuildStore, IconUtils, PermissionsBits, PermissionStore, SelectedChannelStore, UploadHandler, UserStore, useMemo, useState } from "@webpack/common";

const cl = classNameFactory("vc-vr-");
const MAX_SEARCH_RESULTS = 40;
const RECENT_PRIVATE = 25;

interface Target {
    channel: Channel;
    name: string;
    detail: string;
    icon: string | null;
}

const canSend = (channel: Channel) => channel.isPrivate()
    || (PermissionStore.can(PermissionsBits.SEND_MESSAGES, channel) && PermissionStore.can(PermissionsBits.ATTACH_FILES, channel));

function describe(channel: Channel, detail?: string): Target {
    if (channel.isDM()) {
        const user = UserStore.getUser(channel.recipients[0]);
        return { channel, name: user?.globalName || user?.username || "Direct message", detail: detail ?? "Direct message", icon: user?.getAvatarURL(undefined, 32, false) ?? null };
    }
    if (channel.isPrivate()) {
        const name = channel.name || channel.recipients.map(id => UserStore.getUser(id)?.username).filter(Boolean).join(", ");
        return { channel, name: name || "Group", detail: detail ?? "Group", icon: IconUtils.getChannelIconURL({ id: channel.id, icon: channel.icon, size: 32 }) ?? null };
    }
    const guild = GuildStore.getGuild(channel.guild_id);
    const icon = guild?.icon ? IconUtils.getGuildIconURL({ id: guild.id, icon: guild.icon, size: 32, canAnimate: false }) ?? null : null;
    return { channel, name: channel.isGuildVoice() ? channel.name : `#${channel.name}`, detail: detail ?? guild?.name ?? "", icon };
}

function sendTo(channel: Channel, file: File) {
    closeAllModals();
    ChannelRouter.transitionToChannel(channel.id);
    // Discord's upload dialog lets you add a message and confirm before anything is sent
    setTimeout(() => UploadHandler.promptToUpload([file], channel, DraftType.ChannelMessage), 300);
}

function TargetRow({ target, onPick }: { target: Target; onPick(target: Target): void; }) {
    return (
        <button className={cl("target")} onClick={() => onPick(target)}>
            {target.icon
                ? <img className={cl("target-icon")} src={target.icon} alt="" />
                : <span className={cl("target-icon", "target-icon-fallback")} aria-hidden="true">{target.name.replace("#", "").charAt(0).toUpperCase()}</span>}
            <span className={cl("target-names")}>
                <span className={cl("target-name")}>{target.name}</span>
                <span className={cl("target-detail")}>{target.detail}</span>
            </span>
        </button>
    );
}

function SendPicker({ modalProps, file, voiceChannelIds }: { modalProps: any; file: File; voiceChannelIds: string[]; }) {
    const [query, setQuery] = useState("");
    const needle = query.trim().toLowerCase();

    const suggested = useMemo(() => {
        const seen = new Set<string>();
        const list: Target[] = [];
        const add = (channel: Channel | undefined, detail?: string) => {
            if (!channel || seen.has(channel.id) || !canSend(channel)) return;
            seen.add(channel.id);
            list.push(describe(channel, detail));
        };
        for (const id of voiceChannelIds) {
            const channel = ChannelStore.getChannel(id);
            if (channel) add(channel, `Voice chat · ${GuildStore.getGuild(channel.guild_id)?.name ?? "Call"}`);
        }
        const current = SelectedChannelStore.getChannelId();
        if (current) add(ChannelStore.getChannel(current), "Open right now");
        for (const channel of ChannelStore.getSortedPrivateChannels().slice(0, RECENT_PRIVATE)) add(channel);
        return list;
    }, [voiceChannelIds]);

    // Searching walks every server's channels, so it only runs once something is typed
    const results = useMemo(() => {
        if (!needle) return [];
        const matches = (t: Target) => t.name.toLowerCase().includes(needle) || t.detail.toLowerCase().includes(needle);
        const found = ChannelStore.getSortedPrivateChannels().filter(canSend).map(c => describe(c)).filter(matches);

        for (const guild of Object.values(GuildStore.getGuilds())) {
            if (found.length >= MAX_SEARCH_RESULTS) break;
            const channels = GuildChannelStore.getChannels(guild.id);
            for (const { channel } of [...(channels?.SELECTABLE ?? []), ...(channels?.VOCAL ?? [])] as { channel: Channel; }[]) {
                if (!channel || !canSend(channel)) continue;
                const target = describe(channel);
                if (matches(target)) found.push(target);
                if (found.length >= MAX_SEARCH_RESULTS) break;
            }
        }
        return found;
    }, [needle]);

    const pick = (target: Target) => sendTo(target.channel, file);
    const list = needle ? results : suggested;

    return (
        <ModalRoot {...modalProps} size={ModalSize.SMALL} className={cl("send")}>
            <ModalHeader className={cl("header")}>
                <h1 className={cl("title")}>Send Video</h1>
                <ModalCloseButton onClick={modalProps.onClose} />
            </ModalHeader>
            <ModalContent className={cl("send-content")}>
                <input
                    className={cl("search-input")}
                    type="search"
                    autoFocus
                    placeholder="Search any channel, DM or group"
                    aria-label="Search any channel, DM or group"
                    value={query}
                    onChange={e => setQuery(e.target.value)}
                />
                <div className={cl("targets")}>
                    {!needle && <div className={cl("targets-title")}>Suggested</div>}
                    {list.map(target => <TargetRow key={target.channel.id} target={target} onPick={pick} />)}
                    {!list.length && <div className={cl("suggestion-empty")}>No channel you can send files to matches</div>}
                </div>
                <div className={cl("send-hint")}>Discord opens the chat with the video attached, so you can add a message and send it yourself.</div>
            </ModalContent>
        </ModalRoot>
    );
}

const SafeSendPicker = ErrorBoundary.wrap(SendPicker, { noop: false });

export function openSendPicker(file: File, voiceChannelIds: string[]) {
    openModal(props => <SafeSendPicker modalProps={props} file={file} voiceChannelIds={voiceChannelIds} />);
}

export function sendToVoiceChat(file: File, channelId: string) {
    const channel = ChannelStore.getChannel(channelId);
    if (!channel || !canSend(channel)) return false;
    sendTo(channel, file);
    return true;
}
