import { defaults, filename, message, prefs, type Status } from './shared.ts'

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
      port.postMessage({ issue: e.message || 'Buffer worker error' })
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

// Only an in-flight download needs a URL. Keep no saved clips or download history.
const pending = new Map<number, (state: string) => void>()
function settle(id: number, state: string) {
  const resolve = pending.get(id)
  if (resolve) resolve(state)
}
chrome.downloads.onChanged.addListener(({ id, state }) => {
  if (state?.current === 'complete' || state?.current === 'interrupted') settle(id, state.current)
})
chrome.downloads.onErased.addListener((id) => settle(id, 'interrupted'))

async function download(name: string, blob: Blob, saveAs = true) {
  const url = URL.createObjectURL(blob)
  urls.set(
    url,
    window.setTimeout(() => revoke(url), 60 * 60 * 1000),
  )
  let id: number | undefined
  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename: name,
      conflictAction: 'uniquify',
      saveAs,
    })
    id = downloadId
    const done = new Promise<string>((resolve) => pending.set(downloadId, resolve))
    // An export can finish before downloads.download returns its ID.
    const [item] = await chrome.downloads.search({ id })
    const state = item?.state === 'in_progress' ? await done : item?.state
    if (state !== 'complete') throw Error('Save interrupted. Try again.')
    return id
  } catch (e) {
    if (/cancel(l)?ed/i.test(message(e))) throw Error('Save canceled.')
    throw e
  } finally {
    if (id !== undefined) pending.delete(id)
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

const compatibleJobs = new Map<number, AbortController>()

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
    case 'compress': {
      const { compress } = await import('./audio')
      const blob = await compress(m.blob, m.profile, m.duration)
      if (!blob?.size) throw Error('Audio processing unavailable')
      return blob
    }
    case 'folder': {
      const [item] = await chrome.downloads.search({ id: m.id })
      if (!item?.exists || item.state !== 'complete' || item.byExtensionId !== chrome.runtime.id)
        throw Error('Download unavailable.')
      chrome.downloads.show(item.id)
      return
    }
    case 'compatible': {
      const controller = new AbortController()
      if (m.jobId != null) compatibleJobs.set(m.jobId, controller)
      const tabId = sender?.tab?.id
      const report = (progress: number) => {
        if (tabId != null && !controller.signal.aborted)
          void chrome.tabs.sendMessage(tabId, { op: 'export-progress', progress }).catch(() => {})
      }
      const segments = Array.isArray(m.segments)
        ? m.segments
        : [{ blob: m.blob, duration: m.duration }]
      try {
        const { compatible } = await import('./transcode')
        const result = await compatible(segments, report, controller.signal)
        if (!result?.blob) throw Error('Compatible export unavailable')
        return result
      } finally {
        if (m.jobId != null && compatibleJobs.get(m.jobId) === controller) compatibleJobs.delete(m.jobId)
      }
    }
    case 'cancel-compatible': {
      compatibleJobs.get(m.jobId)?.abort()
      compatibleJobs.delete(m.jobId)
      return true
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
