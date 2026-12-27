# <img src="public/128.png" width="36" height="36" alt="" align="absmiddle" /> keke's Magic Rewind and Clip for Twitch

Rewind live Twitch streams, replay missed moments, and save MP4 clips locally without leaving the player - even when VODs are disabled.

![Clip editor seek bar](docs/clip-editor-v2.png)

## Features

- **Instant replay:** Rewind, skip ahead, catch up at up to 10× speed, or jump back to live.
- **Instant full-buffer save (`Shift+S`):** Click **Save All** in the clip editor or Settings popup (or press `Shift+S` anytime) to auto-save the entire buffered history straight to Downloads as a keyframe-aligned lossless MP4 (stitching automatically if a quality change occurred, and applying FFZ audio compression if enabled).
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

## Memory usage

Rewind buffers follow your chosen rewind duration directly with no forced cap. Settings displays both per-stream RAM estimates (based on your configured bitrate) and your **Actual Current RAM Usage** summed across all active Twitch tabs. Selecting a 1-hour or longer buffer warns you before applying when it would use significant RAM (on Chromium, whenever it exceeds 10% of physical RAM; on Firefox, on every 1+ hour selection).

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

Uses Node.js and pnpm. Run `pnpm install --frozen-lockfile`, `pnpm run build` (Chromium → `dist/`), `pnpm run build:firefox` (Firefox → `dist-firefox/`), or `pnpm run build:all`, and `pnpm test`. Browser checks live in `tests/` (`pnpm run smoke`, `node tests/editor.mjs`, `node tests/memory.mjs --stage`). Runtime dependencies are bundled locally; Mediabunny is licensed under MPL 2.0.
