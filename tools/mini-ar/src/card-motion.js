import { MathUtils, Quaternion, Vector2, Vector3 } from 'three'

const { clamp, lerp, smoothstep } = MathUtils

// Work on the camera ray through the feet. Depth noise from the corners
// must not cancel a real sideways pan, especially on a distant print.
function measure({ origin, rotation }) {
  const distance = -origin.z
  return {
    ray: new Vector2(origin.x, origin.y).divideScalar(distance),
    depth: Math.log(distance),
    rotation: rotation.clone(),
  }
}

function toPose({ ray, depth, rotation }) {
  const distance = Math.exp(depth)
  return { origin: new Vector3(ray.x, ray.y, -1).multiplyScalar(distance), rotation }
}

// The shortest turn as an axis scaled by radians per millisecond. Averaging
// this rate is independent of camera cadence, including across 180 degrees.
function angularRate(from, to, gap) {
  const delta = to.clone().multiply(from.clone().invert())
  const axis = new Vector3(delta.x, delta.y, delta.z)
  if (delta.w < 0) axis.negate()
  return axis.setLength((2 * Math.atan2(axis.length(), Math.abs(delta.w))) / gap)
}

function rate(current, previous) {
  if (!previous) return current
  if (current.dot(previous) < 0) return current.multiplyScalar(0)
  if (previous.length() < 2 * current.length()) current.lerp(previous, 0.24)
  return current
}

export class CardMotion {
  hold(frameAt) {
    // A missed scan must not pull an already drawn foot back to the last
    // observation. Freeze once, without feeding that forecast into the solver.
    if (frameAt == null) this.held = null
    else if (this.velocity) this.held = this.at(frameAt)
    this.velocity = null
    this.reliable = null
  }

  sample(pose, time, reliable = true) {
    this.held = null
    const gap = time - this.latest?.time
    const previous = this.state
    const next = measure(pose)
    if (!reliable && this.reliable === false && gap > 0 && gap < 250) {
      // A bare or partially covered QR can sustain a lock, but its
      // extrapolated corners are too noisy for a velocity estimate.
      const weight = Math.exp(-gap / 75)
      next.ray.lerp(previous.ray, weight)
      next.depth = lerp(next.depth, previous.depth, weight)
      next.rotation.slerp(previous.rotation, weight)
      this.held = toPose(next)
    } else if (!this.reliable || !reliable || !(gap >= 10 && gap <= 130)) {
      this.velocity = null
    } else {
      // Correct once per observation, not once per paint. A tiny residual
      // gets smoothed; a pan or a sudden change of direction wins immediately.
      const estimate = this.predict(time)
      const error = estimate.ray.distanceTo(next.ray) * Math.exp(next.depth)
      const zoom = Math.abs(estimate.depth - next.depth)
      const turn = estimate.rotation.angleTo(next.rotation)
      let confidence = pose.tiltConfidence ?? 1
      if (confidence < 1) {
        // Roll in the image plane is observable even at a top-down angle.
        const roll = angularRate(estimate.rotation, next.rotation, 1).z
        confidence = Math.max(confidence, smoothstep(Math.abs(roll), 0.008, 0.035))
      }
      next.ray.lerp(estimate.ray, 0.77 * (1 - smoothstep(error, 0.003, 0.012)))
      next.depth = lerp(estimate.depth, next.depth, lerp(0.22, 1, smoothstep(zoom, 0.005, 0.023)))
      // Very close to a top-down view, tiny corner errors can mimic tilt.
      const gain = lerp(0.2, 1, smoothstep(turn, 0.008, 0.035))
      next.rotation.slerp(estimate.rotation, 1 - lerp(0.16, gain, confidence))

      const pan = next.ray.clone().sub(previous.ray).divideScalar(gap)
      const depth = (next.depth - previous.depth) / gap
      const spin = angularRate(previous.rotation, next.rotation, gap)
      this.velocity = {
        pan: rate(pan, this.velocity?.pan),
        spin: rate(spin, this.velocity?.spin),
        depth,
        confidence,
      }
    }
    // The QR pose solver needs the actual last measurement, never a forecast.
    this.latest = { ...pose, time }
    this.state = next
    this.reliable = reliable
  }

  predict(time) {
    const { state, velocity } = this
    // Hold the bounded forecast on a late frame. Decaying the displacement
    // to zero makes a steadily moving card travel backwards between replies.
    const ahead = clamp(time - this.latest.time, 0, 100)
    if (!velocity || !ahead) return state
    const { pan, depth, spin, confidence } = velocity
    const distance = Math.exp(state.depth)
    const step = pan.length() * distance * 33
    const move = smoothstep(step, 0.003, 0.008)
    // Don't amplify hand tremor over a long wait on a slow phone. Even
    // there, allow sustained pans to use the full prediction window.
    const travelMs = Math.min(ahead, 40 + 60 * smoothstep(step, 0.012, 0.035))
    const zoom = smoothstep(Math.abs(depth) * 33, 0.003, 0.012)
    const speed = spin.length()
    const turn = smoothstep(speed * 33, 0.004, 0.016) * confidence
    const angle = Math.min(speed * ahead * turn, 0.08)
    const rotation = new Quaternion().setFromAxisAngle(spin.clone().normalize(), angle)
    return {
      ray: pan
        .clone()
        .multiplyScalar(travelMs * move)
        .clampLength(0, 0.25 / distance)
        .add(state.ray),
      depth: state.depth + clamp(depth * ahead * zoom, -0.08, 0.08),
      rotation: rotation.multiply(state.rotation),
    }
  }

  at(frameAt) {
    if (!this.velocity) return this.held ?? this.latest
    return toPose(this.predict(frameAt))
  }
}
