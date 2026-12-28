// Version 2-L symbol generated from https://ar-view.fnchoco.com/.
// Rows are stored left to right, high bit first. No camera image is stored.
export const cardCode = (
  '1fd897f 1040841 1753a5d 175be5d 175e75d 1049141 1fd557f 9300 1e5279d e3b8a2 18e35b0 ' +
  'b21a6c 1edbf57 2dff1 dd14d6 133e7f1 5509ff 17915 1fc4957 104c312 174c5fb 17528df 175e956 1057c94 1fdb83f'
)
  .split(' ')
  .map((bits) => parseInt(bits, 16))

// A slightly softened template still matches when individual QR cells are
// smaller than one camera pixel. Keep it independent of camera resolution.
const bit = (x, y) => ((cardCode[y] >> (24 - x)) & 1 ? -1 : 1)
const template = new Float32Array(625)
for (let y = 0; y < 25; y++)
  for (let x = 0; x < 25; x++) {
    let value = 0
    for (let j = -1; j <= 1; j++)
      for (let i = -1; i <= 1; i++) {
        const u = Math.max(0, Math.min(24, x + i)),
          v = Math.max(0, Math.min(24, y + j))
        value += bit(u, v) * (i === 0 ? 2 : 1) * (j === 0 ? 2 : 1)
      }
    template[y * 25 + x] = value
  }

// Remove brightness differences between tiles before comparing rotations.
// This keeps the brighter half of a shadowed card from dominating the score.
function normalize(values) {
  let energy = 0
  for (let top = 0; top < 625; top += 125)
    for (let left = top; left < top + 25; left += 5) {
      let sum = 0
      for (let i = 0; i < 25; i++) sum += values[left + Math.floor(i / 5) * 25 + (i % 5)]
      for (let i = 0; i < 25; i++) {
        const offset = left + Math.floor(i / 5) * 25 + (i % 5)
        values[offset] -= sum / 25
        energy += values[offset] ** 2
      }
    }
  return Math.sqrt(energy)
}
const scale = normalize(template)

export function matchPrint(read) {
  const samples = new Float32Array(625)
  for (let y = 0; y < 25; y++)
    for (let x = 0; x < 25; x++) samples[y * 25 + x] = read(0.5 + (x - 12) * 0.016, 0.5 + (y - 12) * 0.016)
  const norm = normalize(samples)
  if (!(norm > 25 * 4)) return -1
  const scores = [0, 0, 0, 0]
  for (let y = 0; y < 25; y++)
    for (let x = 0; x < 25; x++) {
      const a = samples[y * 25 + x]
      scores[0] += a * template[y * 25 + x]
      scores[1] += a * template[(24 - x) * 25 + y]
      scores[2] += a * template[(24 - y) * 25 + 24 - x]
      scores[3] += a * template[x * 25 + 24 - y]
    }
  const rank = scores.map((s) => s / (norm * scale))
  const best = Math.max(...rank)
  const first = rank.indexOf(best)
  const next = Math.max(...rank.filter((_, i) => i !== first))
  return best > 0.27 && best - next > 0.15 ? first : -1
}
