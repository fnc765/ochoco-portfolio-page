import { code, cardCode } from './qr.mjs'

// A real video MediaStream with deterministic pixels. Detectors, WebGL and the
// camera stream lifecycle run unchanged. No physical camera is accessed.
export async function feed(page, hand = null, pointDown = false) {
  await page.addInitScript(
    ({ hand, code, cardCode, pointDown }) => {
      const canvas = document.createElement('canvas')
      canvas.width = 480
      canvas.height = 800
      const ctx = canvas.getContext('2d')
      const sample = new Image()
      const target = new Image()
      if (hand) sample.src = hand
      target.src = './marker.svg'
      window.scene = { card: true, hand: false, x: 244, y: 490 }
      let printed
      // Render the SVG once onto a tilted square, using an independent
      // pinhole camera. The bottom of the print is nearer the camera.
      function projectCard(card, y) {
        const side = card === 'small' ? 50 : 240
        const sheet = document.createElement('canvas')
        sheet.width = 360
        sheet.height = 230
        const c = sheet.getContext('2d')
        c.fillStyle = 'white'
        c.fillRect(0, 0, 360, 230)
        const ink = document.createElement('canvas')
        ink.width = ink.height = 480
        const print = ink.getContext('2d')
        if (card === 'front' || card === 'back') {
          // Match the 25 modules centered in the middle 40% of the frame.
          if (card === 'back') {
            print.translate(480, 480)
            print.rotate(Math.PI)
          }
          print.fillStyle = '#fff'
          print.fillRect(0, 0, 480, 480)
          print.fillStyle = '#111'
          print.fillRect(48, 48, 384, 384)
          print.fillStyle = '#fff'
          print.fillRect(144, 144, 192, 192)
          print.fillStyle = '#111'
          const step = (384 * 0.4) / 25
          cardCode.forEach((bits, row) => {
            for (let col = 0; col < 25; col++)
              if ((bits >> (24 - col)) & 1)
                print.fillRect(240 + (col - 12.5) * step, 240 + (row - 12.5) * step, step, step)
          })
        } else print.drawImage(target, 0, 0)
        const focal = (800 * Math.sqrt(3)) / 2
        const pitch = (32 * Math.PI) / 180
        const slope = Math.cos(pitch) / focal
        const vertical = Math.sin(pitch) + (y - 400) * slope
        for (let row = 0; row < 230; row++) {
          const v = (row - 115) / (vertical + slope * (row - 115))
          if (Math.abs(v) >= side / 2) continue
          const width = side / (1 - v * slope)
          c.drawImage(ink, 0, 480 * (v / side + 0.5), 480, 1, 180 - width / 2, row, width, 1)
        }
        return { card, y, sheet }
      }
      function paint() {
        const { x, y, card, hand } = window.scene
        ctx.fillStyle = '#b49a85'
        ctx.fillRect(0, 0, 480, 800)
        ctx.fillStyle = '#ac8c77'
        for (let n = 0; n < 800; n += 39) ctx.fillRect(0, n, 480, 2)
        if (card === 'qr') {
          // 75 px square in the video, only 45 px in the overview detector.
          ctx.fillStyle = '#fff'
          ctx.fillRect(x - 165, y - 110, 330, 220)
          ctx.fillStyle = '#111'
          code.forEach((bits, row) => {
            for (let col = 0; col < 25; col++) {
              if ((bits >> (24 - col)) & 1) ctx.fillRect(x - 37 + 3 * col, y - 37 + 3 * row, 3, 3)
            }
          })
        } else if (card && target.naturalWidth) {
          ctx.save()
          ctx.translate(x, y)
          ctx.rotate(-0.09)
          if (!printed || printed.y !== y || printed.card !== card) printed = projectCard(card, y)
          ctx.drawImage(printed.sheet, -180, -115)
          ctx.restore()
        }
        if (hand && sample.naturalWidth) {
          // The two-palm fixture has one upright hand in its right half.
          const offset = sample.naturalWidth > 1.6 * sample.naturalHeight ? sample.naturalWidth / 2 : 0
          ctx.save()
          // Approach the projected torso from above, keeping the print clear.
          if (pointDown) {
            ctx.translate(580, 610)
            ctx.rotate(Math.PI)
          }
          ctx.drawImage(
            sample,
            offset,
            0,
            sample.naturalWidth - offset,
            sample.naturalHeight,
            198,
            210,
            184,
            193,
          )
          ctx.restore()
        }
      }
      // Pin the mock on navigator itself. WebKit may recreate MediaDevices and
      // lose a getUserMedia override on a previously returned wrapper.
      const getUserMedia = async () => {
        paint()
        clearInterval(window.painter)
        window.painter = setInterval(paint, 70)
        window.stream = canvas.captureStream(15)
        return window.stream
      }
      Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia } })
    },
    { hand, code, cardCode, pointDown },
  )
}
