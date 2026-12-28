import { createScanner } from './marker.js'
import { frames, unpack } from './sampling.js'

const scan = createScanner()
self.onmessage = ({ data }) => {
  const start = performance.now()
  const sample = unpack(data)
  const readMs = data.plan?.cropOnly ? performance.now() - start : 0
  if (!sample) return
  let search
  const marker = scan(sample, (region) => {
    search = region
  })
  self.postMessage({ marker, search, time: data.time, readMs })
}
self.postMessage({ ready: true, frames })
