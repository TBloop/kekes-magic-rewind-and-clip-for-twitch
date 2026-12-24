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
    await a.keyboard.press('Alt+ArrowLeft')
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
  await a.keyboard.press('Alt+ArrowLeft')
  await until((s) => s.replay)
  assert.equal(await read('#replay', 'el.controls'), false)
  assert.equal(await clip.count(), 0)
  assert.equal(await read('.transport #twr-clip', '!!el'), true)
  assert.equal((await rect('.track')).width, 0)
  assert.deepEqual(await speed(5), [5, 5])
  await until((s) => !s.replay, 2600)
  console.log('5x live handoff')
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
  assert.deepEqual(await liveAudio(), [chosen / 100, false])
  await sleep(1200)
  const after = await rect('.selection')
  assert.equal(original.x, after.x)
  assert.equal(original.width, after.width)
  console.log('Fixed selection width', original.width, 'px after live growth')
  await shot('clip-open')
  const width = (await rect('.track')).width
  if (process.argv.includes('--boundary')) {
    await click('.track', 0.1)
    const first = await until((s) => s.replay)
    await drag('.grip.left', width * 0.3)
    await sleep(360)
    const later = await state()
    const left = Number(await read('.grip.left', 'el.getAttribute("aria-valuenow")'))
    assert(later.position > first.position + 0.25 && later.position < left, 'Left handle moved the playhead')
    await drag('.grip.right', -width * 0.15)
    const end = Number(await read('.grip.right', 'el.getAttribute("aria-valuenow")'))
    const before = await until((s) => s.position > end - 0.3)
    const wrapped = await until((s) => s.position < end - 0.6)
    assert(Math.abs(wrapped.position - left) < 0.23)
    console.log(
      'First pass and wrap',
      first.position,
      later.position,
      left,
      before.position,
      end,
      wrapped.position,
    )
    await drag('.grip.right', width * 0.24)
    const passed = await until((s) => s.position > end + 0.25)
    const extended = await until((s) => s.position < left + 0.24)
    console.log('Passed old end before wrapping at extended end', passed.position, extended.position)
    await click('[data-cmd=play]')
    const paused = await state()
    await drag('.selection', width * 0.1, 0.65)
    await sleep(500)
    assert.equal((await state()).position, paused.position)
    console.log('Paused position unchanged')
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
  assert.equal((await read('#looping', 'el.textContent')).includes('FFZ'), ffz, 'Compressor state')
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
    await sleep(2150)
    assert(!(await read('#looping', 'el.textContent')).includes('FFZ'))
    await menu.locator('[data-key=ffz]').check()
    await sleep(2100)
    assert((await read('#looping', 'el.textContent')).includes('FFZ'))
    await a.bringToFront()
  }
  await click('.track', 0.35)
  await until((s) => s.replay)
  await sleep(350)
  assert.deepEqual(await read('#replay', '[el.volume,el.muted,el.paused]'), [chosen / 100, false, false])
  const before = (await state()).position
  const preDrag = await rect('.selection')
  await drag('.selection', -width * 0.02, 0.1)
  await sleep(180)
  const postDrag = await rect('.selection')
  assert(postDrag.x < preDrag.x - 10)
  assert(Math.abs(postDrag.width - preDrag.width) < 0.1)
  const afterMove = (await state()).position
  assert(afterMove > before, 'Moving the range restarted playback')
  console.log('Continued across move', before, afterMove)
  await until((s) => s.position < afterMove - 0.2, 2600)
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
  await a.keyboard.press('Alt+ArrowLeft')
  await until((s) => s.replay)
  assert.deepEqual(await speed(10), [10, 10])
  await until((s) => !s.replay, 2400)
  console.log('10x live handoff')
  await a.keyboard.press('Alt+ArrowLeft')
  await until((s) => s.replay)
  await click('.transport #twr-clip')
  await until((s) => s.editing)
  await sleep(400)
  await shot('clip-rewound')
  await a.keyboard.press('Escape')
  await until((s) => !s.editing && !s.replay)
  console.log('Editor checks passed')
}
try {
  await exercise()
} finally {
  await ctx.close()
}
