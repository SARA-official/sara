/**
 * The `/chat` visual baselines (D-4, G4 row 4.4).
 *
 * Four images: EN and DE, light, at 390×844 and 1440×900, of the state the route renders with no
 * Core behind it — the entry pane and the composer. They live in the `chat--*` namespace, in their
 * own directory, so the accepted 61-image `design-system--*` inventory cannot be renamed, moved or
 * invalidated by anything captured here (D-4).
 *
 * Only the entry state is captured. A thread-dependent state would be an image of a stubbed thread,
 * which proves the stub rather than the product; those states are covered by the component tests in
 * `features/chat/**` instead.
 */

import { expect, test } from '@playwright/test'

import { installChatPreview, seedPreviewSession } from '../helpers/chat-preview'
import { WEB_BASE_URL } from '../helpers/e2e-env'
import {
  CHAT_VISUAL_ROUTE,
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

interface ChatVisualMetadata {
  uiLocale: VisualLocale
  viewportName: VisualViewportName
}

function metadataFor(metadata: unknown): ChatVisualMetadata {
  const candidate = metadata as Partial<ChatVisualMetadata> | undefined
  if (
    !candidate ||
    (candidate.uiLocale !== 'en' && candidate.uiLocale !== 'de') ||
    typeof candidate.viewportName !== 'string'
  ) {
    throw new Error('Chat visual project metadata is missing or invalid.')
  }
  return candidate as ChatVisualMetadata
}

test('captures the entry state', async ({ context, page }, testInfo) => {
  const { uiLocale, viewportName } = metadataFor(testInfo.project.metadata)

  await seedPreviewSession(context, WEB_BASE_URL)
  // Time is fixed inside the preview harness: the shell prints a clock, and an unfixed one would
  // make every image differ by the minute.
  await installChatPreview(page)

  await page.goto('/chat', { waitUntil: 'domcontentloaded' })
  await expect(page.locator('[data-sara-chat-pane="entry"]')).toBeVisible({ timeout: 180_000 })
  await expect(page.locator('[data-sara-chat-pane="composer"]')).toBeVisible()

  await page.addStyleTag({ content: DETERMINISTIC_STYLE })
  await page.evaluate(() => document.fonts.ready)
  // One settled frame after the fonts land, so the measure and the composer have their final box.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 120)))
  )

  if (viewportName === 'desktop-1440x900') {
    const scopeTrigger = page.locator('button[class*="contextScopeTrigger"]')
    await expect(scopeTrigger).toHaveCount(1)
    const geometry = await scopeTrigger.evaluate((element) => {
      const style = getComputedStyle(element)
      return {
        borderInlineEndWidth: style.borderInlineEndWidth,
        borderInlineStartWidth: style.borderInlineStartWidth,
        paddingInlineEnd: style.paddingInlineEnd,
        paddingInlineStart: style.paddingInlineStart,
      }
    })

    expect(geometry, 'the in-list scope trigger must keep its module-owned quiet geometry').toEqual(
      {
        borderInlineEndWidth: '0px',
        borderInlineStartWidth: '0px',
        paddingInlineEnd: '4px',
        paddingInlineStart: '4px',
      }
    )
  }

  await expect(page).toHaveScreenshot(
    visualBaselineName(uiLocale, viewportName, 'entry', CHAT_VISUAL_ROUTE),
    { animations: 'disabled', caret: 'hide', maxDiffPixels: 0, scale: 'css', threshold: 0 }
  )
})

/**
 * The page itself must never pan sideways.
 *
 * A screenshot cannot catch this: Playwright captures the viewport, so a route that is 40px too
 * wide looks identical to one that fits. The assertion is the document's own scroll width against
 * the viewport's, which is what a user actually feels on a phone.
 *
 * Inner scrollers are allowed and expected — a code block sets `overflow-x: auto` and scrolls
 * inside its own box. What is checked here is that no such box, and nothing else, pushes the
 * document wider than the viewport.
 */
test('never lets the page scroll sideways', async ({ context, page }, testInfo) => {
  const { viewportName } = metadataFor(testInfo.project.metadata)

  await seedPreviewSession(context, WEB_BASE_URL)
  await installChatPreview(page)

  await page.goto('/chat', { waitUntil: 'domcontentloaded' })
  await expect(page.locator('[data-sara-chat-pane="entry"]')).toBeVisible({ timeout: 180_000 })
  await expect(page.locator('[data-sara-chat-pane="composer"]')).toBeVisible()
  await page.evaluate(() => document.fonts.ready)

  const width = page.viewportSize()?.width
  expect(width, `the ${viewportName} project must declare a viewport`).toBeGreaterThan(0)

  const measured = await page.evaluate(() => ({
    documentScrollWidth: document.documentElement.scrollWidth,
    documentClientWidth: document.documentElement.clientWidth,
    bodyScrollWidth: document.body.scrollWidth,
    // Anything whose right edge sits past the viewport is what would cause the pan, so name it.
    past: Array.from(document.querySelectorAll('*'))
      .filter((el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.right > document.documentElement.clientWidth + 1
      })
      .slice(0, 10)
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.className || '').trim()}`),
  }))

  expect(measured.past, 'no element may extend past the viewport').toEqual([])
  expect(measured.documentClientWidth).toBe(width)
  expect(measured.documentScrollWidth).toBe(width)
  expect(measured.bodyScrollWidth).toBeLessThanOrEqual(width!)
})
