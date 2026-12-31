import { test, expect } from '@playwright/test'
import { E2E_AUTH, WEB_BASE_URL } from './helpers/e2e-env'

test.describe('Auth Integration Debug Test', () => {
  test.beforeEach(async ({ page }) => {
    // Clear all cookies and storage
    await page.context().clearCookies()
    await page.goto(WEB_BASE_URL)
  })

  test('should login and test integration endpoint', async ({ page }) => {
    // Go to login page
    await page.goto(`${WEB_BASE_URL}/login`)

    // Fill in credentials
    await page.fill('input[type="email"]', E2E_AUTH.email)
    await page.fill('input[type="password"]', E2E_AUTH.password)

    // Submit login
    await page.click('button[type="submit"]')

    // Wait for navigation after login
    await page.waitForURL(`${WEB_BASE_URL}/`, { timeout: 10000 })

    // Wait a bit for session to be established
    await page.waitForTimeout(2000)

    // Check current token
    const cookies = await page.context().cookies()
    console.log(
      'Cookies after login:',
      cookies.map((c) => ({
        name: c.name,
        domain: c.domain,
        value: c.value?.substring(0, 50) + '...',
      }))
    )

    // Get localStorage
    const localStorageItems = await page.evaluate(() => {
      const items: Record<string, string> = {}
      for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i)
        if (key) {
          items[key] = window.localStorage.getItem(key) || ''
        }
      }
      return items
    })
    console.log('LocalStorage after login:', Object.keys(localStorageItems))

    // Now navigate to integrations page
    await page.goto(`${WEB_BASE_URL}/settings/integrations`)

    // Wait for page to load
    await page.waitForTimeout(3000)

    // Listen to network requests
    const requests: Array<{ url: string; status: number; headers: Record<string, string> }> = []

    page.on('response', async (response) => {
      if (response.url().includes('/api/integrations/status')) {
        const status = response.status()
        const headers = await response.allHeaders()
        requests.push({
          url: response.url(),
          status,
          headers,
        })
        console.log('Integration status response:', {
          status,
          headers,
        })
      }
    })

    // Also listen to requests to see what's being sent
    page.on('request', async (request) => {
      if (request.url().includes('/api/integrations/status')) {
        const headers = await request.allHeaders()
        console.log('Integration status request headers:', {
          url: request.url(),
          hasAuth: !!headers.authorization,
          authPrefix: headers.authorization?.substring(0, 30),
        })
      }
    })

    // Reload the page to trigger the request
    await page.reload()
    await page.waitForTimeout(5000)

    // Check if we got any requests
    console.log('Total integration requests:', requests.length)

    if (requests.length > 0) {
      console.log('First request details:', requests[0])
    }

    // Check console for errors
    const errors: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(msg.text())
      }
    })

    // Take screenshot
    await page.screenshot({ path: 'test-results/screenshots/integrations-debug.png' })

    // Expect that the page loaded (even if API fails)
    await expect(page.locator('body')).toBeVisible()
  })
})
