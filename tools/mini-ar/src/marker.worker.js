import { createScanner } from './marker.js'
import { frames, unpack } from './sampling.js'

const scan = createScanner()
self.onmessage = ({ data }) => {
  const start = performance.now()
  const result = unpack(data, (sample) => {
    const readMs = data.plan?.cropOnly ? performance.now() - start : 0
    let search
    const marker = scan(sample, (region) => {
      search = region
    })
    return { marker, search, time: data.time, readMs }
  })
  if (result) self.postMessage(result)
}
self.postMessage({ ready: true, frames })
