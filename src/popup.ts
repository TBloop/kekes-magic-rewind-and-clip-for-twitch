import css from './ui.css?inline'
import popupCss from './popup.css?inline'
import { message } from './shared'
import { el, settings, titlebar } from './ui'

const shadow = document.querySelector('main')!.attachShadow({ mode: 'open' })
const main = el('main')
shadow.replaceChildren(
  el('style', undefined, css + popupCss),
  el('div', { class: 'shell' }, el('header', undefined, titlebar(), el('span', { id: 'summary' }, 'Settings')), main),
)
void settings(main)
  .then(() => {
    const emotes = ['dancer.webp', 'oLICKA.webp', 'crumpetDancing.webp'].map((f) =>
      chrome.runtime.getURL(f),
    )
    let emoteIndex = 0
    const dancer = el('img', {
      class: 'dancer',
      src: emotes[0],
      width: 96,
      height: 96,
      alt: '',
      loading: 'lazy',
    })
    dancer.onclick = () => {
      emoteIndex = (emoteIndex + 1) % emotes.length
      dancer.src = emotes[emoteIndex]
    }
    const footer = el(
      'footer',
      { class: 'feedback-footer' },
      dancer,
      el(
        'a',
        {
          href: 'https://github.com/TBloop/kekes-magic-rewind-and-clip-for-twitch/issues',
          target: '_blank',
          rel: 'noopener noreferrer',
        },
        'Suggestions and Bug Reports are appreciated here!',
      ),
    )
    const hint = main.querySelector('.hint')
    if (hint) main.insertBefore(footer, hint)
    else main.append(footer)
  })
  .catch((e) => (main.textContent = message(e)))
