import { Quaternion, Vector3 } from 'three'

// Project the fingertip onto a plane just in front of the character. The
// elbow bends outward and down. A far target never stretches either bone.
export function solveReach(start, target, side, upper, lower, pole) {
  const axis = target.clone().sub(start)
  const distance = Math.max(Math.abs(upper - lower) + 0.0001, Math.min(upper + lower - 0.0001, axis.length()))
  if (axis.lengthSq() < 1e-9) axis.set(0, 0, 1)
  axis.normalize()
  const along = (upper * upper - lower * lower + distance * distance) / (2 * distance)
  const bend = pole ?? new Vector3(side * 0.8, -1, 0.2)
  bend.addScaledVector(axis, -bend.dot(axis))
  if (bend.lengthSq() < 1e-8) bend.crossVectors(axis, new Vector3(0, 0, 1))
  const elbow = start
    .clone()
    .addScaledVector(axis, along)
    .addScaledVector(bend.normalize(), Math.sqrt(Math.max(0, upper * upper - along * along)))
  const end = start.clone().addScaledVector(axis, distance)
  return { elbow, end }
}

function pointAt(bone, child, to, amount) {
  const origin = bone.getWorldPosition(new Vector3())
  const from = child.getWorldPosition(new Vector3()).sub(origin).normalize()
  const delta = new Quaternion().setFromUnitVectors(from, to.clone().sub(origin).normalize())
  const basis = bone.parent.getWorldQuaternion(new Quaternion())
  const local = basis.clone().invert().multiply(delta).multiply(basis).multiply(bone.quaternion)
  bone.quaternion.slerp(local, amount)
}

export function reachFor(scene, finger, side, amount) {
  const name = side > 0 ? 'Left' : 'Right'
  const arm = scene.getObjectByName(name + 'UpperArm')
  const forearm = scene.getObjectByName(name + 'LowerArm')
  const hand = scene.getObjectByName(name + 'Hand')
  const root = scene.parent
  // Solve in the rig's coordinates, so the elbow still points outward
  // after turning the card or spinning the character.
  const start = root.worldToLocal(arm.getWorldPosition(new Vector3()))
  const target = finger.local
    ? new Vector3(...finger.local)
    : root.worldToLocal(
        finger.world?.clone() ??
          root.position.clone().addScaledVector(new Vector3(finger.sx, finger.sy, 0.138), root.scale.x),
      )
  const { elbow, end } = solveReach(
    start,
    target,
    side,
    forearm.position.length(),
    hand.position.length() + 0.029,
  )
  pointAt(arm, forearm, root.localToWorld(elbow), amount)
  pointAt(forearm, hand, root.localToWorld(end), amount)
}

// Solve hip -> knee -> ankle in avatar space. Counter-rotate the foot
// after solving the leg so that the sole lies flat during the stance.
export function placeFoot(scene, name, target, rest, weight) {
  const root = scene.parent
  const thigh = scene.getObjectByName(name + 'UpperLeg')
  const shin = scene.getObjectByName(name + 'LowerLeg')
  const ankle = scene.getObjectByName(name + 'Foot')
  const start = root.worldToLocal(thigh.getWorldPosition(new Vector3()))
  const { elbow, end } = solveReach(
    start,
    target,
    0,
    shin.position.length(),
    ankle.position.length(),
    new Vector3(0, 0, 1),
  )
  pointAt(thigh, shin, root.localToWorld(elbow), weight)
  pointAt(shin, ankle, root.localToWorld(end), weight)
  const foot = shin
    .getWorldQuaternion(new Quaternion())
    .invert()
    .multiply(root.getWorldQuaternion(new Quaternion()))
    .multiply(rest)
  ankle.quaternion.slerp(foot, weight)
}
