import { createScanner } from './marker.js'
import { frames, unpack } from './sampling.js'

const scan = createScanner()
self.onmessage = ({ data }) => {
  const sample = unpack(data)
  if (sample) self.postMessage({ marker: scan(sample), time: data.time })
}
self.postMessage({ ready: true, frames })
