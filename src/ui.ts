import { ceiling, GiB } from './memory'
import {
  actions,
  bound,
  duration,
  extensionName,
  labels,
  prefs,
  presets,
  ram,
  request,
  type Action,
  type Prefs,
  type Status,
} from './shared'
const paths: Record<string, string> = {
  shield: 'M12 2 3 6v6q0 6 9 10 9-4 9-10V6z M8 12l3 3 5-6',
  back: 'M11 5 2 12l9 7z M21 5l-9 7 9 7z',
  forward: 'M3 5l9 7-9 7z M13 5l9 7-9 7z',
  pause: 'M7 5v14M17 5v14',
  volume: 'M3 9h4l5-4v14l-5-4H3zM16 8q4 4 0 8M19 5q7 7 0 14',
  muted: 'M3 9h4l5-4v14l-5-4H3zM16 9l6 6m0-6-6 6',
  play: 'M6 4v16l14-8z',
  check: 'm4 13 5 5L20 6',
  down: 'm5 9 7 7 7-7',
}
export const icon = (id: string) =>
  `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[id]}"/></svg>`
export const esc = (s: unknown) =>
  String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
export const btn = (id: string, title: string, glyph = id) =>
  `<button type="button" data-cmd="${id}" title="${esc(title)}" aria-label="${esc(title)}">${icon(glyph)}</button>`
export const logo = `<img class="logo" src="${chrome.runtime.getURL('48.png')}" alt="">`
export const titlebar = `<div class="brand">${logo}${esc(extensionName)}</div>`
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
const options = (items: (string | number)[], value: unknown, names?: string[]) =>
  items
    .map(
      (item, i) =>
        `<option value="${esc(item)}" ${item === value ? 'selected' : ''}>${esc(names?.[i] ?? item)}</option>`,
    )
    .join('')
const check = (key: string, name: string, value: boolean) =>
  `<label class="row"><span>${name}</span><input type="checkbox" data-key="${key}" ${value ? 'checked' : ''}></label>`

export async function settings(root: HTMLElement) {
  const p = await prefs()
  const protection = await request('protection').catch(() => ({}))
  const maximum = ceiling(protection.info)
  const limit = protection.current ?? maximum
  const amount =
    limit >= GiB
      ? (limit / GiB).toFixed(1) + ' GiB'
      : limit >= 1024 ** 2
        ? Math.floor(limit / 1024 ** 2) + ' MiB'
        : Math.floor(limit / 1024) + ' KiB'
  const warning = protection.limited
    ? 'Memory protection shortened rewind history.'
    : !protection.info
      ? 'RAM detection unavailable. Using a fallback limit.'
      : limit < maximum
        ? 'Shared limit reduced while available RAM is low.'
        : ''
  const field = (id: keyof Prefs, label: string) =>
    `<label class="block">${label}<input data-key="${id}" value="${esc(p[id])}" maxlength="180"></label>`
  const select = (id: keyof Prefs, label: string, items: (string | number)[], names?: string[]) =>
    `<label class="row"><span>${label}</span><select data-key="${id}">${options(items, p[id], names)}</select></label>`
  root.innerHTML = `<section role="group" aria-labelledby="rewind-title"><h2 id="rewind-title">Available rewind window</h2>
    <p>A longer rewind window uses more RAM per stream.</p>
    <div class="protection">${icon('shield')} Automatic memory protection · ${amount} shared limit</div>
    ${warning ? '<p class="memory-warning" role="status">' + warning + '</p>' : ''}
    <div class="choices">${presets.map((s) => `<button data-seconds="${s}">${icon('check')}<small></small>${duration(s)}</button>`).join('')}
    <label class="time-entry"><span class="custom-label"><small id="custom-ram" aria-live="polite"></small>Custom time</span>
      <input aria-label="Custom time in seconds" aria-describedby="custom-ram" type="number" min="5" max="3600" data-key="window" placeholder="Enter"> seconds</label>
    </div>
    <label class="row estimate"><span>RAM Estimates based on this stream bitrate</span><span><input aria-label="Estimated bitrate" type="number" min="0.01" max="1000" step="any" data-key="mbps" value="${p.mbps}"> Mbps</span></label>
    </section>
    <section><h2>Recording</h2>
    ${select('auto', 'Start automatically', ['all', 'list', 'manual'], ['Every stream', 'Listed channels', 'Manual'])}
    <div id="manual" hidden><button type="button" class="wide" id="record">Start recording</button></div>
    <div id="channels" hidden>${field('channels', 'Channels, separated by commas')}</div>
    ${check('source', 'Always record highest quality', p.source)}
    <p>Switches Twitch playback to its highest listed quality. Uses more bandwidth.</p>
    ${check('fallback', 'Allow video recorder fallback', p.fallback)}
    <p>Re-encodes the video when original packets are unavailable. Uses more CPU or GPU.</p>
    ${select('ads', 'Detected ads', ['skip', 'include', 'split'], ['Skip & join', 'Include', 'Reset on return'])}
    </section><section><h2>Replay controls</h2>
    ${select('step', 'Seek interval', [2, 5, 10, 15, 20, 30, 60], ['2 sec', '5 sec', '10 sec', '15 sec', '20 sec', '30 sec', '1 min'])}
    ${check('notify', 'Save notifications', p.notify)}
    ${check('controls', 'Show purple clip button on player', p.controls)}
    </section><section><h2>Save clips</h2>
    ${check('ffz', 'Use FFZ compressor for clips', p.ffz)}
    <p>When the stream’s FFZ compressor is on, apply its compression and gain to the preview and saved MP4.</p>
    <details><summary>File naming</summary>
    ${field('filename', 'Filename without .mp4')}
    <p>Use {channel}, {date}, {time}, {quality}, {category} or {title}.</p></details>
    </section><section><h2>Keyboard shortcuts</h2>
    <p>Shortcuts work in the focused Twitch tab. Click a shortcut to change it or press Backspace to clear it.</p>
    <div class="keygrid">
    ${actions.map((a) => `<span id="label-${a}">${labels[a]}</span><button type="button" data-bind="${a}" id="bind-${a}" aria-labelledby="label-${a} bind-${a}">${esc(p.keys[a] || 'Unassigned')}</button>`).join('')}</div>
    </section><div class="hint" role="status"></div>`
  const hint = root.querySelector<HTMLElement>('.hint')!
  let timer = 0
  const say = (s: string) => {
    hint.textContent = s
    clearTimeout(timer)
    timer = window.setTimeout(() => (hint.textContent = ''), 2600)
  }
  const seconds = root.querySelector<HTMLInputElement>('[data-key=window]')!
  const customRam = root.querySelector<HTMLElement>('#custom-ram')!
  const updateCustomRam = () => {
    customRam.textContent =
      seconds.value && seconds.validity.valid ? '~' + ram(seconds.valueAsNumber, p.mbps) : ''
  }
  const rates = () => {
    updateCustomRam()
    for (const b of root.querySelectorAll<HTMLElement>('[data-seconds]'))
      b.querySelector('small')!.textContent = '~' + ram(Number(b.dataset.seconds), p.mbps)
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
      await chrome.tabs.sendMessage(id, { op: 'action', command: 'toggle' })
      await manual()
    }
  }
  const showTime = (value: number) => {
    const custom = !presets.includes(value)
    for (const b of root.querySelectorAll<HTMLElement>('[data-seconds]')) {
      const on = Number(b.dataset.seconds) === value
      b.classList.toggle('chosen', on)
      b.setAttribute('aria-pressed', String(on))
    }
    root.querySelector('.time-entry')!.classList.toggle('custom', custom)
  }
  seconds.oninput = () => {
    updateCustomRam()
    if (!seconds.value || !seconds.validity.valid) return
    p.window = seconds.valueAsNumber
    showTime(p.window)
    void chrome.storage.local.set({ settings: p })
  }
  const sync = () => {
    root.querySelector<HTMLElement>('#channels')!.hidden = p.auto !== 'list'
    root.querySelector<HTMLElement>('#manual')!.hidden = p.auto !== 'manual'
    seconds.value = presets.includes(p.window) ? '' : String(p.window)
    rates()
    showTime(p.window)
  }
  const save = async (modeChanged = false) => {
    sync()
    await chrome.storage.local.set({ settings: p })
    if (modeChanged && p.auto === 'manual') void manual()
    say('Settings saved')
  }
  sync()
  if (p.auto === 'manual') void manual()
  const bitrate = root.querySelector<HTMLInputElement>('[data-key=mbps]')!
  bitrate.oninput = () => {
    if (!bitrate.value || !bitrate.validity.valid) return
    p.mbps = bitrate.valueAsNumber
    rates()
    void chrome.storage.local.set({ settings: p })
  }
  root.onchange = (e) => {
    const t = e.target as HTMLInputElement
    const key = t.dataset.key
    if (!key) return
    if (key === 'window' && !t.value) {
      sync()
      return
    }
    if (key === 'mbps') {
      bitrate.value = String(p.mbps)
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
      p.window = Number(t.dataset.seconds)
      void save()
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
