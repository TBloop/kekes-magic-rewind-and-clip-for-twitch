# <img src="public/128.png" width="36" height="36" alt="" align="absmiddle" /> keke's Magic Rewind and Clip for Twitch

Rewind live Twitch streams, replay missed moments, and save MP4 clips locally without leaving the player - even when VODs are disabled.

![Clip editor seek bar](docs/clip-editor-v2.png)

## Features

- **Instant replay:** Rewind, skip ahead, catch up at up to 10× speed, or jump back to live.
- **Save All (`Shift+S`)** saves the buffered history to Downloads starting at an available keyframe. A steady stream usually saves quickly.
- **In-player clip editor:** Click the purple rewind icon beside Twitch’s Clip button (or press `Shift+C`). A gold marker marks where you opened the editor; drag the purple handles to trim, preview on a loop, and click **Save clip** to export an MP4.
- **Customizable buffer:** 2 minutes by default (configurable from 5 seconds up to 2 hours, with quick presets or a custom time in seconds, minutes, or hours), with automatic, channel-specific, or manual recording.
- **FFZ audio compressor support:** Optionally applies your active FrankerFaceZ compressor settings to clip previews and exports.
- **Privacy-first & open source:** No telemetry, tracking, data collection, external servers, or unnecessary permissions. Everything runs locally on your device. See [PRIVACY.md](PRIVACY.md).

## Settings

<p align="center">
  <img src="docs/settings-top-v3.png" width="360" alt="Extension settings popup (top)" />
  &nbsp;&nbsp;
  <img src="docs/settings-bottom-v3.png" width="360" alt="Extension settings popup (bottom)" />
</p>

## Controls

| Action | Default shortcut |
| --- | --- |
| Open clip editor | `Shift+C` |
| Save full buffer | `Shift+S` |
| Rewind 5 seconds | `Shift+J` |
| Forward 5 seconds | `Shift+L` |
| Return to live | `Shift+End` |

Shortcuts only work inside a focused Twitch tab and are ignored while typing in chat or other inputs (so external chat apps like Chatterino are never affected). They can be customized in **Settings → Keyboard shortcuts**. Rewind history starts when buffering begins and clears when the tab is refreshed, closed, or navigated away.

## Choosing a save mode

Leave both Fast Mode switches off for the widest playback support. After a quality change, Normal mode converts the whole selection to a single H.264 format. Even a short change can make a long save slower. A steady Save All can keep the original codec, including HEVC or AV1, so your player still needs to support it.

- **Fast Mode for Save All** can copy compatible H.264 video across quality changes. Some players or editors can freeze or stutter at the switch. Incompatible switches still require conversion.
- **Fast Mode for trimmed clips** is independent. It can preserve frames before a cut for decoding. Some players display those frames. Leave it off when precision matters. If the browser cannot decode a single HEVC source for conversion, the extension saves a source copy and warns that some players may show earlier frames.
- **Recent save details** lists up to five completed, canceled or failed attempts in this session. Expand it after saving to see the conversion reason, track changes and timings. Finalizing includes time spent choosing a file location.

For exports spanning different frame rates, the filename and save summary show the largest resolution and the range of frame rates. For example, `360p30-60` indicates a maximum picture height of 360 pixels with 30 and 60 fps sections.

The browser handles one full video conversion at a time. Other tabs continue recording, and simple copy saves do not wait for the encoder. When FFZ processing fails, the extension can retry without compression. It stops the save if a required audio format change cannot be handled safely.

## Memory usage

Custom time updates the estimate as you type. Press Enter in the number field or leave both the number and unit controls to apply a valid duration. Escape discards an edit. Leaving the field blank keeps the previous window.

Settings estimates RAM per player from your chosen bitrate. **Buffered media** counts compressed media across players, including multiple players in one tab. The browser also uses memory for playback, editing and exporting. The editor can hold up to two extra minutes of history beyond your rewind window. An older selection can expire while you edit.

For windows of an hour or longer, Chromium warns if the estimated buffers across active players exceed 10% of physical RAM. Firefox warns for every selection of an hour or longer.

## Install

### Chromium (Chrome, Brave, Edge, Opera)

- **Install from the Chrome Web Store:** [keke's Magic Rewind and Clip for Twitch](https://chromewebstore.google.com/detail/kekes-magic-rewind-and-cl/fjlgbamlaobhpmhndoaalceadaeilcee)

Or install manually from a build or release archive:

1. Open your browser’s extensions page (`chrome://extensions`, `brave://extensions`, `edge://extensions`, or `opera://extensions`) and enable **Developer mode**.
2. Click **Load unpacked** and select the `dist` folder (or unzip a release archive first).
3. Refresh open Twitch tabs and pin **keke's Magic Rewind and Clip for Twitch** for quick access to Settings.

Requires Chromium 148+.

### Firefox

1. Build the Firefox package with `pnpm run build:firefox` (outputs to `dist-firefox/`).
2. Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and select `dist-firefox/manifest.json` (or install a signed `.xpi` / `.zip` from AMO).
3. Refresh open Twitch tabs and pin **keke's Magic Rewind and Clip for Twitch** for quick access to Settings.

Requires Firefox 142+. Independent extension - not affiliated with Twitch. Only save content you have permission to keep.

## Development

In a source checkout, start with [HANDOFF.md](HANDOFF.md) for the current design and [the engineering history](docs/history.md) for the reasoning behind changes. Follow [AGENTS.md](AGENTS.md) to keep these notes current for the next contributor.

Uses Node.js and pnpm. Run `pnpm install --frozen-lockfile`, `pnpm run build` (Chromium → `dist/`), `pnpm run build:firefox` (Firefox → `dist-firefox/`), or `pnpm run build:all`, and `pnpm test`. With FFmpeg and FFprobe installed, run `pnpm run smoke:export` and `pnpm run smoke:firefox` against both packaged builds. Set `BROWSER_PATH` and `FIREFOX_PATH` to override the Windows defaults. The manual release workflow runs these checks before packaging and requires explicit store selection. Other browser checks live in `tests/` (`pnpm run smoke`, `node tests/editor.mjs`, `node tests/memory.mjs --stage`). Runtime dependencies are bundled locally; Mediabunny is licensed under MPL 2.0.
