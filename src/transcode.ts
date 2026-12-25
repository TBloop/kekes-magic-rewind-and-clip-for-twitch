import {
  Input,
  BlobSource,
  BufferSource,
  MP4,
  EncodedPacketSink,
  EncodedAudioPacketSource,
  VideoSampleSink,
  VideoSampleSource,
  canEncodeVideo,
} from 'mediabunny'
import { mp4Output } from './mp4.ts'

// Re-encode the saved clip to H.264 (AVC) starting cleanly at 0.000s with a
// fresh IDR keyframe and no MP4 edit-list preroll, for maximum compatibility
// across VLC, Windows Media Player, Discord, mobile, and browsers.
export async function compatible(
  blob: Blob,
  duration: number,
  onProgress?: (progress: number) => void,
): Promise<{ blob: Blob; encoded: boolean }> {
  if (!(blob instanceof Blob) || !Number.isFinite(duration) || duration <= 0 || duration > 7210)
    throw Error('Invalid export job.')
  const source =
    blob.size <= 48 * 1024 * 1024 ? new BufferSource(await blob.arrayBuffer()) : new BlobSource(blob)
  const input = new Input({ source, formats: [MP4] })
  try {
    const video = await input.getPrimaryVideoTrack()
    const audio = await input.getPrimaryAudioTrack()
    if (!video) throw Error('Video track unavailable')
    const width = video.displayWidth
    const height = video.displayHeight
    const packetStats = await video.computePacketStats(120)
    const fps = packetStats.averagePacketRate || 30
    const bitrate = Math.min(20_000_000, Math.max(2_500_000, Math.round(width * height * fps * 0.12)))
    const supported = await canEncodeVideo('avc', { width, height, bitrate })
    if (!supported) return { blob, encoded: false }

    const audioCodec = audio ? await audio.getCodec() : null
    const audioConfig = audio ? await audio.getDecoderConfig() : null
    const hasAudio = !!(audio && audioCodec && audioConfig)

    const picture = new VideoSampleSource({
      codec: 'avc',
      bitrate,
      keyFrameInterval: 1,
    })
    const sound = hasAudio ? new EncodedAudioPacketSource(audioCodec) : undefined
    const { output, finish } = mp4Output(false)
    output.addVideoTrack(picture)
    if (sound) output.addAudioTrack(sound)
    await output.start()

    const copyAudio = async () => {
      if (!audio || !sound || !audioConfig) return
      let first = true
      for await (const packet of new EncodedPacketSink(audio).packets()) {
        if (packet.timestamp >= duration + 0.05) break
        const ts = Math.max(0, packet.timestamp)
        const clone = packet.clone({ timestamp: ts })
        await sound.add(clone, first ? { decoderConfig: audioConfig } : undefined)
        first = false
      }
      sound.close()
    }

    const encodeVideo = async () => {
      const sink = new VideoSampleSink(video)
      let first = true
      let origin = 0
      let lastReport = 0
      for await (const sample of sink.samples(0, duration)) {
        try {
          if (first) {
            origin = Math.max(0, sample.timestamp)
          }
          const ts = Math.max(0, sample.timestamp - origin)
          const remaining = duration - ts
          if (!first && remaining <= 0.001) break
          sample.setTimestamp(ts)
          if (sample.duration > remaining && remaining > 0) sample.setDuration(remaining)
          await picture.add(sample, first ? { keyFrame: true } : undefined)
          first = false
          const now = performance.now()
          if (onProgress && now - lastReport >= 60) {
            lastReport = now
            onProgress(Math.min(0.99, Math.max(0, ts / duration)))
          }
        } finally {
          sample.close()
        }
      }
      if (first) throw Error('No video frames decoded')
      picture.close()
    }

    await Promise.all([encodeVideo(), copyAudio()])
    onProgress?.(1)
    return { blob: await finish(), encoded: true }
  } finally {
    input.dispose()
  }
}
