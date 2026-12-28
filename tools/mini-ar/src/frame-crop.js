// The visible camera image may be rotated relative to the stored pixels.
// Return a square in storage coordinates and its exact on-screen location.
function cropBounds(frame, source) {
  const { visibleRect: visible, rotation = 0 } = frame
  const rotated = rotation === 90 || rotation === 270
  if (!visible || frame.flip || (!rotated && rotation !== 0 && rotation !== 180)) return
  const { width, height } = visible
  if (frame.displayWidth !== (rotated ? height : width) || frame.displayHeight !== (rotated ? width : height))
    return
  const [left, top, edge] = source
  // Subsampled chroma requires even coordinates. Leave large resizes
  // to the regular canvas path and bound the worker's retained buffer.
  const side = Math.ceil(edge / 2) * 2
  if (side > 512 || visible.x % 2 || visible.y % 2) return
  const even = (n) => Math.floor(n / 2) * 2
  let u = left,
    v = top
  if (rotation === 90) [u, v] = [top, height - left - side]
  if (rotation === 180) [u, v] = [width - left - side, height - top - side]
  if (rotation === 270) [u, v] = [width - top - side, left]
  const x = even(u),
    y = even(v)
  if (x < 0 || x + side > width || y < 0 || y + side > height) return
  const rect = { x: x + visible.x, y: y + visible.y, width: side, height: side }
  if (rotation === 90)
    return { rect, left: height - y - side, top: x, start: (side - 1) * side, dx: -side, dy: 1 }
  if (rotation === 180)
    return { rect, left: width - x - side, top: height - y - side, start: side * side - 1, dx: -1, dy: -side }
  if (rotation === 270) return { rect, left: y, top: width - x - side, start: side - 1, dx: side, dy: -1 }
  return { rect, left: x, top: y, start: 0, dx: 1, dy: side }
}

// One in-flight marker job owns both buffers. For YUV cameras the first
// plane already contains the brightness the edge detector needs.
export function frameReader() {
  let bytes = new Uint8Array(0),
    output = new Uint8ClampedArray(0),
    disabled = false
  return async function read({ frame, plan }) {
    if (!frame || !plan.cropOnly || disabled || !frame.copyTo) return
    const { format } = frame
    const luma = format === 'I420' || format === 'I420A' || format === 'NV12'
    const blue = format === 'BGRA' || format === 'BGRX'
    if (!luma && !blue && format !== 'RGBA' && format !== 'RGBX') return
    const bounds = cropBounds(frame, plan.detail.source)
    if (!bounds) return
    const { rect, left, top, start, dx, dy } = bounds
    const side = rect.width,
      length = side * side * 4
    const options = { rect }
    let plane
    try {
      const count = frame.allocationSize(options)
      if (bytes.length < count) bytes = new Uint8Array(count)
      plane = (await frame.copyTo(bytes, options))[0]
    } catch {
      // Some video surfaces are drawable but not CPU-readable.
      disabled = true
      return
    }
    if (plane?.stride !== side * (luma ? 1 : 4)) return
    let data
    if (!luma && !blue && dx === 1) {
      data = new Uint8ClampedArray(bytes.buffer, plane.offset, length)
    } else {
      if (output.length < length) output = new Uint8ClampedArray(length)
      data = output.subarray(0, length)
      const limited = luma && frame.colorSpace?.fullRange === false
      let i = 0
      for (let y = 0; y < side; y++) {
        let pixel = start + y * dy
        for (let x = 0; x < side; x++, pixel += dx, i += 4) {
          if (luma) {
            const lum = bytes[plane.offset + pixel]
            data[i] = data[i + 1] = data[i + 2] = limited ? ((lum - 16) * 255) / 219 : lum
          } else {
            const j = plane.offset + pixel * 4
            data[i] = bytes[j + (blue ? 2 : 0)]
            data[i + 1] = bytes[j + 1]
            data[i + 2] = bytes[j + (blue ? 0 : 2)]
          }
          data[i + 3] = 255
        }
      }
    }
    const [x, y, w, h] = plan.source
    return {
      image: { width: plan.width, height: plan.height },
      anchor: plan.anchor,
      cropOnly: true,
      detail: {
        image: { width: side, height: side, data },
        x: (left - x) / w,
        y: (top - y) / h,
        w: side / w,
        h: side / h,
      },
    }
  }
}
