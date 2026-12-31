import { test, expect, devices } from '@playwright/test'
import { WEB_BASE_URL } from './helpers/e2e-env'
test.describe('SARA Auth Test - Mobile', () => {
  test.use({
    viewport: { width: 375, height: 812 },
  })

  const timestamp = Date.now()
  const email = `test-${timestamp}@sara.local`
  const password = 'TestPassword123!'

  test('Test Registration', async ({ page }) => {
    const baseUrl = WEB_BASE_URL

    // Listen for console messages
    const logs: string[] = []
    page.on('console', (msg) => logs.push(`[${msg.type()}] ${msg.text()}`))

    console.log('=== TEST: Registration ===')
    await page.goto(`${baseUrl}/register`, { timeout: 15000 })
    await page.screenshot({ path: '/tmp/screenshots/20-1-register.png' })

    // Fill form
    await page.locator('#email').fill(email)
    await page.locator('#password').fill(password)
    await page.locator('#confirm-password').fill(password)
    await page.locator('#terms').check()

    await page.screenshot({ path: '/tmp/screenshots/20-2-filled.png' })

    // Submit
    await page.locator('button[type="submit"]').click()

    // Wait for navigation or error
    await page.waitForTimeout(3000)

    const currentUrl = page.url()
    console.log('After registration, URL:', currentUrl)

    await page.screenshot({ path: '/tmp/screenshots/20-3-after-submit.png' })

    // Check for error messages
    const errorSelectors = [
      '[role="alert"]',
      '.text-destructive',
      '.error',
      '[data-testid="error"]',
    ]

    for (const selector of errorSelectors) {
      const error = page.locator(selector).first()
      if ((await error.count()) > 0) {
        const errorText = await error.textContent()
        console.log(`ERROR FOUND (${selector}):`, errorText)
      }
    }

    console.log('Console logs:', logs.join('\n'))
  })

  test('Test Login', async ({ page }) => {
    const baseUrl = WEB_BASE_URL

    console.log('=== TEST: Login ===')
    await page.goto(`${baseUrl}/login`, { timeout: 15000 })
    await page.screenshot({ path: '/tmp/screenshots/21-1-login.png' })

    // Fill login form
    await page.locator('#email, input[type="email"]').fill(email)
    await page.locator('#password, input[type="password"]').fill(password)

    await page.screenshot({ path: '/tmp/screenshots/21-2-filled.png' })

    // Submit
    await page.locator('button[type="submit"]').click()

    // Wait for response
    await page.waitForTimeout(5000)

    const currentUrl = page.url()
    console.log('After login, URL:', currentUrl)

    await page.screenshot({ path: '/tmp/screenshots/21-3-after-login.png' })

    // Check if we're redirected or still on login page
    const pageTitle = await page.title()
    console.log('Page title:', pageTitle)

    // Locale-neutral login presence means authentication failed.
    const signInButton = page.getByTestId('login-submit').first()
    const hasSignIn = (await signInButton.count()) > 0
    console.log('Sign In button present:', hasSignIn)

    // Look for user menu or profile
    const userMenu = page
      .locator('button:has-text("Profile"), [aria-label*="user" i], [aria-label*="account" i]')
      .first()
    const hasUserMenu = (await userMenu.count()) > 0
    console.log('User menu present:', hasUserMenu)
  })

  test('Test API Keys Page (Authenticated)', async ({ page }) => {
    const baseUrl = WEB_BASE_URL

    console.log('=== TEST: API Keys Page ===')
    await page.goto(`${baseUrl}/settings/api-keys`, { timeout: 15000 })

    await page.waitForTimeout(2000)
    await page.screenshot({ path: '/tmp/screenshots/22-api-keys-page.png' })

    // Check for "Add API Key" button
    const addButton = page.locator('button:has-text("Add API Key")').first()
    const hasAddButton = (await addButton.count()) > 0
    console.log('Add API Key button present:', hasAddButton)

    if (hasAddButton) {
      console.log('Clicking Add API Key button...')
      await addButton.click()
      await page.waitForTimeout(1000)
      await page.screenshot({ path: '/tmp/screenshots/22-dialog-open.png' })

      // Check if dialog opened
      const dialog = page.locator('[role="dialog"], .dialog, .modal').first()
      const hasDialog = (await dialog.count()) > 0
      console.log('Dialog opened:', hasDialog)

      if (hasDialog) {
        // Close dialog
        const closeButton = page
          .locator('button:has-text("Cancel"), button:has-text("Close")')
          .first()
        if ((await closeButton.count()) > 0) {
          await closeButton.click()
        }
      }
    }
  })
})
