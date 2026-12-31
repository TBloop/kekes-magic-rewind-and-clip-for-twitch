# Start here · keke's Magic Rewind and Clip for Twitch

**Current documented source** is 0.7.1. Check `git status --short --branch`, `git log -5 --oneline` and [the manifest](public/manifest.json) for newer work. A built ZIP, a loaded unpacked directory and a store release can all have different versions.

Read the latest entry in the [change history](docs/history.md). Follow [the project instructions](AGENTS.md) when making changes. The owner wants the reasons for unusual behavior to survive changes of AI model.

**Local version commits.** Brave loads the Chromium build from `dist/`. Whenever you commit a new version locally, update and verify that folder against the tested build before finishing. The owner presses **Reload** in Brave. Leave the browser and open streams untouched unless the owner asks you to reload them.

## Where to look

| If you need to understand… | Read this |
| --- | --- |
| What changed in each version and why | [History from the first committed version](docs/history.md) |
| Why two feeds can duplicate footage, how quality switches work, what to test | [0.6.19 regression review](docs/export-regressions.md) |
| How the original media pipeline was designed, including performance experiments | [Neon’s architecture handoff](docs/archive/neon-handoff.md) |
| Which failures reproduced before stabilization | [Independent Save All audit](docs/archive/save-all-audit.md) |
| Why particular browser, player and ad-blocker workarounds exist | [Neon’s retrospective through 0.6.18](docs/archive/neon-decisions.md) |
| User-facing features, installation and data handling | [README](README.md) and [privacy policy](PRIVACY.md) |

The archive preserves historical claims. The original handoff described **uncommitted** changes on top of `9893a07`. Checking out that commit alone will not recreate its test subject. The original files were adapted for this repository by replacing machine paths, a recording name and links to local-only artifacts. Source links open today's code. Old line numbers can drift.

## Product choices

- This is a viewer extension. Passively buffer compressed media at the quality Twitch delivers, independently per stream. Avoid forcing quality or starting a second capture or encoder during normal viewing. Keep the Twitch controls and other player extensions usable.
- Keep a single in-player editor and a stable time scale as live footage arrives. A drag adjusts the range without restarting playback on every edit. Loop at the selected end. Return to live when a save starts. Restore the underlying player's audio and shortcuts as replay ends.
- [Defaults](src/shared.ts) are automatic capture on all eligible streams, two minutes, 6000 Kbps for estimates and a five-second seek step. Hotkeys are remappable in-page Shift combinations. Respect chat and other typing fields. Early requests for 90 seconds, global shortcuts and forced highest quality were superseded.
- Save clip uses Save As for the purple selection. Save All archives the available buffer to the browser's download location. The extension keeps no separate library. Avoid reviving folder permissions, an external helper, or a second copy of each file.
- [Window settings](src/ui.ts) allow 5 seconds to 2 hours. Long-window warnings use estimated combined demand and total memory when available. Buffered bytes exclude decoder, browser and export overhead. A silent hard cap previously shortened requested windows. The number and unit are a single draft. Never apply a partial duration while switching units or reset to two minutes when closing an empty field. The editor can retain up to 120 extra seconds. An export snapshot keeps its own packet references during a save.

## How the media moves

1. [Page tap](src/tap.ts) and [capture](src/capture.ts) observe MediaSource appends. Preserve Twitch embed injection, the 512 KiB worker bootstrap limit, depth-five handle search and Firefox MessageChannel transfer. They cover replacement players, wrapped workers and cross-world data restrictions. Reconnects need initialization segments.
2. [Engine](src/engine.ts) serializes ingest. [Ring](src/media.ts) keeps keyframe groups, audio and the stream clock. Repeated timestamps can mean a backup rendition. A later lower-quality interval can be the only real continuation. Treating every new buffer as a reset doubles footage. Ignoring all secondary buffers loses it. Preserve both arrival orders, separate audio, and explicit ad cuts.
3. [Controls](src/content.ts), [range math](src/range.ts), [clip rendering](src/clip.ts) and [playback](src/playback.ts) own selection, preview, mute guards and handoff. Short previews can use fast stitching. Long selections over 120 seconds use rolling playback to limit preview work. Never substitute a Fast preview for a precise Normal export.
4. [Export jobs](src/export-job.ts) run in the [Chromium offscreen document](src/offscreen.ts) or [Firefox background page](src/background.firefox.ts). Large export Blobs stay on the media side. The Twitch UI receives progress and summaries. [Work queues](src/export-control.ts) allow one full conversion at a time across recordings, with a separate preview queue. A copy need not wait for the encoder.
5. [Worker conversion](src/transcode-ring.ts) reads compressed packets directly. [Segment conversion](src/transcode.ts) covers the alternate browser path. The worker uses a static import because a previous bundled dynamic import tried to access `document`. Test the built extension, since a source-only test missed that failure.
6. [Audio](src/audio.ts) reads active FFZ parameters and recreates compression offline. Muting the player does not mute exports. Prefer AAC, with Opus where necessary. [MP4 output](src/mp4.ts) handles audio packet transfer and the large-file writer. [Downloads](src/download.ts) checks browser completion, including cancellation before a download ID exists.

## Decisions that supersede older reports

| Decision | Why it matters |
| --- | --- |
| Both Fast Mode switches default off and are independent. Save All aligns to a keyframe. A Normal H.264 trim with at least 40 ms of preroll normally converts. | Some players ignore edit lists and show frames before the cut. A steady full buffer can usually be copied. |
| Normal converts mixed video to one resolution. Fast can copy compatible H.264 switches into `avc3`. | The first rendition may be small. Use the largest picture and accommodate the fastest run. Fixed-rate MP4 timing can collapse distinct timestamps. Some players freeze on resolution switches. |
| Require complete SPS and PPS at a switch from the header or in-band. Carry in-band settings only within their run. | An empty header alone cannot demonstrate safety. Requiring fresh settings on every keyframe can trigger a needless full conversion. |
| A single HEVC trim can fall back to a source copy with a warning. | A browser can play HEVC while lacking a conversion decoder. Mixed incompatible formats still need conversion. |
| Map audio and video to one packed timeline. Detect audio changes separately. | A quality drop can change AAC settings alone. Convert audio when required. If that fails, stop the save. If only optional FFZ fails, a retry can omit it and report the omission. |
| Keep the same export snapshot for a bounded retry. Rebuild the audio stream. | Older notes suggest retaining every packet or pinning the whole live buffer. Fresh audio from the snapshot preserves the start while bounding queued packets. Keep four-second pacing in the relevant mux paths. |
| Build the final Blob in `_finalize()` before the writer releases its chunks. | The 16 MiB chunk writer avoids a giant contiguous allocation. Delaying Blob assembly can leave empty output. |
| Show success only after the browser reports completion. | A Save As prompt may still be waiting after encoding finishes. The worker watchdog applies to stalled work. It must not time out the user choosing a location. |

## 0.6.20 audit follow-up

- [History](docs/history.md) tracks the eight original findings. In [audio processing](src/audio.ts), compare decoded intervals with the recorded packets and check the streamed encoder timeline before reporting success. Allow 120 ms for codec priming, packet rounding and cut boundaries. Never infer missing audio from volume. Legitimate silent samples and missing source intervals are distinct.
- Use the packed duration and the highest picture with the source frame-rate range in output labels. The source interval can include gaps and a partial first group. Reports distinguish source time from output time. Buffered bytes count media by player, including multiple embeds on the same tab.
- [The packaged export test](tests/export.mjs) exercises the actual save shortcut, mixed audio and video, filename, duplicate routing and cancellation while the browser is assigning an ID. Use a disposable profile. Never delete an already completed download to simulate cancellation.

## Verification and open risks

If dragging still works but clicks fail, check the toast, rewind shortcut on both tabs, installed version and recent save details before refreshing. An allocation failure can affect multiple players through the shared background page. Zero passes localizes an early failure but cannot identify its cause on old builds. Reloading the extension and then refreshing Twitch clears all buffers. Ask first. See [0.7.1 investigation](docs/history.md#071--clip-cursor-and-save-all-memory-failures).

Above 256 MiB per player, [the ring](src/media.ts) stores eligible new compressed video in WebCodecs chunks where available. This shifts storage away from JavaScript buffers. It does not limit history or total RAM. Test both ordinary and large windows. [The editor boundary check](tests/editor.mjs) clicks inside a paused selection in both directions.

For [store releases](.github/workflows/release.yml), use the per-store switches. Check the commit and the individual [publisher](scripts/publish.mjs) results before retrying. A queued run uses its original commit. An Edge publish request can fail asynchronously after the initial HTTP 202. When a result is uncertain, check the store dashboard before resubmitting. Never assume all three failed because one store failed. Run `node --test tests/release.test.mjs` to exercise the publisher without sending store requests.

Use Node, pnpm, FFmpeg and FFprobe. Install dependencies with `pnpm install --frozen-lockfile` if needed. From the repository root, run the relevant checks in order. The unit suite rebuilds the staged Firefox package.

```sh
node node_modules/typescript/bin/tsc --noEmit
node --test tests/*.test.mjs
node build.mjs --stage
node build.mjs --firefox --stage
node tests/export.mjs --stage
node tests/firefox.mjs --stage
node tests/editor.mjs --stage --ffz
```

Use [settings](tests/settings.mjs), [memory](tests/memory.mjs), [upgrade](tests/upgrade.mjs) and [editor](tests/editor.mjs) tests for related changes. The editor also supports `--boundary`. [Browser paths](tests/addons.mjs) can be overridden. For exports, check decoded frame counts, timestamp order, audio through each transition and completed download count. A file that opens can still be missing audio.

The 0.6.19 and 0.6.20 checks used generated media and isolated profiles. Missing HEVC decoding and FFZ settings were simulated. Live ad-blocker interactions, multi-hour physical downloads, peak RAM, real player/editor compatibility and store submission were outside that verification. Historical speed measurements depend on hardware and input. See [history](docs/history.md) for evidence and outstanding risks.
