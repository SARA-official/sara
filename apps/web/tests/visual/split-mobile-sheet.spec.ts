import { expect, test } from './fixtures/deterministic'
import { measureFocusContrast } from './helpers/measure'
import { advanceVisualReadiness } from './helpers/readiness'
import { SPLIT_MOBILE_SHEET_BASELINE } from './matrix'

test('captures and proves the mobile Split secondary Sheet contract', async ({
  openDesignSystem,
  page,
  visualProject,
}, testInfo) => {
  await openDesignSystem()

  const trigger = page.locator('[data-layout-action="open-split-secondary"]')
  const existingDialogs = await page.locator('[role="dialog"]').elementHandles()
  await expect(trigger).toBeVisible()
  await expect(trigger).toHaveAccessibleName(/\S/u)

  await trigger.focus()
  await expect(trigger).toBeFocused()
  await trigger.click()
  await advanceVisualReadiness(page)

  await expect.poll(() => page.locator('[role="dialog"]').count()).toBe(existingDialogs.length + 1)
  const currentDialogs = await page.locator('[role="dialog"]').elementHandles()
  const addedDialogs = []
  for (const candidate of currentDialogs) {
    let existedBefore = false
    for (const existing of existingDialogs) {
      if (await candidate.evaluate((element, previous) => element === previous, existing)) {
        existedBefore = true
        break
      }
    }
    if (!existedBefore) addedDialogs.push(candidate)
  }
  expect(addedDialogs).toHaveLength(1)
  await addedDialogs[0].evaluate((element) => {
    const dialog = element as HTMLElement
    dialog.setAttribute('data-visual-split-dialog', 'true')
    const overlay = dialog.previousElementSibling
    if (!(overlay instanceof HTMLElement) || !overlay.classList.contains('sara-sheet__overlay')) {
      throw new Error('The new Split dialog has no adjacent Sheet scrim.')
    }
    overlay.setAttribute('data-visual-split-overlay', 'true')
  })

  const dialog = page.locator('[role="dialog"][data-visual-split-dialog="true"]')
  const overlay = page.locator('[data-visual-split-overlay="true"]')
  await expect(dialog).toHaveAttribute('role', 'dialog')
  await expect(dialog).toBeVisible()
  await expect(overlay).toBeVisible()

  const viewport = page.viewportSize()
  const dialogBox = await dialog.boundingBox()
  const overlayBox = await overlay.boundingBox()
  if (!viewport || !dialogBox || !overlayBox) {
    throw new Error('The mobile Split Sheet or its scrim has no measurable viewport geometry.')
  }

  const dialogStyle = await dialog.evaluate((element) => {
    const style = getComputedStyle(element)
    return {
      maxBlockSize: style.maxBlockSize,
      overflow: style.overflow,
    }
  })
  const scrimStyle = await overlay.evaluate((element) => {
    const style = getComputedStyle(element)
    return { backgroundColor: style.backgroundColor, opacity: Number.parseFloat(style.opacity) }
  })

  expect(dialogBox.x).toBeGreaterThanOrEqual(0)
  expect(dialogBox.y).toBeGreaterThanOrEqual(0)
  expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(viewport.width)
  expect(dialogBox.y + dialogBox.height).toBeLessThanOrEqual(viewport.height)
  expect(dialogBox.height).toBeLessThanOrEqual(viewport.height)
  expect(Number.parseFloat(dialogStyle.maxBlockSize)).toBeGreaterThan(0)
  expect(dialogStyle.overflow).toBe('hidden')
  expect(overlayBox.width).toBe(viewport.width)
  expect(overlayBox.height).toBe(viewport.height)
  expect(scrimStyle.backgroundColor).not.toBe('rgba(0, 0, 0, 0)')
  expect(scrimStyle.opacity).toBeGreaterThan(0)

  const active = page.locator(':focus')
  await expect(active).toHaveCount(1)
  expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true)
  const focus = await measureFocusContrast(active)
  expect(focus.indicatorWidth).toBeGreaterThanOrEqual(2)
  expect(focus.minimumContrast).toBeGreaterThanOrEqual(3)

  for (let index = 0; index < 4; index += 1) {
    await page.keyboard.press('Tab')
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true)
  }

  const report = {
    viewport,
    dialog: { ...dialogBox, ...dialogStyle },
    scrim: { ...overlayBox, ...scrimStyle },
    focus,
  }
  await testInfo.attach('split-mobile-sheet-measurements.json', {
    body: Buffer.from(JSON.stringify(report, null, 2)),
    contentType: 'application/json',
  })

  if (visualProject.captureScreenshots) {
    await expect(page).toHaveScreenshot(SPLIT_MOBILE_SHEET_BASELINE)
  }

  await page.keyboard.press('Escape')
  await advanceVisualReadiness(page)
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
})
