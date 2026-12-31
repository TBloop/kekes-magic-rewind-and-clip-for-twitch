import { bound, message, type Compression, type Result } from './shared'
import type { Capture } from './capture'
import { ffz } from './clip'

type Session = {
  video: HTMLVideoElement
  source?: MediaSource
  url: string
  base: number
  end: number
  buffer?: SourceBuffer
  mime?: string
  busy: boolean
  pending?: number
  paused: boolean
  timestamp: number
  stop: AbortController
}

function once(target: EventTarget, event: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const done = (e: Event) => {
      target.removeEventListener(event, done)
      target.removeEventListener('error', done)
      signal.removeEventListener('abort', done)
      if (e.type === event) resolve()
      else if (target instanceof HTMLVideoElement && target.error)
        reject(Error('Playback failed · ' + (target.error.message || target.error.code)))
      else reject(Error('Replay data unavailable.'))
    }
    signal.throwIfAborted()
    target.addEventListener(event, done)
    target.addEventListener('error', done)
    signal.addEventListener('abort', done)
  })
}

// One MediaSource for a running replay. Extend its buffered range before the
// playhead reaches the last packet instead of replacing a succession of files.
export class Playback {
  private current?: Session
  private pending?: Session
  private generation = 0
  private original?: HTMLVideoElement
  private originalMuted = false
  private muteGuard?: AbortController
  private previousVolume = 0.5
  private speed = 1
  private timer = 0
  private capture: Capture
  private dock: HTMLElement
  private refresh: () => void
  private notify: (message: string) => void
  constructor(capture: Capture, dock: HTMLElement, refresh: () => void, notify: (message: string) => void) {
    this.capture = capture
    this.dock = dock
    this.refresh = refresh
    this.notify = notify
  }
  get video() {
    return this.current?.video
  }
  get active() {
    return !!(this.current || this.pending)
  }
  get position() {
    const c = this.current
    return c ? (c.pending ?? c.base + c.video.currentTime) : undefined
  }
  get rate() {
    return this.video?.playbackRate ?? 1
  }
  get paused() {
    return this.current?.paused ?? false
  }
  setRate(speed: number) {
    if (!this.current) return
    this.current.video.playbackRate = speed
    this.speed = this.current.video.playbackRate
    this.refresh()
  }
  get volume() {
    const video = this.video ?? this.capture.video
    return video && !video.muted ? video.volume : 0
  }
  toggleMute() {
    const active = this.video ?? this.capture.video
    this.setVolume(this.volume > 0 ? 0 : active?.volume || this.previousVolume)
  }
  setVolume(level: number) {
    if (this.volume > 0) this.previousVolume = this.volume
    const volume = bound(level, 0, 1)
    // Keep live audio silent under the replay. Carry the requested level
    // across both the next seek and the eventual handoff back to Twitch.
    for (const video of [this.video, this.pending?.video, this.capture.video]) {
      if (!video) continue
      video.volume = volume
      video.muted = video === this.original || volume === 0
    }
    if (this.original) this.originalMuted = volume === 0
  }
  syncAudio() {
    if (!this.active || !this.capture.video) return
    if (this.original === this.capture.video) {
      if (!this.original.muted) this.original.muted = true
      return
    }
    this.restore()
    this.original = this.capture.video
    this.originalMuted = this.original.muted
    this.original.muted = true
    const guard = (this.muteGuard = new AbortController())
    const lock = () => {
      if (this.active && this.original && !this.original.muted) this.original.muted = true
    }
    this.original.addEventListener('volumechange', lock, { signal: guard.signal })
    this.original.addEventListener('play', lock, { signal: guard.signal })
    this.original.addEventListener('playing', lock, { signal: guard.signal })
  }
  private restore() {
    this.muteGuard?.abort()
    this.muteGuard = undefined
    if (this.original) this.original.muted = this.originalMuted
    this.original = undefined
  }
  private isolateVideo(video: HTMLVideoElement, c: Session, signal: AbortSignal) {
    const stop = (e: Event) => e.stopPropagation()
    for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'auxclick'])
      video.addEventListener(type, stop, { signal })
    video.addEventListener(
      'click',
      (e) => {
        e.preventDefault()
        e.stopPropagation()
        this.setPlaying(c, c.paused)
      },
      { signal },
    )
  }
  private audioCtx?: AudioContext
  private audioNode?: MediaElementAudioSourceNode
  private detachAudio() {
    try {
      this.audioNode?.disconnect()
    } catch {
      /* Already disconnected */
    }
    this.audioNode = undefined
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {})
      this.audioCtx = undefined
    }
  }
  private attachAudio(video: HTMLVideoElement, processed = false) {
    this.detachAudio()
    if (processed || !this.capture.p.ffz) return
    const profile: Compression | undefined = ffz(this.capture.video)
    if (!profile) return
    try {
      const ctx = new AudioContext()
      const src = ctx.createMediaElementSource(video)
      const comp = ctx.createDynamicsCompressor()
      comp.threshold.value = profile.threshold
      comp.knee.value = profile.knee
      comp.ratio.value = profile.ratio
      comp.attack.value = profile.attack
      comp.release.value = profile.release
      const gain = ctx.createGain()
      gain.gain.value = profile.gain
      src.connect(comp).connect(gain).connect(ctx.destination)
      this.audioCtx = ctx
      this.audioNode = src
    } catch {
      this.detachAudio()
    }
  }
  private dispose(c?: Session) {
    if (!c) return
    if (c === this.current) this.detachAudio()
    c.stop.abort()
    c.video.pause()
    c.video.removeAttribute('src')
    c.video.load()
    c.video.remove()
    URL.revokeObjectURL(c.url)
  }
  live() {
    this.generation++
    clearInterval(this.timer)
    this.dispose(this.current)
    this.dispose(this.pending)
    this.current = this.pending = undefined
    this.speed = 1
    this.restore()
    this.refresh()
  }
  private setPlaying(c: Session, playing: boolean) {
    c.paused = !playing
    if (!playing) c.video.pause()
    else {
      if (this.audioCtx?.state === 'suspended') void this.audioCtx.resume().catch(() => {})
      void c.video.play().catch((e) => {
        if (this.current === c && !c.paused && e.name !== 'AbortError') {
          c.paused = true
          this.notify('Press play to resume the replay.')
          this.refresh()
        }
      })
    }
    this.refresh()
  }
  async toggle() {
    const c = this.current
    if (c) this.setPlaying(c, c.paused)
    else await this.seek(this.capture.edge() - 0.12, true)
  }
  private async append(c: Session, data: Result) {
    const signal = c.stop.signal
    signal.throwIfAborted()
    if (!data.mime || !MediaSource.isTypeSupported(data.mime))
      throw Error('This playback format is not supported.')
    const buffer = (c.buffer ??= c.source!.addSourceBuffer(data.mime))
    if (c.mime && c.mime !== data.mime) buffer.changeType(data.mime)
    c.mime = data.mime
    // Remove old decoded history. The ring still holds it for later seeks.
    const floor = c.video.currentTime - 14
    if (floor > 4 && buffer.buffered.length && buffer.buffered.start(0) < floor - 4) {
      buffer.remove(0, floor)
      await once(buffer, 'updateend', signal)
    }
    buffer.timestampOffset = data.start - c.base
    // MSE accepts partial fragments. Keep one timestamp offset across all
    // slices and never allocate a second contiguous copy of the whole seek.
    const step = 1024 * 1024
    for (let pos = 0; pos < data.blob.size; pos += step) {
      const bytes = await data.blob.slice(pos, pos + step).arrayBuffer()
      signal.throwIfAborted()
      buffer.appendBuffer(bytes)
      await once(buffer, 'updateend', signal)
    }
    c.end = data.end
  }
  get looping() {
    return !!this.current?.video.loop
  }
  // The MP4 can contain decoder reference pictures or a partial AAC packet
  // after the selected out point. The editor's animation tick bounds playback
  // to the selection, even when native looping would wait for those packets.
  enforceLoopEnd() {
    const c = this.current
    if (!c?.video.loop || c.paused || c.video.seeking || this.pending) return
    if (c.video.currentTime >= c.end - c.base) c.video.currentTime = 0
  }
  releaseLoop() {
    if (this.current?.video.loop) this.current.video.loop = false
  }
  cancelPendingLoop() {
    if (!this.pending?.video.loop) return
    this.generation++
    this.dispose(this.pending)
    this.pending = undefined
  }
  async loop(data: Result, offset = 0) {
    // Use the exact export, including edit list and audio, with native looping.
    const seq = ++this.generation
    this.dispose(this.pending)
    const video = document.createElement('video')
    const c: Session = {
      video,
      url: URL.createObjectURL(data.blob),
      base: data.start,
      end: data.end,
      busy: false,
      paused: false,
      timestamp: 0,
      stop: new AbortController(),
    }
    this.pending = c
    video.className = 'replay pending'
    video.loop = true
    video.playsInline = true
    video.preload = 'auto'
    const active = this.video ?? this.capture.video
    video.volume = active?.volume ?? 0.6
    video.muted = this.video ? this.video.muted : this.original ? this.originalMuted : (this.capture.video?.muted ?? false)
    this.dock.before(video)
    const signal = c.stop.signal
    try {
      const ready = once(video, 'loadeddata', signal)
      video.src = c.url
      await ready
      if (offset > 0) {
        const positioned = once(video, 'seeked', signal)
        video.currentTime = offset
        await positioned
      }
      if (seq !== this.generation) return
      this.dispose(this.current)
      clearInterval(this.timer)
      video.playbackRate = this.speed
      c.paused = this.paused
      this.current = c
      this.pending = undefined
      video.id = 'replay'
      video.classList.remove('pending')
      this.syncAudio()
      this.attachAudio(video, !!data.processed)
      video.addEventListener('error', () => this.fail(c, Error('Could not play the clip preview.')), {
        signal,
      })
      this.isolateVideo(video, c, signal)
      this.setPlaying(c, !c.paused)
    } catch (e) {
      if (seq !== this.generation) return
      this.pending = undefined
      this.dispose(c)
      throw e
    }
  }
  async seek(target: number, paused = this.paused) {
    const s = this.capture.status()
    if (s.end - s.start < 0.2) throw Error('Waiting for video…')
    const withinLoop = this.current?.video.loop && target >= this.current.base && target < this.current.end
    if (!withinLoop && !paused && target >= s.end - 0.65) {
      this.live()
      return
    }
    const t = bound(target, s.start, Math.max(s.start, s.end - 0.07))
    const seq = ++this.generation
    this.dispose(this.pending)
    this.pending = undefined
    const current = this.current
    if (current && withinLoop) {
      current.video.currentTime = target - current.base
      this.setPlaying(current, !paused)
      return
    }
    if (current?.source) {
      const at = t - current.base,
        ranges = current.video.buffered
      for (let i = 0; i < ranges.length; i++) {
        if (at >= ranges.start(i) - 0.01 && at < ranges.end(i) - 0.04) {
          const nextTime = Math.max(0, at)
          if (Math.abs(current.video.currentTime - nextTime) > 0.001) {
            current.pending = t
            current.video.currentTime = nextTime
          } else {
            current.pending = undefined
          }
          this.setPlaying(current, !paused)
          return
        }
      }
    }
    // Playback may use complete groups already queued in Twitch's lookahead.
    // The live handoff below still uses the actual Twitch playhead.
    const { readyEnd = 0, end } = this.capture.stats
    const data = await this.capture.render(
      Math.max(s.start, t - 10),
      Math.min(readyEnd > t + 0.15 ? readyEnd : end, t + 20),
      t,
      'play',
    )
    if (seq !== this.generation) return
    const source = new MediaSource(),
      video = document.createElement('video')
    const c: Session = {
      video,
      source,
      url: URL.createObjectURL(source),
      base: data.start,
      end: data.end,
      busy: false,
      paused,
      pending: t,
      timestamp: 0,
      stop: new AbortController(),
    }
    this.pending = c
    video.className = 'replay pending'
    video.controls = false
    video.playsInline = true
    video.preload = 'auto'
    video.volume = current?.video.volume ?? this.capture.video?.volume ?? 0.6
    video.muted = current ? current.video.muted : this.original ? this.originalMuted : (this.capture.video?.muted ?? false)
    video.playbackRate = this.speed
    this.dock.before(video)
    const signal = c.stop.signal
    try {
      const opened = once(source, 'sourceopen', signal)
      video.src = c.url
      await opened
      await this.append(c, data)
      if (seq !== this.generation) return
      const offset = bound(t - data.start, 0, Math.max(0, data.end - data.start - 0.06))
      const clearPending = () => {
        if (!video.seeking) c.pending = undefined
      }
      video.addEventListener('seeked', clearPending, { signal })
      video.addEventListener('playing', clearPending, { signal })
      if (offset > 0.001) {
        const ready = once(video, 'seeked', signal)
        video.currentTime = offset
        // A hidden tab can defer decoding until it becomes visible.
        await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 500))])
      } else if (video.readyState < 2) {
        await Promise.race([once(video, 'loadeddata', signal), new Promise((resolve) => setTimeout(resolve, 500))])
      }
      if (!video.seeking) c.pending = undefined
      if (seq !== this.generation) return
      this.dispose(this.current)
      this.current = c
      this.pending = undefined
      video.id = 'replay'
      video.classList.remove('pending')
      this.syncAudio()
      this.attachAudio(video, false)
      video.addEventListener('error', () => this.fail(c, Error('Could not decode this replay.')), { signal })
      video.addEventListener('timeupdate', () => this.pump(c), { signal })
      video.addEventListener('waiting', () => this.pump(c, true), { signal })
      this.isolateVideo(video, c, signal)
      clearInterval(this.timer)
      this.timer = window.setInterval(() => this.pump(c), 75)
      this.setPlaying(c, !paused)
    } catch (e) {
      if (seq !== this.generation) return
      this.pending = undefined
      this.dispose(c)
      throw e
    }
  }
  private fail(c: Session, error: unknown) {
    if (this.current !== c || this.pending?.video.loop) return
    this.live()
    this.notify(message(error))
  }
  private pump(c: Session, waiting = false) {
    if (
      !c.source ||
      this.current !== c ||
      c.paused ||
      this.pending ||
      c.video.seeking ||
      c.pending !== undefined
    )
      return
    const pos = c.base + c.video.currentTime
    const behind = this.capture.edge() - pos
    const left = c.end - pos
    const rate = c.video.playbackRate
    // Return once, including at 1x. Avoid repeatedly rebuilding sub-second tails.
    // At high speeds the decoder can stall before reaching the last complete group.
    const stalledAtEdge =
      waiting && rate > 1 && left < 1 && c.end >= (this.capture.stats.readyEnd ?? 0) - 0.05
    if (behind <= Math.max(0.8, rate * 0.14) || ((left < 0.23 || stalledAtEdge) && behind < 2.5)) {
      this.live()
      return
    }
    // Automatically cross a quality-change boundary instead of freezing playback.
    if ((left < 0.25 || (waiting && left < 1)) && behind >= 2.5) {
      const hasCut = this.capture.stats.qualityChanges?.some((t) => t >= c.end - 0.15 && t <= c.end + 0.6)
      if (hasCut) {
        c.busy = true
        void this.seek(Math.min(this.capture.edge() - 0.1, c.end + 0.06), false)
          .catch((e) => this.fail(c, e))
          .finally(() => {
            c.busy = false
          })
        return
      }
    }
    if (c.busy || left > Math.max(7, rate * 2) || performance.now() - c.timestamp < 180) return
    const end = Math.min(this.capture.stats.readyEnd ?? 0, c.end + 18)
    if (end < c.end + 0.3) return
    c.busy = true
    c.timestamp = performance.now()
    this.capture
      .render(c.end, end, c.end + 0.04, 'play')
      .then(async (data) => {
        if (this.current !== c || this.pending || data.end <= c.end + 0.04) return
        // A partial last GOP can be repeated once its remaining packets arrive.
        if (data.start < c.base - 0.01 || data.start > c.end + 0.35) {
          if (left < 0.4) this.live()
          return
        }
        await this.append(c, data)
      })
      .catch((e) => this.fail(c, e))
      .finally(() => {
        c.busy = false
      })
  }
}
