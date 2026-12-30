// Track cancellation before the browser assigns an ID as well as during disk writes.
const pending = new Map<number, (state: string) => void>()
export function watchDownloads(orphan?: (id: number) => void) {
  const settle = (id: number, state: string) => {
    const resolve = pending.get(id)
    if (resolve) resolve(state)
    else orphan?.(id)
  }
  chrome.downloads.onChanged.addListener(({ id, state }) => {
    if (state?.current === 'complete' || state?.current === 'interrupted') settle(id, state.current)
  })
  chrome.downloads.onErased.addListener((id) => settle(id, 'interrupted'))
}

export async function writeDownload(
  filename: string,
  url: string,
  saveAs: boolean,
  signal?: AbortSignal,
  remember?: (id: number) => Promise<void>,
) {
  if (signal?.aborted) throw Error('Save canceled.')
  let id: number | undefined
  const cancel = () => {
    if (id !== undefined) void chrome.downloads.cancel(id).catch(() => {})
  }
  signal?.addEventListener('abort', cancel)
  try {
    const assigned = await chrome.downloads.download({ url, filename, saveAs, conflictAction: 'uniquify' })
    id = assigned
    const done = new Promise<string>((resolve) => pending.set(assigned, resolve))
    if (signal?.aborted) cancel()
    await remember?.(assigned)
    const [item] = await chrome.downloads.search({ id: assigned })
    const state = item?.state === 'in_progress' ? await done : item?.state
    if (state !== 'complete') throw Error('Save interrupted. Try again.')
    return assigned
  } catch (e) {
    if (signal?.aborted || /cancel(l)?ed/i.test(String(e))) throw Error('Save canceled.')
    throw e
  } finally {
    signal?.removeEventListener('abort', cancel)
    if (id !== undefined) pending.delete(id)
  }
}
