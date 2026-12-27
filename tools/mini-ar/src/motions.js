// Durations are seconds. The last value is a representative pose for the picker.
export const groups = [
  [
    'ダンスとあそび',
    [
      ['step', 'リボンステップ', 'いっくよ〜！', 5.2, 1.45],
      ['kitty', 'ねこパンチ', 'にゃんっ！', 4.8, 1.33],
      ['twirl', 'くるりん', 'くるるんっ', 5.6, 3.79],
      ['bunny', 'うさぴょん', 'ぴょこっ！', 2.35, 1.12],
      ['clap', 'ぱちぱち', 'すご〜い！', 2.05, 0.66],
      ['jump', 'ジャンプ', 'ぴょん！', 1.1, 0.46],
    ],
  ],
  [
    'ふれあい',
    [
      ['come', 'おいで', 'とことこ…', 3.65, 0.65],
      ['hug', 'だっこ', 'ぎゅ〜っ', 2.6, 1.13],
      ['five', 'ハイタッチ', 'たっち！', 1.65, 0.85],
      ['wave', 'おてふり', 'やっほ〜！', 1.5, 0.7],
      ['poke', 'つんつん', 'つんっ', 0.94, 0.4],
      ['pet', 'なでなで', 'えへへ…', 1.5, 0.69],
    ],
  ],
  [
    'きもち',
    [
      ['wink', 'ウインク', 'みつけた！', 1.4, 0.63],
      ['peace', 'ピース', 'いぇいっ！', 1.5, 0.8],
      ['blush', 'てれかくし', 'みないで〜', 2.65, 1.13],
      ['pout', 'ぷんぷん', 'むぅ〜っ', 2.3, 0.9],
      ['startle', 'びっくり', 'わっ！？', 1.5, 0.42],
      ['kiss', '投げキッス', 'ちゅっ♡', 2.05, 1.15],
    ],
  ],
  [
    'のんびり',
    [
      ['tilt', '首かしげ', 'ん〜？', 2.55, 0.76],
      ['look', 'きょろきょろ', 'どこかな？', 3.3, 1.7],
      ['doze', 'うとうと', 'すぅ…', 4.65, 2.3],
      ['stretch', 'のび〜っ', 'んん〜っ！', 2.75, 1.38],
      ['bow', 'ぺこり', 'よろしくね', 2.15, 0.95],
      ['sneeze', 'くしゃみ', 'は…くしゅっ', 2.3, 1.35],
    ],
  ],
]
export const moves = Object.fromEntries(
  groups.flatMap(([, list]) =>
    list.map(([id, name, line, duration, sample]) => [id, { name, line, duration, sample }]),
  ),
)
export const dances = ['step', 'kitty', 'twirl']
export const calmMoves = ['tilt', 'look', 'stretch', 'doze', 'sneeze']

const tau = Math.PI * 2
const { sin, cos, max } = Math
const smooth = (n) => (n <= 0 ? 0 : n >= 1 ? 1 : n * n * (3 - 2 * n))
const curve = (t, a, b) => smooth((t - a) / (b - a))

// Separate from the 24 selectable gestures. The circle, shadow, and rig
// share a single clock, even when frames are dropped during camera startup.
export const summonDuration = (reduced) => (reduced ? 1.6 : 3.1)
export const landing = 0.78

function summon(f, t, reduced) {
  const hold = (a, b, c, d) => curve(t, a, b) * (1 - curve(t, c, d))
  if (reduced) {
    f.weight = hold(0, 0.4, 1.1, 1.6)
    f.attention = 1
    f.arms = (s) => (s < 0 ? { arm: 42, elbow: 64 } : {})
    return f
  }

  // First open the seal, then pop out in an arc and absorb the landing.
  const flight = Math.min(1, max(0, (t - 0.18) / (landing - 0.18)))
  const jump = 4 * flight * (1 - flight)
  const tuck = hold(0.26, 0.46, 0.51, landing)
  const dip = hold(landing, 0.88, 0.89, 1.12)
  const look = curve(t, 0.92, 1.24)
  const wave = hold(1.38, 1.72, 2.61, 3.05)
  const swing = sin(tau * (t - 1.68) * 2.55)
  f.summon = {
    age: t,
    scale: Math.max(0.001, 1 - (1 - curve(t, 0.17, 0.54)) ** 2),
    ring: 0.04 + 0.96 * curve(t, 0, 0.27) + 0.09 * hold(landing, 0.89, 0.9, 1.18),
    shadow: curve(t, 0.19, 0.46) * (1 - jump * 0.74),
  }
  f.weight = 1 - curve(t, 2.7, 3.1)
  f.up = 0.112 * jump - 0.027 * dip
  f.bend = 12 * dip - 7 * tuck - 4 * hold(1.03, 1.19, 1.21, 1.46)
  f.twist = -14 * (1 - look) - 5 * wave
  f.lean = -4 * jump + (2 + swing) * wave
  f.tail = 23 * jump - 14 * dip + 18 * swing * wave
  // Look down at the shoes first. Only seek the camera after both feet land.
  f.attention = look
  f.pitch = 9 * (1 - look) - 15 * tuck + 5 * dip - 7 * hold(1, 1.22, 1.24, 1.48)
  f.yaw = -13 * (1 - look)
  f.roll = -8 * tuck - 12 * hold(0.98, 1.18, 1.32, 1.6) + (6 + swing * 2) * wave
  f.arms = (s) => ({
    arm: (72 - s * 13) * jump + 16 * dip + (s < 0 ? 61 + 6 * swing : 11) * wave,
    elbow: 14 * tuck + (s < 0 ? 42 + 18 * swing : 13) * wave,
    forward: 6 * tuck + (s < 0 ? 8 : 5) * wave,
    thigh: -18 * tuck,
    knee: (s < 0 ? 56 : 29) * tuck,
    kick: 10 * tuck,
    foot: dip > 0 ? [s * 0.094, 0.055, 0] : null,
  })
  if (t < 1.24) {
    f.face = 'Expr_20_Squeeze'
    f.nextFace = 'Expr_12_Oops'
    f.mix = curve(t, 0.93, 1.07)
  } else if (t < 1.6) {
    f.face = 'Expr_12_Oops'
    f.nextFace = 'Expr_13_Smile'
    f.mix = curve(t, 1.34, 1.54)
  } else {
    f.nextFace = 'Expr_14_WinkL'
    f.mix = hold(2, 2.14, 2.34, 2.47)
  }
  return f
}

// Values are additive angles in the bind axes (degrees), or displacements
// in avatar heights. All clips start and finish in the same resting pose.
export function choreography(action, age, reduced = false) {
  const duration = action === 'summon' ? summonDuration(reduced) : moves[action]?.duration
  if (!duration || age < 0 || age >= duration) return null
  const p = age / duration
  const hold = (a, b, c, d) => curve(p, a, b) * (1 - curve(p, c, d))
  const weight = hold(0, 0.13, 0.82, 1)
  const f = {
    weight,
    pitch: 0,
    yaw: 0,
    roll: 0,
    bend: 0,
    twist: 0,
    lean: 0,
    turn: 0,
    shift: 0,
    up: 0,
    tail: 0,
    face: 'Expr_13_Smile',
    mix: 0,
    arms: () => ({}),
  }
  if (action === 'summon') return summon(f, age, reduced)
  const smile = 'Expr_13_Smile',
    wink = 'Expr_14_WinkL',
    calm = 'Expr_17_Calm',
    tight = 'Expr_20_Squeeze',
    oops = 'Expr_12_Oops'
  const wave = sin(tau * p)
  const bob = sin(2 * tau * p)
  // Aim both mittens in avatar space; use a wrist target for precise
  // contact such as clapping rather than crossing the forearms.
  const both = (x, y, z) => (s) => ({ hand: [s * x, y, z] })
  switch (action) {
    case 'step': {
      const a = tau * p * 5,
        step = sin(a),
        bounce = step ** 2
      f.shift = 0.066 * step
      f.up = 0.016 * bounce - 0.019
      f.twist = 18 * step
      f.lean = 7 * step
      f.roll = -16 * step
      f.pitch = -4 + 5 * cos(2 * a)
      f.tail = 23 * cos(a)
      f.arms = (s) => {
        const kick = max(0, -s * step)
        return {
          arm: 61 + 40 * s * step,
          elbow: 34 + 20 * s * cos(a),
          forward: 14,
          foot: [s * (0.094 - 0.027 * kick), 0.055 + 0.086 * kick, 0.068 * kick],
        }
      }
      f.face = p > 0.69 ? wink : smile
      break
    }
    case 'kitty': {
      const a = tau * p * 4,
        paw = sin(a),
        bounce = sin(2 * a)
      f.shift = 0.034 * paw
      f.up = 0.009 * bounce - 0.02
      f.lean = 6 * paw
      f.bend = 6
      f.pitch = -9
      f.yaw = -15 * paw
      f.roll = 13 * cos(a)
      f.arms = (s) => {
        const punch = max(0, s * paw)
        return {
          hand: [s * (0.146 - 0.055 * punch), 0.633 - 0.112 * punch, 0.149 + 0.155 * punch],
          foot: [s * 0.094, 0.055 + 0.048 * punch, -0.018 * punch],
        }
      }
      f.face = p < 0.45 ? wink : calm
      f.tail = 28 * cos(a)
      break
    }
    case 'twirl': {
      const spin = curve(p, 0.22, 0.62),
        finish = hold(0.6, 0.7, 0.87, 1)
      f.turn = reduced ? 0 : tau * spin
      f.twist = -21 * hold(0.02, 0.16, 0.18, 0.3) + 14 * finish
      f.lean = -7 * wave
      f.roll = -17 * finish
      f.pitch = -7
      f.up = 0.045 * hold(0.18, 0.31, 0.57, 0.65) - 0.01 * finish
      f.arms = (s) => ({
        arm: 54 + 16 * wave + s * finish * 47,
        elbow: 12 + 31 * finish,
        knee: s > 0 ? 57 * finish : 0,
        kick: s > 0 ? 13 * finish : 0,
      })
      f.face = finish > 0.2 ? wink : calm
      f.tail = -27 * sin(spin * Math.PI)
      break
    }
    case 'bunny': {
      const beat = (p * 3) % 1,
        jump = max(0, sin((Math.PI * (beat - 0.15)) / 0.73))
      f.up = 0.115 * jump ** 2 - 0.013 * (1 - jump)
      f.roll = 11 * sin(p * 3 * Math.PI)
      f.pitch = -6 * jump
      f.arms = (s) => ({ arm: 100 + s * 5 * bob, elbow: 34, forward: 6, thigh: -16, knee: 28 + 18 * jump })
      f.face = jump > 0.35 ? tight : smile
      break
    }
    case 'clap': {
      const clap = sin(p * 4 * Math.PI) ** 2
      f.arms = both(0.025 + 0.132 * clap, 0.52 + 0.033 * clap, 0.2)
      f.roll = 9 * wave
      f.pitch = 7 * clap
      f.up = 0.011 * (1 - clap)
      break
    }
    case 'come':
    case 'hug': {
      const open = action === 'come' ? hold(0.17, 0.32, 0.64, 0.76) : 1
      f.arms = (s) =>
        action === 'come'
          ? { arm: (66 + 12 * s * bob) * open, elbow: 36 + 23 * wave * s, forward: 28 + 12 * s * wave }
          : { arm: 52 + 15 * bob, elbow: 12, forward: 43 + 25 * hold(0.43, 0.56, 0.65, 0.78) }
      f.pitch = -16 * open
      f.roll = 11 * wave
      f.bend = -5 * open
      f.tail = 25 * bob
      f.face = action === 'come' && open < 0.6 ? oops : smile
      break
    }
    case 'five':
      f.arms = (s, side) =>
        s === side ? { hand: [s * 0.228, 0.706, 0.209], knee: 25 } : { arm: 23, forward: 28 }
      f.lean = 6
      f.roll = 9
      f.up = 0.044 * hold(0.18, 0.28, 0.29, 0.43)
      f.face = wink
      break
    case 'blush': {
      const peek = hold(0.51, 0.64, 0.83, 1)
      f.arms = (s) => ({
        hand: [s * (0.066 + (s === 1 ? 0.091 * peek : 0)), 0.686 - (s === 1 ? 0.087 * peek : 0), 0.202],
      })
      f.roll = -13 * peek
      f.pitch = 9
      f.bend = 6
      f.twist = 13 * wave
      f.face = peek > 0.6 ? wink : tight
      break
    }
    case 'pout':
      f.pitch = -5
      f.yaw = 25 * wave
      f.bend = 5
      f.face = 'Expr_19_Pout'
      f.arms = (s) => ({
        hand: [s * 0.163, 0.415, 0.105],
        knee: 40 * max(0, s * bob),
        thigh: -31 * max(0, s * bob),
      })
      f.lean = 6 * bob
      f.tail = 15 * sin(6 * tau * p)
      break
    case 'startle':
      f.pitch = -15
      f.up = 0.108 * hold(0.08, 0.24, 0.25, 0.48)
      f.bend = -9
      f.roll = 4 * sin(tau * p * 6)
      f.arms = () => ({ arm: 82, elbow: 7, knee: 18, kick: 10 })
      f.face = oops
      break
    case 'kiss': {
      const send = curve(p, 0.33, 0.55)
      f.arms = both(0.044 + 0.131 * send, 0.647 - 0.093 * send, 0.174 + 0.139 * send)
      f.pitch = 6 - 18 * send
      f.roll = 11 * send
      f.bend = 5
      f.face = send < 0.45 ? calm : wink
      break
    }
    case 'tilt':
      f.roll = 23 * (1 - 1.72 * curve(p, 0.38, 0.62))
      f.yaw = -9 * wave
      f.lean = -0.24 * f.roll
      f.arms = (s) => (s > 0 ? { hand: [0.142, 0.622, 0.14] } : { arm: -9 })
      f.face = oops
      break
    case 'look':
      f.yaw = 34 * (hold(0.03, 0.16, 0.29, 0.44) - hold(0.4, 0.54, 0.65, 0.79))
      f.twist = f.yaw * 0.42
      f.roll = 8 * wave
      f.pitch = -13 * hold(0.69, 0.8, 0.91, 0.99)
      f.arms = () => ({ arm: -12, forward: -36 })
      f.face = oops
      break
    case 'doze': {
      const nod = (1 - cos(5 * Math.PI * p)) / 2
      f.pitch = 5 + 20 * nod
      f.roll = 13 * wave
      f.bend = 7
      f.face = 'Doze'
      f.nextFace = 'DozeClosed'
      f.mix = curve(nod, 0.16, 0.8)
      f.arms = both(0.05, 0.393, 0.157)
      break
    }
    case 'stretch':
      f.pitch = -17
      f.roll = 11 * bob
      f.bend = -8
      f.lean = -9 * wave
      f.arms = (s) => ({ arm: 105 + 10 * wave * s, elbow: 19, forward: 7 })
      f.face = tight
      break
    case 'bow':
      f.bend = 36
      f.pitch = 19
      f.face = 'DozeClosed'
      f.arms = both(0.04, 0.335, 0.149)
      f.weight = hold(0, 0.36, 0.55, 0.98)
      break
    case 'sneeze': {
      const ah = hold(0.07, 0.34, 0.44, 0.57),
        choo = hold(0.445, 0.57, 0.58, 0.76)
      f.pitch = -22 * ah + 24 * choo
      f.bend = -6 * ah + 20 * choo
      f.roll = 6 * wave
      f.arms = both(0.073, 0.47 + 0.16 * choo, 0.22)
      f.face = choo > 0.25 ? tight : oops
      f.up = 0.026 * ah - 0.019 * choo
      break
    }
    default:
      return null
  }
  if (reduced) {
    f.up = 0
    f.shift = 0
    f.lean *= 0.3
    f.bend *= 0.45
    f.roll *= 0.5
    f.yaw *= 0.55
    f.twist *= 0.35
  }
  return f
}
