import test from 'node:test'
import assert from 'node:assert/strict'
import { Euler, Quaternion, Vector3, PerspectiveCamera, MathUtils } from 'three'
import { cardPlacement, project, solveCard, focalPixels, fingerOnCard } from '../src/spatial.js'
import { follow } from '../src/stage.js'
import { CardMotion } from '../src/card-motion.js'

const unitSquare = [
  [-0.5, 0, -0.5],
  [0.5, 0, -0.5],
  [0.5, 0, 0.5],
  [-0.5, 0, 0.5],
]
function scene(tilt, yaw, roll = 0, w = 390, h = 800, origin = new Vector3(0.23, -0.49, -4.7)) {
  const rotation = new Quaternion().setFromEuler(
    new Euler(...[tilt, yaw, roll].map(MathUtils.degToRad), 'ZXY'),
  )
  const f = focalPixels(w, h, 720, 1280)
  const camera = new PerspectiveCamera(MathUtils.radToDeg(2 * Math.atan(h / (2 * f))), w / h, 0.01, 500)
  const point = (xyz) => {
    const p = new Vector3(...xyz).applyQuaternion(rotation).add(origin).project(camera)
    return { x: (1 + p.x) / 2, y: (1 - p.y) / 2 }
  }
  const corners = unitSquare.map(point)
  const solution = solveCard(corners, w, h, f)
  assert.ok(solution)
  const pose = cardPlacement(solution, w, h, f, 1)
  return { point, rotation, solution, origin, pose, w, h }
}

test('smoothing damps jitter and responds quickly to deliberate camera motion', () => {
  function response(shift) {
    const { pose, origin, solution, w, h } = scene(55, 0)
    const motion = new CardMotion()
    motion.sample(solution, 0)
    const start = pose.x
    origin.x += shift
    const goal = scene(55, 0, 0, w, h, origin)
    motion.sample(goal.solution, 33)
    follow(pose, cardPlacement(motion.at(33), w, h, pose.card.focal, 1), 1 / 60)
    return (pose.x - start) / (goal.pose.x - start)
  }
  assert.ok(response(0.003) < 0.25)
  assert.ok(response(0.2) > 0.6)
})

test('print axes and camera depth survive quarter turns, side/back views and a rolled phone', () => {
  for (const w of [390, 800]) {
    for (const tilt of [34, 51, 80, 90]) {
      for (const yaw of [-145, -90, -46, 0, 45, 90, 180]) {
        for (const roll of [-90, -12, 0, 90, 180]) {
          const { solution, rotation, origin, point, pose, h } = scene(
            tilt,
            yaw,
            roll,
            w,
            w === 390 ? 800 : 390,
          )
          assert.ok(solution.rotation.angleTo(rotation) < 1e-6)
          assert.ok(solution.origin.distanceTo(origin) < 1e-6)
          for (const coords of [
            [0, 0, 0],
            [0, 1, 0],
            [0.13, 0.56, 0.16],
            [-0.15, 0.45, -0.1],
          ]) {
            const expected = point(coords.map((n) => n * 1.5))
            const p = project(pose, ...coords)
            assert.ok(Math.hypot(p.x - expected.x * w, p.y - expected.y * h) < 1e-5)
          }
        }
      }
    }
  }
})
test('looking from the bottom edge shows the face, looking straight down shows the crown', () => {
  for (const tilt of [36, 90]) {
    const { pose, solution } = scene(tilt, 0, 0, 390, 800, new Vector3(0, 0, -5))
    const face = new Vector3(0, 0, 1).applyQuaternion(solution.rotation)
    const head = project(pose, 0, 1)
    assert.ok(face.y < 0)
    if (tilt === 90) {
      assert.ok(Math.abs(face.z) < 1e-6)
      assert.ok(Math.abs(head.y - pose.y) < 1e-6)
    } else {
      assert.ok(face.z > 0.8)
      assert.ok(head.y < pose.y - 0.8 * pose.size)
    }
    const finger = fingerOnCard(head.x, head.y, pose, 0)
    assert.ok(finger.y > 0.79 && finger.distance < 1e-5)
    assert.ok(Math.abs(195 - (400 * Math.sqrt(3) * finger.world.x) / finger.world.z - head.x) < 1e-5)
    assert.ok(Math.abs(400 + (400 * Math.sqrt(3) * finger.world.y) / finger.world.z - head.y) < 1e-5)
  }
})
test('cover zoom is applied once, and a degenerate or reflected detection never produces a pose', () => {
  assert.ok(Math.abs(focalPixels(400, 800, 1920, 1080) - ((800 / 1080) * 1920 * Math.sqrt(3)) / 2) < 1e-6)
  const flat = unitSquare.map(([x, , y]) => ({ x: x + 0.5, y: y + 0.5 }))
  for (const corners of [
    null,
    [],
    flat.slice().reverse(),
    [flat[0], flat[0], flat[1], flat[2]],
    flat.map((p) => ({ ...p, y: 0 })),
    flat.map((p) => ({ ...p, y: NaN })),
  ]) {
    assert.equal(solveCard(corners, 400, 400, 350), null)
  }
})

test('a reversed depth cue on a tiny extrapolated QR cannot throw the head across the card', () => {
  const w = 390,
    h = 844,
    origin = new Vector3(0, 0, -7)
  for (const tilt of [60, 62, 70, 75, 84]) {
    for (const yaw of [0, 90, 180, -135]) {
      const previous = scene(tilt, yaw, 0, w, h, origin)
      // Mirror only the depth gradient, as happens with subpixel errors
      // on the two far corners of the inner code during partial occlusion.
      const mirror = scene(180 - tilt, yaw, 0, w, h, origin)
      const f = focalPixels(w, h, 720, 1280)
      const solved = solveCard(unitSquare.map(mirror.point), w, h, f, previous.rotation)
      const head = project(cardPlacement(solved, w, h, f, 1), 0, 1)
      const expected = project(previous.pose, 0, 1)
      assert.ok(Math.hypot(head.x - expected.x, head.y - expected.y) < 0.01)
      assert.ok(previous.rotation.angleTo(solved.rotation) < 1e-6)
    }
  }
})
