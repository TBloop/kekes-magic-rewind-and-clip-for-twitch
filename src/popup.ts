import css from './ui.css?inline'
import popupCss from './popup.css?inline'
import { message } from './shared'
import { settings, titlebar } from './ui'

const shadow = document.querySelector('main')!.attachShadow({ mode: 'open' })
shadow.innerHTML = `<style>${css}${popupCss}</style><div class="shell"><header>${titlebar}<span id="summary">Settings</span></header><main></main></div>`
const main = shadow.querySelector('main')!
void settings(main)
  .then(() => {
    const footer = document.createElement('footer')
    footer.className = 'feedback-footer'
    const emotes = ['dancer.webp', 'oLICKA.webp', 'crumpetDancing.webp'].map((f) =>
      chrome.runtime.getURL(f),
    )
    let emoteIndex = 0
    footer.innerHTML = `<img class="dancer" src="${emotes[0]}" width="96" height="96" alt="" loading="lazy" /><a href="https://github.com/TBloop/kekes-magic-rewind-and-clip-for-twitch/issues" target="_blank" rel="noopener noreferrer">Suggestions and Bug Reports are appreciated here!</a>`
    const dancer = footer.querySelector<HTMLImageElement>('.dancer')!
    dancer.onclick = () => {
      emoteIndex = (emoteIndex + 1) % emotes.length
      dancer.src = emotes[emoteIndex]
    }
    const hint = main.querySelector('.hint')
    if (hint) main.insertBefore(footer, hint)
    else main.append(footer)
  })
  .catch((e) => (main.textContent = message(e)))
