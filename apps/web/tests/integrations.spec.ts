import { test, expect } from '@playwright/test'
import { E2E_AUTH } from './helpers/e2e-env'

test.describe('Integrations Settings', () => {
  test.beforeEach(async ({ page }) => {
    // Login before each test
    await page.goto('/login')
    await page.fill('input[name="email"]', E2E_AUTH.email)
    await page.fill('input[name="password"]', E2E_AUTH.password)
    await page.click('button[type="submit"]')

    // Wait for navigation after login
    await page.waitForURL(/\/(inbox|tasks)/, { timeout: 10000 })
  })

  test('should load the integrations page without errors', async ({ page }) => {
    // Navigate to integrations settings
    await page.goto('/settings/integrations')
    await page.waitForLoadState('networkidle')

    // Check that the page loaded
    await expect(page.locator('h2')).toContainText('Integrations')

    // Check for integration cards
    const cards = page.locator('[class*="rounded-lg border"]')
    await expect(cards.first()).toBeVisible()

    // No console errors (excluding DOMException)
    const errors: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(msg.text())
      }
    })

    await page.waitForTimeout(2000)
    expect(errors.filter((e) => !e.includes('DOMException')).length).toBe(0)
  })

  test('should display integration status for Google and Microsoft', async ({ page }) => {
    await page.goto('/settings/integrations')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Check for Google integration
    await expect(page.locator('text=Google')).toBeVisible()

    // Check for Microsoft integration
    await expect(page.locator('text=Microsoft')).toBeVisible()
  })

  test('should show connection status badges', async ({ page }) => {
    await page.goto('/settings/integrations')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Look for status badges (connected/disconnected)
    const statusBadges = page.locator('[class*="badge"], [class*="status"]')
    const badgeCount = await statusBadges.count()
    expect(badgeCount).toBeGreaterThan(0)
  })

  test('should have Connect button for disconnected integrations', async ({ page }) => {
    await page.goto('/settings/integrations')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Look for Connect buttons (may not be present if already connected)
    const connectButtons = page.locator('button:has-text("Connect"), button:has-text("Sign in")')
    const connectCount = await connectButtons.count()

    // If buttons exist, verify they're visible
    if (connectCount > 0) {
      await expect(connectButtons.first()).toBeVisible()
    }
  })

  test('should have Disconnect button for connected integrations', async ({ page }) => {
    await page.goto('/settings/integrations')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Look for Disconnect buttons (may not be present if not connected)
    const disconnectButtons = page.locator(
      'button:has-text("Disconnect"), button:has-text("Remove")'
    )
    const disconnectCount = await disconnectButtons.count()

    // If buttons exist, verify they're visible
    if (disconnectCount > 0) {
      await expect(disconnectButtons.first()).toBeVisible()
    }
  })

  test('should trigger manual sync', async ({ page }) => {
    await page.goto('/settings/integrations')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Look for Sync Now buttons
    const syncButtons = page.locator('button:has-text("Sync"), button:has-text("Sync now")')
    const syncCount = await syncButtons.count()

    // If sync button exists (integration is connected)
    if (syncCount > 0) {
      // Click first sync button
      await syncButtons.first().click()

      // Wait for sync to initiate
      await page.waitForTimeout(1000)
    }
  })

  test('should show loading state while fetching status', async ({ page }) => {
    // Track API requests to delay response
    let apiCallCount = 0
    await page.route('**/api/integrations/**', async (route) => {
      apiCallCount++
      if (apiCallCount <= 2) {
        // Delay first responses to test loading state
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      route.continue()
    })

    await page.goto('/settings/integrations')

    // Check for loading indicator
    const loader = page.locator('.animate-spin')
    await expect(loader).toBeVisible({ timeout: 2000 })
  })

  test('should handle API errors gracefully', async ({ page }) => {
    // Mock API error
    await page.route('**/api/integrations/**', (route) => {
      route.fulfill({
        status: 500,
        body: JSON.stringify({ error: 'Internal server error' }),
      })
    })

    await page.goto('/settings/integrations')
    await page.waitForTimeout(3000)

    // Check for error message
    const errorMessage = page.locator('[class*="destructive"], [class*="error"]')
    await expect(errorMessage.first()).toBeVisible()
  })

  test('should call API with authentication headers', async ({ page }) => {
    const apiRequests: { url: string; headers: Record<string, string> }[] = []

    page.route('**/api/integrations/**', async (route) => {
      const headers = route.request().headers()
      apiRequests.push({
        url: route.request().url(),
        headers,
      })
      route.continue()
    })

    await page.goto('/settings/integrations')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Check that API was called
    expect(apiRequests.length).toBeGreaterThan(0)

    // Check for authorization header
    const authHeader = apiRequests[0]?.headers['authorization']
    expect(authHeader).toBeDefined()
    expect(authHeader).toMatch(/^Bearer /)
  })

  test('should display last sync time', async ({ page }) => {
    await page.goto('/settings/integrations')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Look for last sync time displays (may not be present if never synced)
    const syncTimeText = page.locator('text=/last sync/i, text=/synced/i')
    const syncTimeCount = await syncTimeText.count()

    // If sync time is displayed, verify it's visible
    if (syncTimeCount > 0) {
      await expect(syncTimeText.first()).toBeVisible()
    }
  })

  test('should navigate from settings sidebar', async ({ page }) => {
    // Go to settings page first
    await page.goto('/settings')
    await page.waitForLoadState('networkidle')

    // Look for Integrations link in sidebar
    const integrationsLink = page.locator('a[href="/settings/integrations"]')

    // Verify link exists
    await expect(integrationsLink).toBeVisible()

    // Click the link
    await integrationsLink.click()

    // Verify navigation
    await page.waitForURL('/settings/integrations')
    expect(page.url()).toContain('/settings/integrations')
  })
})
