// Use placeholders for private files so the packaging test also runs on pull requests.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { files } from '../mini-ar/assets.mjs'

test('only the approved runtime files enter the public root', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pages-test-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const tracked = execFileSync('git', ['ls-files', '-z', '--', 'particleAnimation/'], { encoding: 'utf8' })
    .split('\0').filter(Boolean).map(path => path.slice('particleAnimation/'.length))
  const assets = Object.entries(files).flatMap(([dir, names]) => names.map(name => 'mini-ar/' + dir + '/' + name))
  const bundle = ['app.js', 'hand.js', 'hand.worker.js', 'marker.worker.js', 'hand_landmarker.task', 'licenses.txt',
    'vision_wasm_internal.js', 'vision_wasm_internal.wasm', 'vision_wasm_nosimd_internal.js',
    'vision_wasm_nosimd_internal.wasm'].map(name => 'mini-ar/dist/' + name)

  for (const path of [...tracked, ...assets, ...bundle, 'wrangler.toml', 'mini-ar/models/unlisted.glb', '.dev.vars']) {
    const file = join(cwd, 'particleAnimation', path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, path)
  }
  await mkdir(join(cwd, 'ohatsui/functions'), { recursive: true })
  await writeFile(join(cwd, 'ohatsui/functions/index.js'), 'fixture')
  await writeFile(join(cwd, 'ohatsui/auth.js'), 'auth-fixture')
  const env = { GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '17', GITHUB_RUN_ATTEMPT: '3' }
  execFileSync(process.execPath, [resolve('tools/deploy/stage.mjs')], { cwd, env })
  assert.equal(await readFile(join(cwd, 'pages-stage/auth.js'), 'utf8'), 'auth-fixture')
  const root = join(cwd, 'pages-stage/public')
  const publicFiles = (await readdir(root, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(root.length + 1))
  const site = tracked.filter(path => !/^print-photo\/(tests\/|\.gitignore|SPEC\.md|package.*\.json|.*\.config\.js)/.test(path))
  assert.deepEqual(publicFiles.sort(), [...site, ...assets, ...bundle, 'print-photo/version.json'].sort())
  const version = JSON.parse(await readFile(join(root, 'print-photo/version.json'), 'utf8'))
  assert.equal(version.revision, env.GITHUB_SHA)
  assert.equal(version.release, '17-3')
})
