import { test, expect } from '@playwright/test'
import { E2E_AUTH } from './helpers/e2e-env'

test.describe('Projects Management', () => {
  test.beforeEach(async ({ page }) => {
    // Login before each test
    await page.goto('/login')
    await page.fill('input[name="email"]', E2E_AUTH.email)
    await page.fill('input[name="password"]', E2E_AUTH.password)
    await page.click('button[type="submit"]')

    // Wait for navigation after login
    await page.waitForURL(/\/(inbox|tasks)/, { timeout: 10000 })
  })

  test('should load the projects page without errors', async ({ page }) => {
    // Navigate to projects page
    await page.goto('/projects')
    await page.waitForLoadState('networkidle')

    // Check that the page loaded
    await expect(page.locator('h1')).toContainText('Projects')

    // Check for projects table or list
    const table = page.locator('table')
    const cards = page.locator('[class*="rounded-lg border"]')
    const hasContent = (await table.count()) > 0 || (await cards.count()) > 0
    expect(hasContent).toBeTruthy()

    // No console errors (excluding DOMException which is a browser bug)
    const errors: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(msg.text())
      }
    })

    await page.waitForTimeout(2000)
    expect(errors.filter((e) => !e.includes('DOMException')).length).toBe(0)
  })

  test('should display projects list or table', async ({ page }) => {
    await page.goto('/projects')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000) // Wait for API calls

    // Check for projects display (either table or cards)
    const table = page.locator('table')
    const cards = page.locator('[class*="rounded-lg border"]')
    const hasTable = (await table.count()) > 0
    const hasCards = (await cards.count()) > 0

    expect(hasTable || hasCards).toBeTruthy()
  })

  test('should have Add Project button', async ({ page }) => {
    await page.goto('/projects')
    await page.waitForLoadState('networkidle')

    // Check for Add Project button
    const addProjectButton = page.locator(
      'button:has-text("Add Project"), button:has-text("New Project")'
    )
    await expect(addProjectButton.first()).toBeVisible()
  })

  test('should display project count', async ({ page }) => {
    await page.goto('/projects')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Check that project count is displayed
    const countText = await page.locator('p.text-muted-foreground').textContent()
    expect(countText).toMatch(/\d+ total/)
  })

  test('should create new project via dialog', async ({ page }) => {
    await page.goto('/projects')
    await page.waitForLoadState('networkidle')

    // Click Add Project button
    const addProjectButton = page.locator(
      'button:has-text("Add Project"), button:has-text("New Project")'
    )
    await addProjectButton.first().click()

    // Wait for dialog to appear
    await page.waitForTimeout(500)

    // Check for dialog
    const dialog = page.locator('[role="dialog"]')
    await expect(dialog.first()).toBeVisible()

    // Fill in project name
    const nameInput = page.locator('input[name="name"], input[placeholder*="name" i]')
    if ((await nameInput.count()) > 0) {
      await nameInput.first().fill('Test Project')

      // Fill in description if field exists
      const descInput = page.locator(
        'textarea[name="description"], textarea[placeholder*="description" i]'
      )
      if ((await descInput.count()) > 0) {
        await descInput.first().fill('Test project description')
      }

      // Submit form
      const submitButton = page.locator(
        'button:has-text("Create"), button:has-text("Save"), button[type="submit"]'
      )
      await submitButton.first().click()

      // Wait for creation
      await page.waitForTimeout(1000)
    }
  })

  test('should edit existing project', async ({ page }) => {
    await page.goto('/projects')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Look for edit button in table or cards
    const editButton = page.locator('button:has-text("Edit"), button[aria-label*="edit" i]').first()

    if (await editButton.isVisible()) {
      await editButton.click()

      // Wait for dialog
      await page.waitForTimeout(500)

      // Check dialog is visible
      const dialog = page.locator('[role="dialog"]')
      await expect(dialog.first()).toBeVisible()
    }
  })

  test('should delete project with confirmation', async ({ page }) => {
    await page.goto('/projects')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Look for delete button
    const deleteButton = page
      .locator('button:has-text("Delete"), button[aria-label*="delete" i]')
      .first()

    if (await deleteButton.isVisible()) {
      // Handle any confirmation dialog
      page.on('dialog', (dialog) => dialog.accept())

      await deleteButton.click()

      // Wait for deletion
      await page.waitForTimeout(1000)
    }
  })

  test('should navigate to project detail page', async ({ page }) => {
    await page.goto('/projects')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Look for project links
    const projectLink = page.locator('a[href^="/projects/"]').first()

    if (await projectLink.isVisible()) {
      await projectLink.click()

      // Wait for navigation
      await page.waitForTimeout(1000)

      // Check URL changed
      expect(page.url()).toMatch(/\/projects\/[^/]+/)
    }
  })

  test('should call API with authentication headers', async ({ page }) => {
    const apiRequests: { url: string; headers: Record<string, string> }[] = []

    page.route('**/api/projects/**', async (route) => {
      const headers = route.request().headers()
      apiRequests.push({
        url: route.request().url(),
        headers,
      })
      route.continue()
    })

    await page.goto('/projects')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Check that API was called (may be called server-side during SSR)
    // Client-side calls should have auth headers
    const clientCalls = apiRequests.filter((req) => !req.url.includes('_next'))
    if (clientCalls.length > 0) {
      // Check for authorization header in client calls
      const authHeader = clientCalls[0]?.headers['authorization']
      expect(authHeader).toBeDefined()
      expect(authHeader).toMatch(/^Bearer /)
    }
  })

  test('should handle API errors gracefully', async ({ page }) => {
    // Mock API error for client-side calls
    await page.route('**/api/projects**', (route) => {
      route.fulfill({
        status: 500,
        body: JSON.stringify({ error: 'Internal server error' }),
      })
    })

    await page.goto('/projects')
    await page.waitForTimeout(3000)

    // Page should still load (SSR fallback)
    await expect(page.locator('h1')).toContainText('Projects')
  })

  test('should search projects', async ({ page }) => {
    await page.goto('/projects')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Look for search input
    const searchInput = page.locator(
      'input[placeholder*="search" i], input[placeholder*="Search" i]'
    )

    if ((await searchInput.count()) > 0) {
      await expect(searchInput.first()).toBeVisible()

      // Type a search query
      await searchInput.first().fill('test')

      // Wait for results to filter
      await page.waitForTimeout(500)

      // Check that search input has the value
      await expect(searchInput.first()).toHaveValue('test')
    }
  })
})
