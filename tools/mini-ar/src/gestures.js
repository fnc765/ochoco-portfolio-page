// Pixel-space distances avoid changing the gesture thresholds on a portrait feed.
// Compare a finger's reach with the distance from its second joint to the wrist.
export function gesture(points, width, height) {
  const distance = (a, b) =>
    Math.hypot((points[a].x - points[b].x) * width, (points[a].y - points[b].y) * height)
  const [index, middle, ring, little] = [8, 12, 16, 20].map(
    (tip) => distance(tip, 0) > distance(tip - 2, 0) * 1.19,
  )
  if (index && middle && ring && little) return 'wave'
  if (index && middle && !ring && !little && distance(8, 12) > 0.33 * distance(5, 17)) return 'peace'
  if (!index && !middle && !ring && !little) {
    // The thumb must clear the closed knuckles and actually point upwards.
    const knuckles = Math.min(...[5, 6, 9, 10, 13, 14, 17, 18].map((i) => points[i].y))
    const palm = distance(0, 9)
    if (
      (knuckles - points[4].y) * height > palm * 0.35 &&
      (points[3].y - points[4].y) * height > palm * 0.13 &&
      distance(4, 0) > distance(3, 0) * 1.07
    )
      return 'jump'
  }
  return index ? 'point' : 'idle'
}

// A new sign fires once after two consistent detections. Lifting the hand or
// switching to another sign re-arms it, without looping while posing for a photo.
export class SignLatch {
  reset() {
    this.current = ''
    this.triggered = false
  }
  sample(sign, time) {
    if (this.current !== sign || time - this.time > 1700) {
      this.current = sign
      this.triggered = false
    } else if (!this.triggered && ['peace', 'wave', 'jump'].includes(sign)) {
      this.triggered = true
      this.time = time
      return sign
    }
    this.time = time
    return null
  }
}
