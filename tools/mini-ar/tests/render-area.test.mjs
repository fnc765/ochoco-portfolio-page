import test from 'node:test'
import assert from 'node:assert/strict'
import { Box3, Object3D, PerspectiveCamera, Vector3 } from 'three'
import { PreviewQuality, renderArea, RenderClock } from '../src/render-area.js'

const card = (x) => ({
  size: 0.45,
  corners: [0, 1, 2, 3].map((i) => ({ x: x + (i === 1 || i === 2 ? 0.45 : 0), y: i < 2 ? 0.4 : 0.6 })),
})

test('a 30 Hz phone keeps native pixels even during motion and one slow startup sample', () => {
  const q = new PreviewQuality(412, 768, 2.625)
  q.sample(9)
  for (let i = 0; i < 10; i++) {
    q.sample(30)
    q.track(card(i % 2 ? 0.1 : 0.22), i * 100)
    assert.equal(q.ratio(i * 100), 2.625)
  }
})

test('only deliberate motion gets the lowest density, with a delay before returning to a sharp still', () => {
  const q = new PreviewQuality(412, 768, 2.625)
  q.sample(13)
  q.sample(14)
  q.track(card(0.2), 0)
  q.track(card(0.203), 55)
  assert.equal(q.ratio(60), 2)
  q.track(card(0.28), 70)
  assert.equal(q.ratio(150), 1)
  q.track(card(0.281), 500)
  assert.equal(q.ratio(650), 1)
  assert.equal(q.ratio(900), 2)
  assert.equal(q.photo, 2.625)
  for (let i = 0; i < 12; i++) q.sample(57)
  assert.equal(q.ratio(1000), 2.625)
})

test('a cropped canvas stays put through small movements and follows a subject to either screen edge', () => {
  const camera = new PerspectiveCamera(58, 0.5, 0.01, 100)
  const object = new Object3D()
  const box = new Box3(new Vector3(-0.3, 0, -0.2), new Vector3(0.3, 1, 0.2))
  function position(x, previous) {
    object.position.set(x, -0.7, -4)
    object.updateMatrixWorld()
    return renderArea(camera, [{ object, box }], 1080, 2160, previous)
  }
  let area = position(0)
  assert.ok(area.width * area.height < 1080 * 2160 * 0.5)
  assert.deepEqual(position(0.005, area), area)
  position(0)
  const big = { x: 0, y: 0, width: 1080, height: 2160 }
  // A brief pan into a corner must not reallocate the underlying canvas.
  assert.deepEqual(renderArea(camera, [{ object, box }], 1080, 2160, big, false), big)
  assert.deepEqual(renderArea(camera, [{ object, box }], 1080, 2160, big, true), area)
  for (const x of [-1, -0.7, 0.3, 1, 2, -2]) {
    area = position(x, area)
    assert.ok(area.x >= 0 && area.y >= 0 && area.width > 0 && area.height > 0)
    assert.ok(area.x + area.width <= 1080 && area.y + area.height <= 2160)
    for (const u of [-0.3, 0.3]) {
      const point = new Vector3(u, 1, 0.2).applyMatrix4(object.matrixWorld).project(camera)
      const px = (1 + point.x) * 540
      if (px >= 0 && px < 1080) assert.ok(px >= area.x && px < area.x + area.width)
    }
  }
})

test('new video gets the first available refresh without rendering every 90/120 Hz tick', () => {
  for (const display of [60, 90, 120]) {
    for (const camera of [24, 30, 60]) {
      for (const offset of [0, 0.25, 0.5, 0.75]) {
        const clock = new RenderClock()
        let last,
          count = 0,
          drawn = 0
        for (let i = 0; i < display * 5; i++) {
          const t = (1000 * i) / display
          const video = Math.floor((i * camera) / display + offset)
          const paint = clock.due(t, true, video)
          if (video !== last) assert.ok(paint, [display, camera, offset, i].join('/'))
          if (paint) {
            assert.ok(t - drawn < 26)
            drawn = t
            count++
          }
          last = video
        }
        assert.ok(count >= 299 && count <= 304, 'draw count ' + count)
      }
    }
  }
})

test('reduced motion and camera-free preview stay at 30 Hz', () => {
  const clock = new RenderClock()
  let count = 0
  for (let i = 0; i < 600; i++) if (clock.due((i * 1000) / 120, false, i)) count++
  assert.equal(count, 150)
})
