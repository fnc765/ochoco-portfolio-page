import { MathUtils, Vector2, Vector3 } from 'three'
import { project } from './spatial.js'

// Convert the screen-space attraction into the two axes of the *paper*.
// Use the projected gradient, never an inverse at grazing angles.
function direction(pose, point) {
  const center = project(pose, 0, 0.54)
  const dx = (point.x - center.x) / pose.size,
    dy = (point.y - center.y) / pose.size
  const distance = Math.hypot(dx, dy)
  if (!pose.card) return new Vector2(dx, Math.max(0.09, dy * 0.6)).clampLength(0, 0.235)
  const along = (x, z) => {
    const p = project(pose, x, 0.54, z)
    return (dx * (p.x - center.x) + dy * (p.y - center.y)) / (pose.size * 0.1)
  }
  const v = new Vector2(along(0.1, 0), along(0, 0.1))
  if (v.length() < 0.055) v.set(0, 1)
  return v.setLength(MathUtils.clamp(0.68 * distance, 0.1, 0.25))
}

export function towardsHand(pose, tip, w, h) {
  if (!tip || !pose.size || !['point', 'wave', 'idle'].includes(tip.sign)) return null
  const point = tip.sign === 'point' ? tip : tip.palm
  if (!point) return null
  const chest = project(pose, 0, 0.58)
  const dist = Math.hypot(point.x - chest.x, point.y - chest.y)
  const reach = Math.min(0.86 * pose.size, 0.58 * Math.min(w, h))
  if (dist > reach || (tip.sign === 'point' && dist < 0.26 * pose.size)) return null
  return point
}

export class Visit {
  constructor() {
    this.reset()
  }
  reset() {
    this.offset = new Vector2()
    this.goal = new Vector2()
    this.direction = new Vector2(0, 1)
    this.gait = 0
    this.stride = 0
    this.heading = 0
    this.last = -Infinity
    this.since = null
    this.greeted = false
  }

  update(t, dt, pose, point, requested, reduced) {
    if (point || requested) {
      if (this.since === null) this.since = t
      this.last = t
      if (requested || t - this.since > 0.16) {
        const next = point ? direction(pose, point) : new Vector2(0.082, 0.21)
        const limit = pose.card ? Math.min(0.25, 0.38 / pose.card.height) : 0.23
        this.goal.copy(next).clampLength(0, limit * (reduced ? 0.35 : 1))
      }
    } else if (t - this.last > 0.32) {
      this.since = null
      this.greeted = false
      this.goal.set(0, 0)
    }
    const delta = this.goal.clone().sub(this.offset)
    const speed = reduced ? 0.23 : 0.52
    const distance = Math.min(delta.length() * (1 - Math.exp(-10 * dt)), speed * dt)
    if (delta.length() < 0.003) this.offset.copy(this.goal)
    else this.offset.addScaledVector(delta, distance / delta.length())
    if (distance > 0.0001) this.direction.copy(delta).normalize()
    this.stride = MathUtils.lerp(this.stride, Math.min(1, distance / (dt * speed)), 1 - Math.exp(-15 * dt))
    this.gait += (distance * 2 * Math.PI) / 0.218
    // Small sidesteps on the return keep the avatar facing the printed bottom edge.
    this.heading = MathUtils.lerp(this.heading, this.goal.x * 1.85, 1 - Math.exp(-8 * dt))
    if (point && !this.greeted && t - this.since > 1.28 && this.offset.length() > 0.025) {
      this.greeted = true
      return true
    }
    return false
  }

  // Each foot travels backwards relative to the body at exactly the
  // walking speed for half a stride, then swings back above the paper.
  foot(sign, yaw) {
    const phase = (this.gait / (2 * Math.PI) + (sign > 0 ? 0.5 : 0)) % 1
    const swing = Math.max(0, phase * 2 - 1)
    const step = phase < 0.5 ? 0.0545 - 0.218 * phase : -0.0545 * Math.cos(Math.PI * swing)
    const { x, y } = this.direction,
      angle = yaw + this.heading
    return new Vector3(
      sign * 0.094 + step * (x * Math.cos(angle) - y * Math.sin(angle)),
      0.055 + 0.061 * Math.sin(Math.PI * swing),
      step * (y * Math.cos(angle) + x * Math.sin(angle)),
    )
  }

  placement(pose, w) {
    const { x, y: z } = this.offset
    if (!x && !z) return pose
    const { card } = pose
    if (!card) {
      const size = pose.size * (1 + z * 0.83)
      const margin = Math.min(w * 0.44, size * 0.295)
      return {
        ...pose,
        x: MathUtils.clamp(pose.x + x * pose.size, Math.min(margin, pose.x), Math.max(w - margin, pose.x)),
        y: pose.y + z * pose.size * 0.25,
        size: Math.min(size, Math.max(pose.size, pose.y + z * pose.size * 0.25 - 8)),
      }
    }
    const origin = new Vector3(x, 0, z)
      .multiplyScalar(card.height)
      .applyQuaternion(card.rotation)
      .add(card.origin)
    const k = card.focal / -origin.z
    return {
      x: card.w / 2 + origin.x * k,
      y: card.h / 2 - origin.y * k,
      size: card.height * k,
      card: { ...card, origin },
    }
  }
}
