import type { Compression, Result } from './shared'
import type { Capture } from './capture'
import type { Range } from './range'

export function ffz(video?: HTMLVideoElement) {
  if (!video) return
  let profile: Compression | undefined
  const read = (event: Event) => {
    const raw = (event as CustomEvent).detail
    if (!raw) return
    let d = raw
    if (typeof raw === 'string') {
      try {
        d = JSON.parse(raw)
      } catch {
        return
      }
    }
    if (!d) return
    const valid = (v: number, min: number, max: number) => Number.isFinite(v) && v >= min && v <= max
    if (
      valid(d.threshold, -100, 0) &&
      valid(d.knee, 0, 40) &&
      valid(d.ratio, 1, 20) &&
      valid(d.attack, 0, 1) &&
      valid(d.release, 0, 1) &&
      valid(d.gain, 0, 100)
    ) {
      profile = {
        threshold: d.threshold,
        knee: d.knee,
        ratio: d.ratio,
        attack: d.attack,
        release: d.release,
        gain: d.gain,
      }
    }
  }
  video.addEventListener('twr:compressor', read)
  try {
    video.dispatchEvent(new Event('twr:read-compressor', { bubbles: true }))
  } finally {
    video.removeEventListener('twr:compressor', read)
  }
  return profile
}

export class ClipRender {
  private cache?: { controller: AbortController; key: string; result: Promise<Result> }
  clear() {
    this.cache?.controller.abort()
    this.cache = undefined
  }
  get(capture: Capture, range: Range) {
    const { from, to } = range
    const profile = capture.p.ffz ? ffz(capture.video) : undefined
    const key = JSON.stringify([from, to, profile])
    if (this.cache?.key === key) return this.cache.result
    this.clear()
    const controller = new AbortController()
    const result = capture.preview(from, to, profile, controller.signal)
    this.cache = { key, result, controller }
    result.catch(() => {
      if (this.cache?.result === result) this.clear()
    })
    return result
  }
}
