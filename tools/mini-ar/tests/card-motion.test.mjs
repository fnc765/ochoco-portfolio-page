import test from 'node:test'
import assert from 'node:assert/strict'
import { Quaternion, Vector3, MathUtils } from 'three'
import { CardMotion } from '../src/card-motion.js'
import { cardPlacement } from '../src/spatial.js'
import { follow } from '../src/stage.js'

function pose(x, yaw = 0) {
  return {
    origin: new Vector3(x, -0.5, -5),
    rotation: new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), MathUtils.degToRad(yaw)),
  }
}

test('a steady pan and turn stay smooth at 60 Hz with uneven camera and delivery times', () => {
  for (const [hz, latency] of [
    [15, 13],
    [24, 13],
    [30, 13],
    [24, 28],
    [30, 28],
  ]) {
    const motion = new CardMotion()
    // 140 CSS pixels per marker edge. Travel 2.5 px and turn 0.75° per paint.
    const source = (t) => pose(((t - 1000) * 0.15) / 140, t * 0.045)
    let next = 0,
      n = 0,
      shown,
      count = 0,
      panError = 0,
      turnError = 0,
      delay = 0
    for (let frame = 0; frame <= 108; frame++) {
      const now = (frame * 1000) / 60
      while (next + latency + 8 * Math.sin(n * 7) <= now) {
        motion.sample(source(next), next)
        n++
        next = (n * 1000) / hz + Math.sin(n * 3.71) * Math.min(8, 200 / hz)
      }
      if (!motion.latest) continue
      const goal = cardPlacement(motion.at(now), 400, 800, 700, 1)
      if (!shown) shown = goal
      const x = shown.x
      const rotation = shown.card.rotation.clone()
      follow(shown, goal, 1 / 60)
      if (frame < 30) continue
      count++
      panError += (shown.x - x - 2.5) ** 2
      turnError += (MathUtils.radToDeg(rotation.angleTo(shown.card.rotation)) - 0.75) ** 2
      delay += Math.abs(200 + (now - 1000) * 0.15 - shown.x) / 0.15
    }
    assert.ok(Math.sqrt(panError / count) < 0.8, 'uneven horizontal steps at ' + hz)
    assert.ok(Math.sqrt(turnError / count) < 0.14, 'uneven turn at ' + hz)
    assert.ok(delay / count < 55, 'excessive pan delay at ' + hz)
  }
})

test('prediction uses the short turn across 180°, stays bounded and never changes observations', () => {
  const motion = new CardMotion()
  motion.sample(pose(0, 169), 0)
  motion.sample(pose(0.3, 177), 40)
  const raw = pose(0.6, -175)
  motion.sample(raw, 80)
  const between = motion.at(82)
  assert.ok(between.origin.x > 0.3 && between.origin.x < 0.6)
  const next = motion.at(132)
  assert.ok(next.origin.x > 0.6 && next.origin.x <= 0.72)
  assert.ok(next.rotation.angleTo(raw.rotation) <= 0.080001)
  assert.ok(next.rotation.angleTo(pose(0, -170).rotation) < 0.01)
  assert.deepEqual(raw, pose(0.6, -175))
  assert.equal(motion.at(300), motion.latest)
})

test('stops, reversals, tiny jitter and unreliable readings cancel extrapolation', () => {
  for (const step of [0, -0.05, 0.002]) {
    const motion = new CardMotion()
    motion.sample(pose(0, 0), 0)
    motion.sample(pose(0.1, 10), 33)
    motion.sample(pose(0.1 + step, 10 + step * 100), 66)
    const next = motion.at(100)
    assert.ok(next.origin.distanceTo(motion.latest.origin) < 1e-8)
    assert.ok(next.rotation.angleTo(motion.latest.rotation) < 1e-6)
  }
  for (const reason of ['miss', 'qr', 'late', 'duplicate']) {
    const motion = new CardMotion()
    for (let i = 0; i < 3; i++) motion.sample(pose(i * 0.05, i * 4), i * 33)
    assert.ok(motion.at(94).origin.x > 0.1)
    const time = reason === 'late' ? 350 : reason === 'duplicate' ? 66 : 99
    if (reason === 'miss') motion.hold()
    else motion.sample(pose(0.15, 12), time, reason !== 'qr')
    assert.equal(motion.at(time + 20), motion.latest)
    motion.sample(pose(0.2, 16), time + 33)
    assert.equal(motion.at(time + 55), motion.latest)
  }
})
