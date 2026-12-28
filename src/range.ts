import { bound } from './shared.ts'

export type Range = { from: number; to: number }
export type Handle = 'from' | 'to' | 'move' | 'seek'
export type Selection = Range & { marker: number }
export const minLength = 0.5
export const defaultLength = 8

export function selectAt(start: number, end: number, position: number, changes: number[] = []): Selection {
  const marker = bound(position, start, end)
  const available = Math.max(0, end - start)
  if (available <= defaultLength) {
    return { marker, from: start, to: Math.max(start + Math.min(available, minLength), end) }
  }
  // Highlight ~8s ending at the viewed moment; near the buffer start, extend
  // forward to fill 8s instead of opening on a jarring sub-second loop.
  const to = Math.min(end, Math.max(start + defaultLength, marker))
  let from = Math.max(start, to - defaultLength)
  // Avoid crossing a Twitch Auto quality switch only when doing so still leaves
  // a comfortable (~5s+) range; otherwise keep the full 8s and stitch cleanly.
  const cut = changes.findLast((at) => at > from && at <= to - 5)
  if (cut !== undefined) from = cut
  return { marker, from, to }
}

// Work in absolute stream time. Incoming data never moves a marked endpoint.
export function adjust(initial: Range, part: Handle, delta: number, low: number, high: number): Range {
  const { from, to } = initial
  // A long editing session can leave one or both handles outside the buffer.
  // Only move the expired endpoint when the user resumes adjusting the range.
  if (part === 'from') {
    const end = bound(to, low + minLength, high)
    return { from: bound(Math.max(from, low) + delta, low, end - minLength), to: end }
  }
  if (part === 'to') {
    const start = bound(from, low, high - minLength)
    return { from: start, to: bound(Math.max(to, low) + delta, start + minLength, high) }
  }
  if (part === 'move') {
    const width = Math.min(to - from, high - low)
    const start = bound(from + delta, low, high - width)
    return { from: start, to: start + width }
  }
  return { from, to }
}

export function stamp(seconds: number) {
  const tenths = Math.round(Math.max(seconds, 0) * 10)
  const totalSec = Math.floor(tenths / 10)
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  const frac = tenths % 10
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${frac}`
    : `${m}:${String(s).padStart(2, '0')}.${frac}`
}

// Freeze the time scale when Clip opens. Time beyond the visible portion is
// reached by scrolling, never by compressing the material already on screen.
export type Viewport = { origin: number; left: number; span: number; reserve: number }
export function openView(start: number, end: number, marker: number): Viewport {
  const history = Math.min(end - start, 90)
  const reserve = bound(history * 0.2, 3, 15)
  return { origin: start, left: Math.max(start, marker - history), span: history + reserve, reserve }
}
export function pan(view: Viewport, target: number, start: number, end: number, room = false) {
  const limit = end - view.span + (room ? view.reserve : 0)
  view.left = bound(target, start, limit)
}
export function reveal(view: Viewport, time: number, start: number, end: number) {
  if (time < view.left || time > view.left + view.span) pan(view, time - view.span / 2, start, end, true)
}
export function fraction(view: Viewport, t: number) {
  return bound((t - view.left) / view.span, 0, 1)
}
export function timeOnView(view: Viewport, fraction: number, start: number, end: number) {
  return bound(view.left + bound(fraction, 0, 1) * view.span, start, end)
}
