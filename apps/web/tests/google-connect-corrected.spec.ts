import { test } from '@playwright/test'
import { E2E_AUTH, WEB_BASE_URL } from './helpers/e2e-env'

test.describe('Google Connect Corrected Test', () => {
  test('click connect button and analyze the flow', async ({ page }) => {
    // Track all network requests
    const requests: Array<{
      url: string
      method: string
      status?: number
      responseHeaders: Record<string, string>
    }> = []

    page.on('request', (request) => {
      const url = request.url()
      if (url.includes('google') || url.includes('integrations') || url.includes('oauth')) {
        console.log(`➡️  REQUEST: ${request.method()} ${url}`)
      }
    })

    page.on('response', async (response) => {
      const url = response.url()
      if (url.includes('google') || url.includes('integrations') || url.includes('oauth')) {
        requests.push({
          url,
          method: response.request().method(),
          status: response.status(),
          responseHeaders: response.headers(),
        })
        const statusIcon = response.status() >= 200 && response.status() < 300 ? '✅' : '❌'
        console.log(`${statusIcon} RESPONSE: ${response.status()} ${url}`)
      }
    })

    // Track console messages
    page.on('console', (msg) => {
      const text = msg.text()
      if (
        text.toLowerCase().includes('error') ||
        text.toLowerCase().includes('fail') ||
        text.toLowerCase().includes('auth')
      ) {
        console.log(`⚠️  CONSOLE: [${msg.type()}] ${text}`)
      }
    })

    // Login
    console.log('\n🔐 Logging in...')
    await page.goto(`${WEB_BASE_URL}/login`)
    await page.fill('input[type="email"]', E2E_AUTH.email)
    await page.fill('input[type="password"]', E2E_AUTH.password)
    await page.click('button[type="submit"]')

    // Wait for navigation
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 })
    await page.waitForTimeout(3000)

    // Go to Settings > Integrations
    console.log('\n📍 Navigating to Settings > Integrations...')
    await page.goto(`${WEB_BASE_URL}/settings`)
    await page.waitForLoadState('networkidle', { timeout: 10000 })
    await page.waitForTimeout(2000)

    // Find and click Integrations tab
    const integrationsTab = page
      .locator(
        'a[href*="integrations"], button:has-text("Integrations"), [data-tab="integrations"]'
      )
      .first()
    if (await integrationsTab.isVisible()) {
      await integrationsTab.click()
      await page.waitForLoadState('networkidle', { timeout: 10000 })
      await page.waitForTimeout(2000)
    }

    // Screenshot before clicking
    await page.screenshot({ path: 'test-results/screenshots/before-connect-corrected.png' })
    console.log('📸 Screenshot: before-connect-corrected.png')

    // Find the Google card first, then find the Connect button within it
    console.log('\n🔍 Looking for Google Workspace card and Connect button...')

    // The Google card has "Google Workspace" title and "Not connected" text
    const googleCard = page
      .locator('text=Google Workspace')
      .locator('..')
      .locator('..')
      .locator('..')

    // Find the Connect button within the Google card (button that just says "Connect")
    const connectButton = googleCard.locator('button:has-text("Connect")').first()

    const isButtonVisible = await connectButton.isVisible({ timeout: 5000 })
    console.log(`   Connect button visible: ${isButtonVisible}`)

    if (!isButtonVisible) {
      console.log('   ⚠️  Connect button not found. Taking screenshot...')
      await page.screenshot({
        path: 'test-results/screenshots/no-connect-button.png',
        fullPage: true,
      })
      return
    }

    // Click Connect
    console.log('\n🖱️  Clicking Connect button for Google...')
    await connectButton.click()

    // Wait for any navigation or popup
    console.log('\n⏳ Waiting for OAuth flow (15 seconds)...')

    try {
      // Check for popup window (Google OAuth)
      const popupPromise = page.waitForEvent('popup', { timeout: 15000 })
      const popup = await popupPromise

      console.log('📱 OAuth popup detected!')

      // Take screenshot of popup
      await popup.screenshot({ path: 'test-results/screenshots/oauth-popup.png' })
      console.log('📸 Screenshot: oauth-popup.png')

      // Get popup URL
      const popupUrl = popup.url()
      console.log(`📍 Popup URL: ${popupUrl}`)

      // Check if it's a Google OAuth URL
      if (popupUrl.includes('accounts.google.com') || popupUrl.includes('oauth')) {
        console.log('✅ This is a Google OAuth consent screen')
        console.log('   ⚠️  Test cannot complete OAuth flow (requires user interaction)')
      }

      // Close popup after 2 seconds
      await popup.waitForTimeout(2000)
      await popup.close()

      // Check main page for any changes
      await page.waitForTimeout(2000)
      await page.screenshot({ path: 'test-results/screenshots/after-oauth-popup.png' })
      console.log('📸 Screenshot: after-oauth-popup.png')
    } catch {
      console.log('\n⏱️  No popup detected within 15 seconds')
      console.log('   This might mean:')
      console.log('   - OAuth opens in same tab (redirect)')
      console.log('   - Backend returned an error')
      console.log('   - Google client not configured')

      // Check current page state
      const currentUrl = page.url()
      console.log(`   Current URL: ${currentUrl}`)

      // Check if we've been redirected
      if (currentUrl.includes('accounts.google.com') || currentUrl.includes('oauth')) {
        console.log('✅ Redirected to OAuth page in same tab!')
        await page.screenshot({
          path: 'test-results/screenshots/oauth-redirect.png',
          fullPage: true,
        })
        console.log('📸 Screenshot: oauth-redirect.png')
      } else {
        await page.screenshot({ path: 'test-results/screenshots/after-connect-no-popup.png' })
        console.log('📸 Screenshot: after-connect-no-popup.png')
      }
    }

    // Wait a bit more for any delayed effects
    await page.waitForTimeout(2000)

    // Final screenshot
    await page.screenshot({
      path: 'test-results/screenshots/final-state-corrected.png',
      fullPage: true,
    })

    // Summary
    console.log('\n=== ANALYSIS ===')
    console.log(`Total network requests tracked: ${requests.length}`)

    if (requests.length > 0) {
      console.log('\nNetwork Request Details:')
      requests.forEach((req, i) => {
        console.log(`  [${i + 1}] ${req.method} ${req.url}`)
        console.log(`      Status: ${req.status || '(pending)'}`)
        if (req.responseHeaders) {
          const location = req.responseHeaders.location || '(none)'
          if (location !== '(none)') {
            console.log(`      Location: ${location}`)
          }
        }
      })
    }

    // Check for Google Client configuration errors
    const pageText = (await page.textContent('body')) ?? ''
    if (pageText.includes('GOOGLE_CLIENT_ID not set')) {
      console.log('\n❌ FOUND: Backend reports GOOGLE_CLIENT_ID not configured')
      console.log('   This means Google OAuth is not set up.')
    }
    if (pageText.includes('not configured')) {
      console.log('\n❌ Found "not configured" error on page')
    }
  })
})
