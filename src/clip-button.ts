import { el, logo } from './ui'
import { extensionName } from './shared'

const groupSelector = '.player-controls__right-control-group'
const clipSelector = '[data-a-target="player-clip-button"],[data-test-selector="player-clip-button"]'
const ffzSelector = '[data-a-target="ffz-player-clip-button"]'
const settingsSelector = '[data-a-target="player-settings-button"]'
export const controlSelector = [groupSelector, clipSelector, ffzSelector, settingsSelector].join(',')

const settleMs = 450
const settingsFallbackMs = 800
const groupSeen = new WeakMap<Element, number>()

// Insert beside the entire Twitch control, outside its clickable area and tooltip.
// Twitch can keep a second control row in a hidden player layout, and hydrates
// buttons (Clip, FFZ, Settings) incrementally on load — wait briefly for the
// control row to settle so our icon appears once in its final spot instead of jumping.
function anchorFor(player: Element): { anchor?: Element; wait?: number } {
  const now = performance.now()
  const groups = player.querySelectorAll(groupSelector)
  for (const group of groups) {
    if (groups.length > 1 && !group.checkVisibility()) continue
    let first = groupSeen.get(group)
    if (first === undefined) {
      first = now
      groupSeen.set(group, first)
    }
    const elapsed = now - first
    const native = group.querySelector(clipSelector)
    const preferred = native?.checkVisibility() ? native : (group.querySelector(ffzSelector) ?? native)
    if (!preferred) {
      if (elapsed < settingsFallbackMs) return { wait: Math.ceil(settingsFallbackMs - elapsed) }
    } else if (elapsed < settleMs) {
      return { wait: Math.ceil(settleMs - elapsed) }
    }
    let item = preferred ?? group.querySelector(settingsSelector)
    while (item?.parentElement && item.parentElement !== group) item = item.parentElement
    if (item) return { anchor: item }
  }
  return {}
}

export function createClipButton(open: () => void) {
  const host = document.createElement('div')
  host.id = 'twr-clip'
  const shadow = host.attachShadow({ mode: 'closed' })
  const button = el(
    'button',
    { type: 'button', 'aria-label': `Open ${extensionName} clip editor`, disabled: true },
    logo(),
  )
  shadow.replaceChildren(
    el(
      'style',
      undefined,
      `
    :host { display:inline-flex; flex:none; align-self:center; vertical-align:middle; animation:twr-in .14s ease-out }
    @keyframes twr-in { from { opacity:0 } to { opacity:1 } }
    button { display:grid; place-items:center; width:32px; height:32px; border:0;
      border-radius:6px; background:transparent; padding:0; cursor:pointer }
    .logo { display:block; width:26px; height:26px; border-radius:6px }
    button:enabled:hover .logo { filter:brightness(1.2) }
    button:enabled:active .logo { filter:brightness(.85) }
    button:focus-visible { outline:2px solid white; outline-offset:1px }
    button:disabled { cursor:default; opacity:.55 }
  `,
    ),
    button,
  )
  button.onclick = (event) => {
    event.stopPropagation()
    open()
  }
  button.ondblclick = (event) => event.stopPropagation()
  button.onkeydown = (event) => {
    if (event.key === ' ' || event.key === 'Enter') event.stopPropagation()
  }
  let settleTimer = 0
  let lastPlayer: Element | undefined
  const place = (player?: Element) => {
    clearTimeout(settleTimer)
    settleTimer = 0
    lastPlayer = player
    if (!player) {
      host.remove()
      return
    }
    const { anchor, wait } = anchorFor(player)
    if (anchor) {
      if (host.nextElementSibling !== anchor) anchor.before(host)
    } else {
      host.remove()
      if (wait) {
        settleTimer = window.setTimeout(() => {
          settleTimer = 0
          if (lastPlayer?.isConnected) place(lastPlayer)
        }, wait)
      }
    }
  }
  return { button, place }
}
