import { readdirSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import assert from 'node:assert/strict'

// Local test executable only. Release files never depend on a browser path.
export const browserPath =
  process.env.BROWSER_PATH ||
  process.env.BRAVE_PATH ||
  'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe'

// Only explicitly staged packages. Never open, clone or modify a real browser profile.
export function extensionsForTest(includeOthers) {
  const rewind = resolve(process.argv.includes('--stage') ? '.test-data/stage' : 'dist')
  if (!includeOthers) return [rewind]
  const root = resolve('.test-data/compat')
  const packages = readdirSync(root)
    .map((entry) => join(root, entry))
    .filter((dir) => existsSync(join(dir, 'manifest.json')))
  assert(packages.length, 'Stage unpacked extension packages under .test-data/compat first')
  const extensions = [...packages, rewind]
  if (process.argv.includes('--first')) extensions.reverse()
  return extensions
}

export async function inspectExtensions(ctx, expected) {
  const manager = await ctx.newPage()
  try {
    await manager.goto('chrome://extensions/')
    await manager.locator('extensions-item').first().waitFor({ timeout: 6000 })
    await manager.waitForTimeout(1100)
    const items = await manager.locator('extensions-item').evaluateAll((els) =>
      els.map((el) => ({
        id: el.id,
        name: el.shadowRoot.querySelector('#name')?.textContent.trim(),
        enabled: el.shadowRoot.querySelector('#enableToggle')?.checked,
        errors: !!el.shadowRoot.querySelector('#errors-button')?.getClientRects().length,
      })),
    )
    console.log(
      'Extensions loaded',
      items.map((x) => [x.name, x.enabled, x.errors]),
    )
    assert.equal(items.filter((i) => i.enabled).length, expected)
    const item = items.find((i) => i.name === "keke's Magic Rewind and Clip for Twitch")
    assert(item?.enabled, 'Rewind is missing')
    return item.id
  } finally {
    await manager.close()
  }
}
