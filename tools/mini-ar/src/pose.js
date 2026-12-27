import { reachFor, placeFoot } from './reach.js'
import { Euler, Quaternion, Vector2, Vector3, MathUtils } from 'three'

const rad = MathUtils.degToRad
const clamp = MathUtils.clamp
const sin = Math.sin
const ease = (x) => x * x * (3 - 2 * x)
const pulse = (t, start, length) => sin(Math.PI * clamp((t - start) / length, 0, 1))

// Angles below are in avatar space. A Blender bone's local Y points along
// the limb, so conjugate rotations by the rest orientation of its parent.
function joint(bone) {
  const bind = bone.quaternion.clone()
  const parent = bone.parent.getWorldQuaternion(new Quaternion())
  const inverse = parent.clone().invert()
  const angles = new Euler()
  return (x, y, z) => {
    angles.set(rad(x), rad(y), rad(z), 'YXZ')
    bone.quaternion.setFromEuler(angles).premultiply(inverse).multiply(parent).multiply(bind)
  }
}

export class Pose {
  constructor(scene) {
    this.scene = scene
    scene.updateMatrixWorld(true)
    this.skeleton = {}
    scene.traverse((child) => {
      if (child.isSkinnedMesh) this.mesh = child
      if (child.isBone) this.skeleton[child.name] = joint(child)
    })
    this.hips = scene.getObjectByName('Hips')
    this.base = this.hips.position.clone()
    this.feet = {}
    for (const name of ['Left', 'Right'])
      this.feet[name] = scene.getObjectByName(name + 'Foot').getWorldQuaternion(new Quaternion())
    this.action = ''
    this.start = -10
    this.side = 1
    this.aim = new Vector3()
    this.look = new Vector3()
    this.gaze = new Vector2()
    this.resetGaze()
    this.spawn = -10
  }

  resetGaze() {
    this.look.set(0, 0.7, 0)
    this.gaze.set(0, 0)
    this.glance = this.liftHead = this.closeTime = this.shy = 0
  }

  get nearCheek() {
    return this.closeTime > 0.33
  }

  react(action, time, side = 1) {
    this.action = action
    this.start = time
    this.side = side
  }

  update(t, dt, target, reduced, eyeLift = 0, eyeTurn = 0, move = null, visit = null, yaw = 0) {
    const blend = move?.weight ?? 0
    const add = (key) => (blend ? move[key] * blend : 0)
    const stride = visit?.stride * (reduced ? 0 : 1) || 0,
      gait = visit?.gait ?? 0
    const cameraWeight = move?.attention ?? 1 - blend * 0.88
    this.glance = MathUtils.lerp(this.glance, eyeTurn * cameraWeight, 1 - Math.exp(-dt * 7))
    this.liftHead = MathUtils.lerp(this.liftHead, eyeLift * cameraWeight, 1 - Math.exp(-dt * 7))
    const liftHead = this.liftHead
    const b = this.skeleton
    const age = t - this.start
    const env = pulse(age, 0, 1.5)
    const peace = this.action === 'peace' ? Math.min(1, env * 2) : 0
    const wave = this.action === 'wave' ? env : 0
    const pet = this.action === 'pet' ? env : 0
    const hop = this.action === 'jump' ? pulse(age, 0.13, 0.66) : 0
    const crouch = this.action === 'jump' ? pulse(age, 0, 0.22) + pulse(age, 0.72, 0.26) : 0
    const poke = this.action === 'poke' ? pulse(age, 0, 0.82) : 0
    const wink = this.action === 'wink' ? pulse(age, 0.04, 1.18) : 0
    const appear = reduced ? 0 : pulse(t - this.spawn, 0, 0.65)
    const motion = reduced ? 0.23 : 1
    const bob = sin(t * 3.05) * (reduced ? 0 : 1)
    const sway = sin(t * 1.7) * (reduced ? 0 : 1)
    const side = this.side
    // Units are fractions of the avatar height, measured from its feet.
    this.aim.set(
      clamp(target?.x ?? 0, -0.7, 0.7),
      clamp(target?.y ?? 0.7, 0.2, 1.2),
      target ? cameraWeight : 0,
    )
    this.look.lerp(this.aim, 1 - Math.exp(-dt * 6.5))
    const { x, y, z: focus } = this.look
    // The pupils lead the neck, then relax as the head catches up.
    const turn = focus * clamp(x * 43, -24, 24) + this.glance * (1 - focus)
    const pitch = liftHead * (1 - 0.6 * focus) + focus * clamp((y - 0.7) * 26, -11, 12)
    const gaze = (value, head) =>
      clamp(clamp(value, -1, 1) * cameraWeight - head * 0.26, -1, 1) * (reduced ? 0.35 : 1)
    const speed = target ? 23 : 8
    this.gaze.x = MathUtils.damp(
      this.gaze.x,
      gaze(target ? target.x / 0.36 : eyeTurn / 32, turn / 24),
      speed,
      dt,
    )
    this.gaze.y = MathUtils.damp(
      this.gaze.y,
      gaze(target ? (target.y - 0.7) / 0.31 : eyeLift / 26, pitch / 21),
      speed,
      dt,
    )
    const close = target && !target.palm && Math.hypot(target.x, target.y - 0.7) < 0.19
    this.closeTime = close ? this.closeTime + dt : 0
    this.shy = MathUtils.damp(this.shy, this.nearCheek ? 1 : 0, 6, dt)
    const shy = this.shy * (1 - blend) * motion
    const lean = clamp(x * 10, -7, 7) * focus + poke * side * 5
    const lift = 0.125 * hop + 0.052 * appear - 0.013 * crouch
    this.hips.position.copy(this.base)
    this.hips.position.y += lift * motion + add('up') + stride * (0.01 * Math.abs(sin(gait)) - 0.017)
    this.hips.position.x += add('shift') + 0.011 * stride * sin(gait)
    b.Spine(
      -3 * pet + 4 * crouch + add('bend') * 0.62 + stride * 6,
      3 * sway + 7 * side * poke + add('twist') * 0.6,
      -lean * 0.45 + sway * 1.6 + add('lean') * 0.55,
    )
    b.Chest(
      -1.2 * bob - hop * 4 + add('bend') * 0.38,
      -4 * wave + add('twist') * 0.4,
      -lean * 0.2 + add('lean') * 0.45,
    )
    b.Head(
      2 + add('pitch') - stride * 6 - pitch + 1.8 * bob + pet * 8 + shy * 6 - 7 * wink,
      sway * 4 + turn + add('yaw'),
      add('roll') +
        sway * 3 +
        12 * wave +
        11 * wink -
        10 * peace -
        9 * poke * side +
        pet * sin(age * 8) * 8 +
        shy * 10,
    )
    for (const [name, label, sign] of [
      ['Left', 'L', 1],
      ['Right', 'R', -1],
    ]) {
      const limb = move?.arms(sign, side)
      const part = (key) => (limb?.[key] ?? 0) * blend
      const step = sign * sin(gait) * stride

      const reach = sign === side ? poke : 0
      const hello = sign === -1 ? wave : 0
      // Extend the nearer arm and bounce the mitten against the fingertip.
      const aim = clamp((Math.atan2(y - 0.55, Math.max(0.12, Math.abs(x))) * 180) / Math.PI, -32, 53)
      const extend = reach * (1 - 0.2 * sin(12 * age) ** 2)
      const elbow =
        (54 + 22 * sin(17 * age)) * hello + 8 * reach + 78 * peace + hop * (sign > 0 ? 32 : 16) + 34 * pet
      const arm =
        -57 +
        bob * 2 +
        12 * pet +
        (sign > 0 ? 64 : 45) * hop +
        28 * wink +
        19 * appear +
        (57 + 6 * sin(17 * age)) * hello +
        (54 + aim) * extend +
        (53 + 5 * sin(13 * age)) * peace
      b[name + 'UpperArm'](
        -2,
        -sign * (9 + 16 * reach + 18 * pet + 20 * peace + part('forward') - 29 * step),
        sign * (arm + part('arm') + stride * 14),
      )
      b[name + 'LowerArm'](0, -sign * (5 + 15 * reach), sign * (elbow + part('elbow') + stride * 22))
      b[name + 'Hand'](0, 0, sign * hello * 12 * sin(18 * age))
      b[name + 'UpperLeg'](8 * crouch + 10 * hop + part('thigh'), 0, sign * (7 + hop * 6 + part('kick')))
      b[name + 'LowerLeg'](-15 * crouch + (sign > 0 ? 24 : 6) * hop + part('knee'), 0, 0)
      b[name + 'Foot'](7 * crouch - 0.5 * (part('thigh') + part('knee')), 0, -sign * 7)
      if (stride > 0.012) placeFoot(this.scene, name, visit.foot(sign, yaw), this.feet[name], stride)
      else if (limb?.foot && blend > 0 && !reduced)
        placeFoot(this.scene, name, new Vector3(...limb.foot), this.feet[name], blend)
      if (limb?.hand && blend > 0) {
        const goal = this.action === 'five' && target?.palm ? target : { local: limb.hand }
        reachFor(this.scene, goal, sign, blend)
      }
      for (let n = 1; n <= 4; n++) {
        b['Locks_' + label + n](
          2 * sin(t * 2 - n * 0.7) * motion,
          0,
          sign * (1.8 * sin(t * 3 - n * 0.5) * motion + 4 * hop + 2 * appear + stride * 3 + blend * 2) -
            sway -
            add('roll') * 0.16 -
            add('tail') * 0.13 * sin(t * 5 - n * 0.42),
        )
      }
    }
    if (target && poke > 0.001) {
      const contact = ease(Math.min(1, poke * 1.4)) * (1 - 0.12 * sin(age * 13) ** 2)
      reachFor(this.scene, target, side, contact)
    }
    b.Tail1(4 * bob, add('tail') + stride * 13 * sin(gait) + 8 * sway + wave * 13 * sin(t * 17), 0)
    b.Tail2(0, 11 * sin(t * 2.3) * motion, 0)
    const smile = Math.min(1, (pet + wave + hop + appear) * 1.9)
    const blink = pulse((t + 0.5) % 3.56, 0, 0.19)
    const weight = ease(Math.min(1, (smile + wink + poke + peace) * 1.9))
    const keys = this.mesh.morphTargetDictionary
    const values = this.mesh.morphTargetInfluences
    values.fill(0)
    if (weight > 0) {
      const expression =
        pet > 0.01
          ? 'Expr_17_Calm'
          : hop > 0.01
            ? 'Expr_20_Squeeze'
            : smile > 0.01
              ? 'Expr_13_Smile'
              : wink > 0.01 || peace > 0.01
                ? 'Expr_14_WinkL'
                : 'Expr_12_Oops'
      values[keys[expression]] = weight * (1 - blend)
    }
    if (move) {
      // Both endpoints include the lids. Crossfade them instead of applying
      // an automatic blink to a face whose eyes are already closed.
      values[keys[move.face]] += blend * (1 - move.mix)
      if (move.mix) values[keys[move.nextFace]] += blend * move.mix
    }
    const rest = (1 - weight) * (1 - blend)
    values[keys.Blink] = blink * rest
    const blush = rest * (1 - blink) * ease(this.shy)
    values[keys.Expr_13_Smile] += blush
    values[keys.Eyes_Jito] = 0.75 * (rest * (1 - blink) - blush)
    values[keys.Mouth_Fangs] = rest - blush
  }
}
