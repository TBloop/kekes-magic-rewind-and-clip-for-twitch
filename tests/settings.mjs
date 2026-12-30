import { browserPath } from './addons.mjs'
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { extensionsForTest, inspectExtensions } from './addons.mjs'
import { folder, sample, html } from './fixture.mjs'
const extensions = extensionsForTest(false)
const ctx = await chromium.launchPersistentContext('', {
  executablePath: browserPath,
  headless: true,
  ignoreDefaultArgs: ['--disable-extensions'],
  args: ['--load-extension=' + extensions[0],'--autoplay-policy=no-user-gesture-required','--mute-audio'],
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
  assert.equal(await binds.count(), 5)
  assert.deepEqual(await binds.allTextContents(), ['Shift+J', 'Shift+L', 'Shift+End', 'Shift+C', 'Shift+S'])
  assert.equal(await page.locator('#shortcuts').count(), 0)
  await binds.last().scrollIntoViewIfNeeded()
  await page.screenshot({ path: resolve(folder, 'shortcuts.png') })
  await binds.first().click()
  await page.keyboard.press('Shift+C')
  await page.getByText('Shortcut already assigned').waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await binds.first().textContent(), 'Shift+J')
  await binds.first().click()
  await page.keyboard.press('Control+Shift+7')
  assert.equal(await binds.first().textContent(), 'Ctrl+Shift+7')
  await binds.first().click()
  await page.keyboard.press('Shift+J')
  await page.reload()
  await auto.waitFor()
  assert.equal(await binds.first().textContent(), 'Shift+J')
  await page.evaluate(() => document.querySelector('main').shadowRoot.querySelector('main').scrollTo(0, 0))
  const seconds = page.locator('[data-key=window]')
  const unit = page.locator('#window-unit')
  const estimate = page.locator('#custom-ram')
  const label = page.locator('.custom-label')
  assert((await label.textContent()).includes('Custom time'))
  assert.equal(await seconds.inputValue(), '')
  assert.equal(await estimate.textContent(), '')
  assert.equal(await page.locator('.chosen small').textContent(), '~90 MB')
  assert.equal(await page.locator('#length,#time-label').count(), 0)
  // Minimalistic caution icons only on 1 hour and 2 hours preset buttons
  assert.equal(await page.locator('.choices button svg.caution').count(), 2)
  assert.equal(await page.locator('[data-seconds="3600"] svg.caution').count(), 1)
  assert.equal(await page.locator('[data-seconds="7200"] svg.caution').count(), 1)
  assert.equal(await page.locator('[data-seconds="1800"] svg.caution').count(), 0)
  // Actual Current RAM Usage starts at 0 MB when no streams are buffering
  assert.equal(await page.locator('#actual-ram').textContent(), '0 MB')
  await page.screenshot({ path: resolve(folder, 'duration.png') })
  await page.locator('[data-seconds="300"]').click()
  assert.equal(await seconds.inputValue(), '')
  assert.equal(await estimate.textContent(), '')
  assert.equal(await page.locator('.chosen small').textContent(), '~225 MB')
  await seconds.pressSequentially('600', {delay: 80})
  assert.equal(await page.evaluate(async () => (await chrome.storage.local.get('settings')).settings.window), 300)
  // Tabbing into the unit picker must not commit a temporary 10-second buffer.
  await page.evaluate(() => {
    window.windowWrites = []
    chrome.storage.onChanged.addListener(({ settings }) => {
      if (settings) window.windowWrites.push(settings.newValue.window)
    })
  })
  await seconds.fill('10')
  await seconds.press('Tab')
  await unit.selectOption('60')
  await unit.press('Tab')
  await page.waitForFunction(() => window.windowWrites.includes(600))
  assert.deepEqual(await page.evaluate(() => window.windowWrites), [600])
  await seconds.fill('6')
  await seconds.press('Escape')
  assert.equal(await seconds.inputValue(), '10')
  assert.deepEqual(await page.evaluate(() => window.windowWrites), [600])
  await unit.selectOption('1')
  await seconds.fill('83')
  assert.equal(await page.locator('.choices .chosen').count(), 0)
  assert.equal(await page.locator('.time-entry.custom').count(), 1)
  assert.equal(await estimate.textContent(), '~62 MB')
  assert((await label.textContent()).includes('Custom time'))
  await page.screenshot({ path: resolve(folder, 'custom-time.png') })
  await seconds.press('Enter')
  await page.reload()
  assert.equal(await seconds.inputValue(), '83')
  assert.equal(await unit.inputValue(), '1')
  assert.equal(await estimate.textContent(), '~62 MB')
  // Typing a value that matches a preset (60 sec = 1 minute) stays in Custom time box instead of jumping to preset
  await seconds.fill('60')
  assert.equal(await page.locator('.choices .chosen').count(), 0)
  assert.equal(await page.locator('.time-entry.custom').count(), 1)
  assert.equal(await seconds.inputValue(), '60')
  assert.equal(await estimate.textContent(), '~45 MB')
  await seconds.press('Enter')
  await page.reload()
  assert.equal(await page.locator('.choices .chosen').count(), 0)
  assert.equal(await page.locator('.time-entry.custom').count(), 1)
  assert.equal(await seconds.inputValue(), '60')
  assert.equal(await unit.inputValue(), '1')
  assert.equal(await estimate.textContent(), '~45 MB')
  await page.locator('[data-key=kbps]').fill('8500')
  assert.equal(await estimate.textContent(), '~64 MB')
  await unit.selectOption('60')
  await seconds.fill('15')
  assert.equal(await estimate.textContent(), '~956 MB')
  await seconds.press('Enter')
  await page.reload()
  assert.equal(await seconds.inputValue(), '15')
  assert.equal(await unit.inputValue(), '60')
  assert.equal(await estimate.textContent(), '~956 MB')

  // Test Chrome 10% RAM threshold warning modal on 1h+ presets and custom time
  const worker = ctx.serviceWorkers().find((w) => w.url().includes(id))
  const GiB = 1024 ** 3
  // Simulate 16 GB system RAM (10% = 1.6 GiB; 1h at 8500 Kbps = 3.83 GB > 10%)
  await worker.evaluate((cap) => {
    chrome.system.memory.getInfo = async () => ({ capacity: cap, availableCapacity: cap / 2 })
  }, 16 * GiB)
  const modal = page.locator('#ram-modal')
  await page.locator('[data-seconds="3600"]').click()
  await modal.waitFor({ state: 'visible' })
  assert((await page.locator('#ram-modal-body').textContent()).includes('16 GB RAM'))
  await page.screenshot({ path: resolve(folder, 'ram-warning.png') })
  await page.locator('#ram-cancel').click()
  await modal.waitFor({ state: 'hidden' })
  // Canceling preserved previous 15-minute custom setting
  assert.equal(await seconds.inputValue(), '15')
  assert.equal(await unit.inputValue(), '60')
  // Confirming 1 hour saves 3600 preset and clears Custom input
  await page.locator('[data-seconds="3600"]').click()
  await modal.waitFor({ state: 'visible' })
  await page.locator('#ram-ok').click()
  await modal.waitFor({ state: 'hidden' })
  assert.equal(await page.locator('[aria-pressed=true]').first().getAttribute('data-seconds'), '3600')
  assert.equal(await page.locator('.time-entry.custom').count(), 0)
  assert.equal(await seconds.inputValue(), '')
  // Manual custom time = 2 hours triggers warning modal on low RAM, and stays in Custom time box (NOT preset button!)
  await unit.selectOption('3600')
  assert.equal(await page.locator('.choices .chosen').count(), 0)
  assert.equal(await page.locator('.time-entry.custom').count(), 1)
  await seconds.fill('2')
  await seconds.press('Enter')
  await modal.waitFor({ state: 'visible' })
  await page.locator('#ram-ok').click()
  await modal.waitFor({ state: 'hidden' })
  assert.equal(await page.locator('.choices .chosen').count(), 0)
  assert.equal(await page.locator('.time-entry.custom').count(), 1)
  assert.equal(await seconds.inputValue(), '2')
  assert.equal(await unit.inputValue(), '3600')
  assert.equal(await estimate.textContent(), '~7.65 GB')
  await page.reload()
  assert.equal(await page.locator('.choices .chosen').count(), 0)
  assert.equal(await page.locator('.time-entry.custom').count(), 1)
  assert.equal(await seconds.inputValue(), '2')
  assert.equal(await unit.inputValue(), '3600')

  // Clicking into empty Custom time box highlights ONLY Custom time; closing without typing preserves the previous window
  await page.locator('[data-seconds="300"]').click()
  assert.equal(await page.locator('[aria-pressed=true]').first().getAttribute('data-seconds'), '300')
  assert.equal(await seconds.inputValue(), '')
  await page.locator('.time-entry').click()
  assert.equal(await page.locator('.choices .chosen').count(), 0)
  assert.equal(await page.locator('.time-entry.custom').count(), 1)
  await page.reload()
  await auto.waitFor()
  assert.equal(await page.locator('[aria-pressed=true]').first().getAttribute('data-seconds'), '300')
  assert.equal(await page.locator('.time-entry.custom').count(), 0)
  assert.equal(await seconds.inputValue(), '')

  // Simulate 128 GB system RAM (10% = 12.8 GiB; 1h at 8500 Kbps = 3.83 GB <= 10% -> no warning!)
  await worker.evaluate((cap) => {
    chrome.system.memory.getInfo = async () => ({ capacity: cap, availableCapacity: cap / 2 })
  }, 128 * GiB)
  await page.locator('[data-seconds="120"]').click()
  await page.locator('[data-seconds="3600"]').click()
  await page.waitForTimeout(150)
  assert.equal(await modal.isVisible(), false)
  assert.equal(await page.locator('[aria-pressed=true]').first().getAttribute('data-seconds'), '3600')
  await page.locator('[data-seconds="120"]').click()
  console.log('Presets, independent custom time box, atomic number and unit edits, caution icons, RAM warning and buffered media passed')

  assert.equal(await channels.isVisible(), false)
  const stepOptions = await page.locator('[data-key=step] option').allTextContents()
  assert.deepEqual(stepOptions, [
    '5 sec',
    '10 sec',
    '15 sec',
    '30 sec',
    '1 min',
    '2 min',
    '3 min',
    '5 min',
    '10 min',
    '20 min',
    '30 min',
  ])
  assert.equal(await page.locator('[data-key=step]').inputValue(), '5')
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
  const fastMode = page.locator('[data-key=fastMode]')
  assert.equal(await fastMode.isChecked(), false)
  const helpTip = page.locator('.help-tip')
  assert.equal(await helpTip.count(), 1)
  assert.match(await helpTip.getAttribute('title'), /stutter.*conversion/i)
  // Clicking the ? circle should not toggle Fast Mode checkbox
  await helpTip.click()
  assert.equal(await fastMode.isChecked(), false)
  const fastClips=page.locator('[data-key=fastClips]')
  assert.equal(await fastClips.isChecked(),false)
  await fastMode.check()
  assert.equal(await fastClips.isChecked(),false)
  await page.locator('[data-key=ffz]').uncheck()
  await page.reload()
  await auto.waitFor()
  assert.equal(await page.locator('[data-seconds="120"] small').textContent(), '~128 MB')
  assert.equal(await fastMode.isChecked(), true)
  assert.equal(await page.locator('[data-key=ffz]').isChecked(), false)
  assert(await channels.isVisible())
  await fastMode.uncheck()
  await fastClips.check()
  assert.equal(await fastMode.isChecked(),false)
  await fastClips.uncheck()
  await page.locator('[data-key=ffz]').check()
  await page.locator('details summary').filter({ hasText: 'File naming' }).click()
  const filename = page.locator('[data-key=filename]')
  await filename.scrollIntoViewIfNeeded()
  assert.equal(await page.locator('#choose,#forget,#flag,#folderNote,[data-key=folder]').count(), 0)
  await page.screenshot({ path: resolve(folder, 'save-settings.png') })
  await filename.fill('{channel}_clip')
  await filename.press('Tab')
  // Inspect the download request in this disposable profile without opening an OS dialog.
  await worker.evaluate(() => {
    self.exportsForTest = []
    chrome.downloads.download = async ({ filename, saveAs }) => {
      self.exportsForTest.push({ filename, saveAs })
      throw new Error('Test dialog canceled')
    }
  })
  // Exercise the actual clip pipeline, including the Save As request.
  await auto.selectOption('all')
  await page.waitForTimeout(100)
  assert.equal(await page.evaluate(async()=> (await chrome.storage.local.get('settings')).settings.auto),'all')
  const data=sample()
  await ctx.route('https://www.twitch.tv/**',route=>route.request().url().endsWith('sample.mp4')
    ? route.fulfill({body:data,contentType:'video/mp4'})
    : route.fulfill({body:html,contentType:'text/html'}))
  const stream=await ctx.newPage()
  await stream.goto('https://www.twitch.tv/fixture')
  await stream.bringToFront()
  const untilResult=async(op,check)=>{
    for(let i=0;i<100;i++){
      const rows=await page.evaluate(async op=>(await chrome.runtime.sendMessage({to:'background',op})).value,op)
      if(check(rows)) return
      await stream.waitForTimeout(120)
    }
    throw Error('Timed out waiting for '+op)
  }
  await untilResult('streams',rows=>rows?.[0]?.status?.end>3)
  const result=await page.evaluate(async()=>{
    const [{id,status}]=(await chrome.runtime.sendMessage({to:'background',op:'streams'})).value
    const action=command=>chrome.tabs.sendMessage(id,{op:'action',command,target:status.target})
    const open=await action('clip')
    const state=await chrome.tabs.sendMessage(id,{op:'status'})
    const out=await action('export')
    return {...out,open,state}
  })
  assert.equal(result.open.message,'')
  assert(result.state.editing)
  assert.equal(result.message,'Save canceled.')
  await untilResult('reports',rows=>rows?.[0]?.outcome==='Canceled')
  const canceled=await page.evaluate(async()=>({databases:await indexedDB.databases(),pending:await chrome.storage.session.getKeys()}))
  assert.deepEqual(canceled.databases, [])
  assert.deepEqual(canceled.pending, [])
  const requests = await worker.evaluate(() => self.exportsForTest)
  assert.deepEqual(requests, [{ filename: 'fixture_clip.mp4', saveAs: true }])
  console.log('Settings, Save As and cancellation without a stored copy passed')
} finally {
  await ctx.close()
}
