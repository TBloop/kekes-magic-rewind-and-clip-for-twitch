# Privacy and permissions

Live Rewind & Clip for Twitch processes media locally. It has no telemetry, external service, remote configuration, sign-in, or advertising. Choosing higher playback quality can change the traffic Twitch delivers to your browser.

The extension runs on twitch.tv, www.twitch.tv and player.twitch.tv. It observes the active video player, source buffers and small dedicated-worker bootstrap blobs used by the player. It copies unencrypted MP4 packets or, when enabled and needed, records the playing video element. The rolling buffer is temporary. The extension does not intentionally write rolling footage to files. Browser memory management can page data to disk.

When FFZ audio is enabled for clips, the extension reads the active compressor and gain parameters from the stream's video element and applies them locally to clip audio. It does not record the system mix.

The extension uses the channel, stream title, category, clip time and quality to suggest a filename. Save As writes the MP4 to the location you choose. The extension keeps no clip archive, thumbnails or persistent list of downloads. Temporary download URLs are released after export or cancellation. Your browser manages download history.

Upgrading to version 0.6.0 leaves any clips stored by older versions untouched. The current version does not open that storage.

- Twitch host access supports the player integration and discovery of eligible tabs.
- System memory provides total and available RAM to manage the shared rolling buffer. Readings stay in memory on this device.
- Storage keeps settings and temporary download references on this device.
- Offscreen documents run the media workers, apply optional audio processing and create local download URLs.
- Downloads starts exports, monitors their status and reveals files in the system folder on request.

No camera, microphone, desktop capture, or general browsing-history permission is requested.
