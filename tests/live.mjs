import { browserPath } from './addons.mjs'
/** Optional manual integration probe. Never saves, logs in, or modifies user browser data. */
import { chromium } from 'playwright-core'
import { resolve } from 'node:path'
const ext = resolve(process.argv.includes('--stage') ? '.test-data/stage' : 'dist')
const ctx = await chromium.launchPersistentContext('', {
  executablePath: browserPath,
  headless: true,
  ignoreDefaultArgs: ['--disable-extensions'],
  args: [
    '--disable-extensions-except=' + ext,
    '--load-extension=' + ext,
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
  ],
})
try {
  const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker', { timeout: 8000 }))
  const page = await ctx.newPage()
  page.on('console', (m) => {
    if (m.location().url.startsWith('chrome-extension://')) console.log(m.type(), m.text().slice(0, 200))
  })
  const url = 'https://www.twitch.tv/'
  const long = process.argv.includes('--rollover')
  const channel = process.argv.slice(2).find((arg) => !arg.startsWith('--'))
  if (!channel) {
    await page.goto(url + 'directory/all', { waitUntil: 'domcontentloaded', timeout: 18000 })
    const link = page
      .locator('a[data-a-target="preview-card-image-link"],a[data-a-target="preview-card-title-link"]')
      .first()
    await link.waitFor({ timeout: 14000 })
    await link.click()
  } else {
    if (!/^\w+$/.test(channel)) throw Error('Provide only the channel name')
    await page.goto(url + channel, { waitUntil: 'domcontentloaded', timeout: 18000 })
  }
  const menu = await ctx.newPage()
  await menu.goto(new URL('popup.html', worker.url()).href)
  await menu.getByLabel('Always record highest quality').check()
  await page.bringToFront()
  const request = (op, fields = {}) =>
    menu.evaluate(async (m) => (await chrome.runtime.sendMessage({ to: 'background', ...m })).value, {
      op,
      ...fields,
    })
  let success = false
  for (let i = 0; i < (long ? 34 : 9); i++) {
    await page.waitForTimeout(4000)
    const row = (await request('streams'))?.[0]
    if (!row) continue
    const s = row.status
    console.log(s.phase, s.quality, s.audio, Math.round(s.start), Math.round(s.end), s.bytes, s.source)
    if (s.end > (long ? 95 : 7) && s.audio) {
      if (long && Math.abs(s.end - s.start - 90) > 0.01) throw Error('Incorrect buffer length')
      await page.keyboard.press('Alt+ArrowLeft')
      await page.waitForTimeout(1600)
      const after = (await request('streams'))[0].status
      console.log('Replay', after.replay, after.position)
      await page.keyboard.press('Alt+End')
      if (after.replay && after.position > Math.max(0, s.end - 10) && after.position < s.end - 2) {
        success = true
        break
      }
    }
  }
  if (!success) throw Error('No successful rewind within the test interval')
} finally {
  await ctx.close()
}
