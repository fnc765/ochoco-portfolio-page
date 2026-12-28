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

test('feet and turn stay on the displayed video frame with irregular delivery and 60 Hz rendering', () => {
  for (const [hz, latency] of [
    [15, 13],
    [24, 13],
    [30, 13],
    [24, 28],
    [30, 28],
    [15, 45],
  ]) {
    const motion = new CardMotion()
    const source = (t) => pose(((t - 1000) * 0.15) / 140, t * 0.045)
    const cameraTime = (i) => (i * 1000) / hz + Math.sin(i * 3.71) * Math.min(8, 200 / hz)
    let camera = 0,
      result = 0,
      shown,
      previousX = -Infinity
    for (let frame = 0; frame <= 120; frame++) {
      const now = (frame * 1000) / 60
      while (cameraTime(camera + 1) <= now) camera++
      while (cameraTime(result) + latency + 8 * Math.sin(result * 7) <= now) {
        const time = cameraTime(result++)
        motion.sample(source(time), time)
      }
      if (!motion.latest) continue
      // A 15/30 Hz camera can repeat pixels for 4/2 paints. The pose must
      // not slide on that image, even as worker results arrive mid-frame.
      const video = cameraTime(camera)
      const goal = cardPlacement(motion.at(video), 400, 800, 700, 1)
      if (!shown) shown = goal
      follow(shown, goal, 1 / 60)
      if (frame < 30) continue
      const actual = source(video)
      assert.ok(Math.abs(shown.x - 200 - actual.origin.x * 140) < 0.5, 'pan lag at ' + hz)
      assert.ok(shown.x >= previousX - 0.01, 'backward step at ' + hz)
      assert.ok(MathUtils.radToDeg(actual.rotation.angleTo(shown.card.rotation)) < 0.2, 'turn lag at ' + hz)
      previousX = shown.x
    }
  }
})

test('lateral tracking is independent of noisy depth, and a missed scan freezes the drawn pose', () => {
  const motion = new CardMotion()
  for (let i = 0; i <= 8; i++) {
    const p = pose(i * 0.03)
    p.origin.multiplyScalar(1 + (i % 2 ? 0.008 : -0.008))
    motion.sample(p, i * 33)
  }
  const at = (t) => cardPlacement(motion.at(t), 400, 800, 700, 1)
  const drawn = at(297)
  assert.ok(Math.abs(drawn.x - (200 + 9 * 0.03 * 140)) < 0.25)
  motion.hold(297)
  assert.deepEqual(at(550), drawn)
  motion.sample(pose(-1), 580)
  assert.equal(motion.at(590), motion.latest)
})

test('prediction uses the short turn across 180°, stays bounded and never changes observations', () => {
  const motion = new CardMotion()
  motion.sample(pose(0, 169), 0)
  motion.sample(pose(0.3, 177), 40)
  const raw = pose(0.6, -175)
  motion.sample(raw, 80)
  assert.ok(Math.abs(motion.at(80).origin.x - 0.6) < 1e-8)
  const next = motion.at(132)
  assert.ok(next.origin.x > 0.6 && next.origin.x <= 0.85 + 1e-8)
  assert.ok(next.rotation.angleTo(raw.rotation) <= 0.080001)
  assert.ok(next.rotation.angleTo(pose(0, -170).rotation) < 0.01)
  assert.deepEqual(raw, pose(0.6, -175))
  assert.deepEqual(motion.at(300), motion.at(180))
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
    if (reason === 'miss' || reason === 'qr') assert.equal(motion.at(time + 55), motion.latest)
    else assert.ok(motion.at(time + 55).origin.x > 0.2)
  }
})

test('QR fallback smooths repeated readings without predicting or changing the raw tilt reference', () => {
  const motion = new CardMotion()
  motion.sample(pose(0), 0, false)
  motion.sample(pose(0.05, 2), 100, false)
  const shown = motion.at(100)
  assert.ok(shown.origin.x > 0 && shown.origin.x < 0.05)
  assert.deepEqual(motion.at(200), shown)
  assert.equal(motion.latest.origin.x, 0.05)
  motion.sample(pose(0.12, 4), 160)
  assert.equal(motion.at(210), motion.latest)
})

test('a near-overhead view damps uncertain tilt but still follows deliberate roll', () => {
  const motion = new CardMotion()
  for (const axis of [new Vector3(0, 1, 0), new Vector3(0, 0, 1)]) {
    motion.hold()
    motion.sample(pose(0), 0)
    motion.sample(
      { ...pose(0), tiltConfidence: 0, rotation: new Quaternion().setFromAxisAngle(axis, 0.06) },
      33,
    )
    const angle = motion.at(33).rotation.angleTo(new Quaternion())
    if (axis.z) assert.ok(angle > 0.055)
    else assert.ok(angle < 0.015)
  }
})

test('repeated side-to-side swings stay aligned through both turnarounds', () => {
  // 30 Hz video, 60 Hz display, one camera frame of detection latency.
  // At the middle of a swing the card travels at about 300 CSS px/s.
  const x = (frame) => 60 * Math.sin((2 * Math.PI * 0.8 * frame) / 30)
  const motion = new CardMotion()
  let shown,
    squaredError = 0,
    count = 0
  for (let frame = 0; frame < 150; frame++) {
    motion.sample(pose(x(frame) / 140), (frame * 1000) / 30)
    for (const current of [frame, frame + 1]) {
      const goal = cardPlacement(motion.at((current * 1000) / 30), 400, 800, 700, 1)
      if (!shown) shown = goal
      follow(shown, goal, 1 / 60)
      if (frame < 10) continue
      const error = shown.x - 200 - x(current)
      assert.ok(Math.abs(error) < 4)
      squaredError += error ** 2
      count++
    }
  }
  assert.ok(Math.sqrt(squaredError / count) < 2)
})

test('a fast pan with changing speed forecasts both axes without oscillating at turnarounds', () => {
  // 60 CSS px radius, 30 fps, one camera frame of worker latency.
  const motion = new CardMotion()
  const path = (n) => {
    const t = (n * 2 * Math.PI * 1.38) / 30
    return pose(0.43 * Math.sin(t)).origin.add(new Vector3(0, 0.27 * Math.cos(t), 0))
  }
  const errors = []
  for (let i = 0; i < 180; i++) {
    motion.sample({ origin: path(i), rotation: new Quaternion() }, (i * 1000) / 30)
    if (i < 6) continue
    const next = motion.at(((i + 1) * 1000) / 30)
    errors.push(140 * next.origin.distanceTo(path(i + 1)))
  }
  const rms = Math.sqrt(errors.reduce((s, error) => s + error ** 2, 0) / errors.length)
  assert.ok(rms < 2.5, 'pan error ' + rms)
})

test('a phone turning around its lens keeps the head aligned even with uncertain card tilt', () => {
  const motion = new CardMotion()
  const vertical = new Vector3(0, 1, 0)
  const card = (i) => {
    const rotation = new Quaternion().setFromAxisAngle(vertical, (i - 20) * 0.009)
    return { origin: new Vector3(0, 0, -6).applyQuaternion(rotation), rotation, tiltConfidence: 0 }
  }
  for (let i = 0; i < 40; i++) {
    motion.sample(card(i), i * 33)
    if (i < 4) continue
    const predicted = motion.at((i + 1) * 33)
    assert.ok(predicted.rotation.angleTo(card(i + 1).rotation) < 0.001)
  }
})
