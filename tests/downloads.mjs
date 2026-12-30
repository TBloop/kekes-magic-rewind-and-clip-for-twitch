import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

// Inspect actual downloads in the disposable profile instead of retaining another copy.
export async function exportsForTest(page) {
  const { databases, temporary, downloads } = await page.evaluate(async () => ({
    databases: await indexedDB.databases(),
    temporary: (await chrome.storage.session.getKeys()).filter((key) => key.startsWith('export-')),
    downloads: (await chrome.downloads.search({ orderBy: ['startTime'] })).filter(
      (item) => item.byExtensionId === chrome.runtime.id,
    ),
  }))
  assert.deepEqual(databases, [])
  assert.deepEqual(temporary, [])
  for (const item of downloads) {
    assert.equal(item.state, 'complete')
    assert(item.exists && item.fileSize > 0)
  }
  return downloads
}

export function inspectExport(item) {
  const { streams, format } = JSON.parse(
    execFileSync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_name,start_time,duration:format=duration',
      '-of',
      'json',
      item.filename,
    ]).toString(),
  )
  assert.equal(streams.length, 2)
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-xerror',
    '-i',
    item.filename,
    '-fps_mode',
    'passthrough',
    '-enc_time_base:v',
    '1:1000000',
    '-f',
    'null',
    '-',
  ])
  return { duration: Number(format.duration), streams }
}
