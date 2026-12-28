import test from 'node:test'
import assert from 'node:assert/strict'
import { Camera } from '../src/camera.js'
import { CardLock } from '../src/tracking.js'

test('a faster display does not rescan old pixels, and the hand waits for a marker', () => {
  const video = { readyState: 2, currentTime: 0 }
  const camera = new Camera(video, {})
  let markers = 0,
    hands = 0
  camera.active = true
  camera.videoCallback = 1
  camera.marker = { send: () => markers++ }
  camera.hand = { send: () => hands++ }
  camera.tick(0, 0.5)
  video.currentTime = 0.016
  camera.tick(16, 0.5)
  assert.equal(markers, 1)
  assert.equal(hands, 0)

  camera.marker.anchor = { kind: 'frame' }
  camera.fresh = true
  camera.tick(33, 0.5)
  camera.tick(50, 0.5)
  assert.equal(markers, 2)
  assert.equal(hands, 1)

  // Resume sampling if a browser stops delivering video frame callbacks.
  video.currentTime = 0.25
  camera.tick(250, 0.5)
  assert.equal(markers, 3)
  assert.equal(hands, 2)
  camera.marker = null
  camera.videoCallback = null
  video.currentTime = 0.28
  camera.tick(280, 0.5)
  camera.tick(297, 0.5)
  assert.equal(hands, 3)
})

test('a stalled worker never queues stale frames and slow transfers switch to one pixel crop', (t) => {
  const samples = []
  const worker = globalThis.Worker
  const videoFrame = globalThis.VideoFrame
  const video = { readyState: 2, videoWidth: 720, videoHeight: 1440 }
  const target = { kind: 'frame', x: 0.5, y: 0.5, size: 0.3, confirmed: true, printed: true }
  const lock = new CardLock()
  const camera = new Camera(video, {
    marker(data) {
      if (!data.ready) lock.sample(data.marker, performance.now())
      return lock.anchor
    },
    markerError: assert.fail,
  })
  t.after(() => {
    camera.stop()
    globalThis.Worker = worker
    globalThis.VideoFrame = videoFrame
  })
  globalThis.VideoFrame = class {}
  globalThis.Worker = class {
    postMessage(sample) {
      samples.push(sample)
    }
    terminate() {}
  }
  camera.active = true
  camera.track('marker', true)
  const reply = (data) => camera.marker.worker.onmessage({ data })
  const tick = (time) => {
    video.currentTime = time / 1000
    camera.tick(time, 0.5)
  }
  reply({ ready: true, frames: true })
  for (let i = 0; i < 3; i++) {
    tick(i * 100)
    tick(i * 100 + 66)
    assert.equal(samples.length, i + 1)
    assert.ok(samples[i].frame)
    reply({ marker: target, time: performance.now() - 90 })
  }
  camera.marker.buffers.detail = {
    canvas: {},
    drawImage() {},
    getImageData: () => ({ data: new Uint8ClampedArray(256 * 256 * 4) }),
  }
  tick(300)
  assert.equal(samples[3].cropOnly, true)
  assert.ok(samples[3].detail.image.data)
  assert.equal(samples[3].image.data, undefined)
  reply({ marker: null, time: performance.now() })
  assert.equal(camera.marker.frameMiss, true)
})

test('a fresh frame blocked by a scan is retried once with its own presentation time', (t) => {
  const submitted = [],
    received = []
  const anchor = { kind: 'frame', x: 0.5, y: 0.5, size: 0.3 }
  const video = { readyState: 2, videoWidth: 720, videoHeight: 1440, currentTime: 0 }
  const camera = new Camera(video, {
    marker(data, frameAt) {
      if (data.ready) return null
      received.push(frameAt)
      return anchor
    },
    markerError: assert.fail,
  })
  const { Worker, VideoFrame } = globalThis
  t.after(() => {
    camera.stop()
    Object.assign(globalThis, { Worker, VideoFrame })
  })
  globalThis.VideoFrame = class {}
  globalThis.Worker = class {
    postMessage(sample) {
      submitted.push(sample.time)
    }
    terminate() {}
  }
  camera.active = true
  camera.videoCallback = 1
  camera.track('marker', true)
  const reply = (data = { marker: anchor, time: performance.now() }) =>
    camera.marker.worker.onmessage({ data })
  const present = (at, now) => {
    camera.fresh = true
    camera.frameAt = at
    camera.tick(now, 0.5)
  }
  reply({ ready: true, frames: true })
  present(0, 0) // Acquire the frame before testing the faster crop interval.
  reply()
  submitted.length = received.length = 0
  present(102, 110)
  reply()
  present(122, 126) // 22 ms scan interval has not elapsed.
  camera.tick(143, 0.5)
  present(150, 157) // Worker still processing the second frame.
  present(166, 173) // The newest frame supersedes the blocked one.
  reply()
  camera.tick(190, 0.5)
  reply()
  camera.tick(207, 0.5)
  assert.deepEqual(submitted, [110, 143, 190])
  assert.deepEqual(received, [102, 122, 166])
  present(210, 215)
  present(227, 231)
  reply()
  camera.tick(265, 0.5) // No late retry after a long stall.
  assert.deepEqual(submitted, [110, 143, 190, 215])
})
