import { stageAssets } from './assets.mjs'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('.', import.meta.url)))
await stageAssets()
const dist = '../../particleAnimation/mini-ar/dist'
const vision = 'node_modules/@mediapipe/tasks-vision'
const model =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task'
const checksum = 'fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1'
const valid = (data) => createHash('sha256').update(data).digest('hex') === checksum
await mkdir(dist, { recursive: true })
const file = dist + '/hand_landmarker.task'
if (!valid(await readFile(file).catch(() => Buffer.alloc(0)))) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(model, { signal: AbortSignal.timeout(90000) })
      const bytes = Buffer.from(await response.arrayBuffer())
      if (!response.ok || !valid(bytes)) throw Error('Unexpected MediaPipe hand model')
      await writeFile(file, bytes)
      break
    } catch (error) {
      if (attempt === 3) throw error
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt))
    }
  }
}
// Both the SIMD and baseline variants work without SharedArrayBuffer.
for (const name of ['vision_wasm_internal', 'vision_wasm_nosimd_internal']) {
  for (const suffix of ['.js', '.wasm']) {
    await copyFile(vision + '/wasm/' + name + suffix, dist + '/' + name + suffix)
  }
}
const notices = [
  'Three.js',
  await readFile('node_modules/three/LICENSE', 'utf8'),
  'js-aruco2 (CV)',
  await readFile('node_modules/js-aruco2/LICENSE.txt', 'utf8'),
  'jsQR',
  await readFile('node_modules/jsqr/LICENSE', 'utf8'),
  'Google MediaPipe Tasks Vision and Hand Landmarker',
  model,
  await readFile('apache-2.0.txt', 'utf8'),
]
await writeFile(dist + '/licenses.txt', notices.join('\n\n'))
// Only downloaded on browsers without worker WebGL. Share the recognizer
// source with the classic worker, which runs as a standalone script.
await build({
  entryPoints: ['src/hand.js'],
  outdir: dist,
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2020',
  legalComments: 'inline',
})
await build({
  entryPoints: ['src/app.js', 'src/marker.worker.js', 'src/hand.worker.js'],
  outdir: dist,
  bundle: true,
  minify: true,
  format: 'iife',
  target: 'es2020',
  legalComments: 'inline',
  logLevel: 'info',
})
