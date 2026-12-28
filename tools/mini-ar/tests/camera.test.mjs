import test from 'node:test'
import assert from 'node:assert/strict'
import { Camera } from '../src/camera.js'
import { samplePlan, unpack } from '../src/sampling.js'
import { CardLock } from '../src/tracking.js'

test('worker keeps a single frame open through a retry and releases it even on read failure', (t) => {
  const { OffscreenCanvas, self } = globalThis
  t.after(() => {
    globalThis.OffscreenCanvas = OffscreenCanvas
    globalThis.self = self
  })
  const anchor = { kind: 'frame', confirmed: true, printed: true, x: 0.25, y: 0.55, size: 0.24 }
  const plan = samplePlan('marker', 720, 1280, 720 / 1280, anchor)
  const events = []
  globalThis.OffscreenCanvas = class {
    getContext() {
      return {
        canvas: this,
        drawImage(frame, x, y, width) {
          assert.ok(!frame.closed)
          events.push(width)
          if (frame.fail && width === frame.displayWidth) throw new Error('unavailable')
        },
        getImageData: () => ({}),
      }
    }
  }
  globalThis.self = { postMessage: (msg) => events.push(msg) }
  const makeFrame = () => ({
    displayWidth: 720,
    displayHeight: 1280,
    close() {
      this.closed = true
      events.push('close')
    },
  })
  const frame = makeFrame()
  assert.equal(
    unpack({ frame, plan }, (sample) => {
      assert.ok(sample.expand())
      assert.ok(sample.focus({ ...anchor, x: 0.75 }).x > 0.5)
      return 'ok'
    }),
    'ok',
  )
  assert.deepEqual(events, [plan.detail.source[2], 720, plan.detail.source[2], 'close'])
  events.length = 0
  assert.equal(
    unpack({ frame: { ...makeFrame(), fail: true }, plan }, (sample) => {
      sample.expand()
      return 'ignore'
    }),
    null,
  )
  assert.deepEqual(events, [plan.detail.source[2], 720, 'close', { usePixels: true }])
})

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
  let clock = 0
  t.mock.method(performance, 'now', () => clock)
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
    clock = time
    video.currentTime = time / 1000
    camera.tick(time, 0.5)
  }
  reply({ ready: true, frames: true })
  for (let i = 0; i < 5; i++) {
    tick(i * 100)
    tick(i * 100 + 66)
    assert.equal(samples.length, i + 1)
    assert.ok(samples[i].frame)
    // A long QR search or CPU stall alone is not a slow video transfer.
    clock = i * 100 + 94
    reply({ marker: target, time: i * 100, readMs: i < 3 ? 3 : 70 })
  }
  camera.marker.buffers.detail = {
    canvas: {},
    drawImage() {},
    getImageData: () => ({ data: new Uint8ClampedArray(256 * 256 * 4) }),
  }
  tick(500)
  assert.equal(samples[5].cropOnly, true)
  assert.ok(samples[5].detail.image.data)
  assert.equal(samples[5].image.data, undefined)
  const search = { x: 0.75, y: 0.6, size: 0.25 }
  camera.marker.buffers.overview = camera.marker.buffers.detail
  reply({ marker: null, time: performance.now(), search })
  assert.equal(camera.marker.frameMiss, true)
  tick(540)
  assert.equal(samples[6].anchor, target)
  assert.ok(samples[6].image.data)
  assert.ok(Math.abs(samples[6].detail.x + samples[6].detail.w / 2 - search.x) < 0.002)
  reply({ marker: target, time: performance.now() })
  tick(580)
  assert.equal(samples[7].cropOnly, true)
  assert.ok(Math.abs(samples[7].detail.x + samples[7].detail.w / 2 - target.x) < 0.002)
})

test('a fresh frame blocked by a scan is retried once with its own presentation time', (t) => {
  let clock = 0
  t.mock.method(performance, 'now', () => clock)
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
  const reply = (at, marker = anchor) => {
    clock = at
    camera.marker.worker.onmessage({ data: { marker, time: submitted.at(-1) } })
  }
  const present = (at, now) => {
    camera.fresh = true
    camera.frameAt = at
    camera.tick(now, 0.5)
  }
  camera.marker.worker.onmessage({ data: { ready: true, frames: true } })
  present(0, 0) // Acquire the frame before testing the faster crop interval.
  reply(10)
  submitted.length = received.length = 0
  present(102, 110)
  reply(117)
  present(122, 126)
  camera.tick(143, 0.5)
  present(150, 157) // Worker still processing the second frame.
  present(166, 173) // The newest frame supersedes the blocked one.
  reply(181) // Drain immediately on reply rather than waiting for the next paint.
  assert.deepEqual(submitted, [110, 126, 181])
  camera.tick(190, 0.5)
  reply(200)
  camera.tick(207, 0.5)
  assert.deepEqual(submitted, [110, 126, 181])
  assert.deepEqual(received, [102, 122, 166])
  present(210, 215)
  present(227, 231)
  reply(263, null)
  camera.tick(265, 0.5) // No late retry after a long stall.
  assert.deepEqual(submitted, [110, 126, 181, 215])
  present(266, 270)
  reply(282)
  present(299, 303) // Recovery cleared the 96 ms search timer.
  assert.deepEqual(submitted.slice(-2), [270, 303])
  present(330, 336)
  camera.stop()
  assert.equal(submitted.length, 6)
})

test('video callbacks dispatch before the next paint and preserve the source timestamp', async (t) => {
  const stream = { getVideoTracks: () => [{}], getTracks: () => [] }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => stream } },
  })
  let callback,
    paused = false
  const video = {
    readyState: 2,
    currentTime: 0,
    play: async () => {},
    requestVideoFrameCallback(fn) {
      callback = fn
      return 1
    },
  }
  const sent = []
  const camera = new Camera(video, { paused: () => paused, error: assert.fail })
  t.after(() => {
    camera.stop()
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    else delete globalThis.navigator
  })
  assert.ok(await camera.start())
  camera.tick(10, 0.5)
  camera.marker = { frames: true, close() {}, send: (_v, _t, _r, at) => sent.push(at) }
  const metadata = { mediaTime: 0.42, presentationTime: performance.now() }
  callback(performance.now(), metadata)
  assert.deepEqual(sent, [420])
  camera.tick(performance.now(), 0.5)
  assert.deepEqual(sent, [420])
  paused = true
  callback(performance.now(), { mediaTime: 0.46 })
  camera.stop()
  callback(performance.now(), { mediaTime: 0.5 })
  assert.deepEqual(sent, [420])
})

test('a stalled video callback keeps predictions on the media timeline', () => {
  const video = { readyState: 2, currentTime: 1.1 }
  const camera = new Camera(video, {})
  const times = []
  camera.active = camera.fresh = true
  camera.videoCallback = 1
  camera.frameAt = 1100
  camera.marker = { send: (_video, _now, _ratio, at) => times.push(at) }
  camera.tick(9200, 0.5)
  video.currentTime = 1.3
  camera.tick(9400, 0.5)
  camera.fresh = true
  camera.frameAt = 1333
  camera.tick(9435, 0.5)
  assert.deepEqual(times, [1100, 1300, 1333])
})
