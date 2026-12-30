# Recording and export regression notes for 0.6.19

## What the historical comparison found

I ran the same synthetic feed against the saved pre-stabilization source, commits `9fa87f8` and `d7c93f1`, and the 0.6.19 working tree. The primary feed supplied one second of video, then the backup and primary supplied the same eight seconds on different SourceBuffers. The lower-resolution backup arrived first for each pair.

| Source | Recorded duration | Quality changes | False gaps |
| --- | ---: | ---: | ---: |
| Pre-stabilization snapshot | 9 s | 0 | 0 |
| 0.6.17 and 0.6.18 | 17 s | 16 | 8 |
| 0.6.19 | 9 s | 0 | 0 |

The original guard discarded a secondary feed for up to 15 seconds. That also lost footage when the primary genuinely went away. Allowing a chronological replacement fixed the missing footage, but the returning primary reset the clock. The new code lets overlapping higher-quality footage replace the backup on the same timeline. A late replacement inside older history must cover the matching group before it can replace it. Video-only replacements preserve separate audio.

## Export behavior to preserve

- **Normal and Fast Mode.** Keep a steady Save All on the keyframe-aligned copy path. Convert incompatible switches to one resolution in Normal mode. Keep precise trims independent from the Fast Mode setting for Save All.
- **H.264 switches.** Fast Mode uses `avc3`. An empty decoder configuration is usable when the first keyframe supplies complete SPS and PPS data. Reuse those settings on later keyframes within that run. Require fresh settings across a switch. Decline incomplete updates.
- **Frame timing.** Select encoder dimensions from the largest picture and the encoder rate from the fastest run. Preserve the individual presentation timestamps. The bundled MP4 writer derives its time scale from a supplied fixed frame rate, which can collapse distinct frames onto one timestamp.
- **HEVC.** If the browser lacks an HEVC decoder for conversion, a single HEVC trim can use a source copy. Warn about possible leading frames. A mixed export that cannot be decoded should fail with the location and a trimming suggestion.
- **Long saves.** Keep a frozen selection while recording continues. A hardware retry gets a fresh audio stream from that selection. Retaining every processed packet or re-reading the moving buffer can increase memory use or change the selected content. Keep pacing and the 16 MiB chunked writer. Build the final Blob before the writer releases its chunks.
- **Delivery.** The media host handles large exports. Only progress, summaries and download references need to reach the extension UI. Encoding completion and download completion are separate events.

## Checks

Run `node --test tests/*.test.mjs` with FFmpeg and FFprobe available. The media suite exercises 92 seconds of competing appends in both orders and alternating order, delayed upgrades, independent audio, a real downgrade, H.264 in-band settings, mixed rates and simulated missing HEVC decoding. The export suite checks cancellation, retries, queueing and the HEVC source-copy warning.

Build isolated packages with `node build.mjs --stage` and `node build.mjs --firefox --stage`. Run `node tests/export.mjs --stage`, `node tests/firefox.mjs --stage` and `node tests/editor.mjs --stage --ffz` against them. These checks use generated streams. They do not reproduce a particular live ad break, every browser driver, or playback in every external player.
