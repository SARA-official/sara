/** Pull distance is positive downwards. A reversal has slack so the card does not chatter. */
export type Level = 0 | 1
export interface Pull {
  level: Level
  progress: number
}

const OPEN = 52
const CLOSE = 48
const STRETCH = 0.62

export function pullTo(from: Level, held: Level, dy: number): Pull {
  if (from === 0) {
    if (dy <= -OPEN || (held === 1 && dy <= -OPEN / 2)) return { level: 1, progress: 1 }
    return { level: 0, progress: Math.max(0, -dy / OPEN) * STRETCH }
  }
  if (dy >= CLOSE || (held === 0 && dy >= CLOSE / 2)) return { level: 0, progress: 0 }
  return { level: 1, progress: dy > 8 ? 1 - (dy / CLOSE) * STRETCH : 1 }
}

/** A quick flick can finish a pull before the distance threshold. */
export function releaseAt(from: Level, held: Level, dy: number, velocity: number): Level {
  if (from === 0 && dy <= -20 && velocity < -0.38) return 1
  if (from === 1 && dy >= 20 && velocity > 0.38) return 0
  return held
}

/** The spring of the prototype's default physics ("ios-snappy"). */
const SPRING = { stiffness: 680, damping: 44, mass: 0.65 }
const STEP = 1 / 240

/** One spring value after `seconds`, in small fixed steps so a slow frame cannot blow it up. */
export function springStep(value: number, velocity: number, target: number, seconds: number): [number, number] {
  let x = value
  let v = velocity
  // A slow frame catches up with the clock (up to a quarter second) instead of slowing the motion.
  for (let left = Math.min(seconds, 0.25); left > 0; left -= STEP) {
    const dt = Math.min(STEP, left)
    v += ((-SPRING.stiffness * (x - target) - SPRING.damping * v) / SPRING.mass) * dt
    x += v * dt
  }
  return [x, v]
}

function curve(p: number, stops: readonly number[], values: readonly number[]): number {
  if (p <= stops[0]!) return values[0]!
  for (let i = 1; i < stops.length; i += 1) {
    if (p <= stops[i]!) return values[i - 1]! + ((p - stops[i - 1]!) / (stops[i]! - stops[i - 1]!)) * (values[i]! - values[i - 1]!)
  }
  return values[values.length - 1]!
}

/** The history grows out of the pill. Its contents follow the spring a little later. */
export function shapeAt(progress: number): Record<string, string> {
  return {
    '--lf-o': String(curve(progress, [0, 0.08, 0.34], [0, 0.92, 1])),
    '--lf-y': `${curve(progress, [0, 0.48, 1], [108, 52, 0])}px`,
    '--lf-sx': String(curve(progress, [0, 0.35, 0.74, 1], [0.38, 0.58, 0.95, 1])),
    '--lf-sy': String(curve(progress, [0, 0.38, 0.75, 1], [0.48, 0.92, 0.96, 1])),
    '--lf-c': String(curve(progress, [0, 0.46, 0.84], [0, 0, 1])),
    '--lf-cs': String(curve(progress, [0, 0.48, 1], [0.74, 0.92, 1])),
    '--lf-bsx': String(curve(progress, [0, 0.42, 0.75, 1], [1, 0.94, 1.03, 1])),
    '--lf-bsy': String(curve(progress, [0, 0.42, 0.75, 1], [1, 1.15, 0.94, 1])),
    '--lf-goo': String(curve(progress, [0, 0.04, 0.78, 0.95], [0, 1, 1, 0])),
    '--lf-neck-o': String(curve(progress, [0.04, 0.35, 0.78, 0.92], [0, 1, 0.88, 0])),
    '--lf-neck-h': `${curve(progress, [0, 0.45, 0.78, 1], [10, 50, 30, 6])}px`,
    '--lf-neck-sx': String(curve(progress, [0, 0.35, 0.74, 1], [1.2, 0.72, 0.36, 0.14])),
    '--lf-neck-y': `${curve(progress, [0, 0.5, 1], [0, -20, -38])}px`,
  }
}
