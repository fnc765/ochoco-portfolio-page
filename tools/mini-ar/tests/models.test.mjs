import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Vector3 } from 'three'
import { outfits } from '../src/stage.js'
import { solveReach } from '../src/reach.js'

test('each outfit is a portable rig with one texture, expressions and no external requests', async () => {
  assert.equal(outfits.length, 9)
  for (const [id] of outfits) {
    const root = new URL('../../../particleAnimation/mini-ar/', import.meta.url)
    const data = await readFile(new URL('models/' + id + '.glb', root))
    assert.equal(data.toString('ascii', 0, 4), 'glTF')
    const model = JSON.parse(data.toString('utf8', 20, 20 + data.readUInt32LE(12)))
    assert.equal(model.skins[0].joints.length, 33)
    assert.equal(model.images.length, 1)
    assert.equal(model.images[0].uri, undefined)
    assert.equal(model.buffers[0].uri, undefined)
    assert.equal(model.meshes.length, 1)
    for (const target of [
      'Blink',
      'Mouth_Fangs',
      'Eyes_Jito',
      'Expr_13_Smile',
      'Expr_14_WinkL',
      'Expr_12_Oops',
      'Expr_19_Pout',
      'Doze',
      'DozeClosed',
    ])
      assert.ok(model.meshes[0].extras.targetNames.includes(target))
    const thumbnail = await readFile(new URL('looks/' + id + '.png', root))
    assert.equal(thumbnail.toString('ascii', 1, 4), 'PNG')
  }
})
test('both arms reach the fingertip, clamp distant targets and preserve limb lengths', () => {
  for (const sign of [-1, 1]) {
    const shoulder = new Vector3(sign * 0.086, 0.544, 0)
    const fingertip = new Vector3(sign * 0.15, 0.69, 0.138)
    for (const target of [fingertip, shoulder, new Vector3(0, 2, 0)]) {
      const { end, elbow } = solveReach(shoulder, target, sign, 0.108, 0.158)
      assert.ok(Math.abs(end.distanceTo(elbow) - 0.158) < 1e-6)
      assert.ok(Math.abs(shoulder.distanceTo(elbow) - 0.108) < 1e-6)
      if (target === fingertip) assert.ok(end.distanceTo(fingertip) < 1e-6)
    }
  }
})
