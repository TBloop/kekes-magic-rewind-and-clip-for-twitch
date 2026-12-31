import test from 'node:test'
import assert from 'node:assert/strict'
import { AudioStreamReader, STREAM_BATCH_PACKETS } from '../src/mp4.ts'
import { watchDownloads, writeDownload } from '../src/download.ts'

test('a missing batch cannot produce a successful audio track', async () => {
  const { port1, port2 } = new MessageChannel()
  const reader = new AudioStreamReader(port1)
  try {
    port2.postMessage({
      type: 'batch',
      packets: [{ data: new ArrayBuffer(8), type: 'key', timestamp: 0, duration: 0.02 }],
    })
    port2.postMessage({ type: 'end', count: 2 })
    await assert.rejects(async () => {
      for await (const _ of reader.packets()) {
        /* drain */
      }
    }, /Incomplete audio/)
  } finally {
    reader.close()
    port2.close()
  }
})

test('audio credit is granted once and consumed packets are released', { timeout: 3000 }, async () => {
  const { port1, port2 } = new MessageChannel()
  const reader = new AudioStreamReader(port1)
  try {
    const acks = []
    const acknowledged = new Promise((resolve) => {
      port2.onmessage = ({ data }) => {
        acks.push(data.consumed)
        resolve()
      }
    })
    const packet = { data: new ArrayBuffer(8), type: 'key', timestamp: 0, duration: 0.02 }
    port2.postMessage({ type: 'batch', packets: Array(STREAM_BATCH_PACKETS).fill(packet) })
    let count = 0
    for await (const _ of reader.packets()) if (++count === STREAM_BATCH_PACKETS) break
    // The sender marks end only once the first pass has consumed its batch.
    await acknowledged
    port2.postMessage({ type: 'end', count: STREAM_BATCH_PACKETS })
    let total = 0
    for await (const _ of reader.packets()) total++
    assert.equal(total, 0)
    assert.deepEqual(acks, [STREAM_BATCH_PACKETS])
  } finally {
    reader.close()
    port2.close()
  }
})

test('late download IDs are canceled but a completed file still counts as saved', async (t) => {
  const controller = new AbortController()
  const canceled = []
  let changed
  const original = globalThis.chrome
  t.after(() => {
    if (original) globalThis.chrome = original
    else delete globalThis.chrome
  })
  globalThis.chrome = {
    downloads: {
      onChanged: {
        addListener: (cb) => {
          changed = cb
        },
      },
      onErased: { addListener: () => {} },
      async download() {
        controller.abort()
        return 42
      },
      async cancel(id) {
        canceled.push(id)
        changed({ id, state: { current: 'interrupted' } })
      },
      async search() {
        return [{ state: 'in_progress' }]
      },
    },
  }
  watchDownloads()
  await assert.rejects(writeDownload('one.mp4', 'blob:one', false, controller.signal), /Save canceled/)
  assert.deepEqual(canceled, [42])
  const late = new AbortController()
  chrome.downloads.download = async () => {
    late.abort()
    return 43
  }
  chrome.downloads.cancel = async () => {}
  chrome.downloads.search = async () => [{ state: 'complete' }]
  assert.equal(await writeDownload('two.mp4', 'blob:two', false, late.signal), 43)
})

import { WorkQueue, reports } from '../src/export-control.ts'
import { runExportJob, previewExport, clearPreview } from '../src/export-job.ts'

test('conversion queue skips canceled requests and preserves order', async () => {
  const queue = new WorkQueue()
  const hold = new AbortController(),
    abort = new AbortController()
  let queued = 0
  const wait = () => queued++
  const release = await queue.acquire(hold.signal, wait)
  const canceled = queue.acquire(abort.signal, wait)
  const next = queue.acquire(hold.signal, wait)
  assert.equal(queued, 2)
  abort.abort()
  await assert.rejects(canceled, /canceled/)
  release()
  release()
  ;(await next)()
})

function fakeBridge(reencode = true) {
  const calls = []
  return {
    calls,
    async prepareExport() {
      calls.push('prepare')
      return {
        kind: 'audio-only',
        jobId: 1,
        audioSlices: [],
        needsNormalize: false,
        reencode,
        meta: {
          start: 0,
          end: 5,
          sourceEnd: 5,
          quality: '360p',
          audio: false,
          gaps: 0,
          segCount: reencode ? 2 : 1,
          audioChanges: 0,
        },
      }
    },
    async finishAudioExport() {
      calls.push('finish')
      return new Blob(['media'])
    },
    releaseExport() {
      calls.push('release')
    },
  }
}
const req = { mode: 'all', from: 0, to: 5, fastMode: false, alignStart: true }
const run = (bridge, signal, deliver = async () => 1) => runExportJob(bridge, req, deliver, () => {}, signal)

test('Save All records an allocation failure before the first pass without keeping raw errors', async () => {
  const bridge = fakeBridge()
  bridge.prepareExport = async () => { throw Error('Array buffer allocation failed · private detail') }
  await assert.rejects(run(bridge, new AbortController().signal), /allocation failed/)
  const report = reports()[0]
  assert.equal(report.outcome, 'Failed')
  assert.equal(report.attempts, 0)
  assert.equal(report.reason, 'Memory allocation failed during preparation')
  assert(!JSON.stringify(report).includes('private detail'))
})

test('a queued conversion releases its snapshot on cancel and a copy bypasses it', async () => {
  const first = fakeBridge(),
    second = fakeBridge(),
    third = fakeBridge(false)
  const a = new AbortController(),
    b = new AbortController()
  let finish
  first.finishAudioExport = () =>
    new Promise((resolve) => {
      finish = () => resolve(new Blob(['data']))
    })
  const active = run(first, a.signal)
  const pending = run(second, b.signal)
  const copied = await run(third, a.signal)
  assert.equal(copied.downloadId, 1)
  assert.deepEqual(second.calls, ['prepare'])
  b.abort()
  await assert.rejects(pending, /canceled/)
  assert.deepEqual(second.calls, ['prepare', 'release'])
  finish()
  await active
})

test('a preview is reused only for the matching fast trim and never for Normal', async () => {
  const bridge = fakeBridge(false),
    signal = new AbortController().signal
  const clip = { ...req, mode: 'clip', alignStart: false, fastMode: true }
  await previewExport(bridge, clip, signal)
  await runExportJob(
    bridge,
    clip,
    async () => 3,
    () => {},
    signal,
  )
  assert.equal(bridge.calls.length, 3)
  assert.match(reports()[0].reason, /preview/)
  await previewExport(bridge, clip, signal)
  await runExportJob(
    bridge,
    { ...clip, fastMode: false },
    async () => 3,
    () => {},
    signal,
  )
  assert.equal(bridge.calls.length, 9)
  await previewExport(bridge, clip, signal)
  clearPreview(bridge)
  await runExportJob(
    bridge,
    clip,
    async () => 3,
    () => {},
    signal,
  )
  assert.equal(bridge.calls.length, 15)
  assert.equal(reports().length, 5)
})

test('separate streams retry once from the frozen selection, never after cancellation', async () => {
  const { createWorkerBridge } = await import('../src/export-job.ts')
  const controller = new AbortController(),
    attempts = []
  const info = await fakeBridge().prepareExport()
  let released = 0
  const bridge = createWorkerBridge({
    postMessage(m) {
      if (m.type === 'export-release') {
        released++
        return
      }
      if (m.type === 'export-prepare') return bridge.handleMessage({ id: m.id, result: info })
      attempts.push(m.preferDefault)
      bridge.handleMessage({ id: m.id, error: 'encoder rejected frame', retryVideo: true })
    },
  })
  await assert.rejects(run(bridge, controller.signal), /encoder rejected/)
  assert.deepEqual(attempts, [false, true])
  assert.equal(released, 1)
  assert.equal(reports()[0].outcome, 'Failed')
})

test('a source-only HEVC trim tells the viewer about possible leading frames', async () => {
  const bridge = fakeBridge(false)
  const info = await bridge.prepareExport()
  info.meta.codec = 'hevc'
  bridge.prepareExport = async () => info
  const summary = await runExportJob(
    bridge,
    { ...req, mode: 'clip', alignStart: false },
    async () => 1,
    () => {},
    new AbortController().signal,
  )
  assert.equal(summary.reencoded, false)
  assert.equal(summary.sourceTrim, true)
  assert.equal(reports()[0].reason, 'HEVC decoder unavailable')
})

test('partial audio decoding cannot turn captured audio into silent padding', async (t) => {
  const { decodeAudioSlices, AudioCoverage } = await import('../src/audio.ts')
  const { Input, BufferSource, MP4, AudioSampleSink } = await import('mediabunny')
  const { Ring } = await import('../src/media.ts')
  const { sample, fragments } = await import('./fixture.mjs')
  const ring = new Ring()
  for (const data of fragments(sample()).slice(0, 8))
    await ring.ingest({ type: 'data', mode: 'Original', key: 's1', offset: 0, data })
  const job = ring.prepareAudioExport(0, 6, true, false, 'all', true)
  const [slice] = await job.audioSlicesPromise
  assert.equal(slice.coverage.length, 1)
  assert(slice.coverage[0][1] > 5.95)
  const input = new Input({ source: new BufferSource(await slice.blob.arrayBuffer()), formats: [MP4] })
  t.after(() => input.dispose())
  const track = await input.getPrimaryAudioTrack()
  let stop = 1
  t.mock.method(AudioSampleSink.prototype, 'samples', async function* () {
    for (let i = 0; i < stop * 50; i++) {
      const timestamp = i / 50
      if (timestamp >= 2 && timestamp < 4) continue
      yield {
        numberOfChannels: 1,
        timestamp,
        sampleRate: 48000,
        numberOfFrames: 960,
        copyTo(v) {
          v.fill(0.3)
        },
        close() {},
      }
    }
  })
  const run = (coverage) =>
    decodeAudioSlices([{ ...slice, track, coverage }], 48000, 288000, 48000, async () => {})
  await assert.rejects(run(slice.coverage), /lost part/)
  stop = 6
  await assert.rejects(run(slice.coverage), /lost part/)
  // A gap present before conversion should remain a gap.
  await run([
    [0, 2],
    [4, 6],
  ])
  const output = new AudioCoverage([[0, 6]])
  output.add(-0.02, 3)
  output.add(3.01, 2.97)
  output.verify()
  const short = new AudioCoverage([[0, 6]])
  short.add(0, 2)
  assert.throws(() => short.verify(), /lost part/)
})
