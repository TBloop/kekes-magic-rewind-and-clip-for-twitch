import { exportsForTest, inspectExport } from './downloads.mjs'
import { browserPath } from './addons.mjs'
import { chromium } from 'playwright-core'
import { sample, html, folder } from './fixture.mjs'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
import { extensionsForTest, inspectExtensions } from './addons.mjs'
const extensions = extensionsForTest(process.argv.includes('--compat'))
const executablePath = browserPath
const data = sample()
const ctx = await chromium.launchPersistentContext('', {
  executablePath,
  headless: true,
  ignoreDefaultArgs: ['--disable-extensions'],
  acceptDownloads: true,
  downloadsPath: folder,
  args: [
    '--disable-extensions-except=' + extensions.join(','),
    '--load-extension=' + extensions.join(','),
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
  ],
})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  const id = await inspectExtensions(ctx, extensions.length)
  ctx.on('weberror', (e) => console.warn(e.error()))
  ctx.on('console', (m) => {
    if (['error', 'warning'].includes(m.type())) console.log(m.type(), m.text().slice(0, 300))
  })
  await ctx.route('https://www.twitch.tv/**', (route) =>
    route.request().url().endsWith('/sample.mp4')
      ? route.fulfill({ body: data, contentType: 'video/mp4' })
      : route.fulfill({ body: html, contentType: 'text/html' }),
  )
  async function open(name) {
    const p = await ctx.newPage()
    await p.goto('https://www.twitch.tv/' + name)
    return p
  }
  const a = await open('example'),
    b = await open('second'),
    c = await open('worker')
  const menu = await ctx.newPage()
  await menu.setViewportSize({ width: 400, height: 590 })
  await menu.goto('chrome-extension://' + id + '/popup.html')
  const call = async (op, fields = {}) =>
    menu.evaluate(
      async (m) => {
        const r = await chrome.runtime.sendMessage({ to: 'background', ...m })
        if (r?.error) throw Error(r.error)
        return r?.value
      },
      { op, ...fields },
    )
  const streams = () => call('streams')
  async function until(check, ms = 12000) {
    const start = Date.now()
    do {
      const rows = await streams()
      if (check(rows)) return rows
      await sleep(250)
    } while (Date.now() - start < ms)
    console.log(
      'streams',
      await streams(),
      await a.evaluate(() => [
        document.querySelector('video').currentTime,
        !!document.querySelector('#twr-instant-replay'),
      ]),
    )
    throw Error('Timeout ' + check)
  }
  assert.equal(await menu.evaluate(() => chrome.runtime.getManifest().commands), undefined)
  await sleep(2300)
  console.log('Initial', await streams())
  await until(
    (r) => r.some((t) => t.status.channel === 'worker' && t.status.mode === 'Original' && t.status.audio),
    3500,
  )
  await c.close()
  await menu.screenshot({ path: resolve(folder, 'popup.png') })
  assert.equal(await menu.locator('nav,[data-cmd=pin]').count(), 0)
  assert(await menu.locator('[data-key=ffz]').isChecked())
  const estimate = menu.locator('[data-seconds="120"] small')
  const rate = menu.locator('[data-key=kbps]')
  await rate.fill('12500')
  assert.equal(await estimate.textContent(), '~188 MB')
  await rate.fill('6000')
  assert.equal(await estimate.textContent(), '~90 MB')
  await menu.screenshot({ path: resolve(folder, 'settings.png') })
  await menu.getByRole('button', { name: '2 minutes' }).click({ timeout: 2000 })
  // Wait for both remaining tabs to buffer and verify live Actual Current RAM Usage updates
  const rows = await until((r) =>
    r.some((t) => t.status.channel === 'example' && t.status.end > 5 && t.status.audio),
  )
  await menu.waitForFunction(
    () => /\d.*MB \(2 tabs\)$/.test(document.querySelector('main')?.shadowRoot?.querySelector('#actual-ram')?.textContent || ''),
    null,
    { timeout: 3000 },
  )
  console.log('Live Actual Current RAM Usage:', await menu.locator('#actual-ram').textContent())
  const first = rows.find((t) => t.status.channel === 'example')
  const second = rows.find((t) => t.status.channel === 'second')
  const run = (command, id = first.id) =>
    menu.evaluate(({ command, id }) => chrome.tabs.sendMessage(id, { op: 'action', command }), {
      command,
      id,
    })
  await a.bringToFront()
  await until((r) => r[0]?.id === first.id, 2500)
  // Verify default Shift+J / Shift+L are ignored in BOTH standard <input> AND Twitch Slate contenteditable chat box
  await a.locator('input').focus()
  await a.keyboard.press('Shift+J')
  assert(!(await streams())[0].status.replay)
  await a.evaluate(() => {
    const chat = document.createElement('div')
    chat.id = 'mock-slate-chat'
    chat.setAttribute('contenteditable', 'true')
    chat.setAttribute('role', 'textbox')
    chat.textContent = 'hello '
    document.body.append(chat)
    chat.focus()
  })
  await a.keyboard.press('Shift+J')
  await a.keyboard.press('Shift+L')
  assert(!(await streams())[0].status.replay)
  await a.evaluate(() => document.querySelector('#mock-slate-chat')?.remove())
  // Remap back shortcut and confirm default Shift+L forward + remapped back work cleanly outside chat
  await menu.locator('[data-bind="back"]').click()
  await menu.keyboard.press('Alt+F7')
  await menu.waitForFunction(
    async () => (await chrome.storage.local.get('settings')).settings.keys.back === 'Alt+F7',
    null,
    { timeout: 2000 },
  )
  await a.bringToFront()
  await a.locator('input').focus()
  await a.keyboard.press('Alt+F7')
  assert(!(await streams())[0].status.replay)
  await a.locator('input').evaluate((el) => el.blur())
  await a.keyboard.press('Alt+F7')
  await sleep(800)
  const before = (await streams())[0].status
  console.log('After rewind', before)
  assert(before.replay && before.end - before.position > 2)
  assert((await streams()).every((row) => row.id === first.id || !row.status.replay))
  console.log('Default Shift+J/L and remapped key ignore chat inputs and rewind only the focused stream')
  await a.screenshot({ path: resolve(folder, 'player.png'), clip: { x: 0, y: 0, width: 800, height: 450 } })
  await sleep(750)
  await a.keyboard.press('Shift+C')
  await until((r) => r.some((t) => t.id === first.id && t.status.editing))
  const worker = ctx.serviceWorkers().find((w) => w.url().includes(id))
  await worker.evaluate(() => {
    const download = chrome.downloads.download
    chrome.downloads.download = async () => {
      chrome.downloads.download = download
      throw Error('User canceled')
    }
  })
  assert.equal((await run('export')).message, 'Save canceled.')
  assert((await streams()).find((t) => t.id === first.id).status.editing)
  assert.equal((await exportsForTest(menu)).length, 0)
  console.log('Cancel kept editor open without saving. Retrying the same selection.')
  console.log('Save', await run('export'))
  const clips = await exportsForTest(menu)
  assert.equal(clips.length, 1)
  const firstDur = inspectExport(clips[0]).duration
  assert(firstDur >= before.end - 0.5 && firstDur <= 8.2, 'Expected ~8s or full available clip, got ' + firstDur)
  await run('live')
  await a.evaluate(() => {
    const ad = document.createElement('div')
    ad.dataset.aTarget = 'video-ad-label'
    document.querySelector('.video-player').append(ad)
  })
  await sleep(600)
  const held = (await streams())[0].status
  await sleep(1800)
  assert.equal((await streams())[0].status.end, held.end)
  console.log('During ad', held)
  await a.evaluate(() => document.querySelector('[data-a-target="video-ad-label"]').remove())
  await until((r) => r[0].status.gaps > 0 && r[0].status.end > held.end + 0.4, 6000)
  console.log('Recovered', await streams())
  await run('clip')
  await run('export')
  // Test Shift+S instant Save All auto-save to Downloads (no Save As dialog)
  await a.bringToFront()
  await a.keyboard.press('Shift+S')
  for (let i = 0; i < 40 && (await exportsForTest(menu)).length < 3; i++) await sleep(200)
  const all = await exportsForTest(menu)
  assert.equal(all.length, 3)
  console.log('Saved clip duration', inspectExport(all[1]).duration, 'Save All duration', inspectExport(all[2]).duration)
  console.log('Clip + Save All (Shift+S) exports succeeded cleanly')
  // Verify Save All popup button is enabled on active recording tab and explains disabled state on custom list
  await menu.waitForFunction(
    () => {
      const btn = document.querySelector('main')?.shadowRoot?.querySelector('#save-all')
      return btn && !btn.disabled && /^Save All \d{2}s/.test(btn.textContent || '')
    },
    null,
    { timeout: 3000 },
  )
  await menu.evaluate(() => {
    const root = document.querySelector('main').shadowRoot
    const mode = root.querySelector('[data-key=auto]')
    mode.value = 'list'
    mode.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await menu.waitForFunction(
    () => {
      const root = document.querySelector('main')?.shadowRoot
      const btn = root?.querySelector('#save-all')
      const wrap = root?.querySelector('#save-all-wrap')
      return btn?.disabled && wrap?.title?.includes('not in your custom recording list')
    },
    null,
    { timeout: 3000 },
  )
  await menu.evaluate(() => {
    const root = document.querySelector('main').shadowRoot
    const mode = root.querySelector('[data-key=auto]')
    mode.value = 'all'
    mode.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await a.evaluate(() => history.pushState({}, '', '/another_channel'))
  await until((r) => r.some((t) => t.status.channel === 'another_channel' && !t.status.end))
  // Operate the popup while the Twitch fixture is the focused tab.
  await a.bringToFront()
  await menu.evaluate(() => {
    const mode = document.querySelector('main').shadowRoot.querySelector('[data-key=auto]')
    mode.value = 'manual'
    mode.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await until((rows) => rows.length === 2 && rows.every((r) => !r.status.active))
  const record = menu.locator('#record')
  await menu.getByRole('button', { name: 'Start recording another_channel' }).waitFor({ timeout: 3000 })
  await record.evaluate((el) => el.click())
  await until(
    (rows) =>
      rows.find((r) => r.id === first.id)?.status.active &&
      !rows.find((r) => r.id === second.id)?.status.active,
  )
  await menu.getByRole('button', { name: 'Stop recording another_channel' }).waitFor({ timeout: 3000 })
  await record.evaluate((el) => el.click())
  await until((rows) => rows.every((r) => !r.status.active))
  console.log('Manual recording controls only the active tab')
  await b.close()
  await until((r) => r.length === 1)
  console.log('SPA and tab cleanup OK')
} finally {
  await ctx.close()
}
