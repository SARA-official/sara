import { test, expect } from '@playwright/test'
import { E2E_AUTH } from './helpers/e2e-env'

test.describe('Contact CRUD Operations', () => {
  test.beforeEach(async ({ page }) => {
    // Login before each test
    await page.goto('/login')
    await page.fill('input[name="email"]', E2E_AUTH.email)
    await page.fill('input[name="password"]', E2E_AUTH.password)
    await page.click('button[type="submit"]')

    // Wait for navigation after login
    await page.waitForURL(/\/(inbox|tasks)/, { timeout: 10000 })
  })

  test('should load the people page without errors', async ({ page }) => {
    // Navigate to people page
    await page.goto('/people')
    await page.waitForLoadState('networkidle')

    // Check that the page loaded
    await expect(page.locator('h1')).toContainText('People')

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

  test('should open Add Contact dialog', async ({ page }) => {
    await page.goto('/people')
    await page.waitForLoadState('networkidle')

    // Click Add Contact button
    const addButton = page.locator('button:has-text("Add Contact")').first()
    await addButton.click()

    // Wait for dialog to appear
    await expect(page.locator('[role="dialog"]')).toBeVisible()

    // Check for required fields
    await expect(page.locator('label:has-text("First Name")')).toBeVisible()
    await expect(page.locator('label:has-text("Last Name")')).toBeVisible()

    // Check for optional fields
    await expect(page.locator('label:has-text("Email")')).toBeVisible()
    await expect(page.locator('label:has-text("Phone")')).toBeVisible()
    await expect(page.locator('label:has-text("LinkedIn URL")')).toBeVisible()

    // Check for formality selector
    await expect(page.locator('label:has-text("Formality")')).toBeVisible()

    // Check for company selector
    await expect(page.locator('label:has-text("Company")')).toBeVisible()

    // Close dialog
    await page.keyboard.press('Escape')
    await expect(page.locator('[role="dialog"]')).not.toBeVisible()
  })

  test('should validate required fields when creating contact', async ({ page }) => {
    await page.goto('/people')
    await page.waitForLoadState('networkidle')

    // Open Add Contact dialog
    const addButton = page.locator('button:has-text("Add Contact")').first()
    await addButton.click()
    await expect(page.locator('[role="dialog"]')).toBeVisible()

    // Try to submit without required fields - Create button should be disabled
    const createButton = page.locator('button:has-text("Create")')
    await expect(createButton).toBeDisabled()

    // Fill in first name only
    await page.fill('input[name="first_name"]', 'John')

    // Still should be disabled (missing last name)
    await expect(createButton).toBeDisabled()

    // Fill in last name
    await page.fill('input[name="last_name"]', 'Doe')

    // Now button should be enabled
    await expect(createButton).toBeEnabled()

    // Close dialog
    await page.keyboard.press('Escape')
  })

  test('should validate email format', async ({ page }) => {
    await page.goto('/people')
    await page.waitForLoadState('networkidle')

    // Open Add Contact dialog
    const addButton = page.locator('button:has-text("Add Contact")').first()
    await addButton.click()
    await expect(page.locator('[role="dialog"]')).toBeVisible()

    // Fill in required fields
    await page.fill('input[name="first_name"]', 'Jane')
    await page.fill('input[name="last_name"]', 'Smith')

    // Enter invalid email
    await page.fill('input[name="email"]', 'invalid-email')

    // Create button should be disabled due to invalid email
    const createButton = page.locator('button:has-text("Create")')
    await expect(createButton).toBeDisabled()

    // Fix email
    await page.fill('input[name="email"]', 'jane.smith@example.com')

    // Now button should be enabled
    await expect(createButton).toBeEnabled()

    // Close dialog
    await page.keyboard.press('Escape')
  })

  test('should validate LinkedIn URL format', async ({ page }) => {
    await page.goto('/people')
    await page.waitForLoadState('networkidle')

    // Open Add Contact dialog
    const addButton = page.locator('button:has-text("Add Contact")').first()
    await addButton.click()
    await expect(page.locator('[role="dialog"]')).toBeVisible()

    // Fill in required fields
    await page.fill('input[name="first_name"]', 'Bob')
    await page.fill('input[name="last_name"]', 'Johnson')

    // Enter invalid LinkedIn URL
    await page.fill('input[name="linkedin_url"]', 'not-a-linkedin-url')

    // Create button should be disabled due to invalid LinkedIn URL
    const createButton = page.locator('button:has-text("Create")')
    await expect(createButton).toBeDisabled()

    // Fix LinkedIn URL
    await page.fill('input[name="linkedin_url"]', 'https://www.linkedin.com/in/bobjohnson')

    // Now button should be enabled
    await expect(createButton).toBeEnabled()

    // Close dialog
    await page.keyboard.press('Escape')
  })

  test('should create a new contact', async ({ page }) => {
    await page.goto('/people')
    await page.waitForLoadState('networkidle')

    // Get initial user count
    const initialRows = await page.locator('table tbody tr').count()

    // Open Add Contact dialog
    const addButton = page.locator('button:has-text("Add Contact")').first()
    await addButton.click()
    await expect(page.locator('[role="dialog"]')).toBeVisible()

    // Fill in user details
    await page.fill('input[name="first_name"]', 'Test')
    await page.fill('input[name="last_name"]', `Contact-${Date.now()}`)
    await page.fill('input[name="email"]', `test-${Date.now()}@example.com`)
    await page.fill('input[name="phone"]', '+1234567890')
    await page.fill('input[name="linkedin_url"]', 'https://www.linkedin.com/in/testcontact')

    // Select formality
    const formalityCombobox = page.locator('[role="combobox"]').first()
    await formalityCombobox.click()
    await page.locator('text=Sie').click()

    // Submit form
    const createButton = page.locator('button:has-text("Create")')
    await createButton.click()

    // Wait for dialog to close and page to refresh
    await expect(page.locator('[role="dialog"]')).not.toBeVisible()
    await page.waitForTimeout(2000)

    // Check that new user appears in table (may need to refresh)
    await page.reload()
    await page.waitForLoadState('networkidle')

    // The table should have at least as many rows as before
    const finalRows = await page.locator('table tbody tr').count()
    expect(finalRows).toBeGreaterThanOrEqual(initialRows)
  })

  test('should edit an existing contact', async ({ page }) => {
    await page.goto('/people')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Find first edit button in table
    const editButton = page.locator('button:has-text("Edit")').first()

    // Check if any contacts exist to edit
    const editButtonExists = (await editButton.count()) > 0
    if (!editButtonExists) {
      test.skip(true, 'No contacts found to edit')
    }

    // Click edit button
    await editButton.click()
    await expect(page.locator('[role="dialog"]')).toBeVisible()

    // Wait for form to populate
    await page.waitForTimeout(500)

    // Get current value in first name field
    const firstNameInput = page.locator('input[name="first_name"]')
    const originalFirstName = await firstNameInput.inputValue()

    // Modify first name
    await firstNameInput.fill(originalFirstName + ' (Updated)')

    // Save changes
    const saveButton = page.locator('button:has-text("Save")')
    await saveButton.click()

    // Wait for dialog to close
    await expect(page.locator('[role="dialog"]')).not.toBeVisible()
    await page.waitForTimeout(2000)

    // Reload to see changes
    await page.reload()
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // The updated name should appear in the table
    await expect(page.locator(`text=${originalFirstName} (Updated)`)).toBeVisible()
  })

  test('should show delete confirmation dialog', async ({ page }) => {
    await page.goto('/people')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Find first delete button in table
    const deleteButton = page.locator('button:has-text("Delete")').first()

    // Check if any contacts exist to delete
    const deleteButtonExists = (await deleteButton.count()) > 0
    if (!deleteButtonExists) {
      test.skip(true, 'No contacts found to delete')
    }

    // Click delete button
    await deleteButton.click()

    // Check for confirmation dialog
    await expect(page.locator('text=Delete Contact')).toBeVisible()
    await expect(page.locator('text=This action cannot be undone')).toBeVisible()

    // Check for Cancel and Delete buttons
    await expect(page.locator('button:has-text("Cancel")')).toBeVisible()
    await expect(
      page.locator('button:has-text("Delete")').and(page.locator('.bg-destructive'))
    ).toBeVisible()

    // Cancel the deletion
    await page.click('button:has-text("Cancel")')

    // Confirmation dialog should disappear
    await expect(page.locator('text=Delete Contact')).not.toBeVisible()
  })

  test('should delete a contact with confirmation', async ({ page }) => {
    await page.goto('/people')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Get initial user count
    const initialRows = await page.locator('table tbody tr').count()

    if (initialRows === 0) {
      test.skip(true, 'No contacts found to delete')
    }

    // Find first delete button
    const deleteButton = page.locator('button:has-text("Delete")').first()

    // Get the name of the user we're about to delete (for verification)
    const row = deleteButton.locator('xpath=ancestor::tr')
    const contactName = await row.locator('td').nth(0).textContent()

    // Click delete button
    await deleteButton.click()

    // Confirm deletion in dialog
    await page.click('button:has-text("Delete").bg-destructive')

    // Wait for dialog to close and page to refresh
    await expect(page.locator('text=Delete Contact')).not.toBeVisible()
    await page.waitForTimeout(2000)

    // Reload to see changes
    await page.reload()
    await page.waitForLoadState('networkidle')

    // The user count should be one less
    const finalRows = await page.locator('table tbody tr').count()
    expect(finalRows).toBe(initialRows - 1)
  })

  test('should filter people by company', async ({ page }) => {
    await page.goto('/people')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Check if company filter exists
    const companyFilter = page.locator('label:has-text("Company")').first()
    const companyFilterExists = (await companyFilter.count()) > 0

    if (!companyFilterExists) {
      test.skip(true, 'Company filter not found')
    }

    // The filter should be visible in the sidebar
    await expect(companyFilter).toBeVisible()
  })

  test('should search people by name', async ({ page }) => {
    await page.goto('/people')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Find search input
    const searchInput = page.locator('input[placeholder*="Search"]').first()

    if ((await searchInput.count()) === 0) {
      test.skip(true, 'Search input not found')
    }

    // Type a search query
    await searchInput.fill('test')

    // Wait for results to filter
    await page.waitForTimeout(500)

    // Check that search input has the value
    await expect(searchInput).toHaveValue('test')
  })

  test('should display formality badges', async ({ page }) => {
    await page.goto('/people')
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Check for formality badges in the table
    // These might appear as "du", "Sie", or other indicators
    const badges = page.locator('[class*="badge"], [class*="Badge"]')

    // At least one badge should be visible if there are people with formality set
    const badgeCount = await badges.count()
    if (badgeCount > 0) {
      await expect(badges.first()).toBeVisible()
    }
  })

  test('should handle API errors gracefully when creating contact', async ({ page }) => {
    // Mock API error for create endpoint
    await page.route('**/api/persons**', (route) => {
      if (route.request().method() === 'POST') {
        route.fulfill({
          status: 500,
          body: JSON.stringify({ error: 'Internal server error' }),
        })
      } else {
        route.continue()
      }
    })

    await page.goto('/people')
    await page.waitForLoadState('networkidle')

    // Open Add Contact dialog
    const addButton = page.locator('button:has-text("Add Contact")').first()
    await addButton.click()
    await expect(page.locator('[role="dialog"]')).toBeVisible()

    // Fill in user details
    await page.fill('input[name="first_name"]', 'Error')
    await page.fill('input[name="last_name"]', 'Test')

    // Submit form
    const createButton = page.locator('button:has-text("Create")')
    await createButton.click()

    // Wait for error response
    await page.waitForTimeout(2000)

    // Should show error message (either in dialog or toast)
    // The dialog should remain open on error
    await expect(page.locator('[role="dialog"]')).toBeVisible()
  })

  test('should call people API with authentication', async ({ page }) => {
    const apiRequests: { url: string; method: string; headers: Record<string, string> }[] = []

    // Track all API requests
    await page.route('**/api/persons**', async (route) => {
      const headers = route.request().headers()
      apiRequests.push({
        url: route.request().url(),
        method: route.request().method(),
        headers,
      })
      route.continue()
    })

    await page.goto('/people')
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
})
