import { defineConfig } from '@playwright/test'

import { WEB_BASE_URL } from './tests/helpers/e2e-env'
import { STANDARD_VIEWPORTS, VISUAL_LOCALES, type VisualLocale } from './tests/visual/matrix'

/**
 * The `/tasks` visual namespace (6B, G4 row 4.4).
 *
 * A config of its own rather than a project inside `playwright.visual.config.ts`, for the reason
 * the chat config gives: `snapshotDir` points at `tests/visual/baselines/tasks`, so nothing
 * captured here can land in — or be counted alongside — the accepted 61-image `design-system--*`
 * inventory, or the four accepted `chat--*` images. The catalogue harness also asserts that its
 * preview issues no unexpected requests, which is the opposite of what a route preview does.
 *
 * Four projects: EN and DE, light, at the two standard viewports.
 */
const projects = (Object.keys(VISUAL_LOCALES) as VisualLocale[]).flatMap((uiLocale) =>
  Object.entries(STANDARD_VIEWPORTS).map(([viewportName, viewport]) => ({
    name: `tasks-${uiLocale}-light-${viewportName}`,
    metadata: { uiLocale, viewportName },
    use: {
      browserName: 'chromium' as const,
      colorScheme: 'light' as const,
      deviceScaleFactor: 1,
      hasTouch: viewport.hasTouch,
      isMobile: viewport.isMobile,
      locale: VISUAL_LOCALES[uiLocale],
      reducedMotion: 'reduce' as const,
      timezoneId: 'Europe/Vienna',
      viewport: { width: viewport.width, height: viewport.height },
    },
  }))
)

export default defineConfig({
  testDir: './tests/tasks-visual',
  snapshotDir: './tests/visual/baselines/tasks',
  snapshotPathTemplate: '{snapshotDir}/{arg}{ext}',
  outputDir: './test-results/tasks-visual',
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  reporter: 'line',
  timeout: 300_000,
  expect: {
    timeout: 60_000,
    toHaveScreenshot: {
      animations: 'disabled',
      caret: 'hide',
      maxDiffPixels: 0,
      scale: 'css',
      threshold: 0,
    },
  },
  use: {
    baseURL: WEB_BASE_URL,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects,
})
