// This is the only script in Twitch's JavaScript world. It never receives commands,
// storage, settings, downloads, or extension privileges.
if (typeof MediaSource !== 'undefined' && typeof SourceBuffer !== 'undefined') {
  const sources = new WeakMap<MediaSource, string>()
  const buffers = new WeakMap<SourceBuffer, { owner: MediaSource; key: string }>()
  const create = URL.createObjectURL
  const revoke = URL.revokeObjectURL
  const bootstraps = new Map<string, Blob>()
  const add = MediaSource.prototype.addSourceBuffer
  const append = SourceBuffer.prototype.appendBuffer
  let n = 0
  // In Firefox, passing a TypedArray from MAIN to ISOLATED via CustomEvent hits
  // Xray restrictions. Use a private MessagePort with transferable ArrayBuffers.
  type Packet = { url: string; key: string; offset: number; bytes: Uint8Array }
  let tapPort: MessagePort | undefined
  const early: Packet[] = []
  const isInitPacket = (b: Uint8Array) =>
    b.length >= 8 && b.length < 1024 * 1024 && ['ftyp', 'moov'].includes(String.fromCharCode(...b.subarray(4, 8)))
  const sendPacket = (url: string, key: string, offset: number, bytes: Uint8Array) => {
    if (tapPort) {
      try {
        tapPort.postMessage({ url, key, offset, bytes }, [bytes.buffer])
        return
      } catch {
        tapPort = undefined
      }
    }
    if (early.length >= 32) {
      const drop = early.findIndex((p) => !isInitPacket(p.bytes))
      early.splice(drop >= 0 ? drop : 0, 1)
    }
    early.push({ url, key, offset, bytes })
  }
  if (__FIREFOX__) {
    window.addEventListener(
      'message',
      (event) => {
        if (event.source !== window || event.data?.twrConnect !== true || !event.ports?.[0]) return
        event.stopImmediatePropagation()
        tapPort?.close()
        tapPort = event.ports[0]
        for (const item of early.splice(0)) {
          try {
            tapPort.postMessage(item, [item.bytes.buffer])
          } catch {
            tapPort = undefined
            break
          }
        }
      },
      true,
    )
    window.dispatchEvent(new Event('twr:tap-ready'))
  }
  URL.createObjectURL = function (obj) {
    const url = create.call(this, obj)
    if (obj instanceof MediaSource) sources.set(obj, url)
    else if (obj instanceof Blob && obj.size < 512 * 1024 && (!obj.type || obj.type.includes('javascript'))) {
      if (bootstraps.size >= 32) bootstraps.delete(bootstraps.keys().next().value!)
      bootstraps.set(url, obj)
    }
    return url
  }
  URL.revokeObjectURL = function (url) {
    bootstraps.delete(url)
    return revoke.call(this, url)
  }

  // Twitch can construct its MediaSource in a dedicated worker. Observe the
  // same append operation there, preserving the player's original worker body.
  // This function must be standalone. The build embeds only this local function.
  function observeWorker() {
    if (typeof MediaSource === 'undefined' || typeof SourceBuffer === 'undefined') return
    const add = MediaSource.prototype.addSourceBuffer
    const append = SourceBuffer.prototype.appendBuffer
    const ids = new WeakMap<SourceBuffer, number>()
    let serial = 0,
      port: MessagePort | undefined
    MediaSource.prototype.addSourceBuffer = function (mime) {
      const b = add.call(this, mime)
      if (/^(audio|video)\/mp4/i.test(mime)) ids.set(b, ++serial)
      return b
    }
    SourceBuffer.prototype.appendBuffer = function (data) {
      const result = append.call(this, data)
      try {
        const key = ids.get(this)
        if (key && data.byteLength && data.byteLength <= 48 * 1024 * 1024) {
          if (!port) {
            const ch = new MessageChannel()
            port = ch.port1
            ;(self as any).postMessage({ twrPacketPort: ch.port2 }, [ch.port2])
          }
          const bytes = ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
            : new Uint8Array(data).slice()
          port.postMessage({ key, offset: this.timestampOffset, bytes }, [bytes.buffer])
        }
      } catch {
        /* Recorder failures cannot interrupt the player. */
      }
      return result
    }
  }
  const handleWorkers = new WeakMap<object, Worker>()
  function rememberHandle(data: unknown, worker: Worker, depth = 0): void {
    if (!data || typeof data !== 'object' || ArrayBuffer.isView(data) || data instanceof ArrayBuffer) return
    if (data.constructor?.name === 'MediaSourceHandle') {
      handleWorkers.set(data, worker)
      return
    }
    if (depth < 5)
      for (const child of Object.values(data).slice(0, 12)) rememberHandle(child, worker, depth + 1)
  }
  window.Worker = new Proxy(window.Worker, {
    construct(target, args, newTarget) {
      const blob = bootstraps.get(String(args[0]))
      if (!blob || args[1]?.type === 'module') return Reflect.construct(target, args, newTarget)
      let worker: Worker,
        local = ''
      try {
        local = create.call(
          URL,
          new Blob([blob, '\n;(' + observeWorker.toString() + ')();'], { type: 'text/javascript' }),
        )
        worker = Reflect.construct(target, [local, ...args.slice(1)], newTarget)
      } catch {
        return Reflect.construct(target, args, newTarget)
      } finally {
        if (local) revoke.call(URL, local)
      }
      const keys = new Map<number, string>()
      worker.addEventListener(
        'message',
        (event) => {
          const port = event.data?.twrPacketPort
          if (!(port instanceof MessagePort)) {
            rememberHandle(event.data, worker)
            return
          }
          event.stopImmediatePropagation()
          port.onmessage = ({ data }) => {
            const videos = [...document.querySelectorAll('video')].filter(
              (v) => v.srcObject?.constructor?.name === 'MediaSourceHandle',
            )
            const v =
              videos.find((el) => handleWorkers.get(el.srcObject!) === worker) ??
              (videos.length === 1 && !handleWorkers.has(videos[0].srcObject!) ? videos[0] : undefined)
            if (!v) return
            if (!keys.has(data.key)) keys.set(data.key, 's' + ++n)
            if (__FIREFOX__) {
              sendPacket('blob:' + location.origin + '/worker', keys.get(data.key)!, data.offset, data.bytes)
            } else {
              v.dispatchEvent(
                new CustomEvent('twr:mp4-v1', {
                  bubbles: true,
                  detail: {
                    key: keys.get(data.key),
                    bytes: data.bytes,
                    offset: data.offset,
                    url: 'blob:' + location.origin + '/worker',
                  },
                }),
              )
            }
          }
        },
        true,
      )
      return worker
    },
  })
  MediaSource.prototype.addSourceBuffer = function (mime) {
    const buffer = add.call(this, mime)
    if (/^(audio|video)\/mp4/i.test(mime)) buffers.set(buffer, { owner: this, key: 's' + ++n })
    return buffer
  }
  SourceBuffer.prototype.appendBuffer = function (input) {
    // Invoke the existing chain exactly once and let its exceptions through.
    const result = append.call(this, input)
    try {
      const info = buffers.get(this)
      const url = info && sources.get(info.owner)
      if (url && input.byteLength > 0 && input.byteLength <= 48 * 1024 * 1024) {
        if (__FIREFOX__) {
          const bytes = ArrayBuffer.isView(input)
            ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength).slice()
            : new Uint8Array(input).slice()
          sendPacket(url, info!.key, this.timestampOffset, bytes)
        } else {
          const bytes = ArrayBuffer.isView(input)
            ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
            : new Uint8Array(input)
          // Synchronous event. The isolated side copies accepted data before this call returns.
          window.dispatchEvent(
            new CustomEvent('twr:mp4-v1', {
              detail: { url, key: info!.key, offset: this.timestampOffset, bytes },
            }),
          )
        }
      }
    } catch {
      /* Observation must never break playback. */
    }
    return result
  }
}

// FFZ attaches its Web Audio nodes to the actual Twitch element in the page
// world. Only read settings. Never connect to or change its audio graph.
document.addEventListener(
  'twr:read-compressor',
  (event) => {
    const video = event.target as HTMLVideoElement & {
      _ffz_compressed?: boolean
      _ffz_compressor?: DynamicsCompressorNode
      _ffz_gain?: GainNode
    }
    if (!(video instanceof HTMLVideoElement) || !video._ffz_compressed) return
    const c = video._ffz_compressor
    if (!c) return
    const detail = {
      threshold: c.threshold.value,
      knee: c.knee.value,
      ratio: c.ratio.value,
      attack: c.attack.value,
      release: c.release.value,
      gain: video._ffz_gain?.gain.value ?? 1,
    }
    video.dispatchEvent(new CustomEvent('twr:compressor', { detail: JSON.stringify(detail) }))
  },
  true,
)
