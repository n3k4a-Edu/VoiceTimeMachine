/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { GuildMemberStore, useEffect, UserStore, UserUtils, useStateFromStores } from "@webpack/common";

import type { Participant } from "./types";

export interface LiveIdentity {
    name: string;
    username: string;
    avatar: string | null;
    // The name saved with the replay, when the person goes by something else today
    renamedFrom: string | null;
}

// Looks the person up by user id, which never changes, so renamed accounts and new avatars show as they are today.
// The copy saved with the replay is only a fallback for accounts Discord does not have cached
export function resolveIdentity(participant: Participant, guildId: string | null, avatarSize = 64): LiveIdentity {
    const user = UserStore.getUser(participant.id);
    if (!user) return { name: participant.name, username: participant.username, avatar: participant.avatar, renamedFrom: null };

    // Discord only caches members of servers it has loaded. Without the member its server nickname is unknown,
    // so keep the saved name rather than showing the username and calling that a rename
    const member = guildId ? GuildMemberStore.getMember(guildId, participant.id) : null;
    const name = guildId && !member ? participant.name : member?.nick || user.globalName || user.username;

    return {
        name,
        username: user.username,
        avatar: user.getAvatarURL(guildId ?? undefined, avatarSize, false),
        renamedFrom: name !== participant.name && participant.name !== "Unknown user" ? participant.name : null
    };
}

// Subscribes to the stores so the lane updates when Discord loads the account, then resolves it like the video export does
export function useLiveIdentity(participant: Participant, guildId: string | null): LiveIdentity {
    useStateFromStores([UserStore], () => UserStore.getUser(participant.id));
    useStateFromStores([GuildMemberStore], () => guildId ? GuildMemberStore.getMember(guildId, participant.id) : null);

    useEffect(() => {
        // Not cached when you share no server with them anymore, so ask the API. The store update re-renders this
        if (!UserStore.getUser(participant.id) && /^\d{15,}$/.test(participant.id)) UserUtils.getUser(participant.id).catch(() => { });
    }, [participant.id]);

    return resolveIdentity(participant, guildId);
}
