import { EncodedPacket, Mp4OutputFormat, Output, Target, type AudioCodec } from 'mediabunny'

export const STREAM_BATCH_PACKETS = 128

export type StreamedAudioPacket = {
  data: ArrayBuffer
  type: 'key' | 'delta'
  timestamp: number
  duration: number
}

export type AudioStreamMessage =
  | { type: 'meta'; codec: AudioCodec; decoderConfig: AudioDecoderConfig }
  | { type: 'batch'; packets: StreamedAudioPacket[] }
  | { type: 'end'; count: number }
  | { type: 'error'; error: string }

// Receives batched encoded audio packets streamed over a MessagePort from
// offscreen/background into engine.js. Set retain=true when the consumer may
// retry (e.g. hardware -> software video encoder fallback); retain=false frees
// every consumed packet immediately.
export class AudioStreamReader {
  private port: MessagePort
  private retain: boolean
  private items: (StreamedAudioPacket | undefined)[] = []
  private head = 0
  private meta: { codec: AudioCodec; decoderConfig: AudioDecoderConfig } | null = null
  private ended = false
  private received = 0
  private consumed = 0
  private err: Error | null = null
  private waiters: (() => void)[] = []

  constructor(port: MessagePort, retain = false) {
    this.port = port
    this.retain = retain
    port.onmessageerror = () => {
      this.err = Error('Audio packet transfer failed.')
      this.ended = true
      this.wake()
    }
    port.onmessage = ({ data }: MessageEvent<AudioStreamMessage>) => {
      if (!data) return
      if (data.type === 'meta') {
        this.meta = { codec: data.codec, decoderConfig: data.decoderConfig }
      } else if (data.type === 'batch') {
        this.received += data.packets.length
        for (const p of data.packets) this.items.push(p)
      } else if (data.type === 'end') {
        if (this.received !== data.count) this.err = Error('Incomplete audio packet transfer.')
        this.ended = true
      } else if (data.type === 'error') {
        this.err = Error(data.error || 'Audio stream failed')
        this.ended = true
      }
      this.wake()
    }
    port.start()
  }

  get failed() {
    return !!this.err
  }

  private wake() {
    const list = this.waiters
    this.waiters = []
    for (const fn of list) fn()
  }

  private wait(signal?: AbortSignal) {
    if (signal?.aborted) return Promise.reject(Error('Save canceled.'))
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(Error('Save canceled.'))
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      })
    })
  }

  async waitMeta(signal?: AbortSignal) {
    while (!this.meta && !this.ended) {
      await this.wait(signal)
    }
    if (this.err) throw this.err
    if (!this.meta) throw Error('Audio stream ended without a format.')
    return this.meta
  }

  async *packets(signal?: AbortSignal): AsyncGenerator<EncodedPacket> {
    let idx = this.retain ? 0 : this.head
    let taken = this.retain ? 0 : this.consumed
    while (true) {
      signal?.throwIfAborted()
      if (this.err) throw this.err
      if (idx < this.items.length) {
        const item = this.items[idx]!
        if (!this.retain) {
          this.items[idx] = undefined
          this.head = idx + 1
          if (this.head >= 1024) {
            this.items = this.items.slice(this.head)
            idx = 0
            this.head = 0
          } else {
            idx++
          }
        } else {
          idx++
        }
        // A video retry can reread retained packets. Only grant credit once.
        if (++taken > this.consumed) {
          this.consumed = taken
          if (!this.ended && taken % STREAM_BATCH_PACKETS === 0) this.port.postMessage({ consumed: taken })
        }
        yield new EncodedPacket(new Uint8Array(item.data), item.type, item.timestamp, item.duration)
        continue
      }
      if (this.err) throw this.err
      if (this.ended) {
        if (!this.received) throw Error('No processed audio packets.')
        return
      }
      await this.wait(signal)
    }
  }

  close() {
    this.ended = true
    this.items = []
    this.head = 0
    this.port.onmessage = this.port.onmessageerror = null
    try {
      this.port.close()
    } catch {
      /* Port already closed. */
    }
    this.wake()
  }
}

const CHUNK_SIZE = 16 * 1024 * 1024

// Zero-copy chunked Target for mediabunny:
// Writes bytes synchronously straight into 16 MB Uint8Arrays and freezes filled
// chunks into Blobs (keeping chunk 0 mutable for MP4 mdat-size backpatching).
// Bypasses StreamTarget's per-packet data.slice(), _flush() coalescing copy,
// and WritableStream overhead (~2.3x faster lossless muxing, ~5 GB less GC
// churn on 1-hour exports).
class ChunkedBlobTarget extends Target {
  private chunks = new Map<number, Uint8Array<ArrayBuffer> | Blob>()
  private patches = new Map<number, { offset: number; data: Uint8Array<ArrayBuffer> }[]>()
  private totalLength = 0
  blob: Blob | null = null

  _start() {}

  _write(data: Uint8Array, pos: number) {
    let srcOffset = 0
    let dstPos = pos
    while (srcOffset < data.byteLength) {
      const index = Math.floor(dstPos / CHUNK_SIZE)
      const offsetInChunk = dstPos - index * CHUNK_SIZE
      const take = Math.min(data.byteLength - srcOffset, CHUNK_SIZE - offsetInChunk)
      const slice = data.subarray(srcOffset, srcOffset + take)
      const existing = this.chunks.get(index)
      if (existing instanceof Blob) {
        let list = this.patches.get(index)
        if (!list) this.patches.set(index, (list = []))
        list.push({ offset: offsetInChunk, data: slice.slice() })
      } else {
        const buf = existing ?? new Uint8Array(CHUNK_SIZE)
        buf.set(slice, offsetInChunk)
        const filled = offsetInChunk + take === CHUNK_SIZE
        // Keep chunk 0 mutable in RAM for instant MP4 header / mdat-size backpatching.
        this.chunks.set(index, index > 0 && filled ? new Blob([buf]) : buf)
      }
      srcOffset += take
      dstPos += take
    }
    if (dstPos > this.totalLength) this.totalLength = dstPos
  }

  private async applyPatches() {
    if (!this.patches.size) return
    for (const [index, list] of this.patches) {
      const existing = this.chunks.get(index)
      const buf = new Uint8Array(CHUNK_SIZE)
      if (existing instanceof Blob) buf.set(new Uint8Array(await existing.arrayBuffer()))
      else if (existing instanceof Uint8Array) buf.set(existing)
      for (const p of list) buf.set(p.data, p.offset)
      this.chunks.set(index, index > 0 ? new Blob([buf]) : buf)
    }
    this.patches.clear()
  }

  async _flush() {
    if (this.patches.size) await this.applyPatches()
  }

  async _finalize() {
    await this.applyPatches()
    const count = Math.ceil(this.totalLength / CHUNK_SIZE)
    const parts: BlobPart[] = []
    for (let i = 0; i < count; i++) {
      const len = i === count - 1 ? this.totalLength - i * CHUNK_SIZE : CHUNK_SIZE
      const chunk = this.chunks.get(i)
      if (!chunk) {
        parts.push(new Uint8Array(len))
      } else if (chunk instanceof Blob) {
        parts.push(chunk.size === len ? chunk : chunk.slice(0, len))
      } else {
        parts.push(len === chunk.byteLength ? chunk : chunk.subarray(0, len))
      }
    }
    this.chunks.clear()
    this.patches.clear()
    this.blob = new Blob(parts, { type: 'video/mp4' })
  }

  async _release() {
    this.chunks.clear()
    this.patches.clear()
  }
}

export function mp4Output(fragmented = false, fastStart = true) {
  const target = new ChunkedBlobTarget()
  const format = new Mp4OutputFormat({
    fastStart: fragmented ? 'fragmented' : fastStart ? 'in-memory' : false,
  })
  const output = new Output({ target, format })

  async function finish() {
    await output.finalize()
    const blob = target.blob ?? new Blob([], { type: 'video/mp4' })
    target.blob = null
    return blob
  }
  return { output, finish }
}
