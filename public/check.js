// Read-only by default. Only the explicit replay test seeks. No storage or network requests.
const set = (id, value, ok = true) => {
  const node = document.getElementById(id)
  node.textContent = value
  node.classList.toggle('wait', !ok)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const testReplay = location.search === '?test=replay'
const startVisible = location.search === '?test=visible'
const testSeparate = location.search === '?test=separate' || startVisible
if (testReplay || testSeparate) {
  history.replaceState(null, '', location.pathname)
  set(
    'scope',
    testSeparate
      ? 'Checking a new, muted copy of the selected stream. The temporary tab closes after the test. No clips will be saved.'
      : 'Checking the live target, briefly rewinding it and returning to live. No clips will be saved.',
  )
}
async function separateProbe() {
  const reply = await chrome.runtime.sendMessage({ to: 'background', op: 'streams' })
  const selected = reply?.value?.[0]?.status
  if (!selected?.active || !selected.end || !/^[a-z0-9_]{1,30}$/.test(selected.channel)) {
    document.title = "keke's Magic Rewind and Clip for Twitch check - no stream"
    set('summary', 'Open a live stream before testing')
    return
  }
  const url = 'https://www.twitch.tv/' + selected.channel
  const caller = await chrome.tabs.getCurrent()
  const tab = await chrome.tabs.create({ active: false, windowId: caller.windowId, url: 'about:blank' })
  let closed = false
  const cleanup = async () => {
    if (closed) return
    closed = true
    try {
      const current = await chrome.tabs.get(tab.id)
      // Never close a tab that has been taken over or navigated away.
      if (!current.active && (current.pendingUrl || current.url) === url && current.mutedInfo?.muted) {
        await chrome.tabs.remove(tab.id)
      }
    } catch {
      /* Already closed. */
    }
  }
  window.addEventListener('pagehide', cleanup, { once: true })
  try {
    await chrome.tabs.update(tab.id, { muted: true })
    await chrome.tabs.update(tab.id, { url, active: startVisible })
    if (startVisible) {
      // Let Twitch start on screen first, then check that playback continues off screen.
      await sleep(10000)
      const current = await chrome.tabs.get(tab.id)
      if (
        current.active &&
        current.windowId === caller.windowId &&
        current.url === url &&
        current.mutedInfo?.muted
      ) {
        await chrome.tabs.update(caller.id, { active: true })
      }
    }
    set('summary', 'Checking a separate stream tab…')
    set('hint', 'Your existing tabs keep playing normally.')
    set('count', '1 test tab')
    let last = 0
    let reason = 'no player'
    let movingSamples = 0
    for (let n = 0; n < 25; n++) {
      await sleep(1500)
      const current = await chrome.tabs.get(tab.id)
      if (
        current.active ||
        !current.mutedInfo?.muted ||
        current.url !== url ||
        current.windowId !== caller.windowId
      ) {
        reason = 'tab changed'
        break
      }
      const s = await chrome.tabs.sendMessage(tab.id, { op: 'status' }).catch(() => null)
      if (!s || s.channel !== selected.channel) continue
      const moving = s.end > last + 0.2
      if (moving) movingSamples++
      last = s.end
      set('mode', s.mode ? s.mode + ' · ' + s.quality : s.phase, !!s.mode)
      set('audio', s.audio ? 'Present' : 'Waiting', s.audio)
      set('progress', moving ? 'Yes' : 'Waiting', moving)
      reason = !s.active
        ? 'disabled'
        : s.replay
          ? 'in replay'
          : s.phase === 'Playback paused'
            ? 'paused'
            : s.phase.startsWith('Ad break')
              ? 'ad break'
              : !s.end
                ? 'starting'
                : !s.audio
                  ? 'no audio'
                  : !moving
                    ? 'stalled'
                    : s.phase !== s.mode
                      ? 'interrupted'
                      : 'buffering'
      document.title = "keke's Magic Rewind and Clip for Twitch check - separate tab - " + reason
      if (movingSamples > 1 && moving && s.audio && !s.replay && s.end - s.start > 9 && s.phase === s.mode) {
        await replayProbe(tab.id)
        return
      }
    }
    document.title = "keke's Magic Rewind and Clip for Twitch check - separate tab inconclusive - " + reason
    set('summary', 'Could not start the separate test')
  } finally {
    window.removeEventListener('pagehide', cleanup)
    await cleanup()
  }
}
async function replayProbe(id) {
  const run = (command) => chrome.tabs.sendMessage(id, { op: 'action', command })
  const status = () => chrome.tabs.sendMessage(id, { op: 'status' })
  const before = await status()
  if (
    before.replay ||
    before.phase !== before.mode ||
    !before.active ||
    !before.audio ||
    before.end - before.start < 6
  ) {
    set('summary', 'Replay test skipped')
    set('hint', 'The target needs to be playing live with at least six seconds buffered.')
    document.title =
      "keke's Magic Rewind and Clip for Twitch check - skipped - " +
      (before.replay
        ? 'in replay'
        : !before.audio
          ? 'no audio'
          : before.end - before.start < 6
            ? 'warming up'
            : 'interruption')
    return
  }
  set('summary', 'Testing rewind…')
  set('hint', 'The stream will return to live automatically.')
  const restore = () => run('live').catch(() => {})
  window.addEventListener('pagehide', restore, { once: true })
  let advancing = false
  try {
    // A hidden video can postpone the play promise. Always return the player to live.
    await Promise.race([run('back'), sleep(900)])
    await sleep(250)
    const start = await status()
    await sleep(1750)
    const after = await status()
    advancing =
      start.replay &&
      after.replay &&
      after.position > start.position + 0.3 &&
      after.end > before.end + 0.3 &&
      after.audio
  } finally {
    await restore()
    window.removeEventListener('pagehide', restore)
  }
  const final = await status()
  const ok = advancing && !final.replay && final.active && final.audio
  set('summary', ok ? 'Rewind and return to live verified' : 'Replay check inconclusive')
  set(
    'hint',
    ok
      ? 'Replay and live video both advanced during the test. The player is back at live.'
      : final.replay
        ? 'Use the Live button to return to the stream.'
        : 'The player returned to live, but replay progress could not be confirmed.',
  )
  document.title =
    "keke's Magic Rewind and Clip for Twitch check - " +
    (ok ? 'replay and live OK' : final.replay ? 'check player' : 'replay inconclusive')
}
async function check() {
  let previous
  let lastAdvance = 0
  for (let n = 0; n <= 15; n++) {
    const reply = await chrome.runtime.sendMessage({ to: 'background', op: 'streams' })
    if (!Array.isArray(reply?.value)) throw Error('Stream status unavailable')
    const rows = reply.value
    const current = rows[0]
    const s = current?.status
    if (!previous || previous.id !== current?.id || previous.status.channel !== s?.channel) lastAdvance = 0
    else if (s.end > previous.status.end + 0.2 && s.bytes > 0) lastAdvance = Date.now()
    const moving = !!s?.active && Date.now() - lastAdvance < 5500
    const good = moving && s.audio
    set('count', String(rows.length), rows.length > 0)
    set('mode', s?.mode ? s.mode + ' · ' + s.quality : s?.phase || 'No stream', !!s?.mode)
    set('audio', s?.audio ? 'Present' : 'Waiting', !!s?.audio)
    set('progress', moving ? 'Yes' : 'Waiting', moving)
    set(
      'summary',
      good ? 'Live buffering verified' : !s ? 'Waiting for a Twitch stream' : 'Checking playback…',
    )
    set(
      'hint',
      !s
        ? 'Open a live Twitch channel or refresh a tab that was already open during installation.'
        : good
          ? 'The selected stream is buffering video and audio.'
          : 'Keep the stream playing and wait for audio and video packets. A paused tab or ad break can delay this check.',
    )
    document.title =
      "keke's Magic Rewind and Clip for Twitch check - " +
      (good ? 'video and audio OK' : !s ? 'no stream' : moving ? 'video moving' : 'waiting')
    previous = current
    if (testReplay && good && s.end - s.start >= 6) return replayProbe(current.id)
    if (n < 15) await sleep(2000)
  }
}
;(testSeparate ? separateProbe() : check()).catch(() => {
  set('summary', 'Could not read stream status')
  set('hint', 'Refresh Twitch and this page after reloading the extension.')
  document.title = "keke's Magic Rewind and Clip for Twitch check - unavailable"
})
