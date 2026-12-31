import { defineConfig } from '@playwright/test'

import { WEB_BASE_URL } from './tests/helpers/e2e-env'

/**
 * The `/chat` streaming flows (G4 row 4.6).
 *
 * Its own config, and not a project inside the visual one, for two reasons: these tests intercept
 * every request the page makes — including the SSE endpoint — which is the opposite of what the
 * visual harness asserts about unexpected requests, and they need a generous per-test timeout
 * because a Next dev server compiles `/chat` on first request.
 *
 * `baseURL` is explicit and comes from `PLAYWRIGHT_BASE_URL`. No server is started here, and the
 * reserved production ports are never a default — `e2e-env` refuses to invent one.
 */
export default defineConfig({
  testDir: './tests/chat-streaming',
  outputDir: './test-results/chat-streaming',
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  reporter: 'line',
  timeout: 240_000,
  expect: { timeout: 60_000 },
  use: {
    baseURL: WEB_BASE_URL,
    browserName: 'chromium',
    colorScheme: 'light',
    locale: 'en-GB',
    timezoneId: 'Europe/Vienna',
    viewport: { width: 1440, height: 900 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
})
