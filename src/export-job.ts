import type { AudioBlobSlice } from './audio.ts'
import { conversions, previews, rememberReport, type Report } from './export-control.ts'
import { stamp } from './range.ts'
import { exportQuality, message, type ExportRequest, type ExportSummary, type Result } from './shared.ts'

type PreparedAudioResult = {
  kind: 'audio-only'
  jobId: number
  audioSlices: AudioBlobSlice[]
  needsNormalize: boolean
  reencode: boolean
  meta: {
    start: number
    end: number
    quality: string
    codec?: string
    preroll?: number
    audio: boolean
    gaps: number
    segCount?: number
    sourceEnd: number
    audioChanges: number
  }
}

type PreparedSegmentsResult = {
  kind: 'segments'
  segments: Result[]
}

export type PreparedExportResult = PreparedAudioResult | PreparedSegmentsResult

// Only an audio failure can be fixed by removing the optional FFZ pass.
class WorkerFailure extends Error {}
class RetryVideo extends WorkerFailure {}

type InternalJob = {
  resolve: (v: any) => void
  reject: (e: Error) => void
  onProgress?: (progress: number) => void
}

// Routes internal export mux jobs to the tab's engine Worker using negative IDs
// so multi-GB Blobs stay inside the offscreen/background process and never cross
// extension IPC to the Twitch tab.
export function createWorkerBridge(worker: Worker) {
  let serial = 0
  const jobs = new Map<number, InternalJob>()

  function callWorker<T>(
    payload: Record<string, unknown>,
    onProgress: (progress: number) => void,
    signal: AbortSignal,
    transfer?: Transferable[],
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal.aborted) return reject(Error('Save canceled.'))
      const id = --serial
      const onAbort = () => {
        try {
          worker.postMessage({ type: 'cancel', id })
        } catch {
          /* Worker already terminated. */
        }
        const pending = jobs.get(id)
        if (pending) {
          jobs.delete(id)
          pending.reject(Error('Save canceled.'))
        }
      }
      signal.addEventListener('abort', onAbort, { once: true })
      // Only time out a stalled worker, never a Save As dialog or an active long encode.
      const timeout = () => {
        const job = jobs.get(id)
        jobs.delete(id)
        job?.reject(new WorkerFailure('No export progress for two minutes. Please retry.'))
        try {
          worker.postMessage({ type: 'cancel', id })
        } catch {
          /* terminated */
        }
      }
      let timer = setTimeout(timeout, 120000)
      const cleanup = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
      }
      jobs.set(id, {
        resolve: (value) => {
          cleanup()
          resolve(value)
        },
        reject: (err) => {
          cleanup()
          reject(err)
        },
        onProgress: (p) => {
          clearTimeout(timer)
          timer = setTimeout(timeout, 120000)
          onProgress(p)
        },
      })
      try {
        worker.postMessage({ ...payload, id }, transfer ?? [])
      } catch (e) {
        jobs.delete(id)
        cleanup()
        reject(e)
      }
    })
  }

  return {
    handleMessage(data: any): boolean {
      if (typeof data?.id !== 'number' || data.id >= 0) return false
      const job = jobs.get(data.id)
      if (!job) return true
      if (typeof data.progress === 'number') {
        job.onProgress?.(data.progress)
        return true
      }
      jobs.delete(data.id)
      if (data.error)
        job.reject(
          data.retryVideo
            ? new RetryVideo(data.error)
            : data.audioFailure
              ? Error(data.error)
              : new WorkerFailure(data.error),
        )
      else job.resolve(data.result)
      return true
    },
    prepareExport(
      from: number,
      to: number,
      alignStart: boolean,
      fastMode: boolean,
      mode: 'clip' | 'all',
      hasProfile: boolean,
      onProgress: (progress: number) => void,
      signal: AbortSignal,
    ): Promise<PreparedExportResult> {
      return callWorker<PreparedExportResult>(
        { type: 'export-prepare', from, to, alignStart, fastMode, mode, hasProfile },
        onProgress,
        signal,
      )
    },
    finishAudioExport(
      jobId: number,
      audioBlob: Blob | null,
      onProgress: (progress: number) => void,
      signal: AbortSignal,
      audioPort?: MessagePort,
      preferDefault = false,
    ): Promise<Blob> {
      if (audioPort) {
        return callWorker<Blob>(
          { type: 'export-finish', jobId, preferDefault, audioPort },
          onProgress,
          signal,
          [audioPort],
        )
      }
      return callWorker<Blob>({ type: 'export-finish', jobId, preferDefault, audioBlob }, onProgress, signal)
    },
    releaseExport(jobId: number) {
      try {
        worker.postMessage({ type: 'export-release', jobId })
      } catch {
        /* Worker already terminated. */
      }
    },
    abortAll() {
      for (const job of jobs.values()) job.reject(new WorkerFailure('Stream changed.'))
      jobs.clear()
    },
  }
}

export type WorkerBridge = ReturnType<typeof createWorkerBridge>

type RenderRequest = Pick<
  ExportRequest,
  'mode' | 'from' | 'to' | 'profile' | 'fastMode' | 'alignStart' | 'origin'
>
type Rendered = Omit<ExportSummary, 'downloadId'> & { blob: Blob }

export async function runExportJob(
  bridge: WorkerBridge,
  req: ExportRequest,
  deliver: (blob: Blob, quality: string) => Promise<number>,
  onProgress: (stage: string, progress: number) => void,
  signal: AbortSignal,
): Promise<ExportSummary> {
  let then = performance.now()
  const report: Report = {
    mode: req.mode,
    sourceSeconds: req.to - req.from,
    stages: {},
    attempts: 0,
    outcome: 'Failed',
  }
  let stage = 'Preparing…'
  const advance = (next: string, p: number) => {
    if (next !== stage) {
      const now = performance.now()
      report.stages[stage] = (report.stages[stage] ?? 0) + Math.round(now - then)
      then = now
      stage = next
    }
    if (next) onProgress(next, p)
  }
  try {
    const began = performance.now()
    const cached = previewCache.get(bridge)
    previewCache.delete(bridge)
    const reuse = cached && cached.key === previewKey(req) && req.mode === 'clip' && req.fastMode
    const built = reuse ? cached.result : await buildExport(bridge, req, advance, signal, report)
    if (reuse) Object.assign(report, cached.details, { reason: 'Reused matching preview' })
    report.outputSeconds = built.end - built.start
    report.bytes = built.size
    report.audio = !built.audio
      ? 'None'
      : built.processed
        ? 'FFZ'
        : built.audioWarning
          ? 'Without FFZ'
          : report.audioChanges
            ? 'Converted'
            : 'Copied'
    if (signal.aborted) throw Error('Save canceled.')
    const { blob, ...summary } = built
    const ready = performance.now()
    advance('Finalizing…', 0)
    const downloadId = await deliver(blob, summary.quality)
    console.info('[TWR] Download complete', {
      buildMs: Math.round(ready - began),
      deliveryMs: Math.round(performance.now() - ready),
      bytes: blob.size,
    })
    report.outcome = 'Saved'
    return { ...summary, downloadId }
  } catch (e) {
    report.outcome =
      signal.aborted || /cancel+ed/i.test(message(e))
        ? 'Canceled'
        : stage === 'Finalizing…'
          ? 'Interrupted'
          : 'Failed'
    if (report.outcome === 'Failed' && /array ?buffer allocation failed/i.test(message(e))) {
      report.reason = report.attempts
        ? 'Memory allocation failed during export'
        : 'Memory allocation failed during preparation'
    }
    throw e
  } finally {
    advance('', 0)
    rememberReport(report)
  }
}

const previewCache = new WeakMap<WorkerBridge, { key: string; result: Rendered; details: Partial<Report> }>()
function previewKey(req: RenderRequest) {
  return JSON.stringify([req.from, req.to, req.profile])
}
export function clearPreview(bridge: WorkerBridge) {
  previewCache.delete(bridge)
}
export async function previewExport(bridge: WorkerBridge, req: RenderRequest, signal: AbortSignal) {
  clearPreview(bridge)
  const release = await previews.acquire(signal, () => {})
  try {
    const details: Partial<Report> = {}
    const result = await buildExport(bridge, req, () => {}, signal, details)
    if (!signal.aborted && !result.audioWarning && result.size <= 64 * 1024 * 1024)
      previewCache.set(bridge, { key: previewKey(req), result, details })
    return result
  } finally {
    release()
  }
}

export async function buildExport(
  bridge: WorkerBridge,
  req: RenderRequest,
  onProgress: (stage: string, progress: number) => void,
  signal: AbortSignal,
  details: Partial<Report> = {},
): Promise<Rendered> {
  const muxStage = req.mode === 'all' ? 'Saving all…' : req.fastMode ? 'Saving…' : 'Preparing…'
  onProgress(muxStage, 0)

  const prepared = await bridge.prepareExport(
    req.from,
    req.to,
    req.alignStart,
    req.fastMode,
    req.mode,
    !!req.profile,
    (p) => onProgress(muxStage, p),
    signal,
  )
  if (prepared.kind === 'audio-only') {
    const { jobId, audioSlices, needsNormalize, reencode, meta } = prepared
    const duration = meta.end - meta.start
    const wantsFfz = !!req.profile && audioSlices.length > 0
    const videoChanges = (meta.segCount ?? 1) - 1
    const hevcCopy = !reencode && meta.codec === 'hevc' && req.mode === 'clip' && !req.fastMode
    Object.assign(details, {
      videoChanges,
      audioChanges: meta.audioChanges,
      sourceSeconds: meta.sourceEnd - req.from,
      route: reencode ? 'H.264 conversion' : videoChanges ? 'H.264 source switch' : 'Source copy',
      reason: videoChanges
        ? reencode
          ? 'Quality or format changed'
          : 'Fast Mode'
        : reencode
          ? 'Precise trim or codec conversion'
          : hevcCopy
            ? 'HEVC decoder unavailable'
            : 'Compatible source',
    })
    const saveStage = reencode
      ? videoChanges
        ? 'Converting quality change…'
        : 'Converting video…'
      : 'Copying video…'
    let processed = false
    let audioWarning = ''
    let retried = false
    const check = () => {
      if (signal.aborted) throw Error('Save canceled.')
    }
    const attempt = async (applyFfz: boolean, preferDefault = false) => {
      details.attempts = (details.attempts ?? 0) + 1
      const videoStage = preferDefault ? 'Retrying video…' : retried ? 'Retrying without FFZ…' : saveStage
      check()
      if (!applyFfz && !needsNormalize) {
        onProgress(videoStage, 0)
        return bridge.finishAudioExport(
          jobId,
          null,
          (p) => onProgress(videoStage, p),
          signal,
          undefined,
          preferDefault,
        )
      }
      const stage = reencode || retried ? videoStage : applyFfz ? 'Applying FFZ audio…' : 'Joining audio…'
      onProgress(stage, 0)
      const { prepareAudioStream } = await import('./audio')
      const streamer = await prepareAudioStream(
        audioSlices,
        duration,
        applyFfz ? req.profile : undefined,
        signal,
      )
      const controller = new AbortController()
      const attemptSignal = AbortSignal.any([signal, controller.signal])
      try {
        check()
        const ch = new MessageChannel()
        const video = bridge.finishAudioExport(
          jobId,
          null,
          (p) => {
            if (reencode) onProgress(stage, p)
          },
          attemptSignal,
          ch.port2,
          preferDefault,
        )
        const audio = streamer.run(
          ch.port1,
          (p) => {
            if (!reencode) onProgress(stage, Math.min(0.98, p))
          },
          attemptSignal,
        )
        try {
          const [blob] = await Promise.all([video, audio])
          return blob
        } catch (e) {
          controller.abort()
          await Promise.allSettled([video, audio])
          throw e
        }
      } finally {
        controller.abort()
        streamer.dispose()
      }
    }
    let blob: Blob
    let release: undefined | (() => void)
    try {
      if (reencode)
        release = await conversions.acquire(signal, () => onProgress('Waiting for video encoder…', 0))
      try {
        blob = await attempt(wantsFfz)
        processed = wantsFfz
      } catch (e) {
        check()
        if (e instanceof RetryVideo) {
          retried = true
          blob = await attempt(wantsFfz, true)
          processed = wantsFfz
        } else {
          if (!wantsFfz || e instanceof WorkerFailure) throw e
          retried = true
          audioWarning = 'FFZ unavailable · saved without compression'
          console.warn('[TWR] Retrying snapshot without FFZ', message(e))
          blob = await attempt(false)
        }
      }
    } catch (e) {
      check()
      throw Error(
        (needsNormalize && !(e instanceof WorkerFailure)
          ? 'Could not safely join this recording with changing audio formats. '
          : '') + message(e),
      )
    } finally {
      release?.()
      bridge.releaseExport(jobId)
    }
    check()
    if (!blob.size) throw Error('Empty recording.')
    console.info('[TWR] Render complete', {
      route: reencode ? 'worker-encode' : (meta.segCount ?? 1) > 1 ? 'avc3' : 'copy',
      runs: meta.segCount,
      duration,
      processed,
      needsNormalize,
      retried,
    })
    return {
      blob,
      start: meta.start,
      end: meta.end,
      quality: meta.quality,
      size: blob.size,
      audio: meta.audio,
      gaps: meta.gaps,
      processed,
      audioWarning,
      reencoded: reencode,
      sourceTrim: hevcCopy,
    }
  }
  if (signal.aborted) throw Error('Save canceled.')
  details.route = 'Browser conversion'
  details.reason = 'Worker codecs unavailable'
  details.attempts = 1
  details.videoChanges = prepared.segments.length - 1
  const release = await conversions.acquire(signal, () => onProgress('Waiting for video encoder…', 0))
  try {
    const result = await finishSegments(prepared.segments, req, onProgress, signal, () => {
      details.attempts = 2
    })
    if (!result.reencoded) details.route = 'Source copy'
    return result
  } finally {
    release()
  }
}

async function finishSegments(
  initialSegs: Result[],
  req: RenderRequest,
  onProgress: (stage: string, progress: number) => void,
  signal: AbortSignal,
  retry: () => void,
): Promise<Rendered> {
  let segs = initialSegs
  const start = segs[0].start
  const end = start + segs.reduce((n, seg) => n + seg.end - seg.start, 0)
  const quality = exportQuality(segs)
  const audio = segs.some((seg) => seg.audio)
  const gaps = segs.reduce((sum, seg) => sum + seg.gaps, 0)
  const codec = segs[0].codec
  const preroll = segs[0].preroll
  const segCount = segs.length
  const cutTimes = segCount > 1 ? segs.slice(0, -1).map((seg) => stamp(seg.end - (req.origin ?? start))) : []

  let outBlob = segs[0].blob
  let reencoded = false
  let processed = false
  let audioWarning = ''
  const alreadyCleanAvc = segCount === 1 && codec === 'avc' && (preroll ?? 1) < 0.04
  const shouldReencode =
    req.mode === 'all' ? segCount > 1 : segCount > 1 || (!req.fastMode && !alreadyCleanAvc)

  if (shouldReencode) {
    let encodeStage = segCount > 1 ? 'Stitching quality change…' : 'Saving…'
    console.info('[TWR] re-encoding export', {
      mode: req.mode,
      fastMode: req.fastMode,
      segCount,
      codecs: segs.map((s) => s.codec),
      qualities: segs.map((s) => s.quality),
      durations: segs.map((s) => +(s.end - s.start).toFixed(1)),
    })
    onProgress(encodeStage, 0)
    try {
      const { compatible } = await import('./transcode')
      // When FFZ is enabled, compress audio in parallel with GPU video encoding in one single pass.
      const compat = await compatible(
        segs.map((seg) => ({ blob: seg.blob, duration: seg.end - seg.start })),
        (p) => onProgress(encodeStage, p),
        signal,
        req.profile && audio ? req.profile : undefined,
        () => {
          retry()
          encodeStage = 'Retrying conversion…'
          onProgress(encodeStage, 0)
        },
      )
      if (signal.aborted) throw Error('Save canceled.')
      if (!compat.blob?.size) throw Error('Empty video conversion.')
      outBlob = compat.blob
      reencoded = compat.encoded
      processed = compat.processed
      if (compat.audioWarning) audioWarning = compat.audioWarning
    } catch (e) {
      if (signal.aborted) throw Error('Save canceled.')
      if (segCount > 1) {
        const where = cutTimes.length ? ` (at ${cutTimes.join(', ')})` : ''
        const subject = req.mode === 'all' ? 'full buffer' : 'clips'
        throw Error(`Could not stitch ${subject} across quality change${where}: ${message(e)}`)
      }
      // Fall back to the lossless remuxed clip if compatible encoding is unavailable.
    }
  }
  // Drop segment references once we have the output Blob so RAM can be reclaimed promptly.
  segs = []

  // Only run a standalone FFZ pass if compatible() didn't already apply it (e.g. lossless fallback).
  if (req.profile && audio && !processed && !audioWarning) {
    const ffzStage = 'Applying FFZ audio…'
    onProgress(ffzStage, 0)
    try {
      const { compress } = await import('./audio')
      const compressed = await compress(
        outBlob,
        req.profile,
        end - start,
        (p) => onProgress(ffzStage, p),
        signal,
      )
      if (signal.aborted) throw Error('Save canceled.')
      if (!compressed?.size) throw Error('Empty audio export')
      outBlob = compressed
      processed = true
    } catch {
      if (signal.aborted) throw Error('Save canceled.')
      audioWarning = 'FFZ processing unavailable · original audio'
    }
  }

  if (signal.aborted) throw Error('Save canceled.')
  const outSize = outBlob.size
  return {
    blob: outBlob,
    start,
    end,
    quality,
    size: outSize,
    audio,
    gaps,
    processed,
    audioWarning,
    reencoded,
    sourceTrim: shouldReencode && !reencoded,
  }
}
