import css from './ui.css?inline'
import popupCss from './popup.css?inline'
import { message } from './shared'
import { settings, titlebar } from './ui'

const shadow = document.querySelector('main')!.attachShadow({ mode: 'open' })
shadow.innerHTML = `<style>${css}${popupCss}</style><div class="shell"><header>${titlebar}<span id="summary">Settings</span></header><main></main></div>`
const main = shadow.querySelector('main')!
void settings(main).catch((e) => (main.textContent = message(e)))
