import { el, logo } from './ui'
import { extensionName } from './shared'

const groupSelector = '.player-controls__right-control-group'
const clipSelector = '[data-a-target="player-clip-button"],[data-test-selector="player-clip-button"]'
const ffzSelector = '[data-a-target="ffz-player-clip-button"]'
const settingsSelector = '[data-a-target="player-settings-button"]'
export const controlSelector = [groupSelector, clipSelector, ffzSelector, settingsSelector].join(',')

// Insert beside the entire Twitch control, outside its clickable area and tooltip.
// Twitch can keep a second control row in a hidden player layout.
function anchorFor(player: Element) {
  const groups = player.querySelectorAll(groupSelector)
  for (const group of groups) {
    if (groups.length > 1 && !group.checkVisibility()) continue
    const native = group.querySelector(clipSelector)
    let item = native?.checkVisibility()
      ? native
      : (group.querySelector(ffzSelector) ?? native ?? group.querySelector(settingsSelector))
    while (item?.parentElement && item.parentElement !== group) item = item.parentElement
    if (item) return item
  }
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
    :host { display:inline-flex; flex:none; align-self:center; vertical-align:middle }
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
  return {
    button,
    place(player?: Element, replayBar?: HTMLElement) {
      if (replayBar) {
        if (host.parentElement !== replayBar) replayBar.append(host)
        return
      }
      const anchor = player && anchorFor(player)
      if (!anchor) host.remove()
      else if (host.nextElementSibling !== anchor) anchor.before(host)
    },
  }
}
