export const extensionName = "keke's Magic Rewind and Clip for Twitch"
export const labels = {
  back: 'Rewind',
  forward: 'Forward',
  live: 'Return to live',
  clip: 'Open clip editor',
  saveAll: 'Save full buffer',
}
export type Action = keyof typeof labels
export const actions = Object.keys(labels) as Action[]
export const defaults = {
  window: 120,
  customWindow: false,
  windowUnit: 1,
  kbps: 6000,
  ffz: true,
  fastMode: false,
  fastClips: false,
  step: 5,
  auto: 'all',
  channels: '',
  ads: 'skip',
  filename: '{channel}_{time}_{quality}',
  notify: true,
  controls: true,
  keys: {
    back: 'Shift+J',
    forward: 'Shift+L',
    live: 'Shift+End',
    clip: 'Shift+C',
    saveAll: 'Shift+S',
  } as Record<Action, string>,
}
export type Prefs = typeof defaults
export type Stats = {
  readyEnd?: number
  qualityChanges?: number[]
  start: number
  end: number
  bytes: number
  quality: string
  audio: boolean
  gaps: number
  mode: string
}
export type Status = Stats & {
  channel: string
  phase: string
  position: number
  active: boolean
  replay: boolean
  editing: boolean
  target?: string
  exporting?: boolean
  exportStage?: string
}
export type Meta = { channel: string; title: string; category: string }
export type Compression = {
  threshold: number
  knee: number
  ratio: number
  attack: number
  release: number
  gain: number
}
export type Result = {
  processed?: boolean
  audioWarning?: string
  blob: Blob
  mime?: string
  codec?: string
  preroll?: number
  start: number
  end: number
  quality: string
  audio: boolean
  gaps: number
}
export type ExportRequest = {
  from: number
  to: number
  alignStart: boolean
  fastMode: boolean
  mode: 'clip' | 'all'
  profile?: Compression
  meta: Meta
  recorded: number
  saveAs: boolean
  origin?: number
}
export type ExportSummary = {
  downloadId: number
  start: number
  end: number
  quality: string
  size: number
  audio: boolean
  gaps: number
  processed: boolean
  audioWarning: string
  reencoded: boolean
  sourceTrim?: boolean
}
export type Raw = {
  type: 'data'
  key: string
  data: ArrayBuffer
  offset: number
  mode: 'Original'
  clock?: number
}
export const empty: Stats = { start: 0, end: 0, bytes: 0, quality: '', audio: false, gaps: 0, mode: '' }
export const minWindow = 5
export const maxWindow = 7200
export const rewindSeconds = (value: number) =>
  Number.isFinite(value) ? Math.round(bound(value, minWindow, maxWindow)) : defaults.window
export const presets = [15, 30, 60, 120, 300, 600, 1800, 3600, 7200]
export const seekSteps = [5, 10, 15, 30, 60, 120, 180, 300, 600, 1200, 1800] as const
export const stepLabel = (s: number) => (s < 60 ? s + ' sec' : s / 60 + ' min')
export const seekStep = (value: number) => {
  if (!Number.isFinite(value) || value <= 0) return defaults.step
  return seekSteps.reduce(
    (best, n) => (Math.abs(n - value) < Math.abs(best - value) ? n : best),
    defaults.step,
  )
}
export const duration = (s: number) =>
  s < 60
    ? s + ' sec'
    : s < 3600
      ? Number((s / 60).toFixed(2)) + (s === 60 ? ' minute' : ' minutes')
      : Number((s / 3600).toFixed(2)) + (s === 3600 ? ' hour' : ' hours')
export const ram = (s: number, kbps = defaults.kbps) => size(s * kbps * 125)
export const size = (n: number) =>
  n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : (n / 1e6).toFixed(n < 1e7 ? 1 : 0) + ' MB'
export const clock = (n: number) => {
  const total = Math.floor(Math.abs(n))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}
// A packed timeline can sum to 5.999999999999999 for six seconds of media.
export function hms(seconds: number) {
  const total = Math.max(0, Math.floor(seconds + 1e-6))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  if (h > 0) return `${pad(h)}h ${pad(m)}m ${pad(s)}s`
  if (m > 0) return `${pad(m)}m ${pad(s)}s`
  return `${pad(s)}s`
}
export function bufferSpanLabel(seconds: number) {
  const total = Math.max(1, Math.round(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const parts: string[] = []
  if (h) parts.push(h + 'h')
  if (m) parts.push(m + 'm')
  if (s || !parts.length) parts.push(s + 's')
  return parts.join(' ')
}
export const bound = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x))
const clean = (name: string) => {
  const safe = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .trim()
    .slice(0, 100)
    .replace(/^[.]+|[ .]+$/g, '')
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(safe) ? '_' + safe : safe
}
// Use the largest picture and the range of source rates. An encoder rate
// limit is not a claim that every frame in a variable-rate file runs at it.
export function exportQuality(runs: { quality: string }[]) {
  if (runs.length === 1) return runs[0].quality
  let height = 0,
    low = Infinity,
    high = 0
  for (const { quality } of runs) {
    const match = /^(\d+)p(\d+)$/.exec(quality)
    if (!match) continue
    height = Math.max(height, Number(match[1]))
    low = Math.min(low, Number(match[2]))
    high = Math.max(high, Number(match[2]))
  }
  if (!height) return runs.find((run) => run.quality)?.quality ?? ''
  return height + 'p' + low + (low === high ? '' : '-' + high)
}

export function filename(p: Prefs, meta: Meta, recorded: number, quality: string) {
  const d = new Date(recorded),
    part = (x: number) => String(x).padStart(2, '0')
  const vars: Record<string, string> = {
    ...meta,
    quality,
    date: [d.getFullYear(), part(d.getMonth() + 1), part(d.getDate())].join('-'),
    time: [d.getHours(), d.getMinutes(), d.getSeconds()].map(part).join('-'),
  }
  const expand = (s: string) => clean(s.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? ''))
  return (expand(p.filename).replace(/\.mp4$/i, '') || 'Replay') + '.mp4'
}
export function channelAt(url: string) {
  const u = new URL(url)
  const name = (
    u.hostname === 'player.twitch.tv' ? u.searchParams.get('channel') : u.pathname.match(/^\/(\w+)\/?$/)?.[1]
  )?.toLowerCase()
  if (
    !name ||
    !/^\w{1,30}$/.test(name) ||
    /^(directory|videos|downloads|settings|subscriptions|inventory|drops|wallet|search|jobs|following|turbo|login|signup|friends|messages|creatorcamp|moderator|team|store|p|clips|collections|browse|payments|prime|products|dashboard)$/.test(
      name,
    )
  )
    return ''
  return name
}
export const enabled = (p: Prefs, channel: string) =>
  p.auto === 'all' ||
  (p.auto === 'list' &&
    p.channels
      .toLowerCase()
      .split(/[\s,]+/)
      .includes(channel))
export async function prefs(): Promise<Prefs> {
  const { settings } = (await chrome.storage.local.get('settings')) as {
    settings?: Partial<Prefs> & { mbps?: number }
  }
  const current = { ...defaults, keys: { ...defaults.keys } }
  for (const key of Object.keys(defaults) as (keyof Prefs)[]) {
    if (key !== 'keys' && settings?.[key] !== undefined) Object.assign(current, { [key]: settings[key] })
  }
  if (settings?.kbps === undefined && typeof settings?.mbps === 'number' && Number.isFinite(settings.mbps)) {
    current.kbps = Math.round(bound(settings.mbps * 1000, 1, 1000000))
  }
  for (const action of actions) current.keys[action] = settings?.keys?.[action] ?? defaults.keys[action]
  current.window = rewindSeconds(current.window)
  current.step = seekStep(Number(current.step))
  current.customWindow =
    typeof settings?.customWindow === 'boolean' ? settings.customWindow : !presets.includes(current.window)
  current.windowUnit = [1, 60, 3600].includes(Number(settings?.windowUnit))
    ? Number(settings?.windowUnit)
    : current.customWindow
      ? current.window >= 3600 && current.window % 900 === 0
        ? 3600
        : current.window % 60 === 0
          ? 60
          : 1
      : 1
  current.kbps = Number.isFinite(current.kbps) ? Math.round(bound(current.kbps, 1, 1000000)) : defaults.kbps
  return current
}
export async function request(op: string, fields: Record<string, unknown> = {}) {
  const reply = await chrome.runtime.sendMessage({ to: 'background', op, ...fields })
  if (!reply || reply.error) throw Error(reply?.error ?? 'Reload this Twitch tab to reconnect.')
  return reply.value
}
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
