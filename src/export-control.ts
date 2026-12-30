// Shared by every recording in the offscreen document or Firefox background page.
// A permit covers conversion only. Waiting never blocks ingest, a copy or a file dialog.
export class WorkQueue {
  private busy = false
  private waiting = new Set<() => void>()
  acquire(signal: AbortSignal, queued: () => void): Promise<() => void> {
    if (signal.aborted) return Promise.reject(Error('Save canceled.'))
    if (this.busy) queued()
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.waiting.delete(start)
        reject(Error('Save canceled.'))
      }
      const start = () => {
        signal.removeEventListener('abort', cancel)
        this.waiting.delete(start)
        this.busy = true
        let released = false
        resolve(() => {
          if (released) return
          released = true
          this.busy = false
          this.waiting.values().next().value?.()
        })
      }
      if (signal.aborted) return cancel()
      if (!this.busy) start()
      else {
        this.waiting.add(start)
        signal.addEventListener('abort', cancel, { once: true })
      }
    })
  }
}

export const conversions = new WorkQueue()
export const previews = new WorkQueue()

export type Report = {
  mode: 'clip' | 'all'
  sourceSeconds: number
  outputSeconds?: number
  videoChanges?: number
  audioChanges?: number
  route?: string
  reason?: string
  audio?: string
  attempts: number
  bytes?: number
  stages: Record<string, number>
  outcome: 'Saved' | 'Canceled' | 'Failed' | 'Interrupted'
}

// No media, stream identity, raw exceptions, filenames, URLs or persistent storage.
const recent: Report[] = []
export function rememberReport(report: Report) {
  recent.unshift(report)
  if (recent.length > 5) recent.pop()
}
export function reports() {
  return recent.slice()
}
