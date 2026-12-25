import {
  bound,
  channelAt,
  defaults,
  empty,
  enabled,
  request,
  message,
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

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
// Choose the highest explicit Twitch rendition through its own menu. Never start a second stream.
async function chooseSource(root: Element) {
  // Twitch renders the menu in a document-level portal outside the player.
  const query = (key: string) => document.querySelector<HTMLElement>('[data-a-target="' + key + '"]')
  const gear = root.querySelector<HTMLElement>('[data-a-target="player-settings-button"]')
  if (!gear || query('player-settings-menu')) return false
  gear.click()
  try {
    for (let i = 0; i < 12 && !query('player-settings-menu-item-quality'); i++) await wait(70)
    const menu = query('player-settings-menu-item-quality')
    if (!menu) return false
    menu.click()
    for (
      let i = 0;
      i < 12 &&
      !document.querySelector(
        '[data-a-target="player-settings-submenu-quality-option"],[data-a-target="player-settings-menu"] input[type=radio]',
      );
      i++
    )
      await wait(70)
    const options = [
      ...document.querySelectorAll<HTMLElement>(
        '[data-a-target="player-settings-submenu-quality-option"],[data-a-target="player-settings-menu"] label,[data-a-target="player-settings-menu"] [role=menuitemradio]',
      ),
    ]
    const ranked = options
      .map((el) => {
        const title = el.textContent || el.getAttribute('aria-label') || el.parentElement?.textContent || ''
        const res = title.match(/(\d{3,4})p(\d{2})?/i)
        const score = /auto/i.test(title)
          ? -1
          : /source|original/i.test(title)
            ? 1e7
            : res
              ? Number(res[1]) * 100 + Number(res[2] || 0)
              : -1
        return { el, score }
      })
      .sort((a, b) => b.score - a.score)
    const option = ranked[0]
    if (!option || option.score < 0) return false
    const radio =
      option.el instanceof HTMLInputElement ? option.el : option.el.querySelector<HTMLInputElement>('input')
    if (!radio?.checked && option.el.getAttribute('aria-checked') !== 'true') (radio || option.el).click()
    await wait(80)
    return true
  } finally {
    if (query('player-settings-menu') || query('player-settings-submenu-quality-option')) gear.click()
  }
}

type Info = { url: string; key: string; bytes: Uint8Array; offset: number }
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void }
export class Capture {
  p: Prefs = defaults
  channel = ''
  video?: HTMLVideoElement
  active = false
  stats: Stats & { shift?: number } = { ...empty }
  private source = ''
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
  private recorder?: MediaRecorder
  private generation = 0
  private lastPacket = 0
  private retry = 0
  private lastAttempt = 0
  private adPaused = false
  private session = 0
  private fallbackStart = 0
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
    const recording =
      this.active && !this.adPaused && !this.recorder && url === this.src && !this.video?.mediaKeys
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
    if (!this.active || !this.src || this.adPaused || this.recorder || this.video?.mediaKeys) return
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
        if (this.port === port) {
          this.reset()
          this.issue = 'Reconnecting…'
        }
      })
      port.onMessage.addListener((m) => {
        if (port !== this.port) return
        if (m.id) {
          const job = this.jobs.get(m.id)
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
      for (const raw of this.backlog) this.push(raw)
      this.backlog = []
    } catch (e) {
      this.issue = message(e)
    } finally {
      this.starting = false
    }
  }
  private stopFallback() {
    const r = this.recorder
    this.recorder = undefined
    if (r) {
      if (r.state !== 'inactive') r.stop()
      r.stream.getTracks().forEach((t) => t.stop())
    }
  }
  private fallback() {
    const video = this.video
    if (!video || video.mediaKeys || this.recorder || this.retry > Date.now()) return
    this.retry = Date.now() + 10000
    let stream: MediaStream | undefined
    try {
      stream = (video as HTMLVideoElement & { captureStream: () => MediaStream }).captureStream()
      if (!stream.getVideoTracks().length) throw Error('Waiting for a video track')
      const codec = ['avc1.42E01E,mp4a.40.2', 'avc1.42E01E,opus', 'vp9,opus']
        .map((s) => 'video/mp4;codecs=' + s)
        .find((s) => MediaRecorder.isTypeSupported(s))
      if (!codec) throw Error('MP4 recording unavailable')
      const options = {
        mimeType: codec,
        videoBitsPerSecond: Math.round(bound(video.videoHeight ** 2 * 6, 1200000, 20000000)),
        audioBitsPerSecond: 160000,
        videoKeyFrameIntervalDuration: 1000,
      }
      const rec = (this.recorder = new MediaRecorder(stream, options))
      const key = 'f' + ++this.generation
      this.port?.postMessage({ type: 'cut', reset: true })
      this.fallbackStart = Date.now()
      rec.ondataavailable = async (e) => {
        if (this.recorder !== rec || !e.data.size) return
        const data = await e.data.arrayBuffer()
        if (this.recorder === rec) this.push({ type: 'data', mode: 'Encoded', key, offset: 0, data })
      }
      rec.onerror = () => {
        if (this.recorder === rec) {
          this.stopFallback()
          this.issue = 'Recorder interrupted. Retrying…'
        }
      }
      rec.start(1000)
    } catch (e) {
      this.recorder = undefined
      stream?.getTracks().forEach((t) => t.stop())
      this.issue = message(e)
    }
  }
  private cut(reset: boolean) {
    this.stopFallback()
    this.lastPacket = Date.now()
    this.port?.postMessage({ type: 'cut', reset, at: this.adPaused ? this.hold : undefined })
    this.seed()
  }
  private reset() {
    this.session++
    this.editingFrom = undefined
    this.stopFallback()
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
    if (p.source !== this.p.source) {
      this.source = ''
      this.lastAttempt = 0
    }
    if (p.window !== this.p.window) this.port?.postMessage({ type: 'window', seconds: p.window })
    this.p = p
    if (!p.fallback && this.recorder) this.cut(true)
  }
  toggle() {
    this.manualOverride = !this.active
  }
  tick(channel: string, video: HTMLVideoElement | undefined) {
    const changed = channel !== this.channel
    if (changed) {
      this.reset()
      this.manualOverride = undefined
      this.source = ''
      this.channel = channel
      this.lastAttempt = 0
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
      this.retry = 0
      if (!pause && transition) {
        if (this.p.ads === 'split') this.split = true
        this.lastAttempt = 0
      }
      if (replaced) this.lastAttempt = 0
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
    if (
      this.p.source &&
      !ad &&
      (!this.lastAttempt ||
        (this.source !== 'Highest quality selected' && Date.now() - this.lastAttempt > 60000))
    ) {
      this.lastAttempt = Date.now()
      const root = video.closest(playerSelector)
      this.source = 'Selecting highest quality…'
      if (root)
        void chooseSource(root)
          .then((ok) => {
            if (this.p.source)
              this.source = ok ? 'Highest quality selected' : 'Source unavailable · using playback quality'
          })
          .catch(() => {
            this.source = 'Could not select Source'
          })
      else this.source = 'Source menu unavailable'
    }
    if (
      this.recorder &&
      (this.recorder.state === 'inactive' ||
        !this.recorder.stream.active ||
        Date.now() - Math.max(this.fallbackStart, this.lastPacket) > 12000)
    ) {
      this.stopFallback()
      this.issue = 'No recorder data. Retrying…'
    }
    if (Date.now() - this.lastPacket > 6000 && this.p.fallback && this.port) this.fallback()
  }
  edge() {
    const { shift, mode, end } = this.stats
    if (this.hold != null) return Math.min(end, this.hold)
    if (mode === 'Original' && this.video && shift !== undefined && !this.recorder) {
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
        Math.max(
          this.editingFrom ?? 0,
          this.stats.start,
          this.editingFrom == null ? end - this.p.window : 0,
        ),
      ),
      end,
      active: this.active,
      phase,
      channel: this.channel,
      position: pos ?? end,
      replay: pos != null,
      source: this.source,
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
  renderSegments(from: number, to: number) {
    return new Promise<Result[]>((resolve, reject) => {
      if (!this.port || !this.stats.end || to <= from) return reject(Error('Waiting for buffered video…'))
      const id = ++this.serial
      this.jobs.set(id, { resolve, reject })
      this.port.postMessage({ type: 'segments', from, to, id })
    })
  }
}
