import { cover, samplePlan, readPixels } from './sampling.js'
export { cover, detailRegion } from './sampling.js'

const trackingInterval = 14

export function drawVideo(ctx, video, ratio) {
  const { width, height } = ctx.canvas
  const source = cover(video.videoWidth, video.videoHeight, ratio ?? width / height, 1)
  ctx.drawImage(video, ...source, 0, 0, width, height)
}

// At most one outstanding frame per detector. Even if hand inference stalls,
// the camera and marker continue to update.
class Detector {
  constructor(name, receive, fail) {
    this.receive = receive
    this.fail = fail
    this.next = Infinity
    this.name = name
    this.buffers = {}
    this.detailAt = 0
    this.slowFrames = 0
    this.misses = 0
    // The hand worker also has to fetch its model and WASM on a cold start.
    this.timeout = setTimeout(() => this.abort(), name === 'hand' ? 100000 : 30000)
    try {
      this.worker = new Worker(
        name === 'marker' ? './dist/marker.worker.js?v=detect4' : './dist/hand.worker.js',
      )
      this.worker.onerror = () => this.abort()
      this.worker.onmessage = ({ data }) => {
        if (this.closed) return
        if (data.usePage && this.name === 'hand') return this.usePage()
        if (data.error) return this.abort()
        clearTimeout(this.timeout)
        this.busy = false
        if (data.usePixels) {
          this.frames = false
          this.next = 0
          return
        }
        if (data.ready) {
          this.frames = data.frames && typeof VideoFrame === 'function'
          this.next = 0
        } else {
          // Some GPUs serialize video transfers behind rendering. A small
          // pixel buffer wins there. Ignore the one-time model warmup.
          const end = performance.now()
          const elapsed = end - data.time
          const hand = this.name === 'hand'
          if (this.frames && this.warmedUp) {
            // Don't move work onto the UI thread because a full search or
            // QR decode was slow. Measure just the worker's video readback.
            const slow = hand ? elapsed > 160 : data.readMs > 45
            this.slowFrames = slow ? this.slowFrames + 1 : 0
            if (this.slowFrames >= 2) this.frames = false
          }
          if (hand) {
            this.idle = !data.tip
            // Leave time for camera updates on CPU-bound devices.
            const rest = Math.min(260, elapsed * (this.idle ? 1 : 0.5))
            this.next = Math.max(this.next, end + rest)
          }
          this.warmedUp = true
        }
        // The lock owns the target, including across missed frames.
        const anchor = this.receive(data, this.frameAt, this.wait)
        if (this.name === 'marker' && !data.ready) {
          this.anchor = anchor
          this.frameMiss = anchor?.kind === 'frame' && (!data.marker || data.marker.fromCode)
          this.focus = this.frameMiss && !data.marker ? data.search : null
          this.misses = this.frameMiss ? this.misses + 1 : 0
          // Recover a moving print on the next video frame. Don't carry
          // the slow search timer past a successful detection either.
          if (this.quickRetry && !anchor.fromCode) {
            this.next = Math.min(this.next, data.time + trackingInterval)
          }
          this.retry(performance.now())
        }
      }
    } catch {
      queueMicrotask(() => this.abort())
    }
  }

  async usePage() {
    this.worker.terminate()
    this.worker = null
    try {
      const source = new URL('./dist/hand.js', document.baseURI)
      const { openHand } = await import(source.href)
      if (this.closed) return
      const hand = await openHand(document.createElement('canvas'), new URL('.', source).href.slice(0, -1))
      if (this.closed) return hand.close()
      clearTimeout(this.timeout)
      this.hand = hand
      this.next = 0
      this.receive({ ready: true })
    } catch {
      this.abort()
    }
  }

  get quickRetry() {
    // Allow both confirmation reads before backing off on an absent card.
    return this.anchor?.kind === 'frame' && this.misses < (this.focus ? 5 : 3)
  }

  // Store only a reference to the live element, never a queue of old pixels.
  // Drain on the worker reply so one slow scan doesn't delay every later one.
  retry(now) {
    const pending = this.pending
    if (!pending || this.busy || now < this.next) return
    this.pending = null
    if (now - pending.time < 24 && pending.video.readyState >= 2) {
      this.send(pending.video, now, pending.ratio, pending.frameAt, now - pending.time)
    }
  }

  send(video, now, ratio, frameAt = now, wait = 0) {
    this.pending = null
    if (this.busy || now < this.next || this.closed) {
      if (!this.closed && this.name === 'marker' && this.quickRetry) {
        this.pending = { video, ratio, frameAt, time: now }
      }
      return
    }
    // A single in-flight job owns this timestamp. Keep the worker's send
    // time separate so retries don't count as slow GPU transfers.
    this.frameAt = frameAt
    this.wait = wait
    const plan = samplePlan(
      this.name,
      video.videoWidth,
      video.videoHeight,
      ratio,
      this.anchor,
      this.frameMiss,
      now >= this.detailAt,
      this.focus,
    )
    if (plan.detail) this.detailAt = now + 230
    // Don't spend the whole CPU budget looking for an absent hand.
    const recovering = this.frameMiss || this.anchor?.kind === 'qr'
    const interval =
      this.name === 'hand' ? (this.idle ? 150 : 72) : plan.cropOnly ? trackingInterval : recovering ? 96 : 56
    this.next = now + interval
    this.busy = true
    try {
      if (this.hand) {
        const { image } = readPixels(this.buffers, video, plan)
        // When workers lack WebGL, leave at least two inference durations
        // free between calls so camera animation and touches stay responsive.
        const start = performance.now()
        const tip = this.hand.detect(image, now)
        const end = performance.now()
        this.next = end + Math.max(120, 2 * (end - start))
        this.busy = false
        this.receive({ tip, time: now })
        return
      }
      // Pass a reference to the camera frame instead of forcing a synchronous
      // GPU readback on the UI thread. Older WebKit still accepts ImageData.
      if (this.frames) {
        let frame
        try {
          frame = new VideoFrame(video)
          this.worker.postMessage({ frame, plan, time: now }, [frame])
        } catch {
          frame?.close()
          this.frames = false
        }
      }
      if (!this.frames) {
        const data = readPixels(this.buffers, video, plan)
        const transfer = []
        if (data.image.data) transfer.push(data.image.data.buffer)
        if (data.detail) transfer.push(data.detail.image.data.buffer)
        this.worker.postMessage({ ...data, time: now }, transfer)
      }
      // MediaPipe allocates and compiles on its first video frame, even
      // after it reports the model ready. Don't abandon slow cold starts.
      const cold = this.name === 'hand' && !this.warmedUp
      this.timeout = setTimeout(() => this.abort(), cold ? 30000 : 6000)
    } catch {
      this.abort()
    }
  }

  abort() {
    if (this.closed) return
    this.close()
    this.fail()
  }

  close() {
    clearTimeout(this.timeout)
    this.closed = true
    this.pending = null
    this.worker?.terminate()
    try {
      this.hand?.close()
    } catch {
      /* The GPU context may already be gone. */
    }
    for (const ctx of Object.values(this.buffers)) ctx.canvas.width = 1
  }
}

export class Camera {
  constructor(video, callbacks) {
    this.video = video
    this.callbacks = callbacks
    this.ticket = 0
  }

  async start() {
    this.stop()
    const id = this.ticket
    const timer = setTimeout(() => {
      if (id !== this.ticket) return
      this.stop()
      this.callbacks.error('カメラの起動に時間がかかっています。許可設定を確認してね。')
    }, 22000)
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('unavailable')
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 } },
        audio: false,
      })
      if (id !== this.ticket) {
        stream.getTracks().forEach((track) => track.stop())
        return false
      }
      this.video.srcObject = stream
      stream.getVideoTracks()[0].onended = () => {
        if (this.ticket !== id) return
        this.stop()
        this.callbacks.error('カメラが停止しました。もう一度起動してね。')
      }
      await this.video.play()
      if (id !== this.ticket) return false
      this.active = true
      if (this.video.requestVideoFrameCallback) {
        const presented = (_, metadata) => {
          if (id !== this.ticket) return
          this.presented = metadata.presentedFrames
          // Velocity belongs to the source video timeline. A delayed display
          // callback need not mean the camera moved faster on the next frame.
          this.frameAt = Number.isFinite(metadata.mediaTime)
            ? metadata.mediaTime * 1000
            : metadata.presentationTime
          this.fresh = true
          this.videoCallback = this.video.requestVideoFrameCallback(presented)
          if (this.marker?.frames && this.ratio && !this.callbacks.paused?.()) {
            this.tick(performance.now(), this.ratio)
          }
        }
        this.videoCallback = this.video.requestVideoFrameCallback(presented)
      }
      return true
    } catch (error) {
      if (id === this.ticket) {
        this.stop()
        this.callbacks.error(
          !window.isSecureContext
            ? 'カメラは HTTPS のページで使えるよ。'
            : !navigator.mediaDevices?.getUserMedia
              ? 'このブラウザではカメラが使えません。SafariかChromeで開いてね。'
              : error.name === 'NotFoundError'
                ? 'カメラが見つかりません。カメラのある端末で開いてね。'
                : error.name === 'NotAllowedError'
                  ? '「カメラで召喚する」を押して、ブラウザでカメラを許可してね。'
                  : 'カメラを起動できませんでした。別のアプリで使用中か確認してね。',
        )
      }
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  track(name, enable) {
    this[name]?.close()
    this[name] = null
    if (enable && this.active) {
      this[name] = new Detector(name, this.callbacks[name], this.callbacks[name + 'Error'])
    }
  }

  tick(now, ratio) {
    if (!this.active || this.video.readyState < 2) return
    this.ratio = ratio
    // currentTime can advance on every display refresh with no new pixels.
    if (
      !this.fresh &&
      (this.time === this.video.currentTime || (this.videoCallback != null && now - this.sampledAt < 180))
    ) {
      this.marker?.retry?.(now)
      return
    }
    // If callbacks stall, advance the last media timestamp by elapsed
    // time. Switching to the page clock here can jump by several seconds.
    const frameAt =
      this.fresh || this.frameAt == null ? (this.frameAt ?? now) : this.frameAt + (now - this.sampledAt)
    this.frameAt = frameAt
    this.fresh = false
    this.sampledAt = now
    this.time = this.video.currentTime
    this.marker?.send(this.video, now, ratio, frameAt)
    if (!this.marker || this.marker.anchor) this.hand?.send(this.video, now, ratio)
  }

  stop() {
    this.ticket++
    this.active = false
    this.time = -1
    this.fresh = false
    this.frameAt = null
    this.ratio = null
    this.sampledAt = -Infinity
    this.presented = null
    if (this.videoCallback != null) this.video.cancelVideoFrameCallback?.(this.videoCallback)
    this.videoCallback = null
    this.video.srcObject?.getTracks().forEach((track) => track.stop())
    this.video.srcObject = null
    this.track('marker', false)
    this.track('hand', false)
  }
}
