import { test, expect } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { local, url } from './browser.mjs'
import { feed } from './fixture.mjs'
import { outfits } from '../src/outfits.js'

const samples = [
  ['MINI_AR_TEST_HAND', 'poke'],
  ['MINI_AR_TEST_PALM', 'wave'],
  ['MINI_AR_TEST_PEACE', 'peace'],
  ['MINI_AR_TEST_THUMB', 'jump'],
]

test('preview, all clothes, gestures, mobile layouts and camera denial', async ({ page }) => {
  const errors = []
  const requests = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('request', (r) => requests.push(r.url()))
  await page.addInitScript(() => {
    const getUserMedia = () => Promise.reject(new DOMException('no', 'NotAllowedError'))
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia } })
  })
  await local(page)
  await expect(page.getByRole('link', { name: 'ポートフォリオに戻る' })).toHaveAttribute('href', '../')
  await expect(page.getByRole('main', { name: 'ミニシフォン AR' })).toBeVisible()
  await expect(page.locator('header')).not.toContainText('ミニシフォン AR')
  const fontCount = await page.evaluate(async () =>
    (await document.fonts.load('700 24px "M PLUS Rounded 1c"', 'シフォン')).length,
  )
  expect(fontCount).toBe(1)
  for (const [width, height] of [
    [320, 568],
    [390, 844],
    [568, 320],
    [768, 360],
    [1240, 740],
  ]) {
    await page.setViewportSize({ width, height })
    expect(
      await page.evaluate(() =>
        [...document.querySelectorAll('header a, header button, .preview-controls button')].every((b) => {
          const r = b.getBoundingClientRect()
          return r.x >= 0 && r.y >= 0 && r.right <= innerWidth && r.bottom <= innerHeight
        }),
      ),
    ).toBe(true)
    await page.locator('#dress').click()
    const closet = page.locator('#closet')
    await expect(closet).toBeVisible()
    await expect
      .poll(() => closet.locator('img').evaluateAll((images) => images.filter((img) => img.naturalWidth).length))
      .toBe(outfits.length)
    expect(await closet.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true)
    await closet.locator('.close').click()
  }
  await page.setViewportSize({ width: 390, height: 800 })
  const buttons = page.locator('#outfits button')
  await expect(buttons).toHaveText(outfits.map(({ name }) => name))
  for (let step = 1; step <= outfits.length; step++) {
    const i = step % outfits.length
    await page.locator('#dress').click()
    await buttons.nth(i).click()
    await expect(buttons.nth(i)).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('body')).toHaveAttribute('data-outfit', outfits[i].id)
  }
  const models = requests.filter((r) => r.endsWith('.glb'))
  expect(new Set(models)).toEqual(new Set(outfits.map(({ id }) => url + 'models/' + id + '.glb')))
  expect(requests.some((r) => /\/(school|witch)\.(glb|png)/.test(r))).toBe(false)
  for (const name of ['poke', 'jump', 'pet', 'wave']) {
    await page.locator('[data-action="' + name + '"]').click()
    await expect(page.locator('body')).toHaveAttribute('data-action', name)
  }
  await page.locator('#guide').click()
  await expect(page.locator('#help-sheet')).toBeVisible()
  await page.locator('#help-sheet .credits-link').click()
  const credits = page.locator('#credits')
  await expect(credits).toBeVisible()
  await expect(credits).toContainText('非公式')
  await expect(credits).toContainText('©あまとうさぎ')
  await expect(credits).toContainText('MITライセンスの対象外')
  const items = credits.locator('li')
  await expect(items).toHaveCount(outfits.length)
  for (const [i, { id, product, creator, booth }] of outfits.entries()) {
    const item = items.nth(i)
    await expect(item).toContainText(product)
    await expect(item).toContainText(creator)
    await expect(item.locator('img')).toHaveAttribute('src', './looks/' + id + '.png')
    if (booth) await expect(item.locator('a')).toHaveAttribute('href', 'https://booth.pm/ja/items/' + booth)
    else await expect(item.locator('a')).toHaveCount(0)
  }
  await page.keyboard.press('Escape')
  await expect(credits).toBeHidden()
  await expect(page.locator('#help-sheet')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('#help-sheet')).toBeHidden()
  await page.locator('#dress').click()
  await page.locator('#closet .credits-link').click()
  await expect(credits).toBeVisible()
  await credits.locator('.close').click()
  await expect(page.locator('#closet')).toBeVisible()
  await page.touchscreen.tap(5, 5)
  await expect(page.locator('#closet')).toBeHidden()
  expect(requests.some((r) => /\.task|wasm|worker/.test(r))).toBe(false)
  await page.locator('#start').click()
  await expect(page.locator('#notice')).toHaveText(/許可/)
  await expect(page.locator('body')).toHaveAttribute('data-mode', 'preview')
  expect(requests.every((r) => r.startsWith(url) || r.startsWith('blob:'))).toBe(true)
  expect(errors).toEqual([])
})

test('card link opens the camera once, keeps diagnostics and summons without a tap', async ({ page }) => {
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await feed(page)
  await local(page, url + '?fps=1#card')
  await page.evaluate(() => (window.scene.card = 'front'))
  await expect(page).toHaveURL(url + '?fps=1')
  await expect(page.locator('body')).toHaveAttribute('data-mode', 'marker')
  await expect(page.locator('body')).toHaveAttribute('data-tracked', 'frame')
  await expect(page.locator('body')).toHaveAttribute('data-action', 'summon')
  await expect(page.locator('#start')).toBeHidden()
  await expect(page.locator('#rates')).toBeVisible()
  await page.locator('#exit').click()
  expect(await page.evaluate(() => window.stream.getTracks()[0].readyState)).toBe('ended')
  await page.reload()
  await page.locator('body[data-outfit]').waitFor()
  await expect(page.locator('body')).toHaveAttribute('data-mode', 'preview')
  expect(await page.evaluate(() => !!window.stream)).toBe(false)
  expect(errors).toEqual([])
})

test('denied card launch returns to preview and only retries on a tap', async ({ page }) => {
  await page.addInitScript(() => {
    window.requests = 0
    const getUserMedia = async ({ video, audio }) => {
      window.requests++
      window.cameraRequest = { video, audio }
      throw new DOMException('Tap required', 'NotAllowedError')
    }
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia } })
  })
  await local(page, url + '#card')
  await expect(page.locator('#notice')).toHaveText(/カメラで召喚する/)
  await expect(page.locator('body')).toHaveAttribute('data-mode', 'preview')
  await expect(page.locator('#start')).toBeEnabled()
  expect(await page.evaluate(() => window.cameraRequest)).toMatchObject({
    video: { facingMode: { ideal: 'environment' } },
    audio: false,
  })
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  expect(await page.evaluate(() => window.requests)).toBe(1)
  await page.locator('#start').click()
  expect(await page.evaluate(() => window.requests)).toBe(2)
})

test('a background card link waits for visibility and cancels a late grant when hidden', async ({ page }) => {
  await page.addInitScript(() => {
    window.show = (visible) => {
      Object.defineProperty(document, 'hidden', { value: !visible, configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    }
    window.show(false)
    window.requests = 0
    const getUserMedia = () =>
      new Promise((resolve) => {
        window.requests++
        window.grant = () => {
          window.stream = document.createElement('canvas').captureStream()
          resolve(window.stream)
        }
      })
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia } })
  })
  await local(page, url + '#card')
  expect(await page.evaluate(() => window.requests)).toBe(0)
  await page.evaluate(() => window.show(true))
  expect(await page.evaluate(() => window.requests)).toBe(1)
  await page.evaluate(() => {
    window.show(false)
    window.grant()
    window.show(true)
  })
  await expect(page.locator('body')).toHaveAttribute('data-mode', 'preview')
  expect(await page.evaluate(() => window.stream.getTracks()[0].readyState)).toBe('ended')
  expect(await page.evaluate(() => window.requests)).toBe(1)
})

test('an embedded card link never requests the camera automatically', async ({ page }) => {
  await feed(page)
  await local(page)
  await page.evaluate(() => {
    const frame = document.createElement('iframe')
    frame.src = './#card'
    document.body.append(frame)
  })
  const embedded = page.frameLocator('iframe')
  await expect(embedded.locator('#start')).toBeEnabled()
  await expect(embedded.locator('body')).toHaveAttribute('data-mode', 'preview')
  expect(await embedded.locator('body').evaluate(() => !!window.stream)).toBe(false)
})

test('real video, frame detection, loss, free placement, capture and stream cleanup', async ({ page }) => {
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await feed(page)
  await local(page)
  await page.locator('#start').click()
  const body = page.locator('body')
  await expect(body).toHaveAttribute('data-tracked', 'frame')
  await expect(body).toHaveAttribute('data-action', 'summon')
  await expect(page.locator('.back-link')).toBeHidden()
  await page.locator('#hand').click()
  await expect(page.locator('#hand')).toHaveAttribute('aria-pressed', 'false')
  await expect(page.locator('#snap')).toBeEnabled()
  await page.evaluate(() => (window.scene.card = false))
  await expect(body).toHaveAttribute('data-tracked', 'false')
  await expect(page.locator('#snap')).toBeDisabled()
  await page.evaluate(() => (window.scene.card = true))
  await expect(body).toHaveAttribute('data-tracked', 'frame')
  await expect(body).toHaveAttribute('data-action', '')
  await page.locator('#mode').click()
  await expect(body).toHaveAttribute('data-mode', 'free')
  await page.locator('#snap').click()
  const shot = page.locator('#shot')
  await expect(shot).toBeVisible()
  await shot.evaluate((img) => img.decode())
  const photo = await shot.evaluate((img) => {
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const pixels = ctx.getImageData(0, 0, img.naturalWidth, img.naturalHeight).data
    let red = 0,
      background = 0
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] > 145 && pixels[i + 1] < 83 && pixels[i + 2] < 115) red++
      if (Math.abs(pixels[i] - 180) < 7 && Math.abs(pixels[i + 1] - 154) < 7) background++
    }
    return { width: img.naturalWidth, height: img.naturalHeight, red, background }
  })
  expect(photo.width).toBe(390)
  expect(photo.height).toBe(800)
  expect(photo.red).toBeGreaterThan(150)
  expect(photo.background).toBeGreaterThan(50000)
  await page.locator('#photo .close').click()
  await page.locator('#exit').click()
  await expect(body).toHaveAttribute('data-mode', 'preview')
  expect(await page.evaluate(() => window.stream.getTracks()[0].readyState)).toBe('ended')
  expect(errors).toEqual([])
})

test.describe('high-density mobile camera', () => {
  test.use({ deviceScaleFactor: 2 })
  test('pixel fallback tracks the print, renders a sharp crop and restores it after a full photo', async ({
    page,
  }) => {
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    await feed(page)
    await page.addInitScript(() => Object.defineProperty(window, 'VideoFrame', { value: undefined }))
    await local(page, url + '?fps=1')
    await page.evaluate(() => (window.scene.card = 'front'))
    await page.locator('#start').click()
    await expect(page.locator('body')).toHaveAttribute('data-tracked', 'frame')
    await page.locator('#hand').click()
    await expect(page.locator('#rates')).toHaveText(
      /映像 [1-9]\d* fps\s+描画 [1-9]\d* fps\s+名刺 [1-9]\d*\/秒\s+手 \d+\/秒\s+送信待ち \d+ ms\s+名刺の処理 \d+ ms/,
    )
    await expect(page.locator('#rates')).toContainText(/最長\s+描画間隔 [1-9]\d* ms\s+名刺の処理 \d+ ms/)
    await expect(page.locator('#snap')).toBeEnabled()
    const checkCrop = async () => {
      const { width, height, dx, dy } = await page.locator('#model').evaluate((c) => {
        const rect = c.getBoundingClientRect()
        return { width: c.width, height: c.height, dx: c.width / rect.width, dy: c.height / rect.height }
      })
      expect(dx).toBeCloseTo(2)
      expect(dy).toBeCloseTo(2)
      expect(width * height).toBeLessThan(780 * 1600)
    }
    await checkCrop()
    await page.locator('#snap').click()
    const shot = page.locator('#shot')
    await expect(shot).toBeVisible()
    await shot.evaluate((img) => img.decode())
    expect(await shot.evaluate((img) => [img.naturalWidth, img.naturalHeight])).toEqual([780, 1600])
    await checkCrop()
    await page.locator('#photo .close').click()
    await page.locator('#exit').click()
    await expect(page.locator('#rates')).toBeHidden()
    expect(errors).toEqual([])
  })
})

test('preview gaze follows a held pointer, releases without a tap and still accepts quick taps', async ({
  page,
}) => {
  await local(page)
  const body = page.locator('body')
  await expect(body).toHaveAttribute('data-action', '')
  // Read the uniform submitted to WebGL, without adding test state to the page.
  const gazeX = () =>
    page.locator('#model').evaluate((canvas) => {
      const gl = canvas.getContext('webgl2')
      const program = gl.getParameter(gl.CURRENT_PROGRAM)
      return gl.getUniform(program, gl.getUniformLocation(program, 'gaze'))[0]
    })
  const heart = (x) =>
    page
      .locator('#effects')
      .evaluate((canvas, x) => canvas.getContext('2d').getImageData(x, 265, 1, 1).data[3], x)
  await page.mouse.move(48, 265)
  await expect.poll(gazeX).toBeLessThan(-0.4)
  await page.mouse.down()
  await expect.poll(() => heart(48)).toBeGreaterThan(200)
  await page.mouse.move(340, 265)
  await expect.poll(gazeX).toBeGreaterThan(0.4)
  await expect.poll(() => heart(340)).toBeGreaterThan(200)
  await page.mouse.up()
  await expect.poll(() => heart(340)).toBe(0)
  await expect.poll(async () => Math.abs(await gazeX())).toBeLessThan(0.02)
  await expect(body).toHaveAttribute('data-action', '')
  await page.touchscreen.tap(195, 300)
  await expect(body).toHaveAttribute('data-action', /wink|poke|pet/)
})

test('summon can be replayed, interrupted and kept separate from outfit changes', async ({ page }) => {
  const body = page.locator('body')
  await local(page)
  await expect(body).toHaveAttribute('data-action', 'summon')
  await expect(body).toHaveAttribute('data-action', '')
  await page.setViewportSize({ width: 320, height: 568 })
  await page.locator('#show-moves').click()
  const replay = page.getByRole('button', { name: '再召喚' })
  await expect(replay).toBeInViewport()
  await replay.click()
  await expect(body).toHaveAttribute('data-action', 'summon')
  await page.locator('#dance').click()
  await expect(body).toHaveAttribute('data-action', 'step')
  await page.locator('#show-moves').click()
  await replay.click()
  await expect(page.locator('#dance')).toHaveAttribute('aria-pressed', 'false')
  await expect(body).toHaveAttribute('data-action', 'summon')
  await page.locator('#dress').click()
  await page.locator('#outfits button').nth(1).click()
  await expect(body).toHaveAttribute('data-outfit', outfits[1].id)
  await expect(body).toHaveAttribute('data-action', '')
})

for (const [variable, action] of samples) {
  test('hand inference on a MediaStream with a tracked marker: ' + action, async ({ page }) => {
    test.skip(!process.env[variable], 'Pass a local MediaPipe fixture via ' + variable)
    const data = await readFile(process.env[variable])
    await feed(page, 'data:image/jpeg;base64,' + data.toString('base64'), action === 'poke')
    await local(page)
    await page.locator('#start').click()
    await expect(page.locator('body')).toHaveAttribute('data-tracked', 'frame')
    await expect(page.locator('#hand')).toHaveAttribute('aria-busy', 'false', { timeout: 50000 })
    await page.evaluate(() => (window.scene.hand = true))
    // On slow inference the wave may be visible for less than the interval
    // between locator retries before the palm triggers a hug. Check each frame.
    await page.waitForFunction((name) => document.body.dataset.action === name, action, {
      polling: 'raf',
      timeout: 35000,
    })
    if (action === 'wave') {
      // Real palm landmarks should drive the visit, including the return.
      await expect(page.locator('body')).toHaveAttribute('data-visiting', 'true')
      await expect(page.locator('body')).toHaveAttribute('data-action', 'hug')
      await page.evaluate(() => (window.scene.hand = false))
      await expect(page.locator('body')).toHaveAttribute('data-visiting', 'false')
    }
    await expect(page.locator('body')).toHaveAttribute('data-tracked', 'frame')
    await expect(page.locator('#hand')).toHaveAttribute('aria-pressed', 'true')
    await page.locator('#exit').click()
  })
}
test('cancel while awaiting permission immediately closes a late stream', async ({ page }) => {
  await page.addInitScript(() => {
    const getUserMedia = () =>
      new Promise((resolve) => {
        window.grant = () => {
          window.stream = document.createElement('canvas').captureStream()
          resolve(window.stream)
        }
      })
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia } })
  })
  await local(page)
  await page.locator('#start').click()
  await page.locator('#exit').click()
  await page.evaluate(() => window.grant())
  await expect(page.locator('body')).toHaveAttribute('data-mode', 'preview')
  expect(await page.evaluate(() => window.stream.getTracks()[0].readyState)).toBe('ended')
})

for (const [card, kind] of [
  ['qr', 'qr'],
  ['small', 'frame'],
]) {
  test('a small printed ' + kind + ' stays locked using the native-resolution crop', async ({ page }) => {
    await feed(page)
    await local(page)
    await page.evaluate((card) => Object.assign(window.scene, { card, x: 240, y: 410 }), card)
    await page.locator('#start').click()
    const body = page.locator('body')
    await expect(body).toHaveAttribute('data-tracked', kind)
    await page.locator('#hand').click()
    await page.evaluate(() => Object.assign(window.scene, { x: 267, y: 440 }))
    await page.locator('#snap').click()
    await expect(page.locator('#shot')).toBeVisible()
    await page.locator('#photo .close').click()
    await expect(body).toHaveAttribute('data-tracked', kind)
    await page.locator('#exit').click()
  })
}

test('page-side inference works without worker WebGL and shuts down when hidden', async ({ page }) => {
  const fixture = process.env.MINI_AR_TEST_HAND
  test.skip(!fixture, 'Set MINI_AR_TEST_HAND to the pointing-up fixture')
  await feed(page, 'data:image/jpeg;base64,' + (await readFile(fixture)).toString('base64'), true)
  await local(page)
  // Only simulate the browser capability check. Run the full hand model.
  await page.route('**/dist/hand.worker.js', (r) =>
    r.fulfill({ contentType: 'text/javascript', body: 'self.postMessage({usePage:true})' }),
  )
  await page.locator('#start').click()
  await expect(page.locator('body')).toHaveAttribute('data-tracked', 'frame')
  await expect(page.locator('#hand')).toHaveAttribute('aria-busy', 'false', { timeout: 60000 })
  await page.evaluate(() => (window.scene.hand = true))
  await expect(page.locator('body')).toHaveAttribute('data-action', 'poke')
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(page.locator('body')).toHaveAttribute('data-mode', 'preview')
  expect(await page.evaluate(() => window.stream.getTracks()[0].readyState)).toBe('ended')
})

// Keep the outer contour fixed and rotate only the printed QR by 180°.
// The chest ribbon must disappear from the actual WebGL photo.
test('the printed bottom edge faces the camera, turning the card reveals the back', async ({ page }) => {
  await feed(page)
  await local(page)
  await page.evaluate(() => (window.scene.card = 'front'))
  await page.locator('#start').click()
  const body = page.locator('body')
  await expect(body).toHaveAttribute('data-tracked', 'frame')
  await page.locator('#hand').click()
  async function ribbonPixels() {
    // Allow the stream, detector and animation to settle on slower renderers.
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          let frames = 0
          const start = performance.now()
          function next(now) {
            if (++frames > 20 && now - start > 1200) resolve()
            else requestAnimationFrame(next)
          }
          requestAnimationFrame(next)
        }),
    )
    await expect(body).toHaveAttribute('data-tracked', 'frame')
    await page.locator('#snap').click()
    const shot = page.locator('#shot')
    await expect(shot).toBeVisible()
    const count = await shot.evaluate(async (img) => {
      await img.decode()
      const canvas = document.createElement('canvas')
      const ctx = canvas.getContext('2d')
      // Keep the red hair ties, visible from both sides, out of this region.
      ctx.drawImage(img, 156, 340, 78, 52, 0, 0, 78, 52)
      const { data } = ctx.getImageData(0, 0, 78, 52)
      let red = 0
      for (let i = 0; i < data.length; i += 4)
        if (data[i] > 125 && data[i + 1] < 82 && data[i + 2] < 115) red++
      return red
    })
    await page.locator('#photo .close').click()
    return count
  }
  expect(await ribbonPixels()).toBeGreaterThan(100)
  await page.evaluate(() => (window.scene.card = 'back'))
  expect(await ribbonPixels()).toBeLessThan(20)
  await page.locator('#exit').click()
})

test('motion picker, dance sequence and visits work with and without a marker', async ({ page }) => {
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await feed(page)
  await local(page)
  const body = page.locator('body')
  const dance = page.locator('#dance')
  await page.locator('#show-moves').click()
  const list = page.locator('#move-list')
  await expect(list.locator('button')).toHaveCount(24)
  await list.locator('[data-move="blush"]').click()
  await expect(body).toHaveAttribute('data-action', 'blush')
  await dance.click()
  await expect(dance).toHaveAttribute('aria-pressed', 'true')
  await expect(body).toHaveAttribute('data-action', 'step')
  await expect(body).toHaveAttribute('data-action', 'kitty')
  await expect(body).toHaveAttribute('data-action', 'twirl')
  await dance.click()
  await expect(dance).toHaveAttribute('aria-pressed', 'false')
  await page.locator('button[data-action=come]').click()
  await expect(body).toHaveAttribute('data-visiting', 'true')
  await expect(body).toHaveAttribute('data-visiting', 'false')
  await page.locator('#start').click()
  await expect(body).toHaveAttribute('data-tracked', 'frame')
  await page.locator('#hand').click()
  await dance.click()
  await expect(body).toHaveAttribute('data-action', 'step')
  await page.locator('#show-moves').click()
  await list.locator('[data-move="sneeze"]').click()
  await expect(body).toHaveAttribute('data-action', 'sneeze')
  await expect(dance).toHaveAttribute('aria-pressed', 'false')
  await page.locator('#mode').click()
  await page.locator('button[data-action=come]').click()
  await expect(body).toHaveAttribute('data-visiting', 'true')
  await page.locator('#exit').click()
  await expect(body).toHaveAttribute('data-visiting', 'false')
  await expect(body).toHaveAttribute('data-mode', 'preview')
  expect(errors).toEqual([])
})
