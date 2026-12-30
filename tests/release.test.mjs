import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function simulate(mode) {
  const cwd = mkdtempSync(join(tmpdir(), 'rewind-publish-test-'))
  try {
    writeFileSync(join(cwd, 'package.json'), '{"version":"0.0.0"}')
    for (const kind of ['firefox', 'source'])
      writeFileSync(join(cwd, 'kekes-Magic-Rewind-and-Clip-for-Twitch-0.0.0-' + kind + '.zip'), 'fixture')
    // No credentials or traffic. Replace the transport before importing the publisher.
    const code = [
      'globalThis.setTimeout=fn=>fn()',
      'globalThis.fetch=async(url,opts)=>{',
      "  if(process.env.TEST_MODE==='default') throw Error('Unexpected store request')",
      "  if(url.endsWith('/upload/')) return Response.json({uuid:'fixture'})",
      "  if(url.endsWith('/upload/fixture/')) return Response.json({processed:process.env.TEST_MODE!=='pending',valid:process.env.TEST_MODE==='valid'})",
      "  if(url.endsWith('/versions/')){console.log('SUBMISSION');return Response.json({version:'0.0.0'})}",
      "  throw Error('Unexpected store request')",
      '}',
      'await import(' + JSON.stringify(new URL('../scripts/publish.mjs', import.meta.url).href) + ')',
    ].join('\n')
    const env = {
      TEST_MODE: mode,
      AMO_JWT_ISSUER: 'test',
      AMO_JWT_SECRET: 'test',
      ...(mode === 'default' ? {} : { PUBLISH_FIREFOX: 'true' }),
    }
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 10000,
    })
    return { status: result.status, log: result.stdout + result.stderr }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

test('publishing is opt-in and a pending or failed Firefox validation blocks submission', () => {
  for (const mode of ['default', 'pending', 'invalid', 'valid']) {
    const { status, log } = simulate(mode)
    assert.equal(status, mode === 'default' || mode === 'valid' ? 0 : 1, log)
    assert.equal(log.includes('SUBMISSION'), mode === 'valid', log)
    if (mode === 'pending') assert.match(log, /validation timed out/)
    if (mode === 'invalid') assert.match(log, /validation failed/)
  }
})
