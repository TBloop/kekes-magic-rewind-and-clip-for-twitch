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
async function prepare() {
  if (
    (await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] }))
      .length
  )
    return
  return (opening ??= chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: [chrome.offscreen.Reason.BLOBS, chrome.offscreen.Reason.WORKERS],
      justification:
        'Keep rolling stream buffers in dedicated workers and create local replay download URLs.',
    })
    .finally(() => {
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
// Only an in-flight download needs a URL. Keep no saved clips or download history.
const pending = new Map<number, (state: string) => void>()
function settle(id: number, state: string) {
  const resolve = pending.get(id)
  if (resolve) resolve(state)
  else void finish(id) // The service worker may have restarted during export.
}
chrome.downloads.onChanged.addListener(({ id, state }) => {
  if (state?.current === 'complete' || state?.current === 'interrupted') settle(id, state.current)
})
chrome.downloads.onErased.addListener((id) => settle(id, 'interrupted'))

async function download(name: string, blob: Blob, saveAs = true) {
  await prepare()
  const { url, error } = await chrome.runtime.sendMessage({ to: 'offscreen', blob })
  if (!url) throw Error(error || 'Could not create download.')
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
    await chrome.storage.session.set({ ['export-' + id]: url })
    // An export can finish before downloads.download returns its ID.
    const [item] = await chrome.downloads.search({ id })
    const state = item?.state === 'in_progress' ? await done : item?.state
    if (state !== 'complete') throw Error('Save interrupted. Try again.')
    return id
  } catch (e) {
    if (/cancel(l)?ed/i.test(message(e))) throw Error('Save canceled.')
    throw e
  } finally {
    if (id !== undefined) {
      pending.delete(id)
      await chrome.storage.session.remove('export-' + id).catch(() => {})
    }
    await release(url)
  }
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
    case 'compress': {
      await prepare()
      const response = await chrome.runtime.sendMessage({
        to: 'offscreen',
        type: 'compress',
        blob: m.blob,
        profile: m.profile,
        duration: m.duration,
      })
      if (!response?.blob) throw Error(response?.error || 'Audio processing unavailable')
      return response.blob
    }
    case 'folder': {
      const [item] = await chrome.downloads.search({ id: m.id })
      if (!item?.exists || item.state !== 'complete' || item.byExtensionId !== chrome.runtime.id)
        throw Error('Download unavailable.')
      chrome.downloads.show(item.id)
      return
    }
    case 'compatible': {
      await prepare()
      const response = await chrome.runtime.sendMessage({
        to: 'offscreen',
        type: 'compatible',
        segments: m.segments,
        blob: m.blob,
        duration: m.duration,
        jobId: m.jobId,
        tabId: sender?.tab?.id,
      })
      if (!response?.blob) throw Error(response?.error || 'Compatible export unavailable')
      return response
    }
    case 'cancel-compatible': {
      return chrome.runtime.sendMessage({ to: 'offscreen', type: 'cancel-compatible', jobId: m.jobId }).catch(() => false)
    }
    case 'export-progress': {
      if (m.tabId != null)
        void chrome.tabs.sendMessage(m.tabId, { op: 'export-progress', progress: m.progress }).catch(() => {})
      return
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
