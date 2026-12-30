import {
  Input,
  BlobSource,
  BufferSource,
  MP4,
  EncodedPacket,
  EncodedPacketSink,
  EncodedAudioPacketSource,
  EncodedVideoPacketSource,
  AudioSampleSource,
  VideoSample,
  VideoSampleSink,
  VideoSampleSource,
  canEncodeVideo,
  type InputAudioTrack,
} from 'mediabunny'
import { mp4Output } from './mp4.ts'
import {
  renderCompressedAudio,
  resolveFfzAudioConfig,
  type AudioTrackSlice,
  type PaceControl,
} from './audio.ts'
import type { Compression } from './shared'

export type Segment = { blob: Blob; duration: number }

function openInput(blob: Blob) {
  return blob.size <= 48 * 1024 * 1024
    ? blob.arrayBuffer().then((buf) => new Input({ source: new BufferSource(buf), formats: [MP4] }))
    : Promise.resolve(
        new Input({ source: new BlobSource(blob, { maxCacheSize: 32 * 1024 * 1024 }), formats: [MP4] }),
      )
}

function avcLevelHex(width: number, height: number, fps: number) {
  const mb = Math.ceil(width / 16) * Math.ceil(height / 16)
  const mbps = mb * fps
  if (mb <= 3600 && mbps <= 108000) return '1f' // 3.1 (720p30)
  if (mb <= 8192 && mbps <= 245760) return '28' // 4.0 (1080p30 / 720p60)
  if (mb <= 8704 && mbps <= 522240) return '2a' // 4.2 (1080p60)
  if (mb <= 36864 && mbps <= 983040) return '33' // 5.1 (1440p60 / 4K30)
  if (mb <= 36864 && mbps <= 2073600) return '34' // 5.2 (4K60)
  return '3c' // 6.0
}

async function resolveDirectAvcConfig(
  width: number,
  height: number,
  fps: number,
  bitrate: number,
  hardwareAcceleration: 'prefer-hardware' | 'no-preference',
): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') return null
  const level = avcLevelHex(width, height, fps)
  for (const prof of ['64', '4d', '42']) {
    const cfg: VideoEncoderConfig = {
      codec: `avc1.${prof}00${level}`,
      width,
      height,
      bitrate,
      framerate: Math.max(1, Math.round(fps)),
      hardwareAcceleration,
      latencyMode: 'quality',
      avc: { format: 'avc' },
    }
    try {
      const sup = await VideoEncoder.isConfigSupported(cfg)
      if (sup.supported) return cfg
    } catch {
      /* Try next profile. */
    }
  }
  return null
}

// Re-encode one or more clip segments to H.264 (AVC) starting cleanly at 0.000s
// with a fresh IDR keyframe, no MP4 edit-list preroll, and seamless stitching
// across Twitch Auto / HEVC decoder config changes. When `profile` is supplied,
// FFZ audio compression runs in parallel with video encoding inside the same pass.
export async function compatible(
  segments: Segment[],
  onProgress?: (progress: number) => void,
  signal?: AbortSignal,
  profile?: Compression,
  onRetry?: () => void,
): Promise<{ blob: Blob; encoded: boolean; processed: boolean; audioWarning?: string }> {
  const valid = segments.filter(
    (s) => s.blob instanceof Blob && Number.isFinite(s.duration) && s.duration > 0,
  )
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
      fps = 0,
      sourceBitrate = 0
    let firstAudioCodec: any = null
    let firstAudioConfig: AudioDecoderConfig | null = null
    let firstAudioRate = 0
    let hasDecodableAudio = false
    const audioTracks: (InputAudioTrack | null)[] = []
    const preferHwDecode: boolean[] = []
    for (const input of inputs) {
      const v = await input.getPrimaryVideoTrack()
      let hwDec = false
      if (v) {
        if (!(await v.canDecode())) {
          if (valid.length === 1) return { blob: valid[0].blob, encoded: false, processed: false }
          const vc = await v.getCodec()
          throw Error(
            vc === 'hevc'
              ? 'This browser cannot re-encode HEVC across a quality change - trim the purple range to stay on one side of it.'
              : 'This browser cannot decode this stream codec across a quality change.',
          )
        }
        const vCfg = await v.getDecoderConfig().catch(() => null)
        if (vCfg && typeof VideoDecoder !== 'undefined') {
          try {
            const hw = await VideoDecoder.isConfigSupported({
              ...vCfg,
              hardwareAcceleration: 'prefer-hardware',
            })
            hwDec = !!hw.supported
          } catch {
            hwDec = false
          }
        }
        const larger = v.displayWidth * v.displayHeight > width * height
        if (larger) {
          width = v.displayWidth
          height = v.displayHeight
        }
        const stats = await v.computePacketStats(120)
        if (stats.averagePacketRate > 0 && stats.averagePacketRate <= 240)
          fps = Math.max(fps, stats.averagePacketRate)
        if (larger && stats.averageBitrate > 0) sourceBitrate = stats.averageBitrate
      }
      preferHwDecode.push(hwDec)
      const a = await input.getPrimaryAudioTrack()
      audioTracks.push(a)
      if (a) {
        if (!firstAudioRate && a.sampleRate) firstAudioRate = a.sampleRate
        if (!hasDecodableAudio && profile && (await a.canDecode().catch(() => false))) {
          hasDecodableAudio = true
        }
        if (!firstAudioCodec) {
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
    fps ||= 30

    // Match the source stream's bitrate (with small headroom) rather than bloating 6 Mbps streams to 15 Mbps.
    const estimatedBitrate =
      sourceBitrate > 0 ? Math.round(sourceBitrate * 1.15) : Math.round(width * height * fps * 0.08)
    const bitrate = Math.min(20_000_000, Math.max(2_500_000, estimatedBitrate))
    const directHwCfg = await resolveDirectAvcConfig(width, height, fps, bitrate, 'prefer-hardware')
    const directSwCfg = directHwCfg
      ? null
      : await resolveDirectAvcConfig(width, height, fps, bitrate, 'no-preference')
    const hwEncodeSupported =
      !!directHwCfg ||
      (await canEncodeVideo('avc', {
        width,
        height,
        bitrate,
        frameRate: fps,
        hardwareAcceleration: 'prefer-hardware',
      }))
    const anySupported =
      hwEncodeSupported ||
      !!directSwCfg ||
      (await canEncodeVideo('avc', {
        width,
        height,
        bitrate,
        frameRate: fps,
      }))
    if (!anySupported) {
      if (valid.length === 1) return { blob: valid[0].blob, encoded: false, processed: false }
      throw Error('H.264 encoder unavailable to join quality changes.')
    }

    const ffzCfg = profile && hasDecodableAudio ? await resolveFfzAudioConfig(firstAudioRate || 48000) : null
    const ffzUnavailableWarning =
      profile && firstAudioCodec && !ffzCfg ? 'FFZ processing unavailable · original audio' : undefined

    const runAudio = async (
      ffzSound: AudioSampleSource | undefined,
      rawSound: EncodedAudioPacketSource | undefined,
      pace: PaceControl,
      signal: AbortSignal,
    ) => {
      if (ffzSound && ffzCfg && profile) {
        let offset = 0
        const slices: AudioTrackSlice[] = valid.map((seg, i) => {
          const slice = { track: audioTracks[i], offset, duration: seg.duration }
          offset += seg.duration
          return slice
        })
        await renderCompressedAudio(
          slices,
          profile,
          totalDuration,
          ffzSound,
          ffzCfg.sampleRate,
          undefined,
          signal,
          pace,
        )
        return
      }
      if (!rawSound || !firstAudioConfig) return
      const leadSec = pace.leadSeconds ?? 4
      let first = true
      let offset = 0
      let lastTs = -1
      for (let i = 0; i < inputs.length; i++) {
        signal?.throwIfAborted()
        const seg = valid[i]
        const audio = audioTracks[i]
        if (audio) {
          const codec = await audio.getCodec()
          if (codec !== firstAudioCodec) throw Error('Changing audio formats require conversion.')
          for await (const packet of new EncodedPacketSink(audio).packets()) {
            signal?.throwIfAborted()
            if (packet.timestamp >= seg.duration + 0.05) break
            const ts = Math.max(0, packet.timestamp) + offset
            if (ts <= lastTs) continue
            while (!pace.done() && ts > pace.ts() + leadSec && !signal?.aborted) {
              await pace.wait()
            }
            signal?.throwIfAborted()
            lastTs = ts
            const clone = packet.clone({ timestamp: ts })
            await rawSound.add(clone, first ? { decoderConfig: firstAudioConfig } : undefined)
            first = false
          }
        }
        offset += seg.duration
      }
      rawSound.close()
    }

    // Preserve variable frame rates at WebCodecs microsecond precision.
    const minStep = 0.000001

    const createVideoPace = (signal: AbortSignal) => {
      let curTs = 0
      let finished = false
      let wake: (() => void) | null = null
      const notify = () => {
        const fn = wake
        wake = null
        fn?.()
      }
      const onAbort = () => notify()
      signal?.addEventListener('abort', onAbort, { once: true })
      const pace: PaceControl = {
        ts: () => curTs,
        done: () => finished,
        wait: () =>
          new Promise<void>((r) => {
            wake = r
          }),
        leadSeconds: 4,
      }
      return {
        pace,
        advance(ts: number) {
          if (ts > curTs) {
            curTs = ts
            notify()
          }
        },
        finish() {
          finished = true
          notify()
          signal?.removeEventListener('abort', onAbort)
        },
      }
    }

    // Direct WebCodecs VideoEncoder path: keeps a 16-frame GPU encode queue instead of
    // stalling every 4 frames and avoids per-frame VideoSampleSource wrapper/muxer waits.
    const runDirectPass = async (
      encCfg: VideoEncoderConfig,
      applyFfz: boolean,
      signal: AbortSignal,
      pass: AbortController,
    ) => {
      const picture = new EncodedVideoPacketSource('avc')
      const ffzSound =
        applyFfz && ffzCfg
          ? new AudioSampleSource({ codec: ffzCfg.codec, bitrate: ffzCfg.bitrate })
          : undefined
      const rawSound =
        !ffzSound && firstAudioCodec ? new EncodedAudioPacketSource(firstAudioCodec) : undefined
      const { output, finish } = mp4Output(false, totalDuration <= 120)
      output.addVideoTrack(picture)
      if (ffzSound) output.addAudioTrack(ffzSound)
      else if (rawSound) output.addAudioTrack(rawSound)
      await output.start()

      const vPace = createVideoPace(signal)
      const encodeVideo = async () => {
        let encErr: unknown = null
        let vFirst = true
        let lastMux = Promise.resolve()
        let wakeDequeue: (() => void) | null = null
        const onDequeue = () => {
          const fn = wakeDequeue
          wakeDequeue = null
          fn?.()
        }
        const onAbort = () => onDequeue()
        signal?.addEventListener('abort', onAbort, { once: true })

        const encoder = new VideoEncoder({
          output(chunk, meta) {
            try {
              const pkt = EncodedPacket.fromEncodedChunk(chunk)
              let muxMeta: EncodedVideoChunkMetadata | undefined
              if (vFirst) {
                vFirst = false
                const dc = meta?.decoderConfig
                muxMeta = {
                  decoderConfig: {
                    codec: dc?.codec ?? encCfg.codec,
                    codedWidth: dc?.codedWidth ?? width,
                    codedHeight: dc?.codedHeight ?? height,
                    description: dc?.description,
                    colorSpace: dc?.colorSpace ?? {
                      primaries: 'bt709',
                      matrix: 'bt709',
                      transfer: 'bt709',
                      fullRange: false,
                    },
                  },
                }
              }
              lastMux = lastMux
                .then(() => picture.add(pkt, muxMeta))
                .catch((e) => {
                  encErr ??= e
                  onDequeue()
                })
            } catch (e) {
              encErr ??= e
              onDequeue()
            }
          },
          error(e) {
            encErr ??= e
            onDequeue()
          },
        })
        encoder.addEventListener('dequeue', onDequeue)
        encoder.configure(encCfg)

        const MAX_ENCODE_QUEUE = 16
        try {
          let globalFirst = true
          let offset = 0
          let lastTs = -1
          let lastKeyBucket = -1
          let lastReport = 0
          let fedFrames = 0
          let canvas: OffscreenCanvas | undefined
          let ctx: OffscreenCanvasRenderingContext2D | null = null
          const useHwDec = encCfg.hardwareAcceleration === 'prefer-hardware'

          for (let i = 0; i < inputs.length; i++) {
            signal?.throwIfAborted()
            if (encErr) throw encErr
            const seg = valid[i]
            const video = await inputs[i].getPrimaryVideoTrack()
            if (!video) {
              offset += seg.duration
              continue
            }
            const sink = new VideoSampleSink(
              video,
              preferHwDecode[i] && useHwDec ? { hardwareAcceleration: 'prefer-hardware' } : undefined,
            )
            let segFirst = true
            let segOrigin = 0
            let emittedInSeg = false
            for await (const sample of sink.samples(0, seg.duration)) {
              let rawFrame: VideoFrame | undefined
              let outFrame: VideoFrame | undefined
              try {
                signal?.throwIfAborted()
                if (encErr) throw encErr
                if (segFirst) {
                  segOrigin = Math.max(0, sample.timestamp)
                  segFirst = false
                }
                const localTs = Math.max(0, sample.timestamp - segOrigin)
                const remaining = seg.duration - localTs
                if (!globalFirst && remaining <= 0.001) break
                const ts = offset + localTs
                if (lastTs >= 0 && ts < lastTs + minStep) continue
                lastTs = ts
                const dur = sample.duration > remaining && remaining > 0 ? remaining : sample.duration
                const tsUs = Math.round(ts * 1e6)
                const durUs = Math.max(1, Math.round(dur * 1e6))

                rawFrame = sample.toVideoFrame()
                if (rawFrame.displayWidth !== width || rawFrame.displayHeight !== height) {
                  if (!canvas) {
                    canvas = new OffscreenCanvas(width, height)
                    ctx = canvas.getContext('2d')
                    if (ctx) ctx.imageSmoothingQuality = 'medium'
                  }
                  if (ctx) {
                    const scale = Math.min(width / rawFrame.displayWidth, height / rawFrame.displayHeight)
                    const dw = Math.round(rawFrame.displayWidth * scale)
                    const dh = Math.round(rawFrame.displayHeight * scale)
                    const dx = Math.floor((width - dw) / 2)
                    const dy = Math.floor((height - dh) / 2)
                    if (dx > 0 || dy > 0) {
                      ctx.fillStyle = '#000'
                      ctx.fillRect(0, 0, width, height)
                    }
                    ctx.drawImage(rawFrame, dx, dy, dw, dh)
                    outFrame = new VideoFrame(canvas, { timestamp: tsUs, duration: durUs })
                  } else {
                    outFrame = new VideoFrame(rawFrame, { timestamp: tsUs, duration: durUs })
                  }
                } else if (rawFrame.timestamp !== tsUs || rawFrame.duration !== durUs) {
                  outFrame = new VideoFrame(rawFrame, { timestamp: tsUs, duration: durUs })
                } else {
                  outFrame = rawFrame
                  rawFrame = undefined
                }

                const keyBucket = Math.floor(ts / 2)
                const keyFrame = globalFirst || !emittedInSeg || keyBucket !== lastKeyBucket
                lastKeyBucket = keyBucket
                encoder.encode(outFrame, { keyFrame })
                globalFirst = false
                emittedInSeg = true
                fedFrames++
                if ((fedFrames & 15) === 0) vPace.advance(ts)

                while (encoder.encodeQueueSize >= MAX_ENCODE_QUEUE && !encErr && !signal?.aborted) {
                  await new Promise<void>((r) => {
                    wakeDequeue = r
                  })
                }
                if ((fedFrames & 63) === 0) await lastMux
                const now = performance.now()
                if (onProgress && now - lastReport >= 60) {
                  lastReport = now
                  onProgress(Math.min(0.99, Math.max(0, ts / totalDuration)))
                }
              } finally {
                outFrame?.close()
                rawFrame?.close()
                sample.close()
              }
            }
            offset += seg.duration
          }
          if (globalFirst) throw Error('No video frames decoded')
          signal?.throwIfAborted()
          await encoder.flush()
          await lastMux
          if (encErr) throw encErr
          picture.close()
        } finally {
          vPace.finish()
          signal?.removeEventListener('abort', onAbort)
          encoder.removeEventListener('dequeue', onDequeue)
          if (encoder.state !== 'closed') encoder.close()
        }
      }

      const tasks = [encodeVideo(), runAudio(ffzSound, rawSound, vPace.pace, signal)]
      try {
        await Promise.all(tasks)
      } catch (e) {
        pass.abort()
        await output.cancel().catch(() => {})
        await Promise.allSettled(tasks)
        throw e
      }
      signal?.throwIfAborted()
      onProgress?.(1)
      return {
        blob: await finish(),
        encoded: true,
        processed: !!ffzSound,
        audioWarning: ffzSound ? undefined : ffzUnavailableWarning,
      }
    }

    const runFallbackPass = async (
      hardwareAcceleration: 'prefer-hardware' | 'no-preference',
      applyFfz: boolean,
      signal: AbortSignal,
      pass: AbortController,
    ) => {
      const picture = new VideoSampleSource({
        codec: 'avc',
        bitrate,
        keyFrameInterval: 2,
        sizeChangeBehavior: 'contain',
        hardwareAcceleration,
        latencyMode: 'quality',
      })
      const ffzSound =
        applyFfz && ffzCfg
          ? new AudioSampleSource({ codec: ffzCfg.codec, bitrate: ffzCfg.bitrate })
          : undefined
      const rawSound =
        !ffzSound && firstAudioCodec ? new EncodedAudioPacketSource(firstAudioCodec) : undefined
      const { output, finish } = mp4Output(false, totalDuration <= 120)
      output.addVideoTrack(picture)
      if (ffzSound) output.addAudioTrack(ffzSound)
      else if (rawSound) output.addAudioTrack(rawSound)
      await output.start()

      const vPace = createVideoPace(signal)
      const encodeVideo = async () => {
        try {
          let globalFirst = true
          let offset = 0
          let lastTs = -1
          let lastReport = 0
          let fedFrames = 0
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
            const sink = new VideoSampleSink(
              video,
              preferHwDecode[i] && hardwareAcceleration === 'prefer-hardware'
                ? { hardwareAcceleration: 'prefer-hardware' }
                : undefined,
            )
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
                if (lastTs >= 0 && ts < lastTs + minStep) continue
                lastTs = ts
                const dur = sample.duration > remaining && remaining > 0 ? remaining : sample.duration
                let outSample = sample
                // Keep the highest segment's resolution instead of locking output to a low-res first segment.
                if (sample.displayWidth !== width || sample.displayHeight !== height) {
                  if (!canvas) {
                    canvas = new OffscreenCanvas(width, height)
                    ctx = canvas.getContext('2d')
                    if (ctx) ctx.imageSmoothingQuality = 'medium'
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
                fedFrames++
                if ((fedFrames & 15) === 0) vPace.advance(ts)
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
        } finally {
          vPace.finish()
        }
      }

      const tasks = [encodeVideo(), runAudio(ffzSound, rawSound, vPace.pace, signal)]
      try {
        await Promise.all(tasks)
      } catch (e) {
        pass.abort()
        await output.cancel().catch(() => {})
        await Promise.allSettled(tasks)
        throw e
      }
      signal?.throwIfAborted()
      onProgress?.(1)
      return {
        blob: await finish(),
        encoded: true,
        processed: !!ffzSound,
        audioWarning: ffzSound ? undefined : ffzUnavailableWarning,
      }
    }

    // The compatibility path also gets just one retry. Cancel both branches
    // and release their encoder before allocating a second one.
    const attempt = (retry: boolean) => {
      const pass = new AbortController()
      const job = signal ? AbortSignal.any([signal, pass.signal]) : pass.signal
      const direct = directHwCfg ?? directSwCfg
      if (direct && !retry) return runDirectPass(direct, !!ffzCfg, job, pass)
      return runFallbackPass(
        !retry && hwEncodeSupported ? 'prefer-hardware' : 'no-preference',
        !retry && !!ffzCfg,
        job,
        pass,
      )
    }
    try {
      return await attempt(false)
    } catch (e) {
      if (signal?.aborted || (!directHwCfg && !directSwCfg && !hwEncodeSupported && !ffzCfg)) throw e
      onRetry?.()
      const result = await attempt(true)
      return ffzCfg
        ? { ...result, processed: false, audioWarning: 'FFZ processing unavailable · original audio' }
        : result
    }
  } finally {
    for (const input of inputs) input.dispose()
  }
}
