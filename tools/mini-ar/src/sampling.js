// The same cover crop is used by the video, marker detector, fingertip and photo.
export function cover(sw, sh, width, height) {
  const factor = Math.max(width / sw, height / sh)
  const w = width / factor,
    h = height / factor
  return [(sw - w) / 2, (sh - h) / 2, w, h]
}

// A small printed marker needs more pixels than the downscaled overview.
// Crop the native video at the finder, then follow the last successful center.
export function detailRegion(sw, sh, ratio, last) {
  const [left, top, width, height] = cover(sw, sh, ratio, 1)
  const edge = Math.min(
    width,
    height,
    Math.round(
      Math.max(
        220,
        last ? Math.min(width, height) * 0.36 : Math.min(480, Math.min(width, height) * 0.77),
        (last?.size ?? 0) * width * (last?.shift ? 2.1 : 1.65),
      ),
    ),
  )
  // Align the crop to actual camera pixels. Subpixel resampling smears
  // nearby modules when a printed QR is only about two pixels per module.
  const offset = (start, length, center = 0.5) =>
    Math.min(length - edge, Math.max(0, Math.floor(start + length * center - edge / 2) - start))
  const x = offset(left, width, last?.x)
  const y = offset(top, height, last?.y)
  return {
    source: [left + x, top + y, edge, edge],
    edge: Math.round(Math.min(edge, 480)),
    x: x / width,
    y: y / height,
    w: edge / width,
    h: edge / height,
  }
}

// Keep the overview for acquisition and recovery. Once the outside border
// is locked, a single square around the last detection is sufficient.
export function samplePlan(name, sw, sh, ratio, anchor, miss, search, retry) {
  const length = name === 'hand' ? 384 : 480
  const width = 2 * Math.round((length * Math.min(1, ratio)) / 2)
  const height = 2 * Math.round((length * Math.min(1, 1 / ratio)) / 2)
  const cropOnly =
    name === 'marker' && anchor?.kind === 'frame' && !miss && (!anchor.printed || anchor.confirmed)
  // A displaced candidate gets pixels, never ownership of the lock.
  let focus = miss && retry ? retry : anchor
  if (cropOnly && anchor.shift) {
    // Leave room for a reversal while keeping the leading edge in view.
    focus = { ...anchor, x: anchor.x + anchor.shift.x * 0.65, y: anchor.y + anchor.shift.y * 0.65 }
  }
  const detail = name === 'marker' && (anchor || search) ? detailRegion(sw, sh, ratio, focus) : null
  // Upsampling tiny native crops can turn the sample heart into a QR border.
  if (cropOnly) detail.edge = Math.min(256, detail.edge)
  return { width, height, source: cover(sw, sh, ratio, 1), cropOnly, detail, anchor }
}

export function readPixels(buffers, video, plan) {
  const { width, height, source, cropOnly, detail, anchor } = plan
  function read(key, bounds, w, h) {
    if (!buffers[key]) {
      const canvas =
        typeof document === 'undefined' ? new OffscreenCanvas(w, h) : document.createElement('canvas')
      buffers[key] = canvas.getContext('2d', { willReadFrequently: true, alpha: false })
    }
    const ctx = buffers[key]
    // Grow once for tracking. A larger acquisition buffer can be reused:
    // only the exact rectangle just drawn will be read and transferred.
    const minimum = key === 'detail' ? 256 : 0
    if (ctx.canvas.width < w) ctx.canvas.width = Math.max(minimum, w)
    if (ctx.canvas.height < h) ctx.canvas.height = Math.max(minimum, h)
    ctx.drawImage(video, ...bounds, 0, 0, w, h)
    return ctx.getImageData(0, 0, w, h)
  }
  const image = cropOnly ? { width, height } : read('overview', source, width, height)
  const sample = { image, anchor, cropOnly }
  if (detail) {
    const { source, edge, ...region } = detail
    sample.detail = { ...region, image: read('detail', source, edge, edge) }
  }
  return sample
}

const buffers = {}
export const frames = typeof VideoFrame === 'function' && typeof OffscreenCanvas === 'function'

// Keep a transferred frame alive only for the synchronous detector call.
// A miss can then use the overview and one new native crop immediately.
export function unpack(data, consume = (sample) => sample, patch) {
  if (!data.frame) return consume(data)
  const { frame, plan } = data
  let failed = false
  function read(bounds) {
    try {
      return readPixels(buffers, frame, bounds)
    } catch {
      // Some browsers transfer frames but cannot draw them on a worker.
      failed = true
      return null
    }
  }
  try {
    const sample = patch ?? read(plan)
    if (!sample) return null
    if (plan.cropOnly && plan.anchor?.confirmed && plan.anchor.printed) {
      sample.expand = () => read({ ...plan, cropOnly: false, detail: null })?.image
      sample.focus = (hit) => {
        const ratio = plan.source[2] / plan.source[3]
        const detail = detailRegion(frame.displayWidth, frame.displayHeight, ratio, hit)
        return read({ ...plan, detail })?.detail
      }
    }
    const result = consume(sample)
    return failed ? null : result
  } finally {
    frame.close()
    if (failed) self.postMessage({ usePixels: true })
  }
}
