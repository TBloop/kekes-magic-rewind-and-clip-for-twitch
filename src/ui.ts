import type { Report } from './export-control.ts'
import {
  exceedsRamThreshold,
  formatSystemRam,
  largeWindowSeconds,
  ramSharePercent,
  type Reading,
} from './memory'
import {
  actions,
  bound,
  channelAt,
  defaults,
  duration,
  enabled,
  extensionName,
  hms,
  labels,
  maxWindow,
  message,
  minWindow,
  prefs,
  presets,
  ram,
  request,
  rewindSeconds,
  seekSteps,
  size,
  stepLabel,
  type Action,
  type Prefs,
  type Status,
} from './shared'
const paths: Record<string, string> = {
  back: 'M11 5 2 12l9 7z M21 5l-9 7 9 7z',
  forward: 'M3 5l9 7-9 7z M13 5l9 7-9 7z',
  pause: 'M7 5v14M17 5v14',
  volume: 'M3 9h4l5-4v14l-5-4H3zM16 8q4 4 0 8M19 5q7 7 0 14',
  muted: 'M3 9h4l5-4v14l-5-4H3zM16 9l6 6m0-6-6 6',
  play: 'M6 4v16l14-8z',
  check: 'm4 13 5 5L20 6',
  down: 'm5 9 7 7 7-7',
}
const SVG_NS = 'http://www.w3.org/2000/svg'
type Child = Node | string | number | false | null | undefined
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number | boolean | undefined>,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === false || v === undefined) continue
      if (v === true) node.setAttribute(k, '')
      else node.setAttribute(k, String(v))
    }
  }
  for (const child of children) {
    if (child !== false && child != null) node.append(typeof child === 'number' ? String(child) : child)
  }
  return node
}
export function svgEl(tag: string, attrs: Record<string, string | number>, ...children: Node[]): SVGElement {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
  for (const child of children) node.append(child)
  return node
}
export const icon = (id: string) =>
  svgEl(
    'svg',
    {
      width: 18,
      height: 18,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.9,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    svgEl('path', { d: paths[id] }),
  )
const cautionIcon = () =>
  svgEl(
    'svg',
    {
      class: 'caution',
      width: 11,
      height: 11,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 2.2,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    svgEl('path', { d: 'M12 3 2.5 20h19z' }),
    svgEl('path', { d: 'M12 10v4' }),
    svgEl('circle', { cx: 12, cy: 17.2, r: 0.8, fill: 'currentColor', stroke: 'none' }),
  )
export const btn = (id: string, title: string, glyph = id) =>
  el('button', { type: 'button', 'data-cmd': id, title, 'aria-label': title }, icon(glyph))
export const logo = () => el('img', { class: 'logo', src: chrome.runtime.getURL('48.png'), alt: '' })
export const titlebar = () => el('div', { class: 'brand' }, logo(), extensionName)
export function keyName(e: KeyboardEvent) {
  const key = e.key.length === 1 ? e.key.toUpperCase() : e.key
  if (['Control', 'Shift', 'Alt', 'Meta', 'Dead', 'Unidentified'].includes(key)) return ''
  return [
    e.ctrlKey ? 'Ctrl' : '',
    e.altKey ? 'Alt' : '',
    e.shiftKey ? 'Shift' : '',
    e.metaKey ? 'Meta' : '',
    key === ' ' ? 'Space' : key,
  ]
    .filter(Boolean)
    .join('+')
}
const editableSelector =
  'textarea,input,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"],[role="searchbox"]'
export function isTyping(e: KeyboardEvent) {
  const check = (node: EventTarget | null | undefined) => {
    const el = node instanceof Element ? node : node instanceof Node ? node.parentElement : null
    if (!el) return false
    if ((el as HTMLElement).isContentEditable) return true
    return !!el.closest(editableSelector)
  }
  if (check(e.target)) return true
  if (typeof e.composedPath === 'function' && e.composedPath().some(check)) return true
  let active: Element | null = typeof document !== 'undefined' ? document.activeElement : null
  while (active) {
    if (check(active)) return true
    active = active.shadowRoot?.activeElement ?? null
  }
  return false
}
const optionNodes = (items: (string | number)[], value: unknown, names?: string[]) =>
  items.map((item, i) => {
    const opt = el('option', { value: item }, names?.[i] ?? item)
    opt.selected = item === value
    return opt
  })
const check = (key: string, name: string, value: boolean, help?: string) => {
  const input = el('input', { type: 'checkbox', 'data-key': key })
  input.checked = value
  if (!help) return el('label', { class: 'row' }, el('span', undefined, name), input)
  const tip = el(
    'span',
    {
      class: 'help-tip',
      tabindex: 0,
      role: 'note',
      'aria-label': help,
      title: help,
    },
    '?',
    el('span', { class: 'help-bubble', role: 'tooltip' }, help),
  )
  tip.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    tip.focus()
  })
  return el('label', { class: 'row' }, el('span', { class: 'label-with-help' }, name, tip), input)
}

export async function settings(root: HTMLElement) {
  const p = await prefs()
  const field = (id: keyof Prefs, label: string) => {
    const input = el('input', { 'data-key': id, maxlength: 180 })
    input.value = String(p[id])
    return el('label', { class: 'block' }, label, input)
  }
  const select = (id: keyof Prefs, label: string, items: (string | number)[], names?: string[]) =>
    el(
      'label',
      { class: 'row' },
      el('span', undefined, label),
      el('select', { 'data-key': id }, ...optionNodes(items, p[id], names)),
    )
  const kbpsInput = el('input', {
    'aria-label': 'Estimated bitrate in Kbps',
    type: 'number',
    min: 1000,
    max: 1000000,
    step: 1000,
    'data-key': 'kbps',
  })
  kbpsInput.value = String(p.kbps)
  const keygridChildren: HTMLElement[] = []
  for (const a of actions) {
    keygridChildren.push(
      el('span', { id: 'label-' + a }, labels[a]),
      el(
        'button',
        { type: 'button', 'data-bind': a, id: 'bind-' + a, 'aria-labelledby': `label-${a} bind-${a}` },
        p.keys[a] || 'Unassigned',
      ),
    )
  }
  root.replaceChildren(
    el(
      'section',
      { class: 'quick-save' },
      el(
        'div',
        { class: 'save-all-wrap', id: 'save-all-wrap', title: 'Checking active tab…' },
        el(
          'button',
          { type: 'button', class: 'wide save-all-btn', id: 'save-all', disabled: true },
          'Save All',
        ),
      ),
    ),
    el(
      'section',
      { role: 'group', 'aria-labelledby': 'rewind-title' },
      el('h2', { id: 'rewind-title' }, 'Available rewind window'),
      el('p', undefined, 'A longer rewind window uses more RAM per stream.'),
      el(
        'div',
        { class: 'choices' },
        ...presets.map((s) =>
          el(
            'button',
            {
              type: 'button',
              'data-seconds': s,
              class: s >= largeWindowSeconds ? 'large-window' : undefined,
              title:
                s >= largeWindowSeconds ? 'This option can take several gigabytes of RAM per tab' : undefined,
            },
            el('span', { class: 'mark' }, icon('check')),
            el('small'),
            duration(s),
            s >= largeWindowSeconds && cautionIcon(),
          ),
        ),
        el(
          'div',
          { class: 'time-entry' },
          el(
            'label',
            { class: 'custom-label', for: 'custom-window' },
            el('small', { id: 'custom-ram', 'aria-live': 'polite' }),
            'Custom time',
          ),
          el('input', {
            id: 'custom-window',
            'aria-label': 'Custom time',
            'aria-describedby': 'custom-ram',
            type: 'number',
            min: 5,
            max: 7200,
            step: 1,
            'data-key': 'window',
            placeholder: 'Enter',
          }),
          el(
            'select',
            { id: 'window-unit', 'aria-label': 'Custom time unit' },
            el('option', { value: 1 }, 'seconds'),
            el('option', { value: 60 }, 'minutes'),
            el('option', { value: 3600 }, 'hours'),
          ),
        ),
      ),
      el(
        'label',
        { class: 'row estimate' },
        el('span', undefined, 'RAM Estimates based on this stream bitrate'),
        el('span', undefined, kbpsInput, ' Kbps'),
      ),
      el(
        'div',
        { class: 'row estimate actual-ram' },
        el('span', undefined, 'Buffered media:'),
        el('span', { id: 'actual-ram' }, '0 MB'),
      ),
    ),
    el(
      'section',
      undefined,
      el('h2', undefined, 'Recording'),
      select(
        'auto',
        'Start automatically',
        ['all', 'list', 'manual'],
        ['Every stream', 'Listed channels', 'Manual'],
      ),
      el(
        'div',
        { id: 'manual', hidden: true },
        el('button', { type: 'button', class: 'wide', id: 'record' }, 'Start recording'),
      ),
      el('div', { id: 'channels', hidden: true }, field('channels', 'Channels, separated by commas')),
      select(
        'ads',
        'Detected ads',
        ['skip', 'include', 'split'],
        ['Skip & join', 'Include', 'Reset on return'],
      ),
    ),
    el(
      'section',
      undefined,
      el('h2', undefined, 'Replay controls'),
      select('step', 'Seek interval', [...seekSteps], seekSteps.map(stepLabel)),
      check('notify', 'Save notifications', p.notify),
      check('controls', 'Show purple clip button on player', p.controls),
    ),
    el(
      'section',
      undefined,
      el('h2', undefined, 'Save clips'),
      check(
        'fastMode',
        'Fast Mode for Save All',
        p.fastMode,
        'Copies compatible H.264 video. Some players may stutter or freeze after a quality change. Other formats may still need conversion.',
      ),
      check('fastClips', 'Fast Mode for trimmed clips', p.fastClips),
      el(
        'p',
        undefined,
        'Leave both off for wider playback support. Fast clips may show extra frames at a cut.',
      ),
      check('ffz', 'Use FFZ compressor for clips', p.ffz),
      el(
        'p',
        undefined,
        'When the stream’s FFZ compressor is on, apply its compression and gain to the preview and saved MP4.',
      ),
      el(
        'details',
        undefined,
        el('summary', undefined, 'File naming'),
        field('filename', 'Filename without .mp4'),
        el('p', undefined, 'Use {channel}, {date}, {time}, {quality}, {category} or {title}.'),
      ),
      el(
        'details',
        { id: 'export-reports' },
        el('summary', undefined, 'Recent save details'),
        el('p', undefined, 'Last five attempts in this session. No channel names or filenames.'),
        el('div', { id: 'report-rows' }),
      ),
    ),
    el(
      'section',
      undefined,
      el('h2', undefined, 'Keyboard shortcuts'),
      el(
        'p',
        undefined,
        'Shortcuts work in the focused Twitch tab. Click a shortcut to change it or press Backspace to clear it.',
      ),
      el('div', { class: 'keygrid' }, ...keygridChildren),
    ),
    el('div', { class: 'hint', role: 'status' }),
    el(
      'div',
      {
        class: 'modal-backdrop',
        id: 'ram-modal',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'ram-modal-title',
        hidden: true,
      },
      el(
        'div',
        { class: 'modal-card' },
        el('h3', { id: 'ram-modal-title' }, 'High RAM usage warning'),
        el('p', { id: 'ram-modal-body' }),
        el(
          'div',
          { class: 'modal-actions' },
          el('button', { type: 'button', id: 'ram-cancel' }, 'Cancel'),
          el('button', { type: 'button', class: 'primary', id: 'ram-ok' }, 'OK'),
        ),
      ),
    ),
  )
  const hint = root.querySelector<HTMLElement>('.hint')!
  let timer = 0
  const say = (s: string) => {
    hint.textContent = s
    clearTimeout(timer)
    timer = window.setTimeout(() => (hint.textContent = ''), 2600)
  }
  const timeEntry = root.querySelector<HTMLElement>('.time-entry')!
  const seconds = root.querySelector<HTMLInputElement>('[data-key=window]')!
  const unitSelect = root.querySelector<HTMLSelectElement>('#window-unit')!
  const customRam = root.querySelector<HTMLElement>('#custom-ram')!
  const actualRam = root.querySelector<HTMLElement>('#actual-ram')!
  const ramModal = root.querySelector<HTMLElement>('#ram-modal')!
  const ramModalBody = root.querySelector<HTMLElement>('#ram-modal-body')!
  const ramOk = root.querySelector<HTMLButtonElement>('#ram-ok')!
  const ramCancel = root.querySelector<HTMLButtonElement>('#ram-cancel')!
  let committedUnit = String(p.windowUnit)
  let confirming = false
  let emptyCustom = false
  let popupPort: chrome.runtime.Port | undefined
  try {
    popupPort = chrome.runtime.connect({ name: 'popup-window' })
    popupPort.onDisconnect.addListener(() => {
      void chrome.runtime.lastError
      popupPort = undefined
    })
  } catch {
    /* Non-extension context */
  }
  const markEmptyCustom = (empty: boolean) => {
    if (emptyCustom === empty) return
    emptyCustom = empty
    try {
      popupPort?.postMessage({ emptyCustom })
    } catch {
      /* Port already closed */
    }
  }
  const unitSeconds = () => Number(unitSelect.value) || 1
  const syncUnitBounds = () => {
    const u = unitSeconds()
    seconds.min = u === 1 ? String(minWindow) : '1'
    seconds.max = String(maxWindow / u)
    seconds.step = '1'
  }
  const parseCustomSeconds = () => {
    if (!seconds.value) return undefined
    const v = seconds.valueAsNumber
    if (!Number.isFinite(v)) return undefined
    const raw = Math.round(v * unitSeconds())
    return raw >= minWindow && raw <= maxWindow ? raw : undefined
  }
  const updateCustomRam = () => {
    const s = parseCustomSeconds()
    customRam.textContent = s !== undefined ? '~' + ram(s, p.kbps) : ''
  }
  const rates = () => {
    updateCustomRam()
    for (const b of root.querySelectorAll<HTMLElement>('[data-seconds]'))
      b.querySelector('small')!.textContent = '~' + ram(Number(b.dataset.seconds), p.kbps)
  }
  const updateActualRam = async () => {
    try {
      const info = (await request('usage')) as { bytes: number; tabs: number } | undefined
      const bytes = info?.bytes ?? 0
      const tabs = info?.tabs ?? 0
      actualRam.textContent = bytes > 0 ? `${size(bytes)} (${tabs} ${tabs === 1 ? 'tab' : 'tabs'})` : '0 MB'
    } catch {
      actualRam.textContent = '0 MB'
    }
  }
  const confirmLargeWindow = async (next: number): Promise<boolean> => {
    if (next < largeWindowSeconds || next === p.window) return true
    let info: Reading | undefined
    if (!__FIREFOX__) {
      info = (await request('memory').catch(() => undefined)) as Reading | undefined
    }
    const usage = (await request('usage').catch(() => undefined)) as { tabs: number } | undefined
    const count = Math.max(1, usage?.tabs ?? 1)
    if (!exceedsRamThreshold(next, p.kbps * count, info)) return true
    const est = ram(next, p.kbps)
    const share =
      !__FIREFOX__ && info && Number.isFinite(info.capacity) && info.capacity > 0
        ? ` (~${ramSharePercent(next, p.kbps, info.capacity)}% of your ${formatSystemRam(info.capacity)} RAM)`
        : ''
    ramModalBody.textContent = `A ${duration(next)} rewind window uses roughly ${est} per open stream tab${share}. With multiple Twitch tabs open, this can use significant RAM.`
    if (count > 1)
      ramModalBody.textContent +=
        ' Across ' + count + ' active players, that is about ' + ram(next, p.kbps * count) + '.'
    ramModal.hidden = false
    ramOk.focus()
    return new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        ramModal.hidden = true
        ramOk.onclick = null
        ramCancel.onclick = null
        ramModal.onclick = null
        window.removeEventListener('keydown', onKey, true)
        resolve(ok)
      }
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          finish(false)
        }
      }
      ramOk.onclick = () => finish(true)
      ramCancel.onclick = () => finish(false)
      ramModal.onclick = (e) => {
        if (e.target === ramModal) finish(false)
      }
      window.addEventListener('keydown', onKey, true)
    })
  }
  const reports = root.querySelector<HTMLDetailsElement>('#export-reports')!
  const rows = root.querySelector<HTMLElement>('#report-rows')!
  reports.ontoggle = async () => {
    if (!reports.open) return
    const list = ((await request('reports').catch(() => [])) ?? []) as Report[]
    rows.replaceChildren()
    if (!list.length) rows.textContent = 'No save attempts yet.'
    for (const entry of list) {
      const lines = [
        [entry.mode === 'clip' ? 'Clip' : 'Save All', entry.outcome, entry.bytes ? size(entry.bytes) : '']
          .filter(Boolean)
          .join(' · '),
        [entry.route, entry.reason].filter(Boolean).join(' · '),
        [
          entry.sourceSeconds.toFixed(2) + 's selected',
          entry.outputSeconds != null ? entry.outputSeconds.toFixed(2) + 's output' : '',
        ]
          .filter(Boolean)
          .join(' · '),
        'Video changes ' + (entry.videoChanges ?? '—') + ' · Audio changes ' + (entry.audioChanges ?? '—'),
        [
          entry.audio ? 'Audio ' + entry.audio : '',
          entry.attempts + ' pass' + (entry.attempts === 1 ? '' : 'es'),
        ]
          .filter(Boolean)
          .join(' · '),
        ...Object.entries(entry.stages).map(
          ([stage, ms]) =>
            stage.replace('…', '') + ' ' + (ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(2) + ' s'),
        ),
      ]
      rows.append(
        el(
          'div',
          { class: 'report-row' },
          el('strong', undefined, lines[0]),
          ...lines
            .slice(1)
            .filter(Boolean)
            .map((line) => el('div', undefined, line)),
        ),
      )
    }
  }
  const saveAllWrap = root.querySelector<HTMLElement>('#save-all-wrap')!
  const saveAllBtn = root.querySelector<HTMLButtonElement>('#save-all')!
  let savingAll = false
  let saveAllTabId: number | undefined
  let saveTarget: string | undefined
  const updateSaveAll = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    const id = tab?.id
    const status: Status | undefined =
      id == null ? undefined : await chrome.tabs.sendMessage(id, { op: 'status' }).catch(() => undefined)
    saveAllTabId = id
    saveTarget = status?.target
    if (!status?.channel) {
      const ch = tab?.url ? channelAt(tab.url) : ''
      saveAllBtn.disabled = true
      saveAllBtn.textContent = 'Save All'
      saveAllWrap.title = ch
        ? `Refresh Twitch tab (${ch}) to start buffering.`
        : 'Open a live Twitch channel to save its buffer.'
      return
    }
    if (!status.active) {
      saveAllBtn.disabled = true
      saveAllBtn.textContent = 'Save All'
      saveAllWrap.title =
        p.auto === 'list' && !enabled(p, status.channel)
          ? `Current channel ${status.channel} is not in your custom recording list.`
          : p.auto === 'manual'
            ? `Recording is set to Manual - click Start recording ${status.channel} first.`
            : `Recording is currently off for ${status.channel}.`
      return
    }
    const buffered = status.end - status.start
    if (buffered < 0.5) {
      saveAllBtn.disabled = true
      saveAllBtn.textContent = 'Save All'
      saveAllWrap.title =
        status.phase === 'Protected stream'
          ? 'Cannot record a protected (DRM) stream.'
          : status.phase === 'Playback paused'
            ? `Playback is paused on ${status.channel} - no video buffered yet.`
            : status.phase.startsWith('Ad break')
              ? `Waiting for ad break to finish on ${status.channel}.`
              : `Waiting for buffered video on ${status.channel}…`
      return
    }
    const dur = hms(buffered)
    saveAllBtn.disabled = savingAll || !!status.exporting
    saveAllBtn.textContent =
      status.exportStage || (savingAll || status.exporting ? 'Saving…' : 'Save All ' + dur)
    saveAllWrap.title = `Save entire ${dur} buffer from ${status.channel} to Downloads${p.keys.saveAll ? ' (' + p.keys.saveAll + ')' : ''}`
  }
  saveAllBtn.onclick = async () => {
    if (savingAll || saveAllTabId == null) return
    savingAll = true
    saveAllBtn.disabled = true
    saveAllBtn.textContent = 'Saving All…'
    try {
      const res: { message?: string } | undefined = await chrome.tabs.sendMessage(saveAllTabId, {
        op: 'action',
        command: 'saveAll',
        target: saveTarget,
      })
      say(res?.message || 'Unable to confirm the save.')
    } catch (e) {
      say(message(e))
    } finally {
      savingAll = false
      void updateSaveAll()
    }
  }
  const record = root.querySelector<HTMLButtonElement>('#record')!
  const manual = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    const id = tab?.id
    const status: Status | undefined =
      id == null ? undefined : await chrome.tabs.sendMessage(id, { op: 'status' }).catch(() => undefined)
    record.disabled = !status?.channel
    record.textContent = status?.channel
      ? (status.active ? 'Stop recording ' : 'Start recording ') + status.channel
      : 'Open a Twitch channel to record'
    record.onclick = async () => {
      if (id == null || !status?.channel) return
      await chrome.tabs.sendMessage(id, { op: 'action', command: 'toggle', target: status.target })
      await manual()
      void updateSaveAll()
    }
  }
  const showTime = (value: number, custom = p.customWindow) => {
    for (const b of root.querySelectorAll<HTMLElement>('[data-seconds]')) {
      const on = !custom && Number(b.dataset.seconds) === value
      b.classList.toggle('chosen', on)
      b.setAttribute('aria-pressed', String(on))
    }
    timeEntry.classList.toggle('custom', custom)
  }
  const selectCustomBox = () => {
    showTime(p.window, true)
    if (parseCustomSeconds() === undefined) markEmptyCustom(true)
  }
  timeEntry.addEventListener('focusin', selectCustomBox)
  timeEntry.addEventListener('click', (e) => {
    selectCustomBox()
    if ((e.target as HTMLElement) !== unitSelect) seconds.focus()
  })
  const applyWindow = async (next: number, custom: boolean) => {
    if (confirming) return
    const clamped = rewindSeconds(next)
    const unit = unitSeconds()
    if (clamped === p.window && custom === p.customWindow && (!custom || unit === p.windowUnit)) {
      markEmptyCustom(false)
      sync()
      return
    }
    confirming = true
    let ok = false
    try {
      ok = await confirmLargeWindow(clamped)
    } finally {
      confirming = false
    }
    if (!ok) {
      unitSelect.value = committedUnit
      markEmptyCustom(false)
      sync()
      return
    }
    p.window = clamped
    p.customWindow = custom
    if (custom) {
      p.windowUnit = unit
      committedUnit = String(unit)
    }
    markEmptyCustom(false)
    await save()
  }
  seconds.oninput = () => {
    updateCustomRam()
    showTime(p.window, true)
    // Do not prune a recording while the viewer is still typing a longer time.
    markEmptyCustom(!seconds.value)
  }
  seconds.onkeydown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      markEmptyCustom(false)
      sync()
    } else if (e.key === 'Enter') {
      e.preventDefault()
      seconds.blur()
    }
  }
  unitSelect.onchange = () => {
    syncUnitBounds()
    showTime(p.window, true)
    if (!seconds.value) {
      markEmptyCustom(true)
      updateCustomRam()
      return
    }
    const v = seconds.valueAsNumber
    if (!Number.isFinite(v)) {
      markEmptyCustom(true)
      updateCustomRam()
      return
    }
    void applyWindow(v * unitSeconds(), true)
  }
  const sync = () => {
    root.querySelector<HTMLElement>('#channels')!.hidden = p.auto !== 'list'
    root.querySelector<HTMLElement>('#manual')!.hidden = p.auto !== 'manual'
    if (emptyCustom) {
      syncUnitBounds()
      rates()
      showTime(p.window, true)
      return
    }
    if (!p.customWindow) {
      seconds.value = ''
      syncUnitBounds()
    } else {
      unitSelect.value = String(p.windowUnit)
      committedUnit = unitSelect.value
      syncUnitBounds()
      seconds.value = String(Number((p.window / unitSeconds()).toFixed(2)))
    }
    rates()
    showTime(p.window, p.customWindow)
  }
  const save = async (modeChanged = false) => {
    sync()
    await chrome.storage.local.set({ settings: p })
    if (modeChanged && p.auto === 'manual') void manual()
    setTimeout(() => void updateSaveAll(), 120)
    say('Settings saved')
  }
  sync()
  if (p.auto === 'manual') void manual()
  void updateSaveAll()
  void updateActualRam()
  const poll = window.setInterval(() => {
    void updateSaveAll()
    void updateActualRam()
  }, 1000)
  const onStorageChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== 'local' || !changes.settings) return
    void prefs().then((next) => {
      if (next.step === p.step) return
      p.step = next.step
      const stepEl = root.querySelector<HTMLSelectElement>('[data-key=step]')
      if (stepEl) stepEl.value = String(p.step)
    })
  }
  chrome.storage.onChanged.addListener(onStorageChanged)
  let flushed = false
  const flushEmptyCustom = () => {
    clearInterval(poll)
    chrome.storage.onChanged.removeListener(onStorageChanged)
    if (flushed || !emptyCustom) return
    flushed = true
    p.window = defaults.window
    p.customWindow = false
    void chrome.storage.local.set({ settings: p })
  }
  window.addEventListener('pagehide', flushEmptyCustom, { once: true })
  window.addEventListener('unload', flushEmptyCustom, { once: true })
  const bitrate = root.querySelector<HTMLInputElement>('[data-key=kbps]')!
  bitrate.onkeydown = (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
    e.preventDefault()
    const base = Number.isFinite(bitrate.valueAsNumber) ? Math.round(bitrate.valueAsNumber) : p.kbps
    const next = bound(base + (e.key === 'ArrowUp' ? 1000 : -1000), 1, 1000000)
    bitrate.value = String(next)
    p.kbps = next
    rates()
    void chrome.storage.local.set({ settings: p })
  }
  bitrate.oninput = () => {
    const v = bitrate.valueAsNumber
    if (!Number.isFinite(v) || v < 1 || v > 1000000) return
    p.kbps = Math.round(v)
    rates()
    void chrome.storage.local.set({ settings: p })
  }
  root.onchange = (e) => {
    const t = e.target as HTMLInputElement
    const key = t.dataset.key
    if (!key) return
    if (key === 'window') {
      if (!t.value || !Number.isFinite(t.valueAsNumber)) {
        markEmptyCustom(true)
        showTime(p.window, true)
        return
      }
      void applyWindow(t.valueAsNumber * unitSeconds(), true)
      return
    }
    if (key === 'kbps') {
      bitrate.value = String(p.kbps)
      rates()
      return
    }
    const value =
      t.type === 'checkbox'
        ? t.checked
        : t.type === 'number'
          ? Math.round(bound(Number(t.value), +t.min, +t.max))
          : typeof p[key as keyof Prefs] === 'number'
            ? Number(t.value)
            : t.value
    Object.assign(p, { [key]: value })
    void save(key === 'auto')
  }
  root.onclick = (e) => {
    const t = (e.target as HTMLElement).closest('button')
    if (!t) return
    if (t.dataset.seconds) {
      void applyWindow(Number(t.dataset.seconds), false)
    }
    const a = t.dataset.bind as Action
    if (a) {
      t.textContent = 'Press keys'
      t.onblur = () => {
        t.textContent = p.keys[a] || 'Unassigned'
        t.onkeydown = null
      }
      t.onkeydown = (e) => {
        e.preventDefault()
        e.stopPropagation()
        if (e.key === 'Escape') {
          t.blur()
          return
        }
        const k = keyName(e)
        if (!k) return
        const next = ['Backspace', 'Delete'].includes(e.key) ? '' : k
        if (next && actions.some((other) => other !== a && p.keys[other] === next)) {
          say('Shortcut already assigned')
          return
        }
        p.keys[a] = next
        t.blur()
        void save()
      }
    }
  }
}
