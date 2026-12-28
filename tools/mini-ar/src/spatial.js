import { Matrix4, Quaternion, Vector3, MathUtils } from 'three'

// Approximate a 60° field of view on the long sensor dimension, then
// apply the same centered object-fit:cover used to draw the video.
export function focalPixels(w, h, sw = w, sh = h) {
  return (Math.max(sw, sh) * Math.max(w / sw, h / sh) * Math.sqrt(3)) / 2
}

const cross2 = (a, b) => a.x * b.y - a.y * b.x

// Camera at the origin, looking down -Z. Each side of the marker is one
// world unit. Input corners are in PRINT order TL, TR, BR, BL.
export function solveCard(corners, width, height, focal, previous = null) {
  if (corners?.length !== 4) return null
  const [a, b, c, d] = corners.map(
    (p) => new Vector3(((p.x - 0.5) * width) / focal, ((0.5 - p.y) * height) / focal, -1),
  )
  // At the intersection of the diagonals the physical depth is the
  // average of either pair of opposite depths. Recover relative depths
  // by equating the two 3D midpoints, with center depth fixed at 1.
  const ac = c.clone().sub(a),
    bd = d.clone().sub(b),
    ab = b.clone().sub(a)
  const det = cross2(ac, bd)
  if (!(det < -1e-7)) return null
  const u = cross2(ab, bd) / det,
    v = cross2(ab, ac) / det
  if (!(u > 0.05 && u < 0.95 && v > 0.05 && v < 0.95)) return null
  a.multiplyScalar(2 * (1 - u))
  c.multiplyScalar(2 * u)
  b.multiplyScalar(2 * (1 - v))
  d.multiplyScalar(2 * v)
  const center = a.clone().add(c).multiplyScalar(0.5)
  const x = b.sub(a),
    z = d.sub(a)
  const ray = center.clone().normalize()
  const dx = x.dot(ray),
    dz = z.dot(ray)
  x.addScaledVector(ray, -dx)
  z.addScaledVector(ray, -dz)

  // On the plane perpendicular to the center ray, foreshortening is
  // well constrained even when the vanishing points are far away.
  // The two missing depth components must make X,Z equal and orthogonal:
  // dx²-dz² = |Z|²-|X|²,  2 dx dz = -2 X·Z. Choose the sign from the
  // perspective of the four edges. Near head-on, prefer measured depths
  // to amplifying a subpixel difference between almost equal lengths.
  const diff = z.lengthSq() - x.lengthSq(),
    product = -2 * x.dot(z)
  const loss = Math.hypot(diff, product)
  const scale = Math.sqrt((x.lengthSq() + z.lengthSq() + loss) / 2)
  if (!(scale > 1e-5)) return null
  const angle = 0.5 * Math.atan2(product, diff)
  const hx = Math.cos(angle),
    hz = Math.sin(angle)
  const depth = Math.sqrt(loss) * (hx * dx + hz * dz < 0 ? -1 : 1)
  // At a distance, a single pixel of depth error on opposing edges
  // can imply more tilt than the visible shortening allows.
  const shortening = loss / (scale * scale)
  const mix = MathUtils.smoothstep(shortening, 0.025, 0.12)
  const limit = Math.min(1, Math.sqrt(loss + 0.004 * scale * scale) / Math.max(1e-8, Math.hypot(dx, dz)))
  const xDepth = MathUtils.lerp(dx * limit, hx * depth, mix)
  const zDepth = MathUtils.lerp(dz * limit, hz * depth, mix)
  function basis(sign) {
    const right = x.clone().addScaledVector(ray, sign * xDepth)
    const front = z.clone().addScaledVector(ray, sign * zDepth)
    const unit = (right.length() + front.length()) / 2
    const up = new Vector3().crossVectors(front, right).normalize()
    if (!(up.dot(ray) < -0.15)) return null
    right.normalize().add(new Vector3().crossVectors(up, front.normalize())).normalize()
    front.crossVectors(right, up)
    const rotation = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(right, up, front))
    return { origin: center.clone().divideScalar(unit), rotation, tiltConfidence: mix }
  }
  const result = basis(1)
  // An occluded frame reconstructed from the tiny inner QR can reverse
  // the vanishing point. Resolve the two tilts against the last good pose.
  if (previous && result) {
    const mirror = basis(-1)
    if (mirror && mirror.rotation.angleTo(previous) < result.rotation.angleTo(previous)) return mirror
  }
  return result
}

// One pose drives the mesh, floor and projected interaction points.
export function cardPlacement(card, w, h, focal, zoom) {
  const { origin, rotation } = card
  const height = Math.min(1.5 * zoom, -origin.z * 0.57)
  const k = focal / -origin.z
  return {
    x: w / 2 + origin.x * k,
    y: h / 2 - origin.y * k,
    size: height * k,
    card: { origin: origin.clone(), rotation: rotation.clone(), height, focal, w, h },
  }
}

export function project(pose, x, y, z = 0) {
  const { card } = pose
  if (!card) return { x: pose.x + x * pose.size, y: pose.y - y * pose.size }
  const point = new Vector3(x, y, z)
    .applyQuaternion(card.rotation)
    .multiplyScalar(card.height)
    .add(card.origin)
  const scale = card.focal / -point.z
  return { x: card.w / 2 + point.x * scale, y: card.h / 2 - point.y * scale }
}

// Map a screen point onto the projected head or torso. For the arm IK,
// intersect its camera ray with the plane just in front of the shoulders.
export function fingerOnCard(x, y, pose, yaw = 0) {
  const { card } = pose
  const ray = new Vector3((x - card.w / 2) / card.focal, (card.h / 2 - y) / card.focal, -1)
  const head = project(pose, 0, 0.78)
  const dx = head.x - pose.x,
    dy = head.y - pose.y
  const span = Math.hypot(dx, dy)
  const depth = (level) =>
    -card.origin.z - new Vector3(0, level * card.height, 0).applyQuaternion(card.rotation).z
  const size = (card.focal * card.height) / depth(0.78)
  const overhead = span < 0.22 * size
  const fraction = overhead
    ? 0
    : MathUtils.clamp(((x - pose.x) * dx + (y - pose.y) * dy) / (span * span), -1, 2)
  const headDepth = depth(0.78),
    footDepth = -card.origin.z
  const height = overhead
    ? 0.86
    : (0.78 * fraction * footDepth) / (headDepth + fraction * (footDepth - headDepth))
  const dist = Math.hypot(x - head.x, y - head.y) / size
  const level = dist < 0.235 ? MathUtils.clamp(height, 0.64, 0.94) : height
  const target = ray.clone().multiplyScalar(depth(0.53) - card.height * 0.12)
  const local = ray
    .multiplyScalar(depth(level))
    .sub(card.origin)
    .applyQuaternion(card.rotation.clone().invert())
  const side = (local.x * Math.cos(yaw) - local.z * Math.sin(yaw)) / card.height
  const axis = overhead ? dist : Math.abs((x - pose.x) * dy - (y - pose.y) * dx) / (span * size)
  return { x: side, y: level, world: target, distance: axis }
}
