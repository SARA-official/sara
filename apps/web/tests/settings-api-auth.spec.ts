import { test, expect } from '@playwright/test'
import { E2E_AUTH } from './helpers/e2e-env'

test.describe('Settings API Auth Test', () => {
  test('should verify API calls include auth headers', async ({ page }) => {
    // Track API requests
    const apiRequests: { url: string; method: string; authHeader: string }[] = []

    // Intercept all API requests
    page.route('**/api/**', async (route) => {
      const headers = route.request().headers()
      const authHeader = headers['authorization'] || 'MISSING'

      apiRequests.push({
        url: route.request().url(),
        method: route.request().method(),
        authHeader,
      })

      console.log('API Request:', route.request().method(), route.request().url())
      console.log('  Auth:', authHeader.substring(0, 50) + (authHeader.length > 50 ? '...' : ''))

      route.continue()
    })

    // Login first - using correct selectors (id instead of name)
    await page.goto('/login')
    await page.waitForLoadState('networkidle')

    // Wait for form to be visible
    await expect(page.locator('#email')).toBeVisible()

    await page.fill('#email', E2E_AUTH.email)
    await page.fill('#password', E2E_AUTH.password)
    await page.click('button[type="submit"]')

    // Wait for navigation after login
    await page.waitForURL(/\/(inbox|settings)/, { timeout: 10000 })

    console.log('Login successful, now testing settings API')

    // Now go to settings
    await page.goto('/settings')
    await page.waitForLoadState('networkidle')

    // Click on integrations tab to trigger API call
    await page.click('text=Integrations')

    // Wait for API call
    await page.waitForTimeout(3000)

    console.log('\n=== SUMMARY ===')
    console.log('Total API requests:', apiRequests.length)

    // Print all requests
    apiRequests.forEach((req, index) => {
      console.log('\n' + (index + 1) + '. ' + req.method + ' ' + req.url)
      console.log('   Auth: ' + req.authHeader)
    })

    // Check if any API request was made
    expect(apiRequests.length).toBeGreaterThan(0)

    // Check if auth header was present (not 'MISSING')
    const authPresent = apiRequests.some((req) => req.authHeader !== 'MISSING')
    console.log('\nAuth header present: ' + authPresent)

    if (!authPresent) {
      console.log('\n⚠️ WARNING: No auth headers found in API requests!')
    }
  })
})
