// Local HTTPS test origin is provided by an optional tailnet reverse proxy.
// Serve mini-ar plus the one background it shares with the portfolio.
import http from 'node:http'
import { readFile, realpath } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = await realpath(fileURLToPath(new URL('../../particleAnimation/mini-ar/', import.meta.url)))
const backdrop = resolve(root, '../images/background.webp')
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.txt': 'text/plain; charset=utf-8',
}

http
  .createServer(async (req, res) => {
    if (!['HEAD', 'GET'].includes(req.method)) return res.writeHead(405).end()
    try {
      let file = new URL(req.url, 'http://localhost').pathname
      if (file === '/') file = '/index.html'
      const type = types[extname(file)]
      if (!type) return res.writeHead(404).end()
      const shared = file === '/images/background.webp'
      const path = await realpath(shared ? backdrop : resolve(root, '.' + file))
      if (shared ? path !== backdrop : !path.startsWith(root + sep)) return res.writeHead(404).end()
      const data = await readFile(path)
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': data.length,
        'Cache-Control': type.startsWith('application/') ? 'private, max-age=3600' : 'no-cache',
        'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
      })
      res.end(req.method === 'HEAD' ? null : data)
    } catch {
      res.writeHead(404).end()
    }
  })
  .listen(Number(process.env.PORT || 18762), '127.0.0.1')
