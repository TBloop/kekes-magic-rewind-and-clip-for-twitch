import { ClipRender, ffz } from './clip'
import { controlSelector, createClipButton } from './clip-button'
import css from './ui.css?inline'
import playerCss from './player.css?inline'
import { Capture, findPlayer, playerSelector } from './capture'
import {
  actions,
  bound,
  bufferSpanLabel,
  channelAt,
  clock,
  duration,
  extensionName,
  hms,
  message,
  prefs,
  request,
  seekStep,
  seekSteps,
  size,
  stepLabel,
  type Result,
  type Status,
} from './shared'
import { btn, el, icon, isTyping, keyName, svgEl } from './ui'
import { Playback } from './playback'
import {
  adjust,
  selectAt,
  stamp,
  minLength,
  openView,
  fraction,
  timeOnView,
  pan,
  reveal,
  type Handle,
  type Selection,
  type Viewport,
} from './range'

const lifetime = new AbortController()
const capture = new Capture(lifetime.signal)
const host = document.createElement('div')
host.id = 'twr-instant-replay'
const shadow = host.attachShadow({ mode: 'closed' })
shadow.replaceChildren(
  el('style', undefined, css + playerCss),
  el(
    'div',
    { class: 'dock', hidden: true },
    el(
      'div',
      {
        class: 'drag-handle',
        role: 'button',
        tabindex: -1,
        'aria-label': 'Drag to move toolbar',
        title: 'Drag to move toolbar · Double-click to reset',
      },
      svgEl(
        'svg',
        {
          width: 8,
          height: 22,
          viewBox: '0 0 8 22',
          fill: 'currentColor',
          'aria-hidden': 'true',
        },
        svgEl('circle', { cx: 4, cy: 4, r: 1.75 }),
        svgEl('circle', { cx: 4, cy: 11, r: 1.75 }),
        svgEl('circle', { cx: 4, cy: 18, r: 1.75 }),
      ),
    ),
    el(
      'div',
      { class: 'scrubber', hidden: true },
      el('span', { class: 'scrub-edge scrub-start' }),
      el(
        'div',
        {
          class: 'scrub-track',
          role: 'slider',
          tabindex: 0,
          'aria-label': 'Seek rewind buffer',
        },
        el('div', { class: 'scrub-fill' }),
        el('div', { class: 'scrub-thumb' }),
        el('output', { class: 'scrub-tip', hidden: true }),
      ),
      el('span', { class: 'scrub-edge scrub-live' }, 'Live'),
    ),
    el(
      'div',
      { class: 'transport' },
      el(
        'div',
        { class: 'listen' },
        el(
          'div',
          { class: 'volume' },
          btn('mute', 'Mute', 'volume'),
          el('input', { type: 'range', min: 0, max: 100, step: 1, 'aria-label': 'Volume' }),
        ),
        el(
          'label',
          { class: 'ctrl', title: 'Playback speed' },
          el('span', undefined, 'Speed'),
          el(
            'select',
            { class: 'rate', 'aria-label': 'Playback speed' },
            ...[0.25, 0.5, 1, 1.25, 1.5, 2, 5, 10].map((n) =>
              el('option', { value: n, selected: n === 1 }, n + '×'),
            ),
          ),
          icon('down'),
        ),
        el(
          'label',
          { class: 'ctrl', title: 'Rewind / forward interval' },
          el('span', undefined, 'Seek'),
          el(
            'select',
            { class: 'step', 'aria-label': 'Rewind interval' },
            ...seekSteps.map((n) => el('option', { value: n }, stepLabel(n))),
          ),
          icon('down'),
        ),
      ),
      el('div', { class: 'stepper' }, btn('back', 'Rewind'), btn('play', 'Play or pause', 'pause'), btn('forward', 'Forward')),
      el(
        'div',
        { class: 'position' },
        el('span', { id: 'looping', hidden: true }),
        el('span', { id: 'elapsed' }),
        el('button', { 'data-cmd': 'live' }, el('i'), 'Live'),
      ),
    ),
    el(
      'div',
      { class: 'editor', hidden: true },
      el(
        'div',
        { class: 'timeline' },
        el('button', { class: 'pan older', 'aria-label': 'Show earlier video', title: 'Show earlier video', hidden: true }, icon('down')),
        el(
          'div',
          { class: 'track', 'aria-label': 'Clip timeline' },
          el('div', { class: 'strip' }),
          el('div', { class: 'future', hidden: true }),
          el(
            'div',
            { class: 'selection', 'data-handle': 'move', title: 'Drag to move the clip, click to seek' },
            el('button', { class: 'grip left', 'data-handle': 'from', role: 'slider', 'aria-label': 'Clip start', title: 'Drag clip start' }),
            el('button', { class: 'grip right', 'data-handle': 'to', role: 'slider', 'aria-label': 'Clip end', title: 'Drag clip end' }),
          ),
          el('div', { class: 'marker' }),
          el('div', { class: 'needle' }, el('span', { role: 'slider', 'aria-label': 'Playback position', tabindex: 0, 'data-handle': 'seek' })),
          el('output', { hidden: true }),
        ),
        el('button', { class: 'pan newer', 'aria-label': 'Show newer video', title: 'Show newer video', hidden: true }, icon('down')),
      ),
      el(
        'div',
        { class: 'foot' },
        el('div', { class: 'times' }, el('span', { id: 'point' }), el('span', { id: 'span' })),
        el('button', { type: 'button', 'data-cmd': 'moveHere', class: 'move-here', hidden: true }, 'Move clip selector here'),
        el(
          'div',
          { class: 'finish' },
          el('button', { 'data-cmd': 'cancel' }, 'Cancel'),
          el('button', { class: 'secondary', 'data-cmd': 'saveAll' }, 'Save All'),
          el('button', { class: 'primary', 'data-cmd': 'export' }, 'Save clip…'),
        ),
      ),
    ),
  ),
  el('div', { class: 'toast', role: 'status', hidden: true }),
)
const get = <T extends HTMLElement = HTMLElement>(s: string) => shadow.querySelector<T>(s)!
const dock = get('.dock'),
  toast = get('.toast'),
  editor = get('.editor'),
  scrubber = get('.scrubber'),
  scrubTrack = get('.scrub-track'),
  scrubFill = get('.scrub-fill'),
  scrubThumb = get('.scrub-thumb'),
  scrubTip = get('.scrub-tip'),
  scrubStart = get('.scrub-start'),
  dragHandle = get('.drag-handle')
const track = get('.track'),
  strip = get('.selection'),
  needle = get('.needle'),
  marker = get('.marker'),
  tip = get('output')
const rate = get<HTMLSelectElement>('.listen select.rate')
const stepSelect = get<HTMLSelectElement>('.listen select.step')
const volume = get<HTMLInputElement>('.volume input')
const older = get<HTMLButtonElement>('.older'),
  newer = get<HTMLButtonElement>('.newer'),
  future = get('.future')
const leftHandle = get('.grip.left'),
  rightHandle = get('.grip.right'),
  playhead = get('.needle span'),
  elapsedTime = get('#elapsed'),
  clipPoint = get('#point'),
  span = get('#span')
const cmd = (id: string) => get<HTMLButtonElement>('[data-cmd="' + id + '"]')
const saveButton = cmd('export'),
  saveAllButton = cmd('saveAll'),
  liveButton = cmd('live'),
  moveHereButton = cmd('moveHere')
const player = new Playback(capture, dock, paint, notice)
const clipButton = createClipButton(() => void action('clip'))
const transport = get('.transport')
let mounted: Element | undefined,
  ready = false,
  lastCutBottom = -1
function syncBounds() {
  if (!mounted || dock.hidden) return
  const hostRect = host.getBoundingClientRect()
  if (hostRect.height <= 0) return
  let visibleBottom = Math.min(hostRect.bottom, window.innerHeight)
  const videoRect = capture.video?.getBoundingClientRect()
  if (videoRect && videoRect.height > 0 && videoRect.bottom < hostRect.bottom - 1) {
    visibleBottom = Math.min(visibleBottom, videoRect.bottom)
  }
  let ancestor = host.parentElement
  while (ancestor && ancestor !== document.documentElement) {
    const oy = getComputedStyle(ancestor).overflowY
    if (oy === 'hidden' || oy === 'clip' || oy === 'auto' || oy === 'scroll') {
      const r = ancestor.getBoundingClientRect()
      if (r.height > 0) visibleBottom = Math.min(visibleBottom, r.bottom)
    }
    ancestor = ancestor.parentElement
  }
  const cut = Math.round(bound(hostRect.bottom - visibleBottom, 0, Math.max(0, hostRect.height - 220)))
  if (cut !== lastCutBottom) {
    lastCutBottom = cut
    host.style.setProperty('--cut-bottom', cut + 'px')
  }
  applyDockPos()
}
type DockPos = { x: number; y: number }
const dockPad = 8
let dockPos: DockPos | undefined
let toolbarDrag:
  | {
      id: number
      startX: number
      startY: number
      baseLeft: number
      baseTop: number
      moved: boolean
    }
  | undefined
function validDockPos(v: unknown): DockPos | undefined {
  if (!v || typeof v !== 'object') return undefined
  const { x, y } = v as { x?: unknown; y?: unknown }
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y))
    return undefined
  return { x: bound(x, 0, 1), y: bound(y, 0, 1) }
}
function dockBounds() {
  const hostRect = host.getBoundingClientRect()
  const dockRect = dock.getBoundingClientRect()
  const visibleH = Math.max(dockRect.height + dockPad * 2, hostRect.height - Math.max(0, lastCutBottom))
  const maxX = Math.max(dockPad, hostRect.width - dockRect.width - dockPad)
  const maxY = Math.max(dockPad, visibleH - dockRect.height - dockPad)
  return { hostRect, dockRect, maxX, maxY }
}
function applyDockPos() {
  if (selection || dock.hidden || !dockPos) {
    dock.style.left = ''
    dock.style.top = ''
    dock.style.bottom = ''
    return
  }
  const { hostRect, dockRect, maxX, maxY } = dockBounds()
  if (hostRect.width <= 0 || dockRect.width <= 0) return
  const left = Math.round(dockPad + dockPos.x * (maxX - dockPad))
  const top = Math.round(dockPad + dockPos.y * (maxY - dockPad))
  dock.style.left = left + 'px'
  dock.style.top = top + 'px'
  dock.style.bottom = 'auto'
}
let toastTimer = 0,
  frame = 0,
  exporting = false,
  exportMode: '' | 'clip' | 'all' = '',
  exportProgress = 0,
  exportSerial = 0,
  activeExportId = 0
let lastChannel = '',
  switchSrc = '',
  lastSourceCheck = 0
let selection: Selection | undefined
let view: Viewport
type Drag = {
  id: number
  part: Handle
  x: number
  cursor: number
  left: number
  initial: Selection
  moved: boolean
}
let drag: Drag | undefined

function notice(title: string, detail = '', downloadId?: number, force = false, ttl = 6000) {
  const saved = downloadId !== undefined
  if (!force && !capture.p.notify && saved) return
  toast.hidden = false
  toast.replaceChildren(
    el('b', undefined, saved && icon('check'), title),
    detail && el('p', undefined, detail),
    el(
      'div',
      { class: 'tools' },
      saved && el('button', { 'data-cmd': 'folder' }, 'Open folder'),
      el('button', { 'data-cmd': 'dismiss' }, 'Dismiss'),
    ),
  )
  toast.onclick = async (e) => {
    e.stopPropagation()
    const a = (e.target as HTMLElement).closest('button')?.dataset.cmd
    if (!a) return
    toast.hidden = true
    if (a === 'folder' && saved)
      try {
        await request('folder', { id: downloadId })
      } catch (e) {
        notice(message(e))
      }
  }
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => (toast.hidden = true), ttl)
}
let atBufferStart = false,
  lastBufferEndNotice = 0
function notifyBufferEnd(s: Status) {
  const now = Date.now()
  if (now - lastBufferEndNotice < 1200 && !toast.hidden) return
  lastBufferEndNotice = now
  const span = Math.max(1, s.end - s.start)
  const detail =
    span < capture.p.window - 2
      ? `Buffer fills up to ${duration(capture.p.window)} as the stream plays.`
      : 'Increase Rewind length in extension settings for a longer buffer.'
  notice(`End of ${bufferSpanLabel(span)} buffer reached`, detail, undefined, true, 3500)
}
function status() {
  return capture.status(player.position)
}
const rendered = new ClipRender()
let previewId = 0,
  loopTimer = 0,
  loopBusy = false,
  loopWanted = false,
  ffzPreview = false
let nextLoop: Result | undefined
let boundaryTimer = 0
let switching = false
// Keep the current video playing through edits. The replacement MP4 only
// takes over at the new out point, or when the old file runs out of frames.
async function checkBoundary() {
  if (!selection || !nextLoop || switching || player.paused || drag?.moved) return
  const pos = player.position ?? capture.edge()
  const ended = player.video?.ended
  if (pos < selection.to && !ended) return
  const data = nextLoop
  const id = previewId
  switching = true
  try {
    if (pos < selection.from) {
      await player.seek(pos, false)
      return
    }
    const offset = pos < selection.to ? pos - selection.from : 0
    await player.loop(data, offset)
    if (id === previewId) {
      nextLoop = undefined
      clearInterval(boundaryTimer)
      paint()
    }
  } catch (e) {
    if (id === previewId) {
      stopPreviewRequest()
      notice(message(e))
    }
  } finally {
    switching = false
  }
}
function stopPreviewRequest() {
  clearInterval(boundaryTimer)
  nextLoop = undefined
  player.cancelPendingLoop()
  previewId++
  clearTimeout(loopTimer)
  loopWanted = false
}
async function playRange() {
  if (loopBusy || !selection) return
  loopBusy = true
  paint()
  try {
    while (loopWanted && selection) {
      loopWanted = false
      const id = previewId
      const { from, to }: Selection = selection
      try {
        const cut = capture.stats.qualityChanges?.find((t) => t > from + 0.04 && t < to - 0.04)
        let data: Result
        if (cut !== undefined) {
          const segs = await capture.renderSegments(from, to)
          if (id !== previewId || selection?.from !== from || selection?.to !== to) continue
          const compat: { blob: Blob; encoded: boolean } = await request('compatible', {
            segments: segs.map((s) => ({ blob: s.blob, duration: s.end - s.start })),
          })
          data = {
            ...segs[0],
            blob: compat.blob,
            end: segs.at(-1)!.end,
            audio: segs.some((s) => s.audio),
            gaps: segs.reduce((sum, s) => sum + s.gaps, 0),
          }
        } else {
          data = await rendered.get(capture, { from, to })
        }
        if (id !== previewId || selection?.from !== from || selection?.to !== to) continue
        toast.hidden = true
        ffzPreview = !!data.processed
        if (data.audioWarning) notice(data.audioWarning)
        nextLoop = data
        boundaryTimer = window.setInterval(checkBoundary, 16)
        void checkBoundary()
      } catch (e) {
        if (id === previewId) {
          if (player.looping) player.live()
          notice(message(e))
        }
      }
    }
  } finally {
    loopBusy = false
    paint()
  }
}
function loopRange(delay = 0) {
  stopPreviewRequest()
  player.releaseLoop()
  wanted = undefined
  loopTimer = window.setTimeout(() => {
    loopWanted = true
    void playRange()
  }, delay)
}
function openEditor() {
  if (selection) return
  const s = status()
  if (s.end - s.start < minLength) throw Error('Waiting for video…')
  selection = selectAt(s.start, s.end, s.position, s.qualityChanges)
  view = openView(s.start, s.end, selection.marker)
  capture.holdForClip(s.start)
  editor.hidden = false
  toast.hidden = true
  ensureAnimating()
  loopRange()
}
function closeEditor() {
  if (!selection) return
  if (exporting && activeExportId) {
    void request('cancel-compatible', { jobId: activeExportId }).catch(() => {})
    activeExportId = 0
    exporting = false
    exportMode = ''
    exportProgress = 0
  }
  stopPreviewRequest()
  rendered.clear()
  wanted = undefined
  drag = selection = undefined
  capture.holdForClip()
  editor.hidden = true
  tip.hidden = true
  paint()
}
const textAt = (s: string) => document.querySelector(s)?.textContent?.trim() || ''
async function saveClip() {
  if (!selection || exporting) return
  const selected = selection
  const { from, to } = selected
  const s = status()
  if (from < s.start - 0.04 || to > s.end + 0.04 || to - from < minLength - 0.001)
    throw Error('Move the range inside the available video.')
  const meta = {
    channel: s.channel,
    title: textAt('[data-a-target="stream-title"]') || document.title,
    category: textAt('[data-a-target="stream-game-link"],[data-a-target="stream-game-name"]'),
  }
  const recorded = Date.now() - Math.max(0, s.end - to) * 1000
  const jobId = ++exportSerial
  activeExportId = jobId
  exporting = true
  exportMode = 'clip'
  exportProgress = 0
  paint()
  try {
    const segs = await capture.renderSegments(from, to)
    if (selection !== selected || activeExportId !== jobId) return
    const result: Result =
      segs.length === 1
        ? await rendered.get(capture, { from, to })
        : {
            ...segs[0],
            end: segs.at(-1)!.end,
            audio: segs.some((s) => s.audio),
            gaps: segs.reduce((sum, s) => sum + s.gaps, 0),
          }
    if (selection !== selected || activeExportId !== jobId) return
    let outBlob = result.blob
    let reencoded = false
    try {
      const payload =
        segs.length === 1
          ? { segments: [{ blob: result.blob, duration: result.end - result.start }], jobId }
          : { segments: segs.map((s) => ({ blob: s.blob, duration: s.end - s.start })), jobId }
      const compat: { blob: Blob; encoded: boolean } = await request('compatible', payload)
      if (selection !== selected || activeExportId !== jobId) return
      if (compat.blob?.size) {
        outBlob = compat.blob
        reencoded = compat.encoded
      }
    } catch (e) {
      if (selection !== selected || activeExportId !== jobId) return
      if (segs.length > 1) {
        const cuts = (s.qualityChanges ?? [])
          .filter((t) => t > from + 0.04 && t < to - 0.04)
          .map((t) => stamp(t - view.origin))
        const where = cuts.length ? ` (at ${cuts.join(', ')})` : ''
        throw Error(`Could not stitch clips across quality change${where}: ${message(e)}`)
      }
      // Fall back to the lossless remuxed clip if compatible encoding is unavailable.
    }
    if (selection !== selected || activeExportId !== jobId) return
    const downloadId: number = await request('export', {
      meta,
      recorded,
      quality: result.quality,
      blob: outBlob,
    })
    if (selection === selected) {
      closeEditor()
      player.live()
    }
    notice(
      'Clip saved',
      `${meta.channel} · ${stamp(result.end - result.start)} · ${result.quality} · ${size(outBlob.size)}${result.audio ? '' : ' · No audio'}${result.gaps ? ' · Gap skipped' : ''}${result.processed ? ' · FFZ audio' : result.audioWarning ? ' · ' + result.audioWarning : ''}${reencoded ? '' : ' · Source copy'}`,
      downloadId,
    )
  } finally {
    if (activeExportId === jobId) {
      activeExportId = 0
      exporting = false
      exportMode = ''
      exportProgress = 0
      paint()
    }
  }
}
async function saveAllBuffer() {
  if (exporting) return
  const s = status()
  if (!s.active) throw Error('Recording is not active on this channel.')
  if (s.end - s.start < minLength) throw Error('Waiting for video…')
  const meta = {
    channel: s.channel,
    title: textAt('[data-a-target="stream-title"]') || document.title,
    category: textAt('[data-a-target="stream-game-link"],[data-a-target="stream-game-name"]'),
  }
  const recorded = Date.now()
  const jobId = ++exportSerial
  activeExportId = jobId
  exporting = true
  exportMode = 'all'
  exportProgress = 0
  paint()
  try {
    const segs = await capture.renderSegments(s.start, s.end, true)
    if (activeExportId !== jobId) return
    const result = {
      start: segs[0].start,
      end: segs.at(-1)!.end,
      quality: segs.at(-1)!.quality,
      audio: segs.some((seg) => seg.audio),
      gaps: segs.reduce((sum, seg) => sum + seg.gaps, 0),
    }
    let outBlob = segs[0].blob
    let reencoded = false
    if (segs.length > 1) {
      if (!selection) notice('Saving full buffer…', 'Stitching across quality change…')
      try {
        const compat: { blob: Blob; encoded: boolean } = await request('compatible', {
          segments: segs.map((seg) => ({ blob: seg.blob, duration: seg.end - seg.start })),
          jobId,
        })
        if (activeExportId !== jobId) return
        if (compat.blob?.size) {
          outBlob = compat.blob
          reencoded = compat.encoded
        }
      } catch (e) {
        if (activeExportId !== jobId) return
        const cuts = (s.qualityChanges ?? [])
          .filter((t) => t > result.start + 0.04 && t < result.end - 0.04)
          .map((t) => stamp(t - result.start))
        const where = cuts.length ? ` (at ${cuts.join(', ')})` : ''
        throw Error(`Could not stitch full buffer across quality change${where}: ${message(e)}`)
      }
    }
    let processed = false
    let audioWarning = ''
    const profile = capture.p.ffz ? ffz(capture.video) : undefined
    if (profile && result.audio) {
      if (!selection) notice('Saving full buffer…', 'Applying FFZ audio compressor…')
      try {
        const compressed: Blob = await request('compress', {
          profile,
          blob: outBlob,
          duration: result.end - result.start,
        })
        if (activeExportId !== jobId) return
        if (!compressed?.size) throw Error('Empty audio export')
        outBlob = compressed
        processed = true
      } catch {
        if (activeExportId !== jobId) return
        audioWarning = 'FFZ processing unavailable · original audio'
      }
    }
    if (activeExportId !== jobId) return
    const downloadId: number = await request('export', {
      meta,
      recorded,
      quality: result.quality,
      blob: outBlob,
      saveAs: false,
    })
    notice(
      'Full buffer saved',
      `${meta.channel} · ${hms(result.end - result.start)} · ${result.quality} · ${size(outBlob.size)}${result.audio ? '' : ' · No audio'}${result.gaps ? ' · Gap skipped' : ''}${processed ? ' · FFZ audio' : audioWarning ? ' · ' + audioWarning : ''}${reencoded ? ' · Stitched' : ' · Lossless'}`,
      downloadId,
      true,
    )
  } finally {
    if (activeExportId === jobId) {
      activeExportId = 0
      exporting = false
      exportMode = ''
      exportProgress = 0
      paint()
    }
  }
}
async function action(a: string) {
  try {
    const s = status()
    switch (a) {
      case 'toggle':
        capture.toggle()
        scan()
        break
      case 'back':
      case 'forward': {
        const target = s.position + (a === 'back' ? -1 : 1) * capture.p.step
        const hitStart = a === 'back' && target <= s.start + 0.05
        if (!selection || target < selection.from || target >= selection.to) stopPreviewRequest()
        await player.seek(target)
        if (hitStart) {
          atBufferStart = true
          notifyBufferEnd(status())
        } else if (a === 'forward') {
          atBufferStart = false
        }
        if (selection) reveal(view, player.position ?? s.end, s.start, s.end)
        break
      }
      case 'live':
        stopPreviewRequest()
        atBufferStart = false
        player.live()
        if (selection) reveal(view, s.end, s.start, s.end)
        break
      case 'moveHere':
        if (selection) {
          const width = Math.min(selection.to - selection.from, s.end - s.start)
          const left = view.left,
            right = left + view.span
          const center = s.position >= left && s.position <= right ? s.position : left + view.span / 2
          const from = bound(center - width / 2, s.start, s.end - width)
          selection.from = from
          selection.to = from + width
          void preview(from)
          loopRange()
        }
        break
      case 'clip':
        openEditor()
        break
      case 'cancel':
        closeEditor()
        player.live()
        break
      case 'mute':
        player.toggleMute()
        break
      case 'play':
        await player.toggle()
        break
      case 'export':
        await saveClip()
        break
      case 'saveAll':
        await saveAllBuffer()
        break
    }
    paint()
    return { message: '' }
  } catch (e) {
    notice(message(e))
    return { message: message(e) }
  }
}
const stopEvent = (e: Event) => e.stopPropagation()
for (const target of [dock, toast]) {
  for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'auxclick', 'dblclick', 'keydown', 'keyup', 'keypress'])
    target.addEventListener(type, stopEvent)
}
dock.addEventListener('click', (e) => {
  e.stopPropagation()
  const button = (e.target as HTMLElement).closest('button')
  const a = button?.dataset.cmd
  if (a) {
    if (e.detail > 0) button.blur()
    void action(a)
  }
})
dragHandle.onpointerdown = (e) => {
  if (selection || e.button !== 0) return
  e.preventDefault()
  e.stopPropagation()
  const hostRect = host.getBoundingClientRect()
  const dockRect = dock.getBoundingClientRect()
  toolbarDrag = {
    id: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    baseLeft: dockRect.left - hostRect.left,
    baseTop: dockRect.top - hostRect.top,
    moved: false,
  }
  dock.classList.add('dragging')
  dragHandle.setPointerCapture(e.pointerId)
}
dragHandle.onpointermove = (e) => {
  if (!toolbarDrag || e.pointerId !== toolbarDrag.id || selection) return
  const dx = e.clientX - toolbarDrag.startX
  const dy = e.clientY - toolbarDrag.startY
  if (!toolbarDrag.moved && Math.hypot(dx, dy) < 2) return
  toolbarDrag.moved = true
  const { maxX, maxY } = dockBounds()
  const cx = bound(toolbarDrag.baseLeft + dx, dockPad, maxX)
  const cy = bound(toolbarDrag.baseTop + dy, dockPad, maxY)
  dockPos = {
    x: maxX > dockPad ? (cx - dockPad) / (maxX - dockPad) : 0,
    y: maxY > dockPad ? (cy - dockPad) / (maxY - dockPad) : 1,
  }
  applyDockPos()
}
function endToolbarDrag() {
  if (!toolbarDrag) return
  const moved = toolbarDrag.moved
  toolbarDrag = undefined
  dock.classList.remove('dragging')
  if (moved && dockPos) void chrome.storage.local.set({ dockPos })
}
dragHandle.onpointerup = (e) => {
  if (toolbarDrag?.id === e.pointerId) endToolbarDrag()
}
dragHandle.onpointercancel = dragHandle.onlostpointercapture = endToolbarDrag
dragHandle.ondblclick = (e) => {
  if (selection) return
  e.preventDefault()
  e.stopPropagation()
  dockPos = undefined
  applyDockPos()
  void chrome.storage.local.remove('dockPos')
}
let scrubDrag: { id: number; ratio: number } | undefined
let scrubWanted: number | undefined,
  scrubBusy = false
function scrubRatio(clientX: number) {
  const rect = scrubTrack.getBoundingClientRect()
  return rect.width > 0 ? bound((clientX - rect.left) / rect.width, 0, 1) : 1
}
function showScrubTip(ratio: number, s = status()) {
  const total = Math.max(0, s.end - s.start)
  const behind = Math.max(0, (1 - ratio) * total)
  scrubTip.hidden = false
  scrubTip.style.left = bound(ratio, 0.06, 0.94) * 100 + '%'
  scrubTip.textContent = ratio >= 0.992 ? 'Live' : '−' + clock(behind)
}
async function scrubSeek(target: number, hitStart = false) {
  scrubWanted = target
  if (hitStart) {
    atBufferStart = true
    notifyBufferEnd(status())
  } else {
    atBufferStart = false
  }
  if (scrubBusy) return
  scrubBusy = true
  try {
    while (scrubWanted != null && !selection) {
      const at = scrubWanted
      scrubWanted = undefined
      await player.seek(at)
    }
  } catch (e) {
    notice(message(e))
  } finally {
    scrubBusy = false
  }
}
scrubTrack.onpointerdown = (e) => {
  if (selection || e.button !== 0) return
  e.preventDefault()
  e.stopPropagation()
  const ratio = scrubRatio(e.clientX)
  const s = status()
  scrubDrag = { id: e.pointerId, ratio }
  scrubTrack.classList.add('active')
  scrubTrack.setPointerCapture(e.pointerId)
  showScrubTip(ratio, s)
  drawScrubber(s)
  const target = s.start + ratio * (s.end - s.start)
  void scrubSeek(target, ratio <= 0.008)
}
scrubTrack.onpointermove = (e) => {
  if (selection) return
  const ratio = scrubRatio(e.clientX)
  const s = status()
  showScrubTip(ratio, s)
  if (!scrubDrag || e.pointerId !== scrubDrag.id) return
  scrubDrag.ratio = ratio
  drawScrubber(s)
  const target = s.start + ratio * (s.end - s.start)
  void scrubSeek(target, ratio <= 0.008)
}
function endScrubDrag() {
  if (!scrubDrag) return
  const hitStart = scrubDrag.ratio <= 0.008
  scrubDrag = undefined
  scrubTrack.classList.remove('active')
  scrubTip.hidden = true
  if (hitStart) notifyBufferEnd(status())
}
scrubTrack.onpointerup = (e) => {
  if (scrubDrag?.id === e.pointerId) endScrubDrag()
}
scrubTrack.onpointercancel = scrubTrack.onlostpointercapture = endScrubDrag
scrubTrack.onpointerleave = () => {
  if (!scrubDrag) scrubTip.hidden = true
}
scrubTrack.onkeydown = (e) => {
  if (selection || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
  e.preventDefault()
  e.stopPropagation()
  const s = status()
  const step = e.shiftKey ? capture.p.step : Math.min(capture.p.step, 2)
  const target =
    e.key === 'Home'
      ? s.start
      : e.key === 'End'
        ? s.end
        : (player.position ?? s.end) + (e.key === 'ArrowLeft' ? -step : step)
  const hitStart = (e.key === 'ArrowLeft' || e.key === 'Home') && target <= s.start + 0.05
  void scrubSeek(target, hitStart)
}
rate.onchange = () => player.setRate(Number(rate.value))
stepSelect.onchange = () => {
  const next = seekStep(Number(stepSelect.value))
  capture.p = { ...capture.p, step: next }
  paint()
  void prefs().then((current) => chrome.storage.local.set({ settings: { ...current, step: next } }))
}
rate.onkeydown = stepSelect.onkeydown = (event) => event.stopPropagation()
function paintVolume() {
  const percent = Math.round(player.volume * 100)
  const label = percent + '%'
  if (volume.getAttribute('aria-valuetext') === label) return
  volume.value = String(percent)
  volume.title = 'Volume · ' + label
  volume.setAttribute('aria-valuetext', label)
  volume.style.setProperty('--level', label)
  displayButton('mute', percent ? 'volume' : 'muted', percent ? 'Mute' : 'Unmute')
  cmd('mute').setAttribute('aria-pressed', String(!percent))
}
volume.oninput = () => {
  player.setVolume(volume.valueAsNumber / 100)
  paintVolume()
}
volume.onkeydown = (event) => event.stopPropagation()
function displayButton(id: string, glyph: string, title: string) {
  const b = cmd(id)
  if (b.dataset.icon !== glyph) {
    b.dataset.icon = glyph
    b.replaceChildren(icon(glyph))
  }
  b.title = title
  b.setAttribute('aria-label', title)
}
function paint() {
  if (!mounted) return
  const s = status(),
    editing = !!selection
  dock.hidden = !editing && !s.replay
  dock.classList.toggle('editing', editing)
  scrubber.hidden = editing || !s.replay
  if (editing || !capture.p.controls) clipButton.place()
  else clipButton.place(mounted, s.replay ? transport : undefined)
  clipButton.button.disabled = s.end - s.start < minLength
  clipButton.button.title = `${extensionName} · Clip · ${clock(s.end - s.start)} available${capture.p.keys.clip ? ' · ' + capture.p.keys.clip : ''}`
  if (!s.replay && !editing) {
    stopAnimating()
    atBufferStart = false
    return
  }
  syncBounds()
  cmd('back').title = 'Back ' + stepLabel(capture.p.step)
  cmd('forward').title = 'Forward ' + stepLabel(capture.p.step)
  cmd('forward').disabled = liveButton.disabled = !s.replay
  displayButton('play', player.paused ? 'play' : 'pause', player.paused ? 'Play' : 'Pause')
  paintVolume()
  const preparing = editing && loopBusy
  get('#looping').hidden = !preparing && !player.looping && !nextLoop
  get('#looping').textContent = preparing ? 'Preparing…' : ffzPreview ? '↻ Loop · FFZ' : '↻ Loop'
  rate.disabled = !s.replay
  rate.value = String(player.rate)
  const stepVal = String(capture.p.step)
  if (stepSelect.value !== stepVal) stepSelect.value = stepVal
  if (editing) draw()
  else {
    moveHereButton.hidden = true
    drawScrubber(s)
  }
  ensureAnimating()
}
function scrollByTime(seconds: number, room = false) {
  if (!selection || drag) return
  const s = status()
  pan(view, view.left + seconds, s.start, s.end, room)
  tip.hidden = true
  draw()
}
older.onclick = () => scrollByTime(-view.span * 0.75)
newer.onclick = () => scrollByTime(view.span * 0.75, true)
track.addEventListener(
  'wheel',
  (event) => {
    if (!selection || drag || event.ctrlKey || event.metaKey) return
    const dx = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
    if (!dx || (older.hidden && newer.hidden)) return
    event.preventDefault()
    event.stopPropagation()
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? track.clientWidth : 1
    scrollByTime((dx * unit * view.span) / track.clientWidth)
  },
  { passive: false },
)
let lastDraw = 0
function ensureAnimating() {
  if (!frame && (selection || (player.video && !dock.hidden))) frame = requestAnimationFrame(animate)
}
function stopAnimating() {
  if (frame) {
    cancelAnimationFrame(frame)
    frame = 0
  }
}
function drawScrubber(s = status()) {
  if (selection || !s.replay) return
  const total = Math.max(0.001, s.end - s.start)
  const ratio = scrubDrag ? scrubDrag.ratio : bound((s.position - s.start) / total, 0, 1)
  const pct = (ratio * 100).toFixed(2) + '%'
  scrubFill.style.width = pct
  scrubThumb.style.left = pct
  const startLabel = '−' + clock(total)
  if (scrubStart.textContent !== startLabel) scrubStart.textContent = startLabel
  const behind = Math.max(0, s.end - (s.start + ratio * total))
  const elapsed = '−' + clock(behind)
  if (elapsedTime.textContent !== elapsed) elapsedTime.textContent = elapsed
  const val = (ratio * total).toFixed(1)
  const max = total.toFixed(1)
  if (scrubTrack.getAttribute('aria-valuetext') !== elapsed || scrubTrack.getAttribute('aria-valuemax') !== max) {
    scrubTrack.setAttribute('aria-valuemin', '0')
    scrubTrack.setAttribute('aria-valuemax', max)
    scrubTrack.setAttribute('aria-valuenow', val)
    scrubTrack.setAttribute('aria-valuetext', elapsed)
  }
  if (!scrubDrag && player.position !== undefined) {
    if (player.position > s.start + 0.6) atBufferStart = false
    else if (!atBufferStart && total >= capture.p.window - 2 && player.position <= s.start + 0.15) {
      atBufferStart = true
      notifyBufferEnd(s)
    }
  }
}
function animate(now = performance.now()) {
  frame = 0
  if (!selection && (!player.video || dock.hidden)) return
  const interval = selection ? 1000 / 30 : 1000 / 15
  if (now - lastDraw >= interval) {
    if (selection) {
      if (drag?.moved) {
        // Keep selecting beyond an edge even if the mouse is held still.
        const rect = track.getBoundingClientRect()
        const edge =
          bound((drag.cursor - rect.right + 10) / 30, 0, 1) - bound((rect.left + 10 - drag.cursor) / 30, 0, 1)
        if (edge && Math.sign(edge) === Math.sign(drag.cursor - drag.x)) {
          const s = status()
          const old = view.left
          const distance = edge * Math.min(20, view.span * 0.45) * Math.min(0.08, (now - lastDraw) / 1000)
          const limit = edge > 0 ? Math.max(old, s.end - view.span) : old
          view.left = bound(old + distance, s.start, limit)
          if (old !== view.left || (edge > 0 && drag.part !== 'seek')) updateDrag(drag)
        }
      }
      draw()
    } else {
      drawScrubber()
    }
    lastDraw = now
  }
  frame = requestAnimationFrame(animate)
}
function draw() {
  const clip = selection
  if (!clip) return
  const { start, end, position: pos, replay } = status()
  view.left = Math.max(view.left, start)
  const right = view.left + view.span
  const { origin, left } = view
  const percent = (v: number) => 100 * fraction(view, v) + '%'
  const within = (t: number) => t >= left && t <= right
  const offscreen = clip.to < left || clip.from > right
  const outside = pos < clip.from || pos > clip.to
  moveHereButton.hidden = !offscreen && !outside
  const expired = clip.from < start - 0.04 || clip.to > end + 0.04 || clip.to - clip.from < minLength - 0.001
  // Only pan on user input or when the oldest retained frame is discarded.
  // Move the live fill and the playhead independently of the range.
  older.hidden = left <= start + 0.001
  newer.hidden = end <= right + 0.001
  liveButton.disabled = !replay && newer.hidden
  future.hidden = end >= right
  future.style.left = percent(end)
  strip.hidden = clip.from > right || (clip.to < left && !(expired && older.hidden))
  strip.style.left = percent(clip.from)
  strip.style.right = 100 * (1 - fraction(view, clip.to)) + '%'
  leftHandle.hidden = clip.from < left && !older.hidden
  rightHandle.hidden = clip.to > right
  needle.hidden = !within(pos)
  needle.style.left = percent(pos)
  marker.hidden = !within(clip.marker)
  marker.style.left = percent(clip.marker)
  const elapsed = stamp(pos - origin) + ' / ' + stamp(end - origin)
  if (elapsedTime.textContent !== elapsed) elapsedTime.textContent = elapsed
  const point = clip.marker < start ? 'Clip point expired' : 'Clip point ' + stamp(clip.marker - origin)
  const times = expired
    ? 'Range expired · move to adjust'
    : stamp(clip.from - origin) + ' – ' + stamp(clip.to - origin)
  if (clipPoint.textContent !== point) clipPoint.textContent = point
  if (span.textContent !== times) span.textContent = times
  const pct = Math.round(bound(exportProgress, 0, 1) * 100)
  const savingClip = exporting && exportMode === 'clip'
  const savingAll = exporting && exportMode === 'all'
  const label = savingClip
    ? pct > 0
      ? `Saving… ${pct}%`
      : 'Preparing…'
    : 'Save clip · ' + stamp(clip.to - clip.from)
  if (saveButton.textContent !== label) saveButton.textContent = label
  saveButton.classList.toggle('saving', savingClip)
  saveButton.style.setProperty('--progress', savingClip ? pct + '%' : '0%')
  saveButton.disabled = expired || exporting || !!drag
  const allLabel = savingAll
    ? pct > 0
      ? `Saving… ${pct}%`
      : 'Saving all…'
    : 'Save All ' + hms(end - start)
  if (saveAllButton.textContent !== allLabel) saveAllButton.textContent = allLabel
  const allTitle = `Save entire buffered history to Downloads${capture.p.keys.saveAll ? ' · ' + capture.p.keys.saveAll : ''}`
  if (saveAllButton.title !== allTitle) saveAllButton.title = allTitle
  saveAllButton.classList.toggle('saving', savingAll)
  saveAllButton.style.setProperty('--progress', savingAll ? pct + '%' : '0%')
  saveAllButton.disabled = end - start < minLength || exporting || !!drag
  const max = (end - origin).toFixed(1)
  for (const [el, t] of [
    [leftHandle, clip.from],
    [rightHandle, clip.to],
    [playhead, pos],
  ] as const) {
    const v = stamp(t - origin)
    if (el.getAttribute('aria-valuetext') !== v || el.getAttribute('aria-valuemax') !== max) {
      el.setAttribute('aria-valuemin', (start - origin).toFixed(1))
      el.setAttribute('aria-valuemax', max)
      el.setAttribute('aria-valuenow', (bound(t, start, end) - origin).toFixed(1))
      el.setAttribute('aria-valuetext', v)
    }
  }
}

function timeAt(x: number) {
  const rect = track.getBoundingClientRect(),
    { start, end } = status()
  return timeOnView(view, (x - rect.left) / rect.width, start, end)
}
function hint(t: number) {
  tip.hidden = false
  tip.style.left = bound(fraction(view, t), 0.05, 0.95) * 100 + '%'
  tip.textContent = stamp(t - view.origin)
}
let wanted: number | undefined,
  previewing = false
async function preview(t: number) {
  if (!selection || t < selection.from || t >= selection.to) stopPreviewRequest()
  wanted = t
  if (previewing) return
  previewing = true
  try {
    while (wanted != null && selection) {
      const at = wanted
      wanted = undefined
      await player.seek(at)
    }
  } catch (e) {
    notice(message(e))
  } finally {
    previewing = false
  }
}
track.onpointerdown = (e) => {
  if (!selection || e.button !== 0 || exporting || drag) return
  e.preventDefault()
  e.stopPropagation()
  const part = ((e.target as HTMLElement).closest<HTMLElement>('[data-handle]')?.dataset.handle ||
    'seek') as Handle
  if (part === 'from' || part === 'to')
    (part === 'from' ? leftHandle : rightHandle).focus({ preventScroll: true })
  drag = {
    id: e.pointerId,
    part,
    x: e.clientX,
    cursor: e.clientX,
    left: view.left,
    initial: { ...selection },
    moved: false,
  }
  track.setPointerCapture(e.pointerId)
}
track.onpointermove = (e) => {
  if (!selection) return
  if (!drag) {
    hint(timeAt(e.clientX))
    return
  }
  const d = drag
  if (e.pointerId !== d.id) return
  if (!d.moved && Math.abs(e.clientX - d.x) < 3) return
  if (!d.moved && d.part !== 'seek') {
    stopPreviewRequest()
    player.releaseLoop()
  }
  d.moved = true
  d.cursor = e.clientX
  updateDrag(d)
  draw()
}
function updateDrag(d: Drag) {
  if (!selection) return
  if (d.part === 'seek') {
    const t = timeAt(d.cursor)
    hint(t)
    void preview(t)
    return
  }
  const { start, end } = status()
  const delta = ((d.cursor - d.x) * view.span) / track.getBoundingClientRect().width + view.left - d.left
  const change = adjust(d.initial, d.part, delta, start, end)
  Object.assign(selection, change)
  hint(d.part === 'to' ? change.to : change.from)
}
track.onpointerup = (e) => {
  if (!drag || drag.id !== e.pointerId || !selection) return
  const { moved, part } = drag,
    t = timeAt(e.clientX)
  drag = undefined
  tip.hidden = true
  if (moved && part !== 'seek') {
    const target =
      part === 'to'
        ? player.paused
          ? Math.max(selection.from, selection.to - 0.05)
          : Math.max(selection.from, selection.to - 1.5)
        : selection.from
    void preview(target)
    loopRange()
  }
  else if (!moved && (part === 'move' || part === 'seek')) void preview(t)
  draw()
}
track.onlostpointercapture = () => {
  drag = undefined
  tip.hidden = true
}
track.onpointerleave = () => {
  if (!drag) tip.hidden = true
}
track.onkeydown = (e) => {
  if (!selection || exporting || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return
  const part = (e.target as HTMLElement).dataset.handle as Handle
  if (!part) return
  e.preventDefault()
  e.stopPropagation()
  const { start, end } = status()
  const delta = (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 1 : 0.1)
  if (part === 'seek') {
    const t = bound((player.position ?? end) + delta, start, end)
    reveal(view, t, start, end)
    void preview(t)
  } else {
    Object.assign(selection, adjust(selection, part, delta, start, end))
    reveal(view, part === 'from' ? selection.from : selection.to, start, end)
    loopRange(120)
  }
  draw()
}
function scan() {
  if (!ready) return
  const channel = channelAt(location.href)
  if (channel !== lastChannel) {
    switchSrc = lastChannel && channel ? capture.video?.currentSrc || '' : ''
    lastChannel = channel
    lastSourceCheck = Date.now()
    closeEditor()
    player.live()
    toast.hidden = true
  }
  const video = channel ? findPlayer() : undefined
  const root = video?.closest(playerSelector) ?? video?.parentElement ?? undefined
  if (root !== mounted || (root && !host.isConnected)) {
    mounted = root
    lastCutBottom = -1
    if (root) root.append(host)
    else {
      clipButton.place()
      host.remove()
    }
  }
  if (switchSrc && (switchSrc !== video?.currentSrc || Date.now() - lastSourceCheck > 5000)) switchSrc = ''
  capture.tick(channel, switchSrc ? undefined : video)
  if ((player.video || selection) && (!capture.active || !capture.stats.end)) {
    closeEditor()
    player.live()
  }
  if (player.video) player.syncAudio()
  paint()
}
let queued = false
const schedule = () => {
  if (!queued) {
    queued = true
    window.setTimeout(() => {
      queued = false
      scan()
    }, 150)
  }
}
const observer = new MutationObserver((list) => {
  if (
    list.some((m) =>
      [...m.addedNodes, ...m.removedNodes].some(
        (node) =>
          node instanceof Element &&
          (node.matches('video,[data-a-target*="ad-"],[data-test-selector*="ad-"]') ||
            node.querySelector('video') ||
            (mounted?.contains(m.target) &&
              (node.matches(controlSelector) || node.querySelector(controlSelector)))),
      ),
    )
  )
    schedule()
})
const ticker = setInterval(() => {
  if (!chrome.runtime?.id) {
    // A tab can outlive the extension that injected its controls.
    ready = false
    clearInterval(ticker)
    clearTimeout(toastTimer)
    observer.disconnect()
    lifetime.abort()
    mounted = undefined
    closeEditor()
    player.live()
    clipButton.place()
    host.remove()
    return
  }
  scan()
}, 1000)
const listener = { capture: true, signal: lifetime.signal }
document.addEventListener('playing', scan, listener)
document.addEventListener('loadedmetadata', scan, listener)
window.addEventListener('popstate', schedule, { signal: lifetime.signal })
window.addEventListener('resize', syncBounds, { passive: true, signal: lifetime.signal })
window.addEventListener('scroll', syncBounds, { passive: true, capture: true, signal: lifetime.signal })
const resizeObserver = new ResizeObserver(syncBounds)
resizeObserver.observe(host)
resizeObserver.observe(dock)
lifetime.signal.addEventListener('abort', () => resizeObserver.disconnect(), { once: true })
const blockedReplayCodes = new Set([
  'KeyJ',
  'KeyL',
  'KeyK',
  'KeyM',
  'Space',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'Comma',
  'Period',
  'Digit0',
  'Digit1',
  'Digit2',
  'Digit3',
  'Digit4',
  'Digit5',
  'Digit6',
  'Digit7',
  'Digit8',
  'Digit9',
  'MediaPlayPause',
  'MediaTrackPrevious',
  'MediaTrackNext',
])
function shadowControlHandlesKey(e: KeyboardEvent) {
  const focused = shadow.activeElement
  if (!focused) return false
  if (
    focused.matches('select,input,[role="slider"]') &&
    ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Space', 'Enter'].includes(e.code)
  )
    return true
  if (focused.matches('button') && (e.code === 'Space' || e.code === 'Enter')) return true
  return false
}
window.addEventListener(
  'keydown',
  (e) => {
    if (
      !e.isTrusted ||
      document.visibilityState === 'hidden' ||
      !capture.channel ||
      e.defaultPrevented ||
      e.isComposing ||
      isTyping(e)
    )
      return
    if (e.key === 'Escape' && selection) {
      e.preventDefault()
      e.stopImmediatePropagation()
      void action('cancel')
      return
    }
    const k = keyName(e),
      a = actions.find((a) => k && capture.p.keys[a] === k)
    if (a) {
      e.preventDefault()
      e.stopImmediatePropagation()
      if (!e.repeat || a === 'back' || a === 'forward') void action(a)
      return
    }
    if ((player.active || selection) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (shadowControlHandlesKey(e)) return
      if (blockedReplayCodes.has(e.code)) {
        e.preventDefault()
        e.stopImmediatePropagation()
        if (!e.shiftKey && !e.repeat) {
          if (e.code === 'Space' || e.code === 'KeyK' || e.code === 'MediaPlayPause') void action('play')
          else if (e.code === 'KeyM') void action('mute')
        }
      }
    }
  },
  listener,
)
const blockReplayKey = (e: KeyboardEvent) => {
  if (
    !e.isTrusted ||
    document.visibilityState === 'hidden' ||
    !capture.channel ||
    e.isComposing ||
    isTyping(e) ||
    e.ctrlKey ||
    e.metaKey ||
    e.altKey ||
    !(player.active || selection)
  )
    return
  if (shadowControlHandlesKey(e)) return
  if (blockedReplayCodes.has(e.code)) {
    e.preventDefault()
    e.stopImmediatePropagation()
  }
}
window.addEventListener('keyup', blockReplayKey, listener)
window.addEventListener('keypress', blockReplayKey, listener)
chrome.runtime.onMessage.addListener((m, _sender, respond) => {
  if (m.op === 'status') {
    respond(status())
    return
  }
  if (m.op === 'export-progress' && exporting) {
    exportProgress = Number(m.progress) || 0
    if (!selection && exportMode === 'all' && exportProgress > 0) {
      notice('Saving full buffer…', `Stitching across quality change… ${Math.round(bound(exportProgress, 0, 1) * 100)}%`)
    }
    paint()
    return
  }
  if (m.op === 'action') {
    void action(m.command).then(respond)
    return true
  }
})
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  if ('dockPos' in changes) {
    dockPos = validDockPos(changes.dockPos.newValue)
    applyDockPos()
  }
  if (changes.settings)
    void prefs().then((p) => {
      const updateLoop = (loopBusy || !!nextLoop || player.looping) && capture.p.ffz !== p.ffz
      capture.configure(p)
      if (updateLoop && selection) loopRange()
      scan()
    })
})
void Promise.all([prefs(), chrome.storage.local.get('dockPos')]).then(([p, saved]) => {
  dockPos = validDockPos(saved.dockPos)
  capture.configure(p)
  ready = true
  observer.observe(document, { childList: true, subtree: true })
  scan()
})
