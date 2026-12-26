# <img src="public/128.png" width="36" height="36" alt="" align="absmiddle" /> keke's Magic Rewind and Clip for Twitch

Rewind live Twitch streams, replay missed moments, and save MP4 clips locally without leaving the player — even when VODs are disabled.

![Clip editor seek bar](docs/clip-editor.png)

## Features

- **Instant replay:** Rewind, skip ahead, catch up at up to 10× speed, or jump back to live.
- **In-player clip editor:** Click the purple rewind icon beside Twitch’s Clip button (or press `Alt+C`). A gold marker marks where you opened the editor; drag the purple handles to trim, preview on a loop, and click **Save clip** to export an MP4.
- **Customizable buffer:** 90 seconds by default (configurable from 5 to 3,600 seconds), with automatic, channel-specific, or manual recording.
- **FFZ audio compressor support:** Optionally applies your active FrankerFaceZ compressor settings to clip previews and exports.
- **Privacy-first & open source:** No telemetry, tracking, data collection, external servers, or unnecessary permissions. Everything runs locally on your device. See [PRIVACY.md](PRIVACY.md).

## Settings

<p align="center">
  <img src="docs/settings-top-v2.png" width="360" alt="Extension settings popup (top)" />
  &nbsp;&nbsp;
  <img src="docs/settings-bottom-v2.png" width="360" alt="Extension settings popup (bottom)" />
</p>

## Controls

| Action | Default shortcut |
| --- | --- |
| Open clip editor | `Alt+C` |
| Rewind 5 seconds | `Alt+Left` |
| Forward 5 seconds | `Alt+Right` |
| Return to live | `Alt+End` |

Shortcuts can be customized in **Settings → Keyboard shortcuts**. Rewind history starts when buffering begins and clears when the tab is refreshed, closed, or navigated away.

## Automatic memory protection (Chromium)

On Chromium browsers, the extension shares 10% of physical RAM across recording tabs (with a 256 MiB fallback if memory readings are unavailable) and monitors available memory every 10 seconds while buffers exist. When available RAM gets low, it shrinks the shared budget and expires the oldest footage first, giving an open clip editor priority. Once memory frees up, the budget recovers automatically and your chosen duration stays saved. On Firefox, buffers follow your chosen rewind duration directly.

## Install

### Chromium (Chrome, Brave, Edge)

1. Open your browser’s extensions page (`chrome://extensions`, `brave://extensions`, or `edge://extensions`) and enable **Developer mode**.
2. Click **Load unpacked** and select the `dist` folder (or unzip a release archive first).
3. Refresh open Twitch tabs and pin **keke's Magic Rewind and Clip for Twitch** for quick access to Settings.

Requires Chromium 148+.

### Firefox

1. Build the Firefox package with `pnpm run build:firefox` (outputs to `dist-firefox/`).
2. Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and select `dist-firefox/manifest.json` (or install a signed `.xpi` / `.zip` from AMO).
3. Refresh open Twitch tabs and pin **keke's Magic Rewind and Clip for Twitch** for quick access to Settings.

Requires Firefox 140+. Independent extension — not affiliated with Twitch. Only save content you have permission to keep.

## Development

Uses Node.js and pnpm. Run `pnpm install --frozen-lockfile`, `pnpm run build` (Chromium → `dist/`), `pnpm run build:firefox` (Firefox → `dist-firefox/`), or `pnpm run build:all`, and `pnpm test`. Browser checks live in `tests/` (`pnpm run smoke`, `node tests/editor.mjs`, `node tests/memory.mjs --stage`). Runtime dependencies are bundled locally; Mediabunny is licensed under MPL 2.0.
