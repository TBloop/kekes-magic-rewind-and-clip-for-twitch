import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

test('Firefox build produces a valid MV3 package separate from Chromium dist', () => {
  execFileSync(process.execPath, ['build.mjs', '--firefox', '--stage'], { stdio: 'pipe' })
  const dir = '.test-data/stage-firefox'
  assert(existsSync(join(dir, 'manifest.json')))
  assert(existsSync(join(dir, 'background.js')))
  assert(existsSync(join(dir, 'engine.js')))
  assert(existsSync(join(dir, 'tap.js')))
  assert(existsSync(join(dir, 'content.js')))
  assert(existsSync(join(dir, 'popup.js')))
  assert(!existsSync(join(dir, 'check.html')))
  assert(!existsSync(join(dir, 'check.js')))
  assert(!existsSync(join(dir, 'offscreen.html')))
  assert(!existsSync(join(dir, 'offscreen.js')))

  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
  const source = JSON.parse(readFileSync('public/manifest.json', 'utf8'))
  assert.equal(manifest.manifest_version, 3)
  assert.equal(manifest.version, source.version)
  assert.equal(manifest.name, source.name)
  assert.equal(manifest.minimum_chrome_version, undefined)
  assert.equal(manifest.message_serialization, undefined)
  assert.deepEqual(manifest.permissions, ['storage', 'downloads'])
  assert.deepEqual(manifest.background, { scripts: ['background.js'], type: 'module' })
  assert.equal(manifest.browser_specific_settings?.gecko?.strict_min_version, '142.0')
  assert.deepEqual(manifest.browser_specific_settings?.gecko?.data_collection_permissions, {
    required: ['none'],
  })
  assert.match(manifest.browser_specific_settings?.gecko?.id ?? '', /^[^@\s]+@[^@\s]+\.[^@\s]+$/)

  // Verify Chromium-only offscreen & system.memory are stripped from Firefox bundles
  const bg = readFileSync(join(dir, 'background.js'), 'utf8')
  const popup = readFileSync(join(dir, 'popup.js'), 'utf8')
  assert(!bg.includes('chrome.offscreen'))
  assert(!bg.includes('system.memory'))
  assert(!bg.includes('protection'))
  assert(bg.includes('usage'))
  assert(!popup.includes('Automatic memory protection'))
  assert(!popup.includes('Memory protection'))
  assert(popup.includes('Buffered media:'))
  assert(popup.includes('Shift+J'))
  assert(popup.includes('Shift+L'))
  assert(popup.includes('Shift+End'))
  assert(popup.includes('Shift+C'))
  assert(popup.includes('Shift+S'))

  // Verify Firefox MessagePort bridge was compiled into tap.js and content.js
  const tap = readFileSync(join(dir, 'tap.js'), 'utf8')
  const content = readFileSync(join(dir, 'content.js'), 'utf8')
  assert(tap.includes('twrConnect'))
  assert(content.includes('twrConnect'))
  assert(!tap.includes('twr:mp4-v1'))
  assert(!content.includes('twr:mp4-v1'))
  assert(!content.includes('Memory protection'))
})
