import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { files, sourceRoot, stageAssets } from '../assets.mjs'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mini-assets-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { source: join(dir, 'private'), output: join(dir, 'site') }
}

test('the release includes exactly the reviewed seven outfits and 24 move previews', () => {
  const approved = ['sailor', 'beret', 'maid', 'butterfly', 'emerald', 'snow', 'ghost']
  assert.deepEqual(files.models, approved.map((id) => id + '.glb'))
  assert.deepEqual(files.looks, approved.map((id) => id + '.png'))
  assert.equal(files.moves.length, 24)
})

test('a clean deployment stages only the named browser assets, with no private files', async (t) => {
  const { source, output } = await fixture(t)
  await cp(sourceRoot, source, { recursive: true })
  await writeFile(join(source, 'models', 'unpublished.glb'), 'not for publication')
  await writeFile(join(source, 'reference.zip'), 'private')
  await stageAssets(source, output)
  assert.deepEqual((await readdir(output)).sort(), ['looks', 'models', 'moves'])
  for (const [folder, names] of Object.entries(files)) {
    assert.deepEqual((await readdir(join(output, folder))).sort(), [...names].sort())
    for (const name of names) {
      assert.deepEqual(await readFile(join(output, folder, name)), await readFile(join(source, folder, name)))
    }
  }
})

test('missing or invalid private content cannot be hidden by a previous build', async (t) => {
  const { source, output } = await fixture(t)
  await stageAssets(sourceRoot, output)
  await assert.rejects(stageAssets(source, output), /git submodule update/)
  await cp(sourceRoot, source, { recursive: true })
  const sample = join(source, 'moves', 'wink.webp')
  await writeFile(sample, 'wrong file')
  await assert.rejects(stageAssets(source, output), /Invalid asset/)
  await rm(sample)
  await assert.rejects(stageAssets(source, output), /ENOENT/)
  assert.deepEqual(
    await readFile(join(output, 'moves', 'wink.webp')),
    await readFile(join(sourceRoot, 'moves', 'wink.webp')),
  )
})

test('reject linked private files and stale or linked destination folders', async (t) => {
  const { source, output } = await fixture(t)
  await cp(sourceRoot, source, { recursive: true })
  const sample = join(source, 'models', 'sailor.glb')
  await rm(sample)
  await symlink(join(source, 'models', 'maid.glb'), sample)
  await assert.rejects(stageAssets(source, output), /regular asset/)
  const models = join(output, 'models')
  await writeFile(join(models, 'unpublished.glb'), 'private')
  await assert.rejects(stageAssets(sourceRoot, output), /Unexpected file/)
  await rm(models, { recursive: true })
  await symlink(join(source, 'models'), models, 'dir')
  await assert.rejects(stageAssets(sourceRoot, output), /Unsafe output/)
})

test('a previous release cannot leave excluded models or previews in the output', async (t) => {
  const { output } = await fixture(t)
  await stageAssets(sourceRoot, output)
  for (const name of ['models/school.glb', 'looks/school.png', 'models/witch.glb', 'looks/witch.png']) {
    const file = join(output, name)
    await writeFile(file, 'previous release')
    await assert.rejects(stageAssets(sourceRoot, output), /Unexpected file/)
    await rm(file)
  }
})
