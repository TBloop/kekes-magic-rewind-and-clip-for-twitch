> **Archived report.** Read the [current handoff](../../HANDOFF.md) and [change history](../history.md) first. Instructions in this snapshot belong to the original session.
>
> Neon described the development tree based on 9893a07 before stabilization. The targets, commands and checklist reflect that session. Performance numbers are historical observations or estimates. The worker fallback, retries, edit holds and audio buffering have since changed.

# keke's Magic Rewind and Clip for Twitch - Complete Architecture, Save Pipeline & Verification Handoff

This document is a comprehensive technical handoff for an independent AI engineer/auditor reviewing **keke's Magic Rewind and Clip for Twitch** (specifically auditing all uncommitted changes since commit `9893a07` / `v0.6.16` as well as verifying the extension end-to-end).

- **Workspace path:** `.`
- **Git baseline:** `HEAD = 9893a07` (`v0.6.16`), with uncommitted local changes across 20 modified files and 2 new source files (`src/export-job.ts`, `src/transcode-ring.ts`). Keep `store-screenshots/` untracked. Do **not** commit, push, or publish to extension stores unless the user explicitly asks.
- **Supported targets:**
  - **Chromium MV3** (`dist/`): Chrome, Brave, Edge, Opera (requires Chromium 148+ for `message_serialization: "structured_clone"` and modern WebCodecs).
  - **Firefox MV3** (`dist-firefox/`): Firefox 142+, AMO ID `kekes-magic-rewind@tbloop.github.io`, must pass `addons-linter` with **0 errors, 0 notices, 0 warnings**.
- **Core product constraints:**
  - **100% local & privacy-first:** No external servers, no telemetry, no analytics, no remote requests, no unnecessary permissions.
  - **Zero idle overhead while watching:** **0% GPU** and **<1% CPU** during normal live viewing (only RAM for the rolling compressed packet buffer). Heavy work runs **only** when the user clicks Save Clip / Save All (or builds a short `<= 120s` looping preview while the clip editor is open).
  - **Zero resolution/FPS compromise:** Always preserves the stream's highest resolution and frame rate.
  - **Wide ad-blocker compatibility:** Must work cleanly alongside VAFT-style HLS/Worker ad-block scripts, uBlock scripts, and Tampermonkey iframe-replacement scripts (`https://player.twitch.tv/*`).

---

## 1. What the Extension Does (User-Facing Behavior)

1. **Instant Live Rewind (even when VODs are disabled):** Passively buffers incoming Twitch MSE video/audio fragments in RAM up to the user's configured rewind window (default `90s`, presets up to `2 hours`, or custom time).
2. **Unified Player Dock & Clip Timeline (`src/content.ts`, `src/player.css`):**
   - Injects a purple clip button into Twitch's native player control bar (without breaking Twitch's layout or icons).
   - Pressing rewind (`Shift+J` / `Shift+Left` by default), forward (`Shift+L` / `Shift+Right`), or Clip (`Shift+C`) opens a **unified floating Shadow DOM dock** that can be dragged from any empty UI space, resized from all 8 edges/corners (position & size persist), and expanded/minimized between a compact rewind bar and the full trim timeline.
   - Features a clickable seek bar covering the RAM buffer (with `"End of [span] buffer reached"` toast), clickable **Live** button with live-indicator dot at the right end of the seek bar, playback speed dropdown (`0.25x` to `2x`), seek-interval dropdown (`5s` to `30m`, two-way synced with popup settings), and an `X` close button.
   - **Replay takeover:** While rewound, the replay `<video>` takes over keyboard shortcuts (`J`/`L`/play/pause) so accidentally pressing `J`/`L` without `Shift` cannot control or unmute the underlying live Twitch player underneath.
   - **Initial clip selection:** Opening the clip editor highlights ~8 seconds around the viewed frame (avoiding Twitch Auto quality switches unless doing so would shrink below 5s) and loops strictly inside the selection handles from the first frame.
3. **Two Save Modes + Two Save Actions:**
   - **Save Clip (`Save clip...`)**: Opens OS Save As dialog (`saveAs: true`) for the trimmed purple range.
   - **Save All (`Shift+S` or popup/editor button)**: Saves the entire currently buffered window immediately without a Save As dialog (`saveAs: false`), snapping start to the first keyframe (`alignStart: true`).
   - **Normal Mode (`fastMode: false`, default):** Produces maximally compatible single-resolution **`avc1`** MP4 files starting cleanly at `0.000s` (no MP4 edit-list preroll quirks, plays everywhere including Discord, iOS, QuickTime, Premiere, Windows, browsers).
   - **Fast Mode (`fastMode: true`, opt-in setting with `?` tooltip):** Exports directly from the compressed stream buffer with zero video re-encoding - using MP4 edit lists for trimmed starts and lossless **`avc3`** (in-band SPS/PPS on keyframes) to stitch multi-quality H.264 streams in seconds.
   - **Minimized Saving UX:** Clicking Save immediately returns playback to the **live stream** (`player.live()`), minimizes the dock to a compact `"Saving..."` progress bar with a **Cancel** button, and prompts `"Are you sure you wish to cancel? All saving progress will be lost."` before aborting.
4. **Optional FFZ Audio Compressor:** When enabled and FrankerFaceZ's compressor is active on the Twitch `<video>` element, reads its threshold/knee/ratio/attack/release/gain and applies matching offline Web Audio `DynamicsCompressorNode` + `GainNode` processing to the saved MP4 (even when the Twitch player is muted).
5. **RAM Management & Popup (`src/ui.ts`, `src/memory.ts`):** Shows estimated RAM by bitrate, live `"Actual Current RAM Usage"` across open Twitch tabs, caution icons and confirmation modal for large windows (`>= 1h` when exceeding 10% of system RAM or when RAM is unknown, e.g. Firefox), and automatic 2-minute fallback if the custom window box is left empty on close.

---

## 2. Process Topology & Module Map

```mermaid
flowchart TD
    subgraph Page["Twitch Tab (twitch.tv or player.twitch.tv iframe)"]
        TAP["src/tap.ts (MAIN world)<br/>Observes MediaSource, SourceBuffer,<br/>Worker MediaSourceHandle, FFZ params"]
        CONT["src/content.ts + src/capture.ts + src/playback.ts (ISOLATED world)<br/>Shadow DOM UI, ad detection, MSE replay,<br/>port client (NO multi-GB Blobs here)"]
        TAP -->|"Chromium: CustomEvent 'twr:mp4-v1'<br/>Firefox: MessageChannel transferable"| CONT
    end

    subgraph MediaHost["Chromium: Offscreen Doc (src/offscreen.ts) / Firefox: Background Event Page (src/background.firefox.ts)"]
        HOST["Port Router + Blob URL Registry + OfflineAudioContext host"]
        JOB["src/export-job.ts<br/>runExportJob() + createWorkerBridge()"]
        AUD["src/audio.ts<br/>prepareAudioStream() / OfflineAudioContext / AudioSampleSource"]
        FB["src/transcode.ts<br/>compatible() fallback transcoder"]
        HOST --> JOB
        JOB --> AUD
        JOB --> FB
    end

    subgraph Worker["Dedicated Per-Tab Worker (src/engine.ts)"]
        ENG["src/engine.ts<br/>Sequential ingest queue + AbortController per job"]
        RING["src/media.ts<br/>Fragments + Ring + selectExportRuns() + muxLossless()"]
        TRING["src/transcode-ring.ts<br/>Direct-from-Ring GPU VideoDecoder -> VideoEncoder"]
        MP4["src/mp4.ts<br/>ChunkedBlobTarget (16 MB) + AudioStreamReader"]
        ENG --> RING
        RING --> TRING
        RING --> MP4
        TRING --> MP4
    end

    subgraph BG["Chromium Only: Service Worker (src/background.ts)"]
        SW["chrome.offscreen.createDocument()<br/>chrome.downloads.download() / show()<br/>chrome.system.memory.getInfo()"]
    end

    CONT <-->|"chrome.runtime.Port 'rewind-buffer'<br/>(raw chunks, stats, export-job requests/progress)"| HOST
    JOB <-->|"Worker postMessage (negative job IDs)<br/>+ MessageChannel live audio stream"| ENG
    HOST -->|"Chromium: download-url (blob: URL)<br/>Firefox: direct chrome.downloads.download()"| SW
```

### Why This Process Split Matters
- **Why multi-GB Blobs NEVER touch `content.ts` or `background.ts`:** Sending large `Blob`s over `chrome.runtime.Port` or `chrome.runtime.sendMessage` in Chromium previously caused `"Could not deserialize message"` errors and unnecessary IPC copies. Keeping `engine.js`, `export-job.ts`, `audio.ts`, and `URL.createObjectURL(blob)` inside the **same extension process** (`offscreen.html` on Chromium, background event page on Firefox) ensures Blobs stay local and only a tiny `blob:` URL string crosses to `background.ts` for `chrome.downloads.download()`.
- **Why one Worker per Twitch tab:** Closing or navigating away from a Twitch tab disconnects `rewind-buffer`, triggering `worker.terminate()` and instantaneously reclaiming gigabytes of RAM.
- **Why `offscreen.html` hosts `audio.ts` instead of `engine.js`:** Web Audio's `OfflineAudioContext` and `DynamicsCompressorNode` do not exist inside Web Workers; they require a DOM Window context (`offscreen.html` in Chromium, background page in Firefox).
- **Chromium vs Firefox build differences ([build.mjs](../../build.mjs)):**
  - `build.mjs` compiles `tap`, `content`, `popup`, `background` (Chromium only) as standalone IIFEs, and bundles the `media` contexts (`engine` + `offscreen` on Chromium; `engine` + `background.firefox` on Firefox) as shared ES modules so `mediabunny` (`mp4.js`, ~396 kB) is packaged only once.
  - For Firefox (`--firefox`), `build.mjs` strips `offscreen.html`, `minimum_chrome_version`, `message_serialization`, `offscreen`, and `system.memory`, switches `background` to `{ scripts: ['background.js'], type: 'module' }`, and injects `browser_specific_settings.gecko`.

### Complete Source File Index
| File | Role |
| --- | --- |
| [public/manifest.json](../../public/manifest.json) | MV3 manifest (`all_frames: true` on `https://player.twitch.tv/*` for embed ad-blockers; `structured_clone` on Chromium 148+). |
| [build.mjs](../../build.mjs) | Vite dual-target builder for `dist/` (Chromium) and `dist-firefox/` (Firefox). |
| [src/tap.ts](../../src/tap.ts) | `MAIN`-world MSE/Worker tap (512 KB worker bootstrap cap & depth-5 handle scan for VAFT compatibility) + FFZ compressor reader. |
| [src/capture.ts](../../src/capture.ts) | `ISOLATED`-world packet filter, ad-banner detector, `rewind-buffer` port client, `exportMedia()` / `renderSegments()`. |
| [src/content.ts](../../src/content.ts) | Shadow DOM player overlay, unified dock/editor UX, `saveClip()`, `saveAllBuffer()`, `playRange()` preview loop, keyboard takeover. |
| [src/playback.ts](../../src/playback.ts) | Rolling MSE replay player & clip-loop video switcher overlaying Twitch's `<video>`. |
| [src/clip.ts](../../src/clip.ts) | `ffz()` settings reader + `ClipRender` cache for short `<= 120s` editor loop previews. |
| [src/range.ts](../../src/range.ts) | Timeline math: initial ~8s selection avoiding Auto cuts, viewport panning/zooming, `stamp()`. |
| [src/engine.ts](../../src/engine.ts) | Dedicated per-tab Worker entrypoint: sequential `Ring` ingest queue + concurrent export execution + per-job `AbortController`. |
| [src/media.ts](../../src/media.ts) | `Fragments` box reassembler, `Ring` rolling GOP buffer, anti-duplicate/ad-blocker guards, `selectExportRuns()`, `buildAvc3Plan()`, `muxAudioSlices()`, unified `muxLossless()`. |
| [src/mp4.ts](../../src/mp4.ts) | Zero-copy `ChunkedBlobTarget extends Target` (16 MB chunks + patch queue) and `AudioStreamReader` (`MessagePort` consumer). |
| [src/audio.ts](../../src/audio.ts) | Shared `decodeAudioSlices()`, parallel 10s `OfflineAudioContext` FFZ compressor, `prepareAudioStream()` live packet streamer, `normalizeAudioSlices()`, `compressAudioOnly()`, `compress()`. |
| [src/transcode-ring.ts](../../src/transcode-ring.ts) | Direct-from-Ring in-worker WebCodecs `VideoDecoder` -> `VideoEncoder` GPU transcoder with live `AudioStreamReader` pacing and `hw -> sw` fallback. |
| [src/transcode.ts](../../src/transcode.ts) | Segment-Blob fallback transcoder (`compatible()`) with `runDirectPass` (raw WebCodecs) and `runFallbackPass` (`mediabunny` `VideoSampleSource`). |
| [src/export-job.ts](../../src/export-job.ts) | Shared Chromium/Firefox export orchestrator (`runExportJob()`, `createWorkerBridge()`, `finishSegments()` fallback). |
| [src/offscreen.ts](../../src/offscreen.ts) | Chromium offscreen document: per-tab worker hosting, `export-job` execution, `blob:` URL management, legacy preview RPCs. |
| [src/background.ts](../../src/background.ts) | Chromium service worker: offscreen lifecycle, `chrome.downloads`, `chrome.system.memory`, popup/tab coordination. |
| [src/background.firefox.ts](../../src/background.firefox.ts) | Firefox MV3 background event page combining `background.ts` + `offscreen.ts`. |
| [src/ui.ts](../../src/ui.ts) / [src/popup.ts](../../src/popup.ts) | Extension popup settings UI, Save All button, custom window input, RAM warning modal, Fast Mode toggle. |
| [src/shared.ts](../../src/shared.ts) / [src/memory.ts](../../src/memory.ts) | Shared types, defaults, keybindings, filename formatting, RAM warning threshold math. |

---

## 3. Deep Dive: Capture, Ad-Blocker Compatibility & `Ring` Buffer

### 3.1 MSE Capture (`src/tap.ts` -> `src/capture.ts`)
- Twitch can feed `<video>` either via a main-thread `MediaSource` (`blob:` URL) or a dedicated player `Worker` transferring a `MediaSourceHandle` to `video.srcObject`.
- `src/tap.ts` hooks both paths. For Worker-based players, it proxies `window.Worker` and appends `observeWorker()` to JavaScript bootstrap Blobs up to **512 KB** (raised from 16 KB so VAFT-patched player workers aren't missed) and scans up to **depth 5** for `MediaSourceHandle` objects.
- On Chromium, `tap.ts` dispatches synchronous `CustomEvent('twr:mp4-v1')` (`capture.ts` immediately copies accepted bytes). On Firefox, `MAIN -> ISOLATED` `CustomEvent` detail TypedArrays hit Xray wrapper restrictions, so `tap.ts` establishes a private `MessageChannel` (`twrConnect`) and transfers `ArrayBuffer`s.
- For iframe-replacement ad-blockers (e.g. Tampermonkey scripts that replace `div.video-player__container` with `<iframe src="https://player.twitch.tv/?channel=...">`), `manifest.json` injects `tap.js` and `content.js` with `"all_frames": true` on `https://player.twitch.tv/*`, and `findPlayer()` in `capture.ts` accepts videos directly when `location.hostname === 'player.twitch.tv'`.

### 3.2 Reassembly & `Ring` Timeline (`src/media.ts`)
- `Fragments.feed(data)` buffers arbitrarily split MP4 boxes per `SourceBuffer` key (`s1`, `s2`, ...) and yields complete `ftyp + moov + moof + mdat` fragments whenever an `mdat` finishes.
- `Ring.ingest(raw)` demuxes each fragment with `mediabunny` (`BufferSource`), extracting video and audio `EncodedPacket`s and mapping their raw MSE timestamps onto a continuous, monotonic stream timeline via `t = rawTime + this.shift`.
- **Groups:** Video is stored in `this.groups: Group[]`, where every `Group` begins with a keyframe (`packet.type === 'key'`), stores `v = { codec, config }`, `start`, `end`, `cut` (ad/discontinuity gap flag), `changed` (`!compatible(prev.v, v)`), and `bytes`. Audio is stored in `this.sounds: Sound[]` (with an `audioHead` index compacted every 512 discarded packets).

### 3.3 Why Real Twitch Streams Used to Produce Fake Quality Cuts & Loops (And How It's Fixed)
Real Twitch recordings (especially with ad-blockers or Twitch Auto ABR) hit four nasty MSE patterns:
1. **Concurrent secondary `SourceBuffer`:** An ad-blocker backup stream or mini-player appends lower-res chunks on a second `SourceBuffer` key while the primary `1080p60` `SourceBuffer` is active.
   - *Fix (`Ring.ingest`):* Tracks `activeVideoKey`, `activeVideoAt`, `activeVideoPixels`, and `activeAudioKey`. Any concurrent second key with `px <= activeVideoPixels` within **15 seconds** of primary activity is ignored (`rejectedKey = true`). A genuine higher-res upgrade or a >15s player swap is accepted cleanly.
2. **Overlapping GOP re-appends (ABR / ad-blocker backup overwriting timeline):** Twitch MSE often re-appends a 2-6s GOP at an earlier `rawTime` (`delta` in `[-15s, -0.05s]`). Previously, `delta < -1.25` called `this.cut()`, which shifted the re-appended GOP *forward* onto the end of the timeline, creating repeated/looping footage AND a fake quality break!
   - *Fix (`Ring.picture`):* Checks `existing = this.groups.findLast(g => g.start <= candidate + 0.1 && g.end > candidate + 0.05)`:
     - If `pixels(v) <= pixels(existing.v)`: sets `this.dropOverlap = true` and drops the redundant lower/equal-res GOP (and its paired audio).
     - If `pixels(v) > pixels(existing.v)`: calls `this.trimTail(candidate, 0.05, 0.005)` to cleanly replace the lower-res tail in-place without repeating time.
3. **Sub-quarter-second `changed` zombie stubs:** When `trimTail()` truncated a low-res group before an in-place upgrade, a tiny `< 0.25s` tail could remain marked `changed: true`.
   - *Fix (`Ring.trimTail`):* Pops the tail group if `!tail.video.length || (tail.changed && tail.end - tail.start < 0.25)`.
4. **Non-semantic `avcC` differences across Twitch CDN edges:** Switching CDN edge servers can change reserved/trailing bytes in `avcC` or uppercase/lowercase the codec string (`avc1.64002a` vs `avc1.64002A`) even though the SPS and PPS NALUs are byte-identical.
   - *Fix (`compatible(x, y)`):* Case-insensitive codec comparison + semantic comparison of parsed H.264 SPS + PPS NALUs via `avcParameterSets()`.

---

## 4. Deep Dive: Complete End-to-End Save Pipeline

```mermaid
sequenceDiagram
    participant Tab as content.ts (Tab)
    participant Host as export-job.ts (Offscreen / FF BG)
    participant Aud as audio.ts (DOM OfflineAudioContext)
    participant Wkr as engine.ts / media.ts / transcode-ring.ts (Worker)
    participant DL as chrome.downloads

    Tab->>Tab: player.live(), minimize dock to Saving bar<br/>(Save All also pins capture.holdForClip)
    Tab->>Host: port.postMessage({ type: 'export-job', id, request })
    Host->>Wkr: export-prepare (negative job ID)
    Wkr->>Wkr: Ring.selectExportRuns() -> VideoRun[] + piecewise aligned Audio[]
    alt Lossless w/o audio prep (Save All or Fast Mode, FFZ off, uniform audio)
        Wkr->>Wkr: renderSegments(fastStitch=fastMode) -> muxLossless() -> ChunkedBlobTarget
        Wkr-->>Host: { kind: 'segments', segments }
    else Audio prep needed OR Direct-from-Ring GPU transcode
        Wkr->>Wkr: muxAudioSlices() (ONLY tiny audio track, ~70 MB/hr)<br/>Caches finalize() closure in prepared map
        Wkr-->>Host: { kind: 'audio-only', jobId, audioSlices, needsNormalize, reencode, meta }
        opt FFZ enabled OR audio config changed (!audioConsistent)
            Host->>Aud: prepareAudioStream(audioSlices, duration, profile) (<15ms validation)
            Host->>Host: Create MessageChannel (port1 -> audio.ts, port2 -> engine.js)
        end
        par Streaming Audio Producer (if needed)
            Host->>Aud: streamer.run(port1) -> 10s OAC chunks (12x parallel) -> AudioSampleSource(NullTarget)
            Aud-->>Wkr: Batched 128-packet ArrayBuffers over MessagePort
        and Video Mux or GPU Transcode (starts immediately!)
            Host->>Wkr: export-finish (jobId, transfer [port2])
            alt reencode == false (Lossless single-res OR Fast Mode avc3)
                Wkr->>Wkr: muxLossless() interleaves video LIVE as audio batches arrive -> ChunkedBlobTarget
            else reencode == true (Normal Mode trimmed clip or multi-quality stitch)
                Wkr->>Wkr: transcodeFromRing() (hw VideoDecoder -> hw VideoEncoder -> ChunkedBlobTarget)<br/>with 4s audio pacing & AudioStreamReader(retain=true)
            end
            Wkr-->>Host: Final MP4 Blob
        end
    end
    Host->>DL: URL.createObjectURL(blob) -> chrome.downloads.download() -> revoke URL
    Host-->>Tab: { id, result: ExportSummary }
    Tab->>Tab: Close dock/bar, show saved toast with "Open folder"
```

### 4.1 Unified Planning & Piecewise Timeline Alignment (`Ring.selectExportRuns`)
- **Old bug:** Previously `selectTranscodeRuns()` and `renderSegments()` took `stats.qualityChanges` timestamps (`cuts`), built `[start, ...cuts, to]`, and called `selectRange()` per interval. If Twitch had a `> 60ms` frame gap right before a quality change, `selectRange()` hit `stop < to - 0.06` and crashed the export with `"The selection crosses a quality change or expired video"`. Furthermore, `transcodeFromRing()` packed video runs tightly (`offset += runSpan`) while audio used raw `frame.t - clipStart`, causing A/V drift across gaps.
- **Current design:** `selectExportRuns(from, to, alignStart)` walks `this.groups` directly from `first` to `last`, grouping consecutive `compatible()` groups into `runs[]`.
  - For each run `idx`:
    - `decodeStart = gs[0].start`
    - `start = idx === 0 ? (alignStart ? decodeStart : Math.max(decodeStart, effectiveFrom)) : decodeStart`
    - `rawStop = Math.min(end, gs.at(-1)!.end, nextStart)` (clamped to `nextStart` so sub-frame tail overlap never collides with the next run).
    - Video output timestamps: `outT = run.outOffset + (f.t - run.start)`. Notice that for `idx === 0` with `decodeStart < start`, leading preroll frames naturally get negative `outT` (creating a valid MP4 edit list in lossless mode, or being decoded-and-discarded in `transcodeFromRing`).
    - Audio packets in `[start, rawStop)` get `outT = run.outOffset + Math.max(0, s.t - start)` with monotonic deduplication (`outT <= lastAudioOutT`).
    - `outOffset += rawStop - start`.
    - `meta.start = runs[0].start`, `meta.end = meta.start + outOffset`, so `meta.end - meta.start === totalDuration` always matches the exported MP4 duration.
  - Checks `audioConsistent = !firstA || audio.every(s => compatible(firstA, s.a))` for **both** multi-quality AND single-quality saves. If `!audioConsistent`, routes audio through normalization instead of silently dropping half the audio track.

### 4.2 Fast Mode Lossless `avc3` Multi-Quality Stitching (`buildAvc3Plan` + `muxLossless`)
- **How it works:** Standard `avc1` MP4 puts one static `avcC` (SPS/PPS) in the file header, which breaks if resolution changes mid-file. ISO/IEC 14496-15 **`avc3`** allows SPS/PPS NALUs to appear **in-band** right before keyframes.
- `buildAvc3Plan()` verifies every run is `avc` with valid 4-byte NALU length prefix (`(b[4] & 3) === 3`). It extracts 4-byte length-prefixed SPS + PPS NALUs via `avcParameterSets(desc, allowEmpty)` (supporting already-`avc3` streams where `numSps = 0, numPps = 0` via `allowEmpty = true` when codec starts with `avc3.` or keyframes already contain NAL type 7 via `hasInBandSps()`).
- Sets the track header config to the highest-resolution run's config with codec rewritten `avc1.* -> avc3.*`, and in `muxLossless()`, prepends the active run's SPS+PPS bytes before any keyframe that lacks an in-band SPS.
- **Verified compatibility:** Decoded 4,200/4,200 frames (`1080p60 -> 720p60 -> 1080p60`) with zero errors and dynamic resolution switching in **Windows 11 Media Foundation**, **Brave/Chrome**, **Firefox 161**, **VLC**, and **FFmpeg**. (Apple QuickTime/iOS/Discord embeds can reject `avc3`, which is why Normal Mode still produces strict single-resolution `avc1`.)

### 4.3 Direct-from-Ring GPU Transcoder (`src/transcode-ring.ts`)
- **Why it replaced segment-Blob transcoding as the primary path:** Previously, `engine.js` muxed a 2.7 GB intermediate MP4 Blob (`Preparing...`), sent it to `offscreen.html`, and `mediabunny` re-demuxed it via `BlobSource` (~8.1 GB peak RAM on 1h -> Chromium Blob disk spill + Windows pagefile thrashing -> decode dropped from 970 fps to 589 fps).
- **How `transcodeFromRing()` works:**
  - Runs inside `engine.js` directly on `plan.runs` (already-demuxed in-memory `EncodedPacket`s).
  - Upfront checks `VideoDecoder.isConfigSupported` (`prefer-hardware`, fallback `no-preference`) for every run, and `VideoEncoder.isConfigSupported` (`avc1.6400XX` -> `4d` -> `42`, auto-computed AVC level hex via `avcLevelHex`, `prefer-hardware` + `no-preference` fallback, `latencyMode: 'quality'`, `avc: { format: 'avc' }`).
  - **B-frame / preroll handling:** Computes `baseT = Math.min(run.decodeStart, ...run.frames.slice(0, 16).map(f => f.t))` and feeds strictly non-negative timestamps `(f.t - baseT) * 1e6` to `VideoDecoder`. On decoder output (reordered in PTS order), `localSec = decSec - (run.start - baseT)`; frames with `localSec < -0.0005` are discarded as preroll, and valid frames emit at `ts = run.outOffset + Math.max(0, localSec)`.
  - **Monotonic DTS guard:** Drops any duplicate/overlapping frame where `ts < lastTs + minStep` (`minStep = 0.5 / Math.round(fps)`), eliminating non-monotonic DTS warnings across ad cuts.
  - **Zero-copy GPU->GPU path:** When a decoded frame matches target `width x height`, it passes straight from `VideoDecoder` into `VideoEncoder` in VRAM (wrapping timestamp/duration only when changed, never touching CPU memory or canvas). Only mismatched lower-res runs draw letterboxed (`contain`) onto an `OffscreenCanvas`.
  - **Backpressure & pacing:** Bounds `decodeQueueSize < 16`, `encodeQueueSize < 16`, `pendingMux < 128`, forces clean keyframes every 2 seconds and on run boundaries, and notifies `pumpAudio` every 16 frames so audio stays within `videoTs + 4s` (keeping `mediabunny`'s `isobmff-muxer` `sampleQueue` tiny instead of growing to 168k packets and triggering $O(N^2)$ `Array.shift()`).
  - **Fallback chain:** `hwEncCfg` -> `swEncCfg` (replaying retained audio from `AudioStreamReader`!) -> if worker WebCodecs fails completely, `export-job.ts` falls back to `renderSegments()` -> `src/transcode.ts` (`compatible()` -> `runDirectPass` -> `runFallbackPass`).

### 4.4 Parallel Streaming FFZ / Normalized Audio (`src/audio.ts` + `AudioStreamReader`)
- `decodeAudioSlices()` is the single shared PCM decoder/resampler: reads `AudioSampleSink` in a single pass, handles mono/stereo, linear-resamples if `s.sampleRate !== rate`, snaps 2-sample timestamp jitter (`Math.abs(framePos - expectedFrame) <= 2`), and emits exact-length PCM blocks.
- `renderCompressedAudio()` feeds **10-second** blocks with **1.5s-4s** carry-over warmup (`Math.min(4, Math.max(1.5, profile.release * 4))`) into up to **12 concurrent `OfflineAudioContext`s**, each containing a **single** `AudioBufferSourceNode` -> `DynamicsCompressorNode` -> `GainNode`, and trims `lead + ahead` (`0.006s` Web Audio compressor lookahead) on output.
- `prepareAudioStream()` validates tracks + encoder upfront (`<15ms`), runs `AudioSampleSource` attached to `mediabunny`'s `NullTarget` (reusing all of `mediabunny`'s AAC priming-shift probing & WebKit/Firefox codec workarounds with zero output file), and intercepts `onEncodedPacket(packet, meta)` to stream 128-packet batches (`packet.data.slice().buffer` transferred zero-copy) over `MessagePort`.

### 4.5 Zero-Copy `ChunkedBlobTarget` (`src/mp4.ts`)
- Subclasses `mediabunny`'s `Target` directly (bypassing `StreamTarget._write`'s per-packet `data.slice()`, `_flush()`'s coalescing allocation/copy, and `WritableStream`).
- `_write(data, pos)` copies directly into 16 MB `Uint8Array` chunks; chunks `index > 0` freeze into `new Blob([buf])` immediately when full (keeping JS heap under ~32 MB even for 3 GB files). Chunk `0` stays mutable for `mdat`-size backpatching. Any out-of-order write into an already-frozen `Blob` chunk buffers into `this.patches` and merges asynchronously in `_flush()` / `_finalize()`.
- **Critical `mediabunny` lifecycle detail:** `Output.finalize()` calls `target._finalize()` and then `target._close()` -> `target._release()` *before* returning. Therefore `_finalize()` constructs and stores `this.blob` (and clears `chunks`/`patches`), while `_release()` only clears `chunks`/`patches` without touching `this.blob`.

---

## 5. Benchmarks & Ruled-Out Ideas (Measured on Windows 11, Brave 159, 30-Core CPU, 1x NVENC GPU)

| Component / Path | Before | After | Notes |
| --- | --- | --- | --- |
| FFZ audio compression (5 min 48kHz stereo AAC) | 53.9 s | **2.7 s** (~20x faster) | Now streams in parallel -> **0s** added to Normal Mode re-encode; **~22-25s** for 1h Fast Mode + FFZ (pinned to Windows MFT AAC 1-thread ceiling). |
| `OfflineAudioContext` stage (5 min) | 284 ms (6x15s) | **125 ms** (parallel 10s) | No longer the bottleneck; Windows MFT AAC encode is ~1.86s / 5 min (~75% of audio time). |
| Lossless MP4 muxing (15 min 592 MB, scaled to 1h ~2.4 GB) | 1,057 ms (4.23s/hr) | **451 ms (1.80s/hr)** | `ChunkedBlobTarget` (raw memcpy floor is 326 ms / 1.30s/hr). |
| Fast Mode multi-quality stitch (70s `1080p60->720p60->1080p60`) | ~15 s (re-encode) | **164 ms** (~90x faster) | Lossless `avc3`, 4,200/4,200 frames decoded cleanly on Win11 MF, Brave, Firefox, FFmpeg. |
| Normal Mode 1080p60 GPU transcode (60s) | 282 fps (`BlobSource` + 4MB `StreamTarget`) | **396 fps** (+40.4%) | Hits 99% of 399 fps physical NVENC ceiling; **-2.7 GB** peak RAM on 1h saves; 0s `Preparing...` wait. |

### Expected Wall-Clock Save Times (1080p60)
- **Save All / Fast Mode (no FFZ, single or multi-quality H.264):** `< 1s` (5m) | `~2-5s` + disk write (1h)
- **Save All / Fast Mode + FFZ audio:** `~2.5s` (5m) | `~22-25s` + disk write (1h)
- **Normal Mode full re-encode (strict `avc1`, with or without FFZ):** `~45s` (5m) | `~9 min` (1h, 216,000 frames @ 396 fps NVENC physical floor)

### Creative Ideas Tested & Deliberately Ruled Out
1. **2x parallel NVENC encoders:** Benchmarked 397 fps combined vs 399 fps single (1 physical NVENC chip).
2. **`latencyMode: 'realtime'` on NVENC:** Benchmarked slower (384 fps vs 396 fps for `'quality'`).
3. **`swDec + hwEnc`:** Benchmarked much slower (252 fps vs 396 fps) due to CPU->GPU texture uploads.
4. **Parallel WebCodecs AAC encoding (4-8 encoders / 4-8 Workers):** Benchmarked zero scaling (`1x = 1864ms`, `4x = 1773ms`, `8x workers = 1762ms` per 5m) because Windows Media Foundation serializes AAC encoding onto a single thread. `Opus` scaled linearly (`4x = 639ms` / ~7.7s/hr), but Opus-in-MP4 loses audio in QuickTime/iOS/older editors, so AAC remains primary.
5. **Smart Rendering `avc1` (re-encode only leading partial GOP or short dip, splice via multi-`stsd` or multi-SPS `avcC`):** Chrome, Firefox, and Windows Media Foundation frequently freeze/corrupt on multi-`stsd` or shifting `seq_parameter_set_id` inside `avc1`. Keeping Normal Mode single-SPS `avc1` and Fast Mode `avc3` is the clean, honest split.
6. **File System Access API (`showSaveFilePicker`):** Breaks zero-prompt `Save All`, breaks `"Open folder"` (`chrome.downloads.show`), and cannot open seamlessly from offscreen/background without user gesture constraints.

---

## 6. Adversarial Audit Checklist (Things to Watch Out For & Try to Break)

Please inspect these specific high-risk areas closely:

### A. Concurrency, Retries & Error Propagation in Streaming Audio
1. **`hwEncCfg -> swEncCfg` retry race in [src/transcode-ring.ts](../../src/transcode-ring.ts):**
   - Look at `runPass(hwEncCfg)` catching an error and calling `runPass(swEncCfg)` with the SAME `audioReader` (`retain = true`).
   - **Check:** Inside `runPass`, `await Promise.all([encodeVideo(), pumpAudio()])` waits for BOTH to settle before throwing, or does `Promise.all` reject as soon as `encodeVideo()` rejects while `pumpAudio()` is STILL running?!
   - **POTENTIAL SUBTLE RACE TO VERIFY:** If `encodeVideo()` throws first, `encodeVideo()`'s `finally` sets `videoDone = true; notifyAudio()`. `Promise.all` immediately rejects BEFORE `pumpAudio()` finishes draining the remaining packets from `audioReader.packets()`! Then `catch` calls `runPass(swEncCfg)`, which starts a SECOND `pumpAudio()` iterating `audioReader.packets()` concurrently with the dying first `pumpAudio()`! Verify whether the first `pumpAudio()` can still touch closed `sound` (throwing an unhandled rejection!) or interfere with `audioReader.waiters`! (Passing a per-pass `AbortController` that aborts `pumpAudio()` when `encodeVideo()` fails and awaiting `pumpAudio().catch(() => {})` before starting `swEncCfg` would completely close this if it can happen!)
2. **Error before `meta` vs mid-stream error in `AudioStreamReader` ([src/mp4.ts](../../src/mp4.ts)) & [src/export-job.ts](../../src/export-job.ts):**
   - What if `streamer.run(ch.port1)` throws before sending `{ type: 'meta' }` or after 2 batches? Verify `videoPromise` wakes from `waitMeta()`/`packets()`, does not deadlock `Promise.all([videoPromise, audioPromise])`, triggers the fallback path cleanly, sets `audioWarning` if `wantsFfz`, and does not leak `Input`s or `MessagePort`s.
   - What if `audioSlices` has audio frames, `prepareAudioStream()` succeeds, but `AudioSampleSource` emits 0 packets (e.g. corrupt silent track) and sends `{ type: 'end' }` without `{ type: 'meta' }`? `waitMeta()` returns `null` -> verify both `muxLossless` and `transcodeFromRing` handle `meta === null` cleanly (producing video-only without hanging).
3. **`AudioStreamReader.wait()` abort listener cleanup ([src/mp4.ts](../../src/mp4.ts)):**
   - Check what happens if `signal` aborts while a `wait()` promise is pending: `onAbort` rejects the promise, and the stale callback remains in `this.waiters` (harmless because resolving an already-rejected promise is a no-op, and `close()` clears `waiters`), just verify no memory growth or double-reject.

### B. `ChunkedBlobTarget` Edge Cases ([src/mp4.ts](../../src/mp4.ts))
1. **Cross-chunk backpatching & `fastStart: 'in-memory'` > 16 MB:** Verify `applyPatches()` when `mediabunny` writes a `> 16 MB` file with `fastStart = true` (e.g. 60-120s 1080p60 clip = 45-90 MB) AND verify `chunk 0` -> `chunk 1` boundary writes.
2. **Non-contiguous sparse writes / `totalLength` tracking:** What if `_write` writes at a `pos` beyond `totalLength`, leaving a gap? (Our `toBlob()` fills missing chunk indices with zeroed `Uint8Array(len)`, and within a chunk `new Uint8Array(CHUNK_SIZE)` is already zero-initialized.)
3. **Wait: What if `_write` writes to an `existing instanceof Blob` AND `applyPatches` runs in `_flush()`, then a SECOND write happens into the same chunk?** `applyPatches()` re-freezes `index > 0` into a `Blob`, so a subsequent write goes back into `this.patches` cleanly. Check that `this.patches` order preserves overwrite semantics (yes, `list` is FIFO).
4. **Wait: Check `mediabunny` `fastStart: false` 32-bit vs 64-bit `mdat` size on > 4 GB files:** Check if `mediabunny` handles `> 4 GB` (`2^32`) `mdat` boxes cleanly on a 2-hour high-bitrate stream.

### C. Timeline, Preroll & Codec Edge Cases ([src/media.ts](../../src/media.ts), [src/transcode-ring.ts](../../src/transcode-ring.ts))
1. **Negative preroll timestamps in `muxLossless()` with `AudioStreamReader`:** When `idx === 0` has `decodeStart < start`, `entries[i].outT` starts negative (e.g. `-1.4s`), while `AudioStreamReader` emits packets starting at `0.000s`. Verify `vTs <= aTs` emits all video preroll frames first and `mediabunny` writes a valid MP4 edit list (`elst`).
2. **Multi-run `avc3` with preroll on `runs[0]`:** Check `buildAvc3Plan()` when `runs[0]` has `decodeStart < start` (Fast Mode trimmed clip crossing a quality change). Verify `runs[0]` preroll timestamps (`0 + (f.t - r.start) < 0`) and `runs[1]` timestamps (`r.outOffset + (f.t - r.start)`) are strictly monotonic and decode cleanly.
3. **Multi-quality where `runs[0]` has a gap before `runs[1]` AND `FFZ` is OFF in `renderSegments(fastStitch=false)`:** Check line 1179 of `src/media.ts`: `runAudio` filters by `r.outOffset` and shifts `outT - r.outOffset`, and `start`/`end` on `Result` are `r.start`/`r.stop`. Verify `finishSegments()`'s `end - start` matches `sum(seg.end - seg.start)` when there's a gap!
   - **CHECK THIS CAREFULLY!** Look at `src/export-job.ts` line 303: `const start = segs[0].start; const end = segs.at(-1)!.end;` vs `compatible()`'s `totalDuration = valid.reduce((s, seg) => s + seg.duration, 0)`! If there was a gap between `segs[0].end` (`3.0`) and `segs[1].start` (`3.25`), `end - start` (`6.25`) differs from `totalDuration` (`6.0`) by `0.25s` in `finishSegments()`'s fallback `compress(outBlob, ..., end - start)` and toast duration! Good thing to check and tighten if needed!
4. **Audio-only / Video-only streams:** Check what happens when a stream has no audio (`plan.audio.length === 0`) across all 4 modes (Save Clip / Save All x Normal / Fast Mode, FFZ on/off).
5. **B-frame reorder window in `transcode-ring.ts`:** `baseT` inspects `run.frames.slice(0, 16)`. Verify whether any H.264 stream on Twitch can have a B-frame PTS earlier than the first 16 packets, and verify `rawFrame.duration` fallback when WebCodecs leaves `rawFrame.duration === null`.
6. **HEVC / AV1 streams on Twitch Enhanced Broadcasting:** Verify `buildAvc3Plan()` returns `null` for HEVC/AV1 (falling back to GPU transcode on Chromium, or clean error message on Firefox where HEVC WebCodecs decode is unavailable).

### D. Lifecycle, Cancellation & UI Edge Cases ([src/content.ts](../../src/content.ts), [src/engine.ts](../../src/engine.ts), [src/offscreen.ts](../../src/offscreen.ts), [src/background.firefox.ts](../../src/background.firefox.ts))
1. **Cancel while `Save All` is running with `holdBuffer = true`:** Look at `cancelActiveExport()` in `src/content.ts`: `saveAllBuffer()`'s `finally` runs `if (holdBuffer && !selection) capture.holdForClip()` when `capture.exportMedia()` rejects on abort. Verify `holdForClip()` is ALWAYS cleared even if `cancelActiveExport()` resets `activeExportId` before the rejection settles!
2. **Cancel during `export-prepare` vs `export-finish`:** In `src/engine.ts`, `export-prepare` stores `prepared.set(id, ...)` before `audioSlicesPromise` resolves; if `cancel` arrives between `export-prepare` resolving and `export-finish` being sent, `export-job.ts` calls `bridge.releaseExport(jobId)`. Verify no leaked closures ever remain in `prepared`.
3. **Concurrent `ring.ingest(m)` during `export-finish` in `engine.js`:** `export-finish` runs concurrently with `queue` (`ring.ingest`). Because `selectExportRuns` snapshots new arrays (`frames`, `audio`, `runs`), `Ring.prune()` cannot mutate the snapshotted arrays. Verify no shared mutable object (`Group`, `Frame`, `EncodedPacket`) is mutated by `Ring.ingest` or `Ring.trimTail` after snapshot!
   - **CHECK `Ring.trimTail` (`src/media.ts` line 176):** `tail.video = tail.video.filter(...)` creates a *new* array (safe!), and `gs.flatMap(g => g.video)` copies references into a new `frames` array (safe!). Verify `Group.video.push(...)` on the live `last` group cannot mutate `run.frames` (it cannot, because `gs.flatMap` already copied to a new array!).
4. **Firefox MV3 parity:** Verify `dist-firefox/` has zero Chromium-only APIs (`chrome.offscreen`, `chrome.system.memory`, `message_serialization`), works cleanly when `AudioEncoder` selects `opus` vs `aac`, and passes `addons-linter` cleanly.
5. **Memory cleanup:** Verify every `VideoFrame`, `AudioSample`, `VideoDecoder`, `VideoEncoder`, `Input`, `MessagePort`, and `blob:` URL is closed/disposed/revoked on success, error, and cancel.

---

## 7. Build, Test & Manual Verification Playbook

Run all commands from `.` (Windows PowerShell 5.1; use `;` and `$LASTEXITCODE`, not `&&`):

### 7.1 Full Automated Verification Suite
```powershell
# 1. Type-check + build both Chromium (dist/) and Firefox (dist-firefox/)
pnpm run build:all

# 2. Unit tests (29 tests in tests/media.test.mjs, tests/range.test.mjs, tests/memory.test.mjs, tests/firefox-build.test.mjs)
pnpm test

# 3. Chromium Playwright end-to-end tests (uses local Brave/Chromium with unpacked dist/)
node tests/settings.mjs
node tests/editor.mjs --ffz
node tests/editor.mjs
pnpm run smoke

# 4. Firefox Playwright live smoke test (Firefox 161) + Mozilla AMO linter
pnpm run smoke:firefox
pnpm dlx addons-linter dist-firefox
```

### 7.2 What Each Existing Test Covers
- **`tests/media.test.mjs`**: Rolling window bounds, unaligned/partial MSE appends, ad detection + lookahead trim, edit-list preroll, keyframe alignment, non-fastStart `ChunkedBlobTarget`, overlapping lower-res duplicate drops, overlapping higher-res in-place upgrades, concurrent secondary `SourceBuffer` rejection, `prepareAudioExport` + pruning survival, `fastStitch` `avc3` lossless multi-quality stitching + mixed audio slices, `avcC` trailing-byte/case immunity, pre-quality-change frame gaps, and single-quality audio config switch normalization.
- **`tests/editor.mjs` & `tests/editor.mjs --ffz`**: Native clip button placement, unified Expand/Minimize, 8-edge resize, empty-space drag, seek bar + buffer-end toast, replay takeover, 10x live handoff, player <-> settings rewind interval sync, loop bounds, keyboard trim, FFZ audio level + live streaming FFZ export, minimized Saving bar, cancel confirmation prompt, and Fast Mode export.
- **`tests/settings.mjs`**: Presets, custom time box, empty-close 2-min fallback, caution icons, RAM warning modal, Actual RAM reading, Save As & cancel without stored copy.
- **`tests/browser.mjs` (`pnpm run smoke`)**: Multi-tab capture (including Worker `MediaSourceHandle`), Shift+J/L & chat-input protection, ad hold & recovery, Clip + Save All (`Shift+S`) FFmpeg inspection, manual recording toggle, SPA navigation & tab cleanup.
- **`tests/firefox.mjs` (`pnpm run smoke:firefox`)**: Real Firefox 161 extension install, Worker tap via `MessageChannel`, Shift+J/L replay takeover, clip editor render & layout, chat protection.

### 7.3 Recommended Adversarial Tests for the Reviewing AI to Write & Run
1. **`hwEncCfg -> swEncCfg` mid-stream retry test:** Inject a failure into `runPass(hwEncCfg)` after 30 frames while `prepareAudioStream()` is actively streaming audio over `MessagePort`, and confirm `swEncCfg` retries cleanly with full audio, zero unhandled rejections, and zero deadlocks.
2. **Mid-stream `prepareAudioStream()` failure test:** Force `prepareAudioStream()` to throw both (a) before sending `meta` and (b) after 2 batches, in both `reencode: false` (Fast Mode + FFZ) and `reencode: true` (Normal Mode + FFZ), verifying clean fallback, accurate `audioWarning`, and zero leaked ports/inputs.
3. **`ChunkedBlobTarget` > 16 MB `fastStart: 'in-memory'` integrity test:** Mux a ~25 MB `fastStart = true` MP4 spanning 2 chunks and verify `ffmpeg -v error -i out.mp4 -f null -` reports 0 errors.
4. **Zero-audio & short-clip (`0.5s`) matrix test:** Test video-only streams (no audio track) across Save Clip / Save All x Normal / Fast Mode x FFZ On / Off.
5. **Real Twitch 30-60 minute 1080p60 manual QA (in Brave & Firefox):**
   - Test all 4 combinations (`Normal` / `Fast Mode` x `FFZ Off` / `FFZ On`), `Save All`, cancel mid-save (10% and 80%), and verify RAM in Browser Task Manager returns to baseline after save/cancel.
   - Verify playback, seeking, and A/V sync of exported MP4s in Windows Media Player, Brave, Firefox, and VLC (including across a real quality switch and across a real ad break with an ad-blocker active).
