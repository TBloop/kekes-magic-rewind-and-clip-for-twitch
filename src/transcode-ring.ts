import {
  Input,
  BlobSource,
  BufferSource,
  MP4,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  EncodedAudioPacketSource,
  type VideoCodec,
  type AudioCodec,
} from 'mediabunny'
import { stamp } from './range.ts'
import { AudioStreamReader, mp4Output } from './mp4.ts'

export type RingVideoRun = {
  v: { codec: VideoCodec; config: VideoDecoderConfig }
  frames: { packet: EncodedPacket; t: number }[]
  decodeStart: number
  start: number
  stop: number
  outOffset: number
}

export type RingAudioFrame = {
  packet: EncodedPacket
  t: number
  outT: number
  dur: number
  a: { codec: AudioCodec; config: AudioDecoderConfig }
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

function normalizedDecoderConfig(
  cfg: VideoDecoderConfig,
  hardwareAcceleration: 'prefer-hardware' | 'no-preference',
): VideoDecoderConfig {
  const cs = cfg.colorSpace
  const completeCs =
    cs?.primaries && cs?.matrix && cs?.transfer
      ? cs
      : {
          primaries: cs?.primaries ?? 'bt709',
          matrix: cs?.matrix ?? 'bt709',
          transfer: cs?.transfer ?? 'bt709',
          fullRange: cs?.fullRange ?? false,
        }
  return { ...cfg, colorSpace: completeCs, hardwareAcceleration }
}

export async function workerDecoder(cfg: VideoDecoderConfig) {
  for (const acceleration of ['prefer-hardware', 'no-preference'] as const) {
    const candidate = normalizedDecoderConfig(cfg, acceleration)
    try {
      if ((await VideoDecoder.isConfigSupported(candidate)).supported) return candidate
    } catch {
      // Some implementations reject a hardware preference outright.
    }
  }
  return null
}

async function resolveWorkerAvcConfig(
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

export function estimateRunMetrics(runs: RingVideoRun[]) {
  let width = 0
  let height = 0
  let fps = 0
  let sourceBitrate = 0
  for (const run of runs) {
    const w = run.v.config.displayAspectWidth ?? run.v.config.codedWidth ?? 0
    const h = run.v.config.displayAspectHeight ?? run.v.config.codedHeight ?? 0
    const larger = w * h > width * height
    if (larger) {
      width = run.v.config.codedWidth ?? w
      height = run.v.config.codedHeight ?? h
    }
    // Choose an encoder level for the fastest run at the output dimensions.
    // The muxer still needs individual time stamps, not a fixed frame-rate grid.
    const sampleFrames = run.frames.slice(0, 300)
    const durs = sampleFrames
      .map((f) => f.packet.duration)
      .filter((d) => d > 0)
      .sort((a, b) => a - b)
    const midDur = durs.length ? durs[Math.floor(durs.length / 2)] : 0
    const span = Math.max(0.1, run.stop - run.decodeStart)
    const estFps = midDur > 0 ? 1 / midDur : run.frames.length / span
    if (Number.isFinite(estFps) && estFps >= 5 && estFps <= 240) fps = Math.max(fps, estFps)
    if (larger) {
      const totalBytes = run.frames.reduce((s, f) => s + f.packet.byteLength, 0)
      if (totalBytes > 0) sourceBitrate = (totalBytes * 8) / span
    }
  }
  return { width, height, fps: fps || 30, sourceBitrate }
}

// Re-encode directly from the snapshot. A hardware failure is reported to the
// host so it can restart both streams without retaining an hour of audio.
export class RetryVideo extends Error {}
export async function transcodeFromRing(
  runs: RingVideoRun[],
  rawAudio: RingAudioFrame[],
  audioConsistent: boolean,
  totalDuration: number,
  processedAudio: Blob | AudioStreamReader | null,
  onProgress?: (progress: number) => void,
  isCanceled?: () => boolean,
  signal?: AbortSignal,
  preferDefault = false,
): Promise<Blob> {
  const checkCancel = () => {
    if (signal?.aborted || isCanceled?.()) throw Error('Save canceled.')
  }
  if (
    typeof VideoDecoder === 'undefined' ||
    typeof VideoEncoder === 'undefined' ||
    typeof VideoFrame === 'undefined' ||
    typeof EncodedVideoChunk === 'undefined'
  ) {
    throw Error('Worker WebCodecs unavailable')
  }
  if (!runs.length) throw Error('No video runs available')
  if (!Number.isFinite(totalDuration) || totalDuration <= 0 || totalDuration > 14410) {
    throw Error('Invalid export job.')
  }
  checkCancel()

  const { width, height, fps, sourceBitrate } = estimateRunMetrics(runs)
  if (!width || !height) throw Error('Video dimensions unavailable')

  // Verify every run's video decoder config is supported upfront (prefer hardware decode).
  const decConfigs: VideoDecoderConfig[] = []
  for (const run of runs) {
    const chosen = await workerDecoder(run.v.config)
    if (!chosen) {
      const where = runs.length > 1 ? ' at ' + stamp(run.outOffset) + ' in the selection' : ''
      const hint =
        runs.length > 1
          ? 'Trim the range to one side of the quality change.'
          : 'Try Fast Mode for trimmed clips.'
      throw Error('This browser cannot convert ' + run.v.codec.toUpperCase() + where + '. ' + hint)
    }
    decConfigs.push(chosen)
  }

  const estimatedBitrate =
    sourceBitrate > 0 ? Math.round(sourceBitrate * 1.15) : Math.round(width * height * fps * 0.08)
  const bitrate = Math.min(20_000_000, Math.max(2_500_000, estimatedBitrate))
  const hwEncCfg = preferDefault
    ? undefined
    : await resolveWorkerAvcConfig(width, height, fps, bitrate, 'prefer-hardware')
  const swEncCfg = await resolveWorkerAvcConfig(width, height, fps, bitrate, 'no-preference')
  if (!hwEncCfg && !swEncCfg)
    throw Error('H.264 encoder unavailable. Try Fast Mode for compatible source video.')

  // Prepare audio source info: live MessagePort stream, Blob fallback, or raw Ring packets.
  const audioReader = processedAudio instanceof AudioStreamReader ? processedAudio : null
  let streamMeta: { codec: AudioCodec; decoderConfig: AudioDecoderConfig } | null = null
  let processedInput: Input | undefined
  let processedTrack: Awaited<ReturnType<Input['getPrimaryAudioTrack']>> = null
  let processedCodec: AudioCodec | null = null
  let processedCfg: AudioDecoderConfig | null = null

  if (audioReader) {
    streamMeta = await audioReader.waitMeta(signal)
    if (!streamMeta) throw Error('Processed audio missing')
    checkCancel()
  } else if (processedAudio instanceof Blob) {
    const src =
      processedAudio.size <= 96 * 1024 * 1024
        ? new BufferSource(await processedAudio.arrayBuffer())
        : new BlobSource(processedAudio, { maxCacheSize: 32 * 1024 * 1024 })
    processedInput = new Input({ source: src, formats: [MP4] })
    processedTrack = await processedInput.getPrimaryAudioTrack()
    processedCodec = processedTrack ? await processedTrack.getCodec() : null
    processedCfg = processedTrack ? await processedTrack.getDecoderConfig() : null
    if (!processedTrack || !processedCodec || !processedCfg) {
      processedInput.dispose()
      processedInput = undefined
    }
  }
  const firstRawAudio = !audioReader && !processedInput && rawAudio.length ? rawAudio[0].a : undefined

  const runPass = async (encCfg: VideoEncoderConfig) => {
    const pass = new AbortController()
    const passSignal = signal ? AbortSignal.any([signal, pass.signal]) : pass.signal
    const checkCancel = () => {
      if (passSignal.aborted || isCanceled?.()) throw Error('Save canceled.')
    }
    const picture = new EncodedVideoPacketSource('avc')
    const sound = streamMeta
      ? new EncodedAudioPacketSource(streamMeta.codec)
      : processedCodec
        ? new EncodedAudioPacketSource(processedCodec)
        : firstRawAudio
          ? new EncodedAudioPacketSource(firstRawAudio.codec)
          : undefined
    const { output, finish } = mp4Output(false, totalDuration <= 120)
    output.addVideoTrack(picture)
    if (sound) output.addAudioTrack(sound)
    await output.start()

    let videoTs = 0
    let videoDone = false
    let wakeAudio: (() => void) | null = null
    const notifyAudio = () => {
      const fn = wakeAudio
      wakeAudio = null
      fn?.()
    }
    const onAbortAudio = () => notifyAudio()
    passSignal.addEventListener('abort', onAbortAudio, { once: true })

    const pumpAudio = async (signal: AbortSignal) => {
      try {
        if (!sound) return
        if (audioReader && streamMeta) {
          let first = true
          for await (const pkt of audioReader.packets(signal)) {
            checkCancel()
            while (!videoDone && pkt.timestamp > videoTs + 4 && !signal?.aborted && !isCanceled?.()) {
              await new Promise<void>((r) => {
                wakeAudio = r
              })
            }
            checkCancel()
            await sound.add(pkt, first ? { decoderConfig: streamMeta.decoderConfig } : undefined)
            first = false
          }
          sound.close()
          return
        }
        if (processedTrack && processedCfg) {
          let first = true
          for await (const pkt of new EncodedPacketSink(processedTrack).packets()) {
            checkCancel()
            while (!videoDone && pkt.timestamp > videoTs + 4 && !signal?.aborted && !isCanceled?.()) {
              await new Promise<void>((r) => {
                wakeAudio = r
              })
            }
            checkCancel()
            await sound.add(pkt, first ? { decoderConfig: processedCfg } : undefined)
            first = false
          }
          sound.close()
          return
        }
        if (!firstRawAudio) return
        let first = true
        let lastTs = -1
        for (const frame of rawAudio) {
          checkCancel()
          if (
            !audioConsistent &&
            (frame.a.codec !== firstRawAudio.codec ||
              frame.a.config.codec.toLowerCase() !== firstRawAudio.config.codec.toLowerCase())
          ) {
            continue
          }
          const ts = frame.outT
          if (ts <= lastTs) continue
          while (!videoDone && ts > videoTs + 4 && !signal?.aborted && !isCanceled?.()) {
            await new Promise<void>((r) => {
              wakeAudio = r
            })
          }
          checkCancel()
          lastTs = ts
          await sound.add(
            frame.packet.clone({ timestamp: ts, duration: frame.dur }),
            first ? { decoderConfig: firstRawAudio.config } : undefined,
          )
          first = false
        }
        sound.close()
      } finally {
        signal?.removeEventListener('abort', onAbortAudio)
      }
    }

    const encodeVideo = async (signal: AbortSignal) => {
      let err: unknown = null
      let vFirst = true
      let lastMux = Promise.resolve()
      let pendingMux = 0
      let wakeEnc: (() => void) | null = null
      const notifyEnc = () => {
        const fn = wakeEnc
        wakeEnc = null
        fn?.()
      }
      const onAbortEnc = () => notifyEnc()
      signal?.addEventListener('abort', onAbortEnc, { once: true })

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
            pendingMux++
            lastMux = lastMux
              .then(() => picture.add(pkt, muxMeta))
              .catch((e) => {
                err ??= e
                notifyEnc()
              })
              .finally(() => {
                pendingMux--
              })
          } catch (e) {
            err ??= e
            notifyEnc()
          }
        },
        error(e) {
          err ??= e
          notifyEnc()
        },
      })
      encoder.addEventListener('dequeue', notifyEnc)
      encoder.configure(encCfg)

      const MAX_QUEUE = 16
      // Preserve variable frame rates at WebCodecs microsecond precision.
      const minStep = 0.000001
      let globalFirst = true
      let lastTs = -1
      let lastKeyBucket = -1
      let lastReport = 0
      let fedFrames = 0
      let canvas: OffscreenCanvas | undefined
      let ctx: OffscreenCanvasRenderingContext2D | null = null

      try {
        for (let rIdx = 0; rIdx < runs.length; rIdx++) {
          checkCancel()
          if (err) throw err
          const run = runs[rIdx]
          const runSpan = Math.max(0, run.stop - run.start)
          if (!run.frames.length || runSpan <= 0) continue
          const baseT = Math.min(run.decodeStart, ...run.frames.slice(0, 16).map((f) => f.t))
          const prerollSec = Math.max(0, run.start - baseT)
          let emittedInRun = false
          let wakeDec: (() => void) | null = null
          const notifyDec = () => {
            const fn = wakeDec
            wakeDec = null
            fn?.()
          }
          const onAbortDec = () => notifyDec()
          signal?.addEventListener('abort', onAbortDec, { once: true })

          const decoder = new VideoDecoder({
            output(rawFrame) {
              let outFrame: VideoFrame | undefined
              try {
                if (err || signal?.aborted || isCanceled?.()) return
                const decSec = rawFrame.timestamp / 1e6
                const localSec = decSec - prerollSec
                if (localSec < -0.0005) return
                const remaining = runSpan - localSec
                if (!globalFirst && remaining <= 0.001) return
                const ts = run.outOffset + Math.max(0, localSec)
                if (lastTs >= 0 && ts < lastTs + minStep) return
                lastTs = ts
                const rawDur = (rawFrame.duration ?? Math.round(1e6 / fps)) / 1e6
                const dur = rawDur > remaining && remaining > 0 ? remaining : rawDur
                const tsUs = Math.round(ts * 1e6)
                const durUs = Math.max(1, Math.round(dur * 1e6))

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
                }

                const keyBucket = Math.floor(ts / 2)
                const keyFrame = globalFirst || !emittedInRun || keyBucket !== lastKeyBucket
                lastKeyBucket = keyBucket
                encoder.encode(outFrame, { keyFrame })
                globalFirst = false
                emittedInRun = true
                fedFrames++
                if ((fedFrames & 15) === 0 && ts > videoTs) {
                  videoTs = ts
                  notifyAudio()
                }
                const now = performance.now()
                if (onProgress && now - lastReport >= 60) {
                  lastReport = now
                  onProgress(Math.min(0.99, Math.max(0, ts / totalDuration)))
                }
              } catch (e) {
                err ??= e
                notifyDec()
                notifyEnc()
              } finally {
                if (outFrame && outFrame !== rawFrame) outFrame.close()
                rawFrame.close()
              }
            },
            error(e) {
              err ??= e
              notifyDec()
              notifyEnc()
            },
          })
          decoder.addEventListener('dequeue', notifyDec)
          decoder.configure(decConfigs[rIdx])

          try {
            for (const f of run.frames) {
              checkCancel()
              if (err) throw err
              const tsUs = Math.max(0, Math.round((f.t - baseT) * 1e6))
              const durUs = Math.max(1, Math.round((f.packet.duration || 1 / fps) * 1e6))
              decoder.decode(
                new EncodedVideoChunk({
                  type: f.packet.type,
                  timestamp: tsUs,
                  duration: durUs,
                  data: f.packet.data,
                }),
              )
              while (decoder.decodeQueueSize >= MAX_QUEUE && !err && !signal?.aborted && !isCanceled?.()) {
                await new Promise<void>((r) => {
                  wakeDec = r
                })
              }
              while (encoder.encodeQueueSize >= MAX_QUEUE && !err && !signal?.aborted && !isCanceled?.()) {
                await new Promise<void>((r) => {
                  wakeEnc = r
                })
              }
              if (pendingMux >= 128) await lastMux
            }
            checkCancel()
            await decoder.flush()
            if (err) throw err
          } finally {
            signal?.removeEventListener('abort', onAbortDec)
            decoder.removeEventListener('dequeue', notifyDec)
            if (decoder.state !== 'closed') decoder.close()
          }
        }
        if (globalFirst) throw Error('No video frames decoded')
        checkCancel()
        await encoder.flush()
        await lastMux
        if (err) throw err
        picture.close()
      } finally {
        videoDone = true
        notifyAudio()
        signal?.removeEventListener('abort', onAbortEnc)
        encoder.removeEventListener('dequeue', notifyEnc)
        if (encoder.state !== 'closed') encoder.close()
      }
    }

    const tasks = [encodeVideo(passSignal), pumpAudio(passSignal)]
    try {
      await Promise.all(tasks)
    } catch (e) {
      pass.abort()
      await Promise.allSettled(tasks)
      await output.cancel().catch(() => {})
      throw e
    }
    checkCancel()
    onProgress?.(1)
    return await finish()
  }

  try {
    if (hwEncCfg) {
      try {
        return await runPass(hwEncCfg)
      } catch (e) {
        if (signal?.aborted || isCanceled?.()) throw e
        if (swEncCfg && !audioReader?.failed) throw new RetryVideo('Retry with the browser default encoder.')
        throw e
      }
    }
    return await runPass(swEncCfg!)
  } finally {
    audioReader?.close()
    processedInput?.dispose()
  }
}
