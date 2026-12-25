// The private checkout also contains source artwork. Only the files used by
// the browser may cross into the static site. This also runs on CI cache hits.
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { moves } from './src/motions.js'
import { outfits } from './src/outfits.js'

export const sourceRoot = fileURLToPath(new URL('../../assets/ochoco-mini/Web/mini-ar', import.meta.url))
const siteRoot = fileURLToPath(new URL('../../particleAnimation/mini-ar', import.meta.url))

export const files = {
  models: outfits.map(([name]) => name + '.glb'),
  looks: outfits.map(([name]) => name + '.png'),
  moves: Object.keys(moves).map((name) => name + '.webp'),
}

const signatures = {
  models: (data) => data.toString('ascii', 0, 4) === 'glTF' && data.readUInt32LE(8) === data.length,
  looks: (data) => data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a',
  moves: (data) => data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP',
}

export async function stageAssets(source = sourceRoot, destination = siteRoot) {
  if (!(await lstat(source).catch(() => null))?.isDirectory()) {
    throw new Error(
      'Web用素材がありません。リポジトリ直下で git submodule update --init -- assets/ochoco-mini を実行してください。',
    )
  }
  const pending = []
  for (const [folder, names] of Object.entries(files)) {
    const output = join(destination, folder)
    await mkdir(output, { recursive: true })
    if (!(await lstat(output)).isDirectory()) throw new Error('Unsafe output: ' + output)
    for (const entry of await readdir(output, { withFileTypes: true })) {
      if (!entry.isFile() || !names.includes(entry.name)) {
        throw new Error('Unexpected file in public output: ' + join(output, entry.name))
      }
    }
    for (const name of names) {
      const input = join(source, folder, name)
      if ((await realpath(input)) !== input || !(await lstat(input)).isFile()) {
        throw new Error('Expected a regular asset: ' + input)
      }
      const data = await readFile(input)
      if (!signatures[folder](data)) throw new Error('Invalid asset: ' + input)
      pending.push([join(output, name), data])
    }
  }
  // Validate the complete set before replacing the last working copy.
  for (const [file, data] of pending) await writeFile(file, data)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await stageAssets()
