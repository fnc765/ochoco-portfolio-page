import { MathUtils } from 'three'

// Use the last three measured poses to move between camera updates. Never
// feed a prediction back into the detector, QR tilt solver or velocity estimate.
export class CardMotion {
  hold() {
    this.start = this.middle = null
    this.reliable = false
  }

  sample(pose, time, reliable = true) {
    const previous = this.latest
    this.latest = { ...pose, time }
    const gap = time - previous?.time
    if (!reliable || !this.reliable || !(gap >= 10 && gap <= 120)) this.hold()
    else {
      this.start = this.middle
      this.middle = previous
    }
    this.reliable = reliable
    if (!this.start) return

    // Require two steps in the same direction. Fade out subpixel noise,
    // and bound extra travel to 12% of a marker edge and about 5 degrees.
    const a = previous.origin.clone().sub(this.start.origin)
    const b = pose.origin.clone().sub(previous.origin)
    const move = a.dot(b) > 0 ? MathUtils.smoothstep(Math.min(a.length(), b.length()), 0.006, 0.022) : 0
    this.travel = a.add(b).multiplyScalar(move)
    const first = this.start.rotation.angleTo(previous.rotation)
    const second = previous.rotation.angleTo(pose.rotation)
    const angle = this.start.rotation.angleTo(pose.rotation)
    this.turn =
      angle > Math.max(first, second) ? MathUtils.smoothstep(Math.min(first, second), 0.006, 0.02) : 0
    this.maxTurn = angle > 0 ? 0.08 / angle : 0
  }

  at(now) {
    const { start, middle, latest } = this
    if (!start) return latest
    const span = latest.time - start.time
    // Absorb one 60 Hz paint of delivery jitter. Allow a camera interval
    // plus one late paint (60 ms max), then settle on the last observation.
    const paint = 1000 / 60
    const ahead = now - latest.time - paint
    if (ahead < 0) {
      const t = Math.max(0, 1 + ahead / (latest.time - middle.time))
      return {
        origin: middle.origin.clone().lerp(latest.origin, t),
        rotation: middle.rotation.clone().slerp(latest.rotation, t),
      }
    }
    const limit = Math.min(60, span / 2 + paint)
    const fraction = (Math.min(limit, ahead) / span) * (1 - MathUtils.smoothstep(ahead, limit, limit + 60))
    if (!fraction) return latest
    return {
      origin: this.travel.clone().multiplyScalar(fraction).clampLength(0, 0.12).add(latest.origin),
      rotation: start.rotation
        .clone()
        .slerp(latest.rotation, 1 + this.turn * Math.min(fraction, this.maxTurn)),
    }
  }
}
