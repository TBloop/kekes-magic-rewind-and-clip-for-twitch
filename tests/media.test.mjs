import test from 'node:test'
import assert from 'node:assert/strict'
import { Input, BufferSource, MP4, EncodedPacketSink } from 'mediabunny'
import { Ring } from '../src/media.ts'
import { defaults, filename, channelAt, enabled, ram, duration, hms, clock, presets } from '../src/shared.ts'
import { sample, sampleLow, fragments } from './fixture.mjs'
const data = sample(),
  chunks = fragments(data),
  lowChunks = fragments(sampleLow())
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
test('large-window storage keeps exact packet bytes and timing through replay and Save All', async () => {
  const original = globalThis.EncodedVideoChunk
  const ring = new Ring()
  // Cross the threshold with a small fixture, without allocating a large buffer in CI.
  Object.defineProperty(ring, 'storedBytes', { value: 256 * 1024 * 1024 })
  const normal = new Ring()
  for (const part of chunks) await push(normal, part)
  let copies = 0
  try {
    globalThis.EncodedVideoChunk = class {
      constructor({ data, type }) {
        this.bytes = new Uint8Array(data)
        this.byteLength = data.byteLength
        this.type = type
      }
      copyTo(out) {
        copies++
        out.set(this.bytes)
      }
    }
    for (const part of chunks) await push(ring, part)
    assert.equal(copies, 0)
    const originalFrame = normal.groups[3].video[1].packet
    const frame = ring.groups[3].video[1].packet.clone()
    assert.deepEqual(frame.data, originalFrame.data)
    for (const key of ['timestamp', 'duration', 'sequenceNumber', 'type'])
      assert.equal(frame[key], originalFrame[key])
    assert.equal(copies, 1)
    const audio = ring.sounds[0].packet
    assert.equal(audio.data.buffer.byteLength, audio.byteLength)
    await inspect(await ring.render(3, 14))
    const end = ring.stats().end
    const job = ring.prepareAudioExport(0, end, true, false, 'all', false)
    await inspect({ blob: await job.finalize(null), start: 0, end })
  } finally {
    if (original === undefined) delete globalThis.EncodedVideoChunk
    else globalThis.EncodedVideoChunk = original
  }
})

test('replay and FFZ Save All preparation survive a refused large ArrayBuffer', async () => {
  const ring = new Ring()
  ring.seconds = 300
  for (let i = 0; i < 6; i++) {
    ring.cut(true)
    for (const part of chunks) await push(ring, part)
  }
  const end = ring.stats().end
  const original = globalThis.Uint8Array
  const denied = []
  try {
    globalThis.Uint8Array = new Proxy(original, {
      construct(target, args) {
        if (typeof args[0] === 'number' && args[0] > 1024 * 1024) {
          denied.push(args[0])
          throw new RangeError('Array buffer allocation failed')
        }
        return Reflect.construct(target, args)
      },
    })
    const play = await ring.render(4, 16, 10, 'play')
    assert(play.blob.size > 1024 * 1024)
    assert.equal(denied.length, 0)
    const job = ring.prepareAudioExport(0, end, true, false, 'all', true)
    const slices = await job.audioSlicesPromise
    assert(slices.length)
    const saved = await job.finalize(null)
    assert(denied.includes(16 * 1024 * 1024))
    globalThis.Uint8Array = original
    await inspect({ blob: saved, start: 0, end })
  } finally {
    globalThis.Uint8Array = original
  }
})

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
  assert.deepEqual(presets, [15, 30, 60, 120, 300, 600, 1800, 3600, 7200])
  assert.equal(duration(15), '15 sec')
  assert.equal(duration(60), '1 minute')
  assert.equal(duration(120), '2 minutes')
  assert.equal(duration(3600), '1 hour')
  assert.equal(duration(7200), '2 hours')
  assert.equal(clock(90), '01:30')
  assert.equal(clock(3665), '1:01:05')
  assert.equal(clock(7200), '2:00:00')
  assert.equal(ram(90), '68 MB')
  assert.equal(ram(7200), '5.40 GB')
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
test('editing holds the marker and selection until closed', async () => {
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
test('hms formatting and keyframe-aligned full buffer render have zero preroll', async () => {
  assert.equal(hms(0), '00s')
  assert.equal(hms(5.999999999999999), '06s')
  assert.equal(hms(45.9), '45s')
  assert.equal(hms(90), '01m 30s')
  assert.equal(hms(3600), '01h 00m 00s')
  assert.equal(hms(4984), '01h 23m 04s')
  const ring = new Ring()
  ring.seconds = 5
  for (const part of chunks.slice(0, 12)) await push(ring, part)
  const s = ring.stats()
  const segs = await ring.renderSegments(s.start, s.end, true)
  assert.equal(segs.length, 1)
  assert.equal(segs[0].codec, 'avc')
  assert((segs[0].preroll ?? 1) < 0.04, 'Aligned full buffer should report zero preroll')
  const input = new Input({ source: new BufferSource(await segs[0].blob.arrayBuffer()), formats: [MP4] })
  try {
    const v = await input.getPrimaryVideoTrack()
    const first = await new EncodedPacketSink(v).getFirstPacket()
    assert.equal(first.type, 'key')
    assert(Math.abs(first.timestamp) < 0.001, 'Aligned full buffer should start on keyframe at 0s')
  } finally {
    input.dispose()
  }
})
test('non-fastStart chunk-coalesced MP4 output is valid and readable', async () => {
  const { mp4Output } = await import('../src/mp4.ts')
  const { EncodedVideoPacketSource, EncodedAudioPacketSource } = await import('mediabunny')
  const srcInput = new Input({ source: new BufferSource(data), formats: [MP4] })
  try {
    const v = await srcInput.getPrimaryVideoTrack()
    const a = await srcInput.getPrimaryAudioTrack()
    const vCodec = await v.getCodec(),
      vCfg = await v.getDecoderConfig()
    const aCodec = await a.getCodec(),
      aCfg = await a.getDecoderConfig()
    const { output, finish } = mp4Output(false, false)
    const pic = new EncodedVideoPacketSource(vCodec)
    const snd = new EncodedAudioPacketSource(aCodec)
    output.addVideoTrack(pic)
    output.addAudioTrack(snd)
    await output.start()
    let vf = true
    for await (const p of new EncodedPacketSink(v).packets()) {
      await pic.add(p, vf ? { decoderConfig: vCfg } : undefined)
      vf = false
    }
    let af = true
    for await (const p of new EncodedPacketSink(a).packets()) {
      await snd.add(p, af ? { decoderConfig: aCfg } : undefined)
      af = false
    }
    const blob = await finish()
    assert(blob.size > 10000)
    await inspect({ blob, start: 0, end: await v.computeDuration() })
  } finally {
    srcInput.dispose()
  }
})
test('overlapping lower-res duplicate segments are dropped instead of creating fake quality breaks or loops', async () => {
  const ring = new Ring()
  // chunks[0] is init (ftyp+moov), chunks[1..] are 1-second fragments (640x360 vs 320x180)
  for (let i = 1; i <= 6; i++) {
    await push(ring, chunks[0])
    await push(ring, chunks[i])
    // Overlapping low-res duplicate at the exact same rawTime (reproduces ad-blocker / MSE overwrite bug)
    await push(ring, lowChunks[0])
    await push(ring, lowChunks[i])
  }
  const s = ring.stats()
  assert.deepEqual(s.qualityChanges, [])
  assert.equal(s.gaps, 0)
  assert.equal(s.quality, '360p30')
  assert(Math.abs(s.end - 6) < 0.2, 'Duration should stay ~6s, not double to ~12s: ' + s.end)
  const segs = await ring.renderSegments(0, s.end, true)
  assert.equal(segs.length, 1)
  await inspect(segs[0])
})
test('overlapping higher-res upgrade replaces lower-res segment in-place without repeating time', async () => {
  const ring = new Ring()
  await push(ring, chunks[0])
  await push(ring, chunks[1])
  await push(ring, chunks[2])
  // Low-res arrives first for [2..4], then high-res overwrites [2..4] in-place
  await push(ring, lowChunks[0])
  await push(ring, lowChunks[3])
  await push(ring, lowChunks[4])
  await push(ring, chunks[0])
  await push(ring, chunks[3])
  await push(ring, chunks[4])
  const s = ring.stats()
  assert.deepEqual(s.qualityChanges, [])
  assert.equal(s.gaps, 0)
  assert.equal(s.quality, '360p30')
  assert(Math.abs(s.end - 4) < 0.2, 'Duration should stay ~4s after in-place upgrade: ' + s.end)
  const segs = await ring.renderSegments(0, s.end, true)
  assert.equal(segs.length, 1)
  await inspect(segs[0])
})
test('a backup racing the primary on a second buffer never duplicates gameplay or creates cuts', async () => {
  for (const order of ['primary first', 'backup first', 'alternating']) {
    const ring = new Ring()
    ring.seconds = 120
    const backup = (data, offset = 0) =>
      ring.ingest({ type: 'data', mode: 'Original', key: 'backup', offset, data })
    await push(ring, chunks[0])
    await backup(lowChunks[0])
    await push(ring, chunks[1])
    for (let i = 1; i <= 92; i++) {
      const first = order === 'backup first' || (order === 'alternating' && i % 2)
      if (first) await backup(lowChunks[2], i - 1)
      await push(ring, chunks[2], i - 1)
      if (!first) await backup(lowChunks[2], i - 1)
    }
    const s = ring.stats()
    assert.equal(Math.round(s.end), 93, order)
    assert.equal(s.gaps, 0)
    assert.deepEqual(s.qualityChanges, [])
    assert.equal(s.quality, '360p30')
    const job = ring.prepareAudioExport(0, s.end, true, false, 'all', false)
    assert.equal(await job.reencode, false)
    await inspect({ ...job.meta, blob: await job.finalize(null) })
  }
})

test('a video-only upgrade keeps the independent audio buffer intact', async () => {
  const { execFileSync } = await import('node:child_process')
  const split = (input, track) =>
    fragments(
      execFileSync(
        'ffmpeg',
        [
          '-v',
          'error',
          '-i',
          'pipe:0',
          '-map',
          '0:' + track,
          '-c',
          'copy',
          '-movflags',
          '+frag_keyframe+empty_moov+default_base_moof',
          '-f',
          'mp4',
          'pipe:1',
        ],
        { input, maxBuffer: 4 * 1024 * 1024 },
      ),
    )
  const ring = new Ring()
  const start = (parts) => Buffer.concat(parts.slice(0, 4).map((part) => Buffer.from(part)))
  const high = split(start(chunks), 'v')
  const low = split(start(lowChunks), 'v')
  const audio = split(start(chunks), 'a')
  const send = (key, data) => ring.ingest({ type: 'data', mode: 'Original', key, offset: 0, data })
  await send('high', high[0])
  await send('high', high[1])
  for (const part of audio) await send('audio', part)
  const packets = ring.sounds.length
  assert(packets > 100)
  await send('low', low[0])
  for (const index of [2, 3]) {
    await send('low', low[index])
    await send('high', high[index])
  }
  assert.equal(ring.sounds.length, packets)
  assert.deepEqual(ring.stats().qualityChanges, [])
  await inspect(await ring.render(0, 2.9))
})

test('late primary data cannot evict newer backup footage or its audio', async () => {
  const ring = new Ring()
  await push(ring, chunks[0])
  await push(ring, chunks[1])
  for (const data of [lowChunks[0], lowChunks[2], lowChunks[3], lowChunks[4]])
    await ring.ingest({ type: 'data', mode: 'Original', key: 'backup', offset: 0, data })
  for (const data of chunks.slice(2, 5)) {
    await push(ring, data)
    assert(Math.abs(ring.stats().end - 4) < 0.001)
  }
  assert.deepEqual(ring.stats().qualityChanges, [])
  await inspect(await ring.render(0, 4))
})

test('concurrent secondary lower-res SourceBuffer key is ignored while primary stream is active', async () => {
  const ring = new Ring()
  await ring.ingest({ type: 'data', mode: 'Original', key: 's1', offset: 0, data: chunks[0] })
  await ring.ingest({ type: 'data', mode: 'Original', key: 's3', offset: 500, data: lowChunks[0] })
  for (let i = 1; i <= 5; i++) {
    await ring.ingest({ type: 'data', mode: 'Original', key: 's1', offset: 0, data: chunks[i] })
    // Simultaneous secondary SourceBuffer at a completely different rawTime epoch (offset 500)
    await ring.ingest({ type: 'data', mode: 'Original', key: 's3', offset: 500, data: lowChunks[i] })
  }
  const s = ring.stats()
  assert.deepEqual(s.qualityChanges, [])
  assert.equal(s.gaps, 0)
  assert.equal(s.quality, '360p30')
  assert(Math.abs(s.end - 5) < 0.2, 'Duration should reflect only primary stream (~5s): ' + s.end)
  const segs = await ring.renderSegments(0, s.end, true)
  assert.equal(segs.length, 1)
  await inspect(segs[0])
})
test('prepareAudioExport extracts tiny audio-only MP4 and muxes video once on finalize', async () => {
  const ring = new Ring()
  for (const part of chunks.slice(0, 12)) await push(ring, part)
  const s = ring.stats()
  // Normal mode at a non-keyframe start needs re-encoding, so prepareAudioExport defers to segments/compatible.
  assert.equal(ring.prepareAudioExport(3.5, 8.5, false, false, 'clip'), null)
  // Fast mode or Save All with no quality change uses the audio-only fast path.
  const snap = ring.prepareAudioExport(3.5, 8.5, false, true, 'clip')
  assert(snap, 'Fast mode clip with audio should use prepareAudioExport')
  const audioSlices = await snap.audioSlicesPromise
  assert.equal(audioSlices.length, 1)
  assert(audioSlices[0].blob.size > 0 && audioSlices[0].blob.size < 150000, 'Audio-only blob should be tiny: ' + audioSlices[0].blob.size)
  // Even after pruning the ring buffer, the snapshotted video frames still finalize cleanly!
  ring.seconds = 1
  ring.prune()
  const finalBlob = await snap.finalize(audioSlices[0].blob)
  await inspect({ blob: finalBlob, start: snap.meta.start, end: snap.meta.end })
  // Also test null fallback (original audio) on a second snapshot.
  const ring2 = new Ring()
  for (const part of chunks.slice(0, 12)) await push(ring2, part)
  const snap2 = ring2.prepareAudioExport(0, ring2.stats().end, true, true, 'all')
  assert(snap2)
  await snap2.audioSlicesPromise
  const fallbackBlob = await snap2.finalize(null)
  await inspect({ blob: fallbackBlob, start: snap2.meta.start, end: snap2.meta.end })
})
test('fastStitch losslessly stitches H.264 quality changes into a single avc3 MP4 without re-encoding', async () => {
  const ring = new Ring()
  // Feed 3s of 360p30 followed by 3s of 180p30 at offset=3 (genuine quality change, non-overlapping!)
  await push(ring, chunks[0], 0)
  for (let i = 1; i <= 3; i++) await push(ring, chunks[i], 0)
  await push(ring, lowChunks[0], 3)
  for (let i = 1; i <= 3; i++) await push(ring, lowChunks[i], 3)
  const s = ring.stats()
  assert.equal(s.qualityChanges.length, 1, 'Expected 1 genuine quality change')
  // Normal mode (fastStitch = false) splits into 2 segments for clean single-res re-encoding
  const normalSegs = await ring.renderSegments(0, s.end, true, undefined, undefined, false)
  assert.equal(normalSegs.length, 2)
  // Fast Mode (fastStitch = true) stitches both qualities into ONE single avc3 MP4!
  const fastSegs = await ring.renderSegments(0, s.end, true, undefined, undefined, true)
  assert.equal(fastSegs.length, 1)
  assert.equal(fastSegs[0].quality, '360p30')
  await inspect(fastSegs[0])
  // And prepareAudioExport with fastMode = true across a quality change uses the audio-only FFZ + avc3 path!
  assert.equal(ring.prepareAudioExport(0, s.end, true, false, 'clip'), null)
  const snap = ring.prepareAudioExport(0, s.end, true, true, 'clip')
  assert(snap, 'Fast mode across H.264 quality change should use prepareAudioExport + avc3')
  const audioSlices = await snap.audioSlicesPromise
  assert(audioSlices.length >= 1 && audioSlices[0].blob.size > 0)
  const finalBlob = await snap.finalize(audioSlices[0].blob)
  await inspect({ blob: finalBlob, start: snap.meta.start, end: snap.meta.end })
  // Even when audio decoderConfig changes mid-stream during a quality dip, Fast Mode STILL
  // keeps lossless avc3 video and splits only the tiny audio track into slices!
  const mid = Math.floor(ring.sounds.length / 2)
  for (let i = mid; i < ring.sounds.length; i++) {
    ring.sounds[i] = {
      ...ring.sounds[i],
      a: {
        codec: ring.sounds[i].a.codec,
        config: { ...ring.sounds[i].a.config, description: new Uint8Array([0x12, 0x10]) },
      },
    }
  }
  const mixedNoFfz = ring.prepareAudioExport(0, s.end, true, true, 'clip', false)
  assert(mixedNoFfz, 'Fast Mode without FFZ must still use audio-only normalize + avc3 when audio config changes')
  assert.equal(mixedNoFfz.needsNormalize, true)
  const mixedSlices = await mixedNoFfz.audioSlicesPromise
  assert.equal(mixedSlices.length, 2, 'Expected 2 audio slices across audio config change')
})
test('Fast Mode carries complete in-band AVC settings within one run only', async () => {
  const { execFileSync } = await import('node:child_process')
  const ring = new Ring()
  for (const part of chunks.slice(0, 4)) await push(ring, part)
  for (const part of lowChunks.slice(0, 4)) await push(ring, part, 3)
  const first = ring.groups[3].video[0]
  const original = first.packet
  const config = ring.groups[3].v.config
  const desc = Buffer.from(config.description)
  const sets = []
  let pos = 6
  for (const count of [desc[5] & 31, null]) {
    const n = count ?? desc[pos++]
    for (let i = 0; i < n; i++) {
      const len = desc.readUInt16BE(pos)
      pos += 2
      const prefix = Buffer.alloc(4)
      prefix.writeUInt32BE(len)
      sets.push(Buffer.concat([prefix, desc.subarray(pos, pos + len)]))
      pos += len
    }
  }
  for (const group of ring.groups.slice(3)) {
    group.v.config.codec = config.codec.replace('avc1.', 'avc3.')
    group.v.config.description = new Uint8Array([...desc.subarray(0, 5), 0xe0, 0])
  }
  const prepare = () => ring.prepareAudioExport(0, 6, true, true, 'all', false)
  // No WebCodecs in Node, so an unsafe stitch must decline the copy route.
  assert.equal(prepare(), null)
  first.packet = original.clone({ data: Buffer.concat([sets[0], original.data]) })
  assert.equal(prepare(), null)
  first.packet = original.clone({ data: Buffer.concat([...sets, original.data]) })
  const job = prepare()
  assert.equal(await job.reencode, false)
  const blob = await job.finalize(null)
  const frames = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-count_frames',
      '-select_streams',
      'v',
      '-show_entries',
      'stream=codec_tag_string,nb_read_frames',
      '-of',
      'csv=p=0',
      'pipe:0',
    ],
    { input: new Uint8Array(await blob.arrayBuffer()) },
  )
  assert.equal(String(frames).trim(), 'avc3,180')
})

test('the fastest run determines the encoder rate even at a smaller resolution', async () => {
  const { estimateRunMetrics } = await import('../src/transcode-ring.ts')
  const run = (width, height, fps) => ({
    v: { config: { codedWidth: width, codedHeight: height } },
    frames: [{ packet: { duration: 1 / fps, byteLength: 500 } }],
    decodeStart: 0,
    stop: 1,
  })
  const hi = run(1920, 1080, 30)
  const lo = run(1280, 720, 60)
  for (const runs of [
    [hi, lo],
    [lo, hi],
  ]) {
    const { width, height, fps } = estimateRunMetrics(runs)
    assert.deepEqual([width, height, fps], [1920, 1080, 60])
  }
})

test('identical SPS/PPS with differing avcC reserved/trailing bytes does not trigger false quality changes', async () => {
  const ring = new Ring()
  await push(ring, chunks[0], 0)
  await push(ring, chunks[1], 0)
  await push(ring, chunks[2], 0)
  // Simulate a Twitch CDN edge switch whose avcC has identical SPS/PPS NALUs but extra trailing bytes
  const firstV = ring.groups[0].v
  const origDesc = new Uint8Array(firstV.config.description)
  const paddedDesc = new Uint8Array(origDesc.length + 4)
  paddedDesc.set(origDesc, 0)
  paddedDesc.set([0xfc, 0xf8, 0xf8, 0x00], origDesc.length)
  const secondGroup = ring.groups[1]
  // Push a third group with paddedDesc via picture() check: compatible() should treat them as identical!
  const fakeV = { codec: firstV.codec, config: { ...firstV.config, codec: firstV.config.codec.toUpperCase(), description: paddedDesc } }
  ring.picture(secondGroup.video[0].packet, secondGroup.start + 1 - ring.shift, fakeV, 'Original')
  assert.deepEqual(ring.stats().qualityChanges, [], 'Identical SPS/PPS with different avcC trailing bytes/case should not mark a quality change')
})
test('frame gap before a quality change never crashes export and keeps A/V aligned', async () => {
  const ring = new Ring()
  await push(ring, chunks[0], 0)
  for (let i = 1; i <= 3; i++) await push(ring, chunks[i], 0)
  // Introduce a genuine 250ms timeline gap right before switching to 180p30
  await push(ring, lowChunks[0], 3.25)
  for (let i = 1; i <= 3; i++) await push(ring, lowChunks[i], 3.25)
  const s = ring.stats()
  assert.equal(s.qualityChanges.length, 1)
  const job = ring.prepareAudioExport(0, s.end, true, true, 'all', false)
  assert(Math.abs(job.meta.sourceEnd - 6.25) < 0.001)
  assert(Math.abs(job.meta.end - job.meta.start - 6) < 0.001)
  assert.equal(job.meta.quality, '360p30')
  // Normal split must succeed without throwing "The selection crosses a quality change or expired video"
  const normalSegs = await ring.renderSegments(0, s.end, false, undefined, undefined, false)
  assert.equal(normalSegs.length, 2)
  // Fast Mode avc3 stitch must close the gap cleanly and preserve exact duration + audio sync
  const fastSegs = await ring.renderSegments(0, s.end, false, undefined, undefined, true)
  assert.equal(fastSegs.length, 1)
  await inspect(fastSegs[0])
})
test('single-video-quality audio config switch triggers audio normalization instead of dropping audio', async () => {
  const ring = new Ring()
  for (const part of chunks.slice(0, 7)) await push(ring, part)
  const s = ring.stats()
  const mid = Math.floor(ring.sounds.length / 2)
  for (let i = mid; i < ring.sounds.length; i++) {
    ring.sounds[i] = {
      ...ring.sounds[i],
      a: {
        codec: ring.sounds[i].a.codec,
        config: { ...ring.sounds[i].a.config, description: new Uint8Array([0x12, 0x10]) },
      },
    }
  }
  const snap = ring.prepareAudioExport(0, s.end, true, true, 'all', false)
  assert(snap, 'Single-quality Save All with mixed audio configs must normalize audio instead of dropping it')
  assert.equal(snap.needsNormalize, true)
  assert.equal(snap.reencode, false)
  const slices = await snap.audioSlicesPromise
  assert.equal(slices.length, 2)
  await assert.rejects(snap.finalize(null), /Audio conversion required/)
  const ffz = ring.prepareAudioExport(0, s.end, true, true, 'all', true)
  assert.equal(ffz.needsNormalize, true)
  assert.equal((await ffz.audioSlicesPromise).length, 2)
  await assert.rejects(ffz.finalize(null), /Audio conversion required/)
  await assert.rejects(ring.renderSegments(0, s.end), /cannot convert/)
})

test('a new video source continuing at a lower quality is accepted without a false gap', async () => {
  const ring = new Ring()
  for (const part of chunks.slice(0, 4)) await push(ring, part)
  for (const data of lowChunks.slice(0, 4))
    await ring.ingest({ type: 'data', mode: 'Original', key: 'replacement', offset: 3, data })
  const s = ring.stats()
  assert.equal(Math.round(s.end), 6)
  assert.equal(s.gaps, 0)
  assert.equal(s.qualityChanges.length, 1)
  await inspect((await ring.renderSegments(0, s.end, true, undefined, undefined, true))[0])
})

test('an open editor has bounded history and an export snapshot survives expiry', async () => {
  const ring = new Ring()
  ring.seconds = 5
  ring.editingFrom = 0
  for (const part of chunks) await push(ring, part)
  const snapshot = ring.prepareAudioExport(0, 6, true, false, 'all', false)
  for (let i = 0; i < 6; i++) {
    ring.cut(true)
    for (const part of chunks) await push(ring, part)
  }
  const s = ring.stats()
  assert.equal(Math.round(s.end - s.start), 125)
  ring.editingFrom = undefined
  ring.prune()
  assert.equal(Math.round(s.end - ring.stats().start), 5)
  for (let attempt = 0; attempt < 2; attempt++)
    await inspect({ ...snapshot.meta, blob: await snapshot.finalize(null) })
})

test('empty fragmented AV1 config reads sequence data from the video itself',async()=>{
  const {execFileSync}=await import('node:child_process')
  const bytes=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=160x90:r=10','-t','1','-c:v','libaom-av1','-cpu-used','8','-threads','2','-movflags','+frag_keyframe+empty_moov+default_base_moof','-f','mp4','pipe:1'])
  const ring=new Ring()
  for(const part of fragments(bytes)) await push(ring,part)
  const snap=ring.prepareAudioExport(0,ring.stats().end,true,false,'all',false)
  assert.equal(snap.meta.codec,'av1')
  const blob=await snap.finalize(null)
  const frames=execFileSync('ffprobe',['-v','error','-count_frames','-select_streams','v','-show_entries','stream=nb_read_frames','-of','csv=p=0','pipe:0'],{input:new Uint8Array(await blob.arrayBuffer())})
  assert.equal(Number(frames),10)
})

test('changed sample rates with matching codec description start a new playback initialization',async()=>{
  const ring=new Ring()
  for(const part of chunks.slice(0,8))await push(ring,part)
  for (const s of ring.sounds) if(s.t>=3) s.a={...s.a,config:{...s.a.config,sampleRate:44100}}
  const first=await ring.render(0,6,1,'play')
  assert.equal(first.end,3)
  const second=await ring.render(first.end,6,3.04,'play')
  assert.equal(second.start,3)
  assert(second.audio)
  const job=ring.prepareAudioExport(0,6,true,false,'all',false)
  assert.equal(job.needsNormalize,true)
  assert.equal((await job.audioSlicesPromise).length,2)
  await assert.rejects(ring.render(0,6),/conversion required/)
})

test('HEVC open GOPs retain leading B frames only when their reference group is included', async () => {
  const { execFileSync } = await import('node:child_process')
  const bytes = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=160x90:r=30',
    '-t',
    '3',
    '-c:v',
    'libx265',
    '-preset',
    'ultrafast',
    '-x265-params',
    'log-level=error:pools=2:keyint=30:min-keyint=30:scenecut=0:open-gop=1:bframes=3:b-adapt=0',
    '-movflags',
    '+frag_keyframe+empty_moov+default_base_moof',
    '-f',
    'mp4',
    'pipe:1',
  ])
  const ring = new Ring()
  for (const part of fragments(bytes)) await push(ring, part)
  const frames = (input) =>
    Number(
      execFileSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-count_frames',
          '-select_streams',
          'v',
          '-show_entries',
          'stream=nb_read_frames',
          '-of',
          'csv=p=0',
          'pipe:0',
        ],
        { input },
      ),
    )
  const count = async (start) => {
    const job = ring.prepareAudioExport(start, ring.stats().end, true, false, 'all', false)
    const blob = await job.finalize(null)
    return frames(new Uint8Array(await blob.arrayBuffer()))
  }
  assert.equal(await count(0), frames(bytes))
  assert.equal(await count(1), 60)
  // Simulate a browser that exposes WebCodecs but cannot decode HEVC.
  const codecs = {
    VideoDecoder: { isConfigSupported: async () => ({ supported: false }) },
    VideoFrame: class {},
    VideoEncoder: class {},
    EncodedVideoChunk: class {},
  }
  const originals = Object.getOwnPropertyDescriptors(globalThis)
  try {
    Object.assign(globalThis, codecs)
    const clip = ring.prepareAudioExport(0.35, 2.5, false, false, 'clip', false)
    assert.equal(await clip.reencode, false)
    const copy = await clip.finalize(null)
    assert(frames(new Uint8Array(await copy.arrayBuffer())) >= 60)
    const offset = ring.stats().end
    for (const part of chunks.slice(0, 4)) await push(ring, part, offset)
    const mixed = ring.prepareAudioExport(0, ring.stats().end, true, false, 'all', false)
    assert.equal(await mixed.reencode, true)
    await assert.rejects(mixed.finalize(null), /cannot convert HEVC at .*selection/)
  } finally {
    for (const name of Object.keys(codecs)) {
      if (originals[name]) Object.defineProperty(globalThis, name, originals[name])
      else delete globalThis[name]
    }
  }
})
