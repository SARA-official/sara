import { test, expect } from '@playwright/test'
import { E2E_AUTH, WEB_BASE_URL } from './helpers/e2e-env'

test.describe('Settings Page Analysis', () => {
  test('login, navigate to settings, capture screenshots', async ({ page }) => {
    // Track all console messages and network activity
    const consoleMessages: string[] = []
    const apiCalls: Array<{ url: string; status: number; method: string }> = []

    page.on('console', (msg) => {
      const text = msg.text()
      consoleMessages.push(`[${msg.type()}] ${text}`)
    })

    page.on('response', async (response) => {
      const url = response.url()
      if (url.includes('/api/')) {
        apiCalls.push({
          url,
          status: response.status(),
          method: response.request().method(),
        })
      }
    })

    // Go to login page
    console.log('📍 Navigating to login page...')
    await page.goto(`${WEB_BASE_URL}/login`)

    // Login
    console.log('🔐 Logging in...')
    await page.fill('input[type="email"]', E2E_AUTH.email)
    await page.fill('input[type="password"]', E2E_AUTH.password)
    await page.click('button[type="submit"]')

    // Wait for navigation after login (could be /, /inbox, etc.)
    console.log('⏳ Waiting for post-login redirect...')
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 })
    await page.waitForTimeout(3000)

    const currentUrl = page.url()
    console.log(`✅ Login successful, redirected to: ${currentUrl}`)

    // Now navigate to Settings
    console.log('📍 Navigating to Settings page...')
    await page.goto(`${WEB_BASE_URL}/settings`)
    await page.waitForLoadState('networkidle', { timeout: 10000 })
    await page.waitForTimeout(3000)

    // Screenshot of Settings page
    await page.screenshot({
      path: 'test-results/screenshots/settings-main.png',
      fullPage: true,
    })
    console.log('📸 Screenshot saved: settings-main.png')

    // Check for integration-related API calls
    const integrationCalls = apiCalls.filter((call) => call.url.includes('/api/'))
    console.log('\n📊 API Calls Analysis:')
    console.log(`Total API calls: ${apiCalls.length}`)
    console.log(`Integration-related calls: ${integrationCalls.length}`)

    if (integrationCalls.length > 0) {
      console.log('\nAPI Call Details:')
      integrationCalls.forEach((call) => {
        const statusIcon = call.status >= 200 && call.status < 300 ? '✅' : '❌'
        console.log(`  ${statusIcon} ${call.method} ${call.url} (${call.status})`)
      })
    }

    // Check for 401 errors
    const errors401 = integrationCalls.filter((call) => call.status === 401)
    if (errors401.length > 0) {
      console.log('\n❌ FOUND 401 ERRORS!')
      console.log('These calls failed with 401 Unauthorized:')
      errors401.forEach((call) => {
        console.log(`  - ${call.method} ${call.url}`)
      })
    } else {
      console.log('\n✅ No 401 errors detected!')
    }

    // Look for integrations tab and navigate if present
    const integrationsLink = page
      .locator(
        'a[href*="integrations"], button:has-text("Integrations"), [data-tab="integrations"]'
      )
      .first()
    if (await integrationsLink.isVisible({ timeout: 5000 })) {
      console.log('📍 Found Integrations tab, clicking...')
      await integrationsLink.click()
      await page.waitForLoadState('networkidle', { timeout: 10000 })
      await page.waitForTimeout(2000)

      await page.screenshot({
        path: 'test-results/screenshots/settings-integrations.png',
        fullPage: true,
      })
      console.log('📸 Screenshot saved: settings-integrations.png')
    } else {
      console.log('ℹ️  Integrations tab not found (may be on a different tab)')
    }

    // Final analysis
    console.log('\n=== FINAL ANALYSIS ===')
    console.log(`Page URL: ${page.url()}`)
    console.log(`Page Title: ${await page.title()}`)
    console.log(
      `Console Errors: ${consoleMessages.filter((m) => m.includes('error') || m.includes('401') || m.includes('Unauthorized')).length}`
    )

    // Check if there are any visible error messages on the page
    const visibleErrors = await page.locator('.error, [role="alert"], .text-red').all()
    if (visibleErrors.length > 0) {
      console.log(`\n❌ Found ${visibleErrors.length} visible error elements on page`)
    } else {
      console.log('\n✅ No visible error elements')
    }
  })
})
