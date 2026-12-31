import type { Locator, Page } from '@playwright/test'

import { expect, test } from './fixtures/deterministic'
import { measureNoOverflow, measureReflow, measureTargetSize } from './helpers/measure'
import { advanceVisualReadiness } from './helpers/readiness'
import { NAVIGATION_PREVIEW_NAMES, VISUAL_PREVIEW_ROOT } from './matrix'

const EXPECTED_DESKTOP_AREAS = [
  { area: 'ask', href: '/chat', label: 'Ask' },
  { area: 'today', href: '/', label: 'Today' },
  { area: 'work', href: '/tasks', label: 'Work' },
  { area: 'relations', href: '/contacts', label: 'Relations' },
  { area: 'knowledge', href: '/notes', label: 'Knowledge' },
] as const

const EXPECTED_MOBILE_AREAS = [
  { area: 'today', href: '/', label: 'Today' },
  { area: 'work', href: '/tasks', label: 'Work' },
  { area: 'relations', href: '/contacts', label: 'Relations' },
  { area: 'ask', href: '/chat', label: 'Ask' },
] as const

async function boundingBox(locator: Locator) {
  const box = await locator.boundingBox()
  if (!box) throw new Error('The navigation preview element has no measurable bounding box.')
  return box
}

async function assertNoOwnOverflow(locator: Locator) {
  const overflow = await locator.evaluate((element) => ({
    clientHeight: element.clientHeight,
    clientWidth: element.clientWidth,
    scrollHeight: element.scrollHeight,
    scrollWidth: element.scrollWidth,
  }))
  expect(overflow.scrollWidth - overflow.clientWidth).toBeLessThanOrEqual(1)
  expect(overflow.scrollHeight - overflow.clientHeight).toBeLessThanOrEqual(1)
  return overflow
}

async function selectDensity(page: Page, density: 'comfortable' | 'compact') {
  if (density === 'compact') {
    await page.locator('input[name="preview-density"][value="compact"]').click()
    await expect(page.locator(VISUAL_PREVIEW_ROOT)).toHaveAttribute('data-density', 'compact')
    await advanceVisualReadiness(page)
  } else {
    await expect(page.locator(VISUAL_PREVIEW_ROOT)).toHaveAttribute('data-density', 'comfortable')
  }
}

async function measureDesktopNavigation(section: Locator) {
  const navigation = section.locator('nav[data-sara-scroll-owner="global-navigation"]').first()
  const navigationBox = await boundingBox(navigation)
  expect(navigationBox.width).toBe(248)

  const links = navigation.locator('a[data-area]')
  await expect(links).toHaveCount(EXPECTED_DESKTOP_AREAS.length)
  const rows = []
  for (const [index, expectedArea] of EXPECTED_DESKTOP_AREAS.entries()) {
    const link = links.nth(index)
    await expect(link).toHaveAttribute('data-area', expectedArea.area)
    await expect(link).toHaveAttribute('href', expectedArea.href)
    await expect(link).toHaveAccessibleName(expectedArea.label)
    const linkBox = await boundingBox(link)
    const paintedBox = await boundingBox(link.locator(':scope > span').first())
    const iconBox = await boundingBox(link.locator('.sara-icon'))
    expect(linkBox.height).toBe(30)
    expect(paintedBox.height).toBe(30)
    expect(iconBox.width).toBe(15)
    expect(iconBox.height).toBe(15)
    expect(linkBox.width).toBeGreaterThanOrEqual(24)
    expect(linkBox.height).toBeGreaterThanOrEqual(24)
    rows.push({ linkBox, paintedBox })
  }

  for (let index = 1; index < rows.length; index += 1) {
    const previous = rows[index - 1].linkBox
    const current = rows[index].linkBox
    const previousCenter = previous.y + previous.height / 2
    const currentCenter = current.y + current.height / 2
    expect(currentCenter - previousCenter).toBe(31)
    expect(current.y - (previous.y + previous.height)).toBe(1)
    expect(current.y).toBeGreaterThanOrEqual(previous.y + previous.height)
  }

  const activeWork = navigation.locator('a[data-area="work"]')
  await expect(activeWork).toHaveAttribute('aria-current', 'page')
  await expect(activeWork).toHaveAttribute('data-active', 'true')
  expect(await activeWork.locator('[aria-hidden="true"]').count()).toBeGreaterThanOrEqual(2)
  await assertNoOwnOverflow(navigation)

  return { navigationBox, rows }
}

async function measureTopHeader(section: Locator) {
  const leftZone = section.locator('[data-zone="left"]')
  const header = leftZone.locator('..')
  const headerBox = await boundingBox(header)
  expect(headerBox.height).toBe(44)

  const border = await header.evaluate((element) => {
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

  expect(
    await header
      .locator('[data-zone]')
      .evaluateAll((zones) => zones.map((zone) => zone.getAttribute('data-zone')))
  ).toEqual(['left', 'center', 'right'])

  const focusables = header.locator('button, a[href]')
  expect(await focusables.count()).toBeGreaterThan(0)
  const focusOrder = await focusables.evaluateAll((elements) =>
    elements.map((element) => element.closest('[data-zone]')?.getAttribute('data-zone'))
  )
  expect(focusOrder.every((zone) => zone === 'left' || zone === 'center' || zone === 'right')).toBe(
    true
  )
  const zoneOrder = focusOrder.map(
    (zone) => ({ left: 0, center: 1, right: 2 })[zone as 'left' | 'center' | 'right']
  )
  expect(zoneOrder).toEqual([...zoneOrder].sort((first, second) => first - second))
  const controls = []
  for (let index = 0; index < (await focusables.count()); index += 1) {
    const control = await measureTargetSize(focusables.nth(index))
    expect(control.width).toBeGreaterThanOrEqual(44)
    expect(control.height).toBeGreaterThanOrEqual(44)
    controls.push(control)
  }
  await assertNoOwnOverflow(header)
  return { border, controls, focusOrder, headerBox }
}

async function measureMobileNavigation(section: Locator) {
  const mobileBar = section.locator('header').first()
  const mobileTabs = section.locator('nav').first()
  const barBox = await boundingBox(mobileBar)
  const tabsBox = await boundingBox(mobileTabs)
  expect(barBox.height).toBe(52)
  expect(tabsBox.height).toBe(64)

  const links = mobileTabs.locator('a[data-area]')
  await expect(links).toHaveCount(EXPECTED_MOBILE_AREAS.length)
  const tabs = []
  for (const [index, expectedArea] of EXPECTED_MOBILE_AREAS.entries()) {
    const link = links.nth(index)
    await expect(link).toHaveAttribute('data-area', expectedArea.area)
    await expect(link).toHaveAttribute('href', expectedArea.href)
    await expect(link).toHaveAccessibleName(expectedArea.label)
    const target = await measureTargetSize(link)
    expect(target.width).toBeGreaterThanOrEqual(44)
    expect(target.height).toBeGreaterThanOrEqual(44)
    const indicatorEvidence = await link.evaluate((element) => {
      const style = getComputedStyle(element)
      return {
        backgroundImage: style.backgroundImage,
        borderRadius: style.borderRadius,
        boxShadow: style.boxShadow,
        childCount: element.children.length,
      }
    })
    expect(indicatorEvidence).toEqual({
      backgroundImage: 'none',
      borderRadius: '0px',
      boxShadow: 'none',
      childCount: 2,
    })
    tabs.push(target)
  }
  await expect(links.nth(0)).toHaveAttribute('aria-current', 'page')
  await expect(links.nth(0)).toHaveAttribute('data-active', 'true')
  await assertNoOwnOverflow(mobileBar)
  await assertNoOwnOverflow(mobileTabs)
  return { barBox, tabs, tabsBox }
}

test('proves 5B navigation geometry, targets, order, and overflow in both densities', async ({
  openDesignSystem,
  page,
  visualProject,
}, testInfo) => {
  await openDesignSystem()

  const navigationSections = page.locator('[data-navigation-section]')
  await expect(navigationSections).toHaveCount(NAVIGATION_PREVIEW_NAMES.length)
  expect(
    await navigationSections.evaluateAll((sections) =>
      sections.map((section) => section.getAttribute('data-navigation-section'))
    )
  ).toEqual([...NAVIGATION_PREVIEW_NAMES])

  const reports = []
  for (const density of ['comfortable', 'compact'] as const) {
    await selectDensity(page, density)
    const desktop = await measureDesktopNavigation(
      page.locator('[data-navigation-section="GlobalNavigation"]')
    )
    const header = await measureTopHeader(page.locator('[data-navigation-section="TopHeader"]'))
    const mobile = await measureMobileNavigation(
      page.locator('[data-navigation-section="MobileNavigation"]')
    )
    const overflow = await measureNoOverflow(page)
    expect(overflow.overflowPixels).toBe(0)
    reports.push({ density, desktop, header, mobile, overflow })
  }

  const reflow = await measureReflow(page)
  expect(reflow.overflowPixels).toBe(0)
  await testInfo.attach('navigation-shell-measurements.json', {
    body: Buffer.from(
      JSON.stringify({ viewport: visualProject.viewportName, reports, reflow }, null, 2)
    ),
    contentType: 'application/json',
  })
})
