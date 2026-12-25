import { createScanner } from './marker.js'

const scan = createScanner()
self.onmessage = ({ data }) => {
  self.postMessage({ marker: scan(data), time: data.time })
}
self.postMessage({ ready: true })
