import { build } from 'vite'
import { cp, mkdir, copyFile, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

const firefox = process.argv.includes('--firefox')
const stage = process.argv.includes('--stage')
const output = stage
  ? firefox
    ? '.test-data/stage-firefox'
    : '.test-data/stage'
  : firefox
    ? 'dist-firefox'
    : 'dist'

await rm(output, { recursive: true, force: true })
await mkdir(output, { recursive: true })
await cp('public', output, {
  recursive: true,
  filter: (src) =>
    !src.endsWith('check.html') &&
    !src.endsWith('check.js') &&
    !(firefox && (src.endsWith('offscreen.html') || src.endsWith('manifest.json'))),
})
await copyFile('README.md', output + '/README.md')
await copyFile('PRIVACY.md', output + '/PRIVACY.md')
await copyFile('node_modules/mediabunny/LICENSE', output + '/Mediabunny-LICENSE.txt')

if (firefox) {
  const manifest = JSON.parse(await readFile('public/manifest.json', 'utf8'))
  delete manifest.minimum_chrome_version
  delete manifest.message_serialization
  manifest.permissions = manifest.permissions.filter((p) => p !== 'offscreen' && p !== 'system.memory')
  manifest.background = { scripts: ['background.js'], type: 'module' }
  manifest.browser_specific_settings = {
    gecko: {
      id: 'kekes-magic-rewind@tbloop.github.io',
      strict_min_version: '142.0',
      data_collection_permissions: { required: ['none'] },
    },
  }
  await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
}

// Page scripts are standalone. The media contexts share one copy of the MP4 code.
const entries = firefox
  ? ['tap', 'content', 'popup', 'media']
  : ['tap', 'content', 'popup', 'background', 'media']
for (const name of entries) {
  const media = name === 'media'
  await build({
    configFile: false,
    publicDir: false,
    define: { __FIREFOX__: String(firefox) },
    build: {
      outDir: output,
      target: firefox ? 'firefox140' : 'chrome148',
      emptyOutDir: false,
      reportCompressedSize: false,
      rollupOptions: {
        input: media
          ? firefox
            ? { engine: 'src/engine.ts', background: 'src/background.firefox.ts' }
            : { engine: 'src/engine.ts', offscreen: 'src/offscreen.ts' }
          : join('src', name + '.ts'),
        output: {
          entryFileNames: '[name].js',
          chunkFileNames: '[name].js',
          format: media ? 'es' : 'iife',
          inlineDynamicImports: !media,
        },
      },
    },
  })
}
