import { expect, FIXED_TIME, test } from './fixtures/deterministic'
import { advanceVisualReadiness } from './helpers/readiness'
import { NAVIGATION_PREVIEW_NAMES, VISUAL_PREVIEW_ROOT } from './matrix'

test('round-trips the ready public preview locale control and navigation copy', async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date(FIXED_TIME))
  await page.goto('/design-system', { waitUntil: 'domcontentloaded' })
  await page.clock.pauseAt(new Date(FIXED_TIME))

  await expect(page.locator('.sara-toast--success')).toBeVisible()
  await expect(page.locator('[data-preview-section]')).toHaveCount(30)
  await expect(page.locator('[data-navigation-section]')).toHaveCount(
    NAVIGATION_PREVIEW_NAMES.length
  )
  await page.evaluate(() => document.fonts.ready)
  await advanceVisualReadiness(page)

  const preview = page.locator(VISUAL_PREVIEW_ROOT)
  const english = page.locator('input[name="preview-locale"][value="en"]')
  const german = page.locator('input[name="preview-locale"][value="de"]')
  const germanLabel = german.locator('..')
  const germanNavigationSentinel = page.locator(
    '[data-navigation-section="GlobalNavigation"] a[data-area="ask"]'
  )

  await expect(english).toHaveRole('radio')
  await expect(german).toHaveRole('radio')
  await expect(english).toHaveAccessibleName('English')
  await expect(german).toHaveAccessibleName('Deutsch')
  await expect(english).toBeChecked()
  await expect(german).not.toBeChecked()
  await expect(preview).toHaveAttribute('data-locale', 'en')
  await expect(germanNavigationSentinel).toHaveAccessibleName('Ask')

  await germanLabel.click()
  await advanceVisualReadiness(page)

  await expect(german).toBeChecked()
  await expect(english).not.toBeChecked()
  await expect(preview).toHaveAttribute('data-locale', 'de')
  await expect(germanNavigationSentinel).toHaveAccessibleName('Fragen')

  await english.focus()
  await expect(english).toBeFocused()
  await page.keyboard.press('Space')
  await advanceVisualReadiness(page)

  await expect(english).toBeChecked()
  await expect(german).not.toBeChecked()
  await expect(preview).toHaveAttribute('data-locale', 'en')
  await expect(germanNavigationSentinel).toHaveAccessibleName('Ask')
})
