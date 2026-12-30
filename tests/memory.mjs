import { browserPath } from './addons.mjs'
// Run against the staged build with a disposable browser profile and local Twitch fixtures.
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { extensionsForTest, inspectExtensions } from './addons.mjs'
import { sample, html } from './fixture.mjs'

const data = sample()
const ctx = await chromium.launchPersistentContext('', {
  executablePath: browserPath,
  headless: true,
  ignoreDefaultArgs: ['--disable-extensions'],
  args: [
    '--load-extension=' + extensionsForTest(false)[0],
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
  ],
})
try {
  const id = await inspectExtensions(ctx, 1)
  const menu = await ctx.newPage()
  await menu.setViewportSize({ width: 400, height: 590 })
  await menu.goto('chrome-extension://' + id + '/popup.html')
  const call = (op) =>
    menu.evaluate(async (op) => (await chrome.runtime.sendMessage({ to: 'background', op })).value, op)
  const mem = await call('memory')
  assert(mem.capacity > 0 && mem.availableCapacity >= 0)
  assert.deepEqual(await call('usage'), { bytes: 0, players: 0 })
  assert.equal(await menu.locator('#actual-ram').textContent(), '0 MB')

  await ctx.route('https://www.twitch.tv/**', (route) =>
    route.request().url().endsWith('/sample.mp4')
      ? route.fulfill({ body: data, contentType: 'video/mp4' })
      : route.fulfill({ body: html, contentType: 'text/html' }),
  )
  const a = await ctx.newPage(),
    b = await ctx.newPage()
  await Promise.all([a.goto('https://www.twitch.tv/one'), b.goto('https://www.twitch.tv/two')])
  const wait = async (predicate) => {
    const deadline = Date.now() + 14500
    do {
      const usage = await call('usage')
      const rows = await call('streams')
      const stats = rows.map((x) => x.status)
      if (predicate(usage, stats)) return { usage, stats }
      await menu.waitForTimeout(200)
    } while (Date.now() - deadline < 0)
    console.log(await call('usage'), await call('streams'))
    throw Error('Timed out waiting for ' + predicate)
  }
  const { usage: twoTabs, stats } = await wait(
    (u, s) => u.players === 2 && u.bytes > 0 && s.length === 2 && s.every((t) => t.bytes > 0),
  )
  const summed = stats.reduce((n, s) => n + s.bytes, 0)
  assert(Math.abs(twoTabs.bytes - summed) < 200_000)
  await menu.waitForFunction(
    () => /\(2 players\)$/.test(document.querySelector('main')?.shadowRoot?.querySelector('#actual-ram')?.textContent || ''),
    null,
    { timeout: 3000 },
  )
  console.log('Buffered media across two players:', await menu.locator('#actual-ram').textContent())
  await a.close()
  await wait((u) => u.players === 1 && u.bytes > 0 && u.bytes < twoTabs.bytes)
  await menu.waitForFunction(
    () => /\(1 player\)$/.test(document.querySelector('main')?.shadowRoot?.querySelector('#actual-ram')?.textContent || ''),
    null,
    { timeout: 3000 },
  )
  await b.close()
  await wait((u) => u.players === 0 && u.bytes === 0)
  await menu.waitForFunction(
    () => document.querySelector('main')?.shadowRoot?.querySelector('#actual-ram')?.textContent === '0 MB',
    null,
    { timeout: 3000 },
  )
  console.log('Live multi-tab buffered media tracking and cleanup passed')
} finally {
  await ctx.close()
}
