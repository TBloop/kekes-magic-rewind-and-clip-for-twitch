import { reports } from './export-control.ts'
import { previewExport, clearPreview, createWorkerBridge, runExportJob } from './export-job.ts'
import { message, type ExportRequest } from './shared.ts'

const streamBytes = new Map<chrome.runtime.Port, number>()
const urls = new Map<string, number>()
function revoke(url: string) {
  clearTimeout(urls.get(url))
  if (urls.delete(url)) URL.revokeObjectURL(url)
}
function registerUrl(blob: Blob) {
  const url = URL.createObjectURL(blob)
  urls.set(
    url,
    window.setTimeout(() => revoke(url), 60 * 60 * 1000),
  )
  return url
}

// Each content port owns its worker. Closing a tab immediately releases its in-memory packets.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'rewind-buffer' || !port.sender?.tab) return
  const worker = new Worker('engine.js', { type: 'module' })
  const bridge = createWorkerBridge(worker)
  const portExports = new Map<number, AbortController>()
  const post = (data: unknown) => {
    try {
      port.postMessage(data)
    } catch {
      /* Port already closed. */
    }
  }
  streamBytes.set(port, 0)
  port.onMessage.addListener((m) => {
    if (m.type === 'cut' || m.type === 'edit' || m.type === 'window') clearPreview(bridge)
    if (m.type === 'cancel-export-job') {
      portExports.get(m.id)?.abort()
      portExports.delete(m.id)
      return
    }
    if (m.type === 'export-job' || m.type === 'preview-job') {
      const id = m.id as number
      const req = m.request as ExportRequest
      const controller = new AbortController()
      portExports.set(id, controller)
      const deliver = async (blob: Blob, quality: string) => {
        if (controller.signal.aborted) throw Error('Save canceled.')
        const url = registerUrl(blob)
        const cancel = () => {
          revoke(url)
          void chrome.runtime.sendMessage({ to: 'background', op: 'cancel-download', url }).catch(() => {})
        }
        controller.signal.addEventListener('abort', cancel, { once: true })
        try {
          const reply = await chrome.runtime.sendMessage({
            to: 'background',
            op: 'download-url',
            url,
            meta: req.meta,
            recorded: req.recorded,
            quality,
            saveAs: req.saveAs,
          })
          if (!reply || reply.error) throw Error(reply?.error ?? 'Could not create download.')
          return reply.value as number
        } finally {
          controller.signal.removeEventListener('abort', cancel)
          revoke(url)
        }
      }
      const work =
        m.type === 'preview-job'
          ? previewExport(bridge, req, controller.signal)
          : runExportJob(
              bridge,
              req,
              deliver,
              (stage, progress) => {
                if (!controller.signal.aborted) post({ id, stage, progress })
              },
              controller.signal,
            )
      work
        .then((result) => post({ id, result }))
        .catch((e) => post({ id, error: message(e) }))
        .finally(() => {
          if (portExports.get(id) === controller) portExports.delete(id)
        })
      return
    }
    worker.postMessage(m, m.data instanceof ArrayBuffer ? [m.data] : [])
  })
  worker.onmessage = ({ data }) => {
    if (bridge.handleMessage(data)) return
    if (data.stats) streamBytes.set(port, data.stats.bytes || 0)
    post(data)
  }
  const shutdown = () => {
    void chrome.runtime.lastError
    for (const c of portExports.values()) c.abort()
    portExports.clear()
    clearPreview(bridge)
    bridge.abortAll()
    streamBytes.delete(port)
    worker.terminate()
  }
  worker.onerror = worker.onmessageerror = () => {
    shutdown()
    port.disconnect()
  }
  port.onDisconnect.addListener(shutdown)
})
chrome.runtime.onMessage.addListener((m, _sender, respond) => {
  if (m.to !== 'offscreen') return
  try {
    if (m.type === 'usage') {
      let bytes = 0,
        players = 0
      for (const n of streamBytes.values()) {
        bytes += n
        if (n > 0) players++
      }
      respond({ bytes, players })
      return
    }
    if (m.release) {
      revoke(m.release)
      respond(true)
      return
    }
    if (m.type === 'reports') respond(reports())
    else respond({ error: 'Unknown media request.' })
  } catch (e) {
    respond({ error: message(e) })
  }
})
