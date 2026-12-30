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

test('audio credit is granted once, even after an encoder retry', { timeout: 3000 }, async () => {
  const { port1, port2 } = new MessageChannel()
  const reader = new AudioStreamReader(port1, true)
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
    assert.equal(total, STREAM_BATCH_PACKETS)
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
