// Temporary unpacked-development tool, excluded from release archives.
function report(status) {
  document.title = 'Live Rewind & Clip for Twitch update - ' + status
  document.querySelector('p').textContent = status
}
const desired = new URLSearchParams(location.search).get('apply')
history.replaceState(null, '', location.pathname)
const current = chrome.runtime.getManifest().version
async function reloadBuild() {
  const version = (await (await fetch('manifest.json', { cache: 'no-store' })).json()).version
  if (!desired || current === version) {
    const registered = ((await chrome.commands?.getAll()) ?? []).filter(
      (c) => c.name !== '_execute_action' && c.shortcut,
    ).length
    const memory = await chrome.system.memory?.getInfo().catch(() => undefined)
    report(
      'v' +
        current +
        ' active · ' +
        registered +
        ' registered replay shortcuts · ' +
        (memory?.capacity ? 'memory API ready' : 'memory API unavailable'),
    )
    if (!chrome.runtime.getManifest().commands && registered === 0 && current === version)
      setTimeout(() => window.close(), 4500)
    return
  }
  if (desired !== version) return report('Version mismatch')
  const streams = await chrome.runtime.sendMessage({ to: 'background', op: 'streams' })
  if (!Array.isArray(streams?.value)) return report('Stream check unavailable')
  if (streams.value.some(({ status: s }) => s.editing || s.replay))
    return report('Finish your replay before updating')
  if ((await chrome.storage.session.getKeys()).some((key) => key.startsWith('export-')))
    return report('Finish your download before updating')
  report('Updating to v' + version + '. Refresh existing Twitch tabs to load the new player.')
  await new Promise((resolve) => setTimeout(resolve, 900))
  chrome.runtime.reload()
  window.close()
}
reloadBuild().catch((error) => {
  console.error(error.message)
  report('Unable to verify the local build')
})
