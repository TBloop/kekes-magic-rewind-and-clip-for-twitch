import { exportsForTest, inspectExport } from './downloads.mjs'
import { browserPath } from './addons.mjs'
import { controls } from './controls.mjs'
import { chromium } from 'playwright-core'
import { sample, html, folder } from './fixture.mjs'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
import { extensionsForTest, inspectExtensions } from './addons.mjs'
const extensions = extensionsForTest(process.argv.includes('--compat'))
const executablePath = browserPath
const data = sample()
const player = html.replace(
  '</video>',
  `</video>
  <div data-a-target="player-controls" style="position:absolute;bottom:8px;right:14px">
    <div class="player-controls__right-control-group" style="display:flex;align-items:center">
      <div><div><button data-a-target="player-clip-button">Clip</button></div></div>
      <div><button data-a-target="player-settings-button">Settings</button></div>
    </div>
  </div>`,
)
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
async function exercise() {
  const id = await inspectExtensions(ctx, extensions.length)
  ctx.on('weberror', (e) => console.warn(e.error()))
  ctx.on('console', (m) => {
    if (['error', 'warning'].includes(m.type())) console.log(m.type(), m.text().slice(0, 300))
  })
  await ctx.route('https://www.twitch.tv/**', (route) =>
    route.request().url().endsWith('/sample.mp4')
      ? route.fulfill({ body: data, contentType: 'video/mp4' })
      : route.fulfill({ body: player, contentType: 'text/html' }),
  )
  async function open(name) {
    const p = await ctx.newPage()
    await p.goto('https://www.twitch.tv/' + name)
    return p
  }

  const a = await open('example')
  await a.setViewportSize({ width: 960, height: 540 })
  const menu = await ctx.newPage()
  await menu.goto('chrome-extension://' + id + '/popup.html')
  const state = () =>
    menu.evaluate(
      async () => (await chrome.runtime.sendMessage({ to: 'background', op: 'streams' })).value[0]?.status,
    )
  const { read, rect, click, drag, speed } = await controls(ctx, a)
  const shot = (name) =>
    a.screenshot({ path: resolve(folder, name + '.png'), clip: { x: 0, y: 0, width: 800, height: 450 } })
  const until = async (pred, ms = 5000) => {
    let s
    for (let t = Date.now(); Date.now() - t < ms; ) {
      s = await state()
      if (s && pred(s)) return s
      await sleep(80)
    }
    throw Error('Timeout ' + pred + ' ' + JSON.stringify(s))
  }
  await a.bringToFront()
  const clip = a.locator('#twr-clip')
  const row = a.locator('.player-controls__right-control-group')
  const beside = (name) =>
    a.waitForFunction(
      (name) =>
        document
          .querySelector('#twr-clip')
          ?.nextElementSibling?.querySelector('[data-a-target="' + name + '"]') != null,
      name,
      { timeout: 2200 },
    )
  await beside('player-clip-button')
  assert.equal(await clip.count(), 1)
  const toggle = menu.getByLabel('Show purple clip button on player')
  await toggle.uncheck()
  await clip.waitFor({ state: 'detached', timeout: 2000 })
  assert.equal(await a.locator('[data-a-target="player-clip-button"]').count(), 1)
  await toggle.check()
  await beside('player-clip-button')
  await a.bringToFront()
  assert.equal((await rect('.dock')).width, 0)
  const visible = () => clip.evaluate((el) => el.checkVisibility({ opacityProperty: true }))
  await row.evaluate((el) => (el.style.opacity = '0'))
  assert.equal(await visible(), false)
  await row.evaluate((el) => (el.style.opacity = '1'))
  assert.equal(await visible(), true)
  await row.evaluate((el) => {
    const copy = el.cloneNode(true)
    copy.querySelector('#twr-clip').remove()
    copy.firstElementChild.remove()
    el.replaceWith(copy)
  })
  await beside('player-settings-button')
  await row.evaluate((el) => {
    el.insertAdjacentHTML(
      'afterbegin',
      '<div><button data-a-target="ffz-player-clip-button">Clip</button></div>',
    )
  })
  await beside('ffz-player-clip-button')
  await row.evaluate((el) => {
    el.insertAdjacentHTML('afterbegin', '<div><button data-a-target="player-clip-button">Clip</button></div>')
  })
  await beside('player-clip-button')
  assert.equal(await clip.count(), 1)
  console.log('Native placement, visibility, row replacement, FFZ and Settings fallbacks passed')
  await until((s) => s.end > 4.5, 9000)
  if (process.argv.includes('--smooth')) {
    await a.keyboard.press('Shift+J')
    await until((s) => s.replay)
    await sleep(400)
    const first = await state()
    const url = await read('#replay', 'el.src')
    await read(
      '#replay',
      '(el.dataset.waits="0",el.addEventListener("waiting",()=>el.dataset.waits=String(+el.dataset.waits+1)),true)',
    )
    const samples = []
    for (let i = 0; i < 10; i++) {
      await sleep(800)
      const s = await state()
      const meta = await read(
        '#replay',
        'el&&[el.src,el.currentTime,el.buffered.end(el.buffered.length-1),el.dataset.waits]',
      )
      console.log('Rolling replay', s.position.toFixed(2), s.end.toFixed(2), meta?.slice(1))
      assert(s.replay && meta[0] === url, 'normal playback replaced its source')
      samples.push(meta)
    }
    assert(samples.at(-1)[1] > first.position + 7)
    assert.equal(samples.at(-1)[3], '0')
    const value = await speed(2)
    assert.deepEqual(value, [2, 2])
    await until((s) => !s.replay, 6200)
    console.log('Uninterrupted 1x playback across the former boundary and smooth 2x handoff')
    return
  }
  await a.mouse.move(200, 180)
  await shot('clip-idle')
  assert.equal((await rect('.track')).width, 0)
  await a.keyboard.press('Shift+J')
  await until((s) => s.replay)
  assert.equal(await read('#replay', 'el.controls'), false)
  assert.equal(await clip.count(), 0)
  assert.equal(await read('[data-cmd=toggleEditor]', 'el.getAttribute("aria-expanded")'), 'false')
  assert.equal(await read('.toggle-label', 'el.textContent'), 'Expand')
  assert.equal(await read('[data-cmd=live]', 'el.dataset.live'), 'false')
  assert.equal((await rect('.track')).width, 0)
  // Verify unified expand/minimize toggle keeps full stream width & play/pause center identical and preserves replay
  const minDock = await rect('.dock')
  assert(minDock.width >= 760, 'Unified dock should span full stream width by default: ' + minDock.width)
  const minStep = await rect('.stepper')
  await click('[data-cmd=toggleEditor]')
  await until((s) => s.editing)
  assert.equal(await read('[data-cmd=toggleEditor]', 'el.getAttribute("aria-expanded")'), 'true')
  assert.equal(await read('.toggle-label', 'el.textContent'), 'Minimize')
  assert((await rect('.track')).width > 200, 'Clip timeline should expand below transport')
  assert((await rect('.scrub-track')).width > 100, 'RAM seek bar should remain visible when expanded')
  assert.equal(await read('.scrub-clip', 'el.hidden'), false, 'Active clip indicator should show on RAM seek bar')
  const expDock = await rect('.dock')
  const expStep = await rect('.stepper')
  assert(
    Math.abs(expDock.width - minDock.width) <= 1 &&
      Math.abs(expStep.left + expStep.width / 2 - (minStep.left + minStep.width / 2)) <= 1,
    'Expanding clip timeline must not shift dock width or play/pause center',
  )
  await click('[data-cmd=toggleEditor]')
  await until((s) => !s.editing && s.replay, 3500)
  assert.equal(await read('[data-cmd=toggleEditor]', 'el.getAttribute("aria-expanded")'), 'false')
  assert.equal(await read('.toggle-label', 'el.textContent'), 'Expand')
  assert.equal((await rect('.track')).width, 0)
  // Verify slower speeds 0.25x & 0.5x work
  assert.deepEqual(await speed(0.5), [0.5, 0.5])
  assert.deepEqual(await speed(0.25), [0.25, 0.25])
  assert.deepEqual(await speed(1), [1, 1])
  // Verify compact seek bar above toolbar & "End of ... buffer reached" popup at buffer start
  const scrubBox = await rect('.scrub-track')
  const transportBox = await rect('.transport')
  assert(scrubBox.width > 100 && scrubBox.bottom <= transportBox.top + 4, 'Seek bar should sit above toolbar')
  await click('.scrub-track', 0.5)
  await sleep(300)
  const mid = await state()
  assert(mid.replay && mid.position > mid.start + 0.3, 'Clicking seek bar middle should seek inside buffer')
  await click('.scrub-track', 0.0)
  await sleep(250)
  const endToast = await read('.toast', 'el.hidden ? "" : el.textContent')
  assert(/^End of .+ buffer reached/.test(endToast), 'Expected buffer end popup, got: ' + endToast)
  // Verify replay overtakes underlying Twitch player: bare j/l blocked, video click isolated, live video stays muted
  await a.evaluate(() => {
    window.__leaked = []
    window.__clicks = 0
    window.addEventListener('keydown', (e) => window.__leaked.push('kd:' + e.key))
    window.addEventListener('keyup', (e) => window.__leaked.push('ku:' + e.key))
    document.querySelector('.video-player').addEventListener('click', () => window.__clicks++)
  })
  await a.keyboard.press('j')
  await a.keyboard.press('l')
  assert.deepEqual(await a.evaluate(() => window.__leaked), [], 'Bare j/l must not reach underlying player while rewound')
  await a.evaluate(() => {
    document.querySelector('video').muted = false
  })
  await sleep(60)
  assert.equal(await a.evaluate(() => document.querySelector('video').muted), true, 'Mute guard must keep live video silent')
  await a.mouse.click(200, 120)
  await sleep(150)
  assert.equal(await a.evaluate(() => window.__clicks), 0, 'Replay video click must not bubble to Twitch')
  assert.equal(await read('#replay', 'el.paused'), true, 'Replay click should pause replay video')
  await a.mouse.click(200, 120)
  await sleep(150)
  assert.equal(await read('#replay', 'el.paused'), false, 'Second replay click should resume replay video')
  // Verify 8-edge Windows-style resizing: right edge, left edge (right stays pinned), top edge (bottom stays pinned & scales bar), persistence, and double-click reset
  const scrubBeforeResize = await rect('.scrub-track')
  await drag('[data-edge=e]', -140, 0.5, 0)
  await sleep(120)
  const afterEast = await rect('.dock')
  assert(
    afterEast.width < minDock.width - 100 && Math.abs(afterEast.left - minDock.left) <= 3,
    'Right-edge drag should shrink width while keeping left edge pinned',
  )
  await drag('[data-edge=w]', 70, 0.5, 0)
  await sleep(120)
  const afterWest = await rect('.dock')
  assert(
    afterWest.width < afterEast.width - 40 && Math.abs(afterWest.right - afterEast.right) <= 3,
    'Left-edge drag should shrink width while keeping right edge pinned',
  )
  const beforeNorth = await rect('.dock')
  await drag('[data-edge=n]', 0, 0.5, -24)
  await sleep(120)
  const resizedDock = await rect('.dock')
  const scrubAfterResize = await rect('.scrub-track')
  assert(
    resizedDock.height > beforeNorth.height + 10 && Math.abs(resizedDock.bottom - beforeNorth.bottom) <= 3,
    'Top-edge drag should scale toolbar taller while keeping bottom edge pinned',
  )
  assert(
    scrubAfterResize.width < scrubBeforeResize.width - 140,
    'Seek bar should scale proportionally with toolbar width',
  )
  // Also drag the resized toolbar by empty UI space inside .transport (not a button or label!)
  assert.equal(await read('.drag-handle', '!!el'), false, '3-dot drag handle should be removed')
  const beforeDockMove = await rect('.dock')
  await drag('.transport', 60, 0.72, -140)
  await sleep(150)
  const afterDockMove = await rect('.dock')
  assert(
    afterDockMove.top < beforeDockMove.top - 80,
    'Resized toolbar should move freely when dragging empty UI space',
  )
  await shot('player-moved')
  await a.reload()
  await until((s) => s.end > 4.5, 9000)
  await a.keyboard.press('Shift+J')
  await until((s) => s.replay)
  await sleep(200)
  const afterReload = await rect('.dock')
  assert(
    Math.abs(afterReload.width - resizedDock.width) <= 6 &&
      Math.abs(afterReload.height - resizedDock.height) <= 6 &&
      Math.abs(afterReload.left - afterDockMove.left) <= 6 &&
      Math.abs(afterReload.top - afterDockMove.top) <= 6,
    `Expected toolbar size & position to persist across refresh (${resizedDock.width}x${resizedDock.height}@${afterDockMove.left},${afterDockMove.top} vs ${afterReload.width}x${afterReload.height}@${afterReload.left},${afterReload.top})`,
  )
  const resizeRect = await rect('.resize-handle')
  await a.mouse.dblclick(resizeRect.left + resizeRect.width / 2, resizeRect.top + resizeRect.height / 2)
  await sleep(150)
  const emptyRect = await rect('.transport')
  await a.mouse.dblclick(emptyRect.left + emptyRect.width * 0.72, emptyRect.top + emptyRect.height / 2)
  await sleep(150)
  const afterReset = await rect('.dock')
  assert(
    Math.abs(afterReset.width - minDock.width) <= 6 &&
      Math.abs(afterReset.height - minDock.height) <= 6 &&
      Math.abs(afterReset.top - minDock.top) <= 6,
    'Double-clicking resize edge and empty space should reset toolbar size and position',
  )
  console.log('Unified Expand/Minimize, 8-edge resize, empty-space drag, seek bar, buffer-end toast, and replay takeover passed')
  assert.deepEqual(await speed(5), [5, 5])
  await until((s) => !s.replay, 3500)
  // Catching up to Live lights up the red Live indicator and keeps the unified toolbar open!
  assert.equal(await read('.dock', 'el.hidden'), false, 'Catching up to live should keep toolbar open')
  assert.equal(await read('[data-cmd=live]', 'el.dataset.live'), 'true', 'Live dot should light up once caught up to live')
  await shot('player-live')
  // After returning to Live, bare j/l should reach the page normally again
  await a.evaluate(() => {
    window.__leaked = []
    window.addEventListener('keydown', (e) => window.__leaked.push(e.key))
  })
  await a.keyboard.press('j')
  await a.keyboard.press('l')
  assert.deepEqual(await a.evaluate(() => window.__leaked), ['j', 'l'], 'Bare j/l should work again once back at live')
  // Clicking the top-right X closes the toolbar cleanly and restores #twr-clip to Twitch controls
  await click('[data-cmd=close]')
  await sleep(150)
  assert.equal(await read('.dock', 'el.hidden'), true, 'Close X button should hide toolbar')
  assert.equal(await clip.count(), 1, 'Purple clip button should return to Twitch controls after closing toolbar')
  console.log('5x live handoff, glowing Live dot, live key restoration, and close X button passed')
  await a.mouse.move(230, 220)
  const ffz = process.argv.includes('--ffz')
  if (ffz)
    await a.evaluate(() => {
      const video = document.querySelector('video'),
        ctx = new AudioContext()
      video._ffz_compressed = true
      video._ffz_compressor = new DynamicsCompressorNode(ctx, {
        threshold: -36,
        knee: 10,
        ratio: 6,
        attack: 0.003,
        release: 0.25,
      })
      video._ffz_gain = new GainNode(ctx, { gain: 0.65 })
    })
  await clip.click({ timeout: 2500 })
  const start = await until((s) => s.editing)
  assert.equal(await clip.count(), 0)
  assert.equal((await exportsForTest(menu)).length, 0)
  const original = await rect('.selection')
  const liveAudio = () =>
    a
      .locator('video')
      .first()
      .evaluate((v) => [v.volume, v.muted])
  const slider = () => read('.volume input', 'el.valueAsNumber')
  assert.equal(await slider(), 0)
  await click('.volume input', 0.35)
  const chosen = await slider()
  assert(chosen > 20 && chosen < 45)
  const [liveVol] = await liveAudio()
  assert.equal(liveVol, chosen / 100)
  await sleep(1200)
  const after = await rect('.selection')
  assert.equal(original.x, after.x)
  assert.equal(original.width, after.width)
  console.log('Fixed selection width', original.width, 'px after live growth')
  await shot('clip-open')
  // Verify two-way sync between player dock rewind interval dropdown and Settings popup
  assert.equal(await read('.listen select.step', 'Number(el.value)'), 5)
  await read('.listen select.step', '(el.value="300",el.dispatchEvent(new Event("change",{bubbles:true})),true)')
  await menu.waitForFunction(
    () => document.querySelector('main')?.shadowRoot?.querySelector('[data-key=step]')?.value === '300',
    null,
    { timeout: 2500 },
  )
  assert.equal(await read('[data-cmd=back]', 'el.title'), 'Back 5 min')
  await menu.locator('[data-key=step]').selectOption('15')
  for (let i = 0; i < 20 && (await read('.listen select.step', 'Number(el.value)')) !== 15; i++) await sleep(100)
  assert.equal(await read('.listen select.step', 'Number(el.value)'), 15)
  assert.equal(await read('[data-cmd=back]', 'el.title'), 'Back 15 sec')
  await menu.locator('[data-key=step]').selectOption('5')
  for (let i = 0; i < 20 && (await read('.listen select.step', 'Number(el.value)')) !== 5; i++) await sleep(100)
  assert.equal(await read('.listen select.step', 'Number(el.value)'), 5)
  console.log('Player dock <-> Settings rewind interval two-way sync passed')
  const width = (await rect('.track')).width
  if (process.argv.includes('--boundary')) {
    // Opening the clip editor should immediately loop within [initialLeft, initialRight]
    const initialLeft = Number(await read('.grip.left', 'el.getAttribute("aria-valuenow")'))
    const initialRight = Number(await read('.grip.right', 'el.getAttribute("aria-valuenow")'))
    const bounded = await until(
      (s) => s.replay && s.position >= initialLeft - 0.25 && s.position <= initialRight + 0.25,
      4000,
    )
    assert(bounded.end > initialRight, 'Live edge advanced while clip editor stayed bounded')
    console.log('Initial open bounded inside range', initialLeft, initialRight, bounded.position, 'live', bounded.end)
    // A left-handle trim keeps the current playback position until the new end
    await drag('.grip.left', width * 0.3)
    const left = Number(await read('.grip.left', 'el.getAttribute("aria-valuenow")'))
    const afterTrim = await state()
    assert(afterTrim.replay && afterTrim.position>=bounded.position-0.15 && afterTrim.position<bounded.position+1.5,'Trim restarted or jumped the preview')
    // Dragging the right handle wraps cleanly back to left at the new end
    await drag('.grip.right', -width * 0.15)
    const end = Number(await read('.grip.right', 'el.getAttribute("aria-valuenow")'))
    const before = await until((s) => s.position > end - 0.4, 10000)
    const wrapped = await until((s) => s.position < end - 0.6, 4000)
    assert(Math.abs(wrapped.position - left) < 0.35)
    console.log('Right handle wrap', left, before.position, end, wrapped.position)
    // Extending the right handle lets playback pass the old end before wrapping at the extended end
    await drag('.grip.right', width * 0.24)
    const passed = await until((s) => s.position > end + 0.2, 10000)
    const extended = await until((s) => s.position < left + 0.35, 10000)
    console.log('Passed old end before wrapping at extended end', passed.position, extended.position)
    // While paused, playback stays paused after moving the selection
    await click('[data-cmd=play]')
    await sleep(250)
    const paused = await state()
    await sleep(450)
    assert(Math.abs((await state()).position - paused.position) < 0.05, 'Paused playhead should not advance')
    console.log('Paused playhead stayed fixed')
    const bounds = async () => [
      await read('.grip.left', 'Number(el.getAttribute("aria-valuenow"))'),
      await read('.grip.right', 'Number(el.getAttribute("aria-valuenow"))'),
    ]
    const [from, to] = await bounds()
    for (const f of [0.68, 0.32]) {
      await click('.selection', f)
      await until((s) => s.replay && Math.abs(s.position - (from + (to - from) * f)) < 0.12)
      assert.deepEqual(await bounds(), [from, to])
      assert.equal(await read('#replay', 'el.paused'), true)
    }
    console.log('Clicks inside the purple range moved the paused cursor without moving the selection')
    return
  }
  const mark = await read('#point', 'el.textContent')
  await drag('.grip.left', width * 0.25)
  await sleep(400)
  await drag('.grip.right', -width * 0.23)
  await sleep(350)
  await drag('.selection', width * 0.08, 0.77)
  // Adjustments keep playback running until the new out point.
  await until((s) => s.replay)
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && !(await read('#replay', 'el?.loop'))) await sleep(100)
  assert.equal(await read('#replay', 'el.loop'), true, 'Loop did not start')
  const left = Number(await read('.grip.left', 'el.getAttribute("aria-valuenow")'))
  const right = Number(await read('.grip.right', 'el.getAttribute("aria-valuenow")'))
  const times = []
  for (let i = 0; i < Math.ceil((right - left + 0.4) / 0.13); i++) {
    times.push((await state()).position)
    await sleep(130)
  }
  console.log(
    'Loop positions',
    left,
    right,
    times.map((v) => v.toFixed(2)),
  )
  assert(
    times.every((t) => t >= left - 0.08 && t <= right + 0.1),
    'Preview escaped the marked range',
  )
  assert(
    times.some((t, i) => i > 0 && times[i - 1] > t + 0.25),
    'Preview did not loop',
  )
  if (ffz) {
    await menu.locator('[data-key=ffz]').uncheck()
    await sleep(600)
    await menu.locator('[data-key=ffz]').check()
    await sleep(600)
    await a.bringToFront()
  }
  const trackRect = await rect('.track')
  await a.mouse.move(trackRect.left + trackRect.width * 0.5, trackRect.top + trackRect.height / 2)
  await sleep(60)
  assert.equal(await read('.track output', 'el.hidden'), false, 'Hovering clip track should show clip timeline tooltip')
  assert.equal(await read('.scrub-tip', 'el.hidden'), true, 'Hovering clip track must not trigger top seek-bar tooltip')
  await click('.track', 0.35)
  await until((s) => s.replay)
  await sleep(350)
  assert.deepEqual(await read('#replay', '[el.volume,el.muted,el.paused]'), [chosen / 100, false, false])
  const before = (await state()).position
  const preDrag = await rect('.selection')
  // Aim away from the draggable playhead, which moves during this test.
  const head = await rect('.needle')
  const dragFraction = head.left < preDrag.left + preDrag.width/2 ? 0.78 : 0.22
  await drag('.selection', -width * 0.02, dragFraction)
  await sleep(180)
  const postDrag = await rect('.selection')
  assert(postDrag.x < preDrag.x - 10)
  assert(Math.abs(postDrag.width - preDrag.width) < 0.1)
  const movedFrom = Number(await read('.grip.left', 'el.getAttribute("aria-valuenow")'))
  const movedTo = Number(await read('.grip.right', 'el.getAttribute("aria-valuenow")'))
  const afterMove = await until((s) => s.position >= movedFrom - 0.3 && s.position <= movedTo + 0.3, 2500)
  console.log('Position after moving range', movedFrom, movedTo, afterMove.position)
  await until((s) => s.position > movedFrom + 0.35, 2600)
  assert.equal(await read('#replay', 'el.paused'), false)
  await click('.volume input', 0)
  assert.equal(await slider(), 0)
  assert.equal(await read('#replay', 'el.muted'), true)
  await click('.volume input', 0.65)
  const changed = await slider()
  assert(changed > 55 && changed < 80)
  assert.deepEqual(await read('#replay', '[el.volume,el.muted]'), [changed / 100, false])
  await click('[data-cmd=mute]')
  assert.equal(await slider(), 0)
  assert.equal(await read('#replay', 'el.muted'), true)
  await click('[data-cmd=mute]')
  assert.equal(await slider(), changed)
  assert.equal((await liveAudio())[1], true)
  console.log('Playback continues through purple drags and slider changes')
  await a.mouse.move(230, 220)
  await shot('clip-selected')
  assert.equal(await read('#point', 'el.textContent'), mark)
  const selected = await read('#span', 'el.textContent')
  const length = await read('[data-cmd=export]', 'el.textContent')
  console.log('Range after move', mark, selected, length, 'Open end', start.end)
  assert(!(await read('.newer', 'el.hidden')))
  await click('.newer')
  assert(!(await read('.older', 'el.hidden')))
  assert.equal(await read('#span', 'el.textContent'), selected)
  await click('.older')
  assert(Math.abs((await rect('.selection')).width - postDrag.width) < 0.1)
  await click('[data-cmd=play]')
  assert.equal(await read('#replay', 'el.paused'), true)
  await click('.grip.right')
  const initialGrip = Number(await read('.grip.right', 'el.getAttribute("aria-valuenow")'))
  await a.keyboard.press('ArrowRight')
  const adjusted = Number(await read('.grip.right', 'el.getAttribute("aria-valuenow")'))
  assert(Math.abs(adjusted - initialGrip - 0.1) < 0.01)
  await sleep(500)
  assert.equal(await read('#replay', 'el.paused'), true)
  await click('[data-cmd=play]')
  const grip = await rect('.grip.right'),
    track = await rect('.track')
  await a.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
  await a.mouse.down()
  await a.mouse.move(track.right + 14, grip.y + grip.height / 2, { steps: 8 })
  await sleep(550)
  await a.mouse.up()
  assert.equal(await read('.older', 'el.hidden'), false, 'Dragging at an edge should scroll the viewport')
  console.log('Keyboard trim and edge scrolling passed')
  await sleep(800)
  const final = await read('#span', 'el.textContent')
  console.log('Range after extending', final)
  const seconds = (t) => t.split(':').reduce((n, v) => n * 60 + Number(v), 0)
  const [from, to] = final.split(' – ').map(seconds)
  assert(from > 0 && to > start.end)
  // Verify minimized Saving bar + Cancel confirmation prompt ("Are you sure you wish to cancel? All saving progress will be lost.")
  const worker = ctx.serviceWorkers().find((w) => w.url().includes(id))
  await worker.evaluate(() => {
    self.__origDownload = chrome.downloads.download
    self.__releaseDownload = null
    chrome.downloads.download = async () => {
      await new Promise((resolve) => {
        self.__releaseDownload = resolve
      })
      throw Error('Canceled during test')
    }
  })
  await click('[data-cmd=export]')
  // Wait for minimized Saving bar to appear while export is in flight
  for (let i = 0; i < 40 && (await read('.save-bar', 'el.hidden')); i++) await sleep(50)
  assert.equal(await read('.save-bar', 'el.hidden'), false, 'Minimized Saving bar should appear when saving')
  assert.equal(await read('.dock', 'el.classList.contains("exporting")'), true)
  assert.equal((await rect('.editor')).width, 0, 'Clipping interface should minimize while saving')
  assert.equal((await rect('.transport')).width, 0, 'Transport bar should hide while saving')
  assert.equal((await rect('.save-progress')).width > 80, true, 'Saving progress bar should be visible')
  assert.equal(await read('#replay', '!!el'), false, 'Replay overlay should revert to live stream while saving')
  assert.deepEqual(await liveAudio(), [changed / 100, false], 'Live stream audio should be active while saving')
  await shot('clip-saving')
  await click('[data-cmd=cancelSave]')
  assert.equal(await read('.confirm-backdrop', 'el.hidden'), false, 'Cancel button should open confirmation prompt')
  assert.equal(
    await read('.confirm-card p', 'el.textContent'),
    'Are you sure you wish to cancel? All saving progress will be lost.',
  )
  await shot('clip-cancel-confirm')
  await click('[data-cmd=dismissCancelSave]')
  assert.equal(await read('.confirm-backdrop', 'el.hidden'), true, 'Keep saving should dismiss confirmation prompt')
  assert.equal(await read('.save-bar', 'el.hidden'), false, 'Saving bar should stay visible after dismissing cancel')
  await click('[data-cmd=cancelSave]')
  await click('[data-cmd=confirmCancelSave]')
  assert.equal(await read('.confirm-backdrop', 'el.hidden'), true)
  assert.equal(await read('.save-bar', 'el.hidden'), true, 'Confirming cancel should close saving bar')
  assert((await rect('.editor')).width > 200, 'Confirming cancel should restore clipping editor with selection intact')
  assert.equal(await read('#span', 'el.textContent'), final)
  await worker.evaluate(() => {
    chrome.downloads.download = self.__origDownload
    if (self.__releaseDownload) {
      self.__releaseDownload()
      self.__releaseDownload = null
    }
  })
  await sleep(100)
  // Now test actual Normal Mode save completes cleanly
  await click('[data-cmd=export]')
  await until((s) => !s.editing)
  assert.deepEqual(await liveAudio(), [changed / 100, false])
  console.log('Audio level after returning to live', changed)
  const downloads = await exportsForTest(menu)
  assert.equal(downloads.length, 1)
  const saved = await read('.toast', 'el.textContent')
  assert(saved.includes('Clip saved'))
  assert.equal(saved.includes('FFZ audio'), ffz)
  assert.equal(await read('.toast', '!!el.querySelector("[data-cmd=play]")'), false)
  const { duration, streams } = inspectExport(downloads[0])
  if (ffz) for (const track of streams) assert(Math.abs(Number(track.duration) - duration) < 0.1)
  assert(Math.abs(duration - (to - from)) < 0.15)
  console.log('Export duration', duration)
  // Also test Fast Mode export skips re-rendering and reports Fast mode
  await menu.locator('[data-key=fastClips]').check()
  await sleep(250)
  await a.bringToFront()
  await a.keyboard.press('Shift+C')
  await until((s) => s.editing)
  await sleep(300)
  await click('[data-cmd=export]')
  await until((s) => !s.editing)
  const fastToast = await read('.toast', 'el.textContent')
  assert(fastToast.includes('Clip saved') && fastToast.includes('Fast mode'), 'Expected Fast mode toast, got: ' + fastToast)
  const fastDownloads = await exportsForTest(menu)
  assert.equal(fastDownloads.length, 2)
  assert(inspectExport(fastDownloads[1]).duration > 0.5)
  await menu.locator('[data-key=fastClips]').uncheck()
  await sleep(200)
  await a.bringToFront()
  console.log('Minimized Saving bar, cancel confirmation prompt, and Fast Mode export passed')
  await a.keyboard.press('Shift+J')
  await until((s) => s.replay)
  assert.deepEqual(await speed(10), [10, 10])
  await until((s) => !s.replay, 2400)
  console.log('10x live handoff')
  await a.keyboard.press('Shift+J')
  await until((s) => s.replay)
  await click('[data-cmd=toggleEditor]')
  await until((s) => s.editing)
  await sleep(400)
  await shot('clip-rewound')
  await click('[data-cmd=live]')
  await until((s) => !s.replay)
  assert.equal(await read('[data-cmd=live]', 'el.dataset.live'), 'true')
  assert.equal(await read('.dock', 'el.hidden'), false, 'Live button should light up without closing the menu')
  // Verify "Move clip selector here" aligns vertically with the centered play/pause controls
  await click('.grip.left', 0.5)
  await drag('.grip.left', 120)
  await click('.scrub-track', 0.05)
  await sleep(300)
  assert.equal(await read('[data-cmd=moveHere]', 'el.hidden'), false, 'Move clip selector here should appear when seeking outside clip')
  const moveRect = await rect('[data-cmd=moveHere]')
  const stepRect = await rect('.stepper')
  assert(
    Math.abs(moveRect.left + moveRect.width / 2 - (stepRect.left + stepRect.width / 2)) <= 1.5,
    `Move clip selector here center (${moveRect.left + moveRect.width / 2}) should align with stepper center (${stepRect.left + stepRect.width / 2})`,
  )
  await shot('clip-move-here')
  await click('[data-cmd=close]')
  await until((s) => !s.editing && !s.replay)
  assert.equal(await read('.dock', 'el.hidden'), true)
  console.log('Editor checks passed')
}
try {
  await exercise()
} finally {
  await ctx.close()
}
