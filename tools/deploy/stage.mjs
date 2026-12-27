// Use a fresh static root. Never publish the checkout, tooling, Functions source or Wrangler config.
import { copyFile, cp, lstat, mkdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { files } from '../mini-ar/assets.mjs'

const revision = process.env.GITHUB_SHA
const release = process.env.GITHUB_RUN_ID + '-' + process.env.GITHUB_RUN_ATTEMPT
if (!/^[0-9a-f]{40}$/.test(revision) || !/^\d+-\d+$/.test(release)) throw Error('Missing release identity')

const site = 'pages-stage/public'
await mkdir('pages-stage')
await copyFile('ohatsui/auth.js', 'pages-stage/auth.js')
await cp('ohatsui/functions', 'pages-stage/functions', { recursive: true })

const paths = [
  '_headers', 'LICENSE', 'index.html', 'script.js', 'style.css',
  'images/background.png', 'images/background.webp', 'images/profile.png', 'images/profile.webp',
  'ohatui-db/index.html', 'ohatui-db/admin/index.html', 'ohatui-db/mock-data.js',
  'ohatui-db/script.js', 'ohatui-db/style.css',
  'print-photo/index.html', 'print-photo/script.js', 'print-photo/style.css', 'print-photo/storage.js',
  'print-photo/browser-detection.js', 'print-photo/camera.js', 'print-photo/location.js',
  'print-photo/frame-render.js', 'print-photo/image-utils.js',
  'mini-ar/index.html', 'mini-ar/style.css', 'mini-ar/marker.svg',
  'mini-ar/fonts/rounded-bold.woff2', 'mini-ar/fonts/OFL.txt',
  ...Object.entries(files).flatMap(([dir, names]) => names.map(name => 'mini-ar/' + dir + '/' + name)),
  ...['app.js', 'hand.js', 'hand.worker.js', 'marker.worker.js', 'hand_landmarker.task', 'licenses.txt',
    'vision_wasm_internal.js', 'vision_wasm_internal.wasm', 'vision_wasm_nosimd_internal.js',
    'vision_wasm_nosimd_internal.wasm'].map(name => 'mini-ar/dist/' + name),
]
for (const path of paths) {
  const source = resolve('particleAnimation', path)
  if (path.includes('..') || (await realpath(source)) !== source || !(await lstat(source)).isFile()) {
    throw Error('Expected a regular static file')
  }
  const target = site + '/' + path
  await mkdir(dirname(target), { recursive: true })
  await copyFile(source, target)
}
await writeFile(site + '/print-photo/version.json', JSON.stringify({
  commit: revision.slice(0, 7), date: new Date().toISOString(), revision, release,
}))
