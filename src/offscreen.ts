import { message, request } from './shared.ts'
import {
  budget,
  ceiling,
  checkInterval,
  fallbackBudget,
  limits,
  type Consumer,
  type Reading,
} from './memory.ts'

type Stream = Consumer & { worker: Worker; limit: number; limited: boolean }
const streams = new Set<Stream>()
let timer: number | undefined
let current = fallbackBudget
let initialized = false
let sampling = false
function distribute() {
  if (!streams.size) return
  const active = [...streams]
  const grants = limits(current, active)
  // Reduce existing limits before granting more room to another worker.
  for (const shrinking of [true, false]) {
    active.forEach((stream, i) => {
      const bytes = grants[i]
      const reducing = bytes < stream.limit
      if (stream.limit === bytes || shrinking !== reducing) return
      stream.limit = bytes
      stream.worker.postMessage({ type: 'budget', bytes })
    })
  }
}
async function sample() {
  if (sampling) return
  sampling = true
  const info: Reading | undefined = await request('memory').catch(() => undefined)
  sampling = false
  if (!streams.size) return
  let used = 0
  for (const s of streams) used += s.bytes
  current = budget(info, initialized ? current : ceiling(info), used)
  initialized = true
  distribute()
}
function attach(s: Stream) {
  streams.add(s)
  distribute()
  if (timer === undefined) {
    void sample()
    timer = window.setInterval(sample, checkInterval)
  }
}
function detach(s: Stream) {
  if (!streams.delete(s)) return
  if (!streams.size) {
    clearInterval(timer)
    timer = undefined
    initialized = false
    current = fallbackBudget
  } else distribute()
}

// Each content port owns its worker. Closing a tab immediately releases its in-memory packets.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'rewind-buffer' || !port.sender?.tab) return
  const worker = new Worker('engine.js', { type: 'module' })
  const stream: Stream = { worker, bytes: 0, editing: false, limit: -1, limited: false }
  port.onMessage.addListener((m) => {
    if (m.type === 'data' && !streams.has(stream)) attach(stream)
    if (m.type === 'edit') {
      stream.editing = m.start != null
      if (streams.has(stream)) distribute()
    }
    worker.postMessage(m, m.data instanceof ArrayBuffer ? [m.data] : [])
  })
  worker.onmessage = ({ data }) => {
    if (data.stats) {
      stream.bytes = data.stats.bytes
      stream.limited = !!data.stats.limited
    }
    try {
      port.postMessage(data)
    } catch {
      /* Port already closed. */
    }
  }
  worker.onerror = (e) => {
    try {
      port.postMessage({ issue: e.message })
    } catch {
      /* Port already closed. */
    }
  }
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError
    worker.terminate()
    detach(stream)
  })
})
const urls = new Map<string, number>()
function revoke(url: string) {
  clearTimeout(urls.get(url))
  if (urls.delete(url)) URL.revokeObjectURL(url)
}
const compatibleJobs = new Map<number, AbortController>()
chrome.runtime.onMessage.addListener((m, _sender, respond) => {
  if (m.to !== 'offscreen') return
  try {
    if (m.type === 'cancel-compatible') {
      compatibleJobs.get(m.jobId)?.abort()
      compatibleJobs.delete(m.jobId)
      respond(true)
      return
    }
    if (m.type === 'protection') {
      respond({ current: initialized ? current : undefined, limited: [...streams].some((s) => s.limited) })
      return
    }
    if (m.type === 'compress') {
      import('./audio')
        .then(({ compress }) => compress(m.blob, m.profile, m.duration))
        .then((blob) => respond({ blob }))
        .catch((e) => respond({ error: message(e) }))
      return true
    }
    if (m.type === 'compatible') {
      const controller = new AbortController()
      if (m.jobId != null) compatibleJobs.set(m.jobId, controller)
      const report = (progress: number) => {
        if (m.tabId != null && !controller.signal.aborted)
          void chrome.runtime
            .sendMessage({ to: 'background', op: 'export-progress', tabId: m.tabId, progress })
            .catch(() => {})
      }
      const segments = Array.isArray(m.segments)
        ? m.segments
        : [{ blob: m.blob, duration: m.duration }]
      import('./transcode')
        .then(({ compatible }) => compatible(segments, report, controller.signal))
        .then((result) => respond(result))
        .catch((e) => respond({ error: message(e) }))
        .finally(() => {
          if (m.jobId != null && compatibleJobs.get(m.jobId) === controller) compatibleJobs.delete(m.jobId)
        })
      return true
    }
    if (m.release) {
      revoke(m.release)
      respond(true)
      return
    }
    const url = URL.createObjectURL(m.blob)
    urls.set(
      url,
      window.setTimeout(() => revoke(url), 60 * 60 * 1000),
    )
    respond({ url })
  } catch (e) {
    respond({ error: message(e) })
  }
})
