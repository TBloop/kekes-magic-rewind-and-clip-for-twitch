import { browserPath, extensionsForTest, inspectExtensions } from './addons.mjs'
import { exportsForTest } from './downloads.mjs'
import { controls } from './controls.mjs'
import { folder } from './fixture.mjs'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { join } from 'node:path'

// Use real MSE appends, the packaged engine and browser downloads. Each switch changes
// something different, so a missing second audio format cannot hide behind a video cut.
const inputs = new Map()
for (const [name, size, rate, hz, tone, seconds] of [
  ['high', '640x360', 30, 48000, 440, 6],
  ['middle', '640x360', 30, 44100, 880, 6],
  ['low', '320x180', 60, 48000, 440, 5],
]) {
  const filename = 'in-' + name + '.mp4'
  const file = join(folder, filename)
  execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=' + size + ':rate=' + rate,
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=' + tone + ':sample_rate=' + hz,
    '-t',
    String(seconds),
    '-c:v',
    'libx264',
    '-threads',
    '4',
    '-preset',
    'veryfast',
    '-g',
    String(rate),
    '-sc_threshold',
    '0',
    '-c:a',
    'aac',
    '-movflags',
    '+frag_keyframe+empty_moov+default_base_moof',
    file,
  ])
  inputs.set(filename, file)
}
function verify(file) {
  const pts = execFileSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file],
    { encoding: 'utf8' },
  )
    .trim()
    .split(/\s+/)
    .map(Number)
    .sort((a, b) => a - b)
  assert(
    pts.every((t, i) => i === 0 || t > pts[i - 1]),
    'Repeated timestamp',
  )
  assert.equal(pts.filter((t) => t >= 13 && t < 16).length, 180, 'Expected three full seconds at 60 fps')
  assert(Math.abs(pts.at(-1) - 22.8) < 0.15)
  const decoded = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v',
      '-show_frames',
      '-show_entries',
      'frame=best_effort_timestamp_time,height',
      '-of',
      'json',
      file,
    ],
    { encoding: 'utf8', maxBuffer: 2e6 },
  )
  const frames = JSON.parse(decoded).frames
  assert.equal(frames.length, pts.length)
  assert(
    frames.every(
      (frame, i) =>
        i === 0 ||
        Number(frame.best_effort_timestamp_time) > Number(frames[i - 1].best_effort_timestamp_time),
    ),
  )
  assert(frames.length >= 829 && frames.length <= 840, 'Missing frames in the mixed output: ' + frames.length)
  const pcm = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-xerror', '-i', file, '-map', '0:a', '-ac', '1', '-ar', '48000', '-f', 's16le', '-'],
    { maxBuffer: 3e6 },
  )
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2)
  assert(Math.abs(samples.length / 48000 - 22.8) < 0.15)
  for (const [second, hz] of [
    [2, 440],
    [8, 880],
    [14, 440],
    [20, 440],
  ]) {
    let cycles = 0
    for (let j = second * 48000; j < (second + 1) * 48000; j++)
      if (samples[j] > 0 && samples[j - 1] <= 0) cycles++
    assert(Math.abs(cycles - hz) < 10, 'Expected ' + hz + ' Hz at second ' + second + ', heard ' + cycles)
  }
}
import { chromium } from 'playwright-core'
const dir = extensionsForTest(false)[0]
const ctx = await chromium.launchPersistentContext('', {
  executablePath: browserPath,
  headless: true,
  ignoreDefaultArgs: ['--disable-extensions'],
  acceptDownloads: true,
  downloadsPath: folder,
  args: [
    '--disable-extensions-except=' + dir,
    '--load-extension=' + dir,
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
  ],
})
const sleep = (ms) => new Promise((res) => setTimeout(res, ms))
const html = `<!doctype html><style>body{margin:0}.video-player{position:relative;width:800px;height:450px} video{width:100%;height:100%}</style><div class="video-player" data-a-target="video-player"><video muted playsinline></video></div>
<script>
window.feed=async function(files){
 const v=document.querySelector('video')
 const m=new MediaSource()
 v.src=URL.createObjectURL(m)
 await new Promise(r=>m.onsourceopen=r)
 const b=m.addSourceBuffer('video/mp4; codecs="avc1.64002a, mp4a.40.2"')
 const sleep=ms=>new Promise(res=>setTimeout(res,ms))
 await sleep(560)
 let pos=0
 for(const [file,dur] of files){
 const bytes=await (await fetch('/in-'+file+'.mp4')).arrayBuffer()
 b.timestampOffset=pos
 await new Promise((resolve,reject)=>{b.onupdateend=resolve;b.onerror=()=>reject(Error('append failed'));b.appendBuffer(bytes)})
 pos+=dur
 }
 v.currentTime=pos-0.16
 await sleep(200)
 return [v.error?.message,v.currentTime,b.buffered.length]
}
</script>`
try {
  const id = await inspectExtensions(ctx, 1)
  await ctx.route('https://*.twitch.tv/**', (r) => {
    const f = new URL(r.request().url()).pathname.slice(1)
    if (f === 'pair')
      return r.fulfill({
        contentType: 'text/html',
        body: '<iframe width=800 height=450 src="https://player.twitch.tv/?channel=first"></iframe><iframe width=800 height=450 src="https://player.twitch.tv/?channel=second"></iframe>',
      })
    return inputs.has(f)
      ? r.fulfill({ path: inputs.get(f), contentType: 'video/mp4' })
      : r.fulfill({ body: html, contentType: 'text/html' })
  })
  const menu = await ctx.newPage()
  await menu.goto('chrome-extension://' + id + '/popup.html')
  const s = () =>
    menu.evaluate(
      async () => (await chrome.runtime.sendMessage({ to: 'background', op: 'streams' })).value[0]?.status,
    )
  const wait = async (fn) => {
    for (let i = 0; i < 350; i++) {
      if (await fn()) return
      await sleep(100)
    }
    throw Error('timeout ' + fn)
  }

  const worker = ctx.serviceWorkers().find((w) => w.url().includes(id))
  await worker.evaluate(() => {
    const download = chrome.downloads.download.bind(chrome.downloads)
    chrome.downloads.download = (options) => {
      self.lastName = options.filename
      return download(options)
    }
  })
  for (const fast of [false, true]) {
    if (fast) {
      await menu.locator('[data-key=fastMode]').check()
      await wait(() =>
        menu.evaluate(async () => (await chrome.storage.local.get('settings')).settings?.fastMode),
      )
    }
    const a = await ctx.newPage()
    try {
      await a.goto('https://www.twitch.tv/exporttest')
      await a.bringToFront()
      const { read } = await controls(ctx, a)
      const [error] = await a.evaluate(() =>
        window.feed([
          ['high', 6],
          ['middle', 6],
          ['low', 5],
          ['high', 6],
        ]),
      )
      assert.equal(error, undefined)
      await wait(async () => (await s())?.end > 22.6)
      const n = (await exportsForTest(menu)).length
      await a.keyboard.press('Shift+S')
      await wait(async () => await read('.toast', '!el.hidden&&el.textContent.length>0'))
      const label = await read('.toast', 'el.textContent')
      assert.match(label, fast ? /Video copied/ : /Converted video/)
      assert.match(label, /360p30-60/)
      assert.match(await worker.evaluate(() => self.lastName), /_360p30-60\.mp4$/)
      const downloads = await exportsForTest(menu)
      assert.equal(downloads.length, n + 1)
      verify(downloads.at(-1).filename)
      const report = await menu.evaluate(
        async () => (await chrome.runtime.sendMessage({ to: 'background', op: 'reports' })).value[0],
      )
      assert.equal(report.outcome, 'Saved')
      assert(Math.abs(report.outputSeconds - 22.8) < 0.15)
      assert.equal(report.attempts, 1)
      assert.equal(report.route, fast ? 'H.264 source switch' : 'H.264 conversion')
      assert.equal(report.videoChanges, 2)
      assert.equal(report.audioChanges, 2)
      assert(!JSON.stringify(report).includes('exporttest'))
      await menu.locator('#export-reports summary').click()
      await menu
        .locator('#report-rows')
        .getByText(report.route, { exact: false })
        .first()
        .waitFor({ timeout: 4000 })
      await menu.locator('#export-reports summary').click()
      console.log('Mixed video and audio passed', fast ? 'Fast' : 'Normal')
    } finally {
      await a.close()
    }
  }
  const pair = await ctx.newPage()
  await pair.goto('https://www.twitch.tv/pair')
  await pair.bringToFront()
  const frames = pair.mainFrame().childFrames()
  assert.equal(frames.length, 2)
  await Promise.all(frames.map((f) => f.evaluate(() => window.feed([['high', 6]]))))
  await wait(
    async () =>
      (await menu.evaluate(
        async () => (await chrome.runtime.sendMessage({ to: 'background', op: 'usage' })).value.players,
      )) === 2,
  )
  await wait(async () => (await s())?.end > 5)
  const before = (await exportsForTest(menu)).length
  const outcome = await menu.evaluate(async () => {
    const [{ id, status }] = (await chrome.runtime.sendMessage({ to: 'background', op: 'streams' })).value
    const reply = await chrome.tabs.sendMessage(id, {
      op: 'action',
      command: 'saveAll',
      target: status.target,
    })
    return reply?.message
  })
  assert.match(outcome, /Full buffer saved/)
  await sleep(400)
  const after = await exportsForTest(menu)
  assert.equal(after.length, before + 1, 'A single action must never save both embeds')
  console.log('Two embedded players produced one download')
  await pair.close()

  // Pause just before the browser assigns an ID, then let the real request
  // resolve after the viewer confirms cancellation.
  const page = await ctx.newPage()
  await page.goto('https://www.twitch.tv/delayed')
  await page.bringToFront()
  const { click, read } = await controls(ctx, page)
  await page.evaluate(() => window.feed([['high', 6]]))
  await wait(async () => (await s())?.end > 5)
  await worker.evaluate(() => {
    const download = chrome.downloads.download.bind(chrome.downloads)
    chrome.downloads.download = async (options) => {
      await new Promise((resolve) => {
        self.resumeDownload = resolve
      })
      return download(options)
    }
  })
  await page.keyboard.press('Shift+S')
  await wait(() => worker.evaluate(() => !!self.resumeDownload))
  assert.match(await read('.save-label', 'el.textContent'), /Finalizing/)
  const busy = await menu.evaluate(async () => {
    const [{ id, status }] = (await chrome.runtime.sendMessage({ to: 'background', op: 'streams' })).value
    return chrome.tabs.sendMessage(id, { op: 'action', command: 'saveAll', target: status.target })
  })
  assert.match(busy.message, /already in progress/)
  await click('[data-cmd=cancelSave]')
  await click('[data-cmd=confirmCancelSave]')
  await sleep(200)
  await worker.evaluate(() => self.resumeDownload())
  await wait(() =>
    menu.evaluate(
      async () =>
        (await chrome.runtime.sendMessage({ to: 'background', op: 'reports' })).value[0]?.outcome ===
        'Canceled',
    ),
  )
  const remaining = await menu.evaluate(async () => ({
    downloads: (await chrome.downloads.search({})).filter((d) => d.byExtensionId === chrome.runtime.id),
    refs: (await chrome.storage.session.getKeys()).filter((k) => k.startsWith('export-')),
  }))
  assert.deepEqual(remaining.refs, [])
  assert.equal(remaining.downloads.filter((d) => d.state === 'complete').length, after.length)
  assert(remaining.downloads.every((d) => d.state === 'complete' || d.state === 'interrupted'))
  console.log('Delayed cancellation left no new completed file or retained reference')
} finally {
  await ctx.close()
}
