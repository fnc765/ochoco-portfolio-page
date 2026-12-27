import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Euler, Group, Object3D, Quaternion, Vector3 } from 'three'
import { Pose } from '../src/pose.js'
import { choreography, dances, moves, summonDuration } from '../src/motions.js'
import { Visit, towardsHand } from '../src/visit.js'
import { cardPlacement, project } from '../src/spatial.js'
import { outfits } from '../src/stage.js'

// Use the production rig and bind transforms without creating a WebGL context.
async function rig(id) {
  const bytes = await readFile(
    new URL('../../../particleAnimation/mini-ar/models/' + id + '.glb', import.meta.url),
  )
  const g = JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)))
  const bones = new Set(g.skins[0].joints)
  const objects = g.nodes.map((n, i) => {
    const obj = new Object3D()
    obj.name = n.name
    if (n.rotation) obj.quaternion.fromArray(n.rotation)
    if (n.translation) obj.position.fromArray(n.translation)
    if (n.scale) obj.scale.fromArray(n.scale)
    if (bones.has(i)) obj.isBone = true
    if (n.mesh !== undefined) {
      obj.isSkinnedMesh = true
      const keys = g.meshes[n.mesh].extras.targetNames
      obj.morphTargetDictionary = Object.fromEntries(keys.map((k, j) => [k, j]))
      obj.morphTargetInfluences = keys.map(() => 0)
    }
    return obj
  })
  g.nodes.forEach((n, i) => n.children?.forEach((j) => objects[i].add(objects[j])))
  const scene = new Group()
  g.scenes[g.scene].nodes.forEach((i) => scene.add(objects[i]))
  const actor = new Pose(scene)
  const root = new Group()
  root.add(scene)
  return { actor, root, objects }
}

test('all 24 picker actions produce finite, distinct poses on each published rig', async () => {
  assert.equal(Object.keys(moves).length, 24)
  for (const { id } of outfits) {
    const { actor, root, objects } = await rig(id)
    const poses = new Set()
    for (const [key, { duration, sample }] of Object.entries(moves)) {
      assert.ok(sample > 0 && sample < duration)
      actor.react(key, 0)
      for (const t of [0, duration * 0.24, duration * 0.57, sample, duration]) {
        const move = choreography(key, t)
        root.rotation.y = move?.turn ?? 0
        actor.update(t, 1 / 30, null, false, 0, 0, move)
        root.updateMatrixWorld(true)
        assert.ok(
          objects.every((obj) => obj.matrixWorld.elements.every(Number.isFinite)),
          id + key,
        )
        assert.ok(actor.mesh.morphTargetInfluences.every((v) => v >= 0 && v <= 1))
        if (t === sample) {
          poses.add(
            objects
              .map((obj) =>
                obj.quaternion
                  .toArray()
                  .map((n) => n.toFixed(2))
                  .join(),
              )
              .join('/'),
          )
        }
      }
    }
    assert.equal(poses.size, 24, id)
  }
})

test('dozing closes the eyes with each nod, without doubling up with a blink', async () => {
  const { actor } = await rig('sailor')
  const { morphTargetDictionary: keys, morphTargetInfluences: values } = actor.mesh
  const weight = (key) => values[keys[key]]
  for (const id of ['doze', 'bow']) {
    // The auto-blink peaks at 3.155s. Align it with the middle of each gesture.
    const duration = moves[id].duration
    const start = 3.155 - duration / 2
    actor.react(id, start)
    for (let frame = 0; frame <= 100; frame++) {
      const age = (frame / 100) * duration
      const move = choreography(id, age)
      actor.update(start + age, 0.033, null, false, 0, 0, move)
      const total = weight('Doze') + weight('DozeClosed')
      assert.ok(Math.abs(total - (move?.weight ?? 0)) < 1e-6)
      assert.equal(weight('Expr_17_Calm'), 0)
      assert.ok(total + weight('Blink') <= 1 + 1e-6)
      if (id === 'bow') assert.equal(weight('Doze'), 0)
      if (id === 'doze' && [20, 60].includes(frame)) assert.equal(weight('DozeClosed'), 1)
      if (id === 'doze' && [40, 80].includes(frame)) assert.equal(weight('Doze'), 1)
    }
  }
})

test('the dance has three different sequences and reduced motion skips the spin and jumps', () => {
  assert.equal(dances.length, 3)
  assert.ok(choreography('twirl', 2.38).turn > 3)
  for (const action of dances) {
    for (let frame = 0; frame < 100; frame++) {
      const move = choreography(action, (moves[action].duration * frame) / 100, true)
      assert.equal(move.up, 0)
      assert.equal(move.turn, 0)
      assert.equal(move.shift, 0)
    }
  }
})
test('on a tilted card a nearby palm attracts the feet along the print and releasing returns them to center', () => {
  for (const yaw of [0, 1.1, Math.PI, -1.57]) {
    const visit = new Visit()
    const rotation = new Quaternion().setFromEuler(new Euler(0.8, yaw, 0.13, 'ZXY'))
    const origin = new Vector3(0, -0.45, -4.4)
    const pos = cardPlacement({ origin, rotation }, 390, 800, 690, 1)
    const start = project(pos, 0, 0.54)
    const palm = { x: start.x + 98, y: start.y + 24 }
    const point = towardsHand(pos, { sign: 'wave', palm }, 390, 800)
    assert.ok(point)
    assert.equal(towardsHand(pos, { sign: 'wave', palm: { x: 0, y: 0 } }, 390, 800), null)
    let arrivals = 0
    for (let i = 0; i < 105; i++) if (visit.update(i / 30, 1 / 30, pos, point, false, false)) arrivals++
    assert.equal(arrivals, 1)
    const at = visit.placement(pos, 390)
    const shift = at.card.origin.clone().sub(origin)
    assert.ok(Math.abs(shift.dot(new Vector3(0, 1, 0).applyQuaternion(rotation))) < 1e-7)
    assert.ok(shift.length() > 0.15 && shift.length() <= 0.38001)
    const end = project(at, 0, 0.54)
    assert.ok(Math.hypot(end.x - palm.x, end.y - palm.y) < Math.hypot(start.x - palm.x, start.y - palm.y))
    for (let i = 105; i < 165; i++) visit.update(i / 30, 1 / 30, pos, null, false, false)
    assert.equal(visit.offset.length(), 0)
    assert.deepEqual(visit.placement(pos, 390), pos)
  }
})

test('eyes lead the neck on all outfits and settle back towards the camera', async () => {
  for (const { id } of outfits) {
    const { actor } = await rig(id)
    const tick = (target, reduced = false) => actor.update(0, 1 / 30, target, reduced, 16, -24)
    const right = { x: 0.41, y: 0.45 }
    tick(right)
    assert.ok(actor.gaze.x > 0.45 && actor.gaze.y < -0.35)
    assert.ok(actor.look.x < right.x * 0.25)
    for (let i = 0; i < 24; i++) tick(right)
    assert.ok(actor.look.x > 0.4 && actor.gaze.x > 0.7)
    tick(null)
    assert.ok(actor.gaze.x > 0 && actor.gaze.x < 0.7)
    for (let i = 0; i < 30; i++) tick(null)
    assert.ok(actor.gaze.x < -0.4 && actor.gaze.y > 0.3)
    actor.resetGaze()
    assert.equal(actor.gaze.length(), 0)
    for (let i = 0; i < 30; i++) tick({ x: -3, y: 5 }, true)
    assert.ok(actor.gaze.x >= -0.35 && actor.gaze.y <= 0.35)
  }
})

test('only a lingering fingertip softens the face, preserving blinks and the resting expression', async () => {
  const { actor } = await rig('sailor')
  const { morphTargetDictionary: keys, morphTargetInfluences: weights } = actor.mesh
  const tip = { x: -0.14, y: 0.68 }
  const hold = (target, frames) => {
    for (let i = 0; i < frames; i++) actor.update(0, 1 / 30, target, false)
  }
  hold({ ...tip, palm: true }, 40)
  hold(tip, 7)
  assert.equal(weights[keys.Expr_13_Smile], 0)
  hold(tip, 30)
  assert.ok(weights[keys.Expr_13_Smile] > 0.95)
  actor.update(3.155, 1 / 30, tip, false)
  assert.equal(weights[keys.Blink], 1)
  assert.ok(weights[keys.Expr_13_Smile] < 0.001)
  hold(null, 40)
  assert.ok(weights[keys.Eyes_Jito] > 0.749 && weights[keys.Mouth_Fangs] > 0.999)
  assert.ok(actor.gaze.length() < 0.001)
})

test('the head follows a side glance and releases it smoothly', async () => {
  const { actor } = await rig('sailor')
  const tick = (angle) => actor.update(0, 0.05, null, false, 10, angle)
  for (let i = 0; i < 15; i++) tick(25)
  assert.ok(actor.glance > 23)
  tick(-25)
  assert.ok(actor.glance > 0)
  for (let i = 0; i < 15; i++) tick(-25)
  assert.ok(actor.glance < -23)
})

test('summoning lands on the card, notices the viewer, waves and settles on every rig', async () => {
  for (const { id } of outfits) {
    const { actor, root } = await rig(id)
    const { morphTargetDictionary: keys, morphTargetInfluences: weights } = actor.mesh
    const at = (name) => root.getObjectByName(name).getWorldPosition(new Vector3())
    actor.react('summon', 0)
    const wrist = []
    for (let frame = 0; frame <= 93; frame++) {
      const t = frame / 30
      const move = choreography('summon', t)
      actor.update(t, 1 / 30, null, false, 16, 23, move)
      assert.ok(weights.every((v) => Number.isFinite(v) && v >= 0 && v <= 1))
      if (frame === 3) assert.ok(move.summon.ring > move.summon.scale)
      if (frame === 15) {
        assert.ok(at('LeftFoot').y > 0.14)
        assert.ok(move.summon.shadow < 0.4)
        assert.equal(weights[keys.Expr_20_Squeeze], 1)
      }
      if (frame === 26) {
        assert.ok(at('Hips').y < actor.base.y - 0.02)
        for (const leg of ['LeftFoot', 'RightFoot']) assert.ok(Math.abs(at(leg).y - 0.055) < 0.001)
        assert.equal(actor.glance, 0)
        assert.equal(actor.gaze.length(), 0)
      }
      if (frame === 36) assert.equal(weights[keys.Expr_12_Oops], 1)
      if (frame === 55) {
        assert.ok(actor.glance > 21 && actor.liftHead > 14)
        assert.equal(weights[keys.Expr_13_Smile], 1)
      }
      if (frame === 67) assert.equal(weights[keys.Expr_14_WinkL], 1)
      if (frame >= 52 && frame <= 78) wrist.push(at('RightHand').x)
      if (frame === 93) {
        assert.equal(move, null)
        // The global idle blink can overlap the end of the greeting.
        assert.equal(weights[keys.Eyes_Jito], 0.75 * (1 - weights[keys.Blink]))
        assert.equal(weights[keys.Mouth_Fangs], 1)
      }
    }
    assert.ok(Math.max(...wrist) - Math.min(...wrist) > 0.04, id)
  }
})

test('reduced motion replaces the jump and sparks with a small greeting', () => {
  for (let t = 0; t < summonDuration(true); t += 0.05) {
    const move = choreography('summon', t, true)
    assert.equal(move.summon, undefined)
    assert.equal(move.up, 0)
    assert.equal(move.face, 'Expr_13_Smile')
    assert.equal(move.attention, 1)
  }
  assert.equal(choreography('summon', summonDuration(true), true), null)
})
