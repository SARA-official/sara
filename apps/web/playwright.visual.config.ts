import { defineConfig } from '@playwright/test'

import { WEB_BASE_URL } from './tests/helpers/e2e-env'
import {
  EXTENDED_VIEWPORTS,
  STANDARD_VIEWPORTS,
  VISUAL_LOCALES,
  type VisualLocale,
  type VisualProjectMetadata,
  type VisualTheme,
  type VisualViewportName,
  visualProjectName,
} from './tests/visual/matrix'

const CONTRACT_TESTS = /(?:contracts|helpers)\/.*\.spec\.ts/
const INTEGRATED_TESTS = /(?:accessibility|measure-route|navigation-shell)\.spec\.ts/
const NAVIGATION_PREFLIGHT_TESTS = /navigation-preflight\.spec\.ts/
const LOCALE_CONTROL_PREFLIGHT_TESTS = /locale-control-preflight\.spec\.ts/
const LIGHT_VISUAL_TESTS = /visual\.spec\.ts/
const SYSTEM_RESOLVER_TESTS = /system-light\.spec\.ts/
const PLATFORM_APPEARANCE_TESTS = /platform-appearance\.spec\.ts/
const SPLIT_MOBILE_SHEET_TESTS = /split-mobile-sheet\.spec\.ts/
const NAVIGATION_MOBILE_SHEET_TESTS = /navigation-mobile-sheet\.spec\.ts/
const EXTENDED = process.env.VISUAL_EXTENDED === '1'

const ALL_VIEWPORTS = { ...STANDARD_VIEWPORTS, ...EXTENDED_VIEWPORTS }

function matrixProject(
  uiLocale: VisualLocale,
  themePreference: VisualTheme,
  viewportName: VisualViewportName,
  viewport: { width: number; height: number; hasTouch: boolean; isMobile: boolean }
) {
  const colorScheme: 'dark' | 'light' = themePreference === 'system' ? 'dark' : 'light'
  const metadata = {
    captureScreenshots: themePreference === 'light',
    themePreference,
    uiLocale,
    viewportName,
  } satisfies VisualProjectMetadata

  return {
    name: visualProjectName(metadata),
    metadata,
    testMatch: [
      themePreference === 'light' ? LIGHT_VISUAL_TESTS : SYSTEM_RESOLVER_TESTS,
      ...(EXTENDED ? [] : [PLATFORM_APPEARANCE_TESTS]),
    ],
    use: {
      browserName: 'chromium' as const,
      colorScheme,
      deviceScaleFactor: 1,
      hasTouch: viewport.hasTouch,
      isMobile: viewport.isMobile,
      locale: VISUAL_LOCALES[uiLocale],
      reducedMotion: 'reduce' as const,
      timezoneId: 'Europe/Vienna',
      viewport: { width: viewport.width, height: viewport.height },
    },
  }
}

function integratedProject(
  viewportName: VisualViewportName,
  viewport: { width: number; height: number; hasTouch: boolean; isMobile: boolean }
) {
  return {
    name: `visual-integrated-en-light-${viewportName}`,
    metadata: {
      captureScreenshots: false,
      themePreference: 'light',
      uiLocale: 'en',
      viewportName,
    } satisfies VisualProjectMetadata,
    testMatch: INTEGRATED_TESTS,
    use: {
      browserName: 'chromium' as const,
      colorScheme: 'light' as const,
      contextOptions: { reducedMotion: 'reduce' as const },
      deviceScaleFactor: 1,
      hasTouch: viewport.hasTouch,
      isMobile: viewport.isMobile,
      locale: 'en-GB',
      timezoneId: 'Europe/Vienna',
      viewport: { width: viewport.width, height: viewport.height },
    },
  }
}

function navigationPreflightProject(
  viewportName: 'mobile-390x844' | 'desktop-1440x900',
  viewport: { width: number; height: number; hasTouch: boolean; isMobile: boolean }
) {
  return {
    name: `visual-navigation-preflight-en-light-${viewportName}`,
    metadata: {
      captureScreenshots: false,
      themePreference: 'light',
      uiLocale: 'en',
      viewportName,
    } satisfies VisualProjectMetadata,
    testMatch: NAVIGATION_PREFLIGHT_TESTS,
    use: {
      browserName: 'chromium' as const,
      colorScheme: 'light' as const,
      contextOptions: { reducedMotion: 'reduce' as const },
      deviceScaleFactor: 1,
      hasTouch: viewport.hasTouch,
      isMobile: viewport.isMobile,
      locale: 'en-GB',
      timezoneId: 'Europe/Vienna',
      viewport: { width: viewport.width, height: viewport.height },
    },
  }
}

function localeControlPreflightProject(
  viewportName: 'mobile-390x844' | 'desktop-1440x900',
  viewport: { width: number; height: number; hasTouch: boolean; isMobile: boolean }
) {
  return {
    name: `visual-locale-control-preflight-en-light-${viewportName}`,
    metadata: {
      captureScreenshots: false,
      themePreference: 'light',
      uiLocale: 'en',
      viewportName,
    } satisfies VisualProjectMetadata,
    testMatch: LOCALE_CONTROL_PREFLIGHT_TESTS,
    use: {
      browserName: 'chromium' as const,
      colorScheme: 'light' as const,
      contextOptions: { reducedMotion: 'reduce' as const },
      deviceScaleFactor: 1,
      hasTouch: viewport.hasTouch,
      isMobile: viewport.isMobile,
      locale: 'en-GB',
      timezoneId: 'Europe/Vienna',
      viewport: { width: viewport.width, height: viewport.height },
    },
  }
}

function themeAppearanceSmokeProject(
  uiLocale: 'en' | 'de',
  resolvedTheme: 'light' | 'dark',
  viewportName: 'mobile-390x844' | 'desktop-1440x900'
) {
  const viewport = STANDARD_VIEWPORTS[viewportName]
  return {
    name: `visual-theme-appearance-${uiLocale}-${resolvedTheme}-${viewportName}`,
    metadata: {
      captureScreenshots: false,
      resolvedTheme,
      themePreference: 'light',
      uiLocale,
      viewportName,
    },
    testMatch: PLATFORM_APPEARANCE_TESTS,
    use: {
      browserName: 'chromium' as const,
      colorScheme: resolvedTheme,
      contextOptions: { reducedMotion: 'no-preference' as const },
      deviceScaleFactor: 1,
      hasTouch: viewport.hasTouch,
      isMobile: viewport.isMobile,
      locale: VISUAL_LOCALES[uiLocale],
      timezoneId: 'Europe/Vienna',
      viewport: { width: viewport.width, height: viewport.height },
    },
  }
}

const matrixProjects = EXTENDED
  ? Object.entries(VISUAL_LOCALES).flatMap(([locale]) =>
      Object.entries(EXTENDED_VIEWPORTS).map(([viewportName, viewport]) =>
        matrixProject(locale as VisualLocale, 'light', viewportName as VisualViewportName, viewport)
      )
    )
  : Object.entries(VISUAL_LOCALES).flatMap(([locale]) =>
      (['light', 'system'] satisfies VisualTheme[]).flatMap((theme) =>
        Object.entries(STANDARD_VIEWPORTS).map(([viewportName, viewport]) =>
          matrixProject(locale as VisualLocale, theme, viewportName as VisualViewportName, viewport)
        )
      )
    )

export default defineConfig({
  testDir: './tests/visual',
  snapshotDir: './tests/visual/baselines',
  snapshotPathTemplate: '{snapshotDir}/{arg}{ext}',
  outputDir: './test-results/visual',
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  reporter: 'line',
  timeout: 120_000,
  expect: {
    timeout: 20_000,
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
  projects: [
    {
      name: 'visual-contracts',
      testMatch: CONTRACT_TESTS,
      use: {
        browserName: 'chromium',
        colorScheme: 'light',
        contextOptions: { reducedMotion: 'reduce' },
        deviceScaleFactor: 1,
        locale: 'en-GB',
        timezoneId: 'Europe/Vienna',
        viewport: { width: 1280, height: 900 },
      },
    },
    themeAppearanceSmokeProject('en', 'light', 'mobile-390x844'),
    themeAppearanceSmokeProject('de', 'dark', 'desktop-1440x900'),
    ...(EXTENDED
      ? []
      : [
          navigationPreflightProject('mobile-390x844', STANDARD_VIEWPORTS['mobile-390x844']),
          navigationPreflightProject('desktop-1440x900', STANDARD_VIEWPORTS['desktop-1440x900']),
          localeControlPreflightProject('mobile-390x844', STANDARD_VIEWPORTS['mobile-390x844']),
          localeControlPreflightProject('desktop-1440x900', STANDARD_VIEWPORTS['desktop-1440x900']),
          ...Object.entries(ALL_VIEWPORTS).map(([viewportName, viewport]) =>
            integratedProject(viewportName as VisualViewportName, viewport)
          ),
          {
            name: 'visual-integrated-split-en-light-mobile-390x844',
            metadata: {
              captureScreenshots: false,
              themePreference: 'light',
              uiLocale: 'en',
              viewportName: 'mobile-390x844',
            } satisfies VisualProjectMetadata,
            testMatch: SPLIT_MOBILE_SHEET_TESTS,
            use: {
              browserName: 'chromium' as const,
              colorScheme: 'light' as const,
              contextOptions: { reducedMotion: 'reduce' as const },
              deviceScaleFactor: 1,
              hasTouch: true,
              isMobile: true,
              locale: 'en-GB',
              timezoneId: 'Europe/Vienna',
              viewport: { width: 390, height: 844 },
            },
          },
          {
            name: 'visual-split-en-light-mobile-390x844',
            metadata: {
              captureScreenshots: true,
              themePreference: 'light',
              uiLocale: 'en',
              viewportName: 'mobile-390x844',
            } satisfies VisualProjectMetadata,
            testMatch: SPLIT_MOBILE_SHEET_TESTS,
            use: {
              browserName: 'chromium' as const,
              colorScheme: 'light' as const,
              contextOptions: { reducedMotion: 'reduce' as const },
              deviceScaleFactor: 1,
              hasTouch: true,
              isMobile: true,
              locale: 'en-GB',
              timezoneId: 'Europe/Vienna',
              viewport: { width: 390, height: 844 },
            },
          },
          {
            name: 'visual-integrated-navigation-sheet-en-light-mobile-390x844',
            metadata: {
              captureScreenshots: false,
              themePreference: 'light',
              uiLocale: 'en',
              viewportName: 'mobile-390x844',
            } satisfies VisualProjectMetadata,
            testMatch: NAVIGATION_MOBILE_SHEET_TESTS,
            use: {
              browserName: 'chromium' as const,
              colorScheme: 'light' as const,
              contextOptions: { reducedMotion: 'reduce' as const },
              deviceScaleFactor: 1,
              hasTouch: true,
              isMobile: true,
              locale: 'en-GB',
              timezoneId: 'Europe/Vienna',
              viewport: { width: 390, height: 844 },
            },
          },
        ]),
    ...matrixProjects,
  ],
})
