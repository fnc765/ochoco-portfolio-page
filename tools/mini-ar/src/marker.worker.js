import { frameReader } from './frame-crop.js'
import { createScanner } from './marker.js'
import { frames, unpack } from './sampling.js'

const scan = createScanner()
const read = frameReader()
self.onmessage = async ({ data }) => {
  const start = performance.now()
  const patch = await read(data)
  const result = unpack(
    data,
    (sample) => {
      const readMs = data.plan?.cropOnly ? performance.now() - start : 0
      let search
      const marker = scan(sample, (region) => {
        search = region
      })
      return { marker, search, time: data.time, readMs }
    },
    patch,
  )
  if (result) self.postMessage(result)
}
self.postMessage({ ready: true, frames })
