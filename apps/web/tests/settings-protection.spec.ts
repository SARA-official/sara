import { test, expect } from '@playwright/test'
import { E2E_AUTH } from './helpers/e2e-env'

test.describe('Settings Route Protection', () => {
  test('should redirect to login when accessing /settings without authentication', async ({
    page,
  }) => {
    // Clear all cookies and storage to ensure no session
    await page.context().clearCookies()

    // Try to access settings directly
    await page.goto('/settings')

    // Should redirect to login
    await page.waitForURL(/\/login/, { timeout: 5000 })

    // Verify we're on the login page
    expect(page.url()).toContain('/login')
    await expect(page.locator('#email')).toBeVisible()
  })

  test('should allow access to /settings when authenticated', async ({ page }) => {
    // Login first
    await page.goto('/login')
    await page.waitForLoadState('networkidle')

    await page.fill('#email', E2E_AUTH.email)
    await page.fill('#password', E2E_AUTH.password)
    await page.click('button[type="submit"]')

    // Wait for navigation after login
    await page.waitForURL(/\/(inbox|settings)/, { timeout: 10000 })

    // Now go to settings
    await page.goto('/settings')
    await page.waitForLoadState('networkidle')

    // Should be on settings page, not redirected
    expect(page.url()).toContain('/settings')

    // Verify settings page is visible - check for h1 heading
    await expect(page.locator('h1:has-text("Settings")').first()).toBeVisible()
  })
})
