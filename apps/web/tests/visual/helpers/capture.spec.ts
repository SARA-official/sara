import { expect, test, type Page } from '@playwright/test'

import { LAYOUT_SECTION_NAMES, NAVIGATION_PREVIEW_NAMES } from '../matrix'
import {
  capturePreparedVisualCatalogue,
  captureVisualCatalogue,
  prepareVisualCatalogueCapture,
  VISUAL_CAPTURE_MAX_INLINE_DRIFT,
  VISUAL_CAPTURE_MAX_TAIL,
  VISUAL_CAPTURE_MIN_PAINTED_COVERAGE,
} from './capture'

function catalogueMarkup(tailHeight = 0) {
  const tokens = Array.from(
    { length: 7 },
    (_, index) => `<section aria-labelledby="tokens-${index}">Token ${index}</section>`
  ).join('')
  const primitives = Array.from(
    { length: 30 },
    (_, index) => `<section data-preview-section="Primitive-${index}">Primitive ${index}</section>`
  ).join('')
  const navigation = NAVIGATION_PREVIEW_NAMES.map(
    (name) => `<section data-navigation-section="${name}">Navigation ${name}</section>`
  ).join('')
  const layouts = LAYOUT_SECTION_NAMES.map(
    (name, index) => `
      <section data-layout-section="${name}">
        Layout ${name}
        ${
          index === 0
            ? '<div data-sara-app-frame><span class="nested-fixed">Nested fixed preview</span></div>'
            : ''
        }
      </section>
    `
  ).join('')

  return `
    <div class="shell">
      <nav class="blue-main-sidebar">Desktop navigation</nav>
      <main class="owner">
        <main data-theme-preference="light">
          <header>Hero</header>
          <aside>Controls</aside>
          ${tokens}
          ${primitives}
          ${navigation}
          ${layouts}
          <div class="tail" style="height:${tailHeight}px"></div>
        </main>
        <nav class="mobile-footer">Mobile navigation</nav>
      </main>
    </div>
    <ol data-radix-toast-viewport><li>Success toast</li></ol>
  `
}

async function mountCatalogue(page: Page, tailHeight = 0) {
  await page.setViewportSize({ width: 500, height: 320 })
  await page.clock.pauseAt(new Date('2026-08-08T10:00:00.000Z'))
  await page.setContent(catalogueMarkup(tailHeight))
  await page.addStyleTag({
    content: `
      * { box-sizing: border-box }
      html, body { margin: 0; width: 100%; height: 100%; overflow: hidden }
      .shell { display: flex; width: 100%; height: 100vh; overflow: hidden }
      .blue-main-sidebar {
        position: sticky; top: 0; width: 80px; height: 100vh; flex: none;
        background: rgb(33, 43, 60); color: white;
      }
      .owner { min-width: 0; height: 100%; overflow-y: auto; flex: 1 }
      main[data-theme-preference] { min-height: 100%; padding: 8px; background: rgb(247, 245, 242) }
      main[data-theme-preference] > header,
      main[data-theme-preference] > aside { height: 96px; border: 1px solid rgb(34, 38, 43) }
      section[aria-labelledby^="tokens-"] { height: 48px; border: 1px solid rgb(10, 125, 116) }
      [data-preview-section] { height: 36px; border: 1px solid rgb(124, 118, 105) }
      [data-navigation-section] { height: 54px; border: 1px solid rgb(107, 100, 89) }
      [data-layout-section] { height: 72px; border: 1px solid rgb(138, 75, 8) }
      [data-sara-app-frame] { position: relative; height: 40px; overflow: hidden }
      .nested-fixed { position: fixed }
      .mobile-footer { position: fixed; right: 0; bottom: 0; height: 40px; background: white }
      [data-radix-toast-viewport] { position: fixed; right: 0; top: 0; margin: 0; background: white }
    `,
  })
}

test('expands only the outer shell, resets scrolling, and captures the full catalogue', async ({
  page,
}) => {
  await mountCatalogue(page)
  await page.locator('.owner').evaluate((owner) => {
    owner.scrollTop = 500
  })

  const capture = await captureVisualCatalogue(page)

  expect(capture.metrics.inlineSizeDrift).toBeLessThanOrEqual(VISUAL_CAPTURE_MAX_INLINE_DRIFT)
  expect(capture.metrics.imageWidth).toBe(500)
  expect(capture.metrics.imageHeight).toBeGreaterThan(320)
  expect(capture.metrics.tailPixels).toBeLessThanOrEqual(VISUAL_CAPTURE_MAX_TAIL)
  expect(capture.metrics.paintedCoverage).toBeGreaterThanOrEqual(
    VISUAL_CAPTURE_MIN_PAINTED_COVERAGE
  )
  await expect(page.locator('.owner')).toHaveJSProperty('scrollTop', 0)
  await expect(page.locator('.blue-main-sidebar')).toHaveCSS('position', 'static')
  await expect(page.locator('.mobile-footer')).toHaveCSS('position', 'absolute')
  await expect(page.locator('[data-radix-toast-viewport]')).toHaveCSS('position', 'absolute')
  await expect(page.locator('.nested-fixed')).toHaveCSS('position', 'fixed')
  await expect(page.locator('[data-sara-app-frame]')).not.toHaveAttribute(
    'data-sara-visual-capture-shell',
    ''
  )
})

test('rejects a large blank tail after the final painted layout region', async ({ page }) => {
  await mountCatalogue(page, 1_000)
  const preparation = await prepareVisualCatalogueCapture(page)

  await expect(capturePreparedVisualCatalogue(page, preparation)).rejects.toThrow(
    /after its final painted layout region/u
  )
})

test('rejects genuine catalogue content beyond the bounded image height', async ({ page }) => {
  await mountCatalogue(page)
  await page.addStyleTag({
    content: '[data-preview-section] { height: 900px !important }',
  })
  const preparation = await prepareVisualCatalogueCapture(page)

  await expect(capturePreparedVisualCatalogue(page, preparation)).rejects.toThrow(
    /exceeds 25600px/u
  )
})
