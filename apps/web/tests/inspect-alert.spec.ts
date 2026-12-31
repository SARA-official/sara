import { test, expect } from '@playwright/test'
import { E2E_AUTH, WEB_BASE_URL } from './helpers/e2e-env'

test.describe('Inspect Alert Element', () => {
  test('get full details of the alert element', async ({ page }) => {
    // Login
    await page.goto(`${WEB_BASE_URL}/login`)
    await page.fill('input[type="email"]', E2E_AUTH.email)
    await page.fill('input[type="password"]', E2E_AUTH.password)
    await page.click('button[type="submit"]')

    await page.waitForLoadState('domcontentloaded', { timeout: 15000 })
    await page.waitForTimeout(3000)

    // Go to Settings
    await page.goto(`${WEB_BASE_URL}/settings`)
    await page.waitForLoadState('networkidle', { timeout: 10000 })
    await page.waitForTimeout(2000)

    // Find the alert element
    const alert = page.locator('[role="alert"]').first()

    console.log('\n=== ALERT ELEMENT DETAILS ===')
    console.log('Tag:', await alert.evaluate((el) => el.tagName))
    console.log('Classes:', await alert.getAttribute('class'))
    console.log('Role:', await alert.getAttribute('role'))
    console.log('ID:', await alert.getAttribute('id'))
    console.log('ARIA Label:', await alert.getAttribute('aria-label'))
    console.log('Text Content:', await alert.textContent())
    console.log('Inner HTML:', await alert.innerHTML())
    console.log('Outer HTML:', await alert.evaluate((el) => el.outerHTML))
    console.log(
      'Computed Background:',
      await alert.evaluate((el) => window.getComputedStyle(el).backgroundColor)
    )
    console.log('Computed Color:', await alert.evaluate((el) => window.getComputedStyle(el).color))
    console.log(
      'Computed Display:',
      await alert.evaluate((el) => window.getComputedStyle(el).display)
    )
    console.log(
      'Computed Visibility:',
      await alert.evaluate((el) => window.getComputedStyle(el).visibility)
    )
    console.log(
      'Computed Position:',
      await alert.evaluate((el) => {
        const rect = el.getBoundingClientRect()
        return `x=${rect.x}, y=${rect.y}, width=${rect.width}, height=${rect.height}`
      })
    )
    console.log('Z-Index:', await alert.evaluate((el) => window.getComputedStyle(el).zIndex))

    // Get parent element
    const parent = await alert.evaluate((el) => el.parentElement?.outerHTML?.substring(0, 300))
    console.log('Parent HTML (first 300 chars):', parent)

    // Screenshot of just the alert
    await alert.screenshot({ path: 'test-results/screenshots/alert-element.png' })
  })
})
