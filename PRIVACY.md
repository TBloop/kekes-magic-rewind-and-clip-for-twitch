# Privacy and permissions

keke's Magic Rewind and Clip for Twitch processes media locally. It has no telemetry, external service, remote configuration, sign-in, or advertising.

The extension runs on twitch.tv, www.twitch.tv and player.twitch.tv. It observes the active video player, source buffers and small dedicated-worker bootstrap blobs used by the player. It copies unencrypted MP4 packets from the playing stream. The rolling buffer is temporary. The extension does not intentionally write rolling footage to files. Browser memory management can page data to disk.

When FFZ audio is enabled for clips, the extension reads the active compressor and gain parameters from the stream's video element and applies them locally to clip audio. It does not record the system mix.

The extension uses the channel, stream title, category, clip time and quality to suggest a filename. Save clip requests a Save As dialog. Save All uses your browser’s download location. The extension keeps no clip archive, thumbnails or persistent list of downloads. Temporary download URLs are released after export or cancellation. Your browser manages download history. The extension keeps up to five save reports in memory for troubleshooting. These include format changes, timing, output size and save status. They exclude media, channel names, URLs and filenames.

- Twitch host access supports the player integration and discovery of eligible tabs.
- System memory provides total system RAM on Chromium to warn before selecting 1+ hour buffer lengths when estimated buffers across active tabs exceed 10% of physical RAM. Readings stay in memory on this device.
- Storage keeps settings and temporary download references on this device.
- Offscreen documents run the media workers, apply optional audio processing and create local download URLs.
- Downloads starts exports, monitors their status and reveals files in the system folder on request.

No camera, microphone, desktop capture, or general browsing-history permission is requested.
