import { defineConfig, devices } from '@playwright/test'
import { WEB_BASE_URL } from './tests/helpers/e2e-env'

const I18N_PILOT_SMOKE = /i18n-pilot-smoke\.spec\.ts/

export default defineConfig({
  testDir: './tests',
  fullyParallel: false, // Run tests sequentially for screenshots
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: 'html',

  use: {
    baseURL: WEB_BASE_URL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },

  projects: [
    {
      name: 'chromium',
      testIgnore: I18N_PILOT_SMOKE,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'pilot-en',
      testMatch: I18N_PILOT_SMOKE,
      metadata: { uiLocale: 'en' },
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'pilot-de',
      testMatch: I18N_PILOT_SMOKE,
      metadata: { uiLocale: 'de' },
      use: { ...devices['Desktop Chrome'] },
    },
  ],
})
