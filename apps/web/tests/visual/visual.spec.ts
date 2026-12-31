import type { Page } from '@playwright/test'

import { expect, test } from './fixtures/deterministic'
import {
  capturePreparedVisualCatalogue,
  captureVisualCatalogue,
  prepareVisualCatalogueCapture,
} from './helpers/capture'
import { advanceVisualReadiness } from './helpers/readiness'
import {
  VISUAL_PREVIEW_ROOT,
  VISUAL_ROUTE,
  VISUAL_STATES,
  type VisualState,
  visualBaselineName,
} from './matrix'

/**
 * The namespace this spec captures. Naming it here rather than relying on the default is what
 * lets a second spec capture a route namespace without either file's baselines moving.
 */
const CAPTURED_ROUTE = VISUAL_ROUTE

async function selectMode(page: Page, name: string, value: string, attribute: string) {
  await page.locator(`input[name="${name}"][value="${value}"]`).click()
  await expect(page.locator(VISUAL_PREVIEW_ROOT)).toHaveAttribute(attribute, value)
  await page.evaluate(() => document.fonts.ready)
  await advanceVisualReadiness(page)
}

async function applyState(page: Page, state: VisualState) {
  switch (state) {
    case 'comfortable':
      await expect(page.locator(VISUAL_PREVIEW_ROOT)).toHaveAttribute('data-density', 'comfortable')
      return
    case 'compact':
      await selectMode(page, 'preview-density', 'compact', 'data-density')
      return
    case 'contrast-high':
      await selectMode(page, 'preview-contrast', 'high', 'data-contrast')
      return
    case 'text-scale-x-large':
      await selectMode(page, 'preview-text-scale', 'x-large', 'data-text-scale')
      return
    case 'reading-spacing-increased':
      await selectMode(page, 'preview-reading-spacing', 'increased', 'data-reading-spacing')
      return
    case 'long-text':
      await selectMode(page, 'preview-long-text', 'on', 'data-long-text')
  }
}

for (const state of VISUAL_STATES) {
  test(`captures ${state}`, async ({ openDesignSystem, visualProject }) => {
    const page = await openDesignSystem()
    await applyState(page, state)
    const capture = await captureVisualCatalogue(page)
    expect(capture.buffer).toMatchSnapshot(
      visualBaselineName(visualProject.uiLocale, visualProject.viewportName, state, CAPTURED_ROUTE),
      { maxDiffPixels: 0, threshold: 0 }
    )
  })
}

test('high contrast remains an intentional attribute-only visual no-op', async ({
  openDesignSystem,
  page,
}) => {
  await openDesignSystem()
  const preparation = await prepareVisualCatalogueCapture(page)
  const before = await capturePreparedVisualCatalogue(page, preparation)
  await page
    .locator(VISUAL_PREVIEW_ROOT)
    .evaluate((element) => element.setAttribute('data-contrast', 'high'))
  const after = await capturePreparedVisualCatalogue(page, preparation)
  expect(after.buffer.equals(before.buffer)).toBe(true)
})
