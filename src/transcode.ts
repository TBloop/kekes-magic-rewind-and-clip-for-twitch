import {
  Input,
  BlobSource,
  BufferSource,
  MP4,
  EncodedPacketSink,
  EncodedAudioPacketSource,
  VideoSample,
  VideoSampleSink,
  VideoSampleSource,
  canEncodeVideo,
} from 'mediabunny'
import { mp4Output } from './mp4.ts'

export type Segment = { blob: Blob; duration: number }

function openInput(blob: Blob) {
  return blob.size <= 48 * 1024 * 1024
    ? blob.arrayBuffer().then((buf) => new Input({ source: new BufferSource(buf), formats: [MP4] }))
    : Promise.resolve(new Input({ source: new BlobSource(blob), formats: [MP4] }))
}

// Re-encode one or more clip segments to H.264 (AVC) starting cleanly at 0.000s
// with a fresh IDR keyframe, no MP4 edit-list preroll, and seamless stitching
// across Twitch Auto / HEVC decoder config changes.
export async function compatible(
  segments: Segment[],
  onProgress?: (progress: number) => void,
  signal?: AbortSignal,
): Promise<{ blob: Blob; encoded: boolean }> {
  const valid = segments.filter((s) => s.blob instanceof Blob && Number.isFinite(s.duration) && s.duration > 0)
  if (!valid.length) throw Error('Invalid export job.')
  const totalDuration = valid.reduce((sum, s) => sum + s.duration, 0)
  if (totalDuration <= 0 || totalDuration > 14410) throw Error('Invalid export job.')
  signal?.throwIfAborted()

  const inputs: Input[] = []
  try {
    for (const seg of valid) {
      signal?.throwIfAborted()
      inputs.push(await openInput(seg.blob))
    }

    // Pick encoding parameters from the largest valid video track across segments,
    // and verify WebCodecs decodability upfront (e.g. Firefox lacks HEVC WebCodecs decoding).
    let width = 0,
      height = 0,
      fps = 30
    let firstAudioCodec: any = null
    let firstAudioConfig: AudioDecoderConfig | null = null
    for (const input of inputs) {
      const v = await input.getPrimaryVideoTrack()
      if (v) {
        if (!(await v.canDecode())) {
          if (valid.length === 1) return { blob: valid[0].blob, encoded: false }
          const vc = await v.getCodec()
          throw Error(
            vc === 'hevc'
              ? 'This browser cannot re-encode HEVC across a quality change — trim the purple range to stay on one side of it.'
              : 'This browser cannot decode this stream codec across a quality change.',
          )
        }
        if (v.displayWidth * v.displayHeight > width * height) {
          width = v.displayWidth
          height = v.displayHeight
          const stats = await v.computePacketStats(120)
          if (stats.averagePacketRate > 0) fps = stats.averagePacketRate
        }
      }
      if (!firstAudioCodec) {
        const a = await input.getPrimaryAudioTrack()
        if (a) {
          const codec = await a.getCodec()
          const cfg = await a.getDecoderConfig()
          if (codec && cfg) {
            firstAudioCodec = codec
            firstAudioConfig = cfg
          }
        }
      }
    }
    if (!width || !height) throw Error('Video track unavailable')

    const bitrate = Math.min(20_000_000, Math.max(2_500_000, Math.round(width * height * fps * 0.12)))
    const supported = await canEncodeVideo('avc', { width, height, bitrate })
    if (!supported) {
      if (valid.length === 1) return { blob: valid[0].blob, encoded: false }
      throw Error('H.264 encoder unavailable to join quality changes.')
    }

    const picture = new VideoSampleSource({
      codec: 'avc',
      bitrate,
      keyFrameInterval: 1,
      sizeChangeBehavior: 'contain',
    })
    const sound = firstAudioCodec ? new EncodedAudioPacketSource(firstAudioCodec) : undefined
    const { output, finish } = mp4Output(false)
    output.addVideoTrack(picture)
    if (sound) output.addAudioTrack(sound)
    await output.start()

    const copyAudio = async () => {
      if (!sound || !firstAudioConfig) return
      let first = true
      let offset = 0
      let lastTs = -1
      for (let i = 0; i < inputs.length; i++) {
        signal?.throwIfAborted()
        const seg = valid[i]
        const audio = await inputs[i].getPrimaryAudioTrack()
        if (audio) {
          const codec = await audio.getCodec()
          if (codec === firstAudioCodec) {
            for await (const packet of new EncodedPacketSink(audio).packets()) {
              signal?.throwIfAborted()
              if (packet.timestamp >= seg.duration + 0.05) break
              const ts = Math.max(0, packet.timestamp) + offset
              if (ts <= lastTs) continue
              lastTs = ts
              const clone = packet.clone({ timestamp: ts })
              await sound.add(clone, first ? { decoderConfig: firstAudioConfig } : undefined)
              first = false
            }
          }
        }
        offset += seg.duration
      }
      sound.close()
    }

    const encodeVideo = async () => {
      let globalFirst = true
      let offset = 0
      let lastTs = -1
      let lastReport = 0
      let canvas: OffscreenCanvas | undefined
      let ctx: OffscreenCanvasRenderingContext2D | null = null
      for (let i = 0; i < inputs.length; i++) {
        signal?.throwIfAborted()
        const seg = valid[i]
        const video = await inputs[i].getPrimaryVideoTrack()
        if (!video) {
          offset += seg.duration
          continue
        }
        const sink = new VideoSampleSink(video)
        let segFirst = true
        let segOrigin = 0
        let emittedInSeg = false
        for await (const sample of sink.samples(0, seg.duration)) {
          let scaled: VideoSample | undefined
          try {
            signal?.throwIfAborted()
            if (segFirst) {
              segOrigin = Math.max(0, sample.timestamp)
              segFirst = false
            }
            const localTs = Math.max(0, sample.timestamp - segOrigin)
            const remaining = seg.duration - localTs
            if (!globalFirst && remaining <= 0.001) break
            const ts = offset + localTs
            if (ts <= lastTs) continue
            lastTs = ts
            const dur = sample.duration > remaining && remaining > 0 ? remaining : sample.duration
            let outSample = sample
            // Keep the highest segment's resolution instead of locking output to a low-res first segment.
            if (sample.displayWidth !== width || sample.displayHeight !== height) {
              if (!canvas) {
                canvas = new OffscreenCanvas(width, height)
                ctx = canvas.getContext('2d')
                if (ctx) ctx.imageSmoothingQuality = 'high'
              }
              if (ctx) {
                ctx.fillStyle = '#000'
                ctx.fillRect(0, 0, width, height)
                sample.drawWithFit(ctx, { fit: 'contain' })
                scaled = new VideoSample(canvas, { timestamp: ts, duration: dur })
                outSample = scaled
              }
            }
            if (outSample === sample) {
              sample.setTimestamp(ts)
              if (dur !== sample.duration) sample.setDuration(dur)
            }
            await picture.add(outSample, globalFirst || !emittedInSeg ? { keyFrame: true } : undefined)
            globalFirst = false
            emittedInSeg = true
            const now = performance.now()
            if (onProgress && now - lastReport >= 60) {
              lastReport = now
              onProgress(Math.min(0.99, Math.max(0, ts / totalDuration)))
            }
          } finally {
            scaled?.close()
            sample.close()
          }
        }
        offset += seg.duration
      }
      if (globalFirst) throw Error('No video frames decoded')
      picture.close()
    }

    await Promise.all([encodeVideo(), copyAudio()])
    signal?.throwIfAborted()
    onProgress?.(1)
    return { blob: await finish(), encoded: true }
  } finally {
    for (const input of inputs) input.dispose()
  }
}
