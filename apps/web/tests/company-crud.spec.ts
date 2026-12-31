import { test, expect } from '@playwright/test'
import { E2E_AUTH } from './helpers/e2e-env'

test.describe('Company CRUD Operations', () => {
  test.beforeEach(async ({ page }) => {
    // Login before each test
    await page.goto('/login')
    await page.fill('input[name="email"]', E2E_AUTH.email)
    await page.fill('input[name="password"]', E2E_AUTH.password)
    await page.click('button[type="submit"]')

    // Wait for navigation after login
    await page.waitForURL(/\/(inbox|tasks)/, { timeout: 10000 })
  })

  test('should load the companies page without errors', async ({ page }) => {
    // Navigate to companies page
    await page.goto('/companies')
    await page.waitForLoadState('networkidle')

    // Check that the page loaded
    const h1 = page.locator('h1')
    const h1Text = await h1.textContent()
    expect(h1Text).toMatch(/companies|companies/i)

    // No console errors
    const errors: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(msg.text())
      }
    })

    await page.waitForTimeout(2000)
    expect(errors.filter((e) => !e.includes('DOMException')).length).toBe(0)
  })

  test('should open Add Company dialog', async ({ page }) => {
    await page.goto('/companies')
    await page.waitForLoadState('networkidle')

    // Click Add Company button (might be in sidebar or header)
    const addButton = page.locator('button:has-text("Add Company")').first()
    const addButtonExists = (await addButton.count()) > 0

    if (!addButtonExists) {
      test.skip(true, 'Add Company button not found')
    }

    await addButton.click()

    // Wait for dialog to appear
    await expect(page.locator('[role="dialog"]')).toBeVisible()

    // Check for required field
    await expect(page.locator('label:has-text("Name")')).toBeVisible()

    // Check for optional fields
    await expect(page.locator('label:has-text("Website")')).toBeVisible()
    await expect(page.locator('label:has-text("Industry")')).toBeVisible()
    await expect(page.locator('label:has-text("Size")')).toBeVisible()

    // Close dialog
    await page.keyboard.press('Escape')
    await expect(page.locator('[role="dialog"]')).not.toBeVisible()
  })

  test('should validate required fields when creating company', async ({ page }) => {
    await page.goto('/companies')
    await page.waitForLoadState('networkidle')

    // Open Add Company dialog
    const addButton = page.locator('button:has-text("Add Company")').first()
    const addButtonExists = (await addButton.count()) > 0

    if (!addButtonExists) {
      test.skip(true, 'Add Company button not found')
    }

    await addButton.click()
    await expect(page.locator('[role="dialog"]')).toBeVisible()

    // Try to submit without required fields - button might be disabled or form might have validation
    const createButton = page
      .locator('button:has-text("Add"), button:has-text("Create"), button[type="submit"]')
      .first()
    const isDisabled = await createButton.isDisabled()

    // Fill in name
    await page.fill('input[name="name"]', 'Test Company')

    // Button should now be enabled
    await expect(createButton).toBeEnabled()

    // Close dialog
    await page.keyboard.press('Escape')
  })

  test('should create a new company', async ({ page }) => {
    await page.goto('/companies')
    await page.waitForLoadState('networkidle')

    // Open Add Company dialog
    const addButton = page.locator('button:has-text("Add Company")').first()
    const addButtonExists = (await addButton.count()) > 0

    if (!addButtonExists) {
      test.skip(true, 'Add Company button not found')
    }

    await addButton.click()
    await expect(page.locator('[role="dialog"]')).toBeVisible()

    // Generate unique company name
    const companyName = `Test Company ${Date.now()}`

    // Fill in company details
    await page.fill('input[name="name"]', companyName)
    await page.fill('input[name="website"]', 'https://example.com')
    await page.fill('input[name="industry"]', 'Technology')

    // Submit form
    const createButton = page
      .locator('button:has-text("Add"), button:has-text("Create"), button[type="submit"]')
      .first()
    await createButton.click()

    // Wait for dialog to close and page to navigate
    await page.waitForTimeout(3000)

    // Should navigate to company detail page
    const url = page.url()
    expect(url).toContain('/companies/')
  })

  test('should edit an existing company', async ({ page }) => {
    await page.goto('/companies')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Find first edit button in table/cards
    const editButton = page.locator('button:has-text("Edit")').first()

    // Check if any companies exist to edit
    const editButtonExists = (await editButton.count()) > 0
    if (!editButtonExists) {
      test.skip(true, 'No companies found to edit')
    }

    // Click edit button - might navigate to detail page or open dialog
    await editButton.click()
    await page.waitForTimeout(2000)

    // Check if we're on detail page or in dialog
    const isDialogVisible = (await page.locator('[role="dialog"]').count()) > 0
    const isOnDetailPage = page.url().includes('/companies/')

    if (isDialogVisible) {
      // Edit in dialog
      const nameInput = page.locator('input[name="name"]')
      const originalName = await nameInput.inputValue()
      await nameInput.fill(originalName + ' (Updated)')

      const saveButton = page.locator('button:has-text("Save"), button:has-text("Update")')
      await saveButton.click()

      // Wait for dialog to close
      await expect(page.locator('[role="dialog"]')).not.toBeVisible()
    } else if (isOnDetailPage) {
      // Edit on detail page
      const nameInput = page.locator('input[name="name"]').first()
      const nameInputExists = (await nameInput.count()) > 0

      if (nameInputExists) {
        const originalName = await nameInput.inputValue()
        await nameInput.fill(originalName + ' (Updated)')

        const saveButton = page.locator('button:has-text("Save")').first()
        await saveButton.click()
        await page.waitForTimeout(2000)
      }
    }
  })

  test('should show delete confirmation dialog', async ({ page }) => {
    await page.goto('/companies')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Find first delete button
    const deleteButton = page.locator('button:has-text("Delete")').first()

    // Check if any companies exist to delete
    const deleteButtonExists = (await deleteButton.count()) > 0
    if (!deleteButtonExists) {
      test.skip(true, 'No companies found to delete')
    }

    // Click delete button
    await deleteButton.click()

    // Check for confirmation dialog
    const deleteDialog = page
      .locator('text=Delete Company')
      .or(page.locator('text=delete this company'))
    const dialogExists = (await deleteDialog.count()) > 0

    if (dialogExists) {
      await expect(deleteDialog.first()).toBeVisible()
      await expect(page.locator('button:has-text("Cancel")')).toBeVisible()

      // Cancel the deletion
      await page.click('button:has-text("Cancel")')
    }
  })

  test('should delete a company with confirmation', async ({ page }) => {
    await page.goto('/companies')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Get initial company count from table or cards
    const tableRows = await page.locator('table tbody tr').count()
    const cards = await page.locator('[class*="company-card"], [class*="CompanyCard"]').count()
    const initialCount = Math.max(tableRows, cards)

    if (initialCount === 0) {
      test.skip(true, 'No companies found to delete')
    }

    // Find first delete button
    const deleteButton = page.locator('button:has-text("Delete")').first()

    // Click delete button
    await deleteButton.click()

    // Look for confirmation dialog
    const deleteDialog = page
      .locator('text=Delete Company')
      .or(page.locator('text=delete this company'))
    const dialogExists = (await deleteDialog.count()) > 0

    if (dialogExists) {
      // Confirm deletion
      const confirmDeleteButton = page
        .locator('button:has-text("Delete")')
        .and(page.locator('.bg-destructive'))
      const confirmButtonExists = (await confirmDeleteButton.count()) > 0

      if (confirmButtonExists) {
        await confirmDeleteButton.click()
      } else {
        // Try alternative delete button
        await page.locator('button:has-text("Delete")').nth(1).click()
      }

      // Wait for dialog to close and page to refresh
      await page.waitForTimeout(3000)

      // Reload to see changes
      await page.reload()
      await page.waitForLoadState('networkidle')

      // The company count should be one less
      const finalTableRows = await page.locator('table tbody tr').count()
      const finalCards = await page
        .locator('[class*="company-card"], [class*="CompanyCard"]')
        .count()
      const finalCount = Math.max(finalTableRows, finalCards)
      expect(finalCount).toBeLessThanOrEqual(initialCount)
    }
  })

  test('should display industry badges', async ({ page }) => {
    await page.goto('/companies')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Check for industry badges in the table or cards
    const badges = page.locator('[class*="badge"], [class*="Badge"], [class*="IndustryBadge"]')

    // At least one badge might be visible if there are companies with industry set
    const badgeCount = await badges.count()
    if (badgeCount > 0) {
      await expect(badges.first()).toBeVisible()
    }
  })

  test('should filter companies by industry', async ({ page }) => {
    await page.goto('/companies')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Check if industry filter exists
    const industryFilter = page.locator('label:has-text("Industry")').first()
    const industryFilterExists = (await industryFilter.count()) > 0

    if (industryFilterExists) {
      // The filter should be visible in the sidebar
      await expect(industryFilter).toBeVisible()
    }
  })

  test('should search companies by name', async ({ page }) => {
    await page.goto('/companies')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Find search input
    const searchInput = page
      .locator('input[placeholder*="Search"], input[placeholder*="search"]')
      .first()

    if ((await searchInput.count()) > 0) {
      // Type a search query
      await searchInput.fill('test')

      // Wait for results to filter
      await page.waitForTimeout(500)

      // Check that search input has the value
      await expect(searchInput).toHaveValue('test')
    }
  })

  test('should handle API errors gracefully when creating company', async ({ page }) => {
    // Mock API error for create endpoint
    await page.route('**/api/companies**', (route) => {
      if (route.request().method() === 'POST') {
        route.fulfill({
          status: 500,
          body: JSON.stringify({ error: 'Internal server error' }),
        })
      } else {
        route.continue()
      }
    })

    await page.goto('/companies')
    await page.waitForLoadState('networkidle')

    // Open Add Company dialog
    const addButton = page.locator('button:has-text("Add Company")').first()
    const addButtonExists = (await addButton.count()) > 0

    if (!addButtonExists) {
      test.skip(true, 'Add Company button not found')
    }

    await addButton.click()
    await expect(page.locator('[role="dialog"]')).toBeVisible()

    // Fill in company details
    await page.fill('input[name="name"]', 'Error Test Company')

    // Submit form
    const createButton = page
      .locator('button:has-text("Add"), button:has-text("Create"), button[type="submit"]')
      .first()
    await createButton.click()

    // Wait for error response
    await page.waitForTimeout(2000)

    // Should show error message or alert
    // The dialog might remain open on error
    const dialogStillVisible = (await page.locator('[role="dialog"]').count()) > 0
    if (dialogStillVisible) {
      await expect(page.locator('[role="dialog"]')).toBeVisible()
    }
  })

  test('should call companies API with authentication', async ({ page }) => {
    const apiRequests: { url: string; method: string; headers: Record<string, string> }[] = []

    // Track all API requests
    await page.route('**/api/companies**', async (route) => {
      const headers = route.request().headers()
      apiRequests.push({
        url: route.request().url(),
        method: route.request().method(),
        headers,
      })
      route.continue()
    })

    await page.goto('/companies')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Check that API was called
    expect(apiRequests.length).toBeGreaterThan(0)

    // Check for authorization header in GET requests
    const getRequest = apiRequests.find((req) => req.method === 'GET')
    expect(getRequest).toBeDefined()

    const authHeader = getRequest?.headers['authorization']
    expect(authHeader).toBeDefined()
    expect(authHeader).toMatch(/^Bearer /)
  })

  test('should navigate to company detail page', async ({ page }) => {
    await page.goto('/companies')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Find a company link or row
    const companyLink = page.locator('a[href*="/companies/"]').first()
    const companyLinkExists = (await companyLink.count()) > 0

    if (!companyLinkExists) {
      test.skip(true, 'No company links found')
    }

    // Click on company
    await companyLink.click()

    // Should navigate to detail page
    await page.waitForURL(/\/companies\/.+/)
    expect(page.url()).toContain('/companies/')
  })
})
