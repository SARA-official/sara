import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './tests/object-wiki',
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: 1,
  // The Vite harness transforms on demand and this host runs hot; the state loop pays that cost
  // on its first navigation.
  timeout: 120_000,
  reporter: 'line',
  use: {
    baseURL: 'http://127.0.0.1:3214',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'desktop-1440x900',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
    {
      // Chromium rather than a WebKit device descriptor: the fixture asserts layout and behaviour
      // at 390x844, and one browser keeps the spec runnable wherever chromium is installed.
      name: 'mobile-390x844',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
  webServer: {
    command: 'node tests/object-wiki/server.cjs',
    port: 3214,
    reuseExistingServer: false,
    timeout: 120_000,
  },
})
