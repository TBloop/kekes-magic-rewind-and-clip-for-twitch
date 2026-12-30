import {
  Input,
  BlobSource,
  BufferSource,
  MP4,
  Mp4OutputFormat,
  NullTarget,
  Output,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  AudioSampleSink,
  AudioSampleSource,
  AudioSample,
  getFirstEncodableAudioCodec,
  type InputAudioTrack,
  type AudioCodec,
} from 'mediabunny'
import { mp4Output, STREAM_BATCH_PACKETS, type AudioStreamMessage, type StreamedAudioPacket } from './mp4.ts'
import { message, type Compression } from './shared.ts'

export type { AudioStreamMessage, StreamedAudioPacket }

export type AudioTrackSlice = {
  track: InputAudioTrack | null
  offset: number
  duration: number
}

export type AudioBlobSlice = {
  blob: Blob
  offset: number
  duration: number
}

export type FfzAudioConfig = {
  codec: AudioCodec
  sampleRate: number
  bitrate: number
}

export type PaceControl = {
  ts: () => number
  done: () => boolean
  wait: () => Promise<void>
  leadSeconds?: number
}

const BITRATE = 192000
const BLOCK_SECONDS = 10
const ENCODE_SLICE_SECONDS = 2.5
const BLOB_CACHE_BYTES = 32 * 1024 * 1024

async function openBlobInput(blob: Blob) {
  const source =
    blob.size <= 96 * 1024 * 1024
      ? new BufferSource(await blob.arrayBuffer())
      : new BlobSource(blob, { maxCacheSize: BLOB_CACHE_BYTES })
  return new Input({ source, formats: [MP4] })
}

export async function resolveAudioEncodeConfig(
  preferredRate?: number,
  requireOfflineContext = true,
): Promise<FfzAudioConfig | null> {
  if (
    requireOfflineContext &&
    (typeof OfflineAudioContext === 'undefined' || typeof DynamicsCompressorNode === 'undefined')
  ) {
    return null
  }
  const candidates: number[] = []
  if (preferredRate && Number.isFinite(preferredRate) && preferredRate >= 8000 && preferredRate <= 96000) {
    candidates.push(Math.round(preferredRate))
  }
  if (!candidates.includes(48000)) candidates.push(48000)
  for (const sampleRate of candidates) {
    const codec = await getFirstEncodableAudioCodec(['aac', 'opus'], {
      numberOfChannels: 2,
      sampleRate,
      bitrate: BITRATE,
    })
    if (codec) return { codec, sampleRate, bitrate: BITRATE }
  }
  return null
}

export function resolveFfzAudioConfig(preferredRate?: number) {
  return resolveAudioEncodeConfig(preferredRate, true)
}

function resampleLinear(src: Float32Array, srcLen: number, dst: Float32Array, dstLen: number) {
  if (dstLen <= 0 || srcLen <= 0) return
  if (dstLen === 1) {
    dst[0] = src[0]
    return
  }
  const ratio = (srcLen - 1) / (dstLen - 1)
  for (let i = 0; i < dstLen; i++) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const frac = pos - idx
    const next = idx + 1 < srcLen ? idx + 1 : idx
    dst[i] = src[idx] + (src[next] - src[idx]) * frac
  }
}

function makeAudioSample(
  c0: Float32Array,
  c1: Float32Array,
  offset: number,
  count: number,
  rate: number,
  timestamp: number,
  hasAudioData: boolean,
) {
  const data = new Float32Array(count * 2)
  data.set(c0.subarray(offset, offset + count), 0)
  data.set(c1.subarray(offset, offset + count), count)
  return hasAudioData
    ? new AudioSample(
        new AudioData({
          format: 'f32-planar',
          sampleRate: rate,
          numberOfChannels: 2,
          numberOfFrames: count,
          timestamp: Math.round(timestamp * 1e6),
          data,
        }),
      )
    : new AudioSample({
        format: 'f32-planar',
        sampleRate: rate,
        numberOfChannels: 2,
        timestamp,
        data,
      })
}

// Single shared single-pass PCM decoder/resampler/timeline-aligner used by FFZ
// compression, mixed-config audio normalization, and live packet streaming.
async function decodeAudioSlices(
  slices: AudioTrackSlice[],
  rate: number,
  totalFrames: number,
  chunkFrames: number,
  onChunk: (left: Float32Array, right: Float32Array, startFrame: number, count: number) => Promise<void>,
  signal?: AbortSignal,
  shouldStop?: () => unknown,
) {
  let chunkStart = 0
  let curCount = Math.min(chunkFrames, totalFrames)
  let curL = new Float32Array(curCount)
  let curR = new Float32Array(curCount)
  let scratchL = new Float32Array(4096)
  let scratchR = new Float32Array(4096)
  let resampL = new Float32Array(4096)
  let resampR = new Float32Array(4096)
  let gotFrames = false

  const emitChunk = async () => {
    await onChunk(curL, curR, chunkStart, curCount)
    chunkStart += curCount
    if (chunkStart < totalFrames) {
      curCount = Math.min(chunkFrames, totalFrames - chunkStart)
      curL = new Float32Array(curCount)
      curR = new Float32Array(curCount)
    } else {
      curCount = 0
    }
  }

  for (const slice of slices) {
    signal?.throwIfAborted()
    const stopErr = shouldStop?.()
    if (stopErr) throw stopErr
    if (!slice.track) throw Error('Audio track unavailable')

    const segStartFrame = Math.round(slice.offset * rate)
    const segEndFrame = Math.min(totalFrames, Math.round((slice.offset + slice.duration) * rate))
    if (segEndFrame <= segStartFrame) continue

    let decoded = false
    const sink = new AudioSampleSink(slice.track)
    let expectedFrame: number | null = null
    for await (const s of sink.samples(0, slice.duration + 0.05)) {
      try {
        signal?.throwIfAborted()
        const err = shouldStop?.()
        if (err) throw err
        const rawFrames = s.numberOfFrames
        if (rawFrames <= 0) continue
        decoded = true
        gotFrames = true
        if (rawFrames > scratchL.length) {
          scratchL = new Float32Array(rawFrames)
          scratchR = new Float32Array(rawFrames)
        }
        s.copyTo(scratchL.subarray(0, rawFrames), { planeIndex: 0, format: 'f32-planar' })
        let srcL = scratchL
        let srcR = scratchL
        if (s.numberOfChannels > 1) {
          s.copyTo(scratchR.subarray(0, rawFrames), { planeIndex: 1, format: 'f32-planar' })
          srcR = scratchR
        }

        let f = rawFrames
        if (s.sampleRate !== rate) {
          f = Math.max(1, Math.round((rawFrames * rate) / s.sampleRate))
          if (f > resampL.length) {
            resampL = new Float32Array(f)
            resampR = new Float32Array(f)
          }
          resampleLinear(srcL, rawFrames, resampL, f)
          if (srcR === srcL) {
            srcL = resampL
            srcR = resampL
          } else {
            resampleLinear(srcR, rawFrames, resampR, f)
            srcL = resampL
            srcR = resampR
          }
        }

        let framePos = segStartFrame + Math.round(s.timestamp * rate)
        if (expectedFrame !== null && Math.abs(framePos - expectedFrame) <= 2) {
          framePos = expectedFrame
        }
        expectedFrame = framePos + f
        if (framePos + f <= segStartFrame || framePos >= segEndFrame) continue

        let sOff = framePos < segStartFrame ? segStartFrame - framePos : 0
        const sEnd = Math.min(f, segEndFrame - framePos)
        let gPos = framePos + sOff
        while (sOff < sEnd && gPos < totalFrames) {
          while (gPos >= chunkStart + curCount && chunkStart < totalFrames) {
            await emitChunk()
          }
          if (gPos < chunkStart) {
            const skip = Math.min(sEnd - sOff, chunkStart - gPos)
            sOff += skip
            gPos += skip
            continue
          }
          const chunkOff = gPos - chunkStart
          const take = Math.min(sEnd - sOff, curCount - chunkOff)
          curL.set(srcL.subarray(sOff, sOff + take), chunkOff)
          curR.set(srcR.subarray(sOff, sOff + take), chunkOff)
          sOff += take
          gPos += take
          if (chunkOff + take === curCount) {
            await emitChunk()
          }
        }
      } finally {
        s.close()
      }
    }
    if (!decoded) throw Error('Audio segment failed to decode')
  }

  if (!gotFrames) throw Error('Audio decoding failed')
  while (chunkStart < totalFrames) {
    await emitChunk()
  }
}

// Single-pass decode -> bounded parallel OfflineAudioContext (10s blocks, up to 12
// concurrent contexts) -> continuous WebCodecs audio encoding.
export async function renderCompressedAudio(
  slices: AudioTrackSlice[],
  profile: Compression,
  totalDuration: number,
  sound: AudioSampleSource,
  rate: number,
  onProgress?: (progress: number) => void,
  signal?: AbortSignal,
  pace?: PaceControl,
  waitForRoom?: () => Promise<void> | undefined,
) {
  signal?.throwIfAborted()
  const totalFrames = Math.max(1, Math.round(totalDuration * rate))
  const block = Math.round(BLOCK_SECONDS * rate)
  // 1.5s..4s lead-in carries compressor envelope state across 10s chunks seamlessly.
  const warmup = Math.round(Math.min(4, Math.max(1.5, profile.release * 4)) * rate)
  // Compensate for Web Audio's 6 ms DynamicsCompressorNode look-ahead latency.
  const ahead = Math.round(0.006 * rate)
  const cores =
    typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 4
  const maxInFlight = pace ? Math.min(4, Math.max(2, cores)) : Math.min(12, Math.max(4, cores))
  const leadSec = pace?.leadSeconds ?? 4

  type Job = {
    start: number
    lead: number
    count: number
    promise: Promise<AudioBuffer>
  }
  const queue: Job[] = []
  let doneProducing = false
  let prodErr: unknown = null
  let consErr: unknown = null
  let notifyConsumer: (() => void) | null = null
  let notifyProducer: (() => void) | null = null
  const wakeConsumer = () => {
    const fn = notifyConsumer
    notifyConsumer = null
    fn?.()
  }
  const wakeProducer = () => {
    const fn = notifyProducer
    notifyProducer = null
    fn?.()
  }
  const onAbort = () => {
    wakeProducer()
    wakeConsumer()
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  const producer = async () => {
    try {
      let tailL = new Float32Array(0)
      let tailR = new Float32Array(0)
      await decodeAudioSlices(
        slices,
        rate,
        totalFrames,
        block,
        async (curL, curR, chunkStart, curCount) => {
          while (queue.length >= maxInFlight && !consErr && !signal?.aborted) {
            await new Promise<void>((r) => {
              notifyProducer = r
            })
          }
          signal?.throwIfAborted()
          if (consErr) throw consErr

          const lead = tailL.length
          const totalIn = lead + curCount
          const ctx = new OfflineAudioContext(2, totalIn + ahead, rate)
          const buf = ctx.createBuffer(2, totalIn, rate)
          const b0 = buf.getChannelData(0)
          const b1 = buf.getChannelData(1)
          if (lead > 0) {
            b0.set(tailL, 0)
            b1.set(tailR, 0)
          }
          b0.set(curL, lead)
          b1.set(curR, lead)

          const nextLead = Math.min(warmup, totalIn)
          tailL = b0.slice(totalIn - nextLead, totalIn)
          tailR = b1.slice(totalIn - nextLead, totalIn)

          const src = ctx.createBufferSource()
          src.buffer = buf
          const comp = new DynamicsCompressorNode(ctx, {
            threshold: profile.threshold,
            knee: profile.knee,
            ratio: profile.ratio,
            attack: profile.attack,
            release: profile.release,
          })
          const gain = new GainNode(ctx, { gain: profile.gain })
          src.connect(comp).connect(gain).connect(ctx.destination)
          src.start(0)

          const promise = ctx.startRendering()
          promise.catch(() => {})
          queue.push({ start: chunkStart, lead, count: curCount, promise })
          wakeConsumer()
        },
        signal,
        () => consErr,
      )
    } catch (e) {
      prodErr = e
      throw e
    } finally {
      doneProducing = true
      wakeConsumer()
    }
  }

  const consumer = async () => {
    try {
      const maxSampleFrames = Math.round(rate * ENCODE_SLICE_SECONDS)
      const hasAudioData = typeof AudioData !== 'undefined'
      while (true) {
        while (queue.length === 0 && !doneProducing && !signal?.aborted) {
          await new Promise<void>((r) => {
            notifyConsumer = r
          })
        }
        signal?.throwIfAborted()
        if (queue.length === 0) {
          if (prodErr) throw prodErr
          break
        }
        const job = queue.shift()!
        wakeProducer()

        const rendered = await job.promise
        signal?.throwIfAborted()
        const c0 = rendered.getChannelData(0)
        const c1 = rendered.getChannelData(1)
        const base = job.lead + ahead
        for (let off = 0; off < job.count; off += maxSampleFrames) {
          signal?.throwIfAborted()
          const sampleTs = (job.start + off) / rate
          if (pace) {
            while (!pace.done() && sampleTs > pace.ts() + leadSec && !signal?.aborted) {
              await pace.wait()
            }
            signal?.throwIfAborted()
          }
          const n = Math.min(maxSampleFrames, job.count - off)
          const sample = makeAudioSample(c0, c1, base + off, n, rate, sampleTs, hasAudioData)
          try {
            const pending = waitForRoom?.()
            if (pending) await pending
            signal?.throwIfAborted()
            await sound.add(sample)
          } finally {
            sample.close()
          }
        }
        onProgress?.(Math.min(0.99, (job.start + job.count) / totalFrames))
      }
      sound.close()
    } catch (e) {
      consErr = e
      wakeProducer()
      throw e
    }
  }

  try {
    await Promise.all([producer(), consumer()])
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

async function renderNormalizedAudio(
  slices: AudioTrackSlice[],
  totalDuration: number,
  sound: AudioSampleSource,
  rate: number,
  onProgress?: (progress: number) => void,
  signal?: AbortSignal,
  waitForRoom?: () => Promise<void> | undefined,
) {
  signal?.throwIfAborted()
  const totalFrames = Math.max(1, Math.round(totalDuration * rate))
  const chunkFrames = Math.round(rate * ENCODE_SLICE_SECONDS)
  const hasAudioData = typeof AudioData !== 'undefined'
  await decodeAudioSlices(
    slices,
    rate,
    totalFrames,
    chunkFrames,
    async (curL, curR, chunkStart, curCount) => {
      const sample = makeAudioSample(curL, curR, 0, curCount, rate, chunkStart / rate, hasAudioData)
      try {
        const pending = waitForRoom?.()
        if (pending) await pending
        signal?.throwIfAborted()
        await sound.add(sample)
      } finally {
        sample.close()
      }
      onProgress?.(Math.min(0.99, (chunkStart + curCount) / totalFrames))
    },
    signal,
  )
  sound.close()
}

async function openAudioSlices(blobSlices: AudioBlobSlice[], signal?: AbortSignal) {
  const inputs: Input[] = []
  try {
    const tracks: AudioTrackSlice[] = []
    let preferredRate = 0
    for (const s of blobSlices) {
      signal?.throwIfAborted()
      const inp = await openBlobInput(s.blob)
      inputs.push(inp)
      const track = await inp.getPrimaryAudioTrack()
      if (track && !preferredRate && track.sampleRate) preferredRate = track.sampleRate
      tracks.push({ track, offset: s.offset, duration: s.duration })
    }
    return { inputs, tracks, preferredRate }
  } catch (e) {
    for (const inp of inputs) inp.dispose()
    throw e
  }
}

// Validate upfront (<15ms) and return a live audio packet streamer that sends
// batched encoded audio packets directly over a MessagePort to engine.js -
// eliminating the 86 MB intermediate processed-audio MP4 Blob and letting GPU
// video transcoding or lossless video muxing run 100% IN PARALLEL with audio!
export async function prepareAudioStream(
  blobSlices: AudioBlobSlice[],
  totalDuration: number,
  profile: Compression | undefined,
  signal?: AbortSignal,
) {
  if (!blobSlices.length || !Number.isFinite(totalDuration) || totalDuration <= 0 || totalDuration > 14410) {
    throw Error('Invalid audio job.')
  }
  signal?.throwIfAborted()
  const { inputs, tracks, preferredRate } = await openAudioSlices(blobSlices, signal)
  if (!tracks.some((s) => s.track)) {
    for (const inp of inputs) inp.dispose()
    throw Error('Audio track unavailable')
  }
  const audioCfg = await resolveAudioEncodeConfig(preferredRate || 48000, !!profile)
  if (!audioCfg) {
    for (const inp of inputs) inp.dispose()
    throw Error('Audio encoder unavailable')
  }

  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const inp of inputs) inp.dispose()
  }

  const run = async (port: MessagePort, onProgress?: (progress: number) => void, runSignal?: AbortSignal) => {
    // Bound queued audio when video is slower. Retained packets used for
    // encoder retries are accounted for separately by the worker.
    let sent = 0
    let consumed = 0
    let wake: (() => void) | undefined
    const resume = () => {
      wake?.()
      wake = undefined
    }
    port.onmessage = ({ data }) => {
      if (Number.isSafeInteger(data?.consumed) && data.consumed > consumed && data.consumed <= sent) {
        consumed = data.consumed
        resume()
      }
    }
    runSignal?.addEventListener('abort', resume, { once: true })
    const waitForRoom = () => {
      if (sent - consumed < 4 * STREAM_BATCH_PACKETS || runSignal?.aborted) return
      return new Promise<void>((resolve) => {
        wake = resolve
      })
    }
    let sentMeta = false
    let batch: StreamedAudioPacket[] = []
    let transfers: Transferable[] = []
    const flushBatch = () => {
      if (!batch.length) return
      try {
        port.postMessage({ type: 'batch', packets: batch } satisfies AudioStreamMessage, transfers)
      } catch {
        throw Error('Audio transfer failed')
      }
      sent += batch.length
      batch = []
      transfers = []
    }
    try {
      const sound = new AudioSampleSource({
        codec: audioCfg.codec,
        bitrate: audioCfg.bitrate,
        onEncodedPacket(packet, meta) {
          if (runSignal?.aborted) return
          if (!sentMeta && meta?.decoderConfig) {
            sentMeta = true
            try {
              port.postMessage({
                type: 'meta',
                codec: audioCfg.codec,
                decoderConfig: meta.decoderConfig,
              } satisfies AudioStreamMessage)
            } catch {
              throw Error('Audio metadata transfer failed')
            }
          }
          const copy = packet.data.slice()
          batch.push({
            data: copy.buffer,
            type: packet.type,
            timestamp: packet.timestamp,
            duration: packet.duration,
          })
          transfers.push(copy.buffer)
          if (batch.length >= STREAM_BATCH_PACKETS) flushBatch()
        },
      })
      const output = new Output({
        target: new NullTarget(),
        format: new Mp4OutputFormat({ fastStart: false }),
      })
      output.addAudioTrack(sound)
      await output.start()
      if (profile) {
        await renderCompressedAudio(
          tracks,
          profile,
          totalDuration,
          sound,
          audioCfg.sampleRate,
          onProgress,
          runSignal,
          undefined,
          waitForRoom,
        )
      } else {
        await renderNormalizedAudio(
          tracks,
          totalDuration,
          sound,
          audioCfg.sampleRate,
          onProgress,
          runSignal,
          waitForRoom,
        )
      }
      await output.finalize()
      flushBatch()
      if (!sentMeta) throw Error('Missing audio output')
      runSignal?.throwIfAborted()
      try {
        port.postMessage({ type: 'end', count: sent } satisfies AudioStreamMessage)
      } catch {
        /* Port already closed. */
      }
      onProgress?.(1)
    } catch (e) {
      try {
        port.postMessage({ type: 'error', error: message(e) } satisfies AudioStreamMessage)
      } catch {
        /* Port already closed. */
      }
      throw e
    } finally {
      runSignal?.removeEventListener('abort', resume)
      port.onmessage = null
      dispose()
      port.close()
    }
  }

  return { codec: audioCfg.codec, run, dispose }
}

// Re-encode one or more audio-only MP4 slices into a single uniform AAC/Opus Blob
// WITHOUT FFZ compression.
export async function normalizeAudioSlices(
  blobSlices: AudioBlobSlice[],
  totalDuration: number,
  onProgress?: (progress: number) => void,
  signal?: AbortSignal,
) {
  if (!blobSlices.length || !Number.isFinite(totalDuration) || totalDuration <= 0 || totalDuration > 14410)
    throw Error('Invalid audio job.')
  signal?.throwIfAborted()
  const { inputs, tracks, preferredRate } = await openAudioSlices(blobSlices, signal)
  try {
    const audioCfg = await resolveAudioEncodeConfig(preferredRate || 48000, false)
    if (!audioCfg) throw Error('Audio encoder unavailable')
    const sound = new AudioSampleSource({ codec: audioCfg.codec, bitrate: audioCfg.bitrate })
    const { output, finish } = mp4Output(false, totalDuration <= 120)
    output.addAudioTrack(sound)
    await output.start()
    await renderNormalizedAudio(tracks, totalDuration, sound, audioCfg.sampleRate, onProgress, signal)
    signal?.throwIfAborted()
    onProgress?.(1)
    return await finish()
  } finally {
    for (const inp of inputs) inp.dispose()
  }
}

// Compress one or more audio-only MP4 Blobs with FFZ compressor settings and return
// an audio-only MP4 Blob (used by unit tests & fallback callers).
export async function compressAudioOnly(
  blobOrSlices: Blob | AudioBlobSlice[],
  profile: Compression,
  duration: number,
  onProgress?: (progress: number) => void,
  signal?: AbortSignal,
) {
  const blobSlices: AudioBlobSlice[] = Array.isArray(blobOrSlices)
    ? blobOrSlices
    : [{ blob: blobOrSlices, offset: 0, duration }]
  if (!blobSlices.length || !Number.isFinite(duration) || duration <= 0 || duration > 14410)
    throw Error('Invalid audio job.')
  signal?.throwIfAborted()
  const { inputs, tracks, preferredRate } = await openAudioSlices(blobSlices, signal)
  try {
    if (!tracks.some((s) => s.track)) throw Error('Audio track unavailable')
    const audioCfg = await resolveFfzAudioConfig(preferredRate || 48000)
    if (!audioCfg) throw Error('Audio encoder unavailable')
    const sound = new AudioSampleSource({ codec: audioCfg.codec, bitrate: audioCfg.bitrate })
    const { output, finish } = mp4Output(false, duration <= 120)
    output.addAudioTrack(sound)
    await output.start()
    await renderCompressedAudio(tracks, profile, duration, sound, audioCfg.sampleRate, onProgress, signal)
    signal?.throwIfAborted()
    onProgress?.(1)
    return await finish()
  } finally {
    for (const inp of inputs) inp.dispose()
  }
}

// Process the selected MP4 locally, never the tab's mixed sound. Offline audio
// works even while the original Twitch player is muted under a preview.
export async function compress(
  blob: Blob,
  profile: Compression,
  duration: number,
  onProgress?: (progress: number) => void,
  signal?: AbortSignal,
) {
  if (!(blob instanceof Blob) || !Number.isFinite(duration) || duration <= 0 || duration > 14410)
    throw Error('Invalid audio job.')
  signal?.throwIfAborted()
  const input = await openBlobInput(blob)
  try {
    const video = await input.getPrimaryVideoTrack(),
      audio = await input.getPrimaryAudioTrack()
    if (!video || !audio) throw Error('Tracks unavailable')
    const codec = await video.getCodec(),
      config = await video.getDecoderConfig()
    if (!codec || !config) throw Error('No video configuration')
    const audioCfg = await resolveFfzAudioConfig(audio.sampleRate)
    if (!audioCfg) throw Error('Audio encoder unavailable')
    const picture = new EncodedVideoPacketSource(codec)
    const sound = new AudioSampleSource({ codec: audioCfg.codec, bitrate: audioCfg.bitrate })
    const { output, finish } = mp4Output(false, duration <= 120)
    output.addVideoTrack(picture)
    output.addAudioTrack(sound)
    await output.start()

    // Keep copyVideo paced near audio progress so mediabunny's muxer sampleQueue never
    // grows to hundreds of thousands of packets (O(N^2) shift + multi-GB RAM spike).
    let audioTs = 0
    let audioDone = false
    let wakeVideo: (() => void) | null = null
    const notifyVideo = () => {
      const fn = wakeVideo
      wakeVideo = null
      fn?.()
    }
    const onAbort = () => notifyVideo()
    signal?.addEventListener('abort', onAbort, { once: true })

    async function copyVideo() {
      let first = true
      for await (const packet of new EncodedPacketSink(video!).packets()) {
        signal?.throwIfAborted()
        while (!audioDone && packet.timestamp > audioTs + 4 && !signal?.aborted) {
          await new Promise<void>((r) => {
            wakeVideo = r
          })
        }
        signal?.throwIfAborted()
        await picture.add(packet, first ? { decoderConfig: config! } : undefined)
        first = false
      }
      picture.close()
    }
    async function runAudio() {
      try {
        await renderCompressedAudio(
          [{ track: audio, offset: 0, duration }],
          profile,
          duration,
          sound,
          audioCfg!.sampleRate,
          (p) => {
            audioTs = p * duration
            notifyVideo()
            onProgress?.(p)
          },
          signal,
        )
      } finally {
        audioDone = true
        notifyVideo()
      }
    }
    try {
      await Promise.all([copyVideo(), runAudio()])
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.throwIfAborted()
    onProgress?.(1)
    return await finish()
  } finally {
    input.dispose()
  }
}
