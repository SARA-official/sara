/**
 * The `/tasks` visual baselines (6B, G4 row 4.4).
 *
 * Four images: EN and DE, light, at 390×844 and 1440×900, of the board with a fixed set of tasks in
 * it. They live in the `tasks--*` namespace, in their own directory, so neither the accepted
 * 61-image `design-system--*` inventory nor the four accepted `chat--*` images can be renamed,
 * moved or invalidated by anything captured here.
 *
 * Only the board is captured. The table is the same query in a second shape and is covered by
 * component tests; the five states are notices whose *text* is the thing that has to be right, and
 * the tests that read that text prove it better than an image of it does. The drawer is a task
 * title over a property list — an image of it would pin the fixture, not the product.
 */

import { expect, test } from '@playwright/test'

import { WEB_BASE_URL } from '../helpers/e2e-env'
import { installTasksPreview, seedPreviewSession } from '../helpers/tasks-preview'
import {
  TASKS_VISUAL_ROUTE,
  visualBaselineName,
  type VisualLocale,
  type VisualViewportName,
} from '../visual/matrix'

/** Scrollbars and carets differ per run; the design-system harness pins them the same way. */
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
  ::-webkit-scrollbar { width: 12px; height: 12px; }
  ::-webkit-scrollbar-track { background: rgb(247, 245, 242); }
  ::-webkit-scrollbar-thumb {
    border: 3px solid rgb(247, 245, 242);
    border-radius: 999px;
    background: rgb(126, 120, 111);
  }
`

/**
 * The search trigger's accessible name, per locale — `tasks.actions.search`.
 *
 * Restated here rather than looked up, because the alternative is loading the catalogue into the
 * test and asserting the product against the same string it rendered from, which proves nothing
 * about either. A literal fails loudly when the catalogue changes, which is the point.
 */
const SEARCH_LABEL: Readonly<Record<VisualLocale, string>> = {
  en: 'Search tasks',
  de: 'Aufgaben suchen',
}

interface TasksVisualMetadata {
  uiLocale: VisualLocale
  viewportName: VisualViewportName
}

function metadataFor(metadata: unknown): TasksVisualMetadata {
  const candidate = metadata as Partial<TasksVisualMetadata> | undefined
  if (
    !candidate ||
    (candidate.uiLocale !== 'en' && candidate.uiLocale !== 'de') ||
    typeof candidate.viewportName !== 'string'
  ) {
    throw new Error('Tasks visual project metadata is missing or invalid.')
  }
  return candidate as TasksVisualMetadata
}

test('captures the board state', async ({ context, page }, testInfo) => {
  const { uiLocale, viewportName } = metadataFor(testInfo.project.metadata)

  await seedPreviewSession(context, WEB_BASE_URL)
  // Time is fixed inside the preview harness: the shell prints a clock and the cards print due
  // dates relative to now, and an unfixed clock would make every image differ by the minute.
  await installTasksPreview(page)

  await page.goto('/tasks', { waitUntil: 'domcontentloaded' })
  await expect(page.locator('[data-sara-tasks-pane="board"]')).toBeVisible({ timeout: 180_000 })
  // The lanes are what the image is for: waiting for the pane alone would allow a capture taken
  // while the read model was still resolving, which is a picture of an empty board.
  await expect(page.locator('[data-sara-tasks-region="board-excluded"]')).toBeVisible()

  await page.addStyleTag({ content: DETERMINISTIC_STYLE })
  await page.evaluate(() => document.fonts.ready)
  // One settled frame after the fonts land, so the lanes and the cards have their final boxes.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 120)))
  )

  await expect(page).toHaveScreenshot(
    visualBaselineName(uiLocale, viewportName, 'board', TASKS_VISUAL_ROUTE),
    { animations: 'disabled', caret: 'hide', maxDiffPixels: 0, scale: 'css', threshold: 0 }
  )

  /*
   * The page does not pan sideways — asserted after the image, because it is the one property of
   * this route an image cannot show.
   *
   * A screenshot is taken of the viewport, so a layout 140px wider than the screen photographs
   * identically to one that fits; the reader finds out by swiping and losing the New task button.
   * The measurement is `documentElement.scrollWidth` against `clientWidth`, which is the whole
   * claim: whatever overflows inside the route — the lens track, a lane, a hit target reaching past
   * its lane into the board's padding — is bounded by something that scrolls or absorbs it, and
   * none of it reaches the document.
   *
   * It runs at both viewports on purpose. The desktop board scrolls horizontally *inside* the
   * WorkspaceLayout scroll owner (OD-3), so the same assertion holds there for a different reason,
   * and a change that made the scroll owner leak would be caught at the width where the board is
   * actually wider than the screen.
   */
  const pageWidths = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }))
  /* `<=`, not `===`: content narrower than the viewport is not the defect. Desktop lands at 1410
     against 1440 because the harness reserves a stable scrollbar gutter on both edges. */
  expect(pageWidths.scrollWidth).toBeLessThanOrEqual(pageWidths.clientWidth)

  /*
   * And again with the search field open, which is the widest the toolbar ever gets.
   *
   * This is where it used to break. The trailing control group carried `flex-shrink: 0`, so it was
   * sized to max-content and the 206px search field pushed the row to 516px inside a 358px box —
   * New task landed at x≈490 on a 390px screen. The group wraps now. The state is not in the
   * baseline image, so without this it is not covered anywhere.
   */
  await page.getByRole('button', { name: SEARCH_LABEL[uiLocale] }).first().click()
  await expect(page.locator('input[type="search"]')).toBeVisible()
  const openWidths = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    toolbarScrollWidth:
      document.querySelector('[data-sara-tasks-pane="toolbar"]')?.scrollWidth ?? 0,
    toolbarClientWidth:
      document.querySelector('[data-sara-tasks-pane="toolbar"]')?.clientWidth ?? 0,
  }))
  expect(openWidths.scrollWidth).toBeLessThanOrEqual(openWidths.clientWidth)
  expect(openWidths.toolbarScrollWidth).toBeLessThanOrEqual(openWidths.toolbarClientWidth)
})
