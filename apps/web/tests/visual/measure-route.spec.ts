import { expect, test } from './fixtures/deterministic'
import { LAYOUT_SECTION_NAMES, VISUAL_PREVIEW_ROOT } from './matrix'
import {
  focusContrastPasses,
  measureFocusContrast,
  measureNoOverflow,
  measureReflow,
  measureTargetSize,
  measureTextContrast,
  targetSizePasses,
  textContrastPasses,
} from './helpers/measure'

test('records numeric WCAG layout and contrast evidence on the actual preview route', async ({
  openDesignSystem,
  page,
  visualProject,
}, testInfo) => {
  await openDesignSystem()

  const standalone = await measureTargetSize(
    page.locator('label:has(input[name="preview-locale"][value="en"])')
  )
  const buttonSection = page.locator('[data-preview-section="Button"]')
  const tabs = page.locator('[data-preview-section="Tabs"] [role="tab"]:not([disabled])')
  const denseInline = await measureTargetSize(tabs.nth(0), {
    kind: 'dense-inline',
    neighbours: [tabs.nth(1)],
  })
  const focus = await measureFocusContrast(buttonSection.locator('button:not([disabled])').first())
  const text = await measureTextContrast(page.locator(`${VISUAL_PREVIEW_ROOT} > header h1`))
  const overflow = await measureNoOverflow(page)
  const layoutSections = await page.locator('[data-layout-section]').evaluateAll((sections) =>
    sections.map((section) => {
      const rect = section.getBoundingClientRect()
      const element = section as HTMLElement
      return {
        name: section.getAttribute('data-layout-section'),
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        horizontalOverflowPixels: Math.max(0, element.scrollWidth - element.clientWidth),
      }
    })
  )
  const reflow = await measureReflow(page)
  const report = {
    viewport: visualProject.viewportName,
    standalone,
    denseInline,
    focus,
    text,
    overflow,
    reflow,
    layoutSections,
  }

  await testInfo.attach('visual-measurements.json', {
    body: Buffer.from(JSON.stringify(report, null, 2)),
    contentType: 'application/json',
  })

  expect(targetSizePasses(standalone)).toBe(true)
  expect(targetSizePasses(denseInline)).toBe(true)
  expect(focusContrastPasses(focus)).toBe(true)
  expect(textContrastPasses(text)).toBe(true)
  expect(overflow.overflowPixels).toBe(0)
  expect(reflow.overflowPixels).toBe(0)
  expect(layoutSections.map(({ name }) => name)).toEqual([...LAYOUT_SECTION_NAMES])
  expect(layoutSections).toHaveLength(5)
  for (const section of layoutSections) {
    expect(section.width).toBeGreaterThan(0)
    expect(section.height).toBeGreaterThan(0)
    expect(section.horizontalOverflowPixels).toBe(0)
  }
})
