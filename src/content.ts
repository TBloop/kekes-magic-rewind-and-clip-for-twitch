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
      { class: 'scrubber' },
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
        el('div', { class: 'scrub-clip', hidden: true }),
        el('div', { class: 'scrub-thumb' }),
        el('output', { class: 'scrub-tip', hidden: true }),
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'live-pill',
          'data-cmd': 'live',
          'data-live': 'false',
          title: 'Jump to live',
        },
        el('i'),
        'Live',
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'close-dock',
          'data-cmd': 'close',
          'aria-label': 'Close toolbar',
          title: 'Close toolbar · Esc',
        },
        svgEl(
          'svg',
          {
            width: 12,
            height: 12,
            viewBox: '0 0 12 12',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': 1.8,
            'stroke-linecap': 'round',
            'aria-hidden': 'true',
          },
          svgEl('path', { d: 'M2.5 2.5 9.5 9.5M9.5 2.5 2.5 9.5' }),
        ),
      ),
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
      el(
        'div',
        { class: 'stepper' },
        btn('back', 'Rewind'),
        btn('play', 'Play or pause', 'pause'),
        btn('forward', 'Forward'),
      ),
      el(
        'div',
        { class: 'position' },
        el('span', { id: 'elapsed' }),
        el(
          'button',
          {
            type: 'button',
            class: 'clip-toggle',
            'data-cmd': 'toggleEditor',
            'aria-expanded': 'false',
            'aria-label': 'Expand clip timeline',
          },
          svgEl(
            'svg',
            {
              class: 'slate-icon',
              width: 17,
              height: 17,
              viewBox: '0 0 20 20',
              fill: 'none',
              stroke: 'currentColor',
              'stroke-width': 1.65,
              'stroke-linecap': 'round',
              'stroke-linejoin': 'round',
              'aria-hidden': 'true',
            },
            svgEl('rect', { x: 2.5, y: 3.5, width: 15, height: 13.5, rx: 2.2 }),
            svgEl('path', { d: 'M2.5 7.5h15' }),
            svgEl('path', { d: 'M7 3.5 5.3 7.5' }),
            svgEl('path', { d: 'M12.2 3.5 10.5 7.5' }),
            svgEl('path', { class: 'slate-h', d: 'M7.5 12.2h5' }),
            svgEl('path', { class: 'slate-v', d: 'M10 9.7v5' }),
          ),
          el('span', { class: 'toggle-label' }, 'Expand'),
        ),
      ),
    ),
    el(
      'div',
      { class: 'editor', hidden: true },
      el(
        'div',
        { class: 'timeline' },
        el(
          'button',
          {
            class: 'pan older',
            'aria-label': 'Show earlier video',
            title: 'Show earlier video',
            hidden: true,
          },
          icon('down'),
        ),
        el(
          'div',
          { class: 'track', 'aria-label': 'Clip timeline' },
          el('div', { class: 'strip' }),
          el('div', { class: 'future', hidden: true }),
          el(
            'div',
            { class: 'selection', 'data-handle': 'move', title: 'Drag to move the clip, click to seek' },
            el('button', {
              class: 'grip left',
              'data-handle': 'from',
              role: 'slider',
              'aria-label': 'Clip start',
              title: 'Drag clip start',
            }),
            el('button', {
              class: 'grip right',
              'data-handle': 'to',
              role: 'slider',
              'aria-label': 'Clip end',
              title: 'Drag clip end',
            }),
          ),
          el('div', { class: 'marker' }),
          el(
            'div',
            { class: 'needle' },
            el('span', {
              role: 'slider',
              'aria-label': 'Playback position',
              tabindex: 0,
              'data-handle': 'seek',
            }),
          ),
          el('output', { hidden: true }),
        ),
        el(
          'button',
          { class: 'pan newer', 'aria-label': 'Show newer video', title: 'Show newer video', hidden: true },
          icon('down'),
        ),
      ),
      el(
        'div',
        { class: 'foot' },
        el('div', { class: 'times' }, el('span', { id: 'point' }), el('span', { id: 'span' })),
        el(
          'button',
          { type: 'button', 'data-cmd': 'moveHere', class: 'move-here', hidden: true },
          'Move clip selector here',
        ),
        el(
          'div',
          { class: 'finish' },
          el('button', { class: 'secondary', 'data-cmd': 'saveAll' }, 'Save All'),
          el('button', { class: 'primary', 'data-cmd': 'export' }, 'Save clip…'),
        ),
      ),
    ),
    el(
      'div',
      { class: 'save-bar', hidden: true },
      el(
        'div',
        { class: 'save-bar-head' },
        el('span', { class: 'save-label' }, 'Saving…'),
        el('span', { class: 'save-pct' }),
        el('button', { type: 'button', class: 'save-cancel', 'data-cmd': 'cancelSave' }, 'Cancel'),
      ),
      el(
        'div',
        {
          class: 'save-progress indeterminate',
          role: 'progressbar',
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-label': 'Saving progress',
        },
        el('div', { class: 'save-progress-fill' }),
      ),
    ),
    el('div', {
      class: 'resize-edge',
      'data-edge': 'n',
      'aria-label': 'Resize top edge',
      title: 'Drag to resize · Double-click to reset size',
    }),
    el('div', {
      class: 'resize-edge',
      'data-edge': 's',
      'aria-label': 'Resize bottom edge',
      title: 'Drag to resize · Double-click to reset size',
    }),
    el('div', {
      class: 'resize-edge',
      'data-edge': 'e',
      'aria-label': 'Resize right edge',
      title: 'Drag to resize · Double-click to reset size',
    }),
    el('div', {
      class: 'resize-edge',
      'data-edge': 'w',
      'aria-label': 'Resize left edge',
      title: 'Drag to resize · Double-click to reset size',
    }),
    el('div', {
      class: 'resize-edge',
      'data-edge': 'nw',
      'aria-label': 'Resize top-left corner',
      title: 'Drag to resize · Double-click to reset size',
    }),
    el('div', {
      class: 'resize-edge',
      'data-edge': 'ne',
      'aria-label': 'Resize top-right corner',
      title: 'Drag to resize · Double-click to reset size',
    }),
    el('div', {
      class: 'resize-edge',
      'data-edge': 'sw',
      'aria-label': 'Resize bottom-left corner',
      title: 'Drag to resize · Double-click to reset size',
    }),
    el(
      'div',
      {
        class: 'resize-edge resize-handle',
        'data-edge': 'se',
        role: 'separator',
        'aria-label': 'Resize bottom-right corner',
        title: 'Drag to resize · Double-click to reset size',
      },
      svgEl(
        'svg',
        {
          width: 11,
          height: 11,
          viewBox: '0 0 11 11',
          fill: 'none',
          stroke: 'currentColor',
          'stroke-width': 1.4,
          'stroke-linecap': 'round',
          'aria-hidden': 'true',
        },
        svgEl('path', { d: 'M6.5 10 10 6.5M2.5 10 10 2.5' }),
      ),
    ),
  ),
  el('div', { class: 'toast', role: 'status', hidden: true }),
  el(
    'div',
    {
      class: 'confirm-backdrop',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'cancel-save-title',
      hidden: true,
    },
    el(
      'div',
      { class: 'confirm-card' },
      el('h3', { id: 'cancel-save-title' }, 'Cancel saving?'),
      el('p', undefined, 'Are you sure you wish to cancel? All saving progress will be lost.'),
      el(
        'div',
        { class: 'confirm-actions' },
        el('button', { type: 'button', class: 'keep-btn', 'data-cmd': 'dismissCancelSave' }, 'Keep saving'),
        el('button', { type: 'button', class: 'danger-btn', 'data-cmd': 'confirmCancelSave' }, 'Yes, cancel'),
      ),
    ),
  ),
)
const get = <T extends HTMLElement = HTMLElement>(s: string) => shadow.querySelector<T>(s)!
const dock = get('.dock'),
  toast = get('.toast'),
  editor = get('.editor'),
  saveBar = get('.save-bar'),
  saveLabel = get('.save-label'),
  savePct = get('.save-pct'),
  saveProgressEl = get('.save-progress'),
  saveProgressFill = get('.save-progress-fill'),
  confirmBackdrop = get('.confirm-backdrop'),
  keepSavingBtn = get<HTMLButtonElement>('.keep-btn'),
  scrubTrack = get('.scrub-track'),
  scrubFill = get('.scrub-fill'),
  scrubClip = get('.scrub-clip'),
  scrubThumb = get('.scrub-thumb'),
  scrubTip = get('.scrub-tip'),
  scrubStart = get('.scrub-start'),
  toggleLabel = get('.toggle-label')
const resizeEdges = [...shadow.querySelectorAll<HTMLElement>('.resize-edge')]
const track = get('.track'),
  strip = get('.selection'),
  needle = get('.needle'),
  marker = get('.marker'),
  tip = get('.track output')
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
  moveHereButton = cmd('moveHere'),
  toggleEditorButton = cmd('toggleEditor')
const player = new Playback(capture, dock, paint, notice)
const clipButton = createClipButton(() => void action('clip'))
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
  applyDockGeometry()
}
type DockPos = { x: number; y: number }
type DockSize = { w?: number; h?: number; s?: number }
type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se'
const dockPad = 8
const minDockW = 380
const minTrackH = 38
const maxTrackH = 220
const minBarScale = 0.85
const maxBarScale = 1.3
let dockOpen = false
let dockPos: DockPos | undefined
let dockSize: DockSize | undefined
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
let resizeDrag:
  | {
      id: number
      edge: ResizeEdge
      el: HTMLElement
      startX: number
      startY: number
      baseLeft: number
      baseTop: number
      baseRight: number
      baseBottom: number
      baseWidth: number
      baseHeight: number
      baseTrackH: number
      baseScale: number
      expanded: boolean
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
function validDockSize(v: unknown): DockSize | undefined {
  if (!v || typeof v !== 'object') return undefined
  const { w, h, s } = v as { w?: unknown; h?: unknown; s?: unknown }
  const next: DockSize = {}
  if (typeof w === 'number' && Number.isFinite(w) && w >= minDockW) next.w = Math.round(w)
  if (typeof h === 'number' && Number.isFinite(h) && h >= minTrackH)
    next.h = Math.round(bound(h, minTrackH, maxTrackH))
  if (typeof s === 'number' && Number.isFinite(s) && s >= minBarScale)
    next.s = Number(bound(s, minBarScale, maxBarScale).toFixed(3))
  return next.w !== undefined || next.h !== undefined || next.s !== undefined ? next : undefined
}
function dockBounds() {
  const hostRect = host.getBoundingClientRect()
  const dockRect = dock.getBoundingClientRect()
  const visibleH = Math.max(dockRect.height + dockPad * 2, hostRect.height - Math.max(0, lastCutBottom))
  const maxX = Math.max(dockPad, hostRect.width - dockRect.width - dockPad)
  const maxY = Math.max(dockPad, visibleH - dockRect.height - dockPad)
  return { hostRect, dockRect, maxX, maxY, visibleH }
}
function applyDockGeometry() {
  if (dock.hidden) return
  if (exporting) {
    dock.style.width = ''
    dock.style.left = ''
    dock.style.top = ''
    dock.style.bottom = ''
    return
  }
  const hostRect = host.getBoundingClientRect()
  if (hostRect.width <= 0) return
  if (dockSize?.w !== undefined) {
    const maxW = Math.max(minDockW, Math.round(hostRect.width - dockPad * 2))
    const clampedW = Math.round(bound(dockSize.w, Math.min(minDockW, maxW), maxW))
    dock.style.width = clampedW + 'px'
  } else {
    dock.style.width = ''
  }
  if (dockSize?.h !== undefined) {
    dock.style.setProperty('--track-h', Math.round(bound(dockSize.h, minTrackH, maxTrackH)) + 'px')
  } else {
    dock.style.removeProperty('--track-h')
  }
  if (dockSize?.s !== undefined) {
    dock.style.setProperty('--bar-scale', String(bound(dockSize.s, minBarScale, maxBarScale)))
  } else {
    dock.style.removeProperty('--bar-scale')
  }
  if (!dockPos) {
    dock.style.left = ''
    dock.style.top = ''
    dock.style.bottom = ''
    return
  }
  const { dockRect, maxX, maxY } = dockBounds()
  if (dockRect.width <= 0) return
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
  exportStage = '',
  exportProgress = 0,
  activeExportId = '',
  exportAbort: AbortController | undefined,
  confirmCancelOpen = false,
  restoreDockAfterSaveAll = false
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
  if (/array ?buffer allocation failed/i.test(title)) {
    title = 'The browser couldn’t allocate memory for video.'
    detail = 'Retry with less buffered video. Reloading the extension clears rewind history in every tab.'
  }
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
  loopWanted = false
let nextLoop: Result | undefined
let boundaryTimer = 0
let switching = false
// Keep the current video playing through edits. The replacement MP4 only
// takes over at the new out point, or when the old file runs out of frames.
async function checkBoundary() {
  if (!selection || switching || player.paused || drag?.moved) return
  const pos = player.position ?? capture.edge()
  const ended = player.video?.ended
  if (pos < selection.to && !ended) return
  if (!nextLoop) {
    if (selection.to - selection.from <= 120) return
    switching = true
    try {
      await player.seek(selection.from, false)
    } catch (e) {
      notice(message(e))
    } finally {
      switching = false
    }
    return
  }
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
  rendered.clear()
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
        // Avoid pre-rendering multi-minute/multi-GB loop preview MP4s in the background;
        // rolling MSE playback handles long selections immediately without blocking Save.
        if (to - from > 120) {
          const pos = player.position ?? capture.edge()
          const target = pos >= from && pos < to - 0.1 ? pos : from
          if (!player.video || pos < from || pos >= to - 0.1) await player.seek(target, player.paused)
          if (id !== previewId || selection?.from !== from || selection?.to !== to) continue
          clearInterval(boundaryTimer)
          boundaryTimer = window.setInterval(checkBoundary, 60)
          continue
        }
        const data = await rendered.get(capture, { from, to })
        if (id !== previewId || selection?.from !== from || selection?.to !== to) continue
        toast.hidden = true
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
  dockOpen = true
  selection = selectAt(s.start, s.end, s.position, s.qualityChanges)
  view = openView(s.start, s.end, selection.marker)
  capture.holdForClip(s.start)
  editor.hidden = false
  toast.hidden = true
  ensureAnimating()
  loopRange()
}
function cancelActiveExport(notifyUser = false) {
  if (!exporting && !activeExportId) return
  const finalizing = exportStage === 'Finalizing…'
  const prevMode = exportMode
  const controller = exportAbort
  activeExportId = ''
  exportAbort = undefined
  exporting = false
  exportMode = ''
  exportStage = ''
  exportProgress = 0
  confirmCancelOpen = false
  controller?.abort()
  if (prevMode === 'all' && !restoreDockAfterSaveAll) dockOpen = false
  restoreDockAfterSaveAll = false
  if (notifyUser) {
    paint()
    notice(finalizing ? 'Cancellation requested' : 'Save canceled', '', undefined, true, 3000)
  }
}
function closeEditor() {
  if (!selection) return
  if (exportMode === 'clip') cancelActiveExport()
  stopPreviewRequest()
  wanted = undefined
  drag = selection = undefined
  capture.holdForClip()
  editor.hidden = true
  tip.hidden = true
  paint()
}
function closeDock() {
  cancelActiveExport()
  closeEditor()
  stopPreviewRequest()
  atBufferStart = false
  dockOpen = false
  player.live()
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
  const fastMode = !!capture.p.fastClips
  const profile = capture.p.ffz ? ffz(capture.video) : undefined
  const jobId = crypto.randomUUID()
  const controller = new AbortController()
  activeExportId = jobId
  exportAbort = controller
  exporting = true
  exportMode = 'clip'
  exportStage = fastMode ? 'Saving…' : 'Preparing…'
  exportProgress = 0
  confirmCancelOpen = false
  stopPreviewRequest()
  player.live()
  paint()
  try {
    const summary = await capture.exportMedia(
      {
        from,
        to,
        alignStart: false,
        fastMode,
        mode: 'clip',
        profile,
        meta,
        recorded,
        saveAs: true,
        origin: view.origin,
      },
      (stage, progress) => {
        if (activeExportId === jobId) {
          if (stage) exportStage = stage
          exportProgress = progress
          paint()
        }
      },
      controller.signal,
    )
    if (selection !== selected || activeExportId !== jobId) {
      if (s.channel === capture.channel) notice('Download already completed', '', summary.downloadId, true)
      return
    }
    if (selection === selected) {
      closeDock()
    }
    notice(
      'Clip saved',
      `${meta.channel} · ${stamp(summary.end - summary.start)} · ${summary.quality} · ${size(summary.size)}${summary.audio ? '' : ' · No audio'}${summary.gaps ? ' · Gap skipped' : ''}${summary.processed ? ' · FFZ audio' : summary.audioWarning ? ' · ' + summary.audioWarning : ''}${summary.reencoded ? ' · Converted video' : summary.sourceTrim ? ' · Source copy · Some players may show earlier frames' : fastMode ? ' · Fast mode' : ' · Source copy'}`,
      summary.downloadId,
    )
  } catch (e) {
    if (activeExportId !== jobId) {
      if (s.channel === capture.channel && !exporting) notice(message(e))
      return
    }
    throw e
  } finally {
    if (activeExportId === jobId) {
      activeExportId = ''
      exportAbort = undefined
      exporting = false
      exportMode = ''
      exportStage = ''
      exportProgress = 0
      confirmCancelOpen = false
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
  const profile = capture.p.ffz ? ffz(capture.video) : undefined
  restoreDockAfterSaveAll = dockOpen || !!selection || !!player.video
  const jobId = crypto.randomUUID()
  const controller = new AbortController()
  activeExportId = jobId
  exportAbort = controller
  exporting = true
  exportMode = 'all'
  exportStage = 'Saving all…'
  exportProgress = 0
  confirmCancelOpen = false
  stopPreviewRequest()
  player.live()
  paint()
  try {
    const summary = await capture.exportMedia(
      {
        from: s.start,
        to: s.end,
        alignStart: true,
        fastMode: !!capture.p.fastMode,
        mode: 'all',
        profile,
        meta,
        recorded,
        saveAs: false,
      },
      (stage, progress) => {
        if (activeExportId === jobId) {
          if (stage) exportStage = stage
          exportProgress = progress
          paint()
        }
      },
      controller.signal,
    )
    if (activeExportId !== jobId) {
      if (s.channel === capture.channel) notice('Download already completed', '', summary.downloadId, true)
      return 'Download already completed.'
    }
    if (selection) closeDock()
    notice(
      'Full buffer saved',
      `${meta.channel} · ${hms(summary.end - summary.start)} · ${summary.quality} · ${size(summary.size)}${summary.audio ? '' : ' · No audio'}${summary.gaps ? ' · Gap skipped' : ''}${summary.processed ? ' · FFZ audio' : summary.audioWarning ? ' · ' + summary.audioWarning : ''}${summary.reencoded ? ' · Converted video' : ' · Video copied'}`,
      summary.downloadId,
      true,
    )
    return 'Full buffer saved to Downloads'
  } catch (e) {
    if (activeExportId !== jobId) {
      if (s.channel === capture.channel && !exporting) notice(message(e))
      return message(e)
    }
    throw e
  } finally {
    if (activeExportId === jobId) {
      activeExportId = ''
      exportAbort = undefined
      exporting = false
      exportMode = ''
      exportStage = ''
      exportProgress = 0
      confirmCancelOpen = false
      if (!restoreDockAfterSaveAll) dockOpen = false
      restoreDockAfterSaveAll = false
      paint()
    }
  }
}
async function action(a: string) {
  try {
    if (exporting && !['cancelSave', 'dismissCancelSave', 'confirmCancelSave'].includes(a))
      return { message: 'A save is already in progress.' }
    const s = status()
    switch (a) {
      case 'toggle':
        capture.toggle()
        scan()
        break
      case 'back':
      case 'forward': {
        dockOpen = true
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
        dockOpen = true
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
      case 'toggleEditor':
      case 'clip':
        if (selection) await minimizeEditor()
        else openEditor()
        break
      case 'close':
      case 'cancel':
        closeDock()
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
        return { message: await saveAllBuffer() }
      case 'cancelSave':
        if (exporting) {
          confirmCancelOpen = true
          paint()
          keepSavingBtn.focus({ preventScroll: true })
        }
        break
      case 'dismissCancelSave':
        if (confirmCancelOpen) {
          confirmCancelOpen = false
          paint()
        }
        break
      case 'confirmCancelSave':
        cancelActiveExport(true)
        break
    }
    paint()
    return { message: '' }
  } catch (e) {
    notice(message(e))
    return { message: message(e) }
  }
}
async function minimizeEditor() {
  if (!selection || exporting) return
  const wasReplay = !!player.video
  const pos = player.position ?? selection.marker
  const wasPaused = player.paused
  dockOpen = true
  closeEditor()
  const s = status()
  if (wasReplay && s.end - s.start >= 0.2) {
    const target = bound(pos, s.start, Math.max(s.start, s.end - 0.8))
    await player.seek(target, wasPaused)
  }
  paint()
}
const stopEvent = (e: Event) => e.stopPropagation()
for (const target of [dock, toast, confirmBackdrop]) {
  for (const type of [
    'mousedown',
    'mouseup',
    'pointerdown',
    'pointerup',
    'auxclick',
    'dblclick',
    'keydown',
    'keyup',
    'keypress',
  ])
    target.addEventListener(type, stopEvent)
}
confirmBackdrop.addEventListener('click', (e) => {
  e.stopPropagation()
  if (e.target === confirmBackdrop) {
    void action('dismissCancelSave')
    return
  }
  const button = (e.target as HTMLElement).closest('button')
  const a = button?.dataset.cmd
  if (a) void action(a)
})
dock.addEventListener('click', (e) => {
  e.stopPropagation()
  const button = (e.target as HTMLElement).closest('button')
  const a = button?.dataset.cmd
  if (a) {
    if (e.detail > 0) button.blur()
    void action(a)
  }
})
const noDragSelector =
  'button,select,input,label,option,.scrub-track,.track,.resize-edge,.times,.scrub-edge,#elapsed,.save-bar'
dock.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || exporting) return
  if ((e.target as Element | null)?.closest(noDragSelector)) return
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
  dock.setPointerCapture(e.pointerId)
})
dock.addEventListener('pointermove', (e) => {
  if (!toolbarDrag || e.pointerId !== toolbarDrag.id) return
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
  applyDockGeometry()
})
function endToolbarDrag() {
  if (!toolbarDrag) return
  const moved = toolbarDrag.moved
  toolbarDrag = undefined
  dock.classList.remove('dragging')
  if (moved && dockPos) void chrome.storage.local.set({ dockPos })
}
dock.addEventListener('pointerup', (e) => {
  if (toolbarDrag?.id === e.pointerId) endToolbarDrag()
})
dock.addEventListener('pointercancel', endToolbarDrag)
dock.addEventListener('lostpointercapture', endToolbarDrag)
dock.addEventListener('dblclick', (e) => {
  if ((e.target as Element | null)?.closest(noDragSelector)) return
  e.preventDefault()
  e.stopPropagation()
  dockPos = undefined
  applyDockGeometry()
  void chrome.storage.local.remove('dockPos')
})
function endResizeDrag() {
  if (!resizeDrag) return
  const moved = resizeDrag.moved
  resizeDrag = undefined
  dock.classList.remove('resizing')
  if (moved) {
    const update: Record<string, unknown> = {}
    if (dockSize) update.dockSize = dockSize
    if (dockPos) update.dockPos = dockPos
    if (Object.keys(update).length) void chrome.storage.local.set(update)
  }
}
for (const edgeEl of resizeEdges) {
  edgeEl.onpointerdown = (e) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const edge = edgeEl.dataset.edge as ResizeEdge
    const hostRect = host.getBoundingClientRect()
    const dockRect = dock.getBoundingClientRect()
    const trackRect = track.getBoundingClientRect()
    const baseLeft = dockRect.left - hostRect.left
    const baseTop = dockRect.top - hostRect.top
    resizeDrag = {
      id: e.pointerId,
      edge,
      el: edgeEl,
      startX: e.clientX,
      startY: e.clientY,
      baseLeft,
      baseTop,
      baseRight: baseLeft + dockRect.width,
      baseBottom: baseTop + dockRect.height,
      baseWidth: dockRect.width,
      baseHeight: dockRect.height,
      baseTrackH: trackRect.height || 50,
      baseScale: dockSize?.s ?? 1,
      expanded: !!selection,
      moved: false,
    }
    dock.classList.add('resizing')
    edgeEl.setPointerCapture(e.pointerId)
  }
  edgeEl.onpointermove = (e) => {
    if (!resizeDrag || e.pointerId !== resizeDrag.id || resizeDrag.el !== edgeEl) return
    const dx = e.clientX - resizeDrag.startX
    const dy = e.clientY - resizeDrag.startY
    if (!resizeDrag.moved && Math.hypot(dx, dy) < 2) return
    resizeDrag.moved = true
    const { hostRect, visibleH } = dockBounds()
    const { edge } = resizeDrag
    const hasE = edge.includes('e')
    const hasW = edge.includes('w')
    const hasS = edge.includes('s')
    const hasN = edge.includes('n')
    const nextSize: DockSize = { ...dockSize }
    let nextLeft = resizeDrag.baseLeft
    if (hasE) {
      const maxW = Math.max(minDockW, Math.round(hostRect.width - resizeDrag.baseLeft - dockPad))
      const nextW = Math.round(bound(resizeDrag.baseWidth + dx, Math.min(minDockW, maxW), maxW))
      nextSize.w = nextW
      dock.style.width = nextW + 'px'
    } else if (hasW) {
      const maxW = Math.max(minDockW, Math.round(resizeDrag.baseRight - dockPad))
      const nextW = Math.round(bound(resizeDrag.baseWidth - dx, Math.min(minDockW, maxW), maxW))
      nextSize.w = nextW
      dock.style.width = nextW + 'px'
      nextLeft = resizeDrag.baseRight - nextW
    }
    if (hasS || hasN) {
      const deltaH = hasS ? dy : -dy
      if (resizeDrag.expanded && selection) {
        const chromeH = Math.max(0, resizeDrag.baseHeight - resizeDrag.baseTrackH)
        const availH = hasS
          ? Math.max(minTrackH, visibleH - resizeDrag.baseTop - dockPad - chromeH)
          : Math.max(minTrackH, resizeDrag.baseBottom - dockPad - chromeH)
        const nextH = Math.round(
          bound(resizeDrag.baseTrackH + deltaH, minTrackH, Math.min(maxTrackH, availH)),
        )
        nextSize.h = nextH
        dock.style.setProperty('--track-h', nextH + 'px')
      } else {
        const ratio = (resizeDrag.baseHeight + deltaH) / Math.max(40, resizeDrag.baseHeight)
        const nextS = Number(bound(resizeDrag.baseScale * ratio, minBarScale, maxBarScale).toFixed(3))
        nextSize.s = nextS
        dock.style.setProperty('--bar-scale', String(nextS))
      }
    }
    dockSize = nextSize
    const { dockRect, maxX, maxY } = dockBounds()
    const rawTop = hasN ? resizeDrag.baseBottom - dockRect.height : resizeDrag.baseTop
    const cx = bound(nextLeft, dockPad, maxX)
    const cy = bound(rawTop, dockPad, maxY)
    dockPos = {
      x: maxX > dockPad ? (cx - dockPad) / (maxX - dockPad) : 0,
      y: maxY > dockPad ? (cy - dockPad) / (maxY - dockPad) : 1,
    }
    applyDockGeometry()
  }
  edgeEl.onpointerup = (e) => {
    if (resizeDrag?.id === e.pointerId) endResizeDrag()
  }
  edgeEl.onpointercancel = edgeEl.onlostpointercapture = endResizeDrag
  edgeEl.ondblclick = (e) => {
    e.preventDefault()
    e.stopPropagation()
    dockSize = undefined
    applyDockGeometry()
    void chrome.storage.local.remove('dockSize')
  }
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
async function scrubSeek(target: number, hitStart = false, goLive = false) {
  dockOpen = true
  const s = status()
  if (goLive) {
    scrubWanted = undefined
    if (!player.active && !nextLoop && !loopBusy) return
    stopPreviewRequest()
    atBufferStart = false
    player.live()
    if (selection) {
      reveal(view, s.end, s.start, s.end)
      draw()
    }
    paint()
    return
  }
  if (selection) {
    if (target < selection.from || target >= selection.to) {
      stopPreviewRequest()
      player.releaseLoop()
    }
    reveal(view, target, s.start, s.end)
    draw()
  }
  scrubWanted = target
  if (hitStart) {
    atBufferStart = true
    notifyBufferEnd(s)
  } else {
    atBufferStart = false
  }
  if (scrubBusy) return
  scrubBusy = true
  try {
    while (scrubWanted != null) {
      const at = scrubWanted
      scrubWanted = undefined
      await player.seek(at)
      if (selection) {
        const cur = status()
        reveal(view, player.position ?? at, cur.start, cur.end)
        draw()
      }
    }
  } catch (e) {
    notice(message(e))
  } finally {
    scrubBusy = false
  }
}
scrubTrack.onpointerdown = (e) => {
  if (e.button !== 0 || exporting) return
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
  void scrubSeek(target, ratio <= 0.008, ratio >= 0.992)
}
scrubTrack.onpointermove = (e) => {
  const ratio = scrubRatio(e.clientX)
  const s = status()
  showScrubTip(ratio, s)
  if (!scrubDrag || e.pointerId !== scrubDrag.id) return
  scrubDrag.ratio = ratio
  drawScrubber(s)
  const target = s.start + ratio * (s.end - s.start)
  void scrubSeek(target, ratio <= 0.008, ratio >= 0.992)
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
  if (exporting || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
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
  const goLive = e.key === 'End' || (e.key === 'ArrowRight' && target >= s.end - 0.65)
  void scrubSeek(target, hitStart, goLive)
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
    editing = !!selection,
    open = dockOpen || editing || s.replay || exporting
  dock.hidden = !open
  dock.classList.toggle('editing', editing)
  dock.classList.toggle('exporting', exporting)
  saveBar.hidden = !exporting
  confirmBackdrop.hidden = !exporting || !confirmCancelOpen
  if (open || !capture.p.controls) clipButton.place()
  else clipButton.place(mounted)
  clipButton.button.disabled = s.end - s.start < minLength
  clipButton.button.title = `${extensionName} · Clip · ${clock(s.end - s.start)} available${capture.p.keys.clip ? ' · ' + capture.p.keys.clip : ''}`
  if (!open) {
    stopAnimating()
    atBufferStart = false
    return
  }
  syncBounds()
  if (exporting) {
    stopAnimating()
    const label = exportStage || 'Saving…'
    if (saveLabel.textContent !== label) saveLabel.textContent = label
    if (exportProgress > 0) {
      const pct = Math.min(99, Math.round(bound(exportProgress, 0, 1) * 100))
      const pctText = pct + '%'
      if (savePct.textContent !== pctText) savePct.textContent = pctText
      saveProgressEl.classList.remove('indeterminate')
      saveProgressFill.style.width = pctText
      saveProgressEl.setAttribute('aria-valuenow', String(pct))
    } else {
      if (savePct.textContent !== '') savePct.textContent = ''
      saveProgressEl.classList.add('indeterminate')
      saveProgressFill.style.width = ''
      saveProgressEl.removeAttribute('aria-valuenow')
    }
    return
  }
  const isLive = !s.replay
  cmd('back').title = 'Back ' + stepLabel(capture.p.step)
  cmd('forward').title = 'Forward ' + stepLabel(capture.p.step)
  cmd('forward').disabled = isLive
  liveButton.dataset.live = String(isLive)
  liveButton.setAttribute('aria-pressed', String(isLive))
  liveButton.title = isLive
    ? 'Caught up to live'
    : `Jump to live${capture.p.keys.live ? ' · ' + capture.p.keys.live : ''}`
  toggleEditorButton.setAttribute('aria-expanded', String(editing))
  toggleEditorButton.setAttribute('aria-label', editing ? 'Minimize clip timeline' : 'Expand clip timeline')
  toggleEditorButton.disabled = exporting || (!editing && s.end - s.start < minLength)
  toggleEditorButton.title = editing
    ? `Minimize clip timeline${capture.p.keys.clip ? ' · ' + capture.p.keys.clip : ''}`
    : `Expand clip timeline${capture.p.keys.clip ? ' · ' + capture.p.keys.clip : ''}`
  toggleLabel.textContent = editing ? 'Minimize' : 'Expand'
  displayButton('play', player.paused ? 'play' : 'pause', player.paused ? 'Play' : 'Pause')
  paintVolume()
  elapsedTime.hidden = isLive
  rate.disabled = isLive
  rate.value = String(player.rate)
  const stepVal = String(capture.p.step)
  if (stepSelect.value !== stepVal) stepSelect.value = stepVal
  drawScrubber(s)
  if (editing) draw()
  else moveHereButton.hidden = true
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
  if (!dockOpen && !s.replay && !selection) return
  const total = Math.max(0.001, s.end - s.start)
  const ratio = scrubDrag ? scrubDrag.ratio : s.replay ? bound((s.position - s.start) / total, 0, 1) : 1
  const pct = (ratio * 100).toFixed(2) + '%'
  scrubFill.style.width = pct
  scrubThumb.style.left = pct
  if (selection) {
    const clipStart = bound((selection.from - s.start) / total, 0, 1)
    const clipEnd = bound((selection.to - s.start) / total, clipStart, 1)
    scrubClip.hidden = false
    scrubClip.style.left = (clipStart * 100).toFixed(2) + '%'
    scrubClip.style.width = Math.max(0.6, (clipEnd - clipStart) * 100).toFixed(2) + '%'
  } else {
    scrubClip.hidden = true
  }
  const startLabel = '−' + clock(total)
  if (scrubStart.textContent !== startLabel) scrubStart.textContent = startLabel
  const behind = s.replay || scrubDrag ? Math.max(0, s.end - (s.start + ratio * total)) : 0
  const elapsed = '−' + clock(behind)
  if (elapsedTime.textContent !== elapsed) elapsedTime.textContent = elapsed
  const val = (ratio * total).toFixed(1)
  const max = total.toFixed(1)
  if (
    scrubTrack.getAttribute('aria-valuetext') !== elapsed ||
    scrubTrack.getAttribute('aria-valuemax') !== max
  ) {
    scrubTrack.setAttribute('aria-valuemin', '0')
    scrubTrack.setAttribute('aria-valuemax', max)
    scrubTrack.setAttribute('aria-valuenow', val)
    scrubTrack.setAttribute('aria-valuetext', elapsed)
  }
  if (!scrubDrag && !selection && player.position !== undefined) {
    if (player.position > s.start + 0.6) atBufferStart = false
    else if (!atBufferStart && total >= capture.p.window - 2 && player.position <= s.start + 0.15) {
      atBufferStart = true
      notifyBufferEnd(s)
    }
  }
}
function animate(now = performance.now()) {
  frame = 0
  if (exporting || (!selection && (!player.video || dock.hidden))) return
  if (selection && !drag?.moved) player.enforceLoopEnd()
  const interval = selection ? 1000 / 30 : 1000 / 15
  if (now - lastDraw >= interval) {
    const s = status()
    if (selection) {
      if (drag?.moved) {
        // Keep selecting beyond an edge even if the mouse is held still.
        const rect = track.getBoundingClientRect()
        const edge =
          bound((drag.cursor - rect.right + 10) / 30, 0, 1) - bound((rect.left + 10 - drag.cursor) / 30, 0, 1)
        if (edge && Math.sign(edge) === Math.sign(drag.cursor - drag.x)) {
          const old = view.left
          const distance = edge * Math.min(20, view.span * 0.45) * Math.min(0.08, (now - lastDraw) / 1000)
          const limit = edge > 0 ? Math.max(old, s.end - view.span) : old
          view.left = bound(old + distance, s.start, limit)
          if (old !== view.left || (edge > 0 && drag.part !== 'seek')) updateDrag(drag)
        }
      }
      draw()
    }
    drawScrubber(s)
    lastDraw = now
  }
  frame = requestAnimationFrame(animate)
}
function draw() {
  const clip = selection
  if (!clip) return
  const { start, end, position: pos } = status()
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
  const remaining = capture.p.window + 120 - (end - clip.from)
  const point =
    !expired && remaining <= 30
      ? 'Range expires in ' + Math.max(0, Math.ceil(remaining)) + 's'
      : clip.marker < start
        ? 'Clip point expired'
        : 'Clip point ' + stamp(clip.marker - origin)
  const times = expired
    ? 'Range expired · move to adjust'
    : stamp(clip.from - origin) + ' – ' + stamp(clip.to - origin)
  if (clipPoint.textContent !== point) clipPoint.textContent = point
  if (span.textContent !== times) span.textContent = times
  const pct = Math.min(99, Math.round(bound(exportProgress, 0, 1) * 100))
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
  const allLabel = savingAll ? (pct > 0 ? `Saving… ${pct}%` : 'Saving all…') : 'Save All ' + hms(end - start)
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
    // A drag changes the loop boundaries only. Explicit timeline clicks still seek.
    loopRange()
  } else if (!moved && (part === 'move' || part === 'seek')) void preview(t)
  draw()
}
track.onlostpointercapture = () => {
  const resume = drag?.moved && drag.part !== 'seek'
  drag = undefined
  tip.hidden = true
  if (resume && selection) loopRange()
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
    closeDock()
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
  if ((dockOpen || player.video || selection) && (!capture.active || !capture.stats.end)) {
    closeDock()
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
    closeDock()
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
const hasEmbedIframe = () =>
  location.hostname !== 'player.twitch.tv' && !!document.querySelector('iframe[src*="player.twitch.tv"]')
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
    if (e.key === 'Escape' && (selection || dockOpen || exporting)) {
      e.preventDefault()
      e.stopImmediatePropagation()
      if (exporting) void action(confirmCancelOpen ? 'dismissCancelSave' : 'cancelSave')
      else void action('close')
      return
    }
    const k = keyName(e),
      a = actions.find((a) => k && capture.p.keys[a] === k)
    if (a) {
      e.preventDefault()
      e.stopImmediatePropagation()
      if (!e.repeat || a === 'back' || a === 'forward') {
        if (!capture.video && hasEmbedIframe()) {
          void request('relay-action', { command: a }).catch(() => {})
        } else {
          void action(a)
        }
      }
      return
    }
    if ((player.active || (selection && !exporting)) && !e.ctrlKey && !e.metaKey && !e.altKey) {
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
    !(player.active || (selection && !exporting))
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
const frameTarget = crypto.randomUUID()
chrome.runtime.onMessage.addListener((m, _sender, respond) => {
  if (m.target && m.target !== frameTarget) return
  if (window !== window.top && m.op === 'action' && !m.target) return
  // When an embed-replacement script swaps the main player for a player.twitch.tv
  // iframe, let the iframe's content script answer status and action requests.
  if (!capture.video && hasEmbedIframe()) return
  if (m.op === 'status') {
    respond({ ...status(), target: frameTarget, exporting, exportStage })
    return
  }
  if (m.op === 'action') {
    void action(m.command).then(respond)
    return true
  }
})
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  if ('dockPos' in changes || 'dockSize' in changes) {
    if ('dockPos' in changes) dockPos = validDockPos(changes.dockPos.newValue)
    if ('dockSize' in changes) dockSize = validDockSize(changes.dockSize.newValue)
    applyDockGeometry()
  }
  if (changes.settings)
    void prefs().then((p) => {
      const updateLoop = (loopBusy || !!nextLoop || player.looping) && capture.p.ffz !== p.ffz
      capture.configure(p)
      if (updateLoop && selection) loopRange()
      scan()
    })
})
void Promise.all([prefs(), chrome.storage.local.get(['dockPos', 'dockSize'])]).then(([p, saved]) => {
  dockPos = validDockPos(saved.dockPos)
  dockSize = validDockSize(saved.dockSize)
  capture.configure(p)
  ready = true
  observer.observe(document, { childList: true, subtree: true })
  scan()
})
