import {
  Input,
  MP4,
  BufferSource,
  EncodedPacketSink,
  EncodedPacket,
  EncodedAudioPacketSource,
  EncodedVideoPacketSource,
  type VideoCodec,
  type AudioCodec,
} from 'mediabunny'
import { mp4Output } from './mp4.ts'
import { bound, type Stats, type Result, type Raw } from './shared.ts'

const join = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, a) => sum + a.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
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
type Frame = { packet: EncodedPacket; t: number }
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
type Sound = Frame & { a: A }
function compatible(x: V | A, y: V | A) {
  if (x === y) return true
  if (x.codec !== y.codec || x.config.codec !== y.config.codec) return false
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
  return a.length === b.length && a.every((n, i) => n === b[i])
}

export class Ring {
  seconds = 90
  private pendingBytes = 0
  get storedBytes() {
    return this.videoBytes + this.audioBytes + this.pendingBytes
  }
  // Hold the visible history while the clip editor is open.
  editingFrom?: number
  private floor(end: number) {
    const normal = end - this.seconds - this.ahead
    return this.editingFrom != null ? Math.min(normal, this.editingFrom) : normal
  }
  private ahead = 0
  private parsers = new Map<string, Fragments>()
  private groups: Group[] = []
  private sounds: Sound[] = []
  private pending: Sound[] = []
  private shift?: number
  private gap = false
  private videoBytes = 0
  private audioBytes = 0
  private audioHead = 0
  private get last() {
    return this.groups.at(-1)
  }
  // Keep the init boxes for an in-place interruption. New players get new parser IDs.
  cut(reset = false, at?: number) {
    // MSE often queues a few seconds ahead. On a detected ad, drop unplayed
    // packets so that preloaded ads cannot leak into the recovered stream.
    if (at != null && this.last && at < this.last.end) {
      while (this.last && this.last.start >= at) this.videoBytes -= this.groups.pop()!.bytes
      const tail = this.last
      if (tail && tail.end > at) {
        tail.video = tail.video.filter((f) => f.t < at)
        this.videoBytes -= tail.bytes
        tail.bytes = tail.video.reduce((n, f) => n + f.packet.byteLength, 0)
        this.videoBytes += tail.bytes
        tail.end = at
      }
      while (this.sounds.length > this.audioHead && this.sounds.at(-1)!.t >= at)
        this.audioBytes -= this.sounds.pop()!.packet.byteLength
      this.ahead = 0
    }
    if (reset) this.parsers.clear()
    this.shift = undefined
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
    try {
      for (const data of parser.feed(raw.data)) {
        const input = new Input({ source: new BufferSource(data), formats: [MP4] })
        try {
          const video = await input.getPrimaryVideoTrack()
          if (video) {
            const codec = await video.getCodec(),
              config = await video.getDecoderConfig()
            if (!codec || !config) throw Error('Unsupported video codec')
            const v = { codec, config }
            for await (const packet of new EncodedPacketSink(video).packets()) {
              this.picture(packet, packet.timestamp + raw.offset, v, raw.mode)
            }
          }
          const audio = await input.getPrimaryAudioTrack()
          if (audio) {
            const codec = await audio.getCodec(),
              config = await audio.getDecoderConfig()
            if (codec && config) {
              const a = { codec, config }
              for await (const packet of new EncodedPacketSink(audio).packets()) {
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
    if (raw.mode === 'Original' && this.shift != null && raw.clock != null)
      this.ahead = bound((this.last?.end ?? 0) - raw.clock - this.shift, 0, 30)
    else this.ahead = 0
    this.prune()
  }
  private picture(packet: EncodedPacket, rawTime: number, v: V, mode: string) {
    if (!Number.isFinite(rawTime)) return
    const prev = this.last
    if (this.shift !== undefined && prev) {
      const delta = rawTime + this.shift - prev.end
      if (delta > 1.25 || delta < -1.25) this.cut()
    }
    if (this.shift === undefined) {
      if (packet.type !== 'key') return
      this.shift = (prev?.end ?? 0) - rawTime
      for (const s of this.pending) this.sound(s.packet, s.t, s.a)
      this.pending = []
      this.pendingBytes = 0
    }
    const t = rawTime + this.shift
    if (packet.type === 'key') {
      if (prev && t < prev.start + 0.0001) return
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
    if (!g || t < g.start - 0.001) return
    if (t - g.start > 30 || g.video.length >= 6000) {
      this.cut()
      return
    }
    g.video.push({ packet, t })
    g.end = Math.max(g.end, t + (packet.duration || 1 / 60))
    g.bytes += packet.byteLength
    this.videoBytes += packet.byteLength
  }
  private sound(packet: EncodedPacket, rawTime: number, a: A) {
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
  async render(
    from: number,
    to: number,
    anchor = to - 0.001,
    kind: 'play' | 'clip' = 'clip',
    alignStart = false,
  ): Promise<Result> {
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
    // A single decoder configuration per output. Never splice incompatible resolutions.
    while (
      first > 0 &&
      this.groups[first].start > Math.max(stats.start, effectiveFrom) &&
      compatible(v, this.groups[first - 1].v)
    )
      first--
    while (
      last + 1 < this.groups.length &&
      this.groups[last + 1].start < end &&
      compatible(v, this.groups[last + 1].v)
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
    const rawVideo = groups.flatMap((g) => g.video)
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
    const a = audio[0]?.a
    const sound = a ? new EncodedAudioPacketSource(a.codec) : undefined
    const picture = new EncodedVideoPacketSource(v.codec)
    const { output, finish } = mp4Output(kind === 'play')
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
    while (i < video.length || j < audio.length) {
      if (i < video.length && (j === audio.length || video[i].t <= audio[j].t)) {
        await picture.add(stamp(video[i]), i ? undefined : { decoderConfig: v.config })
        i++
      } else {
        if (sound && compatible(a, audio[j].a))
          await sound.add(stamp(audio[j]), j ? undefined : { decoderConfig: a.config })
        j++
      }
    }
    const blob = await finish()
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
      mime: kind === 'play' ? await output.getMimeType() : undefined,
      blob,
      start,
      end: stop,
      quality: outHeight ? outHeight + 'p' + fps : '',
      audio: !!sound,
      gaps: groups.slice(1).filter((g) => g.cut).length,
    }
  }
  async renderSegments(from: number, to: number, alignStart = false): Promise<Result[]> {
    const stats = this.stats()
    if (!this.last || to <= stats.start || from >= to) throw Error('That moment is outside the buffer.')
    if (from < stats.start - 0.04 || to > stats.end + 0.04) {
      throw Error('The selection crosses expired video. Move the purple range inside the buffer.')
    }
    let start = from
    if (alignStart) {
      const aligned = this.groups.find((g) => g.start >= from - 0.001 && g.start < to - 0.06)
      if (aligned) start = aligned.start
    }
    const cuts = stats.qualityChanges?.filter((t) => t > start + 0.04 && t < to - 0.04) ?? []
    if (!cuts.length) return [await this.render(start, to, to - 0.001, 'clip', alignStart)]
    const points = [start, ...cuts, to]
    const results: Result[] = []
    let cursor = start
    for (let i = 0; i < points.length - 1; i++) {
      const a = Math.max(cursor, points[i]),
        b = points[i + 1]
      if (b - a < 0.06) continue
      const r = await this.render(a, b, b - 0.001, 'clip', alignStart && i === 0)
      results.push(r)
      cursor = r.end
    }
    if (!results.length) throw Error('Wait for a little more video.')
    return results
  }
}
