import { build } from 'vite'
import { cp, mkdir, copyFile } from 'node:fs/promises'
import { join } from 'node:path'

const output = process.argv.includes('--stage') ? '.test-data/stage' : 'dist'
await mkdir(output, { recursive: true })
await cp('public', output, { recursive: true })
await copyFile('README.md', output + '/README.md')
await copyFile('PRIVACY.md', output + '/PRIVACY.md')
await copyFile('node_modules/mediabunny/LICENSE', output + '/Mediabunny-LICENSE.txt')
// Page scripts are standalone. The two media contexts share one copy of the MP4 code.
for (const name of ['tap', 'content', 'popup', 'background', 'media']) {
  const media = name === 'media'
  await build({
    configFile: false,
    publicDir: false,
    build: {
      outDir: output,
      target: 'chrome148',
      emptyOutDir: false,
      reportCompressedSize: false,
      rollupOptions: {
        input: media ? { engine: 'src/engine.ts', offscreen: 'src/offscreen.ts' } : join('src', name + '.ts'),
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
