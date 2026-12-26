import { browserPath } from './addons.mjs'
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { extensionsForTest, inspectExtensions } from './addons.mjs'
import { folder, sample } from './fixture.mjs'
const extensions = extensionsForTest(false)
const ctx = await chromium.launchPersistentContext('', {
  executablePath: browserPath,
  headless: true,
  ignoreDefaultArgs: ['--disable-extensions'],
  args: ['--load-extension=' + extensions[0]],
})
ctx.setDefaultTimeout(5000)
try {
  const id = await inspectExtensions(ctx, 1)
  const url = 'chrome-extension://' + id + '/popup.html'
  const page = await ctx.newPage()
  await page.setViewportSize({ width: 400, height: 590 })
  await page.goto(url)
  const auto = page.locator('[data-key=auto]'),
    channels = page.locator('[data-key=channels]')
  await auto.waitFor()
  assert.equal(await page.title(), "keke's Magic Rewind and Clip for Twitch")
  await page.waitForFunction(
    () => document.querySelector('main').shadowRoot.querySelector('img.logo')?.naturalWidth === 48,
  )
  const binds = page.locator('[data-bind]')
  assert.equal(await binds.count(), 4)
  assert.deepEqual(await binds.allTextContents(), ['Alt+ArrowLeft', 'Alt+ArrowRight', 'Alt+End', 'Alt+C'])
  assert.equal(await page.locator('#shortcuts').count(), 0)
  await binds.last().scrollIntoViewIfNeeded()
  await page.screenshot({ path: resolve(folder, 'shortcuts.png') })
  await binds.first().click()
  await page.keyboard.press('Alt+c')
  await page.getByText('Shortcut already assigned').waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await binds.first().textContent(), 'Alt+ArrowLeft')
  await binds.first().click()
  await page.keyboard.press('Control+Shift+7')
  assert.equal(await binds.first().textContent(), 'Ctrl+Shift+7')
  await binds.first().click()
  await page.keyboard.press('Alt+ArrowLeft')
  await page.reload()
  await auto.waitFor()
  assert.equal(await binds.first().textContent(), 'Alt+ArrowLeft')
  await page.evaluate(() => document.querySelector('main').shadowRoot.querySelector('main').scrollTo(0, 0))
  const seconds = page.locator('[data-key=window]')
  const estimate = page.locator('#custom-ram')
  const label = page.locator('.custom-label')
  assert((await label.textContent()).includes('Custom time'))
  assert.equal(await seconds.inputValue(), '')
  assert.equal(await estimate.textContent(), '')
  assert.equal(await page.locator('.chosen small').textContent(), '~68 MB')
  assert.equal(await page.locator('#length,#time-label').count(), 0)
  await page.screenshot({ path: resolve(folder, 'duration.png') })
  await page.locator('[data-seconds="180"]').click()
  assert.equal(await seconds.inputValue(), '')
  assert.equal(await estimate.textContent(), '')
  assert.equal(await page.locator('.chosen small').textContent(), '~135 MB')
  await seconds.fill('83')
  assert.equal(await page.locator('.choices .chosen').count(), 0)
  assert.equal(await estimate.textContent(), '~62 MB')
  assert((await label.textContent()).includes('Custom time'))
  await page.screenshot({ path: resolve(folder, 'custom-time.png') })
  await seconds.press('Tab')
  await page.reload()
  assert.equal(await seconds.inputValue(), '83')
  assert.equal(await estimate.textContent(), '~62 MB')
  await page.locator('[data-key=kbps]').fill('8500')
  assert.equal(await estimate.textContent(), '~88 MB')
  await seconds.fill('90')
  assert.equal(await estimate.textContent(), '~96 MB')
  assert.equal(await page.locator('[aria-pressed=true]').first().getAttribute('data-seconds'), '90')
  await seconds.press('Tab')
  assert.equal(await seconds.inputValue(), '')
  assert.equal(await estimate.textContent(), '')
  assert.equal(await page.locator('.chosen small').textContent(), '~96 MB')
  console.log('Preset, custom time, persistence and matching preset passed')
  assert.equal(await channels.isVisible(), false)
  await auto.selectOption('list')
  assert(await channels.isVisible())
  await channels.fill('example, stream2')
  await channels.press('Tab')
  await auto.selectOption('manual')
  assert.equal(await channels.isVisible(), false)
  assert(await page.locator('#manual').isVisible())
  await auto.selectOption('all')
  assert.equal(await channels.isVisible(), false)
  assert.equal(await page.locator('#manual').isVisible(), false)
  await auto.selectOption('list')
  assert.equal(await channels.inputValue(), 'example, stream2')
  await page.locator('[data-key=kbps]').fill('8500')
  await page.locator('[data-key=ffz]').uncheck()
  await page.reload()
  await auto.waitFor()
  assert.equal(await page.locator('[data-seconds="90"] small').textContent(), '~96 MB')
  assert.equal(await page.locator('[data-key=ffz]').isChecked(), false)
  assert(await channels.isVisible())
  await page.locator('[data-key=ffz]').check()
  await page.locator('details summary').filter({ hasText: 'File naming' }).click()
  const filename = page.locator('[data-key=filename]')
  await filename.scrollIntoViewIfNeeded()
  assert.equal(await page.locator('#choose,#forget,#flag,#folderNote,[data-key=folder]').count(), 0)
  await page.screenshot({ path: resolve(folder, 'save-settings.png') })
  await filename.fill('{channel}_clip')
  await filename.press('Tab')
  // Inspect the download request in this disposable profile without opening an OS dialog.
  const worker = ctx.serviceWorkers().find((w) => w.url().includes(id))
  await worker.evaluate(() => {
    self.exportsForTest = []
    chrome.downloads.download = async ({ filename, saveAs }) => {
      self.exportsForTest.push({ filename, saveAs })
      throw new Error('Test dialog canceled')
    }
  })
  const canceled = await page.evaluate(async (b64) => {
    const blob = await (await fetch('data:video/mp4;base64,' + b64)).blob()
    const { error } = await chrome.runtime.sendMessage({
      to: 'background',
      op: 'export',
      meta: { title: 'Test', channel: 'fixture', category: '' },
      recorded: 1000000,
      blob,
      quality: '360p',
    })
    return { error, databases: await indexedDB.databases(), pending: await chrome.storage.session.getKeys() }
  }, sample().toString('base64'))
  assert.equal(canceled.error, 'Save canceled.')
  assert.deepEqual(canceled.databases, [])
  assert.deepEqual(canceled.pending, [])
  const requests = await worker.evaluate(() => self.exportsForTest)
  assert.deepEqual(requests, [{ filename: 'fixture_clip.mp4', saveAs: true }])
  console.log('Settings, Save As and cancellation without a stored copy passed')
} finally {
  await ctx.close()
}
