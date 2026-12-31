<div align="center">

<img src="docs/images/logo.svg" alt="" width="104">

# VoiceTimeMachine

English · [العربية](docs/README.ar.md)

**Go back to any moment of a Discord voice call.**<br>
An instant replay, call recorder and video exporter that lives inside Discord, as a [Vencord](https://vencord.dev) plugin.

[![Latest release](https://img.shields.io/github/v/release/n3k4a-Edu/VoiceTimeMachine?label=release&color=ff5a36)](https://github.com/n3k4a-Edu/VoiceTimeMachine/releases/latest)
[![Stars](https://img.shields.io/github/stars/n3k4a-Edu/VoiceTimeMachine?color=ffb35c)](https://github.com/n3k4a-Edu/VoiceTimeMachine/stargazers)
[![License](https://img.shields.io/badge/license-GPL--3.0-43a25a)](LICENSE)
![Windows](https://img.shields.io/badge/Windows-10%20%2F%2011-5865f2)

[<img src="docs/images/demo.webp" alt="A Discord voice call opened in VoiceTimeMachine, with one person played alone and the call exported to a video" width="860">](https://n3k4a-edu.github.io/VoiceTimeMachine/#en)

[▶ Watch the video](https://n3k4a-edu.github.io/VoiceTimeMachine/#en) · [▶ اتفرج بالعربي](https://n3k4a-edu.github.io/VoiceTimeMachine/#ar)

[Install](#install) · [Features](#features) · [Questions](#questions) · [Changelog](CHANGELOG.md)

</div>

## Why

It is two in the morning. A friend promises pizza for everyone. Ten seconds later, "I never said that". And nobody was recording.

- **You have no screen recorder**, or it was not running when it mattered.
- **You have several monitors**, and Discord was on the one you did not record.
- **Your PC is busy with the game**, and cannot run a recorder all day as well.

VoiceTimeMachine keeps the last minutes of your voice channel while you talk. When something happens, save it. It records sound and events instead of your screen, so there is no window to pick and no video being encoded while you play.

## Features

<img src="docs/images/viewer.png" alt="The replay viewer with a timeline for each person in the call" width="860">

### Record

- **Saves what already happened.** Keeps the last 30 seconds to 30 minutes. Save at any time, even if the call is shorter than that.
- **One button, or a shortcut.** The button sits next to mute and deafen. `Ctrl+Alt+Shift+R` works from inside a game, and you can change it.
- **Stop at any time.** `Ctrl+Alt+Shift+S` or the menu stops the recording and starts it again. Or let it record only when you start it.
- **Leave people out.** Right click somebody and choose **Don't Record Their Voice**.
- **All day, on its own.** One file per hour in a folder per day. Files grow every 5 minutes, so little is lost. Old automatic files are deleted after 7 days, or whenever you choose. What you save yourself is never deleted.
- **Small files.** Once an hour is complete, its file becomes about 10 times smaller on its own.
- **Your own voice too.** Only while Discord is really sending it, so mute and push to talk are respected.
- **Mark a moment.** Press `Ctrl+Alt+Shift+M` when something good happens, and find it again with one click instead of searching an hour.
- **Survives a crash.** The recording is mirrored to disk every 10 seconds and offered back when Discord starts again. Leaving and rejoining a call continues it.

<img src="docs/images/stop.png" alt="The menu of the replay button, with Stop Recording at the top" width="280">

### Look back

- **A timeline for every person.** Who talked, muted, deafened, joined and left, and when.
- **Solo.** Hear one person alone. The moments when others talk over them are skipped, or kept if you want.
- **A volume for every person**, and for soundboard sounds, screen shares and videos.
- **Even out volumes.** One button raises quiet people and lowers loud ones. Only when you press it, and with an undo.
- **1.5x and 2x** without high voices, and a switch that skips silence.
- **Screen share sound**, for the streams you watched.
- **Activities.** See which one was open, such as Watch Together, and who took part. Its sound has a volume of its own, and one button opens the same activity again.
- **Soundboard.** See who played what, play a sound alone, or download it.
- **Videos you played** from the chat, marked with their sound.
- **Find anything.** Sort by server, or search for a person. Right click someone for their profile, their ID and every call they were in.
- **Back to the room.** The server and channel are saved with the replay, with a button to join again.

<img src="docs/images/activity.png" alt="The timeline with a row for Watch Together, two marked moments and the speed buttons" width="720">

### The chat, too

<img src="docs/images/chat.png" alt="The voice channel's chat next to the replay, with a picture, reactions and a sticker" width="860">

Messages, pictures, animated stickers, custom emojis, replies, reactions, edits, deletes and who was typing, in step with the voices. Only the chat of the voice channel you are in is recorded.

### Share it as a video

<img src="docs/images/video.jpg" alt="A frame of an exported video, with the people in the call, an event feed and the chat" width="860">

<img src="docs/images/export.png" alt="The export window with the sound of the recording, and the chosen part between two handles" width="480">

- **Made inside Discord.** No editor, and nothing else to install.
- **Cut it by ear.** Drag the start and end on the drawn sound, and hear the clip before you export it.
- **Only the sound**, if you do not need the picture.
- **480p to 1080p, up to 30 fps.** See the usual file size before you start.
- **In your colors.** The video follows your Discord theme.
- **Big rooms.** Draws up to 200 people, and stages with their audience.
- **Send it from there**, to a channel or a friend, if it fits your upload limit.

## Install

You need:

- Windows 10 version 2004 or newer, or Windows 11, 64-bit
- The Discord desktop app, not the browser. Discord PTB and Canary work too. For Discord Phoenix, see [below](#discord-phoenix-experimental)
- Vencord with custom plugins

> [!NOTE]
> Client mods are against Discord's Terms of Service. Use them at your own risk.

### The easy way: N3kCord

You do not need a terminal. [N3kCord](https://github.com/n3k4a-Edu/N3kCord) installs the official Vencord together with your own plugins.

1. Download `VoiceTimeMachine.zip` from the [latest release](https://github.com/n3k4a-Edu/VoiceTimeMachine/releases/latest) and extract it.
2. In N3kCord, choose **Install custom plugins** and pick the extracted folder. If you use Discord PTB or Canary, select it in the list first.
3. Turn on **VoiceTimeMachine**, install, and open Discord.

### With your own Vencord build

Install Vencord [from source](https://docs.vencord.dev/installing/) first. Then, in the Vencord folder:

```sh
git clone https://github.com/n3k4a-Edu/VoiceTimeMachine src/userplugins/voiceTimeMachine.desktop
pnpm build
```

Restart Discord and turn on **VoiceTimeMachine** in Settings > Vencord > Plugins. The folder name must end in `.desktop`.

### Discord Phoenix (experimental)

Vencord does not run in Phoenix, Discord's new native app. [N3kCord](https://github.com/n3k4a-Edu/N3kCord) 1.15.23-n3k.3 or newer has an engine for it, and the same folder brings a version of this plugin for that:

1. Add the folder with **Install custom plugins**, as above.
2. On N3kCord's **Phoenix** page, turn on **VoiceTimeMachine**.
3. Open Phoenix from N3kCord.

| You type, and only you see it | To |
| --- | --- |
| `.replay` or `.replay 30` | Save everything, or the last 30 seconds. The shortcut works too |
| `.replays` | List your replays |
| `.openreplay 1` | Play one in your browser, with its chat and who was there |

It keeps the sound, the chat, the soundboard, and who joined, left or muted. The files are the same, so you can also open them in Discord Classic and export a video there. Some things are not possible:

- Phoenix does not say who speaks, so there is no solo and no speaking on the timeline.
- For the same reason, people cannot be left out there. Stopping at any time is not there yet either.
- Your own voice is off until you turn it on. Then you are recorded whenever you are not muted, also while push to talk is not pressed.

<img src="docs/images/phoenix.png" alt="A replay from Discord Phoenix, open in the browser: who was in the call and when, and the chat" width="860">

Nobody has tried it in a real call on Phoenix yet, only with a simulated Discord. Do not use your main account there, and please [tell me what you see](https://github.com/n3k4a-Edu/VoiceTimeMachine/issues).

### Updates

The plugin is under active development. When a new version is out, it tells you, and the button's menu shows **Update**. If you used `git clone`, one click installs it. Otherwise, it opens the download page. It looks when Discord starts, every few hours, and when you open the menu. You can turn the check off in the settings.

<img src="docs/images/update.png" alt="The menu with Update at the top" width="203">

## Use it

| Do this | To |
| --- | --- |
| Click the button | Save a replay |
| Right click the button | Stop or start recording, open the viewer, save a shorter clip, or open the folder |
| Press `Ctrl+Alt+Shift+R` | Save from anywhere |
| Press `Ctrl+Alt+Shift+M` | Mark this moment |
| Press `Ctrl+Alt+Shift+S` | Stop recording, or start it again |
| Right click a person | Leave their voice out of recordings |
| Click a name in the viewer | Open the profile |
| Click **Solo** | Hear only that person |
| Click a sound on the timeline | Play it alone |

Replays are in `Documents\Voice Replays`. Those you save yourself are WAV files. Automatic ones become Opus files (`.ogg`) once their hour is complete. Players like VLC open both.

## Privacy

**Tell people that you record.** In many places, recording a call without consent is illegal. The plugin records what you hear, and it is up to you to use it fairly.

- **Somebody does not want to be recorded?** Right click them and choose **Don't Record Their Voice**. Discord plays all voices as one sound, so whoever talks at the same moment is left out for that moment too. Files that you saved before stay as they are.
- Everything stays on your computer. Nothing is uploaded unless you send it yourself.
- Only Discord's sound is recorded, not your other apps.
- The plugin loads pictures, emojis and sounds from Discord, and asks GitHub for new versions. It contacts nothing else.

## Questions

### My microphone became quiet

Versions before 1.2.1 could turn down your microphone in Windows itself while they recorded. Windows keeps that level, so restarting does not help. [Update](#updates) first, or it can happen again. Then set it back once:

1. Open Windows **Settings**, **System**, **Sound**.
2. Under **Input**, open the microphone that you use in Discord.
3. Set **Input volume** to 100, or to what it was before.

If you use a program such as Voicemeeter, do this for its device too, for example **Voicemeeter Out B1**.

<details>
<summary><b>Does it slow down my game?</b></summary>
<br>

Recording is only sound and a list of events, without video encoding. The video is made later, when you export.
</details>

<details>
<summary><b>How much space does it need?</b></summary>
<br>

An hour takes about 30 MB, and about 60 MB with your microphone.

<img src="docs/images/size.png" alt="One hour of a call: 346 MB before and 27 MB now. With your microphone: 692 MB before and 61 MB now" width="860">

The hour that is still being recorded, and replays you save yourself, are not compressed and take about 350 MB per hour, or twice that with your microphone. Automatic files are deleted after 7 days unless you change that. To keep everything as WAV, turn off the setting that makes automatic saves smaller.
</details>

<details>
<summary><b>Why does Solo skip some parts?</b></summary>
<br>

Discord plays everyone in one mixed sound. The plugin knows who talked when, so it can play the moments when nobody else did. Turn on **Include talked-over parts** to hear the rest.
</details>

<details>
<summary><b>Does it work on macOS or Linux?</b></summary>
<br>

No. Recording a single app uses a Windows feature.
</details>

<details>
<summary><b>What is <code>voice_capture.node</code>?</b></summary>
<br>

The part that records Discord's sound. It is built from [`native/src/voice_capture.cpp`](native/src/voice_capture.cpp), about 400 lines. To build it yourself, install Visual Studio with C++, then run `npm install` and `npm run build` in `native`.
</details>

## Take part

Found a problem, or have an idea? [Open an issue](https://github.com/n3k4a-Edu/VoiceTimeMachine/issues/new/choose), in English or Arabic. Please do not ask the Vencord team, this is an unofficial plugin.

If it saved a moment for you, a star ⭐ helps others find it.

## Made by

**N3K4A** · [Discord](https://discord.com/users/358977666482831371) · [GitHub](https://github.com/n3k4a-Edu)

[GPL-3.0-or-later](LICENSE). Not affiliated with Discord or Vencord. The people and voices in the pictures and videos are made up.
