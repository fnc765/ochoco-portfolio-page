import test from 'node:test'
import assert from 'node:assert/strict'
import { createDetector, createScanner, detectDetail } from '../src/marker.js'
import { CardLock, nearAvatar } from '../src/tracking.js'
import { cover, detailRegion } from '../src/camera.js'
import { readPixels, samplePlan } from '../src/sampling.js'

import { code, cardCode } from './qr.mjs'

function frame({
  type = 'frame',
  matrix = code,
  angle = 0,
  depth = 1,
  size = 112,
  gradient = 0,
  center = 140,
} = {}) {
  const width = 280,
    height = 390
  const data = new Uint8ClampedArray(width * height * 4)
  const c = Math.cos(angle),
    s = Math.sin(angle)
  for (let i = 0; i < data.length / 4; i++) {
    const x = (i % width) - center,
      y = Math.floor(i / width) - 245
    const u = (x * c + y * s) / size + 0.5,
      v = (y * c - x * s) / depth / size + 0.5
    const border = Math.min(u, v, 1 - u, 1 - v)
    const black =
      border >= 0 &&
      (type === 'qr'
        ? (matrix[Math.floor(v * 25)] >> (24 - Math.floor(u * 25))) & 1
        : type === 'icon'
          ? (Math.abs(u - v) > 0.09 && Math.abs(u + v - 1) > 0.09) || border < 0.17
          : type === 'square' ||
            border < 0.185 ||
            (type === 'frame' && Math.hypot(u - 0.46, v - 0.52) < 0.15))
    const lum = (black ? 19 : border > -0.12 ? 213 : 152) + x * gradient
    data.set([lum, lum, lum, 255], i * 4)
  }
  return { data, width, height }
}

test('card center and size survive tilt, light differences and movement', () => {
  const detect = createDetector()
  for (const angle of [-0.58, 0, 0.4, 0.73, 1.18]) {
    for (const depth of [1, 0.68]) {
      const target = detect(frame({ angle, depth, gradient: 0.2, center: 120 }))
      assert.equal(target?.kind, 'frame')
      assert.ok(Math.abs(target.x * 280 - 120) < 2)
      assert.ok(Math.abs(target.y * 390 - 245) < 2)
      assert.ok(Math.abs(target.size * 280 - 112) < 4)
      // Test both projected axes directly against the measured contour.
      for (const p of target.corners) {
        const x = p.x * 280 - 120,
          y = p.y * 390 - 245
        const u = x * Math.cos(angle) + y * Math.sin(angle)
        const v = y * Math.cos(angle) - x * Math.sin(angle)
        assert.ok(Math.abs(Math.abs(u) - 56) < 2)
        assert.ok(Math.abs(Math.abs(v) - 56 * depth) < 2)
      }
    }
  }
})
test('QR recognition returns the entire code, not a finder and never a URL', () => {
  const detect = createDetector()
  for (const angle of [0, 0.25, -0.44]) {
    const img = frame({ angle, type: 'qr', size: 100 })
    assert.equal(detect(img, false), null)
    const target = detect(img)
    assert.equal(target?.kind, 'qr')
    assert.ok(Math.abs(target.x - 0.5) < 0.02)
    assert.ok(Math.abs(target.size * 280 - 100) < 5)
    assert.ok(!JSON.stringify(target).includes('https'))
  }
})
test('flat ink, blank borders, clipped targets and plain backgrounds are rejected', () => {
  const detect = createDetector()
  for (const type of ['square', 'empty', 'icon']) assert.equal(detect(frame({ type })), null, type)
  assert.equal(detect(frame({ center: 2 })), null)
  const blank = frame()
  blank.data.fill(240)
  assert.equal(detect(blank), null)
})
test('tracking tolerates slow frames, transient occlusion and a single stray detection', () => {
  const lock = new CardLock()
  const card = { x: 0.5, y: 0.5, size: 0.2, kind: 'frame' }
  assert.equal(lock.sample(card, 1), null)
  assert.equal(lock.sample({ ...card, x: 0.1 }, 20), null)
  assert.equal(lock.sample(card, 33), null)
  assert.equal(lock.sample(card, 120), card)
  assert.equal(lock.sample(null, 2250), card)
  assert.equal(lock.sample({ ...card, x: NaN }, 2300), card)
  assert.equal(lock.sample(card, 2450), card)
  for (const t of [2500, 2600, 3500, 4100]) assert.equal(lock.sample(null, t, true), card)
  assert.equal(lock.sample(null, 4800, false), card)
  assert.equal(lock.sample(null, 5400, false), null)
  lock.sample(card, 5500)
  lock.sample(card, 5600)
  for (const t of [6200, 7900, 12000, 14500]) assert.equal(lock.sample(null, t, true), card)
  assert.equal(lock.sample(null, 15000, true), null)
  lock.reset()
  assert.equal(lock.sample(card, 5500), null)
})
test('portrait and landscape matches the object-fit cover crop', () => {
  assert.deepEqual(cover(1280, 720, 360, 720), [460, 0, 360, 720])
  assert.deepEqual(cover(720, 1280, 1440, 720), [0, 460, 720, 360])
})

test('a confirmed frame needs just one bounded read, with full recovery on a miss', () => {
  const marker = { ...createScanner()({ image: frame() }), printed: true, confirmed: true }
  const plan = (anchor, miss = false) => samplePlan('marker', 720, 1440, 0.5, anchor, miss, true)
  const locked = plan(marker)
  assert.equal(locked.cropOnly, true)
  assert.equal(locked.detail.edge, 256)
  for (const size of [0.17, 0.24, 0.34]) {
    const region = (wide) =>
      samplePlan('marker', 590, 1280, 590 / 1280, { ...marker, size, shift: wide && { x: 0.04, y: 0 } })
        .detail
    assert.equal(region(false).edge, Math.min(region(false).source[2], 256))
    assert.equal(region(true).edge, Math.min(region(true).source[2], 256))
    if (size >= 0.24) assert.ok(region(true).w > region(false).w)
  }
  let reads = 0
  const ctx = {
    canvas: { width: 0, height: 0 },
    drawImage() {},
    getImageData(x, y, width, height) {
      reads++
      return { width, height }
    },
  }
  const buffers = { overview: ctx, detail: ctx }
  const sample = readPixels(buffers, {}, locked)
  assert.equal(reads, 1)
  assert.deepEqual(sample.detail.image, { width: 256, height: 256 })
  assert.deepEqual(sample.image, { width: 240, height: 480 })
  const small = samplePlan('marker', 480, 800, 390 / 800, { ...marker, size: 0.1 })
  assert.deepEqual(readPixels(buffers, {}, small).detail.image, { width: 220, height: 220 })
  assert.deepEqual(ctx.canvas, { width: 256, height: 256 })
  for (const recovery of [
    plan(marker, true),
    plan({ ...marker, confirmed: false }),
    plan({ ...marker, kind: 'qr' }),
  ]) {
    reads = 0
    readPixels(buffers, {}, recovery)
    assert.equal(reads, 2)
    assert.ok(recovery.detail.edge > 256)
  }
})

test('tracking follows motion and rotation without an overview and rejects a lost frame', () => {
  const scan = createScanner()
  let anchor = scan({ image: frame() })
  function track(options) {
    return scan({
      image: { width: 280, height: 390 },
      detail: { x: 0, y: 0, w: 1, h: 1, image: frame(options) },
      cropOnly: true,
      anchor,
    })
  }
  for (let i = 1; i <= 18; i++) {
    const center = 140 + 30 * Math.sin(i * 0.3)
    anchor = track({ center, angle: i * 0.05, depth: 1 - i / 60 })
    assert.equal(anchor?.kind, 'frame')
    assert.ok(Math.abs(anchor.x * 280 - center) < 2)
    assert.ok(Math.abs(anchor.y * 390 - 245) < 2)
  }
  for (const type of ['square', 'empty', 'icon']) assert.equal(track({ type }), null)
  assert.equal(track({ center: 2 }), null)
  assert.equal(scan({ image: frame(), anchor })?.kind, 'frame')
})

test('small QR crop at native resolution maps to the correct on-screen point', () => {
  const region = detailRegion(720, 1280, 9 / 16, null)
  const image = frame({ type: 'qr', size: 90, center: 120 })
  const loc = detectDetail({ ...region, image })
  assert.equal(loc.kind, 'qr')
  assert.ok(Math.abs(loc.x - (region.x + (region.w * 120) / 280)) < 0.01)
  assert.ok(Math.abs(loc.y - (region.y + (region.h * 245) / 390)) < 0.01)
  const tracked = detailRegion(1280, 720, 0.5, { x: 0.9, y: 0.94, size: 0.17 })
  assert.ok(Math.abs(tracked.x + tracked.w - 1) < 0.001)
  assert.ok(Math.abs(tracked.y + tracked.h - 1) < 0.001)
})

test('a printed frame wins over an adjacent QR, then tracking holds its original target', () => {
  const scan = createScanner()
  const left = frame({ center: 66, size: 82 })
  const right = frame({ type: 'qr', center: 207, size: 100 })
  const both = frame({ center: 66, size: 82 })
  for (let row = 0; row < both.height; row++) {
    const i = (row * both.width + 140) * 4
    both.data.set(right.data.subarray(i, i + 140 * 4), i)
  }
  const detail = { image: both, x: 0, y: 0, w: 1, h: 1 }
  const a = scan({ image: both, detail })
  const b = scan({ image: right, detail: { ...detail, image: right } })
  assert.equal(a.kind, 'frame')
  assert.equal(b.kind, 'qr')
  assert.equal(scan({ image: both, detail, anchor: b }).kind, 'qr')
  assert.equal(scan({ image: left, anchor: b }), null)
  assert.equal(scan({ image: right, detail: { ...detail, image: right }, anchor: a }), null)
  for (const [first, other] of [
    [a, b],
    [b, a],
    [a, { ...a, x: 0.85 }],
  ]) {
    const lock = new CardLock()
    assert.equal(lock.sample(first, 0), null)
    assert.equal(lock.sample(first, 100), first)
    for (const time of [230, 355, 500, 880, 1200, 1800, 2500]) {
      assert.equal(lock.sample(other, time, true), first)
      assert.equal(lock.anchor, first)
    }
    assert.equal(lock.sample(other, 3800, false), null)
    assert.equal(lock.sample(other, 3900, false), null)
    assert.equal(lock.sample(other, 3980, false), other)
  }
})

test('native crop recovers a small frame and rejects a distant duplicate', () => {
  const scan = createScanner()
  const image = frame({ size: 19 })
  const detail = { x: 0.18, y: 0.31, w: 0.64, h: 0.5, image: frame({ size: 50 }) }
  assert.equal(scan({ image }), null)
  const card = scan({ image, detail })
  assert.equal(card.kind, 'frame')
  assert.ok(Math.abs(card.x - 0.5) < 0.01)
  assert.ok(Math.abs(card.y - 0.625) < 0.01)
  assert.equal(scan({ image, detail, anchor: { ...card, x: 0.9 } }), null)
  assert.equal(scan({ image, detail, anchor: card }).kind, 'frame')
})

test('only hands within reach can extend the lifetime of a hidden marker', () => {
  const pose = { x: 130, y: 460, size: 200 }
  assert.equal(nearAvatar({ x: 340, y: 125 }, pose), false)
  assert.equal(nearAvatar({ x: 200, y: 370 }, pose), true)
  assert.equal(nearAvatar({ x: 130, y: 485 }, pose), true)
  assert.equal(nearAvatar({ x: 130, y: 240 }, pose), true)
  assert.equal(nearAvatar(null, pose), false)
})

// An 80 px QR centered in a 200 px frame. Interrupt the left edge without
// covering the QR itself, as a finger can during an interaction.
function printedCard(matrix, covered, center = 140) {
  const image = frame({ type: 'qr', size: 80, matrix, center })
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const edge = Math.max(Math.abs(x - center), Math.abs(y - 245))
      if (edge < 50) continue
      const blocked = covered && x < center - 53 && Math.abs(y - 245) < 27
      const lum = blocked ? 167 : edge < 100 ? 15 : 225
      image.data.set([lum, lum, lum, 255], 4 * (y * image.width + x))
    }
  }
  return image
}

test('a fast pan needs two consecutive matching prints to reacquire outside the lock', () => {
  const scan = createScanner()
  const lock = new CardLock()
  let now = 0
  function see(image) {
    const hit = scan({ image, anchor: lock.anchor })
    now += 33
    return lock.sample(hit, now, true)
  }
  const left = printedCard(cardCode, false, 112)
  const other = printedCard(code, false, 168)
  const right = printedCard(cardCode, false, 168)
  assert.equal(see(left), null)
  const original = see(left)
  assert.ok(original.confirmed)
  for (const candidate of [other, other, right, other, right]) assert.equal(see(candidate), original)
  const moved = see(right)
  assert.equal(moved.reacquired, true)
  assert.ok(Math.abs(moved.x * 280 - 168) < 2)
  assert.equal(see(right).reacquired, undefined)
})

test('the printed QR preserves the original scale when a fingertip breaks the border', () => {
  const scan = createScanner()
  const clear = printedCard(cardCode, false)
  const anchor = scan({ image: clear })
  assert.equal(anchor.kind, 'frame')
  const image = printedCard(cardCode, true)
  const detail = { image, x: 0, y: 0, w: 1, h: 1 }
  assert.equal(scan({ image, anchor }), null)
  for (const prior of [anchor, null]) {
    const target = scan({ image, detail, anchor: prior })
    assert.equal(target?.kind, 'frame')
    assert.equal(target.fromCode, true)
    assert.ok(Math.abs(target.size - anchor.size) < 0.03)
    assert.ok(Math.hypot(target.x - anchor.x, target.y - anchor.y) < 0.01)
    assert.ok(!JSON.stringify(target).includes('https'))
  }
})

test('neither a standalone copy of the card URL nor another code can impersonate this frame', () => {
  const plain = frame({ type: 'qr', size: 100, matrix: cardCode })
  const { data } = plain
  for (let i = 0; i < data.length; i += 4) if (data[i] === 152) data.fill(225, i, i + 3)
  const detect = createDetector()
  assert.equal(detect(plain).kind, 'qr')
  const other = printedCard(code, true)
  assert.equal(detect(other).kind, 'qr')
  const anchor = detect(printedCard(cardCode, false))
  assert.equal(
    createScanner()({ image: other, anchor, detail: { image: other, x: 0, y: 0, w: 1, h: 1 } }),
    null,
  )
})

test('the native detail crop keeps QR pixels sharp without shifting the detected center', () => {
  const region = detailRegion(720, 1280, 390 / 800, { x: 0.5, y: 660 / 1280, size: 0.22 })
  assert.ok(region.source.every(Number.isInteger))
  assert.equal(region.edge, region.source[2])
  assert.equal(region.edge, region.source[3])
  assert.ok(Math.abs(region.x * 624 + 48 - region.source[0]) < 1e-6)
  assert.ok(Math.abs(region.y * 1280 - region.source[1]) < 1e-6)
})

// Use the same frame-to-code ratio as the printed business card. Rotate
// both together so even a cold acquisition has to find the printed top.
function turnedCard(degrees, mask = false, { center = 140, depth = 1, size = 176 } = {}) {
  const angle = (degrees * Math.PI) / 180
  const image = frame({ type: 'qr', size: size * 0.4, matrix: cardCode, angle, center, depth })
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const u = (x - center) * Math.cos(angle) + (y - 245) * Math.sin(angle)
      const v = ((y - 245) * Math.cos(angle) - (x - center) * Math.sin(angle)) / depth
      const d = Math.max(Math.abs(u), Math.abs(v)) / size
      if (d < 0.25 && !mask) continue
      const lum = d < 0.25 ? (Math.hypot(u, v) < 29 ? 145 : 226) : d < 0.5 ? 15 : 225
      image.data.set([lum, lum, lum, 255], (y * image.width + x) * 4)
    }
  }
  return image
}

function assertPrintOrder(card, angle) {
  const {
    corners: [a, b],
  } = card
  const rad = (angle * Math.PI) / 180
  const dx = (b.x - a.x) * 280,
    dy = (b.y - a.y) * 390
  assert.ok((dx * Math.cos(rad) + dy * Math.sin(rad)) / Math.hypot(dx, dy) > 0.996, 'angle ' + angle)
}

test('a lost tracking crop can search and refocus in the same frame, but cannot confirm twice', () => {
  const scan = createScanner()
  const left = turnedCard(180, false, { center: 106 })
  const anchor = scan({ image: left, anchor: scan({ image: left }) })
  const blurred = turnedCard(180, true, { center: 174 })
  const sharp = turnedCard(180, false, { center: 174 })
  const region = (image) => ({ x: 0, y: 0, w: 1, h: 1, image })
  const reads = []
  const sample = {
    image: { width: left.width, height: left.height },
    detail: region(left),
    cropOnly: true,
    anchor,
    expand() {
      reads.push('overview')
      return blurred
    },
    focus(hit) {
      reads.push('detail')
      assert.ok(Math.abs(hit.x * left.width - 174) < 2)
      return region(sharp)
    },
  }
  assert.ok(scan(sample)?.confirmed)
  assert.deepEqual(reads, [])
  sample.detail = region(frame())
  sample.detail.image.data.fill(150)
  assert.equal(scan(sample), null)
  assert.deepEqual(reads, ['overview', 'detail'])
  const found = scan({ image: blurred, anchor, detail: region(sharp) })
  assert.ok(found?.reacquired)
  assertPrintOrder(found, 180)
})

test('a displaced blurry frame steers the crop, and only two sharp matches move the lock', () => {
  const scan = createScanner()
  const left = turnedCard(180, false, { center: 106 })
  const anchor = scan({ image: left, anchor: scan({ image: left }) })
  assert.ok(anchor.confirmed)
  const image = turnedCard(180, true, { center: 174 })
  let search
  assert.equal(
    scan({ image, anchor }, (region) => {
      search = region
    }),
    null,
  )
  assert.ok(Math.abs(search.x * 280 - 174) < 1)
  const plan = samplePlan('marker', 840, 1170, 280 / 390, anchor, true, false, search)
  assert.equal(plan.anchor, anchor)
  assert.equal(plan.cropOnly, false)
  assert.ok(plan.detail.edge > 256)
  // The same viewport at higher resolution, with the original still preferred.
  const detail = { x: 0, y: 0, w: 1, h: 1, image: turnedCard(180, false, { center: 174 }) }
  assert.equal(scan({ image, anchor, detail }), null)
  assert.ok(!scan({ image: left, anchor, detail }).reacquired)
  assert.equal(scan({ image, anchor, detail }), null)
  const found = scan({ image, anchor, detail })
  assert.ok(found.reacquired)
  assertPrintOrder(found, 180)
})

test('a foreshortened print can start tracking, but a narrow plain frame cannot', () => {
  const scan = createScanner()
  const image = turnedCard(180, false, { depth: 0.32, size: 200 })
  const first = scan({ image })
  assert.ok(first?.printed)
  const second = scan({ image, anchor: first })
  assert.ok(second?.confirmed)
  assertPrintOrder(second, 180)
  assert.equal(scan({ image: frame({ depth: 0.32, size: 200 }) }), null)
})

function blurInLowLight(image) {
  // A 19-pixel horizontal exposure ramp at half brightness.
  const { data, width } = image
  const raw = data.slice()
  for (let i = 0; i < data.length; i += 4) {
    const x = (i / 4) % width
    let sum = 0
    for (let j = -9; j <= 9; j++) sum += raw[i + 4 * Math.max(-x, Math.min(width - 1 - x, j))]
    data.fill(sum / 38, i, i + 3)
  }
  return image
}

test('extra acquisition passes reject empty borders, icons and noisy backgrounds without delaying the next print', () => {
  const scan = createScanner()
  const lock = new CardLock()
  let now = 0
  function see(image) {
    const detail = { x: 0, y: 0, w: 1, h: 1, image }
    const hit = scan({ image, detail, anchor: lock.anchor })
    now += 60
    return lock.sample(hit, now)
  }
  const noise = frame()
  let seed = 137
  for (let i = 0; i < noise.data.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    noise.data.fill(20 + (seed / 2 ** 32) * 110, i, i + 3)
  }
  for (const image of [frame({ type: 'empty' }), frame({ type: 'icon' }), frame({ center: 6 }), noise]) {
    assert.equal(see(image), null)
    assert.equal(see(image), null)
  }
  const image = turnedCard(270)
  assert.equal(see(image), null)
  assertPrintOrder(see(image), 270)
})

test('first acquisition preserves the outer scale and top under backlight, shadows and motion blur', () => {
  for (const angle of [0, 90, 180, 270]) {
    for (const mode of ['backlit', 'shadow', 'motion', 'glare']) {
      const scan = createScanner()
      const image = turnedCard(angle)
      const { data, width } = image
      if (mode === 'motion') blurInLowLight(image)
      else
        for (let i = 0; i < data.length; i += 4) {
          const x = ((i / 4) % width) - 140
          const y = Math.floor(i / 4 / width) - 245
          let value = data[i]
          if (mode === 'backlit') value = 104 + value * 0.18
          if (mode === 'shadow') value *= x > 0 ? 0.32 : 1
          if (mode === 'glare') value += 155 * Math.max(0, 1 - Math.abs(x + 0.27 * y - 50) / 22)
          data.fill(value, i, i + 3)
        }
      const detail = { x: 0, y: 0, w: 1, h: 1, image }
      const first = scan({ image, detail })
      const found = scan({ image, detail, anchor: first })
      const label = mode + ' ' + angle
      assert.ok(found?.confirmed && !found.fromCode && found.printed, label)
      assert.ok(Math.abs(found.size * width - 176) < 4, label)
      assertPrintOrder(found, angle)
    }
  }
})

test('a dim pan keeps the four edges without a readable QR, including across a direction change', () => {
  const scan = createScanner()
  const clear = turnedCard(180)
  let anchor = scan({ image: clear, anchor: scan({ image: clear }) })
  const crop = (image) =>
    scan({
      image: { width: image.width, height: image.height },
      cropOnly: true,
      anchor,
      detail: { x: 0, y: 0, w: 1, h: 1, image },
    })
  for (const center of [166, 178, 150, 116]) {
    const image = turnedCard(180, true, { center })
    blurInLowLight(image)
    anchor = crop(image)
    assert.ok(anchor?.confirmed, 'center ' + center)
    assertPrintOrder(anchor, 180)
    assert.ok(Math.abs(anchor.x * 280 - center) < 2)
  }
  const hidden = frame()
  hidden.data.fill(160)
  assert.equal(crop(hidden), null)
  assert.equal(crop(frame({ type: 'icon' })), null)
})

test('a blurred border moving beyond the edge search radius is recovered in the same crop', () => {
  const scan = createScanner()
  const full = { width: 560, height: 780 }
  const sharp = turnedCard(0, false, { center: 109 })
  const detail = { x: 0.25, y: 0.25, w: 0.5, h: 0.5, image: sharp }
  const initial = detectDetail(detail, scan({ image: sharp }))
  const anchor = scan({ image: full, anchor: initial, detail, cropOnly: true })
  assert.ok(anchor?.confirmed)
  detail.image = blurInLowLight(turnedCard(0, true, { center: 171 }))
  const next = scan({ image: full, anchor, detail, cropOnly: true })
  assert.ok(next?.confirmed)
  assert.ok(Math.abs((next.x - 0.25) * 560 - 171) < 2)
})

test('a fingertip across part of one edge needs no QR extrapolation', () => {
  const scan = createScanner()
  const clear = printedCard(cardCode, false)
  const anchor = scan({ image: clear, anchor: scan({ image: clear }) })
  const image = printedCard(cardCode, true, 158)
  const hit = scan({
    image: { width: 280, height: 390 },
    cropOnly: true,
    anchor,
    detail: { x: 0, y: 0, w: 1, h: 1, image },
  })
  assert.ok(hit?.confirmed)
  assert.ok(!hit.fromCode)
  assert.ok(Math.abs(hit.x * 280 - 158) < 1)
  assert.equal(scan({ image: printedCard(cardCode, true) }), null)
})

test('the printed top survives all four orientations and a hidden QR across quadrant boundaries', () => {
  let anchor = null
  const scan = createScanner()
  for (let deg = -180; deg <= 180; deg += 15) {
    const image = turnedCard(deg)
    const hit = scan({ image })
    assert.equal(hit?.oriented, true, 'print ' + deg)
    assertPrintOrder(hit, deg)
    anchor = scan({ image: anchor ? turnedCard(deg, true) : image, anchor })
    assertPrintOrder(anchor, deg)
  }
})

test('cropped corners map to the full viewport and a decoded QR keeps its canonical orientation', () => {
  for (const angle of [0, 90, 180, 270]) {
    const image = frame({ type: 'qr', matrix: code, size: 100, angle: (angle * Math.PI) / 180 })
    const detail = { image, x: 0.21, y: 0.13, w: 0.5, h: 0.4 }
    const recovered = detectDetail(detail)
    assert.equal(recovered.kind, 'qr')
    const full = createDetector()(image)
    assertPrintOrder(full, angle)
    full.corners.forEach((p, i) => {
      assert.ok(Math.abs(recovered.corners[i].x - (detail.x + p.x * detail.w)) < 1e-6)
      assert.ok(Math.abs(recovered.corners[i].y - (detail.y + p.y * detail.h)) < 1e-6)
    })
  }
})

test('an upside-down card waits for its top, even when approaching from an unreadable distance', () => {
  const lock = new CardLock(),
    scan = createScanner()
  function observe(image, time) {
    const next = scan({ image, anchor: lock.anchor })
    assert.ok(next?.printed)
    return lock.sample(next, time)
  }
  const blurry = turnedCard(180, true)
  const close = turnedCard(180)
  assert.equal(observe(blurry, 0), null)
  assert.equal(observe(blurry, 60), null)
  assert.equal(observe(close, 120), null)
  assertPrintOrder(observe(close, 180), 180)
  // A single inconsistent read cannot spin the character.
  assertPrintOrder(observe(turnedCard(0), 240), 180)
  assertPrintOrder(observe(close, 300), 180)
  assertPrintOrder(observe(blurry, 360), 180)
})

test('the QR can bridge a broken outline but never starts the pose from extrapolation alone', () => {
  const lock = new CardLock(),
    scan = createScanner()
  const image = printedCard(cardCode, true)
  const detail = { image, x: 0, y: 0, w: 1, h: 1 }
  for (const now of [0, 60, 120]) {
    const hit = scan({ image, anchor: lock.anchor, detail })
    assert.equal(hit.fromCode, true)
    assert.equal(lock.sample(hit, now), null)
  }
  const clear = printedCard(cardCode, false)
  for (const now of [180, 240]) {
    const hit = scan({ image: clear, anchor: lock.anchor })
    lock.sample(hit, now)
  }
  assert.ok(lock.last)
  const restored = scan({ image, anchor: lock.anchor, detail })
  assert.equal(lock.sample(restored, 300).fromCode, true)
})

test('subpixel changes of the predicted corners do not move a stationary printed edge', () => {
  const detect = createDetector(true)
  for (const angle of [0, 1.8, 37, 43, 92]) {
    const image = turnedCard(angle, false, { size: 116, depth: 0.98 })
    const { width, height } = image
    const { corners } = detect(image, false)
    const hits = [-0.42, -0.23, 0, 0.23, 0.42].map((offset) => {
      const previous = corners.map((p) => ({ x: p.x * width + offset, y: p.y * height - offset }))
      return detect(image, false, () => true, { previous, tracking: true }).corners
    })
    for (const hit of hits) {
      hit.forEach((p, i) => {
        const q = hits[0][i]
        assert.ok(Math.hypot((p.x - q.x) * width, (p.y - q.y) * height) < 0.2, 'edge drift at ' + angle)
      })
    }
  }
})
