import { createScanner } from './marker.js'
import { frames, unpack } from './sampling.js'

const scan = createScanner()
self.onmessage = ({ data }) => {
  const start = performance.now()
  const sample = unpack(data)
  const readMs = data.plan?.cropOnly ? performance.now() - start : 0
  if (sample) self.postMessage({ marker: scan(sample), time: data.time, readMs })
}
self.postMessage({ ready: true, frames })
