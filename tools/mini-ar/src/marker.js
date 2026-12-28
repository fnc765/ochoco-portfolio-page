import cv from 'js-aruco2/src/cv.js'
import jsQR from 'jsqr'
import { matchPrint } from './card-code.js'
import { sameCard } from './tracking.js'

const { CV } = cv
const length = (p, q) => Math.hypot(q.x - p.x, q.y - p.y)
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length

// Sample the same rectified square for a grayscale contour or a decoded
// QR. Coordinates outside [0, 1] inspect the surrounding margin.
function squareIndex(image, corners) {
  const m = CV.square2quad(corners)
  return (x, y) => {
    const d = m[6] * x + m[7] * y + 1
    const u = Math.round((m[0] * x + m[1] * y + m[2]) / d)
    const v = Math.round((m[3] * x + m[4] * y + m[5]) / d)
    if (u < 0 || v < 0 || u >= image.width || v >= image.height) return -1
    return u + v * image.width
  }
}

// Match the contour detector's grayscale conversion. On a good track we
// need only the edge strips and validation samples, not every camera pixel.
function luminance(image, index) {
  if (index < 0) return 0
  const data = image.data
  const i = 4 * index
  return Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2])
}

// Local artwork-independent black-frame target. Rectify first: a band of black
// ink must be bounded by pale paper, with both dark and light ink inside.
function framed(image, corners, tracking = false) {
  const index = squareIndex(image, corners)
  const read = (x, y) => luminance(image, index(x, y))
  const band = (inset, trim = 2) => {
    const values = []
    for (let i = trim; i < 20 - trim; i++) {
      const t = i / 20
      values.push(read(t, inset), read(t, 1 - inset), read(inset, t), read(1 - inset, t))
    }
    return values
  }
  const ring = band(0.065)
  const paper = band(-0.048)
  const low = mean(ring)
  const high = mean(paper)
  if (high - low < 27) return false
  const cut = (low + high) / 2
  if (
    high - low < 48 ||
    ring.filter((p) => p > cut).length > (tracking ? 9 : 6) ||
    paper.filter((p) => p < cut).length > 12
  ) {
    // A cast shadow can put the white paper below a global threshold.
    // Require paired paper-to-ink transitions around the entire frame.
    const inner = band(0.274, 6),
      black = band(0.2, 6)
    if (
      ring.filter((v, i) => paper[i] - v > 22).length < 51 ||
      inner.filter((v, i) => v - black[i] > 22).length < 24
    )
      return false
  }

  let ink = 0
  for (let i = 0; i < 18; i++) {
    for (let j = 0; j < 18; j++) {
      if (read(0.245 + i * 0.03, 0.245 + j * 0.03) < cut) ink++
    }
  }
  if (ink < 14 || ink > 303) return false
  // Reject white glyphs on solid black social icons. A printed pattern
  // either has a pale inner margin, or distinct blocks in its data grid.
  const pale = Math.max(...[0.195, 0.245, 0.29].map((inset) => band(inset, 5).filter((v) => v > cut).length))
  if (pale < 24) {
    const diagonal = Array.from({ length: 12 }, (_, i) => 0.22 + i * 0.05)
    const slash = diagonal.filter((p) => read(p, p) > cut || read(p, 1 - p) > cut).length
    if (pale < 14 || slash >= 11) return false
  }
  // Ignore the three nested-square locators of a QR symbol, not the QR itself.
  const center = band(0.36, 7)
  const gap = band(0.206, 6)
  return !(center.filter((p) => p < cut).length >= 22 && gap.filter((p) => p > cut).length >= 27)
}

// Search perpendicular to each predicted side. A moving edge may be a
// ramp wider than ten pixels: measure contrast across the whole transition
// and locate the half-light point, not the steepest pair of noisy pixels.
function edgePoints(image, p, dx, dy, len, span) {
  const points = []
  // Scan a real pixel row or column, whichever crosses this edge more directly.
  const across = Math.abs(dy) > Math.abs(dx)
  const direction = Math.sign(across ? -dy : dx)
  const normal = Math.max(Math.abs(dx), Math.abs(dy))
  const radius = Math.ceil(Math.min(44, span * 0.36) / normal)
  const half = Math.max(2, Math.round(Math.min(10, span * 0.065) / normal))
  const range = radius + half
  const stripe = new Int16Array(2 * range + 1)
  const axis = across ? image.width : image.height
  const step = direction * (across ? 1 : image.width)
  for (let i = 0; i < 24; i++) {
    const along = len * (0.12 + (0.76 * i) / 23)
    const x = Math.round(p.x + along * dx)
    const y = Math.round(p.y + along * dy)
    if (x < 0 || x >= image.width || y < 0 || y >= image.height) continue
    const center = across ? x : y
    const from = Math.max(0, range - (direction > 0 ? center : axis - center - 1))
    const to = Math.min(2 * range, range + (direction > 0 ? axis - center - 1 : center))
    let pixel = x + y * image.width + (from - range) * step
    let best = 40,
      start = -1
    for (let j = from; j <= to; j++, pixel += step) {
      stripe[j] = luminance(image, pixel)
      const k = j - 2 * half
      if (k < from) continue
      // Favor the predicted side over similarly strong edges in the QR.
      const drop = (stripe[k] - stripe[j]) * (1 - (0.42 * Math.abs(k + half - range)) / radius)
      if (drop > best) {
        best = drop
        start = k
      }
    }
    if (start < 0) continue
    // Average the middle half of the ramp. A single noisy pixel can
    // otherwise send the crossing several pixels off in dim light.
    const end = start + 2 * half
    const scale = 2 / (stripe[start] - stripe[end])
    let offset = start - range + 0.5
    for (let k = start + 1; k < end; k++) {
      offset += Math.max(0, Math.min(1, (stripe[k] - stripe[end]) * scale - 0.5))
    }
    const u = x + (across ? direction * offset : 0),
      v = y + (across ? 0 : direction * offset)
    points.push({ x: u, y: v, offset: (v - p.y) * dx - (u - p.x) * dy })
  }
  // Discard isolated edges from a fingertip or the QR inside the frame.
  const shifts = points.map((p) => p.offset).sort((a, b) => a - b)
  const center = shifts[shifts.length >> 1]
  return points.filter((p) => Math.abs(p.offset - center) <= Math.max(2.5, len * 0.03))
}

// Fit the four lines, not just their rounded corner pixels.
function refine(corners, contour, image, allowPartial = false) {
  let partial = false
  const lines = corners.map((p, i) => {
    const q = corners[(i + 1) % 4]
    const len = length(p, q)
    const dx = (q.x - p.x) / len,
      dy = (q.y - p.y) / len
    let n = 0,
      u = 0,
      v = 0,
      uu = 0,
      uv = 0,
      vv = 0
    const edge = contour ?? edgePoints(image, p, dx, dy, len, length(p, corners[(i + 3) % 4]))
    for (const r of edge) {
      const x = r.x - p.x,
        y = r.y - p.y
      const t = x * dx + y * dy,
        d = y * dx - x * dy
      if (contour && (t < 0.08 * len || t > 0.92 * len || Math.abs(d) > 2.5)) continue
      n++
      u += t
      v += d
      uu += t * t
      uv += t * d
      vv += d * d
    }
    const slope = n > 5 ? (n * uv - u * v) / (n * uu - u * u) : 0
    const offset = n > 5 ? (v - slope * u) / n : 0
    if (image) {
      // One side may be partly covered by a finger. Even on that
      // side require at least half of its 24 samples to agree.
      const residual = vv - slope * uv - offset * v
      if (n < 12 || residual > n * 1.5 ** 2) return null
      if (n < 20) {
        if (!allowPartial || partial) return null
        partial = true
      }
    }
    const a = -dy - slope * dx,
      b = dx - slope * dy
    return { a, b, c: a * p.x + b * p.y + offset }
  })
  if (lines.includes(null)) return null
  return corners.map((p, i) => {
    const l = lines[i],
      r = lines[(i + 3) % 4]
    const det = l.a * r.b - r.a * l.b
    const point = { x: (l.c * r.b - r.c * l.b) / det, y: (l.a * r.c - r.a * l.c) / det }
    return image || length(point, p) < 3 ? point : p
  })
}

const cycle = (points, first) => [...points.slice(first), ...points.slice(0, first)]

// The three 7x7 finder patterns identify the printed top even when the
// payload is too small to decode. On this card the 25-module QR spans
// the middle 40% of the black square. Its missing finder is bottom right.
function printedTop(image, corners, compare = false) {
  const index = squareIndex(image, corners)
  const read = (u, v) => image.data[4 * index(u, v) + 1]
  const score = (i, pitch) => {
    let dark = 0,
      light = 0
    for (let y = -3; y <= 3; y++)
      for (let x = -3; x <= 3; x++) {
        const u = 0.5 + pitch * ((i === 0 || i === 3 ? -9 : 9) + x)
        const v = 0.5 + pitch * ((i < 2 ? -9 : 9) + y)
        if (Math.max(Math.abs(x), Math.abs(y)) === 2) light += read(u, v)
        else dark += read(u, v)
      }
    return light / 16 - dark / 33
  }
  // A contour may be a pixel inside the print. Allow a small tolerance
  // in module pitch before deciding which corner lacks a finder.
  const scores = corners.map((_, i) => Math.max(score(i, 0.016), score(i, 0.0165), score(i, 0.0155)))
  const sorted = [...scores].sort((a, b) => a - b)
  // The wide band and white inset remain visible before the QR resolves.
  // Don't mistake an unreadable print for a generic, unmarked square.
  const band = (inset) =>
    [0.34, 0.42, 0.5, 0.58, 0.66]
      .flatMap((t) => [read(t, inset), read(t, 1 - inset), read(inset, t), read(1 - inset, t)])
      .filter(Number.isFinite)
  const inner = band(0.274),
    outer = band(0.212)
  const paperLevel = mean(inner)
  const contrast = paperLevel - mean(outer)
  // On a tiny sample heart, a blurred rim can darken the white inset.
  // The business card's thick band is still mostly ink at this radius.
  const printed =
    inner.length >= 12 &&
    outer.length >= 12 &&
    contrast > 24 &&
    contrast > (paperLevel - mean(band(0.12))) * 0.3
  const gap = sorted[1] - sorted[0]
  const clear = sorted[1] > 45 && gap > 35
  const balanced =
    printed && sorted[1] > 0.055 * contrast && gap > 0.05 * contrast && gap > 1.5 * (sorted[3] - sorted[1])
  if (compare && printed) {
    const first = matchPrint(read)
    if (first >= 0) return { first, printed: true }
  }
  if (clear || balanced) return { first: (scores.indexOf(sorted[0]) + 2) % 4, printed: true }
  if (printed) return { first: -1, printed: true }

  // The sample marker has two diagonal dots and a heart pointing down.
  const ink = read(0.5, 0.07),
    paper = read(0.5, 0.225)
  if (!(paper - ink > 50)) return { first: -1 }
  const dark = (x, y) => read(x, y) < (ink + paper) / 2
  for (let i = 0; i < 4; i++) {
    const at = (u, v) => [dark(u, v), dark(1 - v, u), dark(1 - u, 1 - v), dark(v, 1 - u)][i]
    if (
      at(0.27, 0.27) &&
      at(0.73, 0.73) &&
      !at(0.73, 0.27) &&
      !at(0.27, 0.73) &&
      at(0.38, 0.4) &&
      at(0.62, 0.4) &&
      !at(0.38, 0.6) &&
      !at(0.62, 0.6) &&
      at(0.5, 0.62)
    )
      return { first: i }
  }
  return { first: -1 }
}

function pixelsOf(frame, image, detail) {
  return frame.corners.map(({ x, y }) => ({
    x: detail ? ((x - detail.x) / detail.w) * detail.image.width : x * image.width,
    y: detail ? ((y - detail.y) / detail.h) * detail.image.height : y * image.height,
  }))
}

// A quick pan can carry the print beyond both the crop and the proximity
// gate. Compare only the varying ink inside the frame, skipping the three
// common finder patterns. The normalized samples stay in this worker.
function printPattern(frame, image, detail) {
  const data = (detail?.image ?? image).data
  const index = squareIndex(detail?.image ?? image, pixelsOf(frame, image, detail))
  const samples = []
  for (let y = 0; y < 25; y++) {
    for (let x = 0; x < 25; x++) {
      if (x === 6 || y === 6 || (y < 8 && x >= 17) || (x < 8 && (y < 8 || y >= 17))) continue
      const pixel = index(0.5 + (x - 12) * 0.016, 0.5 + (y - 12) * 0.016)
      if (pixel < 0) return null
      samples.push(data[pixel * 4 + 1])
    }
  }
  const avg = mean(samples)
  const norm = Math.sqrt(samples.reduce((s, v) => s + (v - avg) ** 2, 0))
  if (norm < 15 * Math.sqrt(samples.length)) return null
  return samples.map((v) => (v - avg) / norm)
}

function orient(frame, image, detail, anchor) {
  const source = detail?.image ?? image
  const points = pixelsOf(frame, image, detail)
  const hint = printedTop(source, points, !anchor?.confirmed)
  frame.printed = !!(hint.printed || anchor?.printed)
  let first = hint.first
  frame.oriented = first >= 0
  if (anchor?.corners) {
    // The hand may cover the print. Continue matching corresponding
    // corners across screen-space quadrant boundaries, including 180°.
    const scores = frame.corners.map((_, i) =>
      cycle(frame.corners, i).reduce((sum, p, j) => {
        const q = anchor.corners[j]
        return sum + ((p.x - q.x) * image.width) ** 2 + ((p.y - q.y) * image.height) ** 2
      }, 0),
    )
    const nearest = scores.indexOf(Math.min(...scores))
    // Blur can mimic a different missing finder over several frames.
    // Check the complete pattern only on a suspected turn while locked.
    if (anchor.confirmed && first >= 0 && nearest !== first && hint.printed) {
      first = printedTop(source, points, true).first
    }
    frame.confirmed = !!anchor.oriented && first === nearest
    if (first < 0) {
      first = nearest
      frame.oriented = anchor.oriented
    } else if (anchor.confirmed && nearest !== first) {
      // A single spurious finder must not spin a previously stable card.
      const turn = (first - nearest + 4) % 4
      if (anchor.turn !== turn) {
        frame.turn = turn
        first = nearest
      }
      frame.confirmed = true
    }
    if (anchor.confirmed && first === nearest) frame.confirmed = true
  }
  if (first > 0) frame.corners = cycle(frame.corners, first)
  return frame
}

function target(points, width, height, kind) {
  const corners = [...points]
  // jsQR already returns corners in print order.
  if (kind === 'frame') {
    // Sort clockwise, starting at the corner closest to the top left.
    const x = mean(corners.map((p) => p.x)),
      y = mean(corners.map((p) => p.y))
    corners.sort((a, b) => Math.atan2(a.y - y, a.x - x) - Math.atan2(b.y - y, b.x - x))
    const score = (p) => p.x + p.y
    const first = corners.indexOf(corners.reduce((a, b) => (score(a) < score(b) ? a : b)))
    corners.push(...corners.splice(0, first))
  }
  const [a, b, c, d] = corners
  // Opposite diagonals meet at the projected center, even with foreshortening.
  const h = CV.square2quad(corners)
  const w = h[6] + h[7] + 2
  const size = Math.max(length(a, b) + length(c, d), length(b, c) + length(d, a)) / 2
  const cx = (h[0] + h[1] + 2 * h[2]) / w
  const cy = (h[3] + h[4] + 2 * h[5]) / w
  return {
    x: cx / width,
    y: cy / height,
    size: size / width,
    kind,
    corners: corners.map((p) => ({ x: p.x / width, y: p.y / height })),
    oriented: kind === 'qr',
  }
}

function resize(data, count) {
  return data.buffer?.byteLength >= count ? new Uint8Array(data.buffer, 0, count) : new Uint8Array(count)
}

export function createDetector(detail = false) {
  const gray = new CV.Image(),
    binary = new CV.Image()
  let scratch = new Int32Array(0)
  function find(image, accept, printedOnly = false) {
    const { width, height } = image
    const contours = CV.findContours(binary, scratch)
    let best = null,
      perimeter = 0
    for (const contour of contours) {
      if (contour.hole || contour.length < 72) continue
      const corners = CV.approxPolyDP(contour, contour.length * 0.035)
      if (corners.length !== 4 || !CV.isContourConvex(corners)) continue
      const sides = corners.map((p, i) => length(p, corners[(i + 1) % 4]))
      const short = Math.min(...sides),
        long = Math.max(...sides)
      if (short < Math.max(12, 0.23 * long)) continue
      const size = CV.perimeter(corners)
      if (size <= perimeter || !framed(image, corners)) continue
      const points = refine(corners, contour)
      // Only relax the generic square limits for a thick printed border.
      if (
        (printedOnly || contour.length < 100 || short < Math.max(20, 0.38 * long)) &&
        !printedTop(image, points).printed
      )
        continue
      const hit = target(points, width, height, 'frame')
      if (!accept(hit)) continue
      best = hit
      perimeter = size
    }
    return best
  }
  return function detect(
    image,
    scanQR = true,
    accept = () => true,
    { previous, tracking = false, search = false } = {},
  ) {
    const { width, height } = image
    if (previous) {
      const corners = refine(previous, null, image, tracking)
      if (
        corners &&
        corners.every((p, i) => length(p, previous[i]) < 48) &&
        CV.isContourConvex(corners) &&
        framed(image, corners, tracking)
      ) {
        const hit = target(corners, width, height, 'frame')
        if (accept(hit)) return hit
      }
    }
    const count = width * height
    // Reuse storage across scans. Otsu reads the entire array, so expose
    // only the current crop when switching between search and tracking.
    if (gray.data.length !== count) {
      gray.data = resize(gray.data, count)
      binary.data = resize(binary.data, count)
    }
    const padded = (width + 2) * (height + 2)
    if (scratch.length < padded) scratch = new Int32Array(padded)
    CV.grayscale(image, gray)
    function inkOutline(printedOnly) {
      // During acquisition keep the shadowed paper out of the ink class
      // and require the additional white inset of the printed marker.
      const cut = CV.otsu(gray) * (printedOnly ? 0.8 : 1)
      binary.width = width
      binary.height = height
      for (let i = 0; i < gray.data.length; i++) binary.data[i] = gray.data[i] <= cut ? 255 : 0
      return find(image, accept, printedOnly)
    }
    if (tracking) {
      const frame = inkOutline(false)
      if (frame) return frame
    }
    CV.adaptiveThreshold(gray, binary, 3, search ? 4 : 7)
    let best = find(image, accept)
    if (!best && search) best = inkOutline(true)
    if (!best && detail && !tracking) {
      // A narrow window keeps the border continuous across a bright streak.
      CV.adaptiveThreshold(gray, binary, 1, 3)
      best = find(image, accept)
    }
    if (best || !scanQR) return best
    return readQR(image)
  }
}

// On the business card the QR is 40% of the outer square. If a finger
// breaks the contour, verify the white margin and thick black band on at
// least three sides before inferring the missing frame from the code.
function hasCardBorder(image, corners) {
  const index = squareIndex(image, corners)
  const green = (x, y) => image.data[4 * index(x, y) + 1]
  let sides = 0
  for (const side of [0, 1, 2, 3]) {
    let matches = 0
    for (const t of [0.2, 0.5, 0.8]) {
      const at = (offset) => {
        const p = side < 2 ? -offset : 1 + offset
        return side % 2 ? green(t, p) : green(p, t)
      }
      if (at(0.055) - Math.max(at(0.24), at(0.52)) > 28) matches++
    }
    if (matches >= 2) sides++
  }
  return sides >= 3
}

function readQR(image) {
  const { width, height } = image
  // Compare locally. Never follow, log or forward a scanned URL.
  const qr = jsQR(image.data, width, height, { inversionAttempts: 'dontInvert' })
  if (!qr) return null
  const { topLeftCorner, topRightCorner, bottomRightCorner, bottomLeftCorner } = qr.location
  const corners = [topLeftCorner, topRightCorner, bottomRightCorner, bottomLeftCorner]
  const result = target(corners, width, height, 'qr')
  if (qr.data === 'https://ar-view.fnchoco.com/' && hasCardBorder(image, corners)) {
    const m = CV.square2quad(corners)
    const outer = [
      [-0.75, -0.75],
      [1.75, -0.75],
      [1.75, 1.75],
      [-0.75, 1.75],
    ].map(([u, v]) => {
      const d = m[6] * u + m[7] * v + 1
      return { x: (m[0] * u + m[1] * v + m[2]) / d, y: (m[3] * u + m[4] * v + m[5]) / d }
    })
    return { ...target(outer, width, height, 'qr'), kind: 'frame', fromCode: true, printed: true }
  }
  return result
}

export function detectDetail(detail, result = readQR(detail.image)) {
  if (!result) return null
  return {
    ...result,
    x: detail.x + result.x * detail.w,
    y: detail.y + result.y * detail.h,
    size: result.size * detail.w,
    corners: result.corners.map((p) => ({ x: detail.x + p.x * detail.w, y: detail.y + p.y * detail.h })),
  }
}

// Re-measure an overview candidate against the sharper pixels. Never
// replace it with a different square merely because both lie in the crop.
function refineRegion(frame, image, detail) {
  const prior = pixelsOf(frame, image, detail)
  const points = refine(prior, null, detail.image)
  if (
    !points ||
    !CV.isContourConvex(points) ||
    points.some((p, i) => length(p, prior[i]) > Math.max(4, detail.image.width * 0.04)) ||
    !framed(detail.image, points)
  )
    return frame
  return detectDetail(detail, target(points, detail.image.width, detail.image.height, 'frame'))
}

// Skip both contour tracing and QR decoding on frames with no visible
// print. Compare small patches instead of single noisy sensor pixels.
function hasContrast({ width, height, data }) {
  const stride = 4 * width
  let edges = 0
  for (let y = 0; y + 3 < height; y += 6) {
    let last = -1,
      prior = -1,
      lastNoise = 0,
      priorNoise = 0
    for (let x = 0; x + 3 < width; x += 4) {
      let sum = 0,
        noise = 0
      const start = y * stride + x * 4 + 1
      for (let k = start; k < start + 4 * stride; k += stride) {
        sum += data[k] + data[k + 4] + data[k + 8] + data[k + 12]
        noise += Math.abs(data[k] - data[k + 4]) + Math.abs(data[k + 8] - data[k + 12])
      }
      if (prior >= 0 && Math.abs(sum - prior) > Math.max(16 * 22, 2 * (noise + priorNoise)) && ++edges >= 4)
        return true
      prior = last
      last = sum
      priorNoise = lastNoise
      lastNoise = noise
    }
  }
  return false
}

// Prefer the printed frame when both a QR and a frame are visible, then
// stick with the chosen target, even when the contour is interrupted.
export function createScanner() {
  const overview = createDetector()
  const cropped = createDetector(true)
  let scans = 0,
    reference,
    displaced
  return function scan({ image, detail, anchor, cropOnly, expand, focus }, requestDetail = () => {}) {
    if (!anchor?.printed || (!anchor.confirmed && !anchor.fromCode)) reference = null
    if (!cropOnly && detail && !hasContrast(detail.image)) detail = null
    const previous = displaced
    displaced = null
    const accept = (hit) => !anchor || sameCard(anchor, hit)
    function locked(frame, region) {
      const hit = orient(frame, image, region, anchor)
      // During a pan allow the next crop to cover a larger displacement.
      // Use hysteresis to keep the sampling scale stable near the threshold.
      if (anchor && cropOnly) {
        const dx = hit.x - anchor.x,
          dy = hit.y - anchor.y
        const step = Math.hypot(dx, (dy * image.height) / image.width)
        if (step > hit.size * (anchor.shift ? 0.045 : 0.09)) {
          // Hint only: refine still measures all four edges from new pixels.
          const weight = Math.min(1, (hit.size * 0.22) / step)
          hit.shift = { x: dx * weight, y: dy * weight }
        }
      }
      if (!reference && hit.printed && hit.confirmed && hit.oriented) {
        reference = printPattern(hit, image, region)
      }
      return hit
    }
    let scanOverview = true
    if (anchor?.kind !== 'qr') {
      let frame = null
      let remote = null
      function candidate(hit, region) {
        if (accept(hit)) return true
        // Preserve the sharper measurement when the overview sees it too.
        if (!cropOnly && reference && (!remote || (region === remote.region && hit.size > remote.hit.size))) {
          remote = { hit, region }
        }
        return false
      }
      if (detail && anchor) {
        const prior =
          (cropOnly || (anchor.printed && !anchor.confirmed && !anchor.fromCode)) &&
          anchor.corners?.map((p) => ({
            x: ((p.x + (anchor.shift?.x ?? 0) - detail.x) / detail.w) * detail.image.width,
            y: ((p.y + (anchor.shift?.y ?? 0) - detail.y) / detail.h) * detail.image.height,
          }))
        const precise = cropped(detail.image, false, (hit) => candidate(detectDetail(detail, hit), detail), {
          previous: prior,
          tracking: cropOnly,
        })
        if (precise) frame = detectDetail(detail, precise)
      }
      if (frame) return locked(frame, detail)
      if (cropOnly) {
        image = expand?.()
        if (!image) return null
        cropOnly = false
        detail = null
      }
      scanOverview = hasContrast(image)
      if (scanOverview) frame = overview(image, false, candidate, { search: !!detail && !anchor })
      if (frame) {
        const inside =
          detail &&
          frame.corners.every(
            ({ x, y }) =>
              x >= detail.x && x < detail.x + detail.w && y >= detail.y && y < detail.y + detail.h,
          )
        if (inside && !anchor) frame = refineRegion(frame, image, detail)
        return locked(frame, inside ? detail : null)
      }
      if (remote) {
        if (!remote.region && focus) {
          remote.region = focus(remote.hit)
          if (remote.region) remote.hit = refineRegion(remote.hit, image, remote.region)
        }
        const hit = orient(remote.hit, image, remote.region, null)
        if (hit.printed) requestDetail({ x: hit.x, y: hit.y, size: hit.size })
        if (hit.printed && hit.oriented) {
          const ink = printPattern(hit, image, remote.region)
          if (ink && ink.reduce((sum, v, i) => sum + v * reference[i], 0) > 0.48) {
            // Two independent reads, with the original still preferred.
            if (previous && sameCard(previous, hit)) {
              return { ...hit, confirmed: true, reacquired: true }
            }
            displaced = hit
            return null
          }
        }
      }
      if (detail && !anchor) {
        const small = cropped(detail.image, false)
        if (small) frame = detectDetail(detail, small)
      }
      if (frame) return locked(frame, detail)
      if (anchor && !detail) return null
    }
    const qr = detail && detectDetail(detail)
    if (qr && accept(qr)) return qr
    // A locked frame only needs the high-resolution crop on a miss.
    if (anchor?.kind === 'frame' || (!anchor && ++scans % 4 !== 0)) return null
    if (!scanOverview) return null
    const fullQR = readQR(image)
    return fullQR && accept(fullQR) ? fullQR : null
  }
}
