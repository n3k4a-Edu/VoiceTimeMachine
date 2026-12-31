# Changelog

## 1.4.2

- **Stop and start recording at any time**, from the menu of the replay button or with `Ctrl+Alt+Shift+S`. What was recorded so far can still be saved. The next call goes by the settings again
- **Record only when you start it.** A new choice under "When it records" in the settings. Recording every call on its own stays the default
- **Leave people out.** Right click somebody and choose **Don't Record Their Voice**. While they talk, only your own microphone is recorded, as Discord plays all other voices as one sound. Their chat messages, soundboard and screen share are not affected, and neither are files that were saved before
- Fixed: after a crash, somebody who took part in two activities at once could show only one of them

## 1.4.1

- **More room for the people in the call.** A replay that went through many rooms could fill the window with its Join buttons and leave almost nothing for the timeline. The rooms are now behind one button, and the volumes of other sounds and the legend open when you need them
- Room names above the timeline no longer cover each other or the times

## 1.4.0

- **Mark a moment.** Press `Ctrl+Alt+Shift+M` when something good happens, also from inside a game. The moment gets a star in the timeline and the list, one click goes to 10 seconds before it, and Export can cut around it
- **1.5x and 2x**, with voices at their normal pitch, and **Skip silence**
- **Sound only.** Export a small Ogg file instead of a video
- **Even out volumes** raises quiet people and lowers loud ones. It only happens when you press it, people you turned down to 0 stay silent, and **Undo** takes it back
- Fixed: **Save File** did nothing when a clip started or ended between two seconds, which dragging the start or end usually does
- Fixed: a mistyped shortcut could take a letter away from every app. Such shortcuts are refused now
- Videos and sound you exported stay when their automatic recording is deleted for its age

## 1.3.0

- **Hear a clip before you export it.** Export Video now draws the sound of the recording. Drag its start and end, play it, or press **Start Here** and **End Here** while you listen. Zoom in for an exact cut, down to a tenth of a second. It plays with the volumes that you set in the viewer, and shows who is talking
- **Activities**, such as Watch Together, have a row of their own in the timeline, with who took part and when. Their sound was in recordings before, but nothing said what it was. It has its own volume while nobody talks over it, and **Open** starts the same activity in the voice channel you are in. Only recordings from this version on know about activities
- Exported videos say when somebody opened or left an activity

## 1.2.1

- **Your microphone no longer gets quieter over time.** While it recorded, the plugin let Discord's browser part adjust the microphone, and that turns down its level in Windows itself, for every app. The level stays low after a restart, so set it back once after this update: [how to](README.md#my-microphone-became-quiet)

## 1.2.0

- Automatic recordings become about 10 times smaller. Once the file of an hour is complete, it turns from WAV into Opus (`.ogg`) in the background. The WAV file only goes after the new one was checked against it. Recordings from before this version and those you save yourself are not touched, and you can turn it off
- Opening a long recording needs far less memory
- Automatic saving no longer loses sound: a bit of your voice at every save, the last seconds when you left just after a new hour, parts of the call with a 30 second buffer, and the minutes before the computer went to sleep
- A save that failed, for example with a full disk, no longer repeats sound or hides the recording
- People from your last call no longer show up in the next recording
- Messages with pictures are no longer missing when they came just before a save
- Your own voice is no longer choppy. When Discord was busy, pieces of it landed in the wrong place, which left short holes
- Your voice stays in the recording after you unplug or change the microphone, on Discord Phoenix too
- Opening a second Discord, such as PTB, no longer takes the unsaved sound of the one that is recording
- Solo stops after the last turn instead of starting over, and a replay that ends while Discord is minimized no longer silences the recording
- Videos show who is talking at the right moment, and a second clip of the same recording gets its own file

## 1.1.1

- Looks for a new version every few hours and when you open the menu. Until now it only looked when Discord started, so with Discord open all day you did not see it
- Recovered audio that is completely silent is no longer offered forever
- On Discord Phoenix, it also tells you about new versions

## 1.1.0

- Works in Discord PTB and Canary, which was tested in both. N3kCord 1.15.23-n3k.3 or newer can install it there too
- Fixes automatic saving, which stopped for the rest of the hour when its file was deleted or the folder was changed
- Fixes two accounts that wrote into the same automatic file
- An experimental version for Discord Phoenix, with [N3kCord](https://github.com/n3k4a-Edu/N3kCord): records the call and its chat, saves with `.replay` or the shortcut, and plays replays in the browser

## 1.0.0

The first public version.

- Rolling buffer from 30 seconds to 30 minutes, with a button, a menu and a global shortcut
- Automatic recording into one file per hour and a folder per day
- Recovery after Discord crashes or closes
- Viewer with a timeline, solo and a volume for every person
- Screen share sound, soundboard and videos played from the chat
- The voice channel's chat with pictures, stickers, emojis, replies, reactions and edits
- Video export up to 1080p and 200 people, in the colors of your Discord theme
- Sorting by server and searching for people
- A check for new versions
