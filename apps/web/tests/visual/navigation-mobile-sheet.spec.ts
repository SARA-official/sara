import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import type { Locator, Page } from '@playwright/test'

import { expect, test } from './fixtures/deterministic'
import { measureFocusContrast, measureTargetSize } from './helpers/measure'
import { advanceVisualReadiness } from './helpers/readiness'

const axePath = require.resolve('axe-core/axe.min.js')
const mobileDrawerCss = readFileSync(
  resolve(process.cwd(), 'src/design-system/patterns/MobileDrawer/MobileDrawer.module.css'),
  'utf8'
)

type AxeFinding = {
  help: string
  id: string
  impact: string | null
  nodes: Array<{ html: string; target: string[] }>
}

type AxeResult = {
  incomplete: AxeFinding[]
  violations: AxeFinding[]
}

function primaryDialog(page: Page) {
  return page.locator('[role="dialog"]#navigation-preview-primary')
}

async function openPrimaryDrawer(page: Page, trigger: Locator) {
  await expect(page.locator('[role="dialog"][data-sara-mobile-drawer]')).toHaveCount(0)
  await trigger.focus()
  await expect(trigger).toBeFocused()
  await trigger.click()
  await advanceVisualReadiness(page)
  await expect(page.locator('[role="dialog"][data-sara-mobile-drawer]')).toHaveCount(1)
  const dialog = primaryDialog(page)
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAccessibleName(/\S/u)
  await expect(
    page.locator('[role="dialog"]#navigation-preview-secondary')
  ).toHaveCount(0)
  return dialog
}

async function clickScrim(page: Page, dialog: Locator) {
  await dialog.evaluate((element) => {
    const overlay = element.previousElementSibling?.previousElementSibling
    if (!(overlay instanceof HTMLElement) || !overlay.nextElementSibling?.hasAttribute('data-sara-mobile-drawer-probe')) {
      throw new Error('The Navigation MobileDrawer has no adjacent scrim.')
    }
    overlay.dataset.visualNavigationOverlay = 'true'
  })
  const overlay = page.locator('[data-visual-navigation-overlay="true"]')
  await overlay.click({ position: { x: 8, y: 8 } })
  await advanceVisualReadiness(page)
}

test('proves the Navigation MobileDrawer lifecycle, geometry, safe area, keyboard, and axe contract', async ({
  openDesignSystem,
  page,
}, testInfo) => {
  await openDesignSystem()

  expect(mobileDrawerCss).toContain('env(safe-area-inset-top, 0px)')
  expect(mobileDrawerCss).toContain('--sara-drawer-bottom-inset: env(safe-area-inset-bottom, 0px)')
  expect(mobileDrawerCss).toContain('max-block-size: calc(100dvh - var(--sara-mobile-drawer-top) - var(--sara-space-6))')
  expect(mobileDrawerCss).toContain('padding-block-end: calc(var(--sara-space-2) + var(--sara-drawer-bottom-inset))')
  expect(mobileDrawerCss).toContain('inset-block-end: calc(100% - 100lvh)')

  const trigger = page.locator('[data-navigation-action="open-mobile-drawer"]')
  const routeTarget = page.locator('[data-navigation-action="route-focus-target"]')
  await expect(trigger).toBeVisible()
  await expect(trigger).toHaveAccessibleName(/\S/u)
  await expect(routeTarget).toBeVisible()

  const dialog = await openPrimaryDrawer(page, trigger)
  const close = dialog.locator('header > button:last-child')
  const title = dialog.locator('header h2')
  const body = dialog.locator('[data-sara-scroll]')
  await expect(title).toBeVisible()
  await expect(title).toHaveText(/\S/u)
  await expect(close).toBeVisible()
  await expect(close).toHaveAccessibleName(/\S/u)

  await dialog.evaluate((element) => {
    const overlay = element.previousElementSibling?.previousElementSibling
    if (!(overlay instanceof HTMLElement) || !overlay.nextElementSibling?.hasAttribute('data-sara-mobile-drawer-probe')) {
      throw new Error('The Navigation MobileDrawer has no adjacent scrim.')
    }
    overlay.dataset.visualNavigationOverlay = 'true'
  })
  const overlay = page.locator('[data-visual-navigation-overlay="true"]')
  await expect(overlay).toBeVisible()

  const viewport = page.viewportSize()
  const dialogBox = await dialog.boundingBox()
  const overlayBox = await overlay.boundingBox()
  if (!viewport || !dialogBox || !overlayBox) {
    throw new Error('The Navigation MobileDrawer has no measurable viewport geometry.')
  }
  const dialogStyle = await dialog.evaluate((element) => {
    const style = getComputedStyle(element)
    const grip = element.querySelector('[role="slider"]') as HTMLElement
    const bar = getComputedStyle(grip.querySelector('span') as HTMLElement)
    const hit = getComputedStyle(grip, '::after')
    return {
      borderStartStartRadius: style.borderStartStartRadius,
      borderStartEndRadius: style.borderStartEndRadius,
      height: style.height,
      maxBlockSize: style.maxBlockSize,
      grabber: {
        backgroundColor: bar.backgroundColor,
        blockSize: bar.blockSize,
        hitWidth: hit.inlineSize,
        hitHeight: hit.blockSize,
        inlineSize: bar.inlineSize,
      },
    }
  })
  const overlayStyle = await overlay.evaluate((element) => {
    const style = getComputedStyle(element, '::before')
    return { backgroundColor: style.backgroundColor, opacity: Number.parseFloat(style.opacity) }
  })
  const bodyStyle = await body.evaluate((element) => {
    const style = getComputedStyle(element)
    return { overflowY: style.overflowY, paddingBottom: Number.parseFloat(style.paddingBottom) }
  })

  expect(overlayBox.x).toBe(0)
  expect(overlayBox.y).toBe(0)
  expect(overlayBox.width).toBe(viewport.width)
  expect(overlayBox.height).toBe(viewport.height)
  expect(overlayStyle.backgroundColor).not.toBe('rgba(0, 0, 0, 0)')
  expect(overlayStyle.opacity).toBeGreaterThan(0)
  expect(dialogStyle.borderStartStartRadius).toBe('20px')
  expect(dialogStyle.borderStartEndRadius).toBe('20px')
  expect(Number.parseFloat(dialogStyle.height)).toBeGreaterThan(0)
  const room = await page.locator('[data-sara-mobile-drawer-probe]').evaluate((node) => node.getBoundingClientRect().height)
  expect(Number.parseFloat(dialogStyle.maxBlockSize)).toBe(room)
  expect(dialogBox.height).toBe(Math.round(Number.parseFloat(dialogStyle.maxBlockSize) * 0.7))
  expect(dialogBox.y + dialogBox.height).toBe(viewport.height)
  expect(dialogBox.height).toBeLessThanOrEqual(viewport.height * 0.74 + 1)
  expect(bodyStyle.overflowY).toBe('auto')
  expect(bodyStyle.paddingBottom).toBeGreaterThan(0)
  expect(dialogStyle.grabber.hitWidth).toBe('44px')
  expect(dialogStyle.grabber.hitHeight).toBe('44px')
  expect(dialogStyle.grabber.inlineSize).toBe('44px')
  expect(dialogStyle.grabber.blockSize).toBe('4px')
  expect(dialogStyle.grabber.backgroundColor).not.toBe('rgba(0, 0, 0, 0)')

  const triggerTarget = await measureTargetSize(trigger)
  const closeTarget = await measureTargetSize(close)
  expect(triggerTarget.width).toBeGreaterThanOrEqual(44)
  expect(triggerTarget.height).toBeGreaterThanOrEqual(44)
  expect(closeTarget.width).toBeGreaterThanOrEqual(44)
  expect(closeTarget.height).toBeGreaterThanOrEqual(44)

  const focus = await measureFocusContrast(close)
  expect(focus.indicatorWidth).toBeGreaterThanOrEqual(2)
  expect(focus.minimumContrast).toBeGreaterThanOrEqual(3)
  const focusableCount = await dialog.locator('button, input, [href], [tabindex="0"]').count()
  expect(focusableCount).toBeGreaterThanOrEqual(2)
  for (let index = 0; index < focusableCount + 2; index += 1) {
    await page.keyboard.press('Tab')
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true)
  }

  await page.addScriptTag({ path: axePath })
  const axeResultPromise = page.evaluate<AxeResult>(async () => {
    const axe = (
      window as typeof window & {
        axe: { run: (context: Document, options: Record<string, unknown>) => Promise<AxeResult> }
      }
    ).axe
    return axe.run(document, {
      runOnly: {
        type: 'tag',
        values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'],
      },
      rules: { 'color-contrast': { enabled: true } },
    })
  })
  await advanceVisualReadiness(page)
  const axeResult = await axeResultPromise
  expect(axeResult.violations).toEqual([])

  await testInfo.attach('navigation-mobile-sheet-measurements.json', {
    body: Buffer.from(
      JSON.stringify(
        {
          axeIncomplete: axeResult.incomplete,
          body: bodyStyle,
          closeTarget,
          dialog: { ...dialogBox, ...dialogStyle },
          focus,
          scrim: { ...overlayBox, ...overlayStyle },
          triggerTarget,
          viewport,
        },
        null,
        2
      )
    ),
    contentType: 'application/json',
  })

  await page.keyboard.press('Escape')
  await advanceVisualReadiness(page)
  await expect(page.locator('[role="dialog"][data-sara-mobile-drawer]')).toHaveCount(0)
  await expect(trigger).toBeFocused()

  const scrimDialog = await openPrimaryDrawer(page, trigger)
  await clickScrim(page, scrimDialog)
  await expect(page.locator('[role="dialog"][data-sara-mobile-drawer]')).toHaveCount(0)
  await expect(trigger).toBeFocused()

  const routeDialog = await openPrimaryDrawer(page, trigger)
  await routeDialog.locator('[data-navigation-action="route-change"]').click()
  await advanceVisualReadiness(page)
  await expect(page.locator('[role="dialog"][data-sara-mobile-drawer]')).toHaveCount(0)
  await expect(routeTarget).toBeFocused()

  const serialDialog = await openPrimaryDrawer(page, trigger)
  await serialDialog.locator('[data-navigation-action="open-second-drawer"]').click()
  await advanceVisualReadiness(page)
  await expect(page.locator('[role="dialog"][data-sara-mobile-drawer]')).toHaveCount(1)
  const secondaryDialog = page.locator(
    '[role="dialog"]#navigation-preview-secondary'
  )
  await expect(secondaryDialog).toBeVisible()
  await expect(secondaryDialog).toHaveAccessibleName(/\S/u)
  await expect(primaryDialog(page)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await advanceVisualReadiness(page)
  await expect(page.locator('[role="dialog"][data-sara-mobile-drawer]')).toHaveCount(0)

  await page.setViewportSize({ width: 390, height: 844 })
  const orientationDialog = await openPrimaryDrawer(page, trigger)
  await page.setViewportSize({ width: 844, height: 390 })
  await advanceVisualReadiness(page)
  const landscapeBox = await orientationDialog.boundingBox()
  if (!landscapeBox) throw new Error('The open Navigation MobileDrawer vanished after resize.')
  expect(landscapeBox.x).toBeGreaterThanOrEqual(0)
  expect(landscapeBox.y).toBeGreaterThanOrEqual(0)
  expect(landscapeBox.x + landscapeBox.width).toBeLessThanOrEqual(844)
  expect(landscapeBox.y + landscapeBox.height).toBeLessThanOrEqual(390)
  await page.keyboard.press('Escape')
  await advanceVisualReadiness(page)

  await page.setViewportSize({ width: 390, height: 844 })
  const keyboardDialog = await openPrimaryDrawer(page, trigger)
  const input = keyboardDialog.locator('[data-navigation-action="drawer-input"]')
  await input.evaluate((element) => {
    const spacer = document.createElement('div')
    spacer.dataset.visualKeyboardSpacer = 'true'
    spacer.style.blockSize = '420px'
    element.parentElement?.before(spacer)
  })
  await input.focus()
  await expect(input).toBeFocused()
  await page.setViewportSize({ width: 390, height: 420 })
  await advanceVisualReadiness(page)
  const inputBox = await input.boundingBox()
  const visualViewportHeight = await page.evaluate(() => visualViewport?.height ?? innerHeight)
  if (!inputBox) throw new Error('The focused MobileDrawer input has no measurable geometry.')
  expect(inputBox.y).toBeGreaterThanOrEqual(0)
  expect(inputBox.y + inputBox.height).toBeLessThanOrEqual(visualViewportHeight)
  expect(await keyboardDialog.evaluate((element) => element.contains(document.activeElement))).toBe(
    true
  )
})
