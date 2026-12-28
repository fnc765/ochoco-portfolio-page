import { project } from './spatial.js'
import { dances, moves, landing } from './motions.js'
const tau = Math.PI * 2
function shape(path) {
  let cached
  return () => (cached ??= new Path2D(path))
}
const heart = shape('M0 8Q-11 0 -7 -5Q-4 -9 0 -5Q4 -9 7 -5Q11 0 0 8Z')
const star = shape('M0 -10Q1 -1 8 0Q1 1 0 10Q-1 1 -8 0Q-1 -1 0 -10Z')

function stamp(c, shape, x, y, scale, color, angle = 0) {
  c.save()
  c.translate(x, y)
  c.rotate(angle)
  c.scale(scale, scale)
  c.fillStyle = color
  c.fill(shape())
  c.restore()
}

function circle(c, r, width, color) {
  c.strokeStyle = color
  c.lineWidth = width
  c.beginPath()
  c.arc(0, 0, r, 0, tau)
  c.stroke()
}

export class Effects {
  constructor(base, front) {
    this.base = base.getContext('2d')
    this.front = front.getContext('2d')
    this.bursts = []
  }

  resize(w, h, dpr, onCard = false) {
    this.w = w
    this.h = h
    for (const c of [this.base, this.front]) {
      if (onCard && c === this.base) {
        c.canvas.width = c.canvas.height = 1
        this.hadFloor = false
        continue
      }
      c.canvas.width = Math.round(w * dpr)
      c.canvas.height = Math.round(h * dpr)
      c.setTransform(dpr, 0, 0, dpr, 0, 0)
    }
  }

  burst(time, x, y, big = false) {
    if (this.bursts.length > 4) this.bursts.shift()
    this.bursts.push({ time, x, y, big })
  }

  draw(t, pose, finger, preview, reduced, avatar, actor, cue) {
    const { x, y, size } = pose
    const c = this.base,
      f = this.front
    // In marker mode WebGL owns the floor. Idle overlays don't need to
    // repaint two full-screen transparent canvases at the animation rate.
    if (this.hadFloor) c.clearRect(0, 0, this.w, this.h)
    if (this.hadAccent) f.clearRect(0, 0, this.w, this.h)
    this.hadFloor = size > 1 && !pose.card
    this.hadAccent = !!(cue || finger || this.bursts.length)
    const clock = reduced ? 0 : t
    if (this.hadFloor) {
      c.save()
      c.translate(x, y)
      c.scale(size / 200, size / 200)
      if (preview) {
        c.globalAlpha = cue ? Math.max(0, Math.min(1, (cue.age - 2.55) / 0.55)) : 1
        for (let i = 0; i < 12; i++) {
          const a = (i * tau) / 12 + 0.35
          const px = Math.cos(a) * (89 + (i % 3) * 14)
          const py = Math.sin(a) * 89 - 101 + 3 * Math.sin(i + clock)
          stamp(
            c,
            i % 4 ? star : heart,
            px,
            py,
            0.55 + 0.17 * Math.sin(i + clock * 2),
            ['#fffdf6', '#ffb887', '#fff', '#fa96a7'][i % 4],
            (i % 3) * 0.21,
          )
        }
        c.globalAlpha = 1
      }
      c.scale(1, 0.24)
      if (cue) c.scale(cue.ring, cue.ring)
      drawCircle(c, clock)
      c.restore()
      c.save()
      c.translate(avatar.x, avatar.y)
      c.scale(avatar.size / 200, (avatar.size * 0.24) / 200)
      if (cue) c.globalAlpha = cue.shadow
      drawShadow(c)
      c.restore()
    }
    if (cue) summonLight(f, avatar, cue.age)
    else if (!reduced && actor && size > 1) {
      this.hadAccent = accent(f, avatar, actor.action, t - actor.start) || this.hadAccent
    }
    if (finger) {
      f.save()
      f.translate(finger.x, finger.y)
      circle(f, 13, 3, '#fff8eb')
      circle(f, 10, 2, '#f66587')
      stamp(f, heart, 0, 0, 0.73, '#fc688e')
      f.restore()
    }
    this.bursts = this.bursts.filter((b) => t - b.time < 1.15)
    if (!reduced && size > 1) {
      for (const b of this.bursts) {
        const p = (t - b.time) / 1.15
        f.globalAlpha = Math.min(1, (1 - p) * 2)
        for (let i = 0; i < (b.big ? 16 : 8); i++) {
          const a = i * 2.4
          const r = (b.big ? 0.62 : 0.25) * size * (1 - (1 - p) ** 3)
          stamp(
            f,
            i % 2 ? heart : star,
            b.x + r * Math.cos(a),
            b.y - r * 0.66 * Math.sin(a) - size * p * 0.22,
            (0.7 + 0.5 * Math.sin(i)) * Math.sin(p * Math.PI) ** 0.45,
            ['#fffefa', '#ff6d92', '#ffca57', '#ff97ae'][i % 4],
            Math.sin(a + p * 5) * 0.45,
          )
        }
      }
      f.globalAlpha = 1
    }
  }
}

// Anchor the sparks to the paper, not the pixels where it was first found.
// Screen-facing glints stay legible even at a shallow camera angle.
function summonLight(c, pose, t) {
  const size = Math.min(pose.size, 460)
  const gold = '#ffcf73', rose = '#ff789b', white = '#fffcef'
  c.save()
  if (t < 0.72) {
    const glow = Math.sin(Math.PI * t / 0.72)
    const center = project(pose, 0, 0.09)
    const radius = size * (0.09 + 0.31 * glow)
    const light = c.createRadialGradient(center.x, center.y, 0, center.x, center.y, radius)
    light.addColorStop(0, '#fffdec')
    light.addColorStop(0.3, '#ffe4abb0')
    light.addColorStop(1, '#ff759300')
    c.globalAlpha = glow
    c.fillStyle = light
    c.fillRect(center.x - radius, center.y - radius, radius * 2, radius * 2)
    c.globalAlpha = 1
  }
  // Two small spirals peel away from the opening ring.
  if (t < 1.12) {
    for (let i = 0; i < 14; i++) {
      const p = (t - 0.026 * i) / 0.77
      if (p < 0 || p > 1) continue
      const a = (i % 2) * Math.PI + p * 3.7 + i * 0.37
      const r = 0.36 + 0.075 * Math.sin(i * 4)
      const point = project(pose, r * Math.cos(a), 0.04 + p * (0.66 + 0.31 * Math.sin(i)), r * Math.sin(a))
      const sparkle = Math.sin(Math.PI * p) * size / 280
      stamp(c, i % 5 ? star : heart, point.x, point.y, sparkle, [white, gold, rose][i % 3], a * 0.25)
    }
  }
  const impact = (t - landing) / 0.46
  if (impact > 0 && impact < 1) {
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * tau
      const r = 0.1 + 0.39 * (1 - (1 - impact) ** 2)
      const y = (0.32 + 0.23 * (i % 3)) * impact * (1 - impact)
      const dot = project(pose, r * Math.cos(a), y, r * Math.sin(a))
      stamp(c, star, dot.x, dot.y, Math.sin(Math.PI * impact) * size / 345, i % 2 ? gold : white, a)
    }
  }
  const head = project(pose, 0, 0.8)
  c.translate(head.x, head.y)
  c.scale(size, size)
  // Three strokes for the instant she notices you, then a pair of hearts.
  const notice = (t - 1.04) / 0.42
  if (notice > 0 && notice < 1) {
    c.translate(0.224, -0.096)
    c.lineCap = 'round'
    for (const angle of [-1.28, -0.71, -0.14]) {
      c.save()
      c.rotate(angle)
      c.beginPath()
      c.moveTo(0.025 + 0.045 * notice, 0)
      c.lineTo(0.025 + 0.045 * notice + 0.06 * Math.sin(Math.PI * notice), 0)
      c.globalAlpha = Math.min(1, 4 * (1 - notice))
      c.lineWidth = 0.023
      c.strokeStyle = white
      c.stroke()
      c.lineWidth = 0.012
      c.strokeStyle = '#ffac34'
      c.stroke()
      c.restore()
    }
  }
  for (let i = 0; i < 2; i++) {
    const p = (t - 1.58 - i * 0.36) / 0.85
    if (p < 0 || p > 1) continue
    const x = -0.33 - 0.035 * Math.sin(p * 5 + i)
    const y = 0.087 - 0.29 * p
    const s = (i ? 0.004 : 0.006) * Math.sin(Math.PI * p)
    stamp(c, heart, x, y, s * 1.19, white, -0.24)
    stamp(c, heart, x, y, s, i ? '#ffa8bc' : '#ff5888', -0.24)
  }
  c.restore()
}

export function drawCircle(c, clock) {
  const shine = c.createRadialGradient(0, 0, 14, 0, 0, 104)
  shine.addColorStop(0, '#fffaf3e0')
  shine.addColorStop(0.7, '#fff0f580')
  shine.addColorStop(1, '#fffde900')
  c.fillStyle = shine
  c.fillRect(-110, -110, 220, 220)
  c.rotate(clock * 0.18)
  circle(c, 83, 2.5, '#fffdf6ee')
  circle(c, 76, 1.2, '#f792a7b0')
  circle(c, 65, 1.5, '#fffdf6ee')
  for (let i = 0; i < 24; i++) {
    c.rotate(tau / 24)
    stamp(
      c,
      i % 3 === 0 ? heart : star,
      71,
      0,
      i % 3 ? 0.27 : 0.57,
      i % 3 ? '#ffffff' : '#f67e99',
      Math.PI / 2,
    )
  }
}

export function drawShadow(c) {
  const shade = c.createRadialGradient(0, 0, 1, 0, 0, 47)
  shade.addColorStop(0, '#7a34496a')
  shade.addColorStop(1, '#9e506600')
  c.fillStyle = shade
  c.fillRect(-50, -50, 100, 100)
}

// Keep the small cues in the character's screen space, including during
// a visit. They are decorative and don't cover the face in saved photos.
const sparkles = new Set([...dances, 'clap', 'five'])
const hearts = new Set(['kiss', 'hug', 'blush', 'come'])
const symbols = { doze: 'z', tilt: '?', startle: '!!', sneeze: '…', pout: '×' }

function accent(ctx, pose, action, age) {
  const duration = moves[action]?.duration
  if (!duration || age < 0 || age > duration) return false
  if (!sparkles.has(action) && !hearts.has(action) && !symbols[action]) return false
  const p = age / duration,
    { size } = pose
  const head = project(pose, 0, 0.78)
  const scale = Math.min(1.5, size / 240)
  const flicker = Math.sin(Math.PI * p)
  ctx.save()
  ctx.translate(head.x, head.y)
  ctx.scale(scale, scale)
  ctx.globalAlpha = Math.min(1, flicker * 3)
  if (sparkles.has(action)) {
    for (let i = 0; i < 6; i++) {
      const a = (age * 0.96 + i / 6) * tau
      stamp(
        ctx,
        i % 3 ? star : heart,
        (i % 2 ? -1 : 1) * (78 + 13 * Math.sin(a)),
        6 + i * 12 + 17 * Math.cos(a),
        0.4 + 0.37 * Math.cos(a),
        i % 3 ? '#ffb126' : '#fd5983',
        a * 0.26,
      )
    }
  } else if (hearts.has(action)) {
    for (let i = 0; i < 3; i++) {
      const q = (p - (action === 'kiss' ? 0.39 : 0.2) - 0.09 * i) * 2.6
      if (q < 0 || q > 1) continue
      stamp(
        ctx,
        heart,
        (i % 2 ? -1 : 1) * (36 + 44 * q),
        18 - q * 95,
        Math.sin(Math.PI * q) * (1.6 - 0.23 * i),
        i === 1 ? '#ff96ac' : '#f84270',
        0.3 * Math.sin(q * 5),
      )
    }
  } else {
    const sleepy = action === 'doze'
    ctx.lineJoin = 'round'
    ctx.lineWidth = 4
    ctx.strokeStyle = '#fff'
    ctx.fillStyle = sleepy ? '#8960ab' : '#df486b'
    ctx.font = 'bold 24px system-ui,sans-serif'
    for (let i = 0; i < (sleepy ? 3 : 1); i++) {
      const text = symbols[action]
      const x = 63 + 11 * i,
        y = -21 - 14 * i + 5 * Math.sin(age * 3 + i)
      ctx.strokeText(text, x, y)
      ctx.fillText(text, x, y)
    }
  }
  ctx.restore()
  return true
}
