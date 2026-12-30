import { writeDownload, watchDownloads } from './download'
import { defaults, filename, message, prefs, type Status } from './shared'

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'popup-window') return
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
})

async function readMemory() {
  try {
    return await chrome.system.memory.getInfo()
  } catch {
    return undefined
  }
}

let opening: Promise<void> | undefined
function prepare() {
  // A new context can be visible before its listener is ready. All simultaneous
  // connections must wait for the same document creation, including the lookup.
  return (opening ??= (async () => {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    })
    if (contexts.length) return
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: [chrome.offscreen.Reason.BLOBS, chrome.offscreen.Reason.WORKERS],
      justification:
        'Keep rolling stream buffers in dedicated workers and create local replay download URLs.',
    })
  })().finally(() => {
    opening = undefined
  }))
}
async function release(url: string) {
  await chrome.runtime.sendMessage({ to: 'offscreen', release: url }).catch(() => {})
}
async function finish(id: number) {
  const key = 'export-' + id
  const url = (await chrome.storage.session.get(key))[key]
  if (typeof url === 'string') {
    await release(url)
    await chrome.storage.session.remove(key)
  }
}
watchDownloads((id) => void finish(id))
const deliveries = new Map<string, AbortController>()
async function downloadUrl(name: string, url: string, saveAs = true, signal?: AbortSignal) {
  let key: string | undefined
  try {
    return await writeDownload(name, url, saveAs, signal, async (id) => {
      key = 'export-' + id
      await chrome.storage.session.set({ [key]: url })
    })
  } finally {
    if (key) await chrome.storage.session.remove(key).catch(() => {})
    await release(url)
  }
}
async function download(name: string, blob: Blob, saveAs = true) {
  await prepare()
  const { url, error } = await chrome.runtime.sendMessage({ to: 'offscreen', blob })
  if (!url) throw Error(error || 'Could not create download.')
  return downloadUrl(name, url, saveAs)
}

async function streams() {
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
    case 'memory':
      return readMemory()
    case 'usage': {
      const hasOffscreen =
        (
          await chrome.runtime.getContexts({
            contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
          })
        ).length > 0
      if (!hasOffscreen) return { bytes: 0, tabs: 0 }
      return (
        (await chrome.runtime.sendMessage({ to: 'offscreen', type: 'usage' }).catch(() => undefined)) ?? {
          bytes: 0,
          tabs: 0,
        }
      )
    }
    case 'prepare':
      return prepare()
    case 'streams':
      return streams()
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
    case 'cancel-download':
      deliveries.get(m.url)?.abort()
      return
    case 'download-url': {
      const { meta, recorded, quality, url, saveAs = true } = m
      if (typeof url !== 'string' || !url.startsWith('blob:')) throw Error('Could not create download.')
      const controller = new AbortController()
      deliveries.set(url, controller)
      try {
        return await downloadUrl(
          filename(await prefs(), meta, recorded, quality),
          url,
          saveAs !== false,
          controller.signal,
        )
      } finally {
        deliveries.delete(url)
      }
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
