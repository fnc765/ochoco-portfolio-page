// The same cover crop is used by the video, marker detector, fingertip and photo.
export function cover(sw, sh, width, height) {
  const factor = Math.max(width / sw, height / sh)
  const w = width / factor,
    h = height / factor
  return [(sw - w) / 2, (sh - h) / 2, w, h]
}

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
    const canvas = document.createElement('canvas')
    this.ctx = canvas.getContext('2d', { willReadFrequently: true, alpha: false })
    this.detailAt = 0
    // The hand worker also has to fetch its model and WASM on a cold start.
    this.timeout = setTimeout(() => this.abort(), name === 'hand' ? 100000 : 30000)
    try {
      this.worker = new Worker('./dist/' + name + '.worker.js')
      this.worker.onerror = () => this.abort()
      this.worker.onmessage = ({ data }) => {
        if (this.closed) return
        if (data.usePage && this.name === 'hand') return this.usePage()
        if (data.error) return this.abort()
        clearTimeout(this.timeout)
        this.busy = false
        if (data.ready) this.next = 0
        else this.warmedUp = true
        // The lock owns the target, including across missed frames.
        const anchor = this.receive(data)
        if (this.name === 'marker') {
          this.anchor = anchor
          this.frameMiss = anchor?.kind === 'frame' && (!data.marker || data.marker.fromCode)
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

  send(video, now, ratio) {
    if (this.busy || now < this.next || this.closed) return
    const { canvas } = this.ctx
    const length = 480
    const width = 2 * Math.round((length * Math.min(1, ratio)) / 2)
    const height = 2 * Math.round((length * Math.min(1, 1 / ratio)) / 2)
    // A locked frame is cheap to track even at native resolution.
    // Reserve the lower rate for a full QR search or recovery.
    const anchor = this.anchor
    const fine =
      anchor &&
      (this.frameMiss ||
        anchor.kind === 'qr' ||
        anchor.size * width < 145 ||
        !anchor.oriented ||
        (anchor.printed && !anchor.confirmed))
    this.next = now + (this.name === 'hand' ? 75 : this.frameMiss || anchor?.kind === 'qr' ? 96 : 56)
    this.busy = true
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    try {
      drawVideo(this.ctx, video, ratio)
      const image = this.ctx.getImageData(0, 0, width, height)
      if (this.hand) {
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
      const transfer = [image.data.buffer]
      let detail
      if (this.name === 'marker' && (fine || (!anchor && now >= this.detailAt))) {
        this.detailAt = now + (fine ? 96 : 230)
        this.detail ??= document
          .createElement('canvas')
          .getContext('2d', { willReadFrequently: true, alpha: false })
        detail = sampleDetail(this.detail, video, ratio, anchor)
        transfer.push(detail.image.data.buffer)
      }
      this.worker.postMessage({ image, time: now, detail, anchor }, transfer)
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
    this.worker?.terminate()
    try {
      this.hand?.close()
    } catch {
      /* The GPU context may already be gone. */
    }
    this.ctx.canvas.width = 1
    if (this.detail) this.detail.canvas.width = 1
  }
}

// A small printed marker needs more pixels than the downscaled overview.
// Crop the native video at the finder, then follow the last successful center.
export function detailRegion(sw, sh, ratio, last) {
  const [left, top, width, height] = cover(sw, sh, ratio, 1)
  const edge = Math.min(
    width,
    height,
    Math.round(
      Math.max(220, Math.min(width, height) * (last ? 0.36 : 0.64), (last?.size ?? 0) * width * 1.65),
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

function sampleDetail(ctx, video, ratio, last) {
  const { source, edge, ...region } = detailRegion(video.videoWidth, video.videoHeight, ratio, last)
  if (ctx.canvas.width !== edge || ctx.canvas.height !== edge) {
    ctx.canvas.width = ctx.canvas.height = edge
  }
  ctx.drawImage(video, ...source, 0, 0, edge, edge)
  return { ...region, image: ctx.getImageData(0, 0, edge, edge) }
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
                  ? 'カメラがオフです。ブラウザでカメラを許可してね。'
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
    if (!this.active || this.video.readyState < 2 || this.time === this.video.currentTime) return
    this.time = this.video.currentTime
    this.marker?.send(this.video, now, ratio)
    this.hand?.send(this.video, now, ratio)
  }

  stop() {
    this.ticket++
    this.active = false
    this.time = -1
    this.video.srcObject?.getTracks().forEach((track) => track.stop())
    this.video.srcObject = null
    this.track('marker', false)
    this.track('hand', false)
  }
}
