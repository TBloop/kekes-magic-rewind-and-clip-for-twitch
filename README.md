# Live Rewind & Clip for Twitch

A local instant replay extension for Chromium-based browsers. Each playing Twitch channel tab has an independent buffer. The default recording window is 90 seconds. Change it in Settings.

## Install the built extension

1. Open your browser’s extensions page and enable **Developer mode**.
2. Choose **Load unpacked** and select the **dist** folder beside this file. If you’re using the ZIP, extract it first and choose the folder containing `manifest.json`.
3. Refresh existing Twitch tabs and pin Live Rewind & Clip for Twitch in the extensions menu.
4. Open a live channel and hover over the purple rewind icon in the player controls to see available history. The extension icon in the browser’s toolbar opens Settings.

Keep the installed folder in place. To update it, rebuild or replace its contents, click **Reload** on the browser’s extensions page, and refresh Twitch.

## Make a clip

1. Hover over the player and click the purple rewind icon beside Twitch’s Clip button. If the player has no Clip button, look beside Settings. When rewound, use the same icon in the replay controls. The editor opens over the video. The gold line marks the moment you were watching when you clicked.
2. Click the timeline to seek. Drag the white playhead to scrub. Drag either purple handle to change the start or end. Drag the purple middle to move both ends together. Moving or resizing the purple range keeps your playback position, speed and pause state. Playback wraps to the left handle when it reaches or passes the right handle. Click inside it to review a moment, click outside to leave the loop, or press **Live** to watch the stream again. The live buffer keeps recording. Click a handle and use the arrow keys for 0.1-second adjustments, or hold Shift for one-second steps.
3. **Save clip** saves the purple selection. Its button shows the length. Your browser asks where to save it. Canceling the Save As dialog keeps your selection open. In the editor, **Cancel** or **Esc** returns you to live.

The selection initially covers up to 30 seconds ending at the gold line. If you opened the editor at the very start, it selects at least half a second. Moving the white playhead or returning to live leaves your selection alone.

The timeline keeps a fixed scale while the editor is open. It shows up to 90 seconds of history at once, plus space on the right that fills as video arrives. Use the mouse wheel over the timeline or the arrows at its edges to see earlier or later footage. Drag a handle to the edge and hold it there to scroll while trimming. Drag the right handle into new footage to include it.

Click the speaker to mute or restore your previous level. Use the slider to adjust playback from silent to 100%. The chosen level carries over when you switch between replay and live. It does not change the audio level in a saved clip.

The editor can temporarily hold up to twice the configured buffer duration, keeping the original footage while new video comes in. If a selection expires, move it back inside the available video before saving. Closing the editor releases that extra history.

## Controls

| Action | Default shortcut on Twitch |
| --- | --- |
| Open clip editor | Alt+C |
| Rewind 10 seconds | Alt+Left |
| Forward 10 seconds | Alt+Right |
| Return to live | Alt+End |

Rewinding leaves the editor closed until you click the purple icon or use the clip shortcut. The speed menu shows the current rate and offers 1×, 1.25×, 1.5×, 2×, 5× and 10×. Playback hands back to Twitch as you catch up. During a clip loop, the speed menu changes preview speed without changing the exported clip.

Shortcuts work in the focused Twitch tab and stay out of text inputs and chat. In **Settings → Keyboard shortcuts**, click a shortcut and press the new combination. Backspace clears it and Escape cancels the change.

In **Recording**, choose **Every stream**, **Listed channels**, or **Manual**. The channel list only appears when you choose **Listed channels**. In **Manual**, open Settings on the stream and use **Start recording** or **Stop recording**. Stopping releases the tab’s unsaved buffer. Closing a tab, reloading, or navigating to another channel also releases it.

For a read-only playback check, open `chrome-extension://YOUR_EXTENSION_ID/check.html` in your browser. Find the ID on the extension card on your browser’s extensions page. The check watches the selected stream’s video and audio status for 30 seconds. It does not change playback.

To test rewind on the selected live target, open `check.html?test=replay` instead. This briefly plays a replay and returns to live. It skips paused streams and existing replays. It does not save footage.

Use `check.html?test=separate` to test in a new muted background tab on the same Twitch channel. This uses extra bandwidth during the check. The extension closes the test tab if it is still muted, in the background and on the original channel.

Use `check.html?test=visible` if the stream needs to be visible to start. This variation shows the new muted tab for ten seconds before checking it in the background.

## Recording and saving

- **Original** means the extension is repackaging compressed MP4 packets already delivered to the player. It preserves the video encoding and resolution. Audio stays original unless you apply FFZ processing. Twitch’s Auto setting can change playback quality, including in background tabs.
- **Encoded** means the preferred path was unavailable. After a short startup delay the extension tries `captureStream()` and MediaRecorder on the video element. This consumes more resources and can change quality, frame rate, and audio. Disable it in Settings to require original capture.
- **Always record highest quality** operates Twitch’s own quality menu. This changes the quality you watch and may use more bandwidth. If the menu is unavailable the current playback quality stays in use. Turning the option off stops selecting a rendition. Use Twitch’s Quality menu to restore Auto.
- **Use FFZ compressor for clips** is enabled by default. When FrankerFaceZ compression is active, Rewind reads its threshold, knee, ratio, attack, release and gain. It renders those settings locally using Web Audio and encodes the resulting audio as AAC. The loop label shows **FFZ** when applied. The export uses the same MP4 as the preview for an unchanged selection and profile. This approximates the active sound, with differences possible from live compressor history, player volume, other effects or AAC encoding. To preserve the original audio, uncheck the option. If processing fails, Rewind warns you and keeps the source audio.
- **Save clip** opens the browser’s Save As dialog. Customize the suggested filename under **Save clips → File naming**.
- The browser saves a single MP4. Canceling Save As keeps the editor open for another attempt. Closing the editor releases the temporary preview.
- Set the estimated combined bitrate in Mbps below the duration buttons. The estimates update as you type. The default 6 Mbps gives about 68 MB per 90-second stream. This changes estimates only. Actual usage includes additional keyframes, playback lookahead, worker overhead, and temporary export or replay data. Large clips may run into browser storage or memory limits.

## Automatic memory protection

The rewind window accepts 5 to 3,600 seconds. The extension shares 10% of physical RAM across recording tabs and accounts for stored audio and video packets on each append. A single monitor checks available memory every 10 seconds while recording buffers exist. Opening Settings can request one reading when idle. If memory readings are unavailable the extension uses a conservative 256 MiB fallback.

Below 10% available RAM or 4 GiB, whichever is smaller, the shared budget halves. Below half that threshold, it drops to a quarter. The budget grows again as memory becomes available, leaving a margin to avoid repeated shrinking. The oldest keyframe groups and matching audio expire first. An open clip editor has triple weight when sharing space, but an edit can still expire. A warning appears when memory protection shortens history. Your chosen duration stays saved and new footage refills the window. The limit covers buffered media. Playback, exports and browser overhead can use additional memory.

## Boundaries

Ad handling relies on player indicators and media continuity. By default the extension holds the existing buffer, skips detected ads, and joins compatible footage after recovery. It can also include ads or start a new buffer after them. Ads can go undetected. Missing footage cannot be recovered. The initial selection starts after any recent incompatible quality change. Manually crossing a quality change prompts you to place both handles on the same side of that timestamp. MP4 edit lists hide the decoding frames before the selected start. Players that ignore edit lists can expose that short preroll. The recorded time uses the local clock and the offset from live.

Recording requires a playing, undiscarded channel tab. The browser, Twitch, extensions, power saving, or the OS can pause or discard background video. Protected video, VODs, clips, multi-channel layouts inside one tab, and nested third-party embeds are outside the supported workflow. The extension does not block ads or access protected playback. Only record material you have permission to keep.

The current build requires Chromium 148+ with [structured-clone messaging](https://developer.chrome.com/blog/structured-clone-messaging). Firefox needs a platform adapter for the extension APIs. No desktop helper or account is required.

## Development

Use Node 24 and pnpm 11. Run `pnpm install --frozen-lockfile` and `pnpm run build`. The Vite build bundles all runtime code locally. Mediabunny is distributed under MPL 2.0. See [the published 1.66.8 source package](https://registry.npmjs.org/mediabunny/-/mediabunny-1.66.8.tgz) and the included license.

| Command | Coverage |
| --- | --- |
| `node tests/memory.mjs --stage` | Two local streams, simulated memory pressure, recovery, query timing and idle shutdown in a disposable browser profile |
| `pnpm test` | FFmpeg-generated fixture, packet handling, cuts, rollover, overlapping saves, trimming, filenames |
| `pnpm run smoke` | Temporary browser profile, local generated Twitch fixtures, worker and main-thread MSE, fallback, shortcut remapping, playback, ad recovery and downloads |
| `node tests/settings.mjs` | Channel modes, editable Mbps, FFZ checkbox, filename and Save As requests |
| `node tests/editor.mjs --ffz` | Loop playback, mute and restore, synthetic compressor settings and decoded MP4 verification |
| `node tests/editor.mjs` | Check fixed selection width, continuous playback, scrolling, volume, export duration, and 5× and 10× handoff |
| `node tests/editor.mjs --smooth` | Verify continuous replay across multiple media appends and return to live at 2× |
| `node tests/browser.mjs --compat` | Same fixture checks with locally staged add-ons enabled |
| `node tests/compat.mjs` | Signed-out live channel with FrankerFaceZ and Previews. Add `--editor --ffz` for live clip controls with FFZ audio, `--sustain` for continuous playback or `--first` to reverse the extension load list. |
| `node tests/live.mjs` | Optional signed-out Twitch playback check in an isolated browser profile with no saves. Pass a channel name to choose a stream or `--rollover` to verify a full 90-second window. |

For a preview build without changing the installed folder, run `node build.mjs --stage` and append `--stage` to the browser test command. Tests use FFmpeg on PATH. Set `BROWSER_PATH` to override the Windows executable. Media fixtures and screenshots stay in `.test-data`. Normal extension use requires none of the development tools.

For the compatibility checks, place the trusted unpacked add-on packages you want to test in separate subfolders of `.test-data/compat`. These tests use a fresh browser profile with no user logins, personal settings or extension storage.

`src/tap.ts` observes page and dedicated-worker MP4 appends. `capture.ts` associates video with a tab, handles interruptions, and manages fallback. The offscreen document owns independent extension workers running `engine.ts` and `media.ts`. The Twitch tab handles shortcuts. The service worker manages Save As downloads. `playback.ts` extends the current replay as fresh video arrives. `range.ts` handles clip selection. See [privacy and permissions](PRIVACY.md).
