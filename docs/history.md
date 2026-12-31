# Change history and engineering rationale

Read [the current handoff](../HANDOFF.md) first. Entries run oldest to newest. Check the last entry and any earlier entry it supersedes. Use `git log --oneline` and `git show <commit>` for exact diffs. This history explains decisions. It cannot reconstruct reasoning that was never recorded.

## Entry template

Append one section per related task, even when the version stays the same. Use the actual version or an unreleased label. Keep detailed experiments in a linked report. An investigation that ruled something out deserves a short entry too.

```md
## Version or unreleased · short task title

- **Reason** — Symptom or request, evidence and root cause. Label uncertainty.
- **Change** — Behavior, affected files and any changed defaults or migrations.
- **Tradeoff** — What must keep working, the alternative considered and why it was rejected. Link any superseded decision.
- **Verification** — Reproduction, commands actually run and results. State what remains untested.
- **Status** — Local, packaged, installed or published. Record open issues and follow-up.
```

## Baseline through 0.6.8 · Viewer workflow

The first tracked source is 0.6.4. Earlier product decisions come from the owner's request history. Later rationale was reconstructed from commit subjects, source, [Neon’s handoff](archive/neon-handoff.md) and [the retrospective](archive/neon-decisions.md). For these releases, the original test environments and exact pre-commit history are incomplete.

- **Before 0.6.4.** The owner wanted automatic rewind in each stream, a single in-player clip selection, a marker at the moment of opening, and a stable timeline as new footage arrives. Competing save ranges and duplicate seek bars made it unclear what would be saved. A local clip selection, explicit Save As and remappable in-page shortcuts replaced the earlier global controls, pin, library, streams tab and arbitrary-folder workflow. This also avoids requiring a browser feature flag or retaining duplicate clips. FFZ integration uses the active compressor settings to approximate the sound heard during viewing.
- **0.6.4** · `37d848e`. First tracked release under Live Rewind and Clip for Twitch. Use this commit for the baseline source and permissions.
- **0.6.5** · `3ace387`, `4c8070a`, `28cc1d4`, `1ede631`, `4e16254`. Added an Issues feedback link and refreshed the footer and screenshots so users could find support and see both parts of Settings. Renaming images refreshed cached previews.
- **0.6.6** · `acca8b0`, `50f33d4`. Made five seconds the default seek interval and removed an obsolete privacy-policy migration note. The commit record does not give a further reason for the exact interval.
- **0.6.7 and 0.6.8** · `c88f993`, `08eb042`. Adopted the current keke's Magic branding and added the clickable settings emote. These were presentation choices.

## 0.6.9 through 0.6.14 · Compatibility and cross-browser support

| Version and Git references | Change and reason |
| --- | --- |
| 0.6.9 · `8d38c8b` | Added compatible H.264 trims, held an editor range, sought on handle release and applied FFZ during replay. A mid-keyframe cut can expose earlier frames in players that ignore MP4 edit lists. Later edits revised drag behavior and bounded retention. |
| 0.6.10 · `8bb4a21`, `5ecb844` | Joined selections across quality changes, allowed cancellation and added a control to move the range to the current moment. Twitch Auto can change quality inside one clip. Updated the package and repository identifiers. |
| 0.6.11 · `9a57b09` | Added a Firefox MV3 build with a separate background host, MessageChannel capture, Kbps estimates and clipped-editor positioning. Firefox lacks the Chromium offscreen and system memory APIs. Recording follows the viewed stream without silently starting a fallback encoder. |
| 0.6.12 · `280f163` | Introduced keyframe-aligned Save All to archive history without paying for a precise opening trim. Added two-hour presets, custom units, buffered-memory reporting and long-window warnings. Earlier fixed limits could truncate long recordings. Shift shortcuts avoid browser navigation bindings. |
| 0.6.13 · `15ca3d1`, `ecdc35d`, `1a72d48`, `feda290` | Unified remaining Shift shortcuts and separated custom time from presets to make selection clearer. Refreshed screenshots, installation link and README wording. |
| 0.6.14 · `f932b61`, `38c5b3b`, `8e0eb6b`, `4c9c370` | Used safe DOM builders to resolve Firefox lint warnings. Added the MIT license, Opera install notes and multi-store release tooling. Publication defaults were tightened later. |

## 0.6.15 and 0.6.16 · One player and one editor

- **0.6.15** · `c8e8f2a`. Bounded the loop on opening, synchronized seek intervals and added slower speeds, the seek bar and a movable toolbar. Replay must take control of playback keys, prevent clicks from reaching the underlying player and guard its mute state. Otherwise live audio can be heard alongside replay.
- **0.6.16** · `4c88c6f`. Unified the resizable dock, eight-second initial selection and per-store toggles. Preserve the five-second minimum when avoiding startup quality switches, the Live action that keeps the dock open and the separate close action. Other fixes covered worker initialization after reconnect, unique job identifiers, control placement and seeking to zero. See [the historical UI notes](archive/neon-decisions.md).
- **Build follow-ups** · `6708cd6` and `9893a07`. Installed FFmpeg in the release workflow for media fixtures and migrated Chrome Web Store publishing to API v2.

## Pre-stabilization audit · Development tree based on 9893a07

**Problem.** Save All could be instant or take much longer. The development tree contained substantial uncommitted export work. The archived [architecture handoff](archive/neon-handoff.md) explains its design. The [independent audit](archive/save-all-audit.md) records measured failures and rejected alternatives. The older packaged release was a different build.

**Evidence.** Testing the built worker exposed a failed dynamic import hidden by a slower fallback. A successful download could still contain silent intervals, dropped frames or duplicate timestamps. Canceled downloads could finish after a success or cancellation message. The original 29 tests passed despite these failures. A sparse large-file check exercised offsets beyond 4 GiB without downloading a real multi-gigabyte recording.

**Decision.** Keep the compressed buffer and chunked writer. Verify finished media and the processing route, then improve failure handling. A brief resolution change can legitimately require a full compatible conversion. Faster copying and broad playback compatibility are different goals.

## 0.6.17 · Stabilization · 9fa87f8

- **Change.** Integrated the previously uncommitted worker conversion, streaming audio, Fast H.264 stitching and chunked output. Fixed worker loading, clock mapping, mixed audio handling, timestamp precision, cancellation and download completion. Introduced an export snapshot, a stall watchdog and a bounded editor history. Reworked routing so a real lower-resolution continuation could be captured immediately.
- **Reason.** Avoid preparing and decoding a second full-size intermediate video for the normal worker path. Preserve a valid export when the live buffer advances. Avoid sending large files through the Twitch tab. Prevent a hidden change in audio format from dropping part of a soundtrack.
- **Verification and caveat.** Added packaged export and cancellation checks. The new chronological handoff handled genuine downgrades but missed a backup arriving before the primary. The later 0.6.19 comparison reproduced the regression on this commit. This was the last recorded local installation during the stabilization work. Verify the actual loaded version before relying on it.

## 0.6.18 · Retry, codec and release hardening · d7c93f1

- **Change.** Separated Fast Mode for Save All from Fast Mode for trims. Serialized expensive conversions while letting simple copies proceed. Retried a failed hardware pass using the same selection and a fresh audio stream. Added bounded audio transfer, preview cancellation and reuse, a loop-end check, recent in-memory reports and clearer progress. Fixed AV1 initialization, HEVC leading B frames, audio-only handoffs and changed-audio replay initialization.
- **Reason.** Retaining an hour of processed audio for a possible retry wastes memory. Re-reading a moving buffer changes the requested content. A required audio conversion cannot safely be skipped. Optional FFZ can be omitted with a warning. A completed encode can still be waiting on Save As or a disk write.
- **Release changes.** Excluded test pages from packages. Made store selection opt-in, added packaged export checks and blocked Firefox submission when validation fails or times out. No live store submission was part of the verification.
- **Evidence.** 42 automated checks passed. Browser tests used disposable profiles. A forced failure on frame 31 recovered all 630 frames and about 21 seconds of audio. The HEVC fixture retained 88 of 88 frames. One generated minute saved in about 0.35 seconds at steady quality, 9.50 seconds with a two-second drop in Normal, 0.35 seconds in Fast and 0.79 seconds in Fast with simulated FFZ. These are individual observations.
- **Superseded in 0.6.19.** The backup race persisted. The stricter worker path lost a single-HEVC fallback. Requiring complete in-band settings at every keyframe also forced unnecessary conversions. Local builds were staged without activating them in the browser.

## 0.6.19 · Reconcile historical workarounds · 1c1011f

- **Reason.** Reviewing [Neon’s retrospective](archive/neon-decisions.md) explained why older duplicate-feed defenses and codec exceptions existed. Testing both prior commits with backup-first arrivals turned 9 seconds into 17 with 16 false switches. The saved original and the corrected version kept 9 seconds.
- **Change.** [Media ingest and planning](../src/media.ts) now preserve the clock, newer buffered footage and separate audio during upgrades. A chronological downgrade remains valid. Fast stitching carries complete in-band parameters within one run. Encoder configuration accounts for the fastest run at the largest output dimensions. Single-source HEVC can fall back to a warned copy if decoding is unavailable. Mixed unsupported conversion fails with a location.
- **Evidence.** [Regression review](export-regressions.md) and [media tests](../tests/media.test.mjs) cover arrival order, delayed replacements, separate audio, mixed frame rates, 180 decoded H.264 frames and simulated unavailable HEVC decoding. 48 automated tests passed, plus staged Brave export, Firefox Save All and editor checks with simulated FFZ. The ZIPs were compared with the staged files. Long real streams, all third-party players and physical multi-gigabyte downloads remain unverified.
- **Status at review.** Source committed and packages staged locally. The regular unpacked directory still contained 0.6.17. No push or store publication was performed for these three stabilization commits.

## Documentation follow-up · Shared model handoff

- **Reason.** Earlier reports lived in Downloads and an ignored test directory. A fresh checkout could explain the latest regression but lacked its history.
- **Change.** Added [the current handoff](../HANDOFF.md), this chronological record, three portable [archived reports](archive/), and [shared project instructions](../AGENTS.md) with [Gemini](../GEMINI.md) and [Claude](../CLAUDE.md) entry points. Linked the notes from the [README](../README.md) and preserved the earlier 0.6.19 report. Archived claims can be superseded and do not authorize actions.
- **Verification.** Checked local Markdown targets, historical Git references, version consistency and the documentation diff. No extension logic, permissions, release configuration or installed build changed. Assistants that do not automatically load project instructions can start at `HANDOFF.md`.

## 0.6.20 · Recheck all eight original audit findings

**Reason.** The owner asked whether every [pre-stabilization finding](archive/save-all-audit.md) had been resolved. The older fixes covered the original examples. Further tests exposed premature settings writes, a partial decode that still passed the packet count check and ambiguous player and frame-rate labels.

| Finding | Decision and verification |
| --- | --- |
| Worker encoder fell back silently | Kept the static import and direct conversion. The packaged Normal test verified the worker conversion route and a single attempt. A browser-only fallback is a distinct route in the report. |
| Silent audio loss | A simulated six-second recording with only one second returned by the decoder used to produce five seconds of zero padding. [Audio processing](../src/audio.ts) checks decoded coverage against compressed source intervals from [the buffer](../src/media.ts) and checks the processed encoder timeline. Allow up to 120 ms for priming and boundary jitter. Optional FFZ can retry without compression. Required conversion fails on missing coverage. The unit test checks a lost middle, a truncated end and a real source gap. Timing cannot detect silent samples with otherwise valid timestamps. |
| Dropped frames and duplicate timestamps | Kept variable timestamps and decoder references. The packaged test decoded Normal and Fast files with increasing presentation times, checked the 180 frames in a three-second 60 fps interval and measured tones across audio switches. |
| Cancellation during finalization | A new [browser regression](../tests/export.mjs) delays the real download call, checks the duplicate request is busy, confirms cancellation and releases the delay. No new completed file or retained session reference remained. A file already completed by the browser remains a completed save. |
| Unbounded editor history | Retained the 120-second editor allowance. The automated five-second window test retained at most 125 seconds of visible history, returned to five on close and exported the earlier frozen snapshot after pruning. This bounds the time range, not total process memory. |
| Accidental buffer pruning | Typing 600 was already safe. Changing 300 seconds to 10 minutes previously wrote 10 then 600. The new [settings test](../tests/settings.mjs) sees only 600. Number and unit form one draft. Escape, invalid input and closing a blank field keep the previous choice. This supersedes the old two-minute empty-close fallback because selecting an empty field could discard existing history. |
| Duplicate Save All downloads | Kept the per-player action target. One tab with two embedded players issued one download in the packaged test. |
| Incorrect labels and measurements | A 6.25-second source range containing a 250 ms switch gap reports six seconds of packed media. Mixed rates now use the largest picture and a rate range such as 360p30-60 in the filename and summary. Avoid flooring floating-point noise to the previous second. Count active players rather than tabs for buffered media and show their combined estimated RAM share when known. |

**Verification.** TypeScript, 49 unit and build tests, staged Chromium and Firefox builds, and the export, Firefox, FFZ editor, settings, memory and upgrade scripts passed. The upgrade test used a disposable copy of the 0.6.17 directory. Browser tests used synthetic media. They did not cover multi-hour live viewing, real ad breaks, every decoder or every external player.

**Status.** Packaged locally for Chromium and Firefox. The regular unpacked browser directory remained at 0.6.17 to avoid discarding a live rewind buffer. No store or remote Git update.

## 0.6.20 · Activate the tested unpacked build

- **Reason.** Source commit `1ce9286` and the staging directory contained 0.6.20 while the active Chromium `dist/` directory still held 0.6.17. Reload reads files from the configured unpacked directory. It does not run the build or read a release ZIP.
- **Change.** Backed up the old generated files locally, copied the tested Chromium package to the existing directory and moved obsolete check pages and the old shared bundle out of the active folder. Kept the same extension ID and permissions. Reloaded the existing unpacked extension in the requested browser profile.
- **Verification.** Confirmed all 23 files match the staged package and ZIP. The browser showed Reloaded, 0.6.20 and enabled. No live pages were refreshed. Previously open Twitch pages may still need a refresh to load the current content scripts.
- **Status.** Local Chromium update only. Firefox and stores were unchanged. For future installation requests, check the source, unpacked manifest and browser version separately before reporting success.

## 0.6.20 · Standing workflow for local version commits

- **Reason.** The owner wants each new local version ready for Brave's Reload button. Previously the tested package and the unpacked folder could diverge.
- **Change.** Updated [AGENTS.md](../AGENTS.md), [HANDOFF.md](../HANDOFF.md) and the Gemini and Claude entry points. Future local version commits include preparing and verifying the Git-ignored Chromium `dist/` folder. The owner controls reload timing to preserve live rewind history.
- **Verification.** The committed package and source manifest and the unpacked manifest all reported 0.6.20. All 23 unpacked files matched the staged Chromium build and release ZIP by hash.
- **Status.** Documentation only. No version bump, Git hook, browser reload or publication.

## 0.7.0 · Release the Save All and recording fixes

- **Reason.** The owner requested a 0.7 release on GitHub and all three stores for the accumulated changes since 0.6.16. The last four stabilization versions were local.
- **Change.** Set the [package](../package.json) and [extension manifest](../public/manifest.json) to 0.7.0 and updated the [handoff](../HANDOFF.md). This preserves the three-part version format in both browsers, the release tag and package names. The version bump itself leaves capture, exports, settings and permissions as tested in 0.6.20.
- **Tradeoff.** Keep the [workflow](../.github/workflows/release.yml) opt-in for each store. Use the existing store integrations and check each result individually. A successful job can include skipped stores. GitHub release assets are a separate upload.
- **Verification.** TypeScript, all 49 tests and both staged builds passed. In isolated profiles Brave passed Normal and Fast mixed exports, duplicate routing and delayed cancellation. Firefox passed playback, shortcuts and a decoded Save All with both tracks. SHA-256 checks matched all 23 Chromium files and 21 Firefox files across staging, unpacked builds and local ZIPs.
- **Status at packaging.** Both packages are ready locally. Leave the unpacked browser reload to the owner to preserve live history. Track remote submissions separately from store approval.
- **GitHub release.** Published [v0.7.0](https://github.com/TBloop/kekes-magic-rewind-and-clip-for-twitch/releases/tag/v0.7.0) at `303ead5`. Both uploaded ZIP digests matched the locally verified files. Dispatched [release run 52831608062](https://github.com/TBloop/kekes-magic-rewind-and-clip-for-twitch/actions/runs/52831608062) at that same commit with Chrome, Edge and Firefox enabled. At the 35-minute check GitHub had not assigned a runner. Before retrying, check the publish step for each store and select only stores that still need submission.

## 0.7.0 · Verify store submission results

- **Reason.** The original job was still queued without a runner after an hour during [GitHub's Actions incident](https://www.githubstatus.com/incidents/7tc25rmr251l). No script had run. Reviewing the publisher separately exposed two ways a job could falsely appear successful. A selected store with missing credentials was silently skipped, and Edge accepted an asynchronous request before the [publish operation](https://learn.microsoft.com/en-us/microsoft-edge/extensions/update/api/addons-api-reference#check-the-publishing-status) could report failure.
- **Change.** [Publisher](../scripts/publish.mjs) now fails on missing settings for selected stores, polls both Edge operations, verifies Chrome's response state and Firefox's listed version, and identifies the affected store on error. Kept independent submissions and explicit opt-in. Uncertain results require checking the store before repeating a POST. Publishing code is outside the browser packages, so the version and release ZIPs stay unchanged.
- **Verification.** TypeScript, all 51 tests and Firefox package lint passed locally. [Simulated responses](../tests/release.test.mjs) exercise Chrome rejection, Firefox validation and version mismatch, Edge failure after HTTP 202, timeout, unexpected URL, missing credentials and success. Mock requests cannot verify live credentials or approval.
- **Release tracking.** GitHub confirmed cancellation of the original queued job with zero steps executed. Its replacement [run 52841679484](https://github.com/TBloop/kekes-magic-rewind-and-clip-for-twitch/actions/runs/52841679484) uses the fixed publisher at `090de22` with all three stores enabled. At the ten-minute check the replacement still had no runner. Check that run before any further dispatch.

## 0.7.1 · Clip cursor and Save All memory failures

- **Observed.** With two live players, a two-hour window and about 3.7 GB of media, the purple range moved but clicking inside it and rewinding produced “Array buffer allocation failed”. Five Save All reports for roughly 260 seconds failed in 19–21 ms with zero passes. That points to preparation, before encoding or download. The old reports did not preserve the underlying exception. The shared offscreen page also logged a message deserialization error of unknown timing.
- **Isolation.** Refreshing one stream brought the combined buffered media below 400 MB. Both players still failed. Reloading the unpacked extension and refreshing both streams restored rewind before the patch. The running build had been 0.6.20 while the directory was 0.7.0. Their media code was identical. The evidence implicates allocation pressure in a shared process, but does not prove a specific limit, a leak, or the cause of the prior exports. An isolated unpatched browser could exceed 4 GB. Changing click handling or silently shortening the configured window would not address that evidence.
- **Change.** [Media storage](../src/media.ts) keeps the existing packet path for small rings. At 256 MiB per ring, eligible new frames use native compressed chunks, copied out on demand with original packet timing and sequence numbers. Tiny audio views and decoder descriptions can retain the entire input fragment, so copy them out of oversized backing stores. Preserve packets with side data and the existing fallback without WebCodecs. [Transcoding](../src/transcode-ring.ts) needs only a subset of packet fields. This trades some copying for less long-lived ArrayBuffer storage without changing quality, settings or requested duration.
- **Transient allocations.** [MP4 output](../src/mp4.ts) uses 256 KiB blocks for fragmented playback, 1 MiB for fast-start and 16 MiB for long saves. On an initial allocation refusal, step down by four before computing file offsets. Keep one size per file to preserve header patches. [Playback](../src/playback.ts) feeds MSE at most 1 MiB per append with a single timestamp offset. [Notices](../src/content.ts) explain the memory error and history loss. [Save reports](../src/export-job.ts) distinguish allocation failure during preparation from a later failure without retaining exception text.
- **Reproduction and checks.** With two Twitch tabs, click inside a paused purple range, compare its bounds and cursor, then try rewind in the other tab. On the reloaded local 0.7.1 build a click moved the paused cursor from 13.7 to 16.7 seconds with bounds fixed at 11.1–19.1. Rewind worked on the second player. No live stream was saved. TypeScript and 54 tests passed, including [storage, timing and simulated allocation refusals](../tests/media.test.mjs) and [early failure reporting](../tests/export.test.mjs). Isolated staged browser checks passed for [editor](../tests/editor.mjs) with `--boundary` and `--ffz`, [mixed exports and routing](../tests/export.mjs) and [Firefox](../tests/firefox.mjs) with both tracks decoded.
- **Stress check.** In a disposable Brave extension page, feed two engine workers repeated four-second generated H.264/AAC 720p60 fragments with advancing timestamps and two-hour windows. Hold about 245 MB in one and grow the other until 4.8 GB combined, periodically rendering 30-second seeks. Both workers rendered at peak. Prepared audio slices and finalized with source audio, then played and sought near the end of a 292-second Save All from the smaller ring and a 29-second clip from the larger one. FFZ processing was exercised separately. This accelerated test does not establish multi-hour stability or a full multi-GB download. Later allocations can still fail and native chunks still consume RAM.
- **Status.** 0.7.1 local only. Verified 23 Chromium and 21 Firefox files against staged builds and ZIPs by SHA-256. Confirmed the unpacked version in Brave and refreshed both tabs with permission. No store submissions or remote release.

## 0.7.1 · Storage threshold and MP4 block size measurements

- **Question.** Should every recording use WebCodecs chunks immediately, and do smaller output blocks cost time? The original short-window path can retain views into incoming bytes. [Native storage](../src/media.ts) involves copying compressed frames into chunks and back out for MP4 packaging. It also detaches small audio views. The 256 MiB per-player threshold is a heuristic to avoid this work on ordinary short buffers while limiting the growth of long-lived JavaScript buffers. These tests do not establish an optimal cutoff or lower total RAM.
- **Method.** In an isolated headless Brave worker, bundle the current ring in memory. Feed paired rings the same generated four-second 720p60 H.264 and AAC samples at about 6.4 Mbps, with advancing timestamps. Compare the actual threshold against forcing the native path from the first frame. Override only the [writer block size](../src/mp4.ts) in the benchmark bundle. Rotate the four combinations, discard warmups, and time preparation through final MP4 Blob creation on the keyframe-aligned lossless route. Output sizes matched. No FFZ processing, video conversion, disk writes, browser download or dialog time is included.
- **Results.** Below the threshold, ingesting four seconds took a median 1.1 ms with the ordinary path and 2.4 ms with native storage. In 12 timed runs per combination with the ordinary path, 16 MiB versus 1 MiB blocks took 3.0 vs 3.7 ms for eight seconds, 10.45 vs 14.35 ms for 30 seconds, and 40.05 vs 50.6 ms for 110 seconds. With native storage from the start, 30 seconds at 1 MiB took 24.8 ms. In a second test with 496 MB buffered and six runs per combination, ten minutes of Save All at the standard 16 MiB took 332 ms with the threshold vs 437 ms with native storage from the start. Forcing 1 MiB with the threshold took 388 ms.
- **Decision.** Keep the threshold and smaller short-output blocks. The added short-clip packaging time was small in absolute terms. Long output normally still uses 16 MiB. The separate 256 KiB fragmented playback writer does not set the export block size. These are synthetic results for one machine, not end-to-end save times. Documentation only.

## 0.7.1 · GitHub release and store submissions

- **Request and scope.** Publish the tested 0.7.1 changes and their benchmark notes to GitHub and submit updates to all three stores. The earlier local-only status describes the build before this release.
- **Verification.** TypeScript and all 54 local tests passed again. The [v0.7.1 release](https://github.com/TBloop/kekes-magic-rewind-and-clip-for-twitch/releases/tag/v0.7.1) points to `84778d5`. Both uploaded ZIP digests matched the verified local builds. Dispatched the [release workflow](https://github.com/TBloop/kekes-magic-rewind-and-clip-for-twitch/actions/runs/52883543235) from the tag so subsequent documentation changes cannot alter the build. Both builds, unit tests, packaged browser export checks and Firefox lint passed.
- **Outcome.** The publish step confirmed Chrome `PENDING_REVIEW`, Edge submitted for review and Firefox listed version 0.7.1 `unreviewed` with source attached. Those are submission results only. Check the individual dashboards for final decisions before considering any retry. No extension code or settings changed during publication.
