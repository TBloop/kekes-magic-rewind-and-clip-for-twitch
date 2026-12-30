import { createHmac, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'

const args = new Set(process.argv.slice(2))
const dryRun = args.has('--dry-run')
const pkg = JSON.parse(await readFile('package.json', 'utf8'))
const version = pkg.version
const base = `kekes-Magic-Rewind-and-Clip-for-Twitch-${version}`
const chromeZip = `${base}-chromium.zip`
const firefoxZip = `${base}-firefox.zip`
const sourceZip = `${base}-source.zip`
const env = process.env

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const b64url = (data) =>
  Buffer.from(data).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')

function makeAmoJwt(issuer, secret) {
  const iat = Math.floor(Date.now() / 1000)
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const payload = b64url(
    JSON.stringify({ iss: issuer, jti: randomBytes(16).toString('hex'), iat, exp: iat + 300 }),
  )
  const sig = createHmac('sha256', secret).update(`${header}.${payload}`).digest()
  return `${header}.${payload}.${b64url(sig)}`
}

async function publishChrome() {
  if (env.PUBLISH_CHROME !== 'true' || args.has('--skip-chrome')) {
    console.log('[Chrome] Skipped (disabled)')
    return
  }
  const id = env.CHROME_EXTENSION_ID || 'fjlgbamlaobhpmhndoaalceadaeilcee'
  const { CHROME_PUBLISHER_ID, CHROME_CLIENT_ID, CHROME_CLIENT_SECRET, CHROME_REFRESH_TOKEN } = env
  if (!CHROME_PUBLISHER_ID || !CHROME_CLIENT_ID || !CHROME_CLIENT_SECRET || !CHROME_REFRESH_TOKEN) {
    console.log(
      '[Chrome] Skipped (missing CHROME_PUBLISHER_ID / CHROME_CLIENT_ID / CHROME_CLIENT_SECRET / CHROME_REFRESH_TOKEN)',
    )
    return
  }
  console.log(`[Chrome] Uploading ${chromeZip} to publisher ${CHROME_PUBLISHER_ID} item ${id} (API v2)...`)
  if (dryRun) return

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CHROME_CLIENT_ID,
      client_secret: CHROME_CLIENT_SECRET,
      refresh_token: CHROME_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  })
  const tokenData = await tokenRes.json()
  if (!tokenRes.ok || !tokenData.access_token) {
    throw Error(`Chrome OAuth failed (${tokenRes.status}): ${JSON.stringify(tokenData)}`)
  }
  const auth = { Authorization: `Bearer ${tokenData.access_token}` }
  const itemPath = `publishers/${encodeURIComponent(CHROME_PUBLISHER_ID)}/items/${encodeURIComponent(id)}`

  const uploadRes = await fetch(`https://chromewebstore.googleapis.com/upload/v2/${itemPath}:upload`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/zip' },
    body: await readFile(chromeZip),
  })
  const uploadData = await uploadRes.json()
  if (!uploadRes.ok || (uploadData.uploadState !== 'SUCCEEDED' && uploadData.uploadState !== 'IN_PROGRESS')) {
    throw Error(`Chrome upload failed (${uploadRes.status}): ${JSON.stringify(uploadData)}`)
  }

  if (uploadData.uploadState === 'IN_PROGRESS') {
    let succeeded = false
    for (let i = 0; i < 40; i++) {
      await sleep(3000)
      const statusRes = await fetch(`https://chromewebstore.googleapis.com/v2/${itemPath}:fetchStatus`, {
        headers: auth,
      })
      const statusData = await statusRes.json()
      if (!statusRes.ok) {
        throw Error(`Chrome fetchStatus failed (${statusRes.status}): ${JSON.stringify(statusData)}`)
      }
      if (statusData.lastAsyncUploadState === 'SUCCEEDED') {
        succeeded = true
        break
      }
      if (statusData.lastAsyncUploadState === 'FAILED') {
        throw Error(`Chrome async upload failed: ${JSON.stringify(statusData)}`)
      }
    }
    if (!succeeded) throw Error('Chrome async upload timed out')
  }

  const pubRes = await fetch(`https://chromewebstore.googleapis.com/v2/${itemPath}:publish`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  })
  const pubData = await pubRes.json()
  if (!pubRes.ok) {
    throw Error(`Chrome publish failed (${pubRes.status}): ${JSON.stringify(pubData)}`)
  }
  console.log('[Chrome] Submitted for review:', pubData.state || JSON.stringify(pubData))
}

async function publishEdge() {
  if (env.PUBLISH_EDGE !== 'true' || args.has('--skip-edge')) {
    console.log('[Edge] Skipped (disabled)')
    return
  }
  const { EDGE_PRODUCT_ID, EDGE_CLIENT_ID, EDGE_API_KEY } = env
  if (!EDGE_PRODUCT_ID || !EDGE_CLIENT_ID || !EDGE_API_KEY) {
    console.log('[Edge] Skipped (missing EDGE_PRODUCT_ID / EDGE_CLIENT_ID / EDGE_API_KEY)')
    return
  }
  console.log(`[Edge] Uploading ${chromeZip} to product ${EDGE_PRODUCT_ID}...`)
  if (dryRun) return

  const baseUrl = `https://api.addons.microsoftedge.microsoft.com/v1/products/${EDGE_PRODUCT_ID}/submissions`
  const auth = { Authorization: `ApiKey ${EDGE_API_KEY}`, 'X-ClientID': EDGE_CLIENT_ID }

  const uploadRes = await fetch(`${baseUrl}/draft/package`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/zip' },
    body: await readFile(chromeZip),
  })
  if (!uploadRes.ok && uploadRes.status !== 202) {
    throw Error(`Edge upload failed (${uploadRes.status}): ${await uploadRes.text()}`)
  }
  const loc = uploadRes.headers.get('location')
  if (!loc) throw Error('Edge upload returned no operation location')
  {
    const opUrl = loc.startsWith('http')
      ? loc
      : loc.startsWith('/')
        ? `https://api.addons.microsoftedge.microsoft.com${loc}`
        : `${baseUrl}/draft/package/operations/${loc}`
    let succeeded = false
    for (let i = 0; i < 40; i++) {
      await sleep(3000)
      if (new URL(opUrl).origin !== new URL(baseUrl).origin) throw Error('Unexpected Edge operation origin')
      const statusRes = await fetch(opUrl, { headers: auth })
      if (!statusRes.ok) throw Error('Edge validation request failed (' + statusRes.status + ')')
      const status = await statusRes.json()
      if (status.status === 'Succeeded') {
        succeeded = true
        break
      }
      if (status.status === 'Failed') throw Error(`Edge package failed: ${JSON.stringify(status)}`)
    }
    if (!succeeded) throw Error(`Edge package validation timed out (${opUrl})`)
  }

  const pubRes = await fetch(baseUrl, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      notes: `Release v${version}. See https://github.com/TBloop/kekes-magic-rewind-and-clip-for-twitch/releases/tag/v${version}`,
    }),
  })
  if (!pubRes.ok && pubRes.status !== 202) {
    throw Error(`Edge publish failed (${pubRes.status}): ${await pubRes.text()}`)
  }
  console.log('[Edge] Submitted for review!')
}

async function publishFirefox() {
  if (env.PUBLISH_FIREFOX !== 'true' || args.has('--skip-firefox')) {
    console.log('[Firefox] Skipped (disabled)')
    return
  }
  const { AMO_JWT_ISSUER, AMO_JWT_SECRET } = env
  const addonId = env.AMO_ADDON_ID || 'kekes-magic-rewind@tbloop.github.io'
  if (!AMO_JWT_ISSUER || !AMO_JWT_SECRET) {
    console.log('[Firefox] Skipped (missing AMO_JWT_ISSUER / AMO_JWT_SECRET)')
    return
  }
  console.log(`[Firefox] Uploading ${firefoxZip} + ${sourceZip} to ${addonId}...`)
  if (dryRun) return

  const auth = () => ({ Authorization: `JWT ${makeAmoJwt(AMO_JWT_ISSUER, AMO_JWT_SECRET)}` })
  const uploadForm = new FormData()
  uploadForm.append('upload', new Blob([await readFile(firefoxZip)], { type: 'application/zip' }), firefoxZip)
  uploadForm.append('channel', 'listed')

  const uploadRes = await fetch('https://addons.mozilla.org/api/v5/addons/upload/', {
    method: 'POST',
    headers: auth(),
    body: uploadForm,
  })
  const uploadData = await uploadRes.json()
  if (!uploadRes.ok || !uploadData.uuid) {
    throw Error(`Firefox upload failed (${uploadRes.status}): ${JSON.stringify(uploadData)}`)
  }

  const uuid = uploadData.uuid
  let valid = false
  for (let i = 0; i < 40; i++) {
    const checkRes = await fetch(`https://addons.mozilla.org/api/v5/addons/upload/${uuid}/`, {
      headers: auth(),
    })
    if (!checkRes.ok) throw Error('Firefox validation request failed (' + checkRes.status + ')')
    const check = await checkRes.json()
    if (check.processed) {
      if (check.valid !== true) throw Error(`Firefox validation failed: ${JSON.stringify(check.validation)}`)
      valid = true
      break
    }
    await sleep(3000)
  }
  if (!valid) throw Error('Firefox upload validation timed out')

  const verForm = new FormData()
  verForm.append('upload', uuid)
  verForm.append('source', new Blob([await readFile(sourceZip)], { type: 'application/zip' }), sourceZip)
  verForm.append('license', 'MIT')
  verForm.append(
    'approval_notes',
    `Built from TypeScript with Vite using Node.js and pnpm:\n1. pnpm install --frozen-lockfile\n2. pnpm run build:firefox\nOutput is in dist-firefox/.`,
  )

  const verRes = await fetch(
    `https://addons.mozilla.org/api/v5/addons/addon/${encodeURIComponent(addonId)}/versions/`,
    {
      method: 'POST',
      headers: auth(),
      body: verForm,
    },
  )
  const verData = await verRes.json()
  if (!verRes.ok) {
    throw Error(`Firefox version create failed (${verRes.status}): ${JSON.stringify(verData)}`)
  }
  console.log('[Firefox] Submitted version for review:', verData.version)
}

const results = await Promise.allSettled([publishChrome(), publishEdge(), publishFirefox()])
let failed = false
for (const r of results) {
  if (r.status === 'rejected') {
    failed = true
    console.error(r.reason)
  }
}
if (failed) process.exit(1)
