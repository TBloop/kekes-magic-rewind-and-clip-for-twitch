import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// This function runs in a subprocess. It must not depend on bindings from the test runner.
async function mockStore(url, opts) {
  const mode = process.env.TEST_MODE
  const reply = Response.json.bind(Response)
  const operation = (location) => new Response(null, { status: 202, headers: { location } })
  if (mode === 'default') throw Error('Unexpected store request')
  if (url === 'https://oauth2.googleapis.com/token') return reply({ access_token: 'test' })
  if (url.endsWith(':upload')) return reply({ uploadState: 'IN_PROGRESS' })
  if (url.endsWith(':fetchStatus')) return reply({ lastAsyncUploadState: 'SUCCEEDED' })
  if (url.endsWith(':publish')) return reply({ state: mode === 'rejected' ? 'REJECTED' : 'PENDING_REVIEW' })
  const edge = 'https://api.addons.microsoftedge.microsoft.com/v1/products/test/submissions'
  if (url === edge + '/draft/package') return operation('upload-id')
  if (url === edge + '/draft/package/operations/upload-id') return reply({ status: 'Succeeded' })
  if (url === edge) {
    console.log('EDGE POST')
    return operation(mode === 'external' ? 'https://example.invalid/' : edge + '/operations/publish-id')
  }
  if (url === edge + '/operations/publish-id') {
    console.log('EDGE CHECK')
    if (mode === 'edge-fail') return reply({ status: 'Failed', errorCode: 'InvalidSubmission' })
    if (mode === 'edge-timeout' || !globalThis.polled) {
      globalThis.polled = true
      return reply({ status: 'InProgress' })
    }
    return reply({ status: 'Succeeded' })
  }
  if (url.endsWith('/upload/')) return reply({ uuid: 'fixture' })
  if (url.endsWith('/upload/fixture/')) {
    return reply({ processed: mode !== 'pending', valid: mode !== 'invalid' })
  }
  if (url.endsWith('/versions/')) {
    console.log('SUBMISSION')
    if (!opts.body.get('source') || opts.body.get('upload') !== 'fixture') throw Error('Missing AMO upload')
    return reply({ version: mode === 'wrong' ? '0.0.1' : '0.0.0', channel: 'listed' })
  }
  throw Error('Unexpected store request')
}

function simulate(mode, overrides = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'rewind-publish-test-'))
  try {
    writeFileSync(join(cwd, 'package.json'), '{"version":"0.0.0"}')
    for (const kind of ['chromium', 'firefox', 'source'])
      writeFileSync(join(cwd, 'kekes-Magic-Rewind-and-Clip-for-Twitch-0.0.0-' + kind + '.zip'), 'fixture')
    // No credentials or traffic. Replace the transport before importing the publisher.
    const code = [
      'globalThis.setTimeout=fn=>fn()',
      'globalThis.fetch=' + mockStore.toString(),
      'await import(' + JSON.stringify(new URL('../scripts/publish.mjs', import.meta.url).href) + ')',
    ].join('\n')
    const env = {
      TEST_MODE: mode,
      AMO_JWT_ISSUER: 'test',
      AMO_JWT_SECRET: 'test',
      CHROME_PUBLISHER_ID: 'test',
      CHROME_CLIENT_ID: 'test',
      CHROME_CLIENT_SECRET: 'test',
      CHROME_REFRESH_TOKEN: 'test',
      EDGE_PRODUCT_ID: 'test',
      EDGE_CLIENT_ID: 'test',
      EDGE_API_KEY: 'test',
      ...(mode === 'default'
        ? {}
        : { PUBLISH_FIREFOX: 'true', PUBLISH_EDGE: 'true', PUBLISH_CHROME: 'true' }),
      ...overrides,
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
  for (const mode of ['default', 'pending', 'invalid', 'valid', 'wrong']) {
    const { status, log } = simulate(mode)
    assert.equal(status, mode === 'default' || mode === 'valid' ? 0 : 1, log)
    assert.equal(log.includes('SUBMISSION'), mode === 'valid' || mode === 'wrong', log)
    if (mode === 'wrong') assert.match(log, /did not confirm listed version/)
    if (mode === 'pending') assert.match(log, /validation timed out/)
    if (mode === 'invalid') assert.match(log, /validation failed/)
  }
})

test('Edge confirms both operations and never repeats the submission POST', () => {
  for (const mode of ['valid', 'edge-fail', 'edge-timeout', 'external']) {
    const { status, log } = simulate(mode)
    assert.equal(status, mode === 'valid' ? 0 : 1, log)
    assert.equal(log.split('EDGE POST').length - 1, 1, log)
    assert.equal(log.includes('[Edge] Submitted'), mode === 'valid', log)
    if (mode === 'valid') assert.equal(log.split('EDGE CHECK').length - 1, 2, log)
    if (mode === 'edge-fail') assert.match(log, /InvalidSubmission/)
    if (mode === 'edge-timeout') assert.match(log, /still unconfirmed/)
    if (mode === 'external') assert.match(log, /Unexpected Edge operation URL/)
    assert.match(log, /PENDING_REVIEW/)
    assert.match(log, /Submitted version: 0.0.0/)
  }
})

test('missing selected credentials and Chrome rejection fail the job, disabled stores stay off', () => {
  for (const key of ['CHROME_REFRESH_TOKEN', 'EDGE_API_KEY', 'AMO_JWT_SECRET']) {
    const { status, log } = simulate('valid', { [key]: '' })
    assert.equal(status, 1, log)
    assert.match(log, new RegExp('Missing required settings: ' + key))
  }
  const { status, log } = simulate('rejected', { PUBLISH_EDGE: 'false', PUBLISH_FIREFOX: 'false' })
  assert.equal(status, 1, log)
  assert.match(log, /not confirmed: REJECTED/)
  assert.doesNotMatch(log, /EDGE POST|SUBMISSION/)
})
