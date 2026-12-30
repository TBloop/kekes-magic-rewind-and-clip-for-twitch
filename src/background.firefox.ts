import { writeDownload, watchDownloads } from './download'
import { buildExport, createWorkerBridge, runExportJob } from './export-job.ts'
import { defaults, filename, message, prefs, type ExportRequest, type Status } from './shared.ts'

const streamBytes = new Map<chrome.runtime.Port, number>()

// Firefox MV3 runs background scripts in an event page with full DOM access
// (Workers, Blob URLs, OfflineAudioContext, WebCodecs), replacing Chrome's
// service worker + offscreen document split. Active rewind-buffer ports keep
// the event page alive while streams are recording.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'popup-window') {
    let emptyCustom = false
    port.onMessage.addListener((m) => {
      if (typeof m?.emptyCustom === 'boolean') emptyCustom = m.emptyCustom
    })
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError
      if (!emptyCustom) return
      void prefs().then((current) => {
        current.window = defaults.window
        current.customWindow = false
        return chrome.storage.local.set({ settings: current })
      })
    })
    return
  }
  if (port.name !== 'rewind-buffer' || !port.sender?.tab) return
  const worker = new Worker(chrome.runtime.getURL('engine.js'), { type: 'module' })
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
      const deliver = async (blob: Blob, quality: string) =>
        download(
          filename(await prefs(), req.meta, req.recorded, quality),
          blob,
          req.saveAs !== false,
          controller.signal,
        )
      const work =
        m.type === 'preview-job'
          ? buildExport(bridge, req, () => {}, controller.signal)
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

const urls = new Map<string, number>()
function revoke(url: string) {
  clearTimeout(urls.get(url))
  if (urls.delete(url)) URL.revokeObjectURL(url)
}

watchDownloads()
async function download(name: string, blob: Blob, saveAs = true, signal?: AbortSignal) {
  const url = URL.createObjectURL(blob)
  urls.set(
    url,
    window.setTimeout(() => revoke(url), 60 * 60 * 1000),
  )
  const cancel = () => revoke(url)
  signal?.addEventListener('abort', cancel)
  try {
    return await writeDownload(name, url, saveAs, signal)
  } finally {
    signal?.removeEventListener('abort', cancel)
    revoke(url)
  }
}

async function listStreams() {
  const tabs = await chrome.tabs.query({ url: chrome.runtime.getManifest().host_permissions })
  const targets = await Promise.all(
    tabs.map(async (tab) => {
      try {
        const status: Status = await chrome.tabs.sendMessage(tab.id!, { op: 'status' })
        if (!status?.channel) return
        return { id: tab.id!, status, access: tab.lastAccessed ?? 0 }
      } catch {
        return
      }
    }),
  )
  return targets.filter((t) => !!t).sort((a, b) => b.access - a.access)
}

async function handle(m: any, sender?: chrome.runtime.MessageSender): Promise<unknown> {
  switch (m.op) {
    case 'prepare':
      return undefined
    case 'usage': {
      let bytes = 0,
        tabs = 0
      for (const n of streamBytes.values()) {
        bytes += n
        if (n > 0) tabs++
      }
      return { bytes, tabs }
    }
    case 'streams':
      return listStreams()
    case 'folder': {
      const [item] = await chrome.downloads.search({ id: m.id })
      if (!item?.exists || item.state !== 'complete' || item.byExtensionId !== chrome.runtime.id)
        throw Error('Download unavailable.')
      chrome.downloads.show(item.id)
      return
    }
    case 'relay-action': {
      const tabId = sender?.tab?.id
      if (tabId == null) return
      const selected: Status | undefined = await chrome.tabs
        .sendMessage(tabId, { op: 'status' })
        .catch(() => undefined)
      if (!selected?.target) return
      return chrome.tabs
        .sendMessage(tabId, { op: 'action', target: selected.target, command: m.command })
        .catch(() => undefined)
    }
    case 'export': {
      const { meta, recorded, quality, blob, saveAs = true } = m
      if (!(blob instanceof Blob) || !blob.size) throw Error('Empty recording. Check your browser version.')
      return download(filename(await prefs(), meta, recorded, quality), blob, saveAs !== false)
    }
    default:
      throw Error('Unknown replay request.')
  }
}

chrome.runtime.onMessage.addListener((m, sender, respond) => {
  if (m.to !== 'background') return
  handle(m, sender)
    .then((value) => respond({ value }))
    .catch((e) => respond({ error: message(e) }))
  return true
})
