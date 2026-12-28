const valid = (m) =>
  m && Number.isFinite(m.x + m.y + m.size) && m.size > 0 && m.x >= 0 && m.x <= 1 && m.y >= 0 && m.y <= 1

export const sameCard = (a, b) =>
  a?.kind === b.kind &&
  Math.hypot(a.x - b.x, a.y - b.y) < 0.15 &&
  Math.max(a.size, b.size) < Math.min(a.size, b.size) * 1.7

// A hand near the figure or its feet can block the card. Ignore bystanders
// at the edge of the camera, and don't treat a marker search as play.
export function nearAvatar(point, pose, head) {
  if (!point || !pose.size) return false
  if (pose.card && head) {
    const u = head.x - pose.x,
      v = head.y - pose.y
    const t = Math.max(
      0,
      Math.min(1, ((point.x - pose.x) * u + (point.y - pose.y) * v) / Math.max(1, u * u + v * v)),
    )
    return Math.hypot(point.x - pose.x - u * t, point.y - pose.y - v * t) < pose.size * 0.6
  }
  const dx = point.x - pose.x
  const dy = point.y - pose.y
  return Math.abs(dx) < pose.size * 0.6 && dy > -pose.size * 1.18 && dy < pose.size * 0.4
}

export class CardLock {
  constructor() {
    this.reset()
  }

  reset() {
    this.last = this.candidate = null
    this.misses = 0
    this.seenAt = 0
    this.handAt = -Infinity
  }

  // During confirmation the second scan must also look in the right place.
  get anchor() {
    return this.last ?? this.candidate
  }

  sample(next, now, interacting) {
    if (interacting && this.last) this.handAt = now
    if (valid(next)) {
      // Keep requesting a native crop at this location until the printed
      // top agrees across frames. QR extrapolation only sustains a lock.
      if (!this.last && (next.fromCode || (next.printed && !next.confirmed))) {
        this.candidate = next
        return null
      }
      const relocated =
        this.last?.printed &&
        (this.last.confirmed || this.last.fromCode) &&
        next.reacquired &&
        next.kind === 'frame' &&
        next.printed &&
        next.confirmed &&
        !next.fromCode
      if (sameCard(this.anchor, next) || relocated) {
        this.candidate = null
        this.last = next
        this.misses = 0
        this.seenAt = now
        return next
      }
      if (!this.last) this.candidate = next
    } else {
      this.candidate = null
    }
    // Never jump to another QR or frame on the same card. Release the
    // original target first, then require two new detections to summon.
    const hold = now - this.handAt < 1000 ? 9000 : 900
    if (this.last && ++this.misses >= 3 && now - this.seenAt > hold) this.reset()
    return this.last
  }
}
