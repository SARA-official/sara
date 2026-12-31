import { test } from '@playwright/test'
import { E2E_AUTH, WEB_BASE_URL } from './helpers/e2e-env'

test.describe('Settings Page Auth Test', () => {
  test('login and visit settings page', async ({ page }) => {
    // Navigate to login page
    await page.goto(`${WEB_BASE_URL}/login`)

    // Fill in credentials
    await page.fill('input[type="email"]', E2E_AUTH.email)
    await page.fill('input[type="password"]', E2E_AUTH.password)

    // Submit login
    await page.click('button[type="submit"]')

    // Wait for navigation after login
    await page.waitForURL(`${WEB_BASE_URL}/`, { timeout: 15000 })

    // Wait for session to be established
    await page.waitForTimeout(3000)

    // Capture console logs and network errors
    const consoleErrors: string[] = []
    const apiErrors: Array<{ url: string; status: number; response: string }> = []

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text())
      }
    })

    page.on('response', async (response) => {
      if (response.url().includes('/api/') && response.status() >= 400) {
        const responseText = await response.text()
        apiErrors.push({
          url: response.url(),
          status: response.status(),
          response: responseText.substring(0, 200),
        })
      }
    })

    // Navigate to Settings page
    await page.goto(`${WEB_BASE_URL}/settings`)
    await page.waitForLoadState('networkidle', { timeout: 10000 })

    // Wait a bit more for any API calls
    await page.waitForTimeout(3000)

    // Take screenshot of Settings page
    await page.screenshot({
      path: 'test-results/screenshots/settings-page.png',
      fullPage: true,
    })

    // Try to navigate to Integrations tab
    const integrationsTab = page
      .locator(
        'a[href*="integrations"], button:has-text("Integrations"), [data-tab="integrations"]'
      )
      .first()

    if (await integrationsTab.isVisible()) {
      await integrationsTab.click()
      await page.waitForLoadState('networkidle', { timeout: 10000 })
      await page.waitForTimeout(3000)

      await page.screenshot({
        path: 'test-results/screenshots/settings-integrations-tab.png',
        fullPage: true,
      })
    }

    // Check for error messages on the page
    const errorElements = await page.locator('.error, [role="alert"]').all()
    const pageText = (await page.textContent('body')) ?? ''

    // Output findings
    console.log('\n=== ANALYSIS ===')
    console.log('Console Errors:', consoleErrors.length > 0 ? consoleErrors : 'None')
    console.log('API Errors:', apiErrors.length > 0 ? apiErrors : 'None')
    console.log('Visible Error Elements:', errorElements.length)
    console.log('Page Title:', await page.title())

    // Check if page loaded successfully
    const settingsVisible = await page.locator('h1, h2, [data-testid="settings"]').isVisible()
    console.log('Settings Content Visible:', settingsVisible)

    // Check for any integration-related errors
    if (pageText.includes('401') || pageText.includes('Unauthorized')) {
      console.log('❌ FOUND 401/Unauthorized errors on page!')
    } else {
      console.log('✅ No 401/Unauthorized errors visible')
    }
  })
})
