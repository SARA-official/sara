import { defineConfig } from '@playwright/test'

import { WEB_BASE_URL } from './tests/helpers/e2e-env'

/**
 * The forced background-handoff / re-attach acceptance test (plan item 3.7).
 *
 * Its own config, not a project inside another suite, because it is driven on a nightly schedule
 * against a real deployed preview — never on a pull request, per the owner's ruling that checks
 * inform and must not add cost to a PR (see `.github/workflows/chat-handoff-nightly.yml`, the only
 * thing that invokes this config). It drives a real chat turn against a real backend and a real
 * Postgres database, is not idempotent against a mocked backend the way `chat-streaming` is, and
 * needs a long per-test timeout to cover the forced handoff plus the background worker actually
 * finishing the turn.
 *
 * `baseURL` is explicit and comes from `PLAYWRIGHT_BASE_URL`; no server is started here.
 */
export default defineConfig({
  testDir: './tests/chat-handoff-nightly',
  outputDir: './test-results/chat-handoff-nightly',
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  reporter: 'line',
  timeout: 300_000,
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
