import { browserPath } from './addons.mjs'
// Load the locally installed build in a disposable profile, replace it with the
// staged files, and verify that only the remappable in-page keys remain.
import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from 'playwright-core'

const extension = await mkdtemp(resolve('.test-data/upgrade-'))
const stage = resolve('.test-data/stage')
await cp('dist', extension, { recursive: true })
const ctx = await chromium.launchPersistentContext('', {
  executablePath: browserPath,
  headless: true,
  ignoreDefaultArgs: ['--disable-extensions'],
  args: ['--load-extension=' + extension],
})
try {
  const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker', { timeout: 9000 }))
  const url = new URL(worker.url())
  const page = await ctx.newPage()
  const inspect = () =>
    page.evaluate(async () => [
      chrome.runtime.getManifest().version,
      ((await chrome.commands?.getAll()) ?? []).filter((c) => c.shortcut).map((c) => [c.name, c.shortcut]),
    ])
  const go = async (path) => page.goto(new URL(path, url).href)
  await page.goto('chrome://extensions')
  // Unpacked updates require Developer mode. This profile is disposable.
  const developer = page.locator('extensions-toolbar #devMode')
  if (
    (await developer.getAttribute('aria-pressed')) !== 'true' &&
    (await developer.getAttribute('aria-checked')) !== 'true'
  )
    await developer.click({ timeout: 3000 })
  await page.waitForTimeout(500)
  await go('popup.html')
  await page.locator('[data-bind=back]').click()
  await page.keyboard.press('Alt+F7')
  await page.locator('[data-bind=live]').click()
  await page.keyboard.press('Backspace')
  await page.waitForFunction(
    async () => (await chrome.storage.local.get('settings')).settings?.keys?.live === '',
  )
  const before = await inspect()
  console.log('Prior build', before)
  const manifest = JSON.parse(await readFile(resolve(stage, 'manifest.json'), 'utf8'))
  await cp(stage, extension, { recursive: true })
  await cp('tests/dev-reload', extension, { recursive: true })
  if (before[0] !== manifest.version) {
    page.on('pageerror', (e) => console.error(e))
    page.on('console', (m) => console.log(m.text()))
    await go('dev-reload.html?apply=' + manifest.version)
    await new Promise((r) => setTimeout(r, 600))
    console.log(await page.title().catch(() => 'Closed'))
    await new Promise((r) => setTimeout(r, 2200))
  }
  const check = await ctx.newPage()
  await check.goto(new URL('popup.html', url).href)
  const [version, bindings] = await check.evaluate(async () => [
    chrome.runtime.getManifest().version,
    ((await chrome.commands?.getAll()) ?? []).filter((c) => c.shortcut).map((c) => [c.name, c.shortcut]),
  ])
  assert.equal(version, manifest.version)
  assert.equal(manifest.commands, undefined)
  assert.deepEqual(bindings, [])
  await check.locator('[data-bind=back]').waitFor()
  assert.equal(await check.locator('[data-bind=back]').textContent(), 'Alt+F7')
  assert.equal(await check.locator('[data-bind=live]').textContent(), 'Unassigned')
  assert.equal(await check.locator('[data-bind]').count(), 4)
  assert.equal(await check.locator('#shortcuts').count(), 0)
  console.log('Updated', version, 'No registered bindings. Custom and cleared in-page keys preserved.')
  const twitch = await ctx.newPage()
  await twitch.route('https://www.twitch.tv/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<div class="video-player"><video></video></div>',
    }),
  )
  await twitch.goto('https://www.twitch.tv/example')
  const host = twitch.locator('#twr-instant-replay')
  await host.waitFor({ state: 'attached', timeout: 5000 })
  await check.evaluate(() => setTimeout(() => chrome.runtime.reload(), 100))
  await host.waitFor({ state: 'detached', timeout: 5000 })
  await twitch.evaluate(() => {
    document.querySelector('video').dispatchEvent(new Event('playing'))
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  await twitch.waitForTimeout(350)
  assert.equal(await host.count(), 0)
  await twitch.reload()
  await host.waitFor({ state: 'attached', timeout: 5000 })
  assert.equal(await host.count(), 1)
  console.log('Old controls stayed detached after reload. Refresh mounted exactly one player.')
} finally {
  await ctx.close()
}
