import { test, expect, devices } from '@playwright/test'
import { WEB_BASE_URL } from './helpers/e2e-env'
test.describe('SARA Full Flow Test - Mobile', () => {
  test.use({
    viewport: { width: 375, height: 812 }, // iPhone 12 mini
    locale: 'en-US',
  })

  const timestamp = Date.now()
  const email = `test-${timestamp}@sara.local`
  const password = 'TestPassword123!'

  test('Complete flow: Signup, Login, Settings, API Keys', async ({ page }) => {
    const baseUrl = WEB_BASE_URL

    // Listen for console errors
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.toString()))
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(`Console: ${msg.text()}`)
      }
    })

    console.log('=== Step 1: Go to register page ===')
    await page.goto(`${baseUrl}/register`, { timeout: 15000 })
    await page.waitForTimeout(2000)
    await page.screenshot({ path: '/tmp/screenshots/10-register-page.png' })

    console.log('=== Step 2: Fill register form ===')
    // Find email input by ID
    const emailInput = page.locator('#email').first()
    await emailInput.fill(email)

    // Find password input by ID
    const passwordInput = page.locator('#password').first()
    await passwordInput.fill(password)

    // Confirm password
    const confirmPasswordInput = page.locator('#confirm-password').first()
    await confirmPasswordInput.fill(password)

    // Accept terms
    const termsCheckbox = page.locator('#terms').first()
    await termsCheckbox.check()

    await page.screenshot({ path: '/tmp/screenshots/11-register-filled.png' })

    console.log('=== Step 3: Submit registration ===')
    const submitButton = page.locator('button[type="submit"]').first()
    await submitButton.click()
    await page.waitForTimeout(5000)
    await page.screenshot({ path: '/tmp/screenshots/12-after-register.png' })

    console.log('=== Step 4: Check if redirected to login ===')
    const currentUrl = page.url()
    console.log('Current URL after registration:', currentUrl)

    // Login with the new account
    console.log('=== Step 5: Login with new account ===')
    await page.goto(`${baseUrl}/login`, { timeout: 15000 })
    await page.waitForTimeout(1000)

    const loginEmailInput = page.locator('#email, input[type="email"]').first()
    await loginEmailInput.fill(email)

    const loginPasswordInput = page.locator('#password, input[type="password"]').first()
    await loginPasswordInput.fill(password)

    await page.screenshot({ path: '/tmp/screenshots/13-login-filled.png' })

    const loginButton = page.locator('button[type="submit"]').first()
    await loginButton.click()
    await page.waitForTimeout(5000)
    await page.screenshot({ path: '/tmp/screenshots/14-after-login.png' })

    console.log('=== Step 6: Navigate to Settings ===')
    await page.goto(`${baseUrl}/settings`, { timeout: 15000 })
    await page.waitForTimeout(3000)
    await page.screenshot({ path: '/tmp/screenshots/15-settings.png' })

    console.log('=== Step 7: Navigate to API Keys page ===')
    await page.goto(`${baseUrl}/settings/api-keys`, { timeout: 15000 })
    await page.waitForTimeout(3000)
    await page.screenshot({ path: '/tmp/screenshots/16-api-keys.png' })

    console.log('=== Step 8: Try to add an API key ===')
    // Look for "Add API Key" button
    const addKeyButton = page
      .locator('button:has-text("Add API Key"), button:has-text("Add")')
      .first()
    if ((await addKeyButton.count()) > 0) {
      await addKeyButton.click()
      await page.waitForTimeout(2000)
      await page.screenshot({ path: '/tmp/screenshots/17-api-key-dialog.png' })
    }

    console.log('=== Step 9: Check for errors ===')
    if (errors.length > 0) {
      console.log('ERRORS FOUND:')
      errors.forEach((err) => console.log('  -', err))
      console.log(`Total errors: ${errors.length}`)
    } else {
      console.log('No errors detected!')
    }

    console.log('=== Step 10: Try menu button ===')
    // Try to open mobile menu
    const menuButton = page
      .locator(
        'button[aria-label*="menu" i], button[aria-label*="Menu" i], button:has-text("Menu")'
      )
      .first()
    if ((await menuButton.count()) > 0) {
      await menuButton.click()
      await page.waitForTimeout(2000)
      await page.screenshot({ path: '/tmp/screenshots/19-mobile-menu.png' })
    } else {
      console.log('No menu button found')
    }

    console.log('=== Test Complete ===')
  })
})
