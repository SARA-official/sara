import { defineConfig } from '@playwright/test'

const projects = [
  { name: 'desktop-1440x900', width: 1440, height: 900, mobile: false },
  { name: 'mobile-390x844', width: 390, height: 844, mobile: true },
  { name: 'narrow-320x568', width: 320, height: 568, mobile: true },
]

export default defineConfig({
  testDir: './tests/chat-result-states',
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  /*
   * 120_000 was not enough on a busy CI host, and the failure looked like a product defect.
   *
   * Measured 2026-09-17, `cancellation becomes terminal and remains terminal after reload` at
   * mobile-390x844: 35.9 s on a quiet host against dev, 30.4 s against the branch that CI failed
   * it on -- and a 120 s timeout in CI while six jobs shared the machine. The two local runs
   * differed in exactly one dimension, the code, and the newer code was the faster of the two. So
   * the red was contention, not the page.
   *
   * What it cost before being understood: the failure reads as the mobile viewport pushing the
   * "Stop this run" button out of reach, which is precisely the class of bug this suite exists to
   * catch, and there was a plausible mechanism to hand -- a warning banner newly mounted above the
   * start screen. That banner renders `null` when there is nothing to warn about, so it could not
   * have been the cause; ruling it out took a second measurement rather than an argument.
   *
   * 300_000 matches what the sibling configs in this directory already grant the same kind of
   * work -- chat-visual, start-visual, tasks-visual and chat-handoff-nightly all sit there, and
   * chat-streaming at 240_000. This file was the outlier, not the new number.
   *
   * `retries: 0` stays. A retry would have hidden this rather than surfaced it, and a suite whose
   * green depends on a second attempt cannot tell anyone what the first one meant.
   */
  timeout: 300_000,
  reporter: 'line',
  /*
   * The per-assertion budget, raised after the per-test one stopped hiding it.
   *
   * Measured 2026-09-18 on `result-states.spec.ts:25`, mobile-390x844: 38.0 s against `dev` and
   * 46.0 s against the branch CI failed it on, both PASSING on a quiet host, while CI failed with
   * `element(s) not found` waiting 20 s for `fixture-root` on one state of the loop. Both contents
   * pass locally; only the machine differs.
   *
   * It surfaced only once the per-test timeout went 120_000 -> 300_000 in the same suite. Before
   * that the whole test was killed wholesale at 120 s and this assertion never got to expire --
   * one budget was masking the next, which is the shape to expect whenever a timeout is raised.
   *
   * 60_000 is what `chat-handoff-nightly` and `chat-streaming` already grant, and they are the two
   * configs doing comparable browser work behind their own web server.
   *
   * CORRECTION 2026-09-18, and the reason this number did not help. Raising it did not fix the
   * suite: dev failed again 75 minutes later with the same error at 60 s. The cause is not slowness
   * at all — when Vite's dependency optimizer has not yet committed `react-dom/client` it serves
   * raw CommonJS and the fixture entry throws, so `fixture-root` is never coming and any budget
   * expires. Playwright's readiness probe is the TCP socket, which Vite opens in 0.6-0.9 s, while
   * the server needs 20-42 s before it can actually serve the fixture; the tests therefore start
   * against a provably not-ready server. `result-states.spec.ts` now fails on `pageerror`, which
   * turns that into a one-line diagnosis instead of a timeout.
   *
   * The "8-10 s per state" figure written here on 2026-09-17 was WRONG. It contradicted its own
   * commit message (38.0 s for twelve states) and CI measures ~0.9 s per state once the optimizer
   * has settled. It is corrected rather than deleted so the next reader knows the number was
   * measured badly, not that the file was silent.
   *
   * 60_000 stays because it costs nothing and matches chat-handoff-nightly and chat-streaming.
   * It is not load-bearing. Do not raise it again: a failure here is a dead module graph or a real
   * defect, and neither is fixed by waiting longer.
   */
  expect: { timeout: 60_000 },
  use: {
    baseURL: 'http://127.0.0.1:3212',
    browserName: 'chromium',
    colorScheme: 'light',
    contextOptions: { reducedMotion: 'reduce' as const },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: projects.map(({ name, width, height, mobile }) => ({
    name,
    use: { viewport: { width, height }, hasTouch: mobile, isMobile: mobile },
  })),
  webServer: {
    command: 'exec node tests/chat-result-states/server.cjs',
    port: 3212,
    reuseExistingServer: false,
    timeout: 60_000,
  },
})
