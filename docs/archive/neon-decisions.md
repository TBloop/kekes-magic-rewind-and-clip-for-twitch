> **Archived report.** Read the [current handoff](../../HANDOFF.md) and [change history](../history.md) first. Instructions in this snapshot belong to the original session.
>
> Neon reconstructed decisions through d7c93f1. Some suggestions describe older implementations. The later regression review reproduced the backup-feed race and revised the HEVC fallback and playback compatibility rules. See the current handoff before applying any recommendation.

# Historical Bug-Fix & Engineering Rationale Report (`v0.6.8` -> `v0.6.18`)

**Purpose:** This document captures the **WHY** behind every non-obvious bug fix, codec/container decision, performance optimization, ad-blocker defense, and cross-browser workaround implemented across the conversation history (from `v0.6.8` through current `HEAD` `d7c93f1` / `v0.6.18`).

Many parts of this codebase look unusually defensive or specific in isolation. This report explains the exact real-world failures and user reports that motivated each change so an auditing AI has full context and never accidentally "simplifies away" a critical fix.

---

## 1. Quick-Reference: "Looks Weird Without Context - Do Not Undo" Invariants

| Code / Pattern | File(s) | Real-World Failure It Prevents |
| --- | --- | --- |
| Re-encoding Normal Mode clips with `preroll >= 0.04s` to `avc1` starting at `0.000s`, while `Save All` (`alignStart: true`) stays lossless | [src/media.ts](../../src/media.ts), [src/export-job.ts](../../src/export-job.ts) | Lossless mid-GOP trims rely on negative MP4 edit lists (`elst`), which Discord embeds, older Windows Photos, and some mobile/social players ignore (showing 1-2s of unwanted video or freezing). `Save All` snaps to the first keyframe (`preroll = 0`) so it needs no edit list and stays lossless. |
| Fast Mode stitches multi-quality H.264 into **`avc3`** (in-band SPS/PPS), NOT `avc1` multi-SPS or multi-`stsd` | [src/media.ts](../../src/media.ts) | Multi-`stsd` and shifting `seq_parameter_set_id` inside `avc1` corrupt/freeze frames in Chrome, Firefox, and Windows Media Foundation. `avc3` decoded 4,200/4,200 frames cleanly in Win11 Media Foundation, Brave, Firefox 161, VLC, and FFmpeg; Normal Mode stays strict single-SPS `avc1` for QuickTime/iOS/Discord. |
| `avcParameterSets(..., allowEmpty = true)` + `hasParameterSets()` | [src/media.ts](../../src/media.ts) | Some Twitch streams already use `avc3` with `numSps = 0, numPps = 0` in `avcC` and in-band SPS/PPS on keyframes. Rejecting empty `avcC` silently forced Fast Mode into a full 1-hour re-encode. |
| `compatible(x, y)` compares parsed SPS+PPS NALUs & case-insensitive codec strings, NOT only raw `avcC` bytes | [src/media.ts](../../src/media.ts) | Twitch CDN edge switches can vary `avcC` reserved/trailing bytes or codec hex case (`avc1.64002a` vs `avc1.64002A`) without changing decoder parameters, triggering false quality cuts. |
| Overlapping GOP dedup (`delta` in `[-15s, -0.05s]`), `trimTail()` `< 0.25s` stub pop, and 15s secondary `SourceBuffer` guard | [src/media.ts](../../src/media.ts) | Investigated real user recording `example-overlap-1080p60.mp4`: older ad-blocker triggered on SCTE-35/DATERANGE markers (even on a subscribed channel!) and fed a 480p backup stream overlapping 1080p60. Previously `Ring.picture()` called `cut()` on `-2s` overlaps, shifting duplicates forward and creating **181 fake quality breaks** & repeating gameplay. |
| `public/manifest.json` has `"all_frames": true` on `https://player.twitch.tv/*`; `src/tap.ts` caps worker bootstrap Blobs at **512 KB** and scans handles to **depth 5** | [public/manifest.json](../../public/manifest.json), [src/tap.ts](../../src/tap.ts) | Embed-replacement ad-blockers replace Twitch's player with `<iframe src="https://player.twitch.tv/...">` (needs `all_frames: true`). VAFT-style ad-blockers patch Twitch's player Worker script, making its bootstrap Blob much larger than the original 16 KB cap. |
| `+4s` pacing between audio & video in `transcode-ring.ts`, `transcode.ts`, and `audio.ts` | [src/transcode-ring.ts](../../src/transcode-ring.ts), [src/transcode.ts](../../src/transcode.ts), [src/audio.ts](../../src/audio.ts) | `mediabunny`'s `isobmff-muxer.js` uses `sampleQueue.shift()`. If the faster track runs ahead on a 1-hour export (~168,750 audio packets), `Array.shift()` goes $O(N^2)$ and stalls at ~5% progress while thrashing `BlobSource`'s cache. |
| Multi-GB Blobs NEVER cross extension IPC to `content.ts` (all export orchestration lives in `offscreen.ts` / `background.firefox.ts` via `export-job.ts`) | [src/export-job.ts](../../src/export-job.ts), [src/offscreen.ts](../../src/offscreen.ts) | Passing 1-5 GB Blobs across Chromium `structured_clone` messaging between `offscreen.html`, `content.ts`, and `background.ts` caused `Could not deserialize message.` extension errors at `:0` and multiplied RAM usage. |
| `ChunkedBlobTarget` constructs `this.blob` inside `_finalize()`, NOT after `output.finalize()` returns | [src/mp4.ts](../../src/mp4.ts) | `mediabunny`'s `Output.finalize()` calls `target._finalize()` and then `target._close()` -> `target._release()` *before* resolving. Building the Blob after `finalize()` sees cleared chunks. |
| `AudioSampleSource` on `NullTarget` + `onEncodedPacket` (instead of raw `AudioEncoder`) | [src/audio.ts](../../src/audio.ts) | Preserves `mediabunny`'s AAC encoder priming-shift probing, `AudioSpecificConfig` browser bug workarounds, and Chromium/Firefox `aac`/`opus` codec negotiation without creating an 86 MB intermediate MP4 Blob. |
| `AudioStreamReader` `retain = true` for transcode, `retain = false` for lossless | [src/mp4.ts](../../src/mp4.ts), [src/engine.ts](../../src/engine.ts) | If `transcodeFromRing()`'s `hwEncCfg` fails mid-pass and retries `swEncCfg`, audio packets must be replayable from `0.000s`. Lossless never retries, so it frees every consumed packet immediately. |
| `void chrome.runtime.lastError` inside every `port.onDisconnect` | [src/offscreen.ts](../../src/offscreen.ts), [src/background.firefox.ts](../../src/background.firefox.ts), [src/capture.ts](../../src/capture.ts) | Chromium bfcache closes ports on Back/Forward navigation and logs an Extension Error on `chrome://extensions` if `lastError` is unread. |
| Zero `innerHTML` anywhere; DOM built strictly with `el()` / `svgEl()` | [src/ui.ts](../../src/ui.ts), [src/content.ts](../../src/content.ts) | Required to pass Mozilla AMO `addons-linter` with 0 `UNSAFE_VAR_ASSIGNMENT` warnings. |
| Firefox `tap.ts` uses `MessageChannel` (`twrConnect`) instead of `CustomEvent` | [src/tap.ts](../../src/tap.ts), [src/capture.ts](../../src/capture.ts) | Firefox Xray wrappers block accessing TypedArray `detail` passed across `MAIN -> ISOLATED` via `CustomEvent`. |
| `muteGuard` listening on `volumechange`/`play`/`playing` + `isolateVideo()` | [src/playback.ts](../../src/playback.ts) | While rewound, accidental clicks or non-Shift `J`/`L` keypresses previously interacted with Twitch's underlying player, causing users to hear **two streams playing simultaneously**. |

---

## 2. Video Encoding, Container & Playback Compatibility Fixes (The "Why")

### 2.1 Why Normal Mode Re-Encodes Trimmed Clips (`v0.6.9`) vs `Save All` (`v0.6.12`)
- **Problem (`v0.6.9`):** Losslessly slicing a stream at a non-keyframe left handle (`from = 1.3s`, preceding keyframe at `0.0s`) produces an MP4 whose video starts at `-1.3s` with an MP4 Edit List (`elst`) telling players to skip the `1.3s` decoder preroll. Chrome, Firefox, VLC, and mpv honor `elst`, but Discord mobile/web embeds, older Windows Photos, and several editors ignore `elst` - either playing 1.3s of unwanted footage before the cut or freezing on frame 0.
- **Fix (`v0.6.9`):** Introduced [src/transcode.ts](../../src/transcode.ts) (`compatible()`) to re-encode trimmed clips to clean `avc1` starting on a fresh IDR keyframe at `0.000s` with zero preroll.
- **Follow-up (`v0.6.12` `Save All`):** When the user asked for an instant **Save All** (`Shift+S`) to archive 30-120 minute buffers, re-encoding 1-2 hours just to save the full buffer was pointless. Adding `alignStart = true` snaps the start to the first buffered keyframe (`preroll = 0`), allowing `alreadyCleanAvc` (`codec === 'avc' && preroll < 0.04`) to bypass re-encoding completely and export losslessly in seconds.

### 2.2 Upscaling to Highest Resolution Across Quality Changes (`v0.6.10` & `v0.6.11`)
- **Problem (`v0.6.10`):** Twitch Auto frequently starts streams on a low rendition (`160p` / `360p` / `480p`) for the first few seconds before ramping up to `1080p60`. Originally, `compatible()` only checked the first segment or passed samples directly to `VideoSampleSource`, which **locked the output file to the low-res first segment's dimensions** (e.g., turning an entire `160p -> 1080p` clip into `160p`!).
- **Fix (`v0.6.11`):** Both `transcode.ts` and `transcode-ring.ts` scan ALL segments/runs upfront to pick the **highest-pixel** `width x height`, `fps`, and bitrate, and letterbox-scale (`contain` on black `#000`) ONLY the mismatched lower-res frames onto an `OffscreenCanvas` while passing full-res frames straight GPU->GPU with zero canvas copy.
- **Why `selectAt()` takes `s.qualityChanges` (`v0.6.11`):** Users opening Clip shortly after joining a stream kept accidentally spanning Twitch's initial Auto ramp-up (which on Twitch Enhanced Broadcasting switches from H.264 -> HEVC, breaking Firefox re-encode because Firefox WebCodecs cannot decode HEVC). Passing `s.qualityChanges` into `selectAt()` automatically places the initial ~8s selection *after* the startup quality switch (unless doing so would shrink it below 5s).

### 2.3 H.264 Level 4.2 & Bitrate Sizing (`v0.6.17`)
- **Problem:** Originally, `addVideoTrack(picture)` did not pass `{ frameRate: Math.round(fps) }` and `VideoEncoder` / `mediabunny` defaulted 1080p60 encodes to H.264 Level 4.0 (`avc1.640028`, which is technically 1080p30) and a flat `width * height * fps * 0.12` formula (~15 Mbps even for 6 Mbps Twitch streams).
- **Fix:** Added `avcLevelHex(width, height, fps)` (`1f` -> `28` -> `2a` -> `33` -> `34` -> `3c`), passed `{ frameRate: Math.round(fps) }`, and sized bitrate to `sourceBitrate * 1.15` (clamped `2.5-20 Mbps`). Level 4.2 (`avc1.64002a`) benchmarked ~10% faster on NVENC and avoided bloating 6 Mbps streams to 15 Mbps.

### 2.4 Why Direct-from-Ring GPU Transcoding Replaced Intermediate Blob Transcoding (`src/transcode-ring.ts`)
- **Problem:** Even after switching `transcode.ts` from `VideoSampleSource` to raw `VideoEncoder` (with `MAX_ENCODE_QUEUE = 16`), a 1-hour 1080p60 Normal Mode save still did:
  1. `engine.js` muxed a **2.7 GB** intermediate segment MP4 Blob (`Preparing...`).
  2. `offscreen.html` opened it via `BlobSource` and re-demuxed it while building another 2.7 GB output Blob.
  - Peak memory reached **~8.1 GB** (2.7 GB Ring + 2.7 GB intermediate + 2.7 GB output), causing Chromium to spill Blobs to disk and Windows to thrash the pagefile. Benchmark showed `BlobSource` decode dropped from **970 fps (in-memory) -> 589 fps (`BlobSource`)**, and end-to-end 1080p60 transcode was **282 fps**.
- **Fix:** Created [src/transcode-ring.ts](../../src/transcode-ring.ts) inside `engine.js` to feed `Ring`'s already-demuxed in-memory `EncodedPacket`s directly into Worker `VideoDecoder` (`prefer-hardware`) -> `VideoEncoder` (`prefer-hardware`) -> `mp4Output`, keeping `src/transcode.ts` as an automatic fallback if worker WebCodecs fails on an unusual driver/codec.
- **Measured result:** **282 fps -> 396 fps (+40.4%)** on 1080p60 (99% of the 399 fps physical NVENC ceiling), **-2.7 GB peak RAM**, **0s `Preparing...` wait**.
- **What we benchmarked & kept/rejected:**
  - `hwDec + hwEnc` (396 fps, zero-copy VRAM) beat `swDec + hwEnc` (252 fps, CPU->GPU upload overhead).
  - `latencyMode: 'quality'` (396 fps) beat `'realtime'` (384 fps) on NVENC.
  - 2x parallel NVENC encoders gave 397 fps combined (single physical NVENC chip).

### 2.5 Why Fast Mode Uses Lossless `avc3` (And Why We Rejected `avc1` "Smart Rendering")
- **Problem:** Users asked why **Fast Mode** was still running a multi-minute `"Stitching quality change..."` re-encode on hour-long recordings when a brief quality dip happened.
- **Fix:** Implemented ISO/IEC 14496-15 **`avc3`** lossless stitching (`buildAvc3Plan()` + `muxLossless()` in [src/media.ts](../../src/media.ts)): injects 4-byte length-prefixed SPS + PPS NALUs right before every keyframe that lacks them and rewrites the track header from `avc1.*` -> `avc3.*`.
- **Two bailout bugs caught right after launch:**
  1. `selectFastStitchedRange` originally required `audio.every(compatible)` - on real Twitch streams, a 2-second 480p dip often switches audio (`160k AAC-LC` -> `128k / HE-AAC`), causing Fast Mode to silently abandon `avc3` and re-encode 1 hour of video! Fixed by slicing/normalizing *only* the tiny audio track while keeping 100% of video lossless `avc3`.
  2. Streams already arriving as `avc3` (empty `avcC`, `numSps = 0, numPps = 0`) returned `null` from `avcParameterSets()`. Fixed with `allowEmpty = true` when codec starts with `avc3.` or keyframes already carry in-band SPS+PPS.
- **Why we rejected `avc1` "Smart Rendering" (multi-`stsd` or multi-SPS `avcC` with rewritten `sps_id`):** Researching and testing player support showed Chrome, Firefox, and Windows Media Foundation frequently corrupt or freeze frames on multi-`stsd` or shifting `seq_parameter_set_id` inside `avc1`. Therefore Normal Mode remains strict single-SPS `avc1` and Fast Mode uses `avc3` (verified 4,200/4,200 frames decoded cleanly across `1080p60 -> 720p60 -> 1080p60` in Win11 Media Foundation, Brave, Firefox 161, VLC, and FFmpeg).

### 2.6 Pre-Quality-Change Gaps, Piecewise Timeline & Monotonic DTS (`minStep`)
- **Gap crash bug:** Previously `renderSegments` / `selectTranscodeRuns` sliced by `cuts` timestamps and called `selectRange(a, b, ...)`. Whenever Twitch had a `> 60ms` hiccup right before a quality switch (`group[k].end = 10.00`, `group[k+1].start = 10.10`), `selectRange` failed `stop < to - 0.06` and crashed the entire export. Replaced with `selectExportRuns()` walking `Ring.groups` directly.
- **A/V drift across gaps:** Video previously packed runs tightly (`offset += runSpan`) while audio used raw `frame.t - clipStart`. Now both video and audio map onto the exact same piecewise `outT = run.outOffset + (t - run.start)` timeline.
- **Duplicate DTS across ad cuts:** `ffmpeg` emitted `non monotonically increasing dts to muxer` when two frames across an ad cut quantized to the same timescale tick. Added `minStep = 0.5 / Math.max(1, Math.round(fps))` in both `transcode-ring.ts` and `transcode.ts`.

---

## 3. Audio & FFZ Compression Fixes (The "Why")

### 3.1 Why Offline Audio Processing Instead of Capturing Tab Audio
- Live rewind (`src/playback.ts`, `v0.6.9`) attaches a real-time `AudioContext` -> `MediaElementAudioSourceNode` -> `DynamicsCompressorNode` -> `GainNode` to our *own* replay `<video>` element (never touching Twitch's `<video>` audio graph, which FFZ owns).
- Saved clips (`src/audio.ts`) always process audio **offline** via `OfflineAudioContext`, so clips save with FFZ compression even if the Twitch player is muted, paused, or running faster than 1x.

### 3.2 Fixing the 20x FFZ Audio Slowdown (53.9s -> 2.7s per 5 min)
- **Root cause:** The original `audio.ts` called `AudioBufferSink.buffers(origin, end)` per chunk and created a separate `AudioBufferSourceNode` for **every individual 21 ms AAC packet** (~2,860 source nodes per 60s block!). Chromium scanned all 2,860 nodes on every 128-sample Web Audio render quantum (~64 million node checks per minute of video) AND restarted/re-sought `AudioDecoder` on every chunk.
- **Fix:** Rewrote [src/audio.ts](../../src/audio.ts) to:
  1. Decode audio in a **single sequential pass** (`decodeAudioSlices()`) via `AudioSampleSink` (shared between FFZ compression and mixed-audio normalization), with linear resampling if sample rate changes and 2-sample timestamp jitter snapping.
  2. Pack PCM into **10-second blocks** (originally 15s; 10s + up to 12 concurrent contexts cut OAC time from 284 ms -> 125 ms per 5 min and reduced startup bubble) with **1.5s-4s warmup carry-over** (`Math.min(4, Math.max(1.5, profile.release * 4))`) so the compressor envelope carries seamlessly across block boundaries.
  3. Feed **1 single `AudioBufferSourceNode`** per `OfflineAudioContext` and trim `lead + Math.round(0.006 * rate)` to compensate for Web Audio's 6 ms `DynamicsCompressorNode` lookahead latency.

### 3.3 Live `MessageChannel` Streaming Audio (`prepareAudioStream` + `AudioStreamReader`)
- **Problem:** Even after the 20x speedup, `export-job.ts` was still doing 3 sequential steps for FFZ: (1) `engine.js` muxed 70 MB raw audio MP4 -> (2) `offscreen.html` compressed & muxed an 86 MB processed audio MP4 Blob -> (3) `engine.js` demuxed that 86 MB Blob (originally hitting a stale 48 MB cutoff -> uncached `BlobSource`!) and *only then* started video muxing/transcoding.
- **Fix:** `prepareAudioStream()` validates tracks & encoder upfront (`<15ms`), runs `AudioSampleSource` on `mediabunny`'s `NullTarget` (preserving all `mediabunny` AAC priming-shift & browser workarounds), and batches 128 encoded packets (~2.7s, copied via `packet.data.slice()` before transferring `ArrayBuffer` so `mediabunny` never sees a detached buffer!) over a `MessagePort` directly into `engine.js`'s `AudioStreamReader`.
- **Impact:**
  - **Normal Mode + FFZ:** Audio streams in parallel with GPU video transcoding -> **0s added wait time**.
  - **Fast Mode / Save All + FFZ:** Video muxes live as each ~3s audio batch arrives, eliminating the 86 MB intermediate MP4 Blob and post-audio mux pass.
- **Single-video-quality audio switch bug:** Single-quality lossless exports previously didn't check `audioConsistent`, silently dropping audio after a mid-stream AAC config change. Now `prepareAudioExport()` checks `audioConsistent` for single-quality exports too and routes mixed audio through normalization.
- **Why AAC stays default over Opus (with Firefox fallback):** Benchmarking on Windows 11 Chromium proved Windows Media Foundation serializes AAC encoding onto a single thread (`1x = 1864ms`, `4x = 1773ms`, `8x workers = 1762ms` per 5 min = ~22s/hr floor). `Opus` scaled linearly (`4x = 639ms`), but Opus-in-MP4 lacks audio in Apple QuickTime/iOS/older editors. `getFirstEncodableAudioCodec(['aac', 'opus'])` prefers AAC everywhere it's available and seamlessly falls back to Opus (e.g. Firefox builds without an AAC encoder).

---

## 4. `mediabunny` & Multi-GB File Fixes (The "Why")

### 4.1 The 1-Hour "Stuck at 5%" Bug (`isobmff-muxer.js` $O(N^2)$ `Array.shift()`)
- **Problem:** User reported a 1-hour stitch sitting at ~5% after 3 minutes.
- **Root cause:** `transcode.ts` ran `encodeVideo()` (~285 fps -> ~12 min) and `runAudio()` (stream-copying 168,750 AAC packets -> finishes in < 1 second!) in `Promise.all()`. Inside `mediabunny`'s `isobmff-muxer.js`, `interleaveSamples()` buffers the faster track in `trackData.sampleQueue` and removes samples one-by-one with **`Array.shift()`**. Shifting 168,750 items one by one is $O(N^2)$ (~14 billion element shifts!) AND caused `BlobSource` to thrash back and forth between distant video and audio byte offsets in its 8 MiB cache!
- **Fix:** Added `+4s` pacing (`while (!otherDone && ts > otherTs + 4)`) in `transcode-ring.ts`, `transcode.ts`, and `audio.ts`, keeping `sampleQueue` under ~200 packets ($O(1)$), and raised `BlobSource` `maxCacheSize` to `32 MiB` and `BufferSource` in-memory threshold to `96 MiB`.

### 4.2 Why `ChunkedBlobTarget` Replaced `StreamTarget` ([src/mp4.ts](../../src/mp4.ts))
- **Evolution:**
  1. `v0.6.12`: Moved from `BufferTarget` (which crashes / OOMs past ~2 GB ArrayBuffer limits on 1-2 hour recordings) to `StreamTarget` + 4 MB chunks + `fastStart: false` for clips `> 120s`.
  2. `v0.6.17` audit #1: Switched to `StreamTarget({ chunked: false })` + 16 MB chunks + removed redundant `slice.slice()` before `new Blob([slice])` (+21% transcode speedup).
  3. `v0.6.17` audit #2: Reading `node_modules/mediabunny/dist/modules/src/target.js` revealed `StreamTarget._write()` *still* called `data.slice()` on every packet, allocated a second coalesced buffer in `_flush()`, and pumped through `WritableStream`. Subclassing `Target` directly (`ChunkedBlobTarget`) writes straight into 16 MB `Uint8Array`s synchronously, freezes filled `index > 0` chunks into `Blob`s, keeps chunk `0` mutable for `mdat` size backpatching, queues any out-of-order patches to frozen chunks in `this.patches`, and builds `this.blob` inside `_finalize()` before `mediabunny` invokes `_release()`.
  - **Measured result:** 15-min lossless mux dropped from **1,057 ms -> 451 ms** (**4.23s -> 1.80s per hour**, within 0.5s of raw RAM `memcpy`).

### 4.3 Eliminating `"Could not deserialize message."` (`src/export-job.ts`)
- **Problem:** User saw paired `Could not deserialize message.` errors at `:0` (`Context: Unknown` + `Context: offscreen.html`) in `brave://extensions` after testing long clips.
- **Root cause:** Previously, `content.ts` orchestrated exports, bouncing gigabyte `Blob`s 4-8 times across `offscreen.html` <-> `content.ts` <-> `background.ts` via `structured_clone` messaging.
- **Fix:** Moved the entire export pipeline (`runExportJob()`) into `offscreen.ts` (Chromium) and `background.firefox.ts` (Firefox) via [src/export-job.ts](../../src/export-job.ts). `content.ts` now sends only a tiny JSON `ExportRequest` and receives tiny `{ stage, progress }` updates and an `ExportSummary`. Blobs stay strictly inside the media host process and only a `blob:` URL string passes to `background.ts` for `chrome.downloads.download()`.

---

## 5. Ad-Blocker Compatibility & Twitch MSE Fixes (The "Why")

### 5.1 Forensic Investigation of `example-overlap-1080p60.mp4`
- **User report:** On a 34-minute recording of a **channel the user was subscribed to** (so no commercials should have played!), the video had repeated looping low-res/high-res segments starting around 25:30 and Fast Mode took forever stitching quality breaks.
- **Forensic findings:** Inspecting keyframes, timestamps, and frames revealed **two ~92-second windows exactly ~20 minutes apart** (`04:34-06:06` = 93 splits, `25:21-26:54` = 88 splits). Inside those windows, every 2-second chunk was recorded **twice**: sharp 1080p60 followed by blurry 480p30 showing the exact same gameplay (Street Fighter timer `68 -> 68 -> 66 -> 66 -> 64 -> 64`).
- **Why it happened on a subscribed channel:** Twitch still emits mid-roll ad-break playlist markers (`DATERANGE` / SCTE-35) every ~20 minutes even on ad-free subscriber streams. Older ad-blockers trigger on those markers and inject a **480p backup stream** overlapping the clean 1080p60 subscriber stream. In live `<video>` playback, MSE silently overwrites overlapping timestamps; in our `Ring.picture()`, `delta = -2s` hit `delta < -1.25` -> `this.cut()` -> shifted the 480p chunk **+2 seconds forward**, creating **181 fake quality breaks**!
- **4-part defense implemented:**
  1. `Ring.picture()` overlapping-GOP dedup (`delta` in `[-15s, -0.05s]`): drops lower/equal-res duplicates (`dropOverlap = true`, suppressing paired audio too); replaces lower-res tails in-place when a higher-res upgrade arrives (`trimTail`).
  2. `Ring.trimTail()` pops `< 0.25s` trailing `changed` zombie stubs.
  3. `Ring.ingest()` ignores concurrent lower/equal-res secondary `SourceBuffer` keys for 15 seconds while the primary key is active.
  4. Broad ad-blocker compatibility:
     - **Embed-replacement Tampermonkey scripts** (like DomopremoScripts replacing `div.video-player__container` with `<iframe src="https://player.twitch.tv/?channel=...">`): added `"all_frames": true` for `https://player.twitch.tv/*` in `public/manifest.json` and allowed `location.hostname === 'player.twitch.tv'` in `capture.ts`'s `findPlayer()`.
     - **VAFT-style Worker-patching ad-blockers**: raised `tap.ts` Worker bootstrap Blob observation limit from `16 KB -> 512 KB` and `rememberHandle` scan depth from `3 -> 5`.

---

## 6. Cross-Browser (Firefox MV3 / Chromium MV3), Settings & UI Rationale (`v0.6.11` - `v0.6.16`)

### 6.1 Firefox MV3 Port & AMO Store Requirements (`v0.6.11`, `v0.6.14`)
- **Single-repo dual build (`build.mjs --firefox`):** User wanted one repo producing separate `dist/` (Chromium) and `dist-firefox/` (Firefox) packages.
- **Why `src/background.firefox.ts` exists:** Firefox MV3 does not implement `chrome.offscreen`, and instead supports persistent/event background pages (`background.scripts`) with full DOM access (`Worker`, `URL.createObjectURL`, `OfflineAudioContext`, WebCodecs). Active `rewind-buffer` ports keep the event page alive while recording.
- **Why `tap.ts` uses `MessageChannel` on Firefox:** Passing a `Uint8Array` in `CustomEvent.detail` from `MAIN` world to `ISOLATED` world hits Firefox Xray security restrictions. `tap.ts` establishes a private `MessageChannel` (`twrConnect`) and transfers `bytes.buffer` zero-copy.
- **Why Firefox lacks `system.memory`:** Firefox does not implement `chrome.system.memory`, so `build.mjs --firefox` strips `system.memory` and `offscreen` permissions; the 1h+ RAM warning modal always warns when total system RAM is unknown.
- **Why ALL `innerHTML` was removed (`v0.6.14`):** Mozilla's `addons-linter` flagged `UNSAFE_VAR_ASSIGNMENT` on `innerHTML` in `content.ts`, `ui.ts`, and `popup.ts`. Rewrote all dynamic DOM construction using safe `el()` and `svgEl()` builders -> **0 errors, 0 notices, 0 warnings**.
- **Firefox HEVC limitation (`v0.6.11`):** Firefox `<video>` can play HEVC, so single-segment HEVC clips save losslessly, **but** Firefox's WebCodecs `VideoDecoder` cannot decode HEVC (`canDecode()` returns `false`). `transcode.ts` checks `canDecode()` upfront and emits a clear timestamped error message instead of failing cryptically.

### 6.2 Deliberate Feature Removals & UX Decisions (Do Not Re-Add)
- **Removed "Always record highest quality" (`v0.6.11`):** User explicitly wanted the extension to passively record whatever quality the viewer is watching without mutating Twitch's player quality.
- **Removed "Fallback re-encode when MSE packets unavailable" (`v0.6.11`):** User explicitly wanted it removed so the extension never silently burns CPU/GPU behind the user's back.
- **Removed hard `byteLimit` / automatic memory cap (`v0.6.12`):** Previously capped Firefox at 256 MiB and Chrome at a fixed RAM fraction, which prevented users from actually using the 1h/2h presets! Replaced with user control + Kbps bitrate estimator (`6000 Kbps` default, `1000` steps) + live `"Actual Current RAM Usage"` readout + 1h+ caution icon & confirmation modal when estimated RAM exceeds 10% of system RAM (or when RAM is unknown).
- **Default shortcuts changed from `Alt+*` to `Shift+*` (`v0.6.12` / `v0.6.13`):** `Alt+Left` triggered browser Back navigation! Standardized everything onto `Shift` (`Shift+J`, `Shift+L`, `Shift+C`, `Shift+End`, `Shift+S`).
- **Removed `"Loop · FFZ"` / `"Preparing"` status text pill (`v0.6.16`):** User wanted a cleaner unified dock without clutter.
- **Unified draggable/resizable dock (`v0.6.15` / `v0.6.16`):** Merged the separate rewind bar and clip editor into one dock with **Expand** / **Minimize**, 8-edge resize, empty-space drag (no 3-dot drag grip), clickable **Live** button + dot at the right end of the seek bar (no longer closes dock; top-right `X` closes dock), ~8s default clip selection, and centered `"Move clip selector here"` aligned with play/pause controls.

### 6.3 Notable Player / UI Bug Fixes (`v0.6.11` - `v0.6.16`)
- **Clipped bottom of editor (`v0.6.11`):** In smaller/non-maximized Firefox & Chromium windows, Twitch's player host overflowed below the viewport or an `overflow: hidden` ancestor. Added `syncBounds()` + `--cut-bottom` CSS variable + `ResizeObserver`.
- **Clip loop escaping `[from, to]` on open (`v0.6.15`):** `openEditor()` didn't call `loopRange()`, so playback kept running past the right handle until the user dragged a handle. Fixed by calling `loopRange()` in `openEditor()`.
- **Hearing two streams at once during rewind (`v0.6.15`):** Pressing bare `J`/`L` or clicking the video interacted with Twitch's underlying player while rewound. Fixed with `muteGuard` (forcing `original.muted = true` on `volumechange`/`play`/`playing` while replay is active), `isolateVideo()` (stopping pointer/click propagation), and intercepting bare `J`/`L`/play keys while rewound (restoring them immediately on Live/close).
- **Jumping purple clip button on Twitch page load (`v0.6.16`):** Twitch mounts its native player control icons asynchronously over ~1s. Added settle-delay anchoring in [src/clip-button.ts](../../src/clip-button.ts).
- **v0.6.16 codebase audit fixes:** Fixed `.track` tooltip selector mistakenly targeting `.scrub-tip`; fixed worker reconnect not re-seeding cached MSE init boxes; replaced sequential `exportSerial` with `crypto.randomUUID()` to stop cross-tab `jobId` collisions; fixed `closeDock()` not cancelling active `Save All`; fixed `codedHeight` undefined formatting via `codedHeight ?? displayAspectHeight`; fixed `seek()` stuck `pending` when seeking to `0.000s` (`offset <= 0.001` doesn't fire `seeked`!).
- **Save UX fixes (`v0.6.17`):** Immediately calls `player.live()` on Save Clip / Save All so users can watch live while waiting instead of hearing their clip loop endlessly; pins `capture.holdForClip(s.start)` during `Save All` so fallback paths never hit expired video; uses `fastStitch = true` (`avc3`) for quality-change clip previews (`playRange()` in `content.ts`) so previewing across H.264 quality switches is instant instead of triggering a multi-second re-encode.

---

## 7. Context Bridge to Current `HEAD` (`v0.6.17` `9fa87f8` & `v0.6.18` `d7c93f1`)

Since the initial handoff, two hardening commits have already been landed on `main`:
- **`9fa87f8` (`v0.6.17`):** Landed the Fast Mode / Save All / direct-from-ring / streaming-audio / `ChunkedBlobTarget` pipeline plus dedicated download cancellation helpers (`src/download.ts`) and new export tests (`tests/export.mjs`, `tests/export.test.mjs`).
- **`d7c93f1` (`v0.6.18`):** Hardened several additional edge cases on top of that foundation:
  - `skipEmptyAv1Config()` in `src/media.ts` (rewrites empty `av1C` boxes to `free` for fragmented AV1 streams with in-band sequence headers).
  - Stricter `compatible()` checking `sampleRate`/`numberOfChannels` and `codedWidth`/`codedHeight` even when `description` is absent/shared, plus validating SPS=7 / PPS=8 NAL types in `avcParameterSets()` and requiring both SPS+PPS in `hasParameterSets()`.
  - Allowing legitimate chronological audio-only `SourceBuffer` replacements (gap in `[-0.05s, 0.25s]`) while still blocking overlapping secondary audio renditions.
  - Preserving open-GOP trailing B-frames in `Ring.picture()` when `t < g.start` belongs to the previous continuous group.
  - Fresh MSE init segments when audio config changes during replay (`selectRange`).
  - Bounded export retries & `src/export-control.ts` + release/compat test expansion (`tests/release.test.mjs`, `tests/compat.mjs`).

All historical invariants in Sections 1-6 remain directly relevant when reviewing or modifying any part of `v0.6.18` and future versions.
