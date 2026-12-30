// Live end-to-end smoke test against dist-firefox in real Firefox via WebDriver BiDi.
import {inspectExport} from './downloads.mjs'
import {readdirSync} from 'node:fs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { resolve, join } from 'node:path'
import { sample, html, folder } from './fixture.mjs'

const firefoxPath = process.env.FIREFOX_PATH || 'C:/Program Files/Mozilla Firefox/firefox.exe'
if (!existsSync(firefoxPath)) {
  console.error('Firefox executable not found at', firefoxPath)
  process.exit(1)
}

const extensionDir = resolve(process.argv.includes('--stage') ? '.test-data/stage-firefox' : 'dist-firefox')
assert(existsSync(join(extensionDir, 'manifest.json')), 'Build Firefox first: pnpm run build:firefox')

const data = sample()
const dataBase64 = data.toString('base64')
// Add a mock Twitch player-controls clip button so clip-button.ts can place #twr-clip too.
const ffHtml = html.replace(
  '</div><div data-a-target="stream-title">',
  '<div class="player-controls__right-control-group"><button data-a-target="player-clip-button">Clip</button></div></div><div data-a-target="stream-title">',
)
const htmlBase64 = Buffer.from(ffHtml, 'utf8').toString('base64')

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      srv.close(() => resolvePort(addr.port))
    })
    srv.on('error', reject)
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const extUuid = '11111111-2222-3333-4444-555555555555'
const profileDir = mkdtempSync(join(folder, 'ff-profile-'))
const downloadsDir = join(profileDir, 'downloads')
mkdirSync(downloadsDir, { recursive: true })
writeFileSync(
  join(profileDir, 'user.js'),
  [
    'user_pref("media.autoplay.default", 0);',
    'user_pref("media.autoplay.blocking_policy", 0);',
    'user_pref("media.volume_scale", "0.0");',
    'user_pref("browser.download.folderList", 2);',
    `user_pref("browser.download.dir", ${JSON.stringify(downloadsDir)});`,
    'user_pref("browser.download.useDownloadDir", true);',
    `user_pref("extensions.webextensions.uuids", ${JSON.stringify(JSON.stringify({ 'kekes-magic-rewind@tbloop.github.io': extUuid }))});`,
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("browser.startup.homepage_override.mstone", "ignore");',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
  ].join('\n') + '\n',
)

const port = await freePort()
const proc = spawn(
  firefoxPath,
  ['--headless', '--no-remote', '-new-instance', '--profile', profileDir, `--remote-debugging-port=${port}`],
  { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MOZ_NO_REMOTE: '1' } },
)

let ws
try {
  const wsUrl = await new Promise((resolveUrl, reject) => {
    let logs = ''
    const timer = setTimeout(() => reject(Error('Firefox BiDi timeout:\n' + logs)), 15000)
    const onData = (chunk) => {
      const text = chunk.toString()
      logs += text
      const m = text.match(/WebDriver BiDi listening on (ws:\/\/\S+)/)
      if (m) {
        clearTimeout(timer)
        resolveUrl(m[1] + '/session')
      }
    }
    proc.stdout.on('data', onData)
    proc.stderr.on('data', onData)
    proc.once('exit', (code) => {
      clearTimeout(timer)
      reject(Error(`Firefox exited early (${code}):\n${logs}`))
    })
  })

  ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', rej, { once: true })
  })

  let nextId = 0
  const pending = new Map()
  const listeners = new Map()
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id != null) {
      const p = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.type === 'error') p?.reject(Error(`${msg.error}: ${msg.message}`))
      else p?.resolve(msg.result)
    } else if (msg.method) {
      for (const fn of listeners.get(msg.method) ?? []) void fn(msg.params)
    }
  })

  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = ++nextId
      pending.set(id, { resolve: res, reject: rej })
      ws.send(JSON.stringify({ id, method, params }))
    })
  const on = (method, fn) => {
    if (!listeners.has(method)) listeners.set(method, [])
    listeners.get(method).push(fn)
  }

  await send('session.new', { capabilities: { alwaysMatch: { acceptInsecureCerts: true } } })
  const installed = await send('webExtension.install', {
    extensionData: { type: 'path', path: extensionDir },
  })
  console.log('Installed Firefox extension:', installed.extension)
  assert.equal(installed.extension, 'kekes-magic-rewind@tbloop.github.io')

  const errors = []
  await send('session.subscribe', {
    events: ['log.entryAdded', 'network.beforeRequestSent'],
  })
  on('log.entryAdded', (entry) => {
    if (entry.level === 'error') {
      errors.push(entry.text)
      console.error('Firefox error:', entry.text)
    } else if (entry.level === 'warn') {
      console.warn('Firefox warn:', entry.text)
    }
  })
  await send('network.addIntercept', {
    phases: ['beforeRequestSent'],
    urlPatterns: [{ type: 'pattern', protocol: 'https', hostname: 'www.twitch.tv' }],
  })
  on('network.beforeRequestSent', async (params) => {
    if (!params.isBlocked) return
    const isMp4 = params.request.url.endsWith('/sample.mp4')
    await send('network.provideResponse', {
      request: params.request.request,
      statusCode: 200,
      reasonPhrase: 'OK',
      headers: [
        { name: 'Content-Type', value: { type: 'string', value: isMp4 ? 'video/mp4' : 'text/html' } },
      ],
      body: { type: 'base64', value: isMp4 ? dataBase64 : htmlBase64 },
    }).catch(() => {})
  })

  const { contexts } = await send('browsingContext.getTree')
  const tab = contexts[0].context

  const evalPage = async (expression) => {
    const res = await send('script.evaluate', {
      expression: `(async () => JSON.stringify(await (${expression})))()`,
      target: { context: tab },
      awaitPromise: true,
    })
    if (res.type === 'exception') throw Error('Eval error: ' + JSON.stringify(res.exceptionDetails))
    return JSON.parse(res.result.value)
  }

  await send('browsingContext.navigate', {
    context: tab,
    url: 'https://www.twitch.tv/example',
    wait: 'complete',
  })

  // Ensure the test video plays and attach a mock FFZ compressor on the page video to verify Xray-safe reading
  await evalPage(`(async () => {
    const v = document.querySelector('video')
    const ctx = new AudioContext()
    const comp = ctx.createDynamicsCompressor()
    comp.threshold.value = -24
    comp.knee.value = 30
    comp.ratio.value = 12
    comp.attack.value = 0.003
    comp.release.value = 0.25
    const gain = ctx.createGain()
    gain.gain.value = 1.5
    v._ffz_compressed = true
    v._ffz_compressor = comp
    v._ffz_gain = gain
    await v.play().catch(() => {})
    v.muted = false
    return true
  })()`)

  // Wait for video playback AND engine.js dedicated worker + buffered packets!
  let state
  for (let i = 0; i < 40; i++) {
    const { realms } = await send('script.getRealms', {})
    const worker = realms.find((r) => r.origin?.endsWith('/engine.js'))
    const p = await evalPage(`(() => {
      const v = document.querySelector('video')
      const clipHost = document.querySelector('#twr-clip')
      return {
        hasHost: !!document.querySelector('#twr-instant-replay'),
        hasClip: !!clipHost,
        videoTime: v?.currentTime ?? 0,
        videoPaused: v?.paused,
        readyState: v?.readyState ?? 0,
      }
    })()`)
    state = { ...p, hasWorker: !!worker }
    if (state.hasHost && state.hasClip && state.hasWorker && state.videoTime > 4) break
    await sleep(300)
  }
  console.log('Firefox playback & mount state:', state)
  assert(state.hasHost, 'Shadow host #twr-instant-replay did not mount')
  assert(state.hasClip, 'Purple clip button #twr-clip did not mount')
  assert(state.hasWorker, 'engine.js dedicated worker did not start')
  assert(state.videoTime > 3, 'Fixture video did not advance')

  // Helper to send trusted keyboard shortcuts via WebDriver BiDi input.performActions
  const pressMod = async (mod, keyValue) => {
    await send('input.performActions', {
      context: tab,
      actions: [
        {
          type: 'key',
          id: 'kbd',
          actions: [
            { type: 'keyDown', value: mod },
            { type: 'keyDown', value: keyValue },
            { type: 'keyUp', value: keyValue },
            { type: 'keyUp', value: mod },
          ],
        },
      ],
    })
  }
  const pressAlt = (keyValue) => pressMod('\uE00A', keyValue)
  const pressShift = (keyValue) => pressMod('\uE008', keyValue)

  // Test 1: Shift+J rewinds! (Playback.syncAudio mutes the live video and shows the replay dock)
  const beforeRewind = await evalPage(`(() => ({
    muted: document.querySelector('video').muted,
    hasClipInControls: !!document.querySelector('.player-controls__right-control-group #twr-clip'),
  }))()`)
  assert.equal(beforeRewind.muted, false, 'Live video should start unmuted before rewind')
  assert.equal(beforeRewind.hasClipInControls, true, 'Purple clip button should sit inside Twitch controls before rewind')

  await pressShift('j')
  await sleep(1400)
  const afterRewind = await evalPage(`(() => ({
    originalMuted: document.querySelector('video').muted,
    hasClipInControls: !!document.querySelector('.player-controls__right-control-group #twr-clip'),
    videoTime: document.querySelector('video').currentTime,
  }))()`)
  console.log('After Shift+J:', afterRewind)
  assert.equal(afterRewind.originalMuted, true, 'Playback did not mount/mute original video on Shift+J')
  assert.equal(afterRewind.hasClipInControls, false, 'Clip button should move out of Twitch controls into replay bar')

  // Test 2: Shift+C opens the clip editor, then click "Move clip selector here" to trigger ClipRender + FFZ Opus loop preview!
  await pressShift('c')
  await sleep(800)

  // Click "Move clip selector here" inside the 800x450 player dock
  await send('input.performActions', {
    context: tab,
    actions: [
      {
        type: 'pointer',
        id: 'mouse',
        parameters: { pointerType: 'mouse' },
        actions: [
          { type: 'pointerMove', x: 305, y: 293 },
          { type: 'pointerDown', button: 0 },
          { type: 'pointerUp', button: 0 },
        ],
      },
    ],
  })
  await sleep(3000)
  const shot = await send('browsingContext.captureScreenshot', { context: tab })
  writeFileSync(join(folder, 'firefox-editor.png'), Buffer.from(shot.data, 'base64'))
  console.log('Saved Firefox clip editor screenshot to', join(folder, 'firefox-editor.png'))

  // Test 2b: Simulate a Twitch wrapper clipping the bottom 45px of .video-player (overflow: hidden)
  const cutCheck = await evalPage(`(async () => {
    const player = document.querySelector('.video-player')
    const wrapper = document.createElement('div')
    wrapper.style.cssText = 'height: 405px; overflow: hidden;'
    player.parentElement.insertBefore(wrapper, player)
    wrapper.append(player)
    window.dispatchEvent(new Event('resize'))
    await new Promise((r) => setTimeout(r, 120))
    const cut = document.querySelector('#twr-instant-replay')?.style.getPropertyValue('--cut-bottom')
    wrapper.parentElement.insertBefore(player, wrapper)
    wrapper.remove()
    window.dispatchEvent(new Event('resize'))
    return cut
  })()`)
  console.log('Clipped-player --cut-bottom offset:', cutCheck)
  assert.equal(cutCheck, '45px', 'Clipped bottom offset should match hidden 45px overlap')

  // Clean up old debug screenshots if present
  for (const name of ['firefox-debug-1.png', 'firefox-debug-2.png']) {
    rmSync(join(folder, name), { force: true })
  }

  // Test 3: Escape closes editor and returns to live (unmuting original video & restoring clip button)
  await send('input.performActions', {
    context: tab,
    actions: [
      {
        type: 'key',
        id: 'kbd',
        actions: [
          { type: 'keyDown', value: '\uE00C' }, // Escape
          { type: 'keyUp', value: '\uE00C' },
        ],
      },
    ],
  })
  await sleep(600)
  const afterClose = await evalPage(`(() => ({
    originalMuted: document.querySelector('video').muted,
    hasClipInControls: !!document.querySelector('.player-controls__right-control-group #twr-clip'),
  }))()`)
  console.log('After Escape:', afterClose)
  assert.equal(afterClose.originalMuted, false, 'Returning to live did not restore original video audio')
  assert.equal(afterClose.hasClipInControls, true, 'Purple clip button did not return to Twitch controls')

  // Test 4: Verify Shift+J and Shift+L are ignored when typing in <input> or Twitch Slate contenteditable chat box,
  // and Shift+L steps forward when unfocused.
  await evalPage(`(() => {
    const inp = document.querySelector('input')
    inp.focus()
    return true
  })()`)
  await pressShift('j')
  await sleep(400)
  const afterInputKey = await evalPage(`(() => document.querySelector('video').muted)()`)
  assert.equal(afterInputKey, false, 'Shift+J must be ignored while focused in <input>')

  await evalPage(`(() => {
    const chat = document.createElement('div')
    chat.id = 'mock-slate-chat'
    chat.setAttribute('contenteditable', 'true')
    chat.setAttribute('role', 'textbox')
    chat.textContent = 'hello '
    document.body.append(chat)
    chat.focus()
    return true
  })()`)
  await pressShift('j')
  await pressShift('l')
  await sleep(400)
  const afterSlateKey = await evalPage(`(() => {
    document.querySelector('#mock-slate-chat')?.remove()
    return document.querySelector('video').muted
  })()`)
  assert.equal(afterSlateKey, false, 'Shift+J/L must be ignored while focused in contenteditable chat')

  // Rewind with Shift+J, verify bare j/l are blocked & live video stays muted while rewound, then step forward back to live
  await evalPage(`(() => {
    window.__ffLeaked = []
    window.addEventListener('keydown', (e) => window.__ffLeaked.push(e.key))
    return true
  })()`)
  await pressShift('j')
  await sleep(1000)
  assert.equal(
    await evalPage(`(() => document.querySelector('video').muted)()`),
    true,
    'Shift+J should enter replay outside chat',
  )
  await evalPage(`(() => { window.__ffLeaked = []; document.querySelector('video').muted = false; return true })()`)
  assert.equal(
    await evalPage(`(() => document.querySelector('video').muted)()`),
    true,
    'Mute guard should immediately re-mute underlying video while rewound',
  )
  await send('input.performActions', {
    context: tab,
    actions: [
      {
        type: 'key',
        id: 'kbd',
        actions: [
          { type: 'keyDown', value: 'j' },
          { type: 'keyUp', value: 'j' },
          { type: 'keyDown', value: 'l' },
          { type: 'keyUp', value: 'l' },
        ],
      },
    ],
  })
  await sleep(150)
  assert.deepEqual(
    await evalPage(`(() => window.__ffLeaked)()`),
    [],
    'Bare j/l should be blocked from reaching Twitch while rewound in Firefox',
  )
  await pressShift('l')
  await sleep(800)
  assert.equal(
    await evalPage(`(() => document.querySelector('video').muted)()`),
    false,
    'Shift+L should step forward back to live',
  )
  await evalPage(`(() => { window.__ffLeaked = []; return true })()`)
  await send('input.performActions', {
    context: tab,
    actions: [
      {
        type: 'key',
        id: 'kbd',
        actions: [
          { type: 'keyDown', value: 'j' },
          { type: 'keyUp', value: 'j' },
          { type: 'keyDown', value: 'l' },
          { type: 'keyUp', value: 'l' },
        ],
      },
    ],
  })
  await sleep(150)
  assert.deepEqual(
    await evalPage(`(() => window.__ffLeaked)()`),
    ['j', 'l'],
    'Bare j/l should reach page again after returning to live in Firefox',
  )
  console.log('Firefox Shift+J/L, replay key takeover, and chat-input protection passed')

  await pressShift('s')
  let filename
  for(let i=0;i<100;i++){
    await sleep(150)
    const files=readdirSync(downloadsDir)
    const saved=files.filter(n=>n.endsWith('.mp4'))
    if(saved.length && !files.some(n=>n.endsWith('.part'))){
      assert.equal(saved.length,1)
      filename=join(downloadsDir,saved[0])
      break
    }
  }
  assert(filename,'Firefox Save All never completed')
  const saved=inspectExport({filename})
  assert(saved.duration>3 && saved.streams.every(s=>Math.abs(Number(s.duration)-saved.duration)<0.2))
  console.log('Firefox Save All decoded with both tracks',saved.duration)
  // Verify the worker is still alive and check console had zero errors!
  const { realms: afterRealms } = await send('script.getRealms', {})
  assert(afterRealms.some((r) => r.origin?.endsWith('/engine.js')), 'engine.js worker crashed!')
  assert.equal(errors.length, 0, 'Console errors in Firefox: ' + errors.join('; '))
  console.log('Firefox smoke checks passed')
} finally {
  try {
    ws?.close()
  } catch {}
  proc.kill()
  await sleep(500)
  rmSync(profileDir, { recursive: true, force: true })
}
