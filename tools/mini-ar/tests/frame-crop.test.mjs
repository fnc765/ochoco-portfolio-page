import test from 'node:test'
import assert from 'node:assert/strict'
import { frameReader } from '../src/frame-crop.js'
import { unpack } from '../src/sampling.js'

// Six by four visible pixels inside a padded surface. Each luma value
// identifies a unique source pixel even after cropping and rotation.
function camera(format, rotation = 0) {
  const portrait = rotation % 180 !== 0
  const blue = format.startsWith('B')
  const luma = format.startsWith('I') || format === 'NV12'
  const frame = {
    format,
    rotation,
    visibleRect: { x: 2, y: 4, width: 6, height: 4 },
    displayWidth: portrait ? 4 : 6,
    displayHeight: portrait ? 6 : 4,
    allocationSize: () => 32,
    async copyTo(bytes, { rect }) {
      const { x, y, width, height } = rect
      assert.equal((x % 2) + (y % 2), 0)
      assert.equal(width, 2)
      assert.equal(height, 2)
      let index = 1
      for (let j = 0; j < height; j++) {
        for (let i = 0; i < width; i++) {
          const v = (y + j - 4) * 6 + (x + i - 2)
          if (luma) bytes[index++] = v
          else {
            bytes.set(blue ? [101, 99, v, 255] : [v, 99, 101, 255], index)
            index += 4
          }
        }
      }
      return [{ offset: 1, stride: luma ? width : width * 4 }]
    },
    close() {
      this.closed = true
    },
  }
  const plan = {
    cropOnly: true,
    source: [0, 0, frame.displayWidth, frame.displayHeight],
    detail: { source: [2, 0, 2, 2] },
  }
  return { frame, plan }
}

test('packed and planar camera crops use the same displayed coordinates in all four orientations', async () => {
  const read = frameReader()
  for (const [angle, expected] of [
    [0, [2, 3, 8, 9]],
    [90, [6, 0, 7, 1]],
    [180, [21, 20, 15, 14]],
    [270, [17, 23, 16, 22]],
  ]) {
    for (const format of ['RGBA', 'RGBX', 'BGRX', 'BGRA', 'I420', 'I420A', 'NV12']) {
      const data = camera(format, angle)
      const patch = await read(data)
      const { image, x, y, w, h } = unpack(data, (sample) => sample.detail, patch)
      assert.equal(data.frame.closed, true)
      assert.deepEqual(
        [x, y, w, h],
        [2 / data.frame.displayWidth, 0, 2 / data.frame.displayWidth, 2 / data.frame.displayHeight],
      )
      assert.deepEqual(Array.from(image.data.filter((_, i) => i % 4 === 0)), expected, format + ' ' + angle)
      if (format[0] === 'B') assert.deepEqual(Array.from(image.data.slice(1, 4)), [99, 101, 255])
    }
  }
})

test('unsupported or oversized crops fall back, and an unreadable surface is only tried once', async () => {
  const read = frameReader()
  const { frame, plan } = camera('NV12')
  for (const overrides of [{ flip: true }, { displayHeight: 44 }, { format: 'unknown' }]) {
    assert.equal(await read({ frame: { ...frame, ...overrides }, plan }), undefined)
  }
  assert.equal(await read({ frame, plan: { ...plan, cropOnly: false } }), undefined)
  assert.equal(await read({ frame, plan: { ...plan, detail: { source: [0, 0, 514, 514] } } }), undefined)
  let attempts = 0
  frame.copyTo = async () => {
    attempts++
    throw new Error('cannot read')
  }
  for (let i = 0; i < 2; i++) assert.equal(await read({ frame, plan }), undefined)
  assert.equal(attempts, 1)
})
