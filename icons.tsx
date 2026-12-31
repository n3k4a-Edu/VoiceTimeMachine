/*
 * VoiceTimeMachine, a Vencord plugin
 * Copyright (c) 2026 N3K4A
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { ReactNode, SVGProps } from "react";

// Shared with the video export, which draws them on a canvas
export const MIC_OFF_PATH = "M3.7 2.3a1 1 0 0 0-1.4 1.4l18 18a1 1 0 0 0 1.4-1.4l-4.12-4.12A7 7 0 0 0 19 11a1 1 0 1 0-2 0c0 .97-.25 1.88-.68 2.67l-1.5-1.5c.12-.37.18-.76.18-1.17V6a4 4 0 0 0-7.65-1.64L3.7 2.3ZM5 11a1 1 0 1 1 2 0 5 5 0 0 0 7.2 4.5l1.48 1.47A7 7 0 0 1 13 17.93V20h3a1 1 0 1 1 0 2H8a1 1 0 1 1 0-2h3v-2.07A7 7 0 0 1 5 11Zm3-.17 4.12 4.12A4 4 0 0 1 8 11v-.17Z";
export const DEAFEN_PATH = "M3.7 2.3a1 1 0 0 0-1.4 1.4l18 18a1 1 0 0 0 1.4-1.4L18.56 17.2c.28-.36.44-.8.44-1.2v-4a7 7 0 0 0-11.36-5.48L6.2 5.08A9 9 0 0 1 21 12v4a3 3 0 0 1-.6 1.8l-1.85-1.85-.05-.05L3.7 2.3ZM3 12c0-1.16.22-2.27.62-3.29l1.6 1.6A7 7 0 0 0 5 12h2a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6Z";
export const SCREEN_PATH = "M4 3a2 2 0 0 0-2 2v10c0 1.1.9 2 2 2h7v2H8a1 1 0 1 0 0 2h8a1 1 0 1 0 0-2h-3v-2h7a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2H4Z";
export const CHAT_PATH = "M12 2C6.48 2 2 5.92 2 10.75c0 2.54 1.25 4.83 3.24 6.43-.13 1.3-.6 2.6-1.48 3.67a.6.6 0 0 0 .53.98c2.13-.15 3.86-.93 5.07-1.8.84.2 1.72.3 2.64.3 5.52 0 10-3.92 10-8.75S17.52 2 12 2Z";
export const VOICE_CHANNEL_PATH = "M12 3a1 1 0 0 0-1.7-.7L6.6 6H4a2 2 0 0 0-2 2v8c0 1.1.9 2 2 2h2.6l3.7 3.7A1 1 0 0 0 12 21V3ZM15.1 20.75c-.58.14-1.1-.33-1.1-.92v-.03c0-.5.37-.92.85-1.05a7 7 0 0 0 0-13.5A1.11 1.11 0 0 1 14 4.2v-.03c0-.6.52-1.06 1.1-.92a9 9 0 0 1 0 17.5ZM15.16 16.51c-.57.28-1.16-.2-1.16-.83v-.14c0-.43.28-.8.63-1.02a3 3 0 0 0 0-5.04c-.35-.23-.63-.6-.63-1.02v-.14c0-.63.59-1.1 1.16-.83a5 5 0 0 1 0 9.02Z";

type IconProps = Omit<SVGProps<SVGSVGElement>, "color"> & { size?: number | string; color?: string; };

// Discord menus pass size as a token like "refresh_sm" and a color token, so only numeric sizes are used and color is ignored
function Icon({ size, color: _color, children, ...props }: IconProps & { children: ReactNode; }) {
    const px = typeof size === "number" ? size : 18;
    return (
        <svg width={px} height={px} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
            {children}
        </svg>
    );
}

export const PlayIcon = (props: IconProps) => <Icon {...props}><path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11.04-6.86a1 1 0 0 0 0-1.72L9.5 4.28A1 1 0 0 0 8 5.14Z" /></Icon>;

export const PauseIcon = (props: IconProps) => <Icon {...props}><path d="M6 4h4v16H6zM14 4h4v16h-4z" /></Icon>;

export const PlusIcon = (props: IconProps) => <Icon {...props}><path d="M12 3a1 1 0 0 1 1 1v7h7a1 1 0 1 1 0 2h-7v7a1 1 0 1 1-2 0v-7H4a1 1 0 1 1 0-2h7V4a1 1 0 0 1 1-1Z" /></Icon>;

export const MinusIcon = (props: IconProps) => <Icon {...props}><path d="M4 11h16a1 1 0 1 1 0 2H4a1 1 0 1 1 0-2Z" /></Icon>;

export const ReplayIcon = (props: IconProps) => <Icon {...props}><path d="M12 2a10 10 0 1 1-9.95 11h2.02A8 8 0 1 0 6.34 6.34L9 9H2V2l2.93 2.93A9.97 9.97 0 0 1 12 2Z" /></Icon>;

export const SaveIcon = (props: IconProps) => <Icon {...props}><path d="M12 3a1 1 0 0 1 1 1v9.59l3.3-3.3a1 1 0 1 1 1.4 1.42l-5 5a1 1 0 0 1-1.4 0l-5-5a1 1 0 1 1 1.4-1.42l3.3 3.3V4a1 1 0 0 1 1-1ZM4 18a1 1 0 0 1 1 1v1h14v-1a1 1 0 1 1 2 0v2a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1Z" /></Icon>;

export const ClockIcon = (props: IconProps) => <Icon {...props}><path d="M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20Zm0 2a8 8 0 1 0 0 16 8 8 0 0 0 0-16Zm0 2a1 1 0 0 1 1 1v4.59l2.7 2.7a1 1 0 0 1-1.4 1.42l-3-3A1 1 0 0 1 11 12V7a1 1 0 0 1 1-1Z" /></Icon>;

export const FolderIcon = (props: IconProps) => <Icon {...props}><path d="M3 6a2 2 0 0 1 2-2h4.17a2 2 0 0 1 1.42.59L12 6h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6Z" /></Icon>;

export const FileIcon = (props: IconProps) => <Icon {...props}><path d="M6 2h8l6 6v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm7 1.5V9h5.5L13 3.5ZM9 12v6l5-3-5-3Z" /></Icon>;

export const SettingsIcon = (props: IconProps) => <Icon {...props}><path d="M10.56 1.1c-.46.1-.8.47-.88.93l-.33 1.97c-.6.22-1.15.54-1.65.94l-1.88-.7a1 1 0 0 0-1.2.42L3.18 7.34a1 1 0 0 0 .22 1.27l1.55 1.27a7.4 7.4 0 0 0 0 1.9L3.4 13.07a1 1 0 0 0-.22 1.27l1.44 2.68a1 1 0 0 0 1.2.42l1.88-.7c.5.4 1.05.72 1.65.94l.33 1.97a1 1 0 0 0 .99.84h2.88a1 1 0 0 0 .99-.84l.33-1.97c.6-.22 1.15-.54 1.65-.94l1.88.7a1 1 0 0 0 1.2-.42l1.44-2.68a1 1 0 0 0-.22-1.27l-1.55-1.27a7.4 7.4 0 0 0 0-1.9l1.55-1.27a1 1 0 0 0 .22-1.27l-1.44-2.68a1 1 0 0 0-1.2-.42l-1.88.7a6.99 6.99 0 0 0-1.65-.94l-.33-1.97a1 1 0 0 0-.99-.84h-2.88l-.24.03ZM12 9a3 3 0 1 1 0 6 3 3 0 0 1 0-6Z" /></Icon>;

export const MicOffIcon = (props: IconProps) => <Icon {...props}><path d={MIC_OFF_PATH} /></Icon>;

export const DeafenIcon = (props: IconProps) => <Icon {...props}><path d={DEAFEN_PATH} /></Icon>;

export const VolumeIcon = (props: IconProps) => <Icon {...props}><path d="M12 3.5a1 1 0 0 0-1.65-.76L5.63 7H3a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h2.63l4.72 4.26A1 1 0 0 0 12 20.5v-17ZM15.1 7.05a1 1 0 0 1 1.4.2 7.98 7.98 0 0 1 0 9.5 1 1 0 1 1-1.6-1.2 5.98 5.98 0 0 0 0-7.1 1 1 0 0 1 .2-1.4Zm2.86-2.8a1 1 0 0 1 1.41.04 11.97 11.97 0 0 1 0 15.42 1 1 0 1 1-1.45-1.38 9.97 9.97 0 0 0 0-12.66 1 1 0 0 1 .04-1.42Z" /></Icon>;

export const VolumeOffIcon = (props: IconProps) => <Icon {...props}><path d="M12 3.5a1 1 0 0 0-1.65-.76L5.63 7H3a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h2.63l4.72 4.26A1 1 0 0 0 12 20.5v-17ZM16.3 8.3a1 1 0 0 1 1.4 0l1.8 1.79 1.8-1.8a1 1 0 1 1 1.4 1.42L20.92 11.5l1.8 1.8a1 1 0 0 1-1.42 1.4l-1.79-1.79-1.8 1.8a1 1 0 0 1-1.4-1.42l1.79-1.79-1.8-1.8a1 1 0 0 1 0-1.4Z" /></Icon>;

export const VoiceChannelIcon = (props: IconProps) => <Icon {...props}><path d={VOICE_CHANNEL_PATH} /></Icon>;

export const VideoIcon = (props: IconProps) => <Icon {...props}><path d="M4 5a3 3 0 0 0-3 3v8a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-1.38l3.55 2.37A1 1 0 0 0 22 16.15V7.85a1 1 0 0 0-1.45-.84L17 9.38V8a3 3 0 0 0-3-3H4Z" /></Icon>;

export const JoinIcon =(props: IconProps) => <Icon {...props}><path d="M12 4 4 14h5v6h6v-6h5l-8-10Z" /></Icon>;

export const LeaveIcon = (props: IconProps) => <Icon {...props}><path d="M12 20 4 10h5V4h6v6h5l-8 10Z" /></Icon>;

export const TrashIcon = (props: IconProps) => <Icon {...props}><path d="M9 3a1 1 0 0 0-1 1v1H4a1 1 0 0 0 0 2h1v12a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3V7h1a1 1 0 1 0 0-2h-4V4a1 1 0 0 0-1-1H9Zm1 6a1 1 0 0 1 1 1v7a1 1 0 1 1-2 0v-7a1 1 0 0 1 1-1Zm4 0a1 1 0 0 1 1 1v7a1 1 0 1 1-2 0v-7a1 1 0 0 1 1-1Z" /></Icon>;

export const RecordIcon = (props: IconProps) => <Icon {...props}><circle cx="12" cy="12" r="7" /></Icon>;

export const StopIcon = (props: IconProps) => <Icon {...props}><rect x="6" y="6" width="12" height="12" rx="2" /></Icon>;

export const StarIcon = (props: IconProps) => <Icon {...props}><path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8-6.2-3.2L5.8 21 7 14.2 2 9.3l6.9-1L12 2Z" /></Icon>;

export const ChatIcon = (props: IconProps) => <Icon {...props}><path d={CHAT_PATH} /></Icon>;
