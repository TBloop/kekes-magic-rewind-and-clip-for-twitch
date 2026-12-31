import type { AudioBlobSlice, AudioSpan } from './audio.ts'
import { transcodeFromRing, workerDecoder } from './transcode-ring.ts'
import {
  Input,
  MP4,
  BlobSource,
  BufferSource,
  EncodedPacketSink,
  EncodedPacket,
  EncodedAudioPacketSource,
  EncodedVideoPacketSource,
  type VideoCodec,
  type AudioCodec,
} from 'mediabunny'
import { AudioStreamReader, mp4Output } from './mp4.ts'
import { bound, exportQuality, type Stats, type Result, type Raw } from './shared.ts'

const join = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, a) => sum + a.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

// Some fragmented AV1 inputs signal the sequence header in-band and leave av1C empty.
// Skip only that empty child of an av01 sample entry. Keep all offsets and media intact.
function skipEmptyAv1Config(init: Uint8Array) {
  const view = new DataView(init.buffer, init.byteOffset, init.byteLength)
  const path = ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd', 'av01', 'av1C']
  function visit(start: number, end: number, depth: number) {
    for (let i = start; i + 8 <= end; ) {
      const size = view.getUint32(i)
      const length = size === 1 && i + 16 <= end ? Number(view.getBigUint64(i + 8)) : size
      const header = size === 1 ? 16 : 8
      if (length < header || i + length > end) return
      const type = String.fromCharCode(...init.subarray(i + 4, i + 8))
      if (type === path[depth]) {
        if (type === 'av1C') {
          if (length === header) view.setUint32(i + 4, 0x66726565) // free
        } else {
          const skip = type === 'stsd' ? 8 : type === 'av01' ? 78 : 0
          visit(i + header + skip, i + length, depth + 1)
        }
      }
      i += length
    }
  }
  visit(0, init.length, 0)
}

// SourceBuffer appends can split a box at any byte or contain several fragments.
class Fragments {
  private partial = new Uint8Array()
  private ftyp = new Uint8Array()
  private init = new Uint8Array()
  private moof = new Uint8Array();
  *feed(data: ArrayBuffer) {
    const bytes = this.partial.length ? join(this.partial, new Uint8Array(data)) : new Uint8Array(data)
    const view = new DataView(bytes.buffer)
    let pos = 0
    while (bytes.length - pos >= 8) {
      let len = view.getUint32(pos)
      if (len === 1) {
        if (bytes.length - pos < 16) break
        len = Number(view.getBigUint64(pos + 8))
      }
      if (len < 8 || len > 48 * 1024 * 1024) throw Error('Unexpected MP4 box')
      if (pos + len > bytes.length) break
      const type = String.fromCharCode(...bytes.subarray(pos + 4, pos + 8))
      const box = bytes.subarray(pos, pos + len)
      pos += len
      if (type === 'ftyp') this.ftyp = box.slice()
      if (type === 'moov') {
        this.init = join(this.ftyp, box)
        skipEmptyAv1Config(this.init)
        this.moof = new Uint8Array()
      }
      if (type === 'moof') this.moof = box.slice()
      if (type === 'mdat' && this.init.length && this.moof.length) {
        const fragment = join(this.init, this.moof, box)
        this.moof = new Uint8Array()
        yield fragment
      }
    }
    this.partial = bytes.slice(pos)
  }
}

type V = { codec: VideoCodec; config: VideoDecoderConfig }
type A = { codec: AudioCodec; config: AudioDecoderConfig }
// Packet views, including tiny audio packets and codec descriptions, can share
// one large MP4 fragment. Keep the zero-copy path for short windows. Once a
// stream grows large, move new compressed video into native media storage and
// detach the smaller views so the entire input ArrayBuffer can be collected.
const nativeStorageThreshold = 256 * 1024 * 1024
type VideoPacket = Pick<EncodedPacket, 'type' | 'duration' | 'byteLength' | 'data' | 'clone'>
class StoredVideo implements VideoPacket {
  private chunk: EncodedVideoChunk
  private timestamp: number
  private sequenceNumber: number
  readonly duration: number
  constructor(packet: EncodedPacket) {
    this.chunk = packet.toEncodedVideoChunk()
    this.timestamp = packet.timestamp
    this.duration = packet.duration
    this.sequenceNumber = packet.sequenceNumber
  }
  get type() {
    return this.chunk.type
  }
  get byteLength() {
    return this.chunk.byteLength
  }
  get data() {
    const bytes = new Uint8Array(this.byteLength)
    this.chunk.copyTo(bytes)
    return bytes
  }
  clone(options?: Parameters<EncodedPacket['clone']>[0]) {
    return new EncodedPacket(
      options?.data ?? this.data,
      options?.type ?? this.type,
      options?.timestamp ?? this.timestamp,
      options?.duration ?? this.duration,
      options?.sequenceNumber ?? this.sequenceNumber,
      undefined,
      options?.sideData,
    )
  }
}
function detachConfig(config: VideoDecoderConfig | AudioDecoderConfig) {
  const d = config.description
  if (d && ArrayBuffer.isView(d) && d.buffer.byteLength > d.byteLength)
    config.description = new Uint8Array(d.buffer, d.byteOffset, d.byteLength).slice()
}
type Frame = { packet: VideoPacket; t: number }
type Group = {
  start: number
  end: number
  video: Frame[]
  v: V
  cut: boolean
  changed: boolean
  bytes: number
  mode: string
}
type Sound = { packet: EncodedPacket; t: number; a: A }
function compatible(x: V | A, y: V | A) {
  if (x === y) return true
  if (x.codec !== y.codec || x.config.codec.toLowerCase() !== y.config.codec.toLowerCase()) return false
  // An absent or shared description does not imply identical stream parameters.
  if (
    'sampleRate' in x.config &&
    'sampleRate' in y.config &&
    (x.config.sampleRate !== y.config.sampleRate || x.config.numberOfChannels !== y.config.numberOfChannels)
  )
    return false
  if (
    'codedWidth' in x.config &&
    'codedWidth' in y.config &&
    (x.config.codedWidth !== y.config.codedWidth || x.config.codedHeight !== y.config.codedHeight)
  )
    return false
  const desc = (c: V | A) => {
    const d = c.config.description
    return d
      ? ArrayBuffer.isView(d)
        ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength)
        : new Uint8Array(d)
      : new Uint8Array()
  }
  const a = desc(x),
    b = desc(y)
  if (a.length === b.length && a.every((n, i) => n === b[i])) return true
  // Two H.264 avcC boxes with byte-identical SPS + PPS NALUs are decoder-identical even if
  // packager reserved bits or trailing extension bytes differ across Twitch CDN edges.
  if (x.codec === 'avc') {
    const pa = avcParameterSets(x.config.description)
    const pb = avcParameterSets(y.config.description)
    if (pa && pb && pa.length === pb.length && pa.every((n, i) => n === pb[i])) return true
  }
  return false
}
function pixels(v: V) {
  const w = v.config.codedWidth ?? v.config.displayAspectWidth ?? 0
  const h = v.config.codedHeight ?? v.config.displayAspectHeight ?? 0
  return w * h
}

// Parse AVCDecoderConfigurationRecord (avcC) into 4-byte length-prefixed SPS + PPS NALUs
// for ISO/IEC 14496-15 avc3 in-band parameter set injection on keyframes.
function avcParameterSets(desc: AllowSharedBufferSource | undefined, allowEmpty = false): Uint8Array | null {
  if (!desc) return allowEmpty ? new Uint8Array(0) : null
  const b = ArrayBuffer.isView(desc)
    ? new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength)
    : new Uint8Array(desc)
  if (b.length < 7 || b[0] !== 1 || (b[4] & 3) !== 3) return null
  const nalus: Uint8Array[] = []
  let pos = 5
  const numSps = b[pos++] & 0x1f
  for (let i = 0; i < numSps; i++) {
    if (pos + 2 > b.length) return null
    const len = (b[pos] << 8) | b[pos + 1]
    pos += 2
    if (len <= 0 || pos + len > b.length) return null
    nalus.push(b.subarray(pos, pos + len))
    pos += len
  }
  if (pos >= b.length) return null
  const numPps = b[pos++]
  for (let i = 0; i < numPps; i++) {
    if (pos + 2 > b.length) return null
    const len = (b[pos] << 8) | b[pos + 1]
    pos += 2
    if (len <= 0 || pos + len > b.length) return null
    nalus.push(b.subarray(pos, pos + len))
    pos += len
  }
  if (!nalus.length) return allowEmpty ? new Uint8Array(0) : null
  if (!numSps || !numPps || nalus.some((n, i) => (n[0] & 31) !== (i < numSps ? 7 : 8))) return null
  const total = nalus.reduce((s, n) => s + 4 + n.length, 0)
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  let off = 0
  for (const n of nalus) {
    view.setUint32(off, n.length)
    off += 4
    out.set(n, off)
    off += n.length
  }
  return out
}

// undefined means this keyframe needs the current sets. A partial or malformed
// update cannot be stitched safely, even if a previous keyframe was complete.
function inBandParameterSets(data: Uint8Array): Uint8Array | null | undefined {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const sets: Uint8Array[] = []
  let pos = 0,
    sps = false,
    pps = false
  for (let checked = 0; checked < 64 && pos + 5 <= data.byteLength; checked++) {
    const len = view.getUint32(pos)
    if (len <= 0 || pos + 4 + len > data.byteLength) return null
    const type = data[pos + 4] & 0x1f
    if (type === 5 || type === 1) return !sets.length ? undefined : sps && pps ? join(...sets) : null
    if (type === 7 || type === 8) {
      if (type === 8 && !sps) return null
      if (type === 7) sps = true
      else pps = true
      sets.push(data.subarray(pos, pos + 4 + len))
    }
    pos += 4 + len
  }
  return null
}

function prependParameterSets(prefix: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(prefix.length + data.length)
  out.set(prefix, 0)
  out.set(data, prefix.length)
  return out
}

export class Ring {
  seconds = 90
  private pendingBytes = 0
  get storedBytes() {
    return this.videoBytes + this.audioBytes + this.pendingBytes
  }
  private get useNativeStorage() {
    return this.storedBytes >= nativeStorageThreshold && typeof EncodedVideoChunk !== 'undefined'
  }
  private storeVideo(packet: EncodedPacket): VideoPacket {
    if (!this.useNativeStorage || Object.keys(packet.sideData).length) return packet
    return new StoredVideo(packet)
  }
  // Hold the visible history while the clip editor is open.
  editingFrom?: number
  private floor(end: number) {
    const normal = end - this.seconds - this.ahead
    // Permit two extra minutes of editing without pinning a live stream indefinitely.
    return this.editingFrom == null ? normal : Math.max(normal - 120, Math.min(normal, this.editingFrom))
  }
  private ahead = 0
  private parsers = new Map<string, Fragments>()
  private groups: Group[] = []
  private sounds: Sound[] = []
  private pending: Sound[] = []
  private shift?: number
  private runStart = 0
  private dropOverlap = false
  private activeVideoKey?: string
  private activeVideoAt = 0
  private activeVideoPixels = 0
  private activeAudioKey?: string
  private activeAudioAt = 0
  private gap = false
  private videoBytes = 0
  private audioBytes = 0
  private audioHead = 0
  private get last() {
    return this.groups.at(-1)
  }
  private trimTail(at: number, popMargin = 0, audioMargin = 0, trimAudio = true) {
    while (this.last && this.last.start >= at - popMargin) this.videoBytes -= this.groups.pop()!.bytes
    const tail = this.last
    if (tail && tail.end > at + (popMargin ? 0.01 : 0)) {
      tail.video = tail.video.filter((f) => f.t < at)
      this.videoBytes -= tail.bytes
      tail.bytes = tail.video.reduce((n, f) => n + f.packet.byteLength, 0)
      this.videoBytes += tail.bytes
      tail.end = at
      // Never leave a tiny zombie stub (<0.25s) of a quality-changed group after an in-place upgrade.
      if (!tail.video.length || (tail.changed && tail.end - tail.start < 0.25)) {
        this.videoBytes -= this.groups.pop()!.bytes
      }
    }
    if (!trimAudio) return
    while (this.sounds.length > this.audioHead && this.sounds.at(-1)!.t >= at - audioMargin)
      this.audioBytes -= this.sounds.pop()!.packet.byteLength
  }
  // Keep the init boxes for an in-place interruption. New players get new parser IDs.
  cut(reset = false, at?: number) {
    // MSE often queues a few seconds ahead. On a detected ad, drop unplayed
    // packets so that preloaded ads cannot leak into the recovered stream.
    if (at != null && this.last && at < this.last.end) {
      this.trimTail(at)
      this.ahead = 0
    }
    if (reset) {
      this.parsers.clear()
      this.activeVideoKey = undefined
      this.activeVideoAt = 0
      this.activeVideoPixels = 0
      this.activeAudioKey = undefined
      this.activeAudioAt = 0
    }
    this.shift = undefined
    this.dropOverlap = false
    this.gap = true
    this.pending = []
    this.pendingBytes = 0
  }
  async ingest(raw: Raw) {
    let parser = this.parsers.get(raw.key)
    if (!parser) {
      if (this.parsers.size >= 12) this.parsers.delete(this.parsers.keys().next().value!)
      this.parsers.set(raw.key, (parser = new Fragments()))
    }
    const now = Date.now()
    let rejectedKey = false
    try {
      for (const data of parser.feed(raw.data)) {
        rejectedKey = false
        const input = new Input({ source: new BufferSource(data), formats: [MP4] })
        try {
          const video = await input.getPrimaryVideoTrack()
          const audio = await input.getPrimaryAudioTrack()
          let droppedVideoOverlap = false
          if (video) {
            const codec = await video.getCodec(),
              config = await video.getDecoderConfig()
            if (!codec || !config) throw Error('Unsupported video codec')
            detachConfig(config)
            const v = { codec, config }
            const px = pixels(v)
            const videoSink = new EncodedPacketSink(video)
            // A new key continuing the same timeline is a handoff, even on a downgrade.
            let delayed: Group | undefined
            const continues = async () => {
              if (this.shift == null || !this.last) return false
              const first = await videoSink.getFirstPacket()
              if (!first || first.type !== 'key') return false
              const candidate = first.timestamp + raw.offset + this.shift
              const delta = candidate - this.last.end
              if (delta >= -0.05 && delta <= 0.25) return true
              // A backup may win the race by one append. Keep the clock mapping so
              // picture() replaces its GOP instead of appending the same time twice.
              if (
                px <= this.activeVideoPixels ||
                now - this.activeVideoAt >= 15000 ||
                delta >= -0.05 ||
                delta < -15 ||
                candidate < this.runStart - 0.5
              )
                return false
              const group = this.overlappingGroup(candidate)
              if (group && group !== this.last) delayed = group
              return !!group
            }
            // Ignore a concurrent lower/equal-res secondary SourceBuffer (e.g. ad-blocker
            // backup stream or mini-player) while the primary video SourceBuffer is active.
            const switching = this.activeVideoKey && this.activeVideoKey !== raw.key
            const handoff = switching && (await continues())
            if (delayed && this.shift != null) {
              if (await this.replaceDelayed(delayed, videoSink, raw, v, this.shift)) {
                rejectedKey = true
                continue
              }
            }
            if (switching && !handoff && now - this.activeVideoAt < 15000 && px <= this.activeVideoPixels) {
              rejectedKey = true
            } else {
              if (switching && !handoff) {
                this.cut()
              }
              this.activeVideoKey = raw.key
              this.activeVideoAt = now
              this.activeVideoPixels = px
              for await (const packet of videoSink.packets()) {
                this.picture(packet, packet.timestamp + raw.offset, v, raw.mode, !!audio)
              }
              droppedVideoOverlap = this.dropOverlap
            }
          }
          if (audio && !rejectedKey && !droppedVideoOverlap) {
            const codec = await audio.getCodec(),
              config = await audio.getDecoderConfig()
            if (codec && config) {
              detachConfig(config)
              const audioSink = new EncodedPacketSink(audio)
              if (
                this.activeAudioKey &&
                this.activeAudioKey !== raw.key &&
                now - this.activeAudioAt < 15000 &&
                raw.key !== this.activeVideoKey
              ) {
                // Audio can have its own SourceBuffer. Permit an immediate chronological
                // replacement, but ignore a second overlapping rendition.
                const tail = this.sounds.at(-1)
                const first = await audioSink.getFirstPacket()
                if (tail && this.shift != null) {
                  if (!first) continue
                  const gap = first.timestamp + raw.offset + this.shift - tail.t - tail.packet.duration
                  if (gap < -0.05 || gap > 0.25) continue
                }
              }
              this.activeAudioKey = raw.key
              this.activeAudioAt = now
              const a = { codec, config }
              for await (const packet of audioSink.packets()) {
                this.sound(packet, packet.timestamp + raw.offset, a)
              }
            }
          }
        } finally {
          input.dispose()
        }
      }
    } catch (e) {
      this.prune()
      this.parsers.delete(raw.key)
      throw e
    }
    if (!rejectedKey && raw.mode === 'Original' && this.shift != null && raw.clock != null)
      this.ahead = bound((this.last?.end ?? 0) - raw.clock - this.shift, 0, 30)
    else if (!rejectedKey) this.ahead = 0
    this.prune()
  }
  // A late primary fragment can be several GOPs behind. Replace only a complete
  // matching group, keeping newer footage and the continuous audio track intact.
  private async replaceDelayed(group: Group, sink: EncodedPacketSink, raw: Raw, v: V, shift: number) {
    const frames: Frame[] = []
    let end = group.start
    let bytes = 0
    for await (const packet of sink.packets()) {
      const t = packet.timestamp + raw.offset + shift
      frames.push({ packet: this.storeVideo(packet), t })
      end = Math.max(end, t + (packet.duration || 1 / 60))
      bytes += packet.byteLength
      if (end > this.last!.end + 0.05) return false // contains new live footage
      if (frames.length > 6000) return true
    }
    if (
      pixels(v) > pixels(group.v) &&
      frames.length &&
      Math.abs(frames[0].t - group.start) < 0.001 &&
      Math.abs(end - group.end) < 0.001
    ) {
      const i = this.groups.lastIndexOf(group)
      this.videoBytes += bytes - group.bytes
      this.groups[i] = {
        ...group,
        v,
        video: frames,
        bytes,
        mode: raw.mode,
        changed: i > 0 && !compatible(this.groups[i - 1].v, v),
      }
      const next = this.groups[i + 1]
      next.changed = !compatible(next.v, v)
    }
    return true
  }
  private overlappingGroup(candidate: number) {
    return this.groups.findLast((g) => g.start <= candidate + 0.1 && g.end > candidate + 0.05)
  }
  private picture(packet: EncodedPacket, rawTime: number, v: V, mode: string, hasAudio: boolean) {
    if (!Number.isFinite(rawTime)) return
    let prev = this.last
    if (this.shift !== undefined && prev) {
      const candidate = rawTime + this.shift
      const delta = candidate - prev.end
      if (packet.type === 'key') {
        this.dropOverlap = false
        if (delta < -0.05 && delta >= -15 && candidate >= this.runStart - 0.5) {
          // MSE SourceBuffer re-appended an overlapping GOP at the same timeline position
          // (e.g. ABR quality swap or Twitch ad-blocker 480p backup overlapping 1080p60).
          // Keep the higher-resolution version in-place instead of cutting and repeating it.
          const existing = this.overlappingGroup(candidate)
          if (existing) {
            if (pixels(v) <= pixels(existing.v)) {
              this.dropOverlap = true
              return
            }
            // A video-only upgrade must leave a separate audio SourceBuffer intact.
            this.trimTail(candidate, 0.05, 0.005, hasAudio)
            prev = this.last
          } else {
            this.cut()
          }
        } else if (delta > 1.25 || delta < -1.25) {
          this.cut()
        }
      } else {
        if (this.dropOverlap) return
        if (delta < -1.25 && delta >= -15 && candidate >= this.runStart - 0.5) return
        if (delta > 1.25 || delta < -1.25) this.cut()
      }
    } else if (this.dropOverlap && packet.type !== 'key') {
      return
    }
    if (this.shift === undefined) {
      if (packet.type !== 'key') return
      this.dropOverlap = false
      this.runStart = prev?.end ?? 0
      this.shift = this.runStart - rawTime
      for (const s of this.pending) this.sound(s.packet, s.t, s.a)
      this.pending = []
      this.pendingBytes = 0
    }
    const t = rawTime + this.shift
    if (packet.type === 'key') {
      if (prev && t < prev.start + 0.0001) {
        this.dropOverlap = true
        return
      }
      this.groups.push({
        start: t,
        end: t,
        video: [],
        v,
        cut: !!prev && this.gap,
        changed: !!prev && !compatible(prev.v, v),
        bytes: 0,
        mode,
      })
      this.gap = false
    }
    const g = this.last
    if (!g) return
    if (t < g.start - 0.001) {
      // Open GOPs can carry the last B pictures of the previous group *after*
      // the next keyframe in decode order. They are valid only with both groups.
      const previous = this.groups.at(-2)
      if (!previous || g.cut || g.changed || t < previous.end - 0.001 || g.start - t > 1.25) return
    }
    if (t - g.start > 30 || g.video.length >= 6000) {
      this.cut()
      return
    }
    g.video.push({ packet: this.storeVideo(packet), t })
    g.end = Math.max(g.end, t + (packet.duration || 1 / 60))
    g.bytes += packet.byteLength
    this.videoBytes += packet.byteLength
  }
  private sound(packet: EncodedPacket, rawTime: number, a: A) {
    if (this.useNativeStorage && packet.data.buffer.byteLength > packet.byteLength)
      packet = packet.clone({ data: packet.data.slice() })
    if (this.shift === undefined) {
      if (this.pending.length >= 600) this.pendingBytes -= this.pending.shift()!.packet.byteLength
      this.pending.push({ packet, t: rawTime, a })
      this.pendingBytes += packet.byteLength
      return
    }
    const t = rawTime + this.shift
    if (!Number.isFinite(t) || t < 0 || t > (this.last?.end ?? 0) + 15 || t <= (this.sounds.at(-1)?.t ?? -1))
      return
    this.sounds.push({ packet, t, a })
    this.audioBytes += packet.byteLength
  }
  private discardAudio(before: number) {
    while (this.audioHead < this.sounds.length && this.sounds[this.audioHead].t < before)
      this.audioBytes -= this.sounds[this.audioHead++].packet.byteLength
  }
  prune() {
    const floor = this.floor(this.last?.end ?? 0)
    // Hold the preceding keyframe for a decodable first GOP.
    while (this.groups.length > 1 && this.groups[1].start <= floor) {
      this.videoBytes -= this.groups.shift()!.bytes
    }
    this.discardAudio(this.groups[0]?.start ?? 0)
    if (this.audioHead >= 512) {
      this.sounds = this.sounds.slice(this.audioHead)
      this.audioHead = 0
    }
  }
  stats(): Stats & { shift?: number } {
    const g = this.last,
      end = g?.end ?? 0
    const fps = g && g.video.length / (g.end - g.start)
    // The last video packet can lead the audio by several frames. Don't commit
    // a continuation until BOTH tracks cover the next keyframe boundary.
    const tail = this.sounds.at(-1)
    const synced = tail && tail.t > end - 4 ? tail.t + tail.packet.duration : end
    const readyEnd = this.groups.findLast((group) => group.start <= synced + 0.0001)?.start ?? 0
    const floor = this.floor(end)
    const qualityChanges: number[] = []
    let gaps = 0
    for (const group of this.groups) {
      if (group.changed) qualityChanges.push(group.start)
      if (group.cut && group !== this.groups[0]) gaps++
    }
    const height = g ? (g.v.config.codedHeight ?? g.v.config.displayAspectHeight) : undefined
    return {
      start: Math.max(this.groups[0]?.start ?? 0, floor),
      end,
      readyEnd,
      qualityChanges,
      shift: this.shift,
      bytes: this.storedBytes,
      mode: g?.mode ?? '',
      gaps,
      quality: height ? height + 'p' + (fps && fps < 300 ? Math.round(fps) : '') : '',
      audio: (tail?.t ?? -Infinity) > end - 3,
    }
  }
  private selectRange(from: number, to: number, anchor: number, kind: 'play' | 'clip', alignStart: boolean) {
    const stats = this.stats()
    if (!this.last || to <= stats.start || from >= to) throw Error('That moment is outside the buffer.')
    const end = bound(to, stats.start, stats.end)
    let effectiveFrom = from
    if (alignStart) {
      const aligned = this.groups.find((g) => g.start >= from - 0.001 && g.start < end - 0.06)
      if (aligned) effectiveFrom = aligned.start
    }
    let first = this.groups.findLastIndex(
      (g) => g.start <= Math.max(stats.start, Math.min(anchor, end - 0.001)),
    )
    if (first < 0) throw Error('Waiting for a keyframe…')
    let last = first
    const v = this.groups[first].v
    // A new audio configuration needs a fresh MSE initialization segment too,
    // even when Twitch leaves the picture unchanged. Allow for AAC packet rounding.
    const audioAt = (index: number) => {
      const g = this.groups[index]
      const t = g.start + Math.min(0.08, (g.end - g.start) / 2)
      let lo = this.audioHead,
        hi = this.sounds.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (this.sounds[mid].t <= t) lo = mid + 1
        else hi = mid
      }
      const packet = this.sounds[lo - 1]
      return lo > this.audioHead && packet && t - packet.t < 0.2 ? packet.a : undefined
    }
    const anchorAudio = kind === 'play' ? audioAt(first) : undefined
    const sameAudio = (index: number) => {
      if (!anchorAudio) return true
      const other = audioAt(index)
      return !other || compatible(anchorAudio, other)
    }
    // A single decoder configuration per output. Never splice incompatible resolutions.
    while (
      first > 0 &&
      this.groups[first].start > Math.max(stats.start, effectiveFrom) &&
      compatible(v, this.groups[first - 1].v) &&
      sameAudio(first - 1)
    )
      first--
    while (
      last + 1 < this.groups.length &&
      this.groups[last + 1].start < end &&
      compatible(v, this.groups[last + 1].v) &&
      sameAudio(last + 1)
    )
      last++
    // Feed playback whole groups so the next append can start on a keyframe.
    if (kind === 'play' && last > first && this.groups[last].start > anchor + 0.15 && !this.groups[last + 1])
      last--
    const groups = this.groups.slice(first, last + 1)
    const decodeStart = groups[0].start
    const start = kind === 'clip' ? (alignStart ? decodeStart : effectiveFrom) : decodeStart
    const boundary = this.groups[last + 1]?.start
    const stop = kind === 'play' && boundary !== undefined ? boundary : Math.min(end, groups.at(-1)!.end)
    if (
      kind === 'clip' &&
      !alignStart &&
      (effectiveFrom < stats.start - 0.04 || decodeStart > effectiveFrom + 0.04 || stop < to - 0.06)
    ) {
      throw Error('The selection crosses a quality change or expired video. Shorten the purple range.')
    }
    if (stop - start < 0.06) throw Error('Wait for a little more video.')
    // Keep decode-order packets up to the last displayed frame so forward B-frame
    // references (whose presentation time is >= stop) remain intact for decoding.
    const rawVideo = groups.flatMap((g, i) =>
      i ? g.video : g.video.filter((f) => f.t >= decodeStart - 0.001),
    )
    const lastVideo = rawVideo.findLastIndex((p) => p.t < stop - 0.000001)
    const video = lastVideo < 0 ? [] : rawVideo.slice(0, lastVideo + 1)
    const minT = start - 0.000001
    const maxT = stop - 0.000001
    let lo = this.audioHead,
      hi = this.sounds.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (this.sounds[mid].t < minT) lo = mid + 1
      else hi = mid
    }
    let aEnd = lo
    while (aEnd < this.sounds.length && this.sounds[aEnd].t < maxT) aEnd++
    const audio = this.sounds.slice(lo, aEnd)
    const a = anchorAudio ?? audio[0]?.a
    const durs = video
      .slice(0, 300)
      .map((f) => f.packet.duration)
      .filter((d) => d > 0)
      .sort((a, b) => a - b)
    const midDur = durs.length ? durs[Math.floor(durs.length / 2)] : 0
    const rawFps = midDur > 0 ? Math.round(1 / midDur) : Math.round(video.length / (stop - start))
    const fps = [24, 30, 60, 120].find((n) => Math.abs(rawFps - n) <= 1) ?? rawFps
    const outHeight = v.config.codedHeight ?? v.config.displayAspectHeight
    return {
      v,
      a,
      video,
      audio,
      start,
      stop,
      decodeStart,
      preroll: Math.max(0, start - decodeStart),
      quality: outHeight ? outHeight + 'p' + fps : '',
      gaps: groups.slice(1).filter((g) => g.cut).length,
    }
  }
  async render(
    from: number,
    to: number,
    anchor = to - 0.001,
    kind: 'play' | 'clip' = 'clip',
    alignStart = false,
    onProgress?: (progress: number) => void,
    isCanceled?: () => boolean,
  ): Promise<Result> {
    const { v, a, video, audio, start, stop, preroll, quality, gaps } = this.selectRange(
      from,
      to,
      anchor,
      kind,
      alignStart,
    )
    if (kind === 'clip' && a && audio.some((s) => !compatible(a, s.a)))
      throw Error('Audio conversion required for this selection.')
    let audioStarted = false
    const sound = a ? new EncodedAudioPacketSource(a.codec) : undefined
    const picture = new EncodedVideoPacketSource(v.codec)
    const { output, finish } = mp4Output(kind === 'play', stop - start <= 120)
    output.addVideoTrack(picture)
    if (sound) output.addAudioTrack(sound)
    await output.start()
    const stamp = ({ packet, t }: Frame) =>
      // Negative leading timestamps create an MP4 edit list: keep the decoder preroll, hide it on playback.
      packet.clone({
        timestamp: kind === 'clip' ? t - start : Math.max(0, t - start),
        duration: kind === 'play' ? packet.duration : Math.max(0, Math.min(stop - t, packet.duration)),
      })
    let i = 0,
      j = 0
    const total = Math.max(1, video.length + audio.length)
    let lastReport = 0
    while (i < video.length || j < audio.length) {
      if (((i + j) & 255) === 0) {
        if (isCanceled?.()) throw Error('Save canceled.')
        if (onProgress) {
          const now = performance.now()
          if (now - lastReport >= 80) {
            lastReport = now
            onProgress(Math.min(0.99, (i + j) / total))
          }
        }
      }
      if (i < video.length && (j === audio.length || video[i].t <= audio[j].t)) {
        await picture.add(stamp(video[i]), i ? undefined : { decoderConfig: v.config })
        i++
      } else {
        if (sound && compatible(a, audio[j].a)) {
          await sound.add(stamp(audio[j]), audioStarted ? undefined : { decoderConfig: a.config })
          audioStarted = true
        }
        j++
      }
    }
    if (isCanceled?.()) throw Error('Save canceled.')
    picture.close()
    sound?.close()
    const blob = await finish()
    onProgress?.(1)
    return {
      mime: kind === 'play' ? await output.getMimeType() : undefined,
      codec: v.codec,
      preroll,
      blob,
      start,
      end: stop,
      quality,
      audio: !!sound,
      gaps,
    }
  }
  // Walk Ring.groups directly and coalesce adjacent compatible groups into runs.
  // Never slices by cut timestamps or round-trips through selectRange(), so frame
  // gaps before quality changes never crash exports and audio maps onto the exact
  // same piecewise output timeline as video (zero A/V drift across gaps).
  private selectExportRuns(from: number, to: number, alignStart: boolean) {
    const stats = this.stats()
    if (!this.last || to <= stats.start || from >= to) throw Error('That moment is outside the buffer.')
    if (from < stats.start - 0.04 || to > stats.end + 0.04) {
      throw Error('The selection crosses expired video. Move the purple range inside the buffer.')
    }
    const end = bound(to, stats.start, stats.end)
    let effectiveFrom = from
    if (alignStart) {
      const aligned = this.groups.find((g) => g.start >= from - 0.001 && g.start < end - 0.06)
      if (aligned) effectiveFrom = aligned.start
    }
    const first = this.groups.findLastIndex((g) => g.start <= Math.max(stats.start, effectiveFrom))
    if (first < 0) throw Error('Waiting for a keyframe…')
    let last = first
    while (last + 1 < this.groups.length && this.groups[last + 1].start < end) last++
    const slice = this.groups.slice(first, last + 1)
    if (!slice.length) throw Error('Wait for a little more video.')

    const grouped: Group[][] = []
    for (const g of slice) {
      const cur = grouped.at(-1)
      if (!cur || !compatible(cur[0].v, g.v)) grouped.push([g])
      else cur.push(g)
    }

    type ExportRun = {
      v: V
      frames: Frame[]
      decodeStart: number
      start: number
      stop: number
      outOffset: number
      quality: string
      gaps: number
    }
    type AlignedAudio = {
      packet: EncodedPacket
      t: number
      outT: number
      dur: number
      a: A
    }

    const runs: ExportRun[] = []
    const audio: AlignedAudio[] = []
    let outOffset = 0
    let bestV = grouped[0][0].v

    const sliceAudioRange = (minT: number, maxT: number) => {
      let lo = this.audioHead,
        hi = this.sounds.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (this.sounds[mid].t < minT) lo = mid + 1
        else hi = mid
      }
      let aEnd = lo
      while (aEnd < this.sounds.length && this.sounds[aEnd].t < maxT) aEnd++
      return this.sounds.slice(lo, aEnd)
    }

    let lastAudioOutT = -1
    for (let idx = 0; idx < grouped.length; idx++) {
      const gs = grouped[idx]
      const v = gs[0].v
      const decodeStart = gs[0].start
      const start = idx === 0 ? Math.max(decodeStart, effectiveFrom) : decodeStart
      const nextStart = idx + 1 < grouped.length ? grouped[idx + 1][0].start : end
      const rawStop = Math.min(end, gs.at(-1)!.end, nextStart)
      if (rawStop - start < 0.001) continue

      const rawVideo = gs.flatMap((g, i) => (i ? g.video : g.video.filter((f) => f.t >= decodeStart - 0.001)))
      const lastVideo = rawVideo.findLastIndex((p) => p.t < rawStop - 0.000001)
      const frames = lastVideo < 0 ? [] : rawVideo.slice(0, lastVideo + 1)
      if (!frames.length) continue

      const durs = frames
        .slice(0, 300)
        .map((f) => f.packet.duration)
        .filter((d) => d > 0)
        .sort((x, y) => x - y)
      const midDur = durs.length ? durs[Math.floor(durs.length / 2)] : 0
      const rawFps = midDur > 0 ? Math.round(1 / midDur) : Math.round(frames.length / (rawStop - start))
      const fps = [24, 30, 60, 120].find((n) => Math.abs(rawFps - n) <= 1) ?? rawFps
      const outHeight = v.config.codedHeight ?? v.config.displayAspectHeight
      const quality = outHeight ? outHeight + 'p' + fps : ''
      if (!runs.length || pixels(v) >= pixels(bestV)) bestV = v

      const gaps = gs.slice(idx === 0 ? 1 : 0).filter((g) => g.cut).length
      const run: ExportRun = {
        v,
        frames,
        decodeStart,
        start,
        stop: rawStop,
        outOffset,
        quality,
        gaps,
      }
      runs.push(run)

      const runSounds = sliceAudioRange(start - 0.000001, rawStop - 0.000001)
      for (const s of runSounds) {
        const outT = outOffset + Math.max(0, s.t - start)
        if (outT <= lastAudioOutT) continue
        lastAudioOutT = outT
        audio.push({
          packet: s.packet,
          t: s.t,
          outT,
          dur: Math.max(0, Math.min(rawStop - s.t, s.packet.duration)),
          a: s.a,
        })
      }
      outOffset += rawStop - start
    }

    if (!runs.length || outOffset < 0.06) throw Error('Wait for a little more video.')
    const firstA = audio[0]?.a
    const audioConsistent = !firstA || audio.every((s) => compatible(firstA, s.a))
    const start = runs[0].start
    const stop = start + outOffset
    return {
      runs,
      audio,
      firstA,
      audioConsistent,
      bestV,
      start,
      stop,
      totalDuration: outOffset,
      quality: exportQuality(runs),
      codec: runs[0].v.codec,
      preroll: Math.max(0, runs[0].start - runs[0].decodeStart),
      gaps: runs.reduce((sum, r) => sum + r.gaps, 0),
      segCount: runs.length,
      cutEnds: runs.length > 1 ? runs.slice(0, -1).map((r) => r.stop) : [],
    }
  }
  private buildAvc3Plan(plan: ReturnType<Ring['selectExportRuns']>) {
    const entries: { packet: VideoPacket; outT: number; dur: number; ps?: Uint8Array }[] = []
    for (const r of plan.runs) {
      if (r.v.codec !== 'avc' || r.frames[0]?.packet.type !== 'key') return null
      // Never carry decoder settings across a switch. Native avc3 may put
      // them only on the first keyframe of this run and omit them thereafter.
      let current = avcParameterSets(r.v.config.description, true)
      if (!current) return null
      // Reordered frames may need a forward reference at the next run's first PTS.
      // Keep that packet in decode order, fitting it into the last display interval.
      const spill = r.frames.filter((f) => f.t >= r.stop - 0.000001).sort((a, b) => a.t - b.t)
      const times = new Map<Frame, number>()
      if (spill.length && r !== plan.runs.at(-1)) {
        const last = r.frames.reduce((t, f) => (f.t < r.stop - 0.000001 ? Math.max(t, f.t) : t), -Infinity)
        const step = (r.stop - last) / (spill.length + 1)
        if (!Number.isFinite(step) || step < 0.001) return null
        spill.forEach((f, i) => times.set(f, last + (i + 1) * step))
      }
      for (const f of r.frames) {
        let ps: Uint8Array | undefined
        if (f.packet.type === 'key') {
          const update = inBandParameterSets(f.packet.data)
          if (update === null) return null
          if (update) current = update
          else if (current.length) ps = current
          else return null
        }
        const t = times.get(f) ?? f.t
        entries.push({
          packet: f.packet,
          outT: r.outOffset + (t - r.start),
          dur: Math.max(0, Math.min(r.stop - t, f.packet.duration)),
          ps,
        })
      }
    }
    const headerConfig: VideoDecoderConfig = {
      ...plan.bestV.config,
      codec: plan.bestV.config.codec.replace(/^avc1\./i, 'avc3.'),
    }
    return {
      v: { codec: 'avc' as VideoCodec, config: headerConfig },
      entries,
    }
  }
  private async muxAudioSlices(
    audio: ReturnType<Ring['selectExportRuns']>['audio'],
    totalDuration: number,
    signal?: AbortSignal,
  ) {
    // Split audio into contiguous runs with identical decoder config on the exact
    // output timeline (outT) so mixed-config Twitch audio decodes cleanly with zero drift.
    const runs: { a: A; frames: typeof audio; offset: number; duration: number }[] = []
    for (const s of audio) {
      const prev = runs.at(-1)
      if (!prev || !compatible(prev.a, s.a)) {
        const offset = runs.length === 0 ? 0 : Math.max(0, s.outT)
        runs.push({
          a: s.a,
          frames: [s],
          offset,
          duration: Math.max(0.02, Math.min(totalDuration, s.outT + s.dur) - offset),
        })
      } else {
        prev.frames.push(s)
        prev.duration = Math.max(prev.duration, Math.min(totalDuration, s.outT + s.dur) - prev.offset)
      }
    }
    const slices: AudioBlobSlice[] = []
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i]
      const nextOffset = i + 1 < runs.length ? runs[i + 1].offset : totalDuration
      const duration = Math.max(0.02, Math.min(run.duration, nextOffset - run.offset))
      const sound = new EncodedAudioPacketSource(run.a.codec)
      const { output, finish } = mp4Output(false, duration <= 120)
      output.addAudioTrack(sound)
      await output.start()
      let first = true
      const coverage: AudioSpan[] = []
      for (const frame of run.frames) {
        signal?.throwIfAborted()
        const ts = Math.max(0, frame.outT - run.offset)
        const end = Math.min(duration, ts + frame.dur)
        const tail = coverage.at(-1)
        if (tail && ts <= tail[1] + 0.05) tail[1] = Math.max(tail[1], end)
        else if (end > ts) coverage.push([ts, end])
        await sound.add(
          frame.packet.clone({ timestamp: ts, duration: frame.dur }),
          first ? { decoderConfig: run.a.config } : undefined,
        )
        first = false
      }
      sound.close()
      slices.push({ blob: await finish(), offset: run.offset, duration, coverage })
    }
    return slices
  }
  // Single unified lossless MP4 muxer for single-quality clips, Save All, and Fast Mode avc3
  // stitches. Accepts live MessagePort-streamed audio (AudioStreamReader), an audio Blob, or
  // raw Ring audio packets.
  private async muxLossless(
    v: V,
    entries: { packet: VideoPacket; outT: number; dur: number; ps?: Uint8Array }[],
    rawAudio: ReturnType<Ring['selectExportRuns']>['audio'],
    firstA: A | undefined,
    totalDuration: number,
    audioInput: Blob | AudioStreamReader | null,
    onProgress?: (progress: number) => void,
    isCanceled?: () => boolean,
    signal?: AbortSignal,
  ) {
    const checkCancel = () => {
      if (signal?.aborted || isCanceled?.()) throw Error('Save canceled.')
    }
    const stampVideo = (e: { packet: VideoPacket; outT: number; dur: number; ps?: Uint8Array }) => {
      const data = e.ps ? prependParameterSets(e.ps, e.packet.data) : undefined
      return e.packet.clone({
        timestamp: e.outT,
        duration: e.dur,
        ...(data ? { data } : {}),
      })
    }

    if (audioInput instanceof AudioStreamReader) {
      let aIter: AsyncIterator<EncodedPacket, void, unknown> | undefined
      try {
        const meta = await audioInput.waitMeta(signal)
        if (!meta) throw Error('Processed audio missing')
        checkCancel()
        const picture = new EncodedVideoPacketSource(v.codec)
        const sound = meta ? new EncodedAudioPacketSource(meta.codec) : undefined
        const { output, finish } = mp4Output(false, totalDuration <= 120)
        output.addVideoTrack(picture)
        if (sound) output.addAudioTrack(sound)
        await output.start()

        aIter = sound ? audioInput.packets(signal)[Symbol.asyncIterator]() : undefined
        let aNext = aIter ? await aIter.next() : { done: true as const, value: undefined }
        let i = 0
        let aFirst = true
        const total = Math.max(1, entries.length)
        let lastReport = 0
        let steps = 0
        while (i < entries.length || !aNext.done) {
          if ((steps++ & 255) === 0) {
            checkCancel()
            if (onProgress) {
              const now = performance.now()
              if (now - lastReport >= 80) {
                lastReport = now
                onProgress(Math.min(0.99, i / total))
              }
            }
          }
          const vTs = i < entries.length ? entries[i].outT : Infinity
          const aTs = !aNext.done ? aNext.value.timestamp : Infinity
          if (i < entries.length && vTs <= aTs) {
            await picture.add(stampVideo(entries[i]), i ? undefined : { decoderConfig: v.config })
            i++
          } else if (!aNext.done && sound && meta) {
            await sound.add(aNext.value, aFirst ? { decoderConfig: meta.decoderConfig } : undefined)
            aFirst = false
            aNext = await aIter!.next()
          }
        }
        checkCancel()
        picture.close()
        sound?.close()
        const blob = await finish()
        onProgress?.(1)
        return blob
      } finally {
        try {
          await aIter?.return?.()
        } catch {
          /* Iterator already closed. */
        }
        audioInput.close()
      }
    }

    if (audioInput instanceof Blob) {
      const source =
        audioInput.size <= 96 * 1024 * 1024
          ? new BufferSource(await audioInput.arrayBuffer())
          : new BlobSource(audioInput, { maxCacheSize: 32 * 1024 * 1024 })
      const ffzInput = new Input({ source, formats: [MP4] })
      let aIter: AsyncIterator<EncodedPacket, void, unknown> | undefined
      try {
        const ffzTrack = await ffzInput.getPrimaryAudioTrack()
        const ffzCodec = ffzTrack ? await ffzTrack.getCodec() : null
        const ffzConfig = ffzTrack ? await ffzTrack.getDecoderConfig() : null
        if (!ffzTrack || !ffzCodec || !ffzConfig) throw Error('Processed audio unavailable')

        const picture = new EncodedVideoPacketSource(v.codec)
        const sound = new EncodedAudioPacketSource(ffzCodec)
        const { output, finish } = mp4Output(false, totalDuration <= 120)
        output.addVideoTrack(picture)
        output.addAudioTrack(sound)
        await output.start()

        aIter = new EncodedPacketSink(ffzTrack).packets()[Symbol.asyncIterator]()
        let aNext = await aIter.next()
        let i = 0
        let aFirst = true
        const total = Math.max(1, entries.length)
        let lastReport = 0
        let steps = 0
        while (i < entries.length || !aNext.done) {
          if ((steps++ & 255) === 0) {
            checkCancel()
            if (onProgress) {
              const now = performance.now()
              if (now - lastReport >= 80) {
                lastReport = now
                onProgress(Math.min(0.99, i / total))
              }
            }
          }
          const vTs = i < entries.length ? entries[i].outT : Infinity
          const aTs = !aNext.done ? aNext.value.timestamp : Infinity
          if (i < entries.length && vTs <= aTs) {
            await picture.add(stampVideo(entries[i]), i ? undefined : { decoderConfig: v.config })
            i++
          } else if (!aNext.done) {
            await sound.add(aNext.value, aFirst ? { decoderConfig: ffzConfig } : undefined)
            aFirst = false
            aNext = await aIter.next()
          }
        }
        checkCancel()
        picture.close()
        sound.close()
        const blob = await finish()
        onProgress?.(1)
        return blob
      } finally {
        try {
          await aIter?.return?.()
        } catch {
          /* Iterator already closed. */
        }
        ffzInput.dispose()
      }
    }

    const picture = new EncodedVideoPacketSource(v.codec)
    if (firstA && rawAudio.some((s) => !compatible(firstA, s.a)))
      throw Error('Audio format changed. Cannot copy mixed audio without conversion.')
    const sound = firstA ? new EncodedAudioPacketSource(firstA.codec) : undefined
    const { output, finish } = mp4Output(false, totalDuration <= 120)
    output.addVideoTrack(picture)
    if (sound) output.addAudioTrack(sound)
    await output.start()
    let i = 0,
      j = 0
    const total = Math.max(1, entries.length + rawAudio.length)
    let lastReport = 0
    while (i < entries.length || j < rawAudio.length) {
      if (((i + j) & 255) === 0) {
        checkCancel()
        if (onProgress) {
          const now = performance.now()
          if (now - lastReport >= 80) {
            lastReport = now
            onProgress(Math.min(0.99, (i + j) / total))
          }
        }
      }
      if (i < entries.length && (j === rawAudio.length || entries[i].outT <= rawAudio[j].outT)) {
        await picture.add(stampVideo(entries[i]), i ? undefined : { decoderConfig: v.config })
        i++
      } else {
        const s = rawAudio[j]
        if (sound && firstA && compatible(firstA, s.a)) {
          await sound.add(
            s.packet.clone({ timestamp: s.outT, duration: s.dur }),
            j ? undefined : { decoderConfig: firstA.config },
          )
        }
        j++
      }
    }
    checkCancel()
    picture.close()
    sound?.close()
    const blob = await finish()
    onProgress?.(1)
    return blob
  }
  // Freeze one timeline per request. Retries share the same immutable packet references.
  prepareAudioExport(
    from: number,
    to: number,
    alignStart: boolean,
    fastMode: boolean,
    mode: 'clip' | 'all',
    hasProfile = true,
    signal?: AbortSignal,
  ) {
    const plan = this.selectExportRuns(from, to, alignStart)
    const single = plan.runs[0]
    const mixed = plan.runs.length > 1
    const stitch = fastMode && mixed ? this.buildAvc3Plan(plan) : null
    const clean = single.v.codec === 'avc' && plan.preroll < 0.04
    const needsEncode = mixed ? !stitch : mode === 'clip' && !fastMode && !clean
    if (
      needsEncode &&
      (typeof VideoDecoder === 'undefined' ||
        typeof VideoEncoder === 'undefined' ||
        typeof VideoFrame === 'undefined')
    )
      return null

    // Some browsers can play HEVC but expose no HEVC decoder to WebCodecs.
    // A single source can still be remuxed. Never copy across incompatible switches.
    const reencode =
      needsEncode && !mixed && single.v.codec === 'hevc'
        ? workerDecoder(single.v.config).then(Boolean)
        : needsEncode
    const needsNormalize = !plan.audioConsistent
    const audioSlicesPromise =
      (hasProfile || needsNormalize) && plan.firstA
        ? this.muxAudioSlices(plan.audio, plan.totalDuration, signal)
        : Promise.resolve([])
    // Only allocate copy metadata when the resolved decoder plan actually needs it.
    const copyEntries = () =>
      stitch?.entries ??
      single.frames.map((f) => ({
        packet: f.packet,
        outT: f.t - single.start,
        dur: Math.max(0, Math.min(single.stop - f.t, f.packet.duration)),
      }))
    return {
      audioSlicesPromise,
      needsNormalize,
      reencode,
      meta: {
        start: plan.start,
        end: plan.stop,
        quality: plan.quality,
        codec: plan.codec,
        preroll: plan.preroll,
        audio: !!plan.firstA,
        gaps: plan.gaps,
        segCount: plan.segCount,
        sourceEnd: plan.runs.at(-1)!.stop,
        audioChanges: plan.audio.reduce(
          (n, s, i) => n + Number(i > 0 && !compatible(s.a, plan.audio[i - 1].a)),
          0,
        ),
      },
      finalize: async (
        audioInput: Blob | AudioStreamReader | null,
        onProgress?: (p: number) => void,
        isCanceled?: () => boolean,
        signal?: AbortSignal,
        preferDefault = false,
      ) => {
        if (needsNormalize && !audioInput) throw Error('Audio conversion required for this selection.')
        if (await reencode)
          return transcodeFromRing(
            plan.runs,
            plan.audio,
            plan.audioConsistent,
            plan.totalDuration,
            audioInput,
            onProgress,
            isCanceled,
            signal,
            preferDefault,
          )
        return this.muxLossless(
          stitch?.v ?? single.v,
          copyEntries(),
          plan.audio,
          plan.firstA,
          plan.totalDuration,
          audioInput,
          onProgress,
          isCanceled,
          signal,
        )
      },
    }
  }
  async renderSegments(
    from: number,
    to: number,
    alignStart = false,
    onProgress?: (progress: number) => void,
    isCanceled?: () => boolean,
    fastStitch = false,
    signal?: AbortSignal,
  ): Promise<Result[]> {
    const plan = this.selectExportRuns(from, to, alignStart)
    if (!plan.audioConsistent)
      throw Error('Audio format changed. This browser cannot convert this selection safely.')
    if (plan.runs.length === 1) {
      const r = plan.runs[0]
      const entries = r.frames.map((f) => ({
        packet: f.packet,
        outT: f.t - r.start,
        dur: Math.max(0, Math.min(r.stop - f.t, f.packet.duration)),
      }))
      const blob = await this.muxLossless(
        r.v,
        entries,
        plan.audio,
        plan.firstA,
        plan.totalDuration,
        null,
        onProgress,
        isCanceled,
        signal,
      )
      return [
        {
          codec: r.v.codec,
          preroll: plan.preroll,
          blob,
          start: plan.start,
          end: plan.stop,
          quality: plan.quality,
          audio: !!plan.firstA,
          gaps: plan.gaps,
        },
      ]
    }
    if (fastStitch) {
      const avc3 = this.buildAvc3Plan(plan)
      if (avc3) {
        const blob = await this.muxLossless(
          avc3.v,
          avc3.entries,
          plan.audio,
          plan.firstA,
          plan.totalDuration,
          null,
          onProgress,
          isCanceled,
          signal,
        )
        return [
          {
            codec: 'avc',
            preroll: plan.preroll,
            blob,
            start: plan.start,
            end: plan.stop,
            quality: plan.quality,
            audio: !!plan.firstA,
            gaps: plan.gaps,
          },
        ]
      }
    }
    const results: Result[] = []
    for (let i = 0; i < plan.runs.length; i++) {
      if (signal?.aborted || isCanceled?.()) throw Error('Save canceled.')
      const r = plan.runs[i]
      const segDur = Math.max(0.001, r.stop - r.start)
      const segStartFrac = r.outOffset / plan.totalDuration
      const segWeight = segDur / plan.totalDuration
      const segProgress = onProgress
        ? (p: number) => onProgress(Math.min(0.99, segStartFrac + p * segWeight))
        : undefined
      const runAudio = plan.audio
        .filter((a) => a.outT >= r.outOffset - 0.000001 && a.outT < r.outOffset + segDur - 0.000001)
        .map((a) => ({ ...a, outT: a.outT - r.outOffset }))
      const entries = r.frames.map((f) => ({
        packet: f.packet,
        outT: f.t - r.start,
        dur: Math.max(0, Math.min(r.stop - f.t, f.packet.duration)),
      }))
      const blob = await this.muxLossless(
        r.v,
        entries,
        runAudio,
        runAudio[0]?.a,
        segDur,
        null,
        segProgress,
        isCanceled,
        signal,
      )
      results.push({
        codec: r.v.codec,
        preroll: Math.max(0, r.start - r.decodeStart),
        blob,
        start: r.start,
        end: r.stop,
        quality: r.quality,
        audio: runAudio.length > 0,
        gaps: r.gaps,
      })
    }
    if (!results.length) throw Error('Wait for a little more video.')
    onProgress?.(1)
    return results
  }
}
