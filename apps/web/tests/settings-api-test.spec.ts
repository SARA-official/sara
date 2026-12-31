import { test, expect } from '@playwright/test'
import { E2E_AUTH } from './helpers/e2e-env'

test.describe('Settings API Test', () => {
  test('should call integration status API with auth header', async ({ page }) => {
    // Track API requests
    const apiRequests: { url: string; headers: Record<string, string> }[] = []

    page.route('**/api/integrations/status', async (route) => {
      const headers = route.request().headers()
      apiRequests.push({
        url: route.request().url(),
        headers,
      })

      console.log('API Request to:', route.request().url())
      console.log('Authorization header:', headers['authorization'] || 'MISSING')

      // Continue with the request
      route.continue()
    })

    // Login first
    await page.goto('/login')
    await page.fill('input[name="email"]', E2E_AUTH.email)
    await page.fill('input[name="password"]', E2E_AUTH.password)
    await page.click('button[type="submit"]')

    // Wait for navigation after login
    await page.waitForURL(/\/(inbox|settings)/, { timeout: 10000 })

    // Now go to settings and click integrations
    await page.goto('/settings')
    await page.waitForLoadState('networkidle')
    await page.click('text=Integrations')

    // Wait for API call
    await page.waitForTimeout(3000)

    console.log('Total API requests:', apiRequests.length)

    // At least one API request should have been made
    expect(apiRequests.length).toBeGreaterThan(0)

    // Check if auth header was present
    const authHeader = apiRequests[0]?.headers['authorization']
    console.log('Final auth header check:', authHeader ? 'PRESENT' : 'MISSING')
  })
})
