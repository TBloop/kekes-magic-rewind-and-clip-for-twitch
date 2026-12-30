> **Archived report.** Read the [current handoff](../../HANDOFF.md) and [change history](../history.md) first. Instructions in this snapshot belong to the original session.
>
> The audit tested the pre-stabilization working tree based on 9893a07. Its findings describe that snapshot. See the version history for the fixes in 0.6.17 through 0.6.19. References to logs, comparison files and harnesses are labels for local artifacts from that review. They are not included here.

# Save All and extension audit

**keke’s Magic Rewind and Clip for Twitch · Working tree based on 9893a07 · Package version 0.6.16**

**Keep the capture and MP4 code. Fix the export pipeline before shipping this build.** A steady stream saves quickly. A two-second drop in resolution caused almost a minute of video to be encoded again. More importantly, a successful save can omit sound or lose frames. I would prioritize preserving what the viewer watched over shaving milliseconds off the file writer.

This audit covers the local changes, including the two new TypeScript files. The Chromium and Firefox builds reproduced the workspace output byte for byte. The older 0.6.16 ZIPs differ from these builds. The findings apply to the current working tree. I did not determine which build is installed in a personal profile or published to a store.

### Order of work

| Priority | Work | How to verify it |
| --- | --- | --- |
| First | Fix the worker import, preserve audio when formats change, and correct frame timing. | A mixed export finishes on the intended path. Each tone and frame is present exactly once. |
| Second | Fix cancellation, duplicate saves, premature pruning and snapshot cleanup. | One player receives one save. Canceled jobs leave no pending downloads or retained footage. Typing a duration leaves history intact. |
| Third | Improve the speed choice, progress display and memory budget. | A user can tell when video must be converted, and buffering stays bounded during editing and saving. |

## What I measured

I loaded the unpacked build into a temporary Brave profile on this PC. I fed generated fragmented MP4s through the player’s real MediaSource and pressed **Shift+S**. The same approximately 59.8 seconds were available each time. The mixed case switched from 1080p60 to 480p30 for about two seconds and then back. The source was H.264 with AAC sound. FFZ tests used a simulated active compressor and gain node.

| Save All case | Time from shortcut to success notification | File |
| --- | ---: | ---: |
| Normal, steady quality, original audio | 0.25 s | 46 MB |
| Normal, quality change, original audio | 8.92 s | 53 MB |
| Fast, same quality change, original audio | 0.35 s | 45 MB |
| Fast, same quality change, FFZ audio | 0.80 s | 45 MB |

These are single end-to-end observations with real completed browser downloads and a roughly 100 ms polling interval. A separate test timed the export code from the request until the MP4 was ready, excluding capture and disk writes. It used the built worker with a test host, repeated source segments and a simulated download destination. The table shows medians of three runs per 60-second case.

| Processing for 60 seconds of video | Original audio | FFZ audio |
| --- | ---: | ---: |
| Normal, steady quality | 0.060 s | 0.511 s |
| Normal, two-second quality change | 8.578 s | 8.571 s |
| Normal, same change, isolated worker import fix | 8.496 s | 8.623 s |
| Fast, same change | 0.067 s | 0.551 s |

A separate five-minute steady test took **0.222 s** with original audio and **1.961 s** with FFZ to produce about 230 MB. The small difference between the two Normal builds is within run-to-run variation. The import fix eliminates a failed attempt and intermediate video files. The cost of re-encoding every frame remains. I did not benchmark an hour-long save, measure peak process memory, or establish a GPU throughput ceiling. These times do not predict the exact wait on a live channel.

End-to-end Normal results (`full-ui.log`) · Fast results (`full-fast.log`) · Timed runs (`bench.log`) · Downloaded file inspection (`inspect-ui.log`)

## Why two similar saves take very different amounts of time

The extension watches the compressed MP4 data going into Twitch’s player. Each recording connection gets its own worker and rolling buffer. Saving takes the available range up to the live playhead. Save All uses the next available keyframe near the requested start, so the oldest partial group can be omitted. In one test a request starting at 0.10 s actually began at 1.00 s.

The decision depends on the decoder configurations present in that range. A change can involve more than just the height printed on screen.

| Request | Current video work |
| --- | --- |
| Save All, one compatible configuration | Copy the existing compressed video into an MP4. This also applies to a single HEVC source in Normal mode. |
| Save All, multiple configurations, Normal | Decode, scale as needed, and encode the full selection as one H.264 video. |
| Save All or Save clip, Fast, supported mixed H.264 | Copy compressed frames with changing decoder parameters in an `avc3` MP4. Some players and editors may handle resolution changes poorly. |
| Fast, incompatible formats | Can still require a full encode. |
| Normal clip, one H.264 configuration | Copy when the start is within 40 ms of the keyframe. Otherwise the usual path encodes the selected clip to make the cut portable. |

Audio follows its own path. With consistent audio and no active FFZ profile, an export can copy packets. FFZ reads the compressor settings at save time and processes the chosen range offline. A change of audio format can require conversion even if FFZ is off. Checking the FFZ preference alone does not activate a compressor.

Relevant code includes [content.ts](../../src/content.ts) lines 734–884, [media.ts](../../src/media.ts) lines 612–789 and 1080–1252, and [export-job.ts](../../src/export-job.ts) lines 159–354 and 358–450.

## Fix these before release

### 1. The new worker encoder fails in the built extension

**Reproduced on Normal clips and mixed-quality Save All.** The worker’s dynamic import of `transcode-ring.ts` goes through Vite’s module preload helper. The emitted helper touches `document` before loading the encoder. The worker has no document, so it throws `document is not defined`. The host catches the error, remuxes separate segments and runs the older encoder. It can produce a perfectly playable file and pass the smoke tests. The “direct-from-ring transcode” log is written before the attempt succeeds.

Both generated browser targets contain this helper. I reproduced the exception in Brave with each target’s worker bundle. I also tested a separate build with a static import. The same mixed-quality and trimmed jobs completed with no segment retry. A simulated encoder failure on frame 31 then successfully retried and produced 630 video frames with 21.01 seconds of audio.

**Recommended fix** — statically import the worker encoder or build it as a worker entry with worker-safe loading. Add a packaged test that fails on any unexpected fallback, checks which path completed and counts encoder attempts. Keep a deliberate fallback test too.

[media.ts](../../src/media.ts) 1064 · [build.mjs](../../build.mjs) 37–66 · generated engine (`../../dist/engine.js`) and preload helper (`../../dist/shared.js`) · [export-job.ts](../../src/export-job.ts) 225–239, 318–330 · original traces (`dist.log`) · static import comparison (`staticfixed.log`)

### 2. The extension can report success with missing audio

**Reproduced without fault injection through the actual Save All shortcut.** I fed six seconds of 48 kHz AAC, six seconds of 44.1 kHz AAC at the same video quality, then a lower-resolution segment. The saved video lasted 12.77 seconds. The audio timestamps jumped from **5.931 to 12.000 seconds**. The extension displayed “Full buffer saved.” Both track durations appeared plausible.

Independent worker tests confirmed the consequences.

- A Normal 11-second clip spanning the rate change had only **5.44 seconds of audio**.
- With FFZ active, one 13-second output had a full-length audio track with six silent seconds where an 880 Hz test tone belonged.
- The isolated import fix preserved that tone and the full clip audio in the ordinary cases. Forcing audio setup or streaming to fail could still produce only 5.95 seconds of audio in 12 seconds of video. A failure after two audio batches could produce a six-second gap with no warning.

The fallback builds intermediate video segments and only writes audio compatible with the first audio configuration of each segment. A segment can span several audio configurations. Once the other samples are discarded, later FFZ processing cannot recover them. Other fallback branches compare only codec names or silently proceed when required audio conversion is unavailable. The success message uses the input’s audio flag.

**Recommended fix** — plan audio independently of video. Keep every source configuration and its timestamps until delivery. If FFZ fails, retry without compression while preserving required conversion. When conversion is essential and fails, explain the problem and offer separate intact parts or an explicit video-only choice. Never silently discard a track. Compare expected audio coverage with actual written packets. Use known tones in tests to catch silent gaps even when the track length is correct. Apply the same policy to preview.

[media.ts](../../src/media.ts) 586–588, 735–737, 790–833, 1011–1018, 1263–1289 · [export-job.ts](../../src/export-job.ts) 194–212, 290–347 · [transcode-ring.ts](../../src/transcode-ring.ts) 272–295 · [transcode.ts](../../src/transcode.ts) 222–252 · tone measurements (`tones.log`) · audio error traces (`message-static.log`)

### 3. Mixed frame rates can lose frames and create duplicate timestamps

**Reproduced.** Six seconds at 360p30, five seconds at 180p60, then six more seconds at 360p30 contain 660 frames. The following counts came from decoding the output. The issue depends on which part has the higher frame rate. The common 1080p60 to 480p30 test did not show this pattern in the exact 60-second worker fixture.

| 17-second test | Decoded frames | Repeated or backward presentation times |
| --- | ---: | ---: |
| Normal, current build | 590 | 93 |
| Normal, worker import fix alone | 560 | 50 |
| Fast, current build | 660 | 0 |
| Normal, isolated timestamp experiment | 660 | 0 |

Both encoders derive timing from the highest-resolution run and use a minimum frame spacing. They also ask the muxer to round timestamps to one fixed rate. Shorter frame intervals can be dropped or assigned the same timestamp. FFmpeg returned success while printing timing errors.

**Recommended fix** — preserve the source presentation times through the scale and encode steps. Treat the estimated encoder frame rate separately from MP4 timestamp rounding. In a disposable build I removed fixed-rate rounding from the worker output and reduced the frame-spacing filter to one microsecond. That preserved all 660 frames with and without FFZ. Validate fractional rates, reordered frames and target editors before adopting the experiment.

[transcode-ring.ts](../../src/transcode-ring.ts) 90–115, 219, 363, 399–406 · [transcode.ts](../../src/transcode.ts) 137–143, 255, 303, 406, 512 · decoded outputs (`inspect.log`) · timestamp experiment (`more.log`)

A separate timing issue affected **Fast mode**. Both actual mixed-quality downloads had two frames stamped at 31.966667 seconds, at the return to 1080p. The video decoded, but FFmpeg flagged a timing error. The worker-only fixture that reset the source at each change did not expose it. Test contiguous SourceBuffer appends with different timestamp offsets. Preserve any future reference frames needed to decode earlier frames while ensuring only one visible frame occupies the switch point. If the join cannot be proven safe, route to a compatible conversion or offer separate files.

Packet evidence (`boundary.log`) · [media.ts](../../src/media.ts) 680–688, 756–788 · download inspection (`inspect-ui.log`)

### 4. Cancel and success messages can be wrong

**Reproduced in the unpacked build.** I delayed the browser’s download call, canceled during “Finalizing,” confirmed “Save canceled,” and allowed the call to finish. A real MP4 still completed. The UI clears its state and the job’s abort signal stops reaching the work at delivery. Both browser backends wait for the download result without an explicit cancellation path.

A second Save All request while one was running returned the same empty message used for success. The popup treats an empty message as “Full buffer saved to Downloads.” A canceled job can produce the same misleading message. A separate test with two embedded Twitch players produced **two file requests for one tab-level action**, one per channel. The popup and keyboard relay address the whole tab.

**Recommended fix** — give each export one ID from click to browser download. Return explicit outcomes for busy, canceled, failed and saved. Show success only for a confirmed completed download. If cancel arrives early, remember it until the download ID exists and cancel the in-progress download. If the browser already finished, say so. Never automatically delete a completed user file. Route actions to the selected player’s frame and document. When more than one player is eligible, identify the target in the popup.

Reproduction log (`ui-test.log`) · [content.ts](../../src/content.ts) 693–710, 888, 965–973, 1881–1892 · [ui.ts](../../src/ui.ts) 462–523 · [background.ts](../../src/background.ts) 69–96, 171–179 · [background.firefox.ts](../../src/background.firefox.ts) 39–51, 105–132 · [offscreen.ts](../../src/offscreen.ts) 33–61

### 5. Rewind history can be lost or grow beyond the chosen setting

- **Typing a longer duration can erase earlier history.** I started with 13 seconds recorded in a 120-second window and typed `600` into Custom time. The first digit committed six seconds and pruned the live buffer. The final 600-second setting still had a start time of six seconds. Keep live RAM estimates, but commit duration once on Enter, blur or a deliberate choice. Leave the existing window intact on cancellation.
- **Leaving the editor open pins all intervening video.** A ten-second window grew from 1.04 MB to 14.81 MB and retained 142 seconds in my accelerated input test. Closing it restored ten seconds. This behavior protects the selection, but the amount retained grows for as long as the editor remains open. Save All also holds history until delivery finishes. Keep a bounded live buffer and a separate snapshot of the requested footage. Give the editor a visible retention budget or an explicit choice to extend it. Preserve the current selection when the budget is reached.
- **Cancel during audio setup can strand a whole snapshot.** I canceled during the audio encoder capability check. The caller reported cancellation, but I could finish the same supposedly released job 50 ms later and recover a 2,205,013-byte MP4. The host marks the prepared job released before the worker has received the finishing request. Use one idempotent release in a `finally` block regardless of who won the race. A canceled ID should always reject a later finish.
- **The RAM label counts packet payload bytes.** It excludes packet objects, parsers, snapshots after pruning, previews, sound processing, encoder surfaces and finished files awaiting delivery. At 6,000 Kbps, two hours is about 5.4 GB per stream just for compressed payload. Two such tabs approach 10.8 GB. On a 64 GB machine, a per-stream 10% threshold can miss that combined load. Label it “Buffered media across players” and estimate the combined impact. Avoid a high-frequency system-memory poll.

Settings and cancellation evidence (`ui-test.log`) · retention tests (`rings.log`) · canceled snapshot probe (`dist.log`) · [ui.ts](../../src/ui.ts) 390–428, 590–608 · [capture.ts](../../src/capture.ts) 55–58, 220 · [media.ts](../../src/media.ts) 171–181, 407–417 · [export-job.ts](../../src/export-job.ts) 195–211, 237–265, 349–352 · [engine.ts](../../src/engine.ts) 33–49, 119–145

## Other findings across the extension

| Area | Evidence and recommendation |
| --- | --- |
| Source replacement | **Reproduced in the buffer.** When a lower-resolution source replaced the old key without a reset, the new footage was ignored until 15 seconds elapsed. The recording can miss that interval. Keep the protection against concurrent duplicate feeds, but distinguish overlapping duplicates from new chronological footage. Test real player replacements, separate audio and video buffers, and ad recovery. See [media.ts](../../src/media.ts) 241–316 and ring tests (`rings.log`). |
| Duration, quality and filenames | **Reproduced.** A 250 ms gap before a switch produced a 12.00 s, 360p file whose fallback summary reported 12.25 s and 180p. The real shortcut test also labeled a 360p file 180p. Use the packed duration and output dimensions. Keep the original clock range separately. Label copied video and processed audio separately. See [export-job.ts](../../src/export-job.ts) 365–374, 395–403 and gap trace (`extra-dist.log`). |
| Preview and controls | **Code review.** Changing a range invalidates pending previews, but a render or FFZ pass already underway can continue and compete with Save. Cancel stale renders and reuse a matching preview plan. The short, single-quality preview can skip changed audio configurations, so compare it with the export. Left-handle and range drags explicitly seek to the beginning on release. Confirm that is the intended interaction before changing it. See [content.ts](../../src/content.ts) 600–673, 1646–1663 and [clip.ts](../../src/clip.ts) 42–71. |
| Long jobs and stalled saves | **Code review.** Worker errors currently post an issue without resolving outstanding requests. Audio readers can wait indefinitely without a terminal message. On a fatal worker failure, fail outstanding work, free resources and reconnect. Add a no-progress watchdog that distinguishes a stalled worker from a user deciding where to save. Stop retrying errors that will persist across attempts. See [offscreen.ts](../../src/offscreen.ts) 85–95, [background.firefox.ts](../../src/background.firefox.ts) 75–85 and [mp4.ts](../../src/mp4.ts) 20–115. |
| Audio and video concurrency | **Code review.** A failed parallel branch can leave the other branch running when the next attempt starts. The “software” attempt uses `no-preference`, which does not guarantee software encoding. Audio packets are retained for retry during a transcode. Bound the producer with acknowledgments, cancel and drain both branches before retrying, and keep one retry budget. At 192 Kbps the encoded audio alone can reach roughly 86 MB per hour. See [audio.ts](../../src/audio.ts) 281–285, 521–608 and [transcode-ring.ts](../../src/transcode-ring.ts) 234–251, 523–543. |
| Codec compatibility | **Limited to the tested files.** One generated AV1 file decoded with FFmpeg but raised a range error in the bundled Mediabunny 1.66.8 parser on both the complete file and the assembled fragment. Keep this fixture and test a dependency update separately. It does not establish failure on every AV1 stream. Single-quality HEVC was copied as HEVC. Fast mode with HEVC plus H.264 used conversion. Narrow the promises in [README.md](../../README.md) and [ui.ts](../../src/ui.ts) 298–304. |
| Privacy and packaging | **Code review.** I found local media processing, Twitch-scoped host access, no clip library and no runtime telemetry or upload path. FFZ copies parameter values and re-creates the effect offline. Update [PRIVACY.md](../../PRIVACY.md) to explain automatic Save All downloads alongside Save As. The diagnostic `public/check.*` pages and old export handlers merit a usage review before shipping. Keep the handlers still needed for preview. |
| Release reliability | **Code review.** The [release workflow](../../.github/workflows/release.yml) builds, tests and lints but skips the packaged browser export checks. Its three publish switches default to on. Require explicit store selection and a successful packaged export test first. The Firefox upload loop in [publish.mjs](../../scripts/publish.mjs) 192–206 can fall through after 40 polls without a successful validation. Fail on timeout. Include `src/export-job.ts` and `src/transcode-ring.ts` in the eventual commit and assign a distinct release version. |

## What I would build from scratch

1. **One snapshot per click.** Store references to immutable compressed groups for the selected range. Let the live buffer continue rolling. All retries read that same snapshot. Release it when the file has been built, before waiting on a browser dialog.
2. **One timeline and one decision.** Map source time to output time once. Plan video boundaries, audio configuration changes, gaps and keyframes independently. Return the chosen route, reason and expected output to the UI. Avoid constructing a complete plan twice for common copy-only saves.
3. **Keep one Save All button.** Copy compatible video by default. For mixed H.264, offer a remembered preference between fast source copy and a single-resolution MP4 for broader compatibility. Retain the compatibility-first default until switch-boundary tests pass. Give precise clips their own decision so enabling quick full-buffer saves does not change the accuracy of a trimmed clip. For unsupported changes, explain the conversion cost and optionally offer original-quality parts.
4. **Bound expensive work.** Let ordinary recording and copy saves continue independently. Limit simultaneous full video encodes across tabs, apply backpressure to audio, and cap queued preview work. Keep the existing 16 MiB writer. Optimize it further only if profiling points there.
5. **Make failures observable locally.** Record the route, reason, source and output duration, video and audio changes, attempt count, stage times, output bytes and final download state in a small local diagnostic view. Exclude channel details, URLs, filenames and media. Separate “Copying video,” “Converting video,” “Processing audio” and “Writing file.” A second pass should be visible. Never equate 100% encoding with a completed download.

For the current build, choosing a stable Twitch quality when your connection supports it can avoid unnecessary conversions. Fast mode is useful for time-sensitive saves when your player handles changing resolutions. Check an important file around each switch before relying on it. The FFZ checkbox matters when a compressor is active. Disabling it will not remove the cost of a full video conversion.

## Verification and limits

- TypeScript, both browser builds and all 29 existing unit/build tests passed. The existing Brave browser, settings, memory, editor, editor with FFZ and Firefox smoke scripts also passed. A separate Firefox Shift+S run saved a playable 13.27-second H.264/Opus file. The test players used generated local media and disposable profiles.
- I decoded and inspected 90 outputs across original, experimental and fault-injection runs. The 90 files include repeated fixtures and comparisons of the same case in several builds. Evidence includes 70 initial inspections (`inspect.log`), 14 additional checks (`more.log`) and six browser downloads (`inspect-ui.log`). A successful process exit alone missed audio loss and non-increasing timestamps.
- All eight combinations of Save All or clip, Fast or Normal, and FFZ preference on or off produced 15 frames in a half-second video-only test. A trimmed Fast clip spanning changes decoded to 17.05 seconds with 17.049 seconds of audio.
- Large-file checks included real 44–54 MB MP4s, overlapping writes across 16 and 32 MiB chunk boundaries, and a sparse test of the muxer’s 64-bit `mdat` and `co64` handling beyond 4 GiB. That last test exercised header arithmetic without allocating or downloading a real 4 GiB movie.
- I did not test private Twitch sessions, actual ad-blocker combinations, a long live stream, every player/editor, a physical multi-gigabyte download, browser restarts mid-save or idle CPU/GPU percentages. The frequency of the reproduced conditions on a particular channel is unknown. I did not change the extension source, the user’s installed profiles or any store listing.

**Before publishing**, make the browser tests assert the completed path, packet timing, decoded frame counts, tone coverage, one download per intended player and no retained jobs after cancellation. Run them against the exact bundles being packaged. These checks would catch the highest-impact failures above even when an MP4 exists and plays.

### Local examples and reproduction

The examples use generated video patterns and test tones. Turn the volume down before playing them.

- Save All with the audio gap (`full-swabr.mp4`) has a 6.069-second gap between consecutive audio packet timestamps. The video changes quality near the end. The extension called this a successful save.
- Compare the 11-second clip with missing audio (`dist-out-changeclip.mp4`) and the same clip with the worker import fixed (`static-out-changeclip.mp4`). The latter includes the higher-pitched second tone.
- Compare the mixed-rate Normal export (`dist-out-fps.mp4`) with the timestamp experiment (`vfr-out-fps.mp4`). The decoded counts and timing checks are in the logs above.

The isolated folder retains the generated inputs and test harnesses. The project source and browser builds in that folder reflect the audit snapshot. `full-ui.mjs` drives the actual shortcut for the Normal cases. `full-fast.mjs` repeats the mixed stream with Fast enabled. `ui-test.mjs` reproduces cancellation, settings pruning and frame routing. `bench.mjs` compares the built worker with the isolated static import variant. `vfr.mjs` contains the timestamp experiment. These are local diagnostic scripts, separate from the repository’s test suite. The generated comparison videos that were large or redundant were removed after measuring them.
