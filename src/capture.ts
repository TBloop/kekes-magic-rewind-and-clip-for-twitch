import {
  channelAt,
  defaults,
  empty,
  enabled,
  request,
  message,
  type ExportRequest,
  type ExportSummary,
  type Prefs,
  type Raw,
  type Result,
  type Stats,
  type Status,
} from './shared'

const adSelector =
  '[data-a-target="video-ad-label"],[data-a-target="video-ad-countdown"],[data-test-selector="ad-banner-default-text"],[data-test-selector="ad-countdown"],.video-player__ad-banner'
export const playerSelector = '[data-a-target="video-player"],.video-player,.persistent-player'
export function findPlayer() {
  const score = (v: HTMLVideoElement) => v.clientWidth * v.clientHeight * (v.paused ? 1 : 2)
  return [...document.querySelectorAll('video')]
    .filter((v) => v.closest(playerSelector) || location.hostname === 'player.twitch.tv')
    .sort((a, b) => score(b) - score(a))[0]
}

type Info = { url: string; key: string; bytes: Uint8Array; offset: number }
type Pending = {
  resolve: (v: any) => void
  reject: (e: Error) => void
  onProgress?: (progress: number, stage?: string) => void
}
export class Capture {
  p: Prefs = defaults
  channel = ''
  video?: HTMLVideoElement
  active = false
  stats: Stats & { shift?: number } = { ...empty }
  private issue = ''
  private manualOverride?: boolean
  private src = ''
  private handle: HTMLVideoElement['srcObject'] = null
  private port?: chrome.runtime.Port
  private starting = false
  private serial = 0
  private jobs = new Map<number, Pending>()
  private backlog: Raw[] = []
  private inits = new Map<string, Raw>()
  private lastPacket = 0
  private adPaused = false
  private session = 0
  private split = false
  private configured = false
  private editingFrom?: number
  holdForClip(start?: number) {
    this.editingFrom = start
    this.port?.postMessage({ type: 'edit', start })
  }
  private hold?: number
  constructor(signal: AbortSignal) {
    signal.addEventListener(
      'abort',
      () => {
        // The browser has already invalidated the extension port.
        this.port = undefined
        this.reset()
        this.inits.clear()
      },
      { once: true },
    )
    if (__FIREFOX__) {
      let tapChannel: MessageChannel | undefined
      const connectTap = () => {
        tapChannel?.port1.close()
        const ch = (tapChannel = new MessageChannel())
        ch.port1.addEventListener('message', (event) => {
          let info: Info
          try {
            info = structuredClone(event.data)
          } catch {
            return
          }
          if (!info || typeof info.url !== 'string') return
          if (
            this.configured &&
            (!this.video || this.src !== info.url || this.video.srcObject !== this.handle)
          ) {
            this.tick(channelAt(location.href), findPlayer())
          }
          this.accept(info)
        })
        ch.port1.start()
        window.postMessage({ twrConnect: true }, location.origin, [ch.port2])
      }
      signal.addEventListener('abort', () => tapChannel?.port1.close(), { once: true })
      window.addEventListener('twr:tap-ready', connectTap, { signal })
      connectTap()
    } else {
      window.addEventListener(
        'twr:mp4-v1',
        (event) => {
          const info = (event as CustomEvent).detail
          if (!info || typeof info.url !== 'string') return
          if (
            this.configured &&
            (!this.video || this.src !== info.url || this.video.srcObject !== this.handle)
          ) {
            this.tick(channelAt(location.href), findPlayer())
          }
          if (event.target === window || event.target === this.video || !this.video) this.accept(info)
        },
        { signal },
      )
    }
  }
  private accept(info: Info) {
    if (
      !info.url.startsWith('blob:' + location.origin + '/') ||
      typeof info.key !== 'string' ||
      !/^s\d{1,8}$/.test(info.key) ||
      !Number.isFinite(info.offset) ||
      !(info.bytes instanceof Uint8Array) ||
      info.bytes.length > 48 * 1024 * 1024
    )
      return
    const { bytes, key, offset, url } = info
    const isInit =
      bytes.length >= 8 && ['ftyp', 'moov'].includes(String.fromCharCode(...bytes.subarray(4, 8)))
    const cacheInit = isInit && bytes.length < 1024 * 1024
    const recording = this.active && !this.adPaused && url === this.src && !this.video?.mediaKeys
    if (!cacheInit && !recording) return
    const item: Raw = {
      type: 'data',
      mode: 'Original',
      key,
      offset,
      data: new Uint8Array(bytes).buffer,
    }
    if (cacheInit) {
      if (this.inits.size > 10) this.inits.delete(this.inits.keys().next().value!)
      this.inits.set(url + key, item)
    }
    if (recording) this.push(item)
  }
  private seed() {
    if (!this.active || !this.src || this.adPaused || this.video?.mediaKeys) return
    for (const [id, raw] of this.inits) if (id === this.src + raw.key) this.push(raw)
  }
  private push(raw: Raw) {
    if (this.port) this.port.postMessage({ ...raw, clock: this.video?.currentTime })
    else if (this.backlog.length < 32) this.backlog.push(raw)
  }
  private async connect() {
    if (this.starting || this.port || !this.active) return
    this.starting = true
    const session = this.session
    try {
      await request('prepare')
      if (!this.active || session !== this.session) return
      const port = (this.port = chrome.runtime.connect({ name: 'rewind-buffer' }))
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError
        if (this.port === port) {
          this.reset()
          this.issue = 'Reconnecting…'
        }
      })
      port.onMessage.addListener((m) => {
        if (port !== this.port) return
        if (m.id) {
          const job = this.jobs.get(m.id)
          if (typeof m.progress === 'number') {
            job?.onProgress?.(m.progress, typeof m.stage === 'string' ? m.stage : undefined)
            return
          }
          this.jobs.delete(m.id)
          if (m.error) job?.reject(Error(m.error))
          else job?.resolve(m.result)
        } else if (m.stats) {
          if (m.stats.end > this.stats.end + 0.00001) {
            this.lastPacket = Date.now()
            this.issue = ''
          }
          this.stats = m.stats
        } else if (m.issue) this.issue = m.issue
      })
      port.postMessage({ type: 'window', seconds: this.p.window })
      if (this.editingFrom !== undefined) port.postMessage({ type: 'edit', start: this.editingFrom })
      this.seed()
      for (const raw of this.backlog) this.push(raw)
      this.backlog = []
    } catch (e) {
      this.issue = message(e)
    } finally {
      this.starting = false
    }
  }
  private cut(reset: boolean) {
    this.lastPacket = Date.now()
    this.port?.postMessage({ type: 'cut', reset, at: this.adPaused ? this.hold : undefined })
    this.seed()
  }
  private reset() {
    this.session++
    this.editingFrom = undefined
    const old = this.port
    this.port = undefined
    old?.disconnect()
    for (const job of this.jobs.values()) job.reject(Error('Stream changed.'))
    this.jobs.clear()
    this.backlog = []
    this.stats = { ...empty }
    this.hold = undefined
    this.lastPacket = Date.now()
    this.issue = ''
  }
  configure(p: Prefs) {
    this.configured = true
    if (p.auto !== this.p.auto || p.channels !== this.p.channels) this.manualOverride = undefined
    if (p.window !== this.p.window) this.port?.postMessage({ type: 'window', seconds: p.window })
    this.p = p
  }
  toggle() {
    this.manualOverride = !this.active
  }
  tick(channel: string, video: HTMLVideoElement | undefined) {
    const changed = channel !== this.channel
    if (changed) {
      this.reset()
      this.manualOverride = undefined
      this.channel = channel
      this.adPaused = false
    }
    const active = !!channel && (this.manualOverride ?? enabled(this.p, channel))
    if (!active && this.active) {
      this.reset()
      this.split = false
    }
    const starting = active && !this.active
    this.active = active
    const handle = video?.srcObject ?? null
    const src =
      handle?.constructor.name === 'MediaSourceHandle'
        ? 'blob:' + location.origin + '/worker'
        : video?.currentSrc || video?.src || ''
    const replaced = this.video !== video || this.src !== src || this.handle !== handle
    if (this.handle && this.handle !== handle) this.inits.clear()
    this.handle = handle
    const ad = active && !!document.querySelector(adSelector)
    const pause = ad && this.p.ads !== 'include'
    const transition = pause !== this.adPaused
    if (pause && transition) this.hold = this.edge()
    this.adPaused = pause
    this.video = video
    this.src = src
    if (!active) return
    if (video && !this.port) void this.connect()
    if (transition || replaced || changed || starting) {
      this.cut(replaced)
      if (!pause && transition && this.p.ads === 'split') this.split = true
    }
    if (!video || pause || video.paused || video.readyState < 2 || video.mediaKeys) {
      this.lastPacket = Date.now()
      return
    }
    if (this.split) {
      this.reset()
      this.split = false
      void this.connect()
      this.seed()
    }
    this.hold = undefined
  }
  edge() {
    const { shift, mode, end } = this.stats
    if (this.hold != null) return Math.min(end, this.hold)
    if (mode === 'Original' && this.video && shift !== undefined) {
      const t = this.video.currentTime + shift
      if (t >= 0 && t <= end + 5) return Math.min(t, end)
    }
    return end
  }
  status(pos?: number): Status {
    const end = this.edge()
    const phase = !this.active
      ? 'Off'
      : this.adPaused
        ? 'Ad break · buffer held'
        : !this.video
          ? 'Waiting for player'
          : this.video.mediaKeys
            ? 'Protected stream'
            : this.video.paused
              ? 'Playback paused'
              : this.issue ||
                (!end
                  ? 'Starting buffer…'
                  : Date.now() - this.lastPacket > 8000
                    ? 'Waiting for packets'
                    : this.stats.mode)
    return {
      ...this.stats,
      editing: this.editingFrom != null,
      start: Math.min(
        end,
        Math.max(this.editingFrom ?? 0, this.stats.start, this.editingFrom == null ? end - this.p.window : 0),
      ),
      end,
      active: this.active,
      phase,
      channel: this.channel,
      position: pos ?? end,
      replay: pos != null,
    }
  }
  render(from: number, to: number, anchor?: number, kind: 'play' | 'clip' = 'clip') {
    return new Promise<Result>((resolve, reject) => {
      if (!this.port || !this.stats.end || to <= from) return reject(Error('Waiting for buffered video…'))
      const id = ++this.serial
      this.jobs.set(id, { resolve, reject })
      this.port.postMessage({ type: 'render', from, to, id, anchor, kind })
    })
  }
  preview(from: number, to: number, profile: ExportRequest['profile'], signal: AbortSignal) {
    return this.runJob<Result>(
      'preview-job',
      { from, to, profile, alignStart: false, fastMode: true, mode: 'clip' },
      undefined,
      signal,
    )
  }
  exportMedia(
    request: ExportRequest,
    onProgress: (stage: string, progress: number) => void,
    signal: AbortSignal,
  ) {
    return this.runJob<ExportSummary>('export-job', request, onProgress, signal)
  }
  private runJob<T>(
    type: 'preview-job' | 'export-job',
    request: Omit<ExportRequest, 'recorded' | 'meta' | 'saveAs'>,
    onProgress: ((stage: string, progress: number) => void) | undefined,
    signal: AbortSignal,
  ) {
    let delivering = false
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) return reject(Error('Save canceled.'))
      if (!this.port || !this.stats.end || request.to <= request.from)
        return reject(Error('Waiting for buffered video…'))
      const id = ++this.serial
      const onAbort = () => {
        this.port?.postMessage({ type: 'cancel-export-job', id })
        if (delivering) return
        const job = this.jobs.get(id)
        if (job) {
          this.jobs.delete(id)
          job.reject(Error('Save canceled.'))
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const cleanup = () => signal?.removeEventListener('abort', onAbort)
      this.jobs.set(id, {
        resolve: (v) => {
          cleanup()
          resolve(v)
        },
        reject: (e) => {
          cleanup()
          reject(e)
        },
        onProgress: (progress, stage) => {
          delivering = stage === 'Finalizing…'
          onProgress?.(stage || '', progress)
        },
      })
      try {
        this.port.postMessage({ type, id, request })
      } catch (e) {
        this.jobs.delete(id)
        cleanup()
        reject(e)
      }
    })
  }
}
