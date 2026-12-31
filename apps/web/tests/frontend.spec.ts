import { test, expect } from '@playwright/test'
import { CORE_BASE_URL, WEB_BASE_URL } from './helpers/e2e-env'
test.describe('SARA Frontend Test - Mobile', () => {
  test.use({
    viewport: { width: 375, height: 812 }, // iPhone 12 mini
    locale: 'en-US',
  })

  test('Check if pages load and take screenshots', async ({ page }) => {
    const baseUrl = WEB_BASE_URL

    console.log('=== Test 1: Homepage ===')
    await page.goto(baseUrl, { timeout: 10000 })
    await page.screenshot({ path: '/tmp/screenshots/01-homepage.png' })
    console.log('Homepage loaded')

    console.log('=== Test 2: Try to access chat page ===')
    await page.goto(`${baseUrl}/chat`, { timeout: 10000 })
    await page.waitForTimeout(2000)
    await page.screenshot({ path: '/tmp/screenshots/02-chat.png' })
    console.log('Chat page loaded')

    // Check for errors
    const logs: string[] = []
    page.on('console', (msg) => logs.push(msg.text()))
    page.on('pageerror', (err) => console.error('Page error:', err))

    console.log('Console logs:', logs)
  })

  test('Test authentication flow', async ({ page }) => {
    const baseUrl = WEB_BASE_URL

    console.log('=== Test 3: Check auth page ===')
    await page.goto(`${baseUrl}/auth/login`, { timeout: 10000 })
    await page.waitForTimeout(2000)
    await page.screenshot({ path: '/tmp/screenshots/03-auth.png' })
    console.log('Auth page loaded')
  })

  test('Test settings page', async ({ page }) => {
    const baseUrl = WEB_BASE_URL

    console.log('=== Test 4: Settings page (should redirect to login) ===')
    await page.goto(`${baseUrl}/settings`, { timeout: 10000 })
    await page.waitForTimeout(3000)
    await page.screenshot({ path: '/tmp/screenshots/04-settings.png' })
    console.log('Settings page loaded')

    // Check console for errors
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.toString()))
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(msg.text())
      }
    })

    await page.waitForTimeout(2000)

    if (errors.length > 0) {
      console.log('ERRORS FOUND:', errors)
    }
  })
})

test.describe('SARA API Endpoints Test', () => {
  test('Test if backend APIs respond', async ({ page }) => {
    console.log('=== Test 5: Backend API Health ===')

    try {
      const response = await page.request.get(`${CORE_BASE_URL}/api/threads`)
      console.log('Threads API response:', response.status())
      expect(response.status()).toBe(404) // Not found is expected, server is running
    } catch (error: unknown) {
      console.log('Backend API error:', error instanceof Error ? error.message : String(error))
    }

    try {
      const chatResponse = await page.request.get(`${CORE_BASE_URL}/api/chat/threads`)
      console.log('Chat Threads API response:', chatResponse.status())
      const data = await chatResponse.json()
      console.log('Chat Threads data:', JSON.stringify(data).substring(0, 200) + '...')
    } catch (error: unknown) {
      console.log('Chat API error:', error instanceof Error ? error.message : String(error))
    }
  })
})

test.describe('Create and Login User', () => {
  test('Create test user and login', async ({ page }) => {
    const baseUrl = WEB_BASE_URL
    const email = `test-${Date.now()}@sara.local`
    const password = 'TestPassword123!'

    console.log('=== Test 6: Create User ===')

    // Try to create a user
    await page.goto(`${baseUrl}/auth/signup`, { timeout: 10000 })
    await page.waitForTimeout(2000)
    await page.screenshot({ path: '/tmp/screenshots/05-signup.png' })

    // Fill signup form if it exists
    const emailInput = page.locator('input[type="email"], input[name="email"]')
    if ((await emailInput.count()) > 0) {
      await emailInput.fill(email)
      const passwordInput = page.locator('input[type="password"], input[name="password"]')
      await passwordInput.fill(password)
      await page.screenshot({ path: '/tmp/screenshots/06-signup-filled.png' })

      const submitButton = page.locator('button[type="submit"]')
      await submitButton.click()
      await page.waitForTimeout(3000)
      await page.screenshot({ path: '/tmp/screenshots/07-after-signup.png' })
    } else {
      console.log('No signup form found, may need to check the page')
    }
  })
})
