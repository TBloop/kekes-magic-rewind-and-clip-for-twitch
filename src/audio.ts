import {
  Input,
  BlobSource,
  BufferSource,
  MP4,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  AudioBufferSink,
  AudioBufferSource,
  getFirstEncodableAudioCodec,
} from 'mediabunny'
import { mp4Output } from './mp4.ts'
import type { Compression } from './shared'

// Process the selected MP4 locally, never the tab's mixed sound. Offline audio
// works even while the original Twitch player is muted under a preview.
export async function compress(blob: Blob, profile: Compression, duration: number) {
  if (!(blob instanceof Blob) || !Number.isFinite(duration) || duration <= 0 || duration > 14410)
    throw Error('Invalid audio job.')
  // Reading thousands of tiny audio/video packets from a multipart Blob can
  // delay the preview. Read normal clips once. Keep large clips file-backed.
  const source =
    blob.size <= 48 * 1024 * 1024 ? new BufferSource(await blob.arrayBuffer()) : new BlobSource(blob)
  const input = new Input({ source, formats: [MP4] })
  try {
    const video = await input.getPrimaryVideoTrack(),
      audio = await input.getPrimaryAudioTrack()
    if (!video || !audio) throw Error('Tracks unavailable')
    const codec = await video.getCodec(),
      config = await video.getDecoderConfig()
    if (!codec || !config) throw Error('No video configuration')
    const audioCodec = await getFirstEncodableAudioCodec(['aac', 'opus'], {
      numberOfChannels: 2,
      sampleRate: 48000,
      bitrate: 192000,
    })
    if (!audioCodec) throw Error('Audio encoder unavailable')
    const picture = new EncodedVideoPacketSource(codec)
    const sound = new AudioBufferSource({ codec: audioCodec, bitrate: 192000 })
    const { output, finish } = mp4Output()
    output.addVideoTrack(picture)
    output.addAudioTrack(sound)
    await output.start()
    async function copyVideo() {
      let first = true
      for await (const packet of new EncodedPacketSink(video!).packets()) {
        await picture.add(packet, first ? { decoderConfig: config! } : undefined)
        first = false
      }
      picture.close()
    }
    async function renderAudio() {
      const sink = new AudioBufferSink(audio!)
      const rate = 48000
      const length = Math.round(duration * rate)
      // Use bounded chunks with a lead-in for compressor state. Compensate
      // for Web Audio's 6 ms compressor look-ahead at each cut.
      const ahead = Math.round(0.006 * rate)
      const block = 15 * rate
      const warmup = Math.round(Math.max(1, profile.release * 3) * rate)
      for (let start = 0; start < length; start += block) {
        const count = Math.min(block, length - start),
          lead = Math.min(start, warmup)
        const origin = (start - lead) / rate
        const ctx = new OfflineAudioContext(2, lead + count + ahead, rate)
        const comp = new DynamicsCompressorNode(ctx, {
          threshold: profile.threshold,
          knee: profile.knee,
          ratio: profile.ratio,
          attack: profile.attack,
          release: profile.release,
        })
        const gain = new GainNode(ctx, { gain: profile.gain })
        comp.connect(gain).connect(ctx.destination)
        let frames = 0
        for await (const { buffer, timestamp } of sink.buffers(origin, (start + count) / rate)) {
          const src = ctx.createBufferSource()
          src.buffer = buffer
          src.connect(comp)
          const when = timestamp - origin
          if (when + buffer.duration <= 0) continue
          src.start(Math.max(0, when), Math.max(0, -when))
          frames++
        }
        if (!frames) throw Error('Audio decoding failed')
        const rendered = await ctx.startRendering()
        const result = new AudioBuffer({ length: count, sampleRate: rate, numberOfChannels: 2 })
        for (let i = 0; i < 2; i++)
          result.getChannelData(i).set(rendered.getChannelData(i).subarray(lead + ahead))
        await sound.add(result)
      }
      sound.close()
    }
    await Promise.all([copyVideo(), renderAudio()])
    return await finish()
  } finally {
    input.dispose()
  }
}
