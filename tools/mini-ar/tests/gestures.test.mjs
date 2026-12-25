import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { gesture, SignLatch } from '../src/gestures.js'

function hand(fingers, w, h) {
  const points = Array.from({ length: 21 }, () => ({ x: 0, y: 0 }))
  const point = (i, x, y) => {
    points[i] = { x: (120 + x) / w, y: (230 - y) / h }
  }
  point(0, 0, 0)
  point(3, 4, 70)
  point(4, 6, 84)
  ;[8, 12, 16, 20].forEach((i, k) => {
    const x = (k - 1.5) * 30
    point(i - 3, x, 80)
    point(i - 2, x, 106)
    point(i, x * 1.4, k < fingers ? 165 : 78)
  })
  return points
}

test('finger positions classify a fist, point, V and open hand in both orientations', () => {
  for (const [width, height] of [
    [288, 512],
    [512, 288],
  ]) {
    const up = hand(0, width, height)
    up[3].y = 100 / height
    up[4].y = 65 / height
    assert.equal(gesture(up, width, height), 'jump')
    for (const [n, sign] of [
      [0, 'idle'],
      [1, 'point'],
      [2, 'peace'],
      [4, 'wave'],
    ]) {
      assert.equal(gesture(hand(n, width, height), width, height), sign)
    }
  }
})

test('hold a pose without repeating, confirm new signs and clear on hand loss', () => {
  const latch = new SignLatch()
  assert.equal(latch.sample('wave', 1), null)
  assert.equal(latch.sample('wave', 100), 'wave')
  assert.equal(latch.sample('wave', 450), null)
  assert.equal(latch.sample('wave', 2500), null)
  assert.equal(latch.sample('wave', 2590), 'wave')
  assert.equal(latch.sample('peace', 2800), null)
  latch.reset()
  assert.equal(latch.sample('peace', 2900), null)
  assert.equal(latch.sample('peace', 3030), 'peace')
  for (const sign of ['idle', 'point']) {
    assert.equal(latch.sample(sign, 3110), null)
    assert.equal(latch.sample(sign, 3210), null)
  }
})
