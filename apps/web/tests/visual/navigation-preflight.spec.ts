import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import type { Locator, Page } from '@playwright/test'

import {
  installChatPreview,
  seedPreviewSession as seedChatPreviewSession,
} from '../helpers/chat-preview'
import {
  installContactsPreview,
  seedPreviewSession as seedContactsPreviewSession,
} from '../helpers/contacts-preview'
import {
  installTasksPreview,
  seedPreviewSession as seedTasksPreviewSession,
} from '../helpers/tasks-preview'
import {
  semanticVariablesFromPalette,
  THEME_ROLE_TO_CSS_VARIABLE,
} from '../../src/design-system/themes/theme-css'
import { THEME_PRESETS } from '../../src/design-system/themes/tokens'
import { expect, test } from './fixtures/deterministic'
import { assertEvidenceTargetUnobstructed, dismissEvidenceToast } from './helpers/evidence-overlap'
import { measureTargetSize } from './helpers/measure'
import { advanceVisualReadiness } from './helpers/readiness'
import { VISUAL_STATES, type VisualState } from './matrix'

const MOBILE_VIEWPORT = { width: 390, height: 844 } as const
const DESKTOP_VIEWPORT = { width: 1440, height: 900 } as const
const GEOMETRY_TOLERANCE = 1
const mobileDrawerCss = readFileSync(
  resolve(process.cwd(), 'src/design-system/patterns/MobileDrawer/MobileDrawer.module.css'),
  'utf8'
)

async function expectCriticalRouteShell(page: Page, pathname: string, paneSelector: string) {
  const response = await page.goto(pathname, { waitUntil: 'domcontentloaded' })
  expect(response?.status(), `${pathname} document response`).toBe(200)
  await expect(page).toHaveURL(new RegExp(`${pathname.replace('/', '\\/')}(?:\\?.*)?$`, 'u'))
  await expect(page.locator(paneSelector)).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('data-theme-preset', 'sara-calm')
  await expect(page.locator('html')).not.toHaveClass(/(?:^|\s)dark(?:\s|$)/)
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    `${pathname} must not pan horizontally`
  ).toBe(true)
}

test('reaches the canonical Chat route with only its local synthetic fixture', async ({
  baseURL,
  context,
  page,
  unexpectedRequests,
}, testInfo) => {
  if (!baseURL) throw new Error('PLAYWRIGHT_BASE_URL did not reach the visual fixture.')
  await seedChatPreviewSession(context, baseURL)
  const preview = await installChatPreview(page)

  await expectCriticalRouteShell(page, '/chat', '[data-sara-chat-pane="entry"]')
  expect(unexpectedRequests).toEqual([])

  await testInfo.attach('critical-route-chat-requests.json', {
    body: Buffer.from(JSON.stringify(preview.requests, null, 2)),
    contentType: 'application/json',
  })
})

test('reaches the canonical Tasks route with only its local synthetic fixture', async ({
  baseURL,
  context,
  page,
  unexpectedRequests,
}, testInfo) => {
  if (!baseURL) throw new Error('PLAYWRIGHT_BASE_URL did not reach the visual fixture.')
  await seedTasksPreviewSession(context, baseURL)
  const preview = await installTasksPreview(page)

  await expectCriticalRouteShell(page, '/tasks', '[data-sara-tasks-pane="board"]')
  expect(unexpectedRequests).toEqual([])

  await testInfo.attach('critical-route-tasks-requests.json', {
    body: Buffer.from(JSON.stringify(preview.requests, null, 2)),
    contentType: 'application/json',
  })
})

const WORKSPACE_PREVIEW_REQUESTS = [
  /^GET \/api\/tenant\/current(?:\?|$)/u,
  /^GET \/api\/settings\/modules(?:\?|$)/u,
  /^GET \/api\/user\/notifications(?:\/summary)?(?:\?|$)/u,
  /^GET \/api\/user\/profile(?:\?|$)/u,
  /^GET \/api\/tenants(?:\?|$)/u,
  /^GET \/api\/me(?:\?|$)/u,
  /^GET \/api\/employees(?:\?|$)/u,
  /^GET \/api\/hats(?:\?|$)/u,
  /^GET \/api\/tasks\/events(?:\?|$)/u,
  /^POST \/api\/activity-events(?:\/batch)?(?:\?|$)/u,
] as const

const THEME_ROUTE_PREVIEWS = [
  {
    path: '/chat',
    pane: '[data-sara-chat-pane="entry"]',
    install: installChatPreview,
    seed: seedChatPreviewSession,
    requests: [
      ...WORKSPACE_PREVIEW_REQUESTS,
      /^GET \/api\/chat\/engine-presets(?:\?|$)/u,
      /^GET \/api\/chat\/threads(?:\?|$)/u,
    ],
  },
  {
    path: '/contacts',
    pane: 'table:has-text("Ada Lovelace")',
    install: installContactsPreview,
    seed: seedContactsPreviewSession,
    requests: [
      ...WORKSPACE_PREVIEW_REQUESTS,
      /^GET \/api\/tenant\/current(?:\?|$)/u,
      /^GET \/api\/contacts-enhanced\/filter-options(?:\?|$)/u,
      /^GET \/api\/contacts-enhanced\/enriched(?:\?|$)/u,
      /^GET \/api\/companies(?:\?|$)/u,
      /^GET \/api\/projects(?:\?|$)/u,
    ],
  },
] as const

for (const route of THEME_ROUTE_PREVIEWS) {
  for (const preset of THEME_PRESETS) {
    for (const mode of ['light', 'dark'] as const) {
      test(`renders ${preset.id} in ${mode} on ${route.path}`, async ({
        baseURL,
        context,
        page,
        unexpectedRequests,
      }) => {
        if (!baseURL) throw new Error('PLAYWRIGHT_BASE_URL did not reach the visual fixture.')
        const base = new URL(baseURL)
        await route.seed(context, baseURL)
        const preview = await route.install(page)
        await page.route('**/api/user/preferences', (requestRoute) =>
          requestRoute.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              data: {
                theme: mode,
                density: 'comfortable',
                additional_preferences: {
                  appearance: {
                    themePreset: preset.id,
                    contrastMode: 'normal',
                    textScale: 'normal',
                    readingSpacing: 'normal',
                    reducedMotion: 'system',
                    customTheme: null,
                  },
                },
              },
            }),
          })
        )
        const appearance = {
          v: 1,
          p: preset.id,
          m: mode,
          d: 'comfortable',
          c: 'normal',
          t: 'normal',
          r: 'normal',
          x: 'system',
          u: null,
        } as const
        await context.addCookies([
          {
            name: 'SARA_APPEARANCE',
            value: encodeURIComponent(JSON.stringify(appearance)),
            domain: base.hostname,
            path: '/',
            sameSite: 'Lax',
            secure: base.protocol === 'https:',
          },
        ])

        const response = await page.goto(route.path, { waitUntil: 'domcontentloaded' })
        expect(response?.status(), `${route.path} document response`).toBe(200)
        await expect(page.locator(route.pane)).toBeVisible()

        const root = page.locator('html')
        await expect(root).toHaveAttribute('data-theme-preset', preset.id)
        if (mode === 'dark') await expect(root).toHaveClass(/(?:^|\s)dark(?:\s|$)/)
        else await expect(root).not.toHaveClass(/(?:^|\s)dark(?:\s|$)/)

        const expectedVariables = semanticVariablesFromPalette(preset[mode])
        const actualVariables = await root.evaluate((element, variables) => {
          const style = getComputedStyle(element)
          return Object.fromEntries(
            variables.map((name) => [name, style.getPropertyValue(name).trim()])
          )
        }, Object.values(THEME_ROLE_TO_CSS_VARIABLE))
        expect(actualVariables).toEqual(expectedVariables)
        expect(
          preview.requests.filter(
            (request) => !route.requests.some((pattern) => pattern.test(request))
          ),
          `${route.path} made an API request outside its local preview contract`
        ).toEqual([])
        expect(unexpectedRequests).toEqual([])
      })
    }
  }
}

test('preflights Toast-free TopHeader and open MobileDrawer evidence targets', async ({
  openDesignSystem,
  page,
  visualProject,
}) => {
  await openDesignSystem()

  const topHeaderSection = page.locator('[data-navigation-section="TopHeader"]')
  await topHeaderSection.scrollIntoViewIfNeeded()
  await advanceVisualReadiness(page)
  await dismissEvidenceToast(page)
  await assertEvidenceTargetUnobstructed(topHeaderSection, 'TopHeader evidence')

  if (visualProject.viewportName !== 'mobile-390x844') return

  await applyVisualState(page, 'long-text')
  const trigger = page.locator('[data-navigation-action="open-mobile-drawer"]')
  await trigger.click()
  await advanceVisualReadiness(page)
  const dialog = page.locator('[role="dialog"]#navigation-preview-primary')
  await expect(dialog).toBeVisible()
  await assertEvidenceTargetUnobstructed(dialog, 'open MobileDrawer body/actions evidence')
  await assertEvidenceTargetUnobstructed(
    dialog.locator('[data-sara-scroll]'),
    'open MobileDrawer body evidence'
  )
  await assertOpenMobileDrawerStackIsolation(dialog)
})

interface Rectangle {
  bottom: number
  height: number
  left: number
  right: number
  top: number
  width: number
  x: number
  y: number
}

interface AncestorMeasurement {
  className: string
  clientWidth: number
  inlineSize: string
  minInlineSize: string
  overflowX: string
  rectangle: Rectangle
  scrollWidth: number
  tagName: string
}

interface SheetStackDefect {
  label: string
  point: { x: number; y: number }
  topElement: { className: string; tagName: string }
}

async function assertOpenMobileDrawerStackIsolation(dialog: Locator) {
  const defects = await dialog.evaluate<SheetStackDefect[]>((sheet) => {
    const overlay = sheet.previousElementSibling?.previousElementSibling
    if (!(overlay instanceof HTMLElement) || !overlay.nextElementSibling?.hasAttribute('data-sara-mobile-drawer-probe')) {
      throw new Error('The open MobileDrawer has no adjacent scrim.')
    }

    const startIcon = document.querySelector<HTMLElement>(
      '[data-navigation-section="MobileNavigation"] a[data-area="today"] .sara-icon'
    )
    if (!startIcon) throw new Error('The semantic Start navigation icon is missing.')

    const found: SheetStackDefect[] = []
    const record = (label: string, x: number, y: number, topElement: Element | null) => {
      if (found.length >= 20) return
      found.push({
        label,
        point: { x, y },
        topElement: {
          className: topElement instanceof HTMLElement ? topElement.className : '',
          tagName: topElement?.tagName ?? 'NONE',
        },
      })
    }

    const startRectangle = startIcon.getBoundingClientRect()
    for (let y = Math.floor(startRectangle.top); y < Math.ceil(startRectangle.bottom); y += 1) {
      for (let x = Math.floor(startRectangle.left); x < Math.ceil(startRectangle.right); x += 1) {
        const topElement = document.elementFromPoint(x + 0.5, y + 0.5)
        if (topElement !== overlay && !overlay.contains(topElement)) {
          record('semantic Start icon is not beneath the scrim', x, y, topElement)
        }
      }
    }

    const actions = sheet.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    )
    for (const [actionIndex, action] of [...actions].entries()) {
      const rectangle = action.getBoundingClientRect()
      for (let y = Math.floor(rectangle.top); y < Math.ceil(rectangle.bottom); y += 1) {
        for (let x = Math.floor(rectangle.left); x < Math.ceil(rectangle.right); x += 1) {
          const topElement = document.elementFromPoint(x + 0.5, y + 0.5)
          if (!topElement || !sheet.contains(topElement)) {
            record(
              `MobileDrawer action ${actionIndex} is pierced by an outside layer`,
              x,
              y,
              topElement
            )
          }
        }
      }
    }

    return found
  })

  expect(
    defects,
    'Every semantic Start icon pixel must remain beneath the scrim and every MobileDrawer action pixel must remain topmost inside the dialog'
  ).toEqual([])
}

async function rectangle(locator: Locator): Promise<Rectangle> {
  return locator.evaluate<Rectangle>((element) => {
    const box = element.getBoundingClientRect()
    if (box.width <= 0 || box.height <= 0) {
      throw new Error('The 5B preflight target has no rendered rectangle.')
    }
    return {
      bottom: box.bottom,
      height: box.height,
      left: box.left,
      right: box.right,
      top: box.top,
      width: box.width,
      x: box.x,
      y: box.y,
    }
  })
}

function recordInsideHorizontal(
  inner: Rectangle,
  outer: Rectangle,
  message: string,
  defects: string[],
  tolerance = GEOMETRY_TOLERANCE
) {
  if (inner.left < outer.left - tolerance) {
    defects.push(`${message}: left ${inner.left}px is before ${outer.left}px.`)
  }
  if (inner.right > outer.right + tolerance) {
    defects.push(`${message}: right ${inner.right}px exceeds ${outer.right}px.`)
  }
}

function expectInsideRectangle(inner: Rectangle, outer: Rectangle, message: string) {
  expect(inner.left, `${message}: left edge`).toBeGreaterThanOrEqual(
    outer.left - GEOMETRY_TOLERANCE
  )
  expect(inner.top, `${message}: top edge`).toBeGreaterThanOrEqual(outer.top - GEOMETRY_TOLERANCE)
  expect(inner.right, `${message}: right edge`).toBeLessThanOrEqual(
    outer.right + GEOMETRY_TOLERANCE
  )
  expect(inner.bottom, `${message}: bottom edge`).toBeLessThanOrEqual(
    outer.bottom + GEOMETRY_TOLERANCE
  )
}

async function measureAncestors(locator: Locator) {
  return locator.evaluate<AncestorMeasurement[]>((element) => {
    if (!(element instanceof HTMLElement)) {
      throw new Error('The 5B preflight ancestor target must be an HTML element.')
    }
    const measurements: AncestorMeasurement[] = []
    let current: HTMLElement | null = element
    while (current) {
      const bounds = current.getBoundingClientRect()
      const style = getComputedStyle(current)
      measurements.push({
        className: current.className,
        clientWidth: current.clientWidth,
        inlineSize: style.inlineSize,
        minInlineSize: style.minInlineSize,
        overflowX: style.overflowX,
        rectangle: {
          bottom: bounds.bottom,
          height: bounds.height,
          left: bounds.left,
          right: bounds.right,
          top: bounds.top,
          width: bounds.width,
          x: bounds.x,
          y: bounds.y,
        },
        scrollWidth: current.scrollWidth,
        tagName: current.tagName,
      })
      if (current.hasAttribute('data-navigation-section')) break
      current = current.parentElement
    }
    return measurements
  })
}

async function expectPreviewContained(
  page: Page,
  preview: Locator,
  interactive: Locator,
  content: Locator,
  label: string,
  defects: string[]
) {
  await expect(preview, `${label} preview`).toBeVisible()
  const previewRectangle = await rectangle(preview)
  const viewportRectangle: Rectangle = {
    bottom: MOBILE_VIEWPORT.height,
    height: MOBILE_VIEWPORT.height,
    left: 0,
    right: MOBILE_VIEWPORT.width,
    top: 0,
    width: MOBILE_VIEWPORT.width,
    x: 0,
    y: 0,
  }
  if (previewRectangle.width !== MOBILE_VIEWPORT.width) {
    defects.push(
      `${label} rendered preview width is ${previewRectangle.width}px, expected ${MOBILE_VIEWPORT.width}px.`
    )
  }
  recordInsideHorizontal(
    previewRectangle,
    viewportRectangle,
    `${label} preview in the 390px viewport`,
    defects
  )

  const ancestors = await measureAncestors(preview)
  for (const [index, ancestor] of ancestors.entries()) {
    const parsedMinimum = Number.parseFloat(ancestor.minInlineSize)
    if (Number.isFinite(parsedMinimum) && parsedMinimum > MOBILE_VIEWPORT.width) {
      defects.push(
        `${label} ancestor ${index} min-inline-size is ${parsedMinimum}px, above ${MOBILE_VIEWPORT.width}px.`
      )
    }
    const parsedInlineSize = Number.parseFloat(ancestor.inlineSize)
    if (Number.isFinite(parsedInlineSize) && parsedInlineSize > MOBILE_VIEWPORT.width) {
      defects.push(
        `${label} ancestor ${index} inline-size is ${parsedInlineSize}px, above ${MOBILE_VIEWPORT.width}px.`
      )
    }
    recordInsideHorizontal(
      ancestor.rectangle,
      viewportRectangle,
      `${label} ancestor ${index} in viewport`,
      defects
    )
    const overflow = ancestor.scrollWidth - ancestor.clientWidth
    if (overflow > GEOMETRY_TOLERANCE) {
      defects.push(`${label} ancestor ${index} horizontal overflow is ${overflow}px.`)
    }
    if (/^(?:clip|hidden)$/u.test(ancestor.overflowX)) {
      recordInsideHorizontal(
        previewRectangle,
        ancestor.rectangle,
        `${label} preview inside clipping ancestor ${index}`,
        defects
      )
    }
  }

  const interactiveMeasurements = await interactive.evaluateAll((elements) =>
    elements.map((element) => {
      const bounds = element.getBoundingClientRect()
      return {
        rectangle: {
          bottom: bounds.bottom,
          height: bounds.height,
          left: bounds.left,
          right: bounds.right,
          top: bounds.top,
          width: bounds.width,
          x: bounds.x,
          y: bounds.y,
        },
        visible:
          element instanceof HTMLElement &&
          element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
      }
    })
  )
  const interactiveCount = interactiveMeasurements.length
  expect.soft(interactiveCount, `${label} interactive inventory`).toBeGreaterThan(0)
  for (const [index, measurement] of interactiveMeasurements.entries()) {
    if (!measurement.visible) defects.push(`${label} interactive ${index} is not visible.`)
    const controlRectangle = measurement.rectangle
    recordInsideHorizontal(
      controlRectangle,
      previewRectangle,
      `${label} interactive ${index} in preview`,
      defects
    )
    recordInsideHorizontal(
      controlRectangle,
      viewportRectangle,
      `${label} interactive ${index} in viewport`,
      defects
    )
  }

  const contentMeasurements = await content.evaluateAll((elements) =>
    elements.map((element) => {
      const bounds = element.getBoundingClientRect()
      return {
        rectangle: {
          bottom: bounds.bottom,
          height: bounds.height,
          left: bounds.left,
          right: bounds.right,
          top: bounds.top,
          width: bounds.width,
          x: bounds.x,
          y: bounds.y,
        },
        visible:
          element instanceof HTMLElement &&
          element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
      }
    })
  )
  for (const [index, measurement] of contentMeasurements.entries()) {
    if (!measurement.visible || measurement.rectangle.width <= 0) continue
    recordInsideHorizontal(
      measurement.rectangle,
      previewRectangle,
      `${label} content ${index} in preview`,
      defects
    )
    recordInsideHorizontal(
      measurement.rectangle,
      viewportRectangle,
      `${label} content ${index} in viewport`,
      defects
    )
  }

  return { ancestors, previewRectangle }
}

async function applyVisualState(page: Page, state: VisualState) {
  const selections: Record<string, string> = {
    'preview-density': state === 'compact' ? 'compact' : 'comfortable',
    'preview-contrast': state === 'contrast-high' ? 'high' : 'normal',
    'preview-text-scale': state === 'text-scale-x-large' ? 'x-large' : 'normal',
    'preview-reading-spacing': state === 'reading-spacing-increased' ? 'increased' : 'normal',
    'preview-long-text': state === 'long-text' ? 'on' : 'off',
  }
  for (const [name, value] of Object.entries(selections)) {
    const control = page.locator(`input[name="${name}"][value="${value}"]`)
    if (!(await control.isChecked())) await control.click()
    await expect(control).toBeChecked()
  }
  await page.evaluate(() => document.fonts.ready)
  await advanceVisualReadiness(page)
}

test('preflights every 390px 5B preview state against clipping', async ({
  openDesignSystem,
  page,
  visualProject,
}, testInfo) => {
  test.skip(visualProject.viewportName !== 'mobile-390x844')
  await openDesignSystem()
  const defects: string[] = []
  const proof: Record<string, unknown> = {}

  for (const state of VISUAL_STATES) {
    await applyVisualState(page, state)

    const topHeaderSection = page.locator('[data-navigation-section="TopHeader"]')
    const topHeader = topHeaderSection.locator('[data-zone="left"]').locator('..')
    const topHeaderPreview = topHeader.locator('..')
    const topHeaderProof = await expectPreviewContained(
      page,
      topHeaderPreview,
      topHeader.locator('button, a[href]'),
      topHeader.locator('*'),
      `${state} TopHeader`,
      defects
    )

    const mobileNavigationSection = page.locator('[data-navigation-section="MobileNavigation"]')
    const mobileBar = mobileNavigationSection.locator('header').first()
    const mobileNavigationPreview = mobileBar.locator('..')
    const mobileLinks = mobileNavigationSection.locator('nav a[data-area]')
    await expect(mobileLinks).toHaveCount(4)
    const mobileNavigationProof = await expectPreviewContained(
      page,
      mobileNavigationPreview,
      mobileNavigationSection.locator('header button, nav a[data-area]'),
      mobileNavigationPreview.locator('*'),
      `${state} MobileNavigation`,
      defects
    )

    const mobileDrawerSection = page.locator('[data-navigation-section="MobileDrawer"]')
    const mobileDrawerTrigger = mobileDrawerSection.locator(
      '[data-navigation-action="open-mobile-drawer"]'
    )
    const mobileDrawerPreview = mobileDrawerTrigger.locator('..')
    const mobileDrawerProof = await expectPreviewContained(
      page,
      mobileDrawerPreview,
      mobileDrawerSection.locator(
        '[data-navigation-action="open-mobile-drawer"], [data-navigation-action="route-focus-target"]'
      ),
      mobileDrawerPreview.locator('*'),
      `${state} MobileDrawer`,
      defects
    )

    proof[state] = {
      mobileNavigation: mobileNavigationProof,
      mobileDrawer: mobileDrawerProof,
      topHeader: topHeaderProof,
    }
  }

  await testInfo.attach('navigation-preflight-mobile.json', {
    body: Buffer.from(JSON.stringify({ defects, proof }, null, 2)),
    contentType: 'application/json',
  })
  expect(defects).toEqual([])
})

test('preflights 390px MobileDrawer targets, focus, route close, safe area, and keyboard use', async ({
  openDesignSystem,
  page,
  visualProject,
}) => {
  test.skip(visualProject.viewportName !== 'mobile-390x844')
  await openDesignSystem()

  expect(mobileDrawerCss).toContain('env(safe-area-inset-top, 0px)')
  expect(mobileDrawerCss).toContain('--sara-drawer-bottom-inset: env(safe-area-inset-bottom, 0px)')
  expect(mobileDrawerCss).toContain('max-block-size: calc(100dvh - var(--sara-mobile-drawer-top) - var(--sara-space-6))')
  expect(mobileDrawerCss).toContain('padding-block-end: calc(var(--sara-space-2) + var(--sara-drawer-bottom-inset))')
  expect(mobileDrawerCss).toContain('inset-block-end: calc(100% - 100lvh)')

  const trigger = page.locator('[data-navigation-action="open-mobile-drawer"]')
  const routeTarget = page.locator('[data-navigation-action="route-focus-target"]')
  const triggerTarget = await measureTargetSize(trigger)
  expect(triggerTarget.width).toBeGreaterThanOrEqual(44)
  expect(triggerTarget.height).toBeGreaterThanOrEqual(44)

  await trigger.focus()
  await trigger.click()
  await advanceVisualReadiness(page)
  const dialog = page.locator('[role="dialog"]#navigation-preview-primary')
  await expect(dialog).toBeVisible()
  const controls = dialog.locator('button, input, [href], [tabindex="0"]')
  const controlCount = await controls.count()
  expect(controlCount).toBeGreaterThanOrEqual(4)
  for (let index = 0; index < controlCount; index += 1) {
    const target = await measureTargetSize(controls.nth(index))
    if ((await controls.nth(index).evaluate((element) => element.tagName)) === 'BUTTON') {
      expect(target.width).toBeGreaterThanOrEqual(44)
      expect(target.height).toBeGreaterThanOrEqual(44)
    }
  }
  for (let index = 0; index < controlCount + 1; index += 1) {
    await page.keyboard.press('Tab')
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true)
  }

  const input = dialog.locator('[data-navigation-action="drawer-input"]')
  await input.evaluate((element) => {
    const spacer = document.createElement('div')
    spacer.dataset.navigationPreflightKeyboardSpacer = 'true'
    spacer.style.blockSize = '420px'
    element.parentElement?.before(spacer)
  })
  await input.focus()
  await input.fill('Keyboard-safe input')
  await expect(input).toHaveValue('Keyboard-safe input')
  await page.setViewportSize({ width: MOBILE_VIEWPORT.width, height: 420 })
  await advanceVisualReadiness(page)
  const inputRectangle = await rectangle(input)
  expect(inputRectangle.top).toBeGreaterThanOrEqual(0)
  expect(inputRectangle.bottom).toBeLessThanOrEqual(420)
  expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true)

  await page.keyboard.press('Escape')
  await advanceVisualReadiness(page)
  await expect(input).toHaveValue('')
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await advanceVisualReadiness(page)
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()

  await page.setViewportSize(MOBILE_VIEWPORT)
  await trigger.click()
  await advanceVisualReadiness(page)
  await page.locator('[data-navigation-action="route-change"]').click()
  await advanceVisualReadiness(page)
  await expect(dialog).toHaveCount(0)
  await expect(routeTarget).toBeFocused()
})

test('preflights canonical desktop navigation and TopHeader geometry', async ({
  openDesignSystem,
  page,
  visualProject,
}, testInfo) => {
  test.skip(visualProject.viewportName !== 'desktop-1440x900')
  await openDesignSystem()
  expect(page.viewportSize()).toEqual(DESKTOP_VIEWPORT)

  const globalSection = page.locator('[data-navigation-section="GlobalNavigation"]')
  const navigation = globalSection.locator('nav').first()
  await expect(navigation.locator('[data-sara-scroll-owner="global-navigation"]')).toHaveCount(1)
  const navigationRectangle = await rectangle(navigation)
  const desktopDefects: string[] = []
  expect(navigationRectangle.width).toBe(248)
  const links = navigation.locator('a[data-area]')
  await expect(links).toHaveCount(5)
  expect(
    await links.evaluateAll((elements) => elements.map((element) => element.dataset.area))
  ).toEqual(['ask', 'today', 'work', 'relations', 'knowledge'])
  const activeWork = navigation.locator('a[data-area="work"]')
  await expect(activeWork).toHaveAttribute('aria-current', 'page')
  await expect(activeWork).toHaveAttribute('data-active', 'true')
  const activePaint = await activeWork.evaluate((element) => {
    const style = getComputedStyle(element)
    return { color: style.color, fontWeight: style.fontWeight }
  })
  const inactivePaint = await navigation.locator('a[data-area="today"]').evaluate((element) => {
    const style = getComputedStyle(element)
    return { color: style.color, fontWeight: style.fontWeight }
  })
  expect(activePaint).not.toEqual(inactivePaint)
  const linkRectangles: Rectangle[] = []
  for (let index = 0; index < 5; index += 1) {
    const link = links.nth(index)
    const linkRectangle = await rectangle(link)
    expect(linkRectangle.width).toBeGreaterThanOrEqual(24)
    expect(linkRectangle.height).toBe(30)
    expectInsideRectangle(linkRectangle, navigationRectangle, `desktop area ${index}`)
    linkRectangles.push(linkRectangle)
  }
  for (let index = 1; index < linkRectangles.length; index += 1) {
    const previousCenter = linkRectangles[index - 1].top + linkRectangles[index - 1].height / 2
    const currentCenter = linkRectangles[index].top + linkRectangles[index].height / 2
    expect(currentCenter - previousCenter).toBe(31)
  }
  await links.first().focus()
  await page.keyboard.press('Tab')
  await expect(links.nth(1)).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(links.first()).toBeFocused()

  for (const [index, ancestor] of (await measureAncestors(navigation)).entries()) {
    const overflow = ancestor.scrollWidth - ancestor.clientWidth
    if (overflow > GEOMETRY_TOLERANCE) {
      desktopDefects.push(
        `GlobalNavigation ancestor ${index} horizontal overflow is ${overflow}px.`
      )
    }
    if (/^(?:clip|hidden)$/u.test(ancestor.overflowX)) {
      recordInsideHorizontal(
        navigationRectangle,
        ancestor.rectangle,
        `GlobalNavigation inside clipping ancestor ${index}`,
        desktopDefects
      )
    }
  }

  const topHeaderSection = page.locator('[data-navigation-section="TopHeader"]')
  const topHeader = topHeaderSection.locator('[data-zone="left"]').locator('..')
  const topHeaderRectangle = await rectangle(topHeader)
  expect(topHeaderRectangle.height).toBe(44)
  const border = await topHeader.evaluate((element) => {
    const style = getComputedStyle(element)
    return {
      color: style.borderBottomColor,
      style: style.borderBottomStyle,
      width: style.borderBottomWidth,
    }
  })
  expect(border.width).toBe('1px')
  expect(border.style).toBe('solid')
  expect(border.color).not.toBe('rgba(0, 0, 0, 0)')
  const headerControls = topHeader.locator('button, a[href]')
  const headerControlCount = await headerControls.count()
  expect(headerControlCount).toBeGreaterThan(0)
  for (let index = 0; index < headerControlCount; index += 1) {
    const controlRectangle = await rectangle(headerControls.nth(index))
    expectInsideRectangle(
      controlRectangle,
      topHeaderRectangle,
      `desktop TopHeader control ${index}`
    )
    const target = await measureTargetSize(headerControls.nth(index))
    expect(target.width).toBeGreaterThanOrEqual(44)
    expect(target.height).toBeGreaterThanOrEqual(44)
  }
  expect(
    await topHeader.evaluate((element) => element.scrollWidth - element.clientWidth)
  ).toBeLessThanOrEqual(GEOMETRY_TOLERANCE)
  for (const [index, ancestor] of (await measureAncestors(topHeader)).entries()) {
    const overflow = ancestor.scrollWidth - ancestor.clientWidth
    if (overflow > GEOMETRY_TOLERANCE) {
      desktopDefects.push(`TopHeader ancestor ${index} horizontal overflow is ${overflow}px.`)
    }
    if (/^(?:clip|hidden)$/u.test(ancestor.overflowX)) {
      recordInsideHorizontal(
        topHeaderRectangle,
        ancestor.rectangle,
        `TopHeader inside clipping ancestor ${index}`,
        desktopDefects
      )
    }
  }
  expect(desktopDefects).toEqual([])

  await testInfo.attach('navigation-preflight-desktop.json', {
    body: Buffer.from(
      JSON.stringify(
        {
          activePaint,
          border,
          desktopDefects,
          inactivePaint,
          linkRectangles,
          navigationRectangle,
          topHeaderRectangle,
        },
        null,
        2
      )
    ),
    contentType: 'application/json',
  })
})
