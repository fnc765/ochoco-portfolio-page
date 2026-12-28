import { Box3, Matrix4, Vector3 } from 'three'

// A 60 Hz timer on a 90/120 Hz display can repeatedly skip the first
// refresh showing new video. Give that refresh the next animation slot.
export class RenderClock {
  constructor() {
    this.reset()
  }

  reset() {
    this.next = 0
    this.aligned = -Infinity
    this.presented = null
  }

  due(now, live, presented) {
    const interval = 1000 / (live ? 60 : 30)
    const fresh = live && presented != null && presented !== this.presented
    if (now < this.next - 3) {
      if (!fresh || now < this.next - interval - 3) return false
      // Align the regular cadence too, avoiding alternating 8/25 ms
      // gaps on 120 Hz. Limit rephasing when camera delivery is uneven.
      if (now - this.aligned > 1000) {
        this.next = now
        this.aligned = now
      }
    }
    this.presented = presented
    this.next = Math.max(this.next + interval, now + interval * 0.5)
    return true
  }
}

// Prefer native pixels, capped for tablets and very dense phones. Keep
// separate budgets for a steady card and a pan on a GPU-bound device.
export class PreviewQuality {
  constructor(width, height, dpr) {
    this.width = width
    this.height = height
    const edge = Math.max(width, height)
    this.photo = Math.min(dpr, 3, 2400 / edge)
    this.max = Math.min(this.photo, Math.sqrt(2600000 / (width * height)))
    this.min = Math.min(this.max, 2, 1728 / edge, Math.sqrt(1500000 / (width * height)))
    this.still = this.pan = this.max
    this.reset()
  }

  reset() {
    this.slow = this.fast = 0
    this.reference = null
    this.movingUntil = -Infinity
  }

  track(marker, now) {
    if (!marker || marker.fromCode) return
    if (this.reference) {
      const threshold = Math.max(6, marker.size * this.width * 0.045)
      const moving = marker.corners.some((p, i) => {
        const q = this.reference[i]
        return Math.hypot((p.x - q.x) * this.width, (p.y - q.y) * this.height) > threshold
      })
      if (moving) this.movingUntil = now + 800
      else if (now - this.since < 350) return
    }
    this.reference = marker.corners
    this.since = now
  }

  sample(fps, reduced) {
    // Neither a 30 Hz display nor a single slow startup warrants a drop.
    this.slow = fps < 25 ? this.slow + 1 : 0
    this.fast = fps > 42 || (reduced && fps > 28) ? this.fast + 1 : 0
    if (this.slow >= 2) {
      this.still = this.min
      this.pan = Math.min(this.pan, this.still, fps < 16 ? 1 : 1.5)
    } else if (this.fast >= 4) {
      this.still = Math.min(this.max, this.still + 0.25)
      this.pan = Math.min(this.still, this.pan + 0.25)
      this.fast = 0
    }
  }

  ratio(now) {
    return now < this.movingUntil ? this.pan : this.still
  }
}

// Keep one local box per joint. A skinned vertex is a weighted average of
// its joint positions, so their combined bounds also cover the blended pose.
export function jointBounds(mesh) {
  const { position, skinIndex, skinWeight } = mesh.geometry.attributes
  const { bones, boneInverses } = mesh.skeleton
  const boxes = bones.map(() => new Box3())
  const point = new Vector3()
  const delta = new Vector3()
  for (let i = 0; i < position.count; i++) {
    point.fromBufferAttribute(position, i)
    for (let j = 0; j < skinWeight.itemSize; j++) {
      if (!skinWeight.getComponent(i, j)) continue
      const box = boxes[skinIndex.getComponent(i, j)]
      box.expandByPoint(point)
      // Pose blends at most one expression plus a mouth shape.
      for (const morph of mesh.geometry.morphAttributes.position) {
        delta.fromBufferAttribute(morph, i)
        if (delta.lengthSq()) box.expandByPoint(delta.multiplyScalar(2).add(point))
      }
    }
  }
  return boxes.flatMap((box, i) => {
    if (box.isEmpty()) return []
    box.applyMatrix4(new Matrix4().multiplyMatrices(boneInverses[i], mesh.bindMatrix))
    return [{ object: bones[i], box }]
  })
}

// Leave a gutter for small movements. Allocate in blocks and shrink only
// after a substantial change in scale, not on every breath or hand tremor.
function fit(start, end, limit, offset, size, shrink) {
  const lo = Math.min(limit, Math.max(0, Math.floor(start) - 4))
  const hi = Math.max(0, Math.min(limit, Math.ceil(end) + 4))
  const desired = Math.min(limit, Math.ceil((hi - lo + 64) / 128) * 128)
  if (size < hi - lo || (shrink && size > desired + 128) || !size) size = desired
  else if (lo >= offset && hi <= offset + size) return [offset, size]
  const center = Math.round((lo + hi - size) / 2)
  return [Math.max(0, Math.min(limit - size, center)), size]
}

const vp = new Matrix4()
const matrix = new Matrix4()
const part = new Box3()
const bounds = new Box3()

// Project the few dozen boxes instead of skinning thousands of vertices
// again on the CPU. All coordinates here are physical drawing pixels.
export function renderArea(camera, parts, width, height, previous = {}, shrink = true) {
  vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
  bounds.makeEmpty()
  for (const { object, box } of parts) {
    if (!object.visible) continue
    matrix.multiplyMatrices(vp, object.matrixWorld)
    bounds.union(part.copy(box).applyMatrix4(matrix))
  }
  const { min, max } = bounds
  if (max.z > 1 || !Number.isFinite(min.x + min.y + max.x + max.y)) return { x: 0, y: 0, width, height }
  const [x, w] = fit(
    ((min.x + 1) * width) / 2,
    ((max.x + 1) * width) / 2,
    width,
    previous.x,
    previous.width,
    shrink,
  )
  const [y, h] = fit(
    ((1 - max.y) * height) / 2,
    ((1 - min.y) * height) / 2,
    height,
    previous.y,
    previous.height,
    shrink,
  )
  return { x, y, width: w, height: h }
}
