import { expect, test as base, type Page } from '@playwright/test'

import { advanceVisualReadiness } from '../helpers/readiness'
import {
  LAYOUT_SECTION_NAMES,
  NAVIGATION_PREVIEW_NAMES,
  VISUAL_PREVIEW_ROOT,
  type VisualProjectMetadata,
} from '../matrix'

export const FIXED_TIME = '2026-08-08T10:00:00.000Z'

const DETERMINISTIC_STYLE = `
  *, *::before, *::after {
    animation-delay: 0s !important;
    animation-duration: 0s !important;
    caret-color: transparent !important;
    transition-delay: 0s !important;
    transition-duration: 0s !important;
  }
  html {
    scroll-behavior: auto !important;
    scrollbar-gutter: stable both-edges;
    scrollbar-color: rgb(126, 120, 111) rgb(247, 245, 242);
    scrollbar-width: auto;
  }
  ::-webkit-scrollbar {
    width: 12px;
    height: 12px;
  }
  ::-webkit-scrollbar-track {
    background: rgb(247, 245, 242);
  }
  ::-webkit-scrollbar-thumb {
    border: 3px solid rgb(247, 245, 242);
    border-radius: 999px;
    background: rgb(126, 120, 111);
  }
`

interface VisualFixtures {
  openDesignSystem: () => Promise<Page>
  unexpectedRequests: string[]
  visualProject: VisualProjectMetadata
}

function metadataForProject(metadata: unknown): VisualProjectMetadata {
  const candidate = metadata as Partial<VisualProjectMetadata> | undefined
  if (
    !candidate ||
    (candidate.uiLocale !== 'en' && candidate.uiLocale !== 'de') ||
    (candidate.themePreference !== 'light' && candidate.themePreference !== 'system') ||
    typeof candidate.viewportName !== 'string' ||
    typeof candidate.captureScreenshots !== 'boolean'
  ) {
    throw new Error('Visual matrix project metadata is missing or invalid.')
  }
  return candidate as VisualProjectMetadata
}

async function selectRouteMode(page: Page, name: string, value: string, attribute: string) {
  await page.locator(`input[name="${name}"][value="${value}"]`).click()
  await expect(page.locator(VISUAL_PREVIEW_ROOT)).toHaveAttribute(attribute, value)
}

async function primeAsyncComboboxes(page: Page) {
  const loading = page.getByTestId('preview-combobox-loading')
  await expect(loading).toHaveAttribute('data-load-state', 'loading')
  await expect(loading).toHaveAttribute('aria-busy', 'true')

  for (const [testId, terminalState] of [
    ['preview-combobox-empty', 'empty'],
    ['preview-combobox-error', 'error'],
  ] as const) {
    const trigger = page.getByTestId(testId)
    await trigger.click()
    await advanceVisualReadiness(page)
    await expect(trigger).toHaveAttribute('data-load-state', terminalState)
    await page.keyboard.press('Escape')
    await advanceVisualReadiness(page)
    await trigger.blur()
    await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  }
}

export const test = base.extend<VisualFixtures>({
  visualProject: async ({ browserName: _browserName }, use, testInfo) => {
    await use(metadataForProject(testInfo.project.metadata))
  },

  unexpectedRequests: async ({ page, baseURL }, use) => {
    if (!baseURL) throw new Error('PLAYWRIGHT_BASE_URL did not reach the visual fixture.')
    const allowedOrigin = new URL(baseURL).origin
    const unexpected: string[] = []

    await page.route('**/*', async (route) => {
      const requestUrl = new URL(route.request().url())
      const isDocumentAsset =
        requestUrl.origin === allowedOrigin && !requestUrl.pathname.startsWith('/api/')
      const isInline = ['about:', 'blob:', 'data:'].includes(requestUrl.protocol)

      if (isDocumentAsset || isInline) {
        await route.continue()
        return
      }

      unexpected.push(`${route.request().method()} ${route.request().url()}`)
      await route.abort('blockedbyclient')
    })

    await use(unexpected)
    expect(unexpected, 'The visual route must use synthetic local data only.').toEqual([])
  },

  openDesignSystem: async ({ page, context, baseURL, visualProject, unexpectedRequests }, use) => {
    if (!baseURL) throw new Error('PLAYWRIGHT_BASE_URL did not reach the visual fixture.')
    const base = new URL(baseURL)

    await page.clock.setFixedTime(new Date(FIXED_TIME))
    await context.addCookies([
      {
        name: 'sara_locale',
        value: visualProject.uiLocale,
        domain: base.hostname,
        path: '/',
        httpOnly: false,
        secure: base.protocol === 'https:',
        sameSite: 'Lax',
      },
    ])
    await page.addInitScript((themePreference) => {
      window.localStorage.setItem('theme', themePreference)
      window.localStorage.setItem(
        'sara.appearance',
        JSON.stringify({
          density: 'comfortable',
          contrastMode: 'normal',
          textScale: 'normal',
          readingSpacing: 'normal',
          reducedMotion: 'always',
        })
      )
    }, visualProject.themePreference)

    const open = async () => {
      await page.goto('/design-system', { waitUntil: 'domcontentloaded' })
      await page.clock.pauseAt(new Date(FIXED_TIME))
      const successToast = page.locator('.sara-toast--success')
      await expect(successToast).toBeVisible()
      await page.addStyleTag({ content: DETERMINISTIC_STYLE })
      await expect(page.locator('[data-preview-section]')).toHaveCount(30)
      await expect(page.locator('section[aria-labelledby^="tokens-"]')).toHaveCount(7)
      const navigationSections = page.locator('[data-navigation-section]')
      await expect(navigationSections).toHaveCount(NAVIGATION_PREVIEW_NAMES.length)
      expect(
        await navigationSections.evaluateAll((sections) =>
          sections.map((section) => section.getAttribute('data-navigation-section'))
        )
      ).toEqual([...NAVIGATION_PREVIEW_NAMES])
      const layoutSections = page.locator('[data-layout-section]')
      await expect(layoutSections).toHaveCount(LAYOUT_SECTION_NAMES.length)
      expect(
        await layoutSections.evaluateAll((sections) =>
          sections.map((section) => section.getAttribute('data-layout-section'))
        )
      ).toEqual([...LAYOUT_SECTION_NAMES])
      await primeAsyncComboboxes(page)

      if (visualProject.uiLocale === 'de') {
        await selectRouteMode(page, 'preview-locale', 'de', 'data-locale')
      } else {
        await expect(page.locator(VISUAL_PREVIEW_ROOT)).toHaveAttribute('data-locale', 'en')
      }

      if (visualProject.themePreference === 'system') {
        await selectRouteMode(page, 'preview-theme', 'system', 'data-theme-preference')
      } else {
        await expect(page.locator(VISUAL_PREVIEW_ROOT)).toHaveAttribute(
          'data-theme-preference',
          'light'
        )
      }

      await expect(page.locator(VISUAL_PREVIEW_ROOT)).toHaveAttribute(
        'data-resolved-theme',
        'light'
      )
      await expect(page.locator('html')).not.toHaveClass(/(?:^|\s)dark(?:\s|$)/)
      expect(
        await page.locator('html').evaluate((element) => getComputedStyle(element).colorScheme)
      ).toBe('light')
      await page.evaluate(() => document.fonts.ready)
      await advanceVisualReadiness(page)
      await expect(successToast).toBeVisible()
      expect(unexpectedRequests).toEqual([])
      return page
    }

    await use(open)
  },
})

export { expect }
