// Regenerate the two pickers in an explicit working copy of ochoco-mini.
// No private checkout is modified by a normal build.
import { chromium } from '@playwright/test'
import { build } from 'esbuild'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { chromeOptions, url } from './tests/browser.mjs'
import { files } from './assets.mjs'
import { moves } from './src/motions.js'
import { outfits } from './src/outfits.js'

if (process.argv.length !== 3) throw new Error('Usage: npm run previews -- /path/to/ochoco-mini')
const assets = resolve(process.argv[2], 'Web/mini-ar')
const browser = await chromium.launch(chromeOptions)
try {
  const page = await browser.newPage()
  await page.route('**/*', (route) => {
    const path = route.request().url()
    if (path === url) return route.fulfill({ contentType: 'text/html', body: '<canvas></canvas>' })
    const model = files.models.find((name) => path === url + 'models/' + name)
    if (model) return route.fulfill({ path: join(assets, 'models', model) })
    return route.abort()
  })
  const bundle = await build({
    entryPoints: ['src/stage.js'],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'rig',
  })
  await page.goto(url)
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  await page.evaluate(() => {
    const canvas = document.querySelector('canvas')
    const stage = new window.rig.Stage(canvas)
    window.render = async ({ id, action, time }) => {
      const side = action ? 192 : 208
      stage.resize(side, side, 1)
      if (stage.id !== id) await stage.load(id)
      stage.angle = action ? 0 : -0.16
      if (action) stage.actor.react(action, 0)
      const tall = id === 'witch'
      const pose = action
        ? { x: 96, y: 174, size: 155 }
        : { x: 104, y: tall ? 196 : 216, size: tall ? 172 : 220 }
      stage.draw(time, 0.033, pose, null, !action)
      return action ? canvas.toDataURL('image/webp', 0.9) : canvas.toDataURL('image/png')
    }
  })
  const previews = []
  for (const [id] of outfits) {
    const image = await page.evaluate((id) => window.render({ id, time: 0 }), id)
    previews.push(['looks', id + '.png', image])
  }
  for (const [action, { sample }] of Object.entries(moves)) {
    const image = await page.evaluate((args) => window.render(args), { id: 'sailor', action, time: sample })
    previews.push(['moves', action + '.webp', image])
  }
  for (const folder of ['looks', 'moves']) await mkdir(join(assets, folder), { recursive: true })
  for (const [folder, name, image] of previews) {
    await writeFile(join(assets, folder, name), Buffer.from(image.split(',')[1], 'base64'))
  }
} finally {
  await browser.close()
}
