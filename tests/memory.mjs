import { browserPath } from './addons.mjs'
// Run against the staged build with a disposable browser profile and local Twitch fixtures.
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { extensionsForTest, inspectExtensions } from './addons.mjs'
import { sample, html, folder } from './fixture.mjs'
import { resolve } from 'node:path'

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
  const protection = await call('protection')
  assert(protection.info.capacity > 0 && protection.info.availableCapacity >= 0)
  assert.equal(protection.current, undefined)
  const timings = await menu.evaluate(async () => {
    const times = []
    for (let i = 0; i < 101; i++) {
      const start = performance.now()
      const { value } = await chrome.runtime.sendMessage({ to: 'background', op: 'memory' })
      if (!value?.capacity) throw Error('memory reading failed')
      if (i) times.push(performance.now() - start)
    }
    times.sort((a, b) => a - b)
    return { median: times[49], p95: times[94], mean: times.reduce((a, b) => a + b) / times.length }
  })
  console.log('100 warm message + memory query round trips in ms', timings)
  const worker = ctx.serviceWorkers().find((w) => w.url().includes(id))
  // Supply small synthetic budgets. The machine never runs low on memory.
  const total = Math.floor(data.length * 0.58)
  await worker.evaluate((total) => {
    self.reads = []
    self.available = total * 6
    chrome.system.memory.getInfo = async () => {
      self.reads.push(performance.now())
      return { capacity: total * 10, availableCapacity: self.available }
    }
  }, total)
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
      const p = await call('protection')
      const rows = await call('streams')
      const stats = rows.map((x) => x.status)
      if (predicate(p, stats)) return stats
      await menu.waitForTimeout(200)
    } while (Date.now() < deadline)
    console.log(await call('protection'), await call('streams'))
    throw Error('Timed out waiting for ' + predicate)
  }
  const usage = (stats) => stats.reduce((n, s) => n + s.bytes, 0)
  await wait((p, s) => p.current === total && s.length === 2 && s.every((t) => t.bytes > 0))
  await worker.evaluate((n) => {
    self.available = n * 0.7
  }, total)
  const reduced = await wait(
    (p, s) =>
      p.current === Math.floor(total / 2) &&
      p.limited &&
      s.every((t) => t.limited && t.audio) &&
      usage(s) <= p.current,
  )
  assert.equal(reduced.length, 2)
  console.log('Reduced shared limit', Math.floor(total / 2), 'used', usage(reduced))
  await menu.reload()
  await menu.locator('.memory-warning').waitFor({ timeout: 3000 })
  await menu.screenshot({ path: resolve(folder, 'memory-warning.png') })
  await worker.evaluate((n) => {
    self.available = n * 6
  }, total)
  await wait((p) => p.current === total)
  assert.equal(await menu.locator('.chosen').getAttribute('data-seconds'), '90')
  const reads = await worker.evaluate(() => self.reads)
  console.log('Shared monitor samples in ms', reads)
  assert.equal(reads.length, 3)
  assert(reads[1] - reads[0] >= 9500)
  await a.close()
  await b.close()
  await wait((p) => p.current === undefined)
  await menu.waitForTimeout(10600)
  assert.equal(await worker.evaluate(() => self.reads.length), reads.length)
  console.log('Two recordings, memory pressure, recovery, idle shutdown passed')
} finally {
  await ctx.close()
}
