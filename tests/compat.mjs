import { browserPath } from './addons.mjs'
// Isolated, signed-out browser test with locally staged unpacked extension packages.
// No account data or extension storage is loaded. Does not send chat or save live footage.
import { chromium } from 'playwright-core'
import { controls } from './controls.mjs'
import assert from 'node:assert/strict'
import { extensionsForTest, inspectExtensions } from './addons.mjs'
import {cpSync,copyFileSync,mkdtempSync} from 'node:fs'
import {join} from 'node:path'
const extensions = extensionsForTest(true)
const scratch=mkdtempSync(join('.test-data','compat-rewind-'))
const rewind=extensions.indexOf(extensionsForTest(false)[0])
cpSync(extensions[rewind],scratch,{recursive:true})
for(const file of ['check.html','check.js']) copyFileSync(join('public',file),join(scratch,file))
extensions[rewind]=join(process.cwd(),scratch)
const ctx = await chromium.launchPersistentContext('', {
  executablePath: browserPath,
  headless: true,
  ignoreDefaultArgs: ['--disable-extensions'],
  viewport: { width: 1600, height: 900 },
  args: [
    '--disable-extensions-except=' + extensions.join(','),
    '--load-extension=' + extensions.join(','),
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
  ],
})
try {
  const id = await inspectExtensions(ctx, extensions.length)
  const menu = await ctx.newPage()
  await menu.goto('chrome-extension://' + id + '/popup.html')
  const request = (op, fields = {}) =>
    menu.evaluate(
      async (m) => {
        const r = await chrome.runtime.sendMessage({ to: 'background', ...m })
        if (r?.error) throw Error(r.error)
        return r?.value
      },
      { op, ...fields },
    )
  assert.equal(await menu.evaluate(() => chrome.runtime.getManifest().commands), undefined)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => {
    if (e.stack?.includes('chrome-extension://')) errors.push(e.name)
  })
  page.on('console', (m) => {
    if (m.type() === 'error' && m.location().url.startsWith('chrome-extension://'))
      errors.push([m.location().url.split('/')[2], m.text().slice(0, 110)])
  })
  await page.goto('https://www.twitch.tv/directory/all', { waitUntil: 'domcontentloaded', timeout: 20000 })
  const card = page
    .locator('a[data-a-target="preview-card-image-link"],a[data-a-target="preview-card-title-link"]')
    .first()
  await card.waitFor({ timeout: 16000 })
  await card.click()
  const status = async () => (await request('streams'))[0]?.status
  const wait = (ms) => page.waitForTimeout(ms)
  const until = async (predicate, timeout = 10000) => {
    const start = Date.now()
    do {
      const s = await status()
      if (s && predicate(s)) return s
      await wait(300)
    } while (Date.now() - start < timeout)
    const s = await status()
    throw Error('Timed out ' + predicate + ' ' + JSON.stringify([s?.phase, s?.end, s?.position, s?.audio]))
  }
  await wait(7000)
  const markers = () =>
    page.evaluate(() => {
      const classes = new Set()
      for (const el of document.querySelectorAll(
        '[class*="ffz"],[class*="tp-"],[class*="tp_"],[id^="tp_"],[id^="tp-"]',
      )) {
        for (const c of [el.id, ...el.classList])
          if (/^(?:ffz|tp[-_])/i.test(c) && c.length < 58) classes.add(c)
      }
      return {
        rewind: document.querySelectorAll('#twr-instant-replay').length,
        ffz: [...classes].filter((s) => s.startsWith('ffz')).slice(0, 12),
        previews: [...classes].filter((s) => s.startsWith('tp')).slice(0, 20),
        chat: !!document.querySelector('[data-a-target="chat-input"],[data-a-target="chat-scroller"]'),
        twitchControls: !!document.querySelector('[data-a-target="player-settings-button"]'),
      }
    })
  console.log('Page', await markers())
  const playing = await until((s) => s.end > 12 && s.audio, 35000)
  console.log('Playing', playing.mode, playing.quality, playing.audio, playing.end)
  const check = await ctx.newPage()
  await check.goto('chrome-extension://' + id + '/check.html')
  await check.getByText('Live buffering verified').waitFor({ timeout: 9000 })
  console.log(await check.title())
  await check.goto('chrome-extension://' + id + '/check.html?test=replay')
  await check.getByText('Rewind and return to live verified').waitFor({ timeout: 11000 })
  console.log(await check.title())
  if (process.argv.includes('--separate')) {
    await check.goto('chrome-extension://' + id + '/check.html?test=separate')
    await check.getByText('Rewind and return to live verified').waitFor({ timeout: 46000 })
    console.log('Separate stream', await check.title())
    await wait(600)
    assert.equal((await request('streams')).length, 1)
  }
  await check.close()
  await page.bringToFront()
  await page.mouse.move(600, 320)
  if (process.argv.includes('--ffz')) {
    const toggle = page.locator('[data-a-target="ffz-player-comp-button"]').first()
    await page.mouse.move(510, 350)
    await toggle.waitFor({ state: 'attached', timeout: 6000 })
    const detail = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('video')].map((v) => [
          v._ffz_compressed,
          v._ffz_context?.state,
          v._ffz_compressor?.threshold.value,
          v.closest('[data-compressed]')?.dataset.compressed,
        ]),
      )
    console.log('FFZ audio before', await detail())
    if (!(await detail()).some((v) => v[0])) await toggle.click({ timeout: 5000 })
    await wait(700)
    console.log('FFZ audio after', await detail())
    await page.waitForFunction(
      () => [...document.querySelectorAll('video')].some((v) => v._ffz_compressed),
      null,
      { timeout: 5500 },
    )
    console.log('FFZ compressor active')
  }
  await page.keyboard.press('Shift+J')
  const replay = await until((s) => s.replay && s.end - s.position > 6)
  const sustained = process.argv.includes('--sustain')
  await wait(sustained ? 16500 : 1650)
  const expected = sustained ? 14 : 0.4
  const later = await status()
  assert(
    later.replay && later.position > replay.position + expected && later.end > replay.end + expected,
    'Live and replay must both advance',
  )
  console.log('Replay and live progressing', later.position, later.end)
  if (process.argv.includes('--editor')) {
    const { rect, read, drag, speed, click } = await controls(ctx, page)
    assert.equal((await rect('.track')).width, 0)
    await page.keyboard.press('Shift+C')
    await until((s) => s.editing && s.replay)
    const point = await read('#point', 'el.textContent')
    const width = (await rect('.track')).width
    assert(width > 260)
    const awaitLoop = async (previous = '') => {
      const start = Date.now()
      do {
        await wait(190)
        const src = await read('#replay', 'el?.loop && !el.paused && el.readyState>=2 && el.src')
        if (src && src !== previous) {
          console.log(
            'New loop playing after',
            Date.now() - start,
            'ms',
            await read('#span', 'el.textContent'),
            (await status()).position,
          )
          return src
        }
      } while (Date.now() - start < 14000)
      throw Error(
        'Loop failed ' +
          (await read(
            '.editor',
            "[this.querySelector('#span').textContent,this.querySelector('.toast').textContent,this.querySelector('video.pending')?.readyState]",
          )),
      )
    }
    await drag('.grip.right', width * 0.16)
    const firstLoop = await awaitLoop()
    assert.equal(await read('#point', 'el.textContent'), point)
    assert.equal(await read('#replay', 'el?.loop'), true)
    assert.equal(await read('#replay', 'el.paused'), false)
    const widthBefore = (await rect('.selection')).width
    await drag('.selection', width * 0.03, 0.25)
    await wait(450)
    assert.equal(await read('#replay', 'el.src'), firstLoop)
    await click('.selection', 0.92)
    await awaitLoop(firstLoop)
    assert.equal(await read('#replay', 'el.paused'), false)
    assert(Math.abs((await rect('.selection')).width - widthBefore) < 0.1)
    await click('.selection', 0.5)
    await wait(500)
    assert.equal(await read('#replay', 'el.paused'), false)
    await page.mouse.move(600, 260)
    const box = await rect('.dock')
    await page.screenshot({
      path: '.test-data/clip-editor.png',
      clip: { x: box.x, y: box.y, width: box.width, height: box.height },
    })
    assert.deepEqual(await speed(10), [10, 10])
    await wait(400)
    assert((await status()).replay)
    await page.keyboard.press('Shift+End')
    await until((s) => !s.replay && s.editing, 8000)
    assert.equal(await read('.listen select', 'el.value'), '1')
    await page.keyboard.press('Escape')
    await until((s) => !s.replay && !s.editing)
    console.log('Live clip loop, 10x, return to live and Cancel passed')
  } else {
    await page.keyboard.press('Shift+End')
    await until((s) => !s.replay)
  }
  await page.keyboard.press('Shift+ArrowLeft')
  await wait(600)
  assert(!(await status()).replay, 'Previews shortcut triggered Rewind')
  const final = await markers()
  console.log('After return to live', final, 'Extension errors', errors.slice(0, 6))
  assert.equal(final.rewind, 1)
  assert(
    final.ffz.length > 0 && final.previews.length > 0,
    'Could not verify both Twitch extensions on the page',
  )
  assert(final.twitchControls)
  assert.equal(final.chat, true)
  assert.equal(errors.length, 0)
  console.log('Passed')
} finally {
  await ctx.close()
}
