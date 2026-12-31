import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'

const styles = ['tokens/spacing.css', 'patterns/LiquidFooter/LiquidFooter.module.css']
  .map((file) => readFileSync(resolve(process.cwd(), 'src/design-system', file), 'utf8'))
  .join('\n')

test('each Liquid footer marker receives clicks across its own visible width on both decks', async ({ page }) => {
  await page.setViewportSize({ width: 432, height: 932 })
  // Real CSS hit testing, including the expanded ::after areas. No session or app data required.
  await page.setContent(`
    <style>${styles}</style>
    <div class="dots">
      <button class="dot" aria-label="Here" aria-pressed="true"></button>
      <button class="dot" aria-label="Everywhere" aria-pressed="false"></button>
    </div>
  `)
  const markers = page.locator('.dot')
  await markers.evaluateAll((buttons) => {
    for (const button of buttons) {
      button.addEventListener('click', () => {
        for (const other of buttons) other.setAttribute('aria-pressed', String(other === button))
      })
    }
  })
  for (const target of [1, 0]) {
    const button = markers.nth(target)
    const box = await button.boundingBox()
    if (!box) throw new Error('Missing footer marker')
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await expect(button).toHaveAttribute('aria-pressed', 'true', { timeout: 1000 })
    await button.evaluate(async (el) => Promise.all(el.getAnimations().map((animation) => animation.finished)).then(() => null))
    for (const marker of await markers.all()) {
      expect(await marker.evaluate((el) => {
        const { x, y, width, height } = el.getBoundingClientRect()
        return Array.from({ length: width }, (_, index) =>
          document.elementFromPoint(x + index + 0.5, y + height / 2) === el
        ).every(Boolean)
      })).toBe(true)
    }
  }
})

test('Today keeps 34 px tabs when the Liquid footer stylesheet loads last', async ({ page }) => {
  const today = readFileSync(resolve(process.cwd(), 'src/features/today/components/TodayFooterControls.module.css'), 'utf8')
  await page.setViewportSize({ width: 432, height: 932 })
  await page.setContent(`
    <style>* { box-sizing: border-box }</style>
    <style>${today}</style>
    <div class="pill">
      <div class="deck">
        <div class="switch" role="tablist" data-pane="brief">
          <span class="thumb"></span>
          <button role="tab" class="tab">Brief</button>
          <button role="tab" class="tab">At hand</button>
        </div>
      </div>
    </div>
  `)
  const heights = () => page.getByRole('tab').evaluateAll((tabs) => tabs.map((tab) => tab.getBoundingClientRect().height))
  expect(await heights()).toEqual([34, 34])
  await page.addStyleTag({ content: styles })
  expect(await heights()).toEqual([34, 34])
})
