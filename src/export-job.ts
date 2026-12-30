import { stamp } from './range'
import { message, type ExportRequest, type ExportSummary, type Result } from './shared'

type PreparedAudioResult = {
  kind: 'audio-only'
  jobId: number
  audioSlices: { blob: Blob; offset: number; duration: number }[]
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
    cutEnds?: number[]
  }
}

type PreparedSegmentsResult = {
  kind: 'segments'
  segments: Result[]
}

export type PreparedExportResult = PreparedAudioResult | PreparedSegmentsResult

// Only an audio failure can be fixed by removing the optional FFZ pass.
class WorkerFailure extends Error {}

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
      if (data.error) job.reject(data.audioFailure ? Error(data.error) : new WorkerFailure(data.error))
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
    ): Promise<Blob> {
      if (audioPort) {
        return callWorker<Blob>({ type: 'export-finish', jobId, audioPort }, onProgress, signal, [audioPort])
      }
      return callWorker<Blob>({ type: 'export-finish', jobId, audioBlob }, onProgress, signal)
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
  const began = performance.now()
  const built = await buildExport(bridge, req, onProgress, signal)
  if (signal.aborted) throw Error('Save canceled.')
  const { blob, ...summary } = built
  const ready = performance.now()
  onProgress('Finalizing…', 1)
  const downloadId = await deliver(blob, summary.quality)
  console.info('[TWR] Download complete', {
    buildMs: Math.round(ready - began),
    deliveryMs: Math.round(performance.now() - ready),
    bytes: blob.size,
  })
  return { ...summary, downloadId }
}

export async function buildExport(
  bridge: WorkerBridge,
  req: RenderRequest,
  onProgress: (stage: string, progress: number) => void,
  signal: AbortSignal,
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
    const saveStage = reencode ? 'Converting video…' : 'Copying video…'
    let processed = false
    let audioWarning = ''
    let retried = false
    const check = () => {
      if (signal.aborted) throw Error('Save canceled.')
    }
    const attempt = async (applyFfz: boolean) => {
      check()
      if (!applyFfz && !needsNormalize) {
        onProgress(saveStage, 0)
        return bridge.finishAudioExport(jobId, null, (p) => onProgress(saveStage, p), signal)
      }
      const stage = reencode ? saveStage : applyFfz ? 'Applying FFZ audio…' : 'Joining audio…'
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
    try {
      try {
        blob = await attempt(wantsFfz)
        processed = wantsFfz
      } catch (e) {
        check()
        if (!wantsFfz || e instanceof WorkerFailure) throw e
        retried = true
        audioWarning = 'FFZ unavailable · saved without compression'
        console.warn('[TWR] Retrying snapshot without FFZ', message(e))
        blob = await attempt(false)
      }
    } catch (e) {
      check()
      throw Error(
        (needsNormalize && !(e instanceof WorkerFailure)
          ? 'Could not safely join this recording with changing audio formats. '
          : '') + message(e),
      )
    } finally {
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
    }
  }
  if (signal.aborted) throw Error('Save canceled.')
  return finishSegments(prepared.segments, req, onProgress, signal)
}

async function finishSegments(
  initialSegs: Result[],
  req: RenderRequest,
  onProgress: (stage: string, progress: number) => void,
  signal: AbortSignal,
): Promise<Rendered> {
  let segs = initialSegs
  const start = segs[0].start
  const end = start + segs.reduce((n, seg) => n + seg.end - seg.start, 0)
  const quality = segs.reduce((best, seg) =>
    parseInt(seg.quality) > parseInt(best.quality) ? seg : best,
  ).quality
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
    const encodeStage = segCount > 1 ? 'Stitching quality change…' : 'Saving…'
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
      )
      if (signal.aborted) throw Error('Save canceled.')
      if (compat.blob?.size) {
        outBlob = compat.blob
        reencoded = compat.encoded
        processed = compat.processed
        if (compat.audioWarning) audioWarning = compat.audioWarning
      }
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
  }
}
