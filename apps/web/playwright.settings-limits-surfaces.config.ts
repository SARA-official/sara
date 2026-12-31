import { defineConfig } from '@playwright/test'

const projects = [
  { name: 'desktop-1440x900', width: 1440, height: 900, mobile: false },
  { name: 'mobile-390x844', width: 390, height: 844, mobile: true },
] as const

export default defineConfig({
  testDir: './tests/settings-limits-surfaces',
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 120_000,
  reporter: 'line',
  expect: { timeout: 20_000 },
  use: {
    baseURL: 'http://127.0.0.1:3213',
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
    command: 'exec node tests/settings-limits-surfaces/server.cjs',
    port: 3213,
    reuseExistingServer: false,
    timeout: 60_000,
  },
})
