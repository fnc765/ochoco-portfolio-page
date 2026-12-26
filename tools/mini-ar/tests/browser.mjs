import path from 'node:path'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
export const root = fileURLToPath(new URL('../../../particleAnimation/mini-ar/', import.meta.url))
export const url = 'https://chiffon.test/mini-ar/'
export const backdrop = new URL('../images/background.webp', url).href
export const chromeOptions = {
  executablePath: process.env.CHROME_BIN || undefined,
  args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--disable-dev-shm-usage'],
}

export async function local(page, initial = url) {
  await page.route('**/*', async (route) => {
    const u = route.request().url()
    if (u.startsWith('blob:')) return route.continue()
    if (u === backdrop) return route.fulfill({ path: path.resolve(root, '../images/background.webp') })
    if (!u.startsWith(url)) return route.abort()
    const file = path.resolve(root, u.slice(url.length).split('?')[0] || 'index.html')
    if (!file.startsWith(root)) return route.abort()
    try {
      await fs.access(file)
      return route.fulfill({ path: file })
    } catch {
      return route.fulfill({ status: 404, body: 'not found' })
    }
  })
  await page.goto(initial)
  await page.locator('body[data-outfit]').waitFor()
}
