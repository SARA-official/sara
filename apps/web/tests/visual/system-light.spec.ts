import { expect, test } from './fixtures/deterministic'
import { VISUAL_PREVIEW_ROOT } from './matrix'

test('System resolves to Light under an adversarial dark OS preference without a baseline', async ({
  openDesignSystem,
  page,
}) => {
  await openDesignSystem()
  expect(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(true)
  await expect(page.locator(VISUAL_PREVIEW_ROOT)).toHaveAttribute('data-theme-preference', 'system')
  await expect(page.locator(VISUAL_PREVIEW_ROOT)).toHaveAttribute('data-resolved-theme', 'light')
  await expect(page.locator('html')).not.toHaveClass(/(?:^|\s)dark(?:\s|$)/)
  expect(
    await page.locator('html').evaluate((element) => getComputedStyle(element).colorScheme)
  ).toBe('light')
})
