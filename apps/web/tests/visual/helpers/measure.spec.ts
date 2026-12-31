import { expect, test } from '@playwright/test'

import {
  INDETERMINATE_BACKGROUND,
  focusContrastPasses,
  measureFocusContrast,
  measureNoOverflow,
  measureReflow,
  measureTargetSize,
  measureTextContrast,
  targetSizePasses,
  textContrastPasses,
} from './measure'

test.describe('real-browser WCAG measurement helpers', () => {
  test('reports a passing and failing standalone target box', async ({ page }) => {
    await page.setContent('<button id="pass">Pass</button><button id="fail">Fail</button>')
    await page.addStyleTag({
      content: '#pass { width: 44px; height: 44px } #fail { width: 32px; height: 32px }',
    })

    const passing = await measureTargetSize(page.locator('#pass'))
    const failing = await measureTargetSize(page.locator('#fail'))
    expect(passing).toMatchObject({ width: 44, height: 44, minimum: 44 })
    expect(targetSizePasses(passing)).toBe(true)
    expect(targetSizePasses(failing)).toBe(false)
  })

  test('reports non-overlapping 24px target-circle geometry for dense inline controls', async ({
    page,
  }) => {
    await page.setContent('<button id="first">A</button><button id="second">B</button>')
    await page.addStyleTag({
      content:
        '#first, #second { position: absolute; width: 24px; height: 24px } #first { left: 0 } #second { left: 32px }',
    })

    const measurement = await measureTargetSize(page.locator('#first'), {
      kind: 'dense-inline',
      neighbours: [page.locator('#second')],
    })
    expect(measurement.nearestTargetCenterDistance).toBe(32)
    expect(measurement.targetCircleClearance).toBe(8)
    expect(targetSizePasses(measurement)).toBe(true)
  })

  test('reports passing and failing reflow numerically', async ({ page }) => {
    await page.setContent('<main id="pass">Pass</main>')
    const passing = await measureReflow(page)
    expect(passing.overflowPixels).toBe(0)

    await page.setContent('<main style="width: 500px">Fail</main>')
    const failing = await measureReflow(page)
    expect(failing.scrollWidth).toBeGreaterThan(failing.clientWidth)
    expect(failing.overflowPixels).toBeGreaterThan(0)
  })

  test('reports passing and failing current-viewport overflow numerically', async ({ page }) => {
    await page.setContent('<main>Pass</main>')
    const passing = await measureNoOverflow(page)
    expect(passing.overflowPixels).toBe(0)

    await page.setContent('<main style="width: 1600px">Fail</main>')
    const failing = await measureNoOverflow(page)
    expect(failing.scrollWidth).toBeGreaterThan(failing.clientWidth)
    expect(failing.overflowPixels).toBeGreaterThan(0)
  })

  test('reports passing and failing painted focus contrast', async ({ page }) => {
    await page.setContent(`
      <div style="background: rgb(255, 255, 255); padding: 8px">
        <button id="pass">Pass</button><button id="fail">Fail</button>
      </div>
    `)
    await page.addStyleTag({
      content: `
        button { background: rgb(255, 255, 255) }
        #pass:focus { outline: 2px solid rgb(0, 0, 0) }
        #fail:focus { outline: 1px solid rgb(220, 220, 220) }
      `,
    })

    const passing = await measureFocusContrast(page.locator('#pass'))
    const failing = await measureFocusContrast(page.locator('#fail'))
    expect(passing.indicatorWidth).toBe(2)
    expect(passing.minimumContrast).toBeGreaterThanOrEqual(3)
    expect(focusContrastPasses(passing)).toBe(true)
    expect(focusContrastPasses(failing)).toBe(false)
  })

  test('reports passing and failing rendered text contrast', async ({ page }) => {
    await page.setContent(`
      <div style="background: rgb(255, 255, 255)">
        <p id="pass" style="color: rgb(17, 17, 17); font-size: 16px">Pass</p>
        <p id="fail" style="color: rgb(170, 170, 170); font-size: 16px">Fail</p>
      </div>
    `)

    const passing = await measureTextContrast(page.locator('#pass'))
    const failing = await measureTextContrast(page.locator('#fail'))
    expect(passing.requiredRatio).toBe(4.5)
    expect(passing.ratio).toBeGreaterThanOrEqual(4.5)
    expect(textContrastPasses(passing)).toBe(true)
    expect(textContrastPasses(failing)).toBe(false)
  })

  test('composites partial-alpha colors through ancestor backgrounds', async ({ page }) => {
    await page.setContent(`
      <div style="background: rgba(0, 0, 0, 0.5); padding: 8px">
        <button id="focus" style="background: rgba(255, 255, 255, 0.5)">Focus</button>
        <span id="text" style="color: rgba(0, 0, 0, 0.75)">Text</span>
      </div>
    `)
    await page.addStyleTag({
      content: '#focus:focus { outline: 2px solid rgba(0, 0, 0, 0.8) }',
    })

    const focus = await measureFocusContrast(page.locator('#focus'))
    const text = await measureTextContrast(page.locator('#text'))
    expect(focus.adjacentBackground).toBe('rgb(128, 128, 128)')
    expect(focus.elementBackground).toBe('rgb(191, 191, 191)')
    expect(focus.minimumContrast).toBeGreaterThan(1)
    expect(text.backgroundColor).toBe('rgb(128, 128, 128)')
    expect(text.ratio).toBeGreaterThan(1)
  })

  test('fails closed when a contrast background is a gradient', async ({ page }) => {
    await page.setContent(`
      <div style="background-image: linear-gradient(white, black)">
        <p id="text">Indeterminate</p>
        <button id="focus">Indeterminate</button>
      </div>
    `)
    await page.addStyleTag({ content: '#focus:focus { outline: 2px solid black }' })

    await expect(measureTextContrast(page.locator('#text'))).rejects.toThrow(
      INDETERMINATE_BACKGROUND
    )
    await expect(measureFocusContrast(page.locator('#focus'))).rejects.toThrow(
      INDETERMINATE_BACKGROUND
    )
  })
})
