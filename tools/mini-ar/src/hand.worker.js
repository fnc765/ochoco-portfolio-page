import { openHand } from './hand.js'

// Classic worker: the MediaPipe WASM bootstrap uses importScripts on Safari.
let detector
async function start() {
  // Some WebKit builds expose OffscreenCanvas but WebGL only on the page.
  let canvas
  try {
    canvas = new OffscreenCanvas(1, 1)
    if (!canvas.getContext('webgl2')) return self.postMessage({ usePage: true })
  } catch {
    return self.postMessage({ usePage: true })
  }
  detector = await openHand(canvas, new URL('.', self.location).href.slice(0, -1))
  self.postMessage({ ready: true })
}
self.onmessage = ({ data: { image, time } }) => {
  try {
    self.postMessage({ tip: detector.detect(image, time), time })
  } catch {
    self.postMessage({ error: true })
  }
}
start().catch(() => self.postMessage({ error: true }))
