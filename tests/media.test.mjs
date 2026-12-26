import test from 'node:test'
import assert from 'node:assert/strict'
import { Input, BufferSource, MP4, EncodedPacketSink } from 'mediabunny'
import { Ring } from '../src/media.ts'
import { defaults, filename, channelAt, enabled, ram, duration } from '../src/shared.ts'
import { sample, fragments } from './fixture.mjs'
const data = sample(),
  chunks = fragments(data)
const push = (ring, data, offset = 0) =>
  ring.ingest({ type: 'data', mode: 'Original', key: 's1', offset, data })
async function inspect(result) {
  const input = new Input({ source: new BufferSource(await result.blob.arrayBuffer()), formats: [MP4] })
  try {
    const v = await input.getPrimaryVideoTrack(),
      a = await input.getPrimaryAudioTrack()
    assert.equal(await v.getCodec(), 'avc')
    assert.equal(await a.getCodec(), 'aac')
    assert.equal((await new EncodedPacketSink(v).getFirstPacket()).type, 'key')
    assert(Math.abs((await v.computeDuration()) - result.end + result.start) < 0.1)
    assert(Math.abs((await a.computeDuration()) - (await v.computeDuration())) < 0.1)
  } finally {
    input.dispose()
  }
}
test('rolling window is time bounded, including unaligned and partial appends', async () => {
  const ring = new Ring()
  ring.seconds = 5
  for (let i = 0; i < data.length; i += 12347)
    await push(
      ring,
      data.buffer.slice(data.byteOffset + i, data.byteOffset + Math.min(data.length, i + 12347)),
    )
  const s = ring.stats()
  assert.equal(Math.round(s.end), 22)
  assert.equal(s.end - s.start, 5)
  assert(s.bytes < data.length * 0.35)
  await assert.rejects(ring.render(1, 4))
  const replay = await ring.render(17.7, 21.7)
  assert.equal(replay.start, 17.7)
  await inspect(replay)
})
test('overlapping snapshots survive pruning, cuts retain stream time rather than ad time', async () => {
  const ring = new Ring()
  for (const part of chunks.slice(0, 7)) await push(ring, part)
  const one = ring.render(1, 5.43),
    two = ring.render(2, 5.9)
  ring.cut()
  for (const part of chunks.slice(13, 17)) await push(ring, part)
  const joined = await ring.render(0, ring.stats().end)
  assert.equal(joined.gaps, 1)
  assert.equal(Math.round(joined.end), 10)
  ring.seconds = 2
  ring.prune()
  await Promise.all([one, two, joined].map(async (x) => inspect(await x)))
})
test('repeated source replacement keeps the latest 90 seconds across the default window', async () => {
  const ring = new Ring()
  for (let i = 0; i < 5; i++) {
    ring.cut(true)
    for (const part of chunks) await push(ring, part)
  }
  assert.equal(Math.round(ring.stats().end), 110)
  assert.equal(Math.round(ring.stats().start), 20)
  const result = await ring.render(50, 110)
  assert.equal(Math.round(result.end - result.start), 60)
  await inspect(result)
})
test('bad input is discarded and the next init restores parsing', async () => {
  const ring = new Ring()
  await assert.rejects(push(ring, new ArrayBuffer(24)), /MP4 box/)
  for (const part of chunks.slice(0, 4)) await push(ring, part)
  assert(ring.stats().audio)
})
test('exporting the same selection again keeps the source buffer unchanged', async () => {
  const ring = new Ring()
  for (const part of chunks.slice(0, 12)) await push(ring, part)
  const before = ring.stats()
  for (let i = 0; i < 2; i++) {
    const result = await ring.render(3.2, 7.2)
    assert.equal(result.start, 3.2)
    assert.equal(result.end, 7.2)
  }
  assert.deepEqual(ring.stats(), before)
})
test('ad detection discards unplayed lookahead, including audio', async () => {
  const ring = new Ring()
  for (const part of chunks.slice(0, 8)) await push(ring, part)
  ring.cut(false, 4.72)
  assert.equal(ring.stats().end, 4.72)
  for (const part of chunks.slice(14, 17)) await push(ring, part)
  assert.equal(ring.stats().gaps, 1)
  const result = await ring.render(0, 7.5)
  await inspect(result)
})
test('stream routing, Windows paths and presets', () => {
  assert.equal(channelAt('https://www.twitch.tv/Ab_cd?x=1'), 'ab_cd')
  assert.equal(channelAt('https://player.twitch.tv/?channel=test'), 'test')
  for (const p of ['directory', 'videos/12', 'search', 'channel/videos', 'settings'])
    assert.equal(channelAt('https://www.twitch.tv/' + p), '')
  assert(enabled(defaults, 'any'))
  assert(!enabled({ ...defaults, auto: 'manual' }, 'any'))
  assert(enabled({ ...defaults, auto: 'list', channels: 'this, ANY' }, 'any'))
  assert.equal(duration(90), '1.5 minutes')
  assert.equal(ram(90), '68 MB')
  assert.equal(ram(90, 8500), '96 MB')
  const name = filename(
    { ...defaults, filename: '{title}' },
    { channel: 'test', title: '..//AUX:|*. ' },
    Date.now(),
    '720p',
  )
  assert.equal(name, '__AUX___.mp4')
})

test('clip hides decoding preroll at sub-second handle positions', async () => {
  const ring = new Ring()
  for (const part of chunks.slice(0, 14)) await push(ring, part)
  const r = await ring.render(3.65, 9.25)
  assert.equal(r.start, 3.65)
  assert.equal(r.end, 9.25)
  await inspect(r)
})
test('editing holds the marker and selection until closed, bounded by byteLimit', async () => {
  const ring = new Ring()
  ring.seconds = 5
  for (const part of chunks.slice(0, 9)) await push(ring, part)
  ring.editingFrom = 3
  for (const part of chunks.slice(9, 12)) await push(ring, part)
  await inspect(await ring.render(3.3, 10.5))
  for (const part of chunks.slice(12)) await push(ring, part)
  assert.equal(ring.stats().start, 3)
  await inspect(await ring.render(3.3, 15))
  ring.editingFrom = undefined
  ring.prune()
  assert.equal(Math.round(ring.stats().start), 17)
})
test('replay fragments connect on a common keyframe boundary', async () => {
  const ring = new Ring()
  for (const part of chunks.slice(0, 8)) await push(ring, part)
  const first = await ring.render(0, 7, 1, 'play')
  for (const part of chunks.slice(8, 14)) await push(ring, part)
  const next = await ring.render(first.end, 12.9, first.end + 0.04, 'play')
  assert.equal(first.end, next.start)
  assert.match(first.mime, /avc1/)
  await inspect(first)
  await inspect(next)
})
test('byte pressure trims oldest keyframe groups with audio and grows back after recovery', async () => {
  const ring = new Ring()
  ring.seconds = 20
  ring.editingFrom = 0
  for (const part of chunks.slice(0, 13)) await push(ring, part)
  const full = ring.stats()
  ring.byteLimit = Math.floor(full.bytes / 2)
  ring.prune()
  const reduced = ring.stats()
  assert(reduced.limited && reduced.start > 0 && reduced.end === full.end)
  assert(reduced.bytes <= ring.byteLimit)
  await inspect(await ring.render(reduced.start, reduced.end))
  for (const part of chunks.slice(13)) {
    await push(ring, part)
    assert(ring.stats().bytes <= ring.byteLimit)
  }
  ring.editingFrom = undefined
  ring.byteLimit = data.length * 2
  ring.cut(true)
  for (const part of chunks) await push(ring, part)
  const restored = ring.stats()
  assert.equal(restored.limited, false)
  assert.equal(restored.end - restored.start, 20)
  assert.equal(ring.seconds, 20)
  assert(restored.bytes > reduced.bytes)
})
test('a group larger than its entire grant is discarded safely', async () => {
  const ring = new Ring()
  ring.byteLimit = 10
  for (const part of chunks.slice(0, 4)) await push(ring, part)
  assert(ring.stats().limited)
  assert(ring.stats().bytes <= 10)
  ring.byteLimit = data.length
  for (const part of chunks.slice(4, 10)) await push(ring, part)
  const s = ring.stats()
  assert(s.audio && s.end > s.start)
  await inspect(await ring.render(s.start, s.end))
})
