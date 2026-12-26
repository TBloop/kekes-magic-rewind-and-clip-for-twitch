import { message } from './shared.ts'

const streamBytes = new Map<chrome.runtime.Port, number>()

// Each content port owns its worker. Closing a tab immediately releases its in-memory packets.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'rewind-buffer' || !port.sender?.tab) return
  const worker = new Worker('engine.js', { type: 'module' })
  streamBytes.set(port, 0)
  port.onMessage.addListener((m) => {
    worker.postMessage(m, m.data instanceof ArrayBuffer ? [m.data] : [])
  })
  worker.onmessage = ({ data }) => {
    if (data.stats) streamBytes.set(port, data.stats.bytes || 0)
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
    streamBytes.delete(port)
    worker.terminate()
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
    if (m.type === 'usage') {
      let bytes = 0,
        tabs = 0
      for (const n of streamBytes.values()) {
        bytes += n
        if (n > 0) tabs++
      }
      respond({ bytes, tabs })
      return
    }
    if (m.type === 'cancel-compatible') {
      compatibleJobs.get(m.jobId)?.abort()
      compatibleJobs.delete(m.jobId)
      respond(true)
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
