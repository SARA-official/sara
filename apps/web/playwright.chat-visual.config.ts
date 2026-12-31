import { defineConfig } from '@playwright/test'

import { WEB_BASE_URL } from './tests/helpers/e2e-env'
import { STANDARD_VIEWPORTS, VISUAL_LOCALES, type VisualLocale } from './tests/visual/matrix'

/**
 * The `/chat` visual namespace (D-4).
 *
 * A config of its own rather than a project inside `playwright.visual.config.ts`, for one reason
 * that matters: `snapshotDir` points at `tests/visual/baselines/chat`, so nothing captured here can
 * land in — or be counted alongside — the accepted 61-image `design-system--*` inventory. The
 * catalogue harness also asserts that the design-system preview issues no unexpected requests,
 * which is the opposite of what a route preview does.
 *
 * Four projects: EN and DE, light, at the two standard viewports.
 */
const projects = (Object.keys(VISUAL_LOCALES) as VisualLocale[]).flatMap((uiLocale) =>
  Object.entries(STANDARD_VIEWPORTS).map(([viewportName, viewport]) => ({
    name: `chat-${uiLocale}-light-${viewportName}`,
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
  testDir: './tests/chat-visual',
  snapshotDir: './tests/visual/baselines/chat',
  snapshotPathTemplate: '{snapshotDir}/{arg}{ext}',
  outputDir: './test-results/chat-visual',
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
