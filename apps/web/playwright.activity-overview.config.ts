import { execFileSync } from 'node:child_process'

import { defineConfig, devices } from '@playwright/test'

// Ask the OS for an unused loopback port for this run. Playwright will fail if another
// process takes it before Next binds; it must never attach to an existing server.
const inheritedPort = process.env.SARA_ACTIVITY_OVERVIEW_PREVIEW_PORT
const port = inheritedPort
  ? Number(inheritedPort)
  : Number(
      execFileSync(
        process.execPath,
        [
          '-e',
          `
  const server = require('node:net').createServer()
  server.listen(0, '127.0.0.1', () => {
    process.stdout.write(String(server.address().port))
    server.close()
  })
`,
        ],
        { encoding: 'utf8' }
      )
    )

if (!Number.isInteger(port) || port < 1024 || [3000, 3001, 3010, 3011, 3040, 3041].includes(port)) {
  throw new Error(`Unsafe Activity Overview preview port: ${port}`)
}

const baseURL = `http://127.0.0.1:${port}`
// Playwright reloads this config inside each worker; keep every process on the
// parent run's port rather than allocating another port for each test.
process.env.SARA_ACTIVITY_OVERVIEW_PREVIEW_PORT = String(port)
process.env.PLAYWRIGHT_BASE_URL = baseURL

export default defineConfig({
  testDir: './tests',
  testMatch: 'activity-overview.spec.ts',
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  reporter: 'line',
  use: {
    baseURL,
    browserName: 'chromium',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `pnpm exec next dev --hostname 127.0.0.1 --port ${port}`,
    // Only this preview gets CI-style placeholders; localhost:54321 serves real Supabase here.
    env: {
      NEXT_PUBLIC_SUPABASE_URL: 'http://supabase-preview.invalid',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'ci-test-anon-key',
    },
    // Warm the route under test. The root redirects through unrelated Today and login pages.
    url: baseURL + '/operations/activity-overview',
    reuseExistingServer: false,
    timeout: 120_000,
  },
})
