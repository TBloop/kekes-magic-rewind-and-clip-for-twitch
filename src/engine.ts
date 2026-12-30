import { RetryVideo } from './transcode-ring.ts'
import { Ring } from './media.ts'
import { AudioStreamReader } from './mp4.ts'
import { message, rewindSeconds } from './shared.ts'

const ring = new Ring()
let queue = Promise.resolve()
const activeJobs = new Map<number, AbortController>()
const prepared = new Map<
  number,
  {
    finalize: (
      audioInput: Blob | AudioStreamReader | null,
      onProgress?: (progress: number) => void,
      isCanceled?: () => boolean,
      signal?: AbortSignal,
      preferDefault?: boolean,
    ) => Promise<Blob>
  }
>()
const send = (data: unknown) => self.postMessage(data)

function startJob(id: number) {
  const controller = new AbortController()
  activeJobs.set(id, controller)
  return controller
}

function endJob(id: number) {
  activeJobs.delete(id)
}

self.onmessage = ({ data: m }) => {
  if (m.type === 'cancel' && typeof m.id === 'number') {
    activeJobs.get(m.id)?.abort()
    activeJobs.delete(m.id)
    prepared.delete(m.id)
    return
  }
  if (m.type === 'export-release' && typeof m.jobId === 'number') {
    prepared.delete(m.jobId)
    return
  }
  if (m.type === 'export-finish' && typeof m.id === 'number' && typeof m.jobId === 'number') {
    const id = m.id
    const entry = prepared.get(m.jobId)
    const audioPort = m.audioPort instanceof MessagePort ? m.audioPort : null
    if (!entry) {
      try {
        audioPort?.close()
      } catch {
        /* Already closed. */
      }
      send({ id, error: 'Export session expired.' })
      return
    }
    const controller = startJob(id)
    const audioInput = audioPort ? new AudioStreamReader(audioPort) : (m.audioBlob ?? null)
    entry
      .finalize(
        audioInput,
        (progress) => {
          if (!controller.signal.aborted) send({ id, progress })
        },
        () => controller.signal.aborted,
        controller.signal,
        !!m.preferDefault,
      )
      .then((result) => send({ id, result }))
      .catch((e) =>
        send({
          id,
          error: message(e),
          retryVideo: e instanceof RetryVideo,
          audioFailure: audioInput instanceof AudioStreamReader && audioInput.failed,
        }),
      )
      .finally(() => {
        if (audioInput instanceof AudioStreamReader) audioInput.close()
        endJob(id)
      })
    return
  }
  const queued = m.type === 'export-prepare' ? startJob(m.id) : undefined
  queue = queue
    .then(async () => {
      if (queued?.signal.aborted) return
      if (m.type === 'cut') ring.cut(m.reset, m.at)
      if (m.type === 'window') {
        ring.seconds = rewindSeconds(m.seconds)
        ring.prune()
      }
      if (m.type === 'edit') {
        ring.editingFrom = m.start
        ring.prune()
      }
      if (m.type === 'data') await ring.ingest(m)
      if (m.type === 'render') {
        // Snapshot selection before the next append. Mux jobs can overlap.
        ring
          .render(m.from, m.to, m.anchor, m.kind)
          .then((result) => send({ id: m.id, result }))
          .catch((e) => send({ id: m.id, error: message(e) }))
      } else if (m.type === 'export-prepare') {
        const id = m.id
        const controller = queued!
        try {
          const snap = ring.prepareAudioExport(
            m.from,
            m.to,
            !!m.alignStart,
            !!m.fastMode,
            m.mode,
            !!m.hasProfile,
            controller.signal,
          )
          if (snap) {
            prepared.set(id, { finalize: snap.finalize })
            Promise.all([snap.audioSlicesPromise, snap.reencode])
              .then(([audioSlices, reencode]) => {
                if (controller.signal.aborted) {
                  prepared.delete(id)
                  send({ id, error: 'Save canceled.' })
                  return
                }
                send({
                  id,
                  result: {
                    kind: 'audio-only',
                    jobId: id,
                    audioSlices,
                    needsNormalize: snap.needsNormalize,
                    reencode,
                    meta: snap.meta,
                  },
                })
              })
              .catch((e) => {
                prepared.delete(id)
                send({ id, error: message(e) })
              })
              .finally(() => endJob(id))
          } else {
            ring
              .renderSegments(
                m.from,
                m.to,
                !!m.alignStart,
                (progress) => {
                  if (!controller.signal.aborted) send({ id, progress })
                },
                () => controller.signal.aborted,
                !!m.fastMode,
                controller.signal,
              )
              .then((segments) => send({ id, result: { kind: 'segments', segments } }))
              .catch((e) => send({ id, error: message(e) }))
              .finally(() => endJob(id))
          }
        } catch (e) {
          send({ id, error: message(e) })
          endJob(id)
        }
      } else send({ stats: ring.stats() })
    })
    .catch((e) => send({ issue: message(e) }))
}
