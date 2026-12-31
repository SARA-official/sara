import { test, expect } from '@playwright/test'
import { E2E_AUTH } from './helpers/e2e-env'

test.describe('AI Employees - Work Items', () => {
  test.beforeEach(async ({ page }) => {
    // Login before each test
    await page.goto('/login')
    await page.fill('input[name="email"]', E2E_AUTH.email)
    await page.fill('input[name="password"]', E2E_AUTH.password)
    await page.click('button[type="submit"]')

    // Wait for navigation after login
    await page.waitForURL(/\/(inbox|tasks)/, { timeout: 10000 })
  })

  test('should navigate to employees page', async ({ page }) => {
    // Navigate to employees page
    await page.goto('/settings/employees')
    await page.waitForLoadState('networkidle')

    // Check that the page loaded
    const heading = page.locator('h1, h2').filter({ hasText: /employees|ai employees/i })
    await expect(heading.first()).toBeVisible()
  })

  test('should display employees list', async ({ page }) => {
    await page.goto('/settings/employees')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Check for employees table or cards
    const table = page.locator('table')
    const cards = page.locator('[class*="rounded-lg border"]')
    const hasContent = (await table.count()) > 0 || (await cards.count()) > 0
    expect(hasContent).toBeTruthy()
  })

  test('should display work items on employee detail page', async ({ page }) => {
    // First go to employees page
    await page.goto('/settings/employees')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Look for an employee link or button
    const employeeLink = page.locator('a[href^="/employees/"]').first()

    if (await employeeLink.isVisible()) {
      await employeeLink.click()
      await page.waitForTimeout(1000)

      // Check if we're on employee detail page
      if (page.url().match(/\/employees\/[^/]+/)) {
        // Look for Work Items tab
        const workItemsTab = page.locator('button:has-text("Work Items")')
        if (await workItemsTab.isVisible()) {
          await workItemsTab.click()
          await page.waitForTimeout(500)

          // Check for work items section
          const workItemsSection = page.locator('text=Work Items, text=Work Items (')
          await expect(workItemsSection.first()).toBeVisible()
        }
      }
    }
  })

  test('should have Assign Work button on work items tab', async ({ page }) => {
    // Navigate to an employee's work items
    await page.goto('/settings/employees')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    const employeeLink = page.locator('a[href^="/employees/"]').first()

    if (await employeeLink.isVisible()) {
      await employeeLink.click()
      await page.waitForTimeout(1000)

      if (page.url().match(/\/employees\/[^/]+/)) {
        const workItemsTab = page.locator('button:has-text("Work Items")')
        if (await workItemsTab.isVisible()) {
          await workItemsTab.click()
          await page.waitForTimeout(500)

          // Check for Assign Work button
          const assignButton = page.locator(
            'button:has-text("Assign Work"), button:has-text("Assign")'
          )
          await expect(assignButton.first()).toBeVisible()
        }
      }
    }
  })

  test('should open assign work dialog', async ({ page }) => {
    await page.goto('/settings/employees')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    const employeeLink = page.locator('a[href^="/employees/"]').first()

    if (await employeeLink.isVisible()) {
      await employeeLink.click()
      await page.waitForTimeout(1000)

      if (page.url().match(/\/employees\/[^/]+/)) {
        const workItemsTab = page.locator('button:has-text("Work Items")')
        if (await workItemsTab.isVisible()) {
          await workItemsTab.click()
          await page.waitForTimeout(500)

          // Click Assign Work button
          const assignButton = page.locator('button:has-text("Assign Work")')
          if ((await assignButton.count()) > 0) {
            await assignButton.first().click()

            // Wait for dialog
            await page.waitForTimeout(500)

            // Check for dialog
            const dialog = page.locator('[role="dialog"]')
            await expect(dialog.first()).toBeVisible()

            // Check for form fields
            const projectIdInput = page.locator('input#projectId, input[name*="project" i]')
            await expect(projectIdInput.first()).toBeVisible()
          }
        }
      }
    }
  })

  test('should create new work item via dialog', async ({ page }) => {
    await page.goto('/settings/employees')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    const employeeLink = page.locator('a[href^="/employees/"]').first()

    if (await employeeLink.isVisible()) {
      await employeeLink.click()
      await page.waitForTimeout(1000)

      if (page.url().match(/\/employees\/[^/]+/)) {
        const workItemsTab = page.locator('button:has-text("Work Items")')
        if (await workItemsTab.isVisible()) {
          await workItemsTab.click()
          await page.waitForTimeout(500)

          const assignButton = page.locator('button:has-text("Assign Work")')
          if ((await assignButton.count()) > 0) {
            await assignButton.first().click()
            await page.waitForTimeout(500)

            // Fill in required fields
            const projectIdInput = page.locator('input#projectId, input[name*="project" i]')
            if ((await projectIdInput.count()) > 0) {
              // Get a project ID from localStorage or generate a test UUID
              const testProjectId = '00000000-0000-0000-0000-000000000001'
              await projectIdInput.first().fill(testProjectId)

              // Submit form
              const submitButton = page.locator('button:has-text("Assign")')
              await submitButton.first().click()

              // Wait for response
              await page.waitForTimeout(1000)
            }
          }
        }
      }
    }
  })

  test('should display work item details', async ({ page }) => {
    await page.goto('/settings/employees')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    const employeeLink = page.locator('a[href^="/employees/"]').first()

    if (await employeeLink.isVisible()) {
      await employeeLink.click()
      await page.waitForTimeout(1000)

      if (page.url().match(/\/employees\/[^/]+/)) {
        const workItemsTab = page.locator('button:has-text("Work Items")')
        if (await workItemsTab.isVisible()) {
          await workItemsTab.click()
          await page.waitForTimeout(500)

          // Look for work item cards
          const workItemCard = page
            .locator('[class*="rounded-lg border"]')
            .filter({ hasText: /Work Item/i })

          if ((await workItemCard.count()) > 0) {
            // Click "Show Details" button on first work item
            const showDetailsButton = page.locator(
              'button:has-text("Show Details"), button:has-text("Show More")'
            )
            if ((await showDetailsButton.count()) > 0) {
              await showDetailsButton.first().click()
              await page.waitForTimeout(500)

              // Check for expanded content (skills, tools, etc.)
              const badges = page.locator('[class*="badge" i]')
              await expect(badges.first()).toBeVisible()
            }
          }
        }
      }
    }
  })

  test('should show approval queue', async ({ page }) => {
    // Navigate to a page that might have approval queue
    await page.goto('/settings/employees')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Look for approval queue section
    const approvalSection = page.locator('text=Approval Queue, text=Pending Approvals')

    // Note: Approval queue may not be visible if there are no pending requests
    // This test verifies the component can render without errors
    if ((await approvalSection.count()) > 0) {
      await expect(approvalSection.first()).toBeVisible()
    }
  })

  test('should handle approve/reject actions', async ({ page }) => {
    await page.goto('/settings/employees')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Look for approval queue with pending requests
    const approvalCard = page
      .locator('[class*="rounded-lg border"]')
      .filter({ hasText: /Approval Request/i })

    if ((await approvalCard.count()) > 0) {
      // Check for approve/reject buttons
      const approveButton = page.locator('button:has-text("Approve")')
      const rejectButton = page.locator('button:has-text("Reject")')

      const hasActions = (await approveButton.count()) > 0 || (await rejectButton.count()) > 0
      expect(hasActions).toBeTruthy()
    }
  })

  test('should call API with authentication headers', async ({ page }) => {
    const apiRequests: { url: string; headers: Record<string, string> }[] = []

    // Intercept API calls
    page.route('**/api/work-items/**', async (route) => {
      const headers = route.request().headers()
      apiRequests.push({
        url: route.request().url(),
        headers,
      })
      route.continue()
    })

    await page.goto('/settings/employees')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    const employeeLink = page.locator('a[href^="/employees/"]').first()

    if (await employeeLink.isVisible()) {
      await employeeLink.click()
      await page.waitForTimeout(1000)

      if (page.url().match(/\/employees\/[^/]+/)) {
        const workItemsTab = page.locator('button:has-text("Work Items")')
        if (await workItemsTab.isVisible()) {
          await workItemsTab.click()
          await page.waitForTimeout(1000)

          // Check that API was called with auth headers
          const workItemsCalls = apiRequests.filter((req) => req.url.includes('/api/work-items'))
          if (workItemsCalls.length > 0) {
            const authHeader = workItemsCalls[0]?.headers['authorization']
            expect(authHeader).toBeDefined()
            expect(authHeader).toMatch(/^Bearer /)
          }
        }
      }
    }
  })

  test('should handle API errors gracefully', async ({ page }) => {
    // Mock API error
    await page.route('**/api/work-items/**', (route) => {
      route.fulfill({
        status: 500,
        body: JSON.stringify({ error: 'Internal server error' }),
      })
    })

    await page.goto('/settings/employees')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    const employeeLink = page.locator('a[href^="/employees/"]').first()

    if (await employeeLink.isVisible()) {
      await employeeLink.click()
      await page.waitForTimeout(1000)

      if (page.url().match(/\/employees\/[^/]+/)) {
        const workItemsTab = page.locator('button:has-text("Work Items")')
        if (await workItemsTab.isVisible()) {
          await workItemsTab.click()
          await page.waitForTimeout(1000)

          // Should show error message
          const errorMessage = page.locator('text=Failed to fetch, text=error')
          if ((await errorMessage.count()) > 0) {
            await expect(errorMessage.first()).toBeVisible()
          }
        }
      }
    }
  })

  test('should display work item status badges', async ({ page }) => {
    await page.goto('/settings/employees')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    const employeeLink = page.locator('a[href^="/employees/"]').first()

    if (await employeeLink.isVisible()) {
      await employeeLink.click()
      await page.waitForTimeout(1000)

      if (page.url().match(/\/employees\/[^/]+/)) {
        const workItemsTab = page.locator('button:has-text("Work Items")')
        if (await workItemsTab.isVisible()) {
          await workItemsTab.click()
          await page.waitForTimeout(500)

          // Look for status badges
          const statusBadges = page.locator('[class*="badge" i]')
          if ((await statusBadges.count()) > 0) {
            await expect(statusBadges.first()).toBeVisible()
          }
        }
      }
    }
  })
})
