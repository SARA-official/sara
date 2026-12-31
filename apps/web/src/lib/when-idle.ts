const STEP_MS = 100
/** How late a step may come before the main thread counts as busy. */
const LATE_MS = 40
/** So many undisturbed steps in a row: longer than a read of the first screen takes, so it is not mistaken for rest. */
const QUIET_STEPS = 15

const waiting: (() => void)[] = []
let watching = false

function watch() {
  watching = true
  let quiet = 0
  let last = performance.now()
  const step = () => {
    const now = performance.now()
    quiet = now - last <= STEP_MS + LATE_MS ? quiet + 1 : 0
    last = now
    if (quiet >= QUIET_STEPS) {
      /* One at a time: each brings code to run, and the next waits until that is over. */
      waiting.shift()?.()
      quiet = 0
    }
    if (waiting.length > 0) window.setTimeout(step, STEP_MS)
    else watching = false
  }
  window.setTimeout(step, STEP_MS)
}

/**
 * Runs `work` once the page has loaded and has been at rest for a moment. For code that a later tap
 * needs: it is there before the tap, but never competes with the first screen. Measured here instead
 * of asked from the browser, because Safari has no idle callback and a fixed delay after `load` hit
 * exactly the time in which a slow phone still builds the page.
 */
export function whenIdle(work: () => void): () => void {
  const start = () => {
    waiting.push(work)
    if (!watching) watch()
  }
  if (document.readyState === 'complete') start()
  else window.addEventListener('load', start, { once: true })
  return () => {
    window.removeEventListener('load', start)
    const index = waiting.indexOf(work)
    if (index >= 0) waiting.splice(index, 1)
  }
}
