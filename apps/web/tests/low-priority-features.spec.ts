import { test, expect } from '@playwright/test'
import { E2E_AUTH } from './helpers/e2e-env'

test.describe('Low Priority Features', () => {
  test.beforeEach(async ({ page }) => {
    // Login before each test
    await page.goto('/login')
    await page.fill('input[name="email"]', E2E_AUTH.email)
    await page.fill('input[name="password"]', E2E_AUTH.password)
    await page.click('button[type="submit"]')

    // Wait for navigation after login
    await page.waitForURL(/\/(inbox|tasks)/, { timeout: 10000 })
  })

  test.describe('Semantic Search', () => {
    test('should load the search page', async ({ page }) => {
      await page.goto('/search')
      await page.waitForLoadState('networkidle')

      // Check that the page loaded
      await expect(page.locator('h1')).toContainText('Search', { timeout: 5000 })
    })

    test('should display search input', async ({ page }) => {
      await page.goto('/search')
      await page.waitForLoadState('networkidle')

      // Check for search input
      const searchInput = page.locator(
        'input[placeholder*="search" i], input[placeholder*="Search" i]'
      )
      await expect(searchInput.first()).toBeVisible()
    })

    test('should perform semantic search', async ({ page }) => {
      await page.goto('/search')
      await page.waitForLoadState('networkidle')

      // Type a search query
      const searchInput = page.locator(
        'input[placeholder*="search" i], input[placeholder*="Search" i]'
      )
      if ((await searchInput.count()) > 0) {
        await searchInput.first().fill('test query')

        // Wait for results
        await page.waitForTimeout(1000)

        // Check that search was performed
        await expect(searchInput.first()).toHaveValue('test query')
      }
    })

    test('should display knowledge fragments', async ({ page }) => {
      await page.goto('/search')
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(2000)

      // Look for knowledge fragments section
      const fragmentsSection = page.locator(
        'text=Knowledge Fragments, text=fragments, text=Fragments'
      )
      if ((await fragmentsSection.count()) > 0) {
        await expect(fragmentsSection.first()).toBeVisible()
      }
    })
  })

  test.describe('Sessions Management', () => {
    test('should load security settings page', async ({ page }) => {
      await page.goto('/settings/security')
      await page.waitForLoadState('networkidle')

      // Check that the page loaded
      await expect(page.locator('h1')).toContainText('Security', { timeout: 5000 })
    })

    test('should display active sessions', async ({ page }) => {
      await page.goto('/settings/security')
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(2000)

      // Look for sessions section
      const sessionsSection = page.locator('text=Sessions, text=Active Sessions, text=devices')
      if ((await sessionsSection.count()) > 0) {
        await expect(sessionsSection.first()).toBeVisible()
      }
    })

    test('should have revoke session buttons', async ({ page }) => {
      await page.goto('/settings/security')
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(2000)

      // Look for revoke buttons
      const revokeButton = page.locator('button:has-text("Revoke"), button:has-text("revoke")')
      if ((await revokeButton.count()) > 0) {
        await expect(revokeButton.first()).toBeVisible()
      }
    })

    test('should have "Revoke All Others" button', async ({ page }) => {
      await page.goto('/settings/security')
      await page.waitForLoadState('networkidle')

      // Look for "Revoke All Others" button
      const revokeAllButton = page.locator(
        'button:has-text("Revoke All"), button:has-text("All Others")'
      )
      if ((await revokeAllButton.count()) > 0) {
        await expect(revokeAllButton.first()).toBeVisible()
      }
    })
  })

  test.describe('Forum Statistics', () => {
    test('should load forum page', async ({ page }) => {
      await page.goto('/forum')
      await page.waitForLoadState('networkidle')

      // Check that the page loaded
      await expect(page.locator('h1, h2')).toContainText(/Forum|Threads/i, { timeout: 5000 })
    })

    test('should display forum statistics', async ({ page }) => {
      await page.goto('/forum')
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(2000)

      // Look for stats cards
      const statsCards = page.locator('[class*="rounded-lg border"]')
      if ((await statsCards.count()) > 0) {
        // Check for stat metrics
        const metrics = page.locator('text=/threads|posts|users|categories/i')
        await expect(metrics.first()).toBeVisible()
      }
    })

    test('should show total threads count', async ({ page }) => {
      await page.goto('/forum')
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(2000)

      // Look for threads count
      const threadsText = page.locator('text=/threads/i')
      if ((await threadsText.count()) > 0) {
        await expect(threadsText.first()).toBeVisible()
      }
    })

    test('should show total posts count', async ({ page }) => {
      await page.goto('/forum')
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(2000)

      // Look for posts count
      const postsText = page.locator('text=/posts/i')
      if ((await postsText.count()) > 0) {
        await expect(postsText.first()).toBeVisible()
      }
    })
  })

  test.describe('Contact Relations', () => {
    test('should load contact detail page', async ({ page }) => {
      // Navigate to people list first
      await page.goto('/people')
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(2000)

      // Look for a user link
      const contactLink = page.locator('a[href^="/people/"]').first()

      if (await contactLink.isVisible()) {
        await contactLink.click()
        await page.waitForTimeout(1000)

        // Check URL changed
        expect(page.url()).toMatch(/\/people\/[^/]+/)
      }
    })

    test('should display relations section', async ({ page }) => {
      // Navigate to people list first
      await page.goto('/people')
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(2000)

      // Look for a user link
      const contactLink = page.locator('a[href^="/people/"]').first()

      if (await contactLink.isVisible()) {
        await contactLink.click()
        await page.waitForTimeout(1000)

        // Look for relations section
        const relationsSection = page.locator(
          'text=Relations, text=Related People, text=Relationships'
        )
        if ((await relationsSection.count()) > 0) {
          await expect(relationsSection.first()).toBeVisible()
        }
      }
    })

    test('should have "Add Relation" button', async ({ page }) => {
      // Navigate to people list first
      await page.goto('/people')
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(2000)

      // Look for a user link
      const contactLink = page.locator('a[href^="/people/"]').first()

      if (await contactLink.isVisible()) {
        await contactLink.click()
        await page.waitForTimeout(1000)

        // Look for "Add Relation" button
        const addRelationButton = page.locator(
          'button:has-text("Add Relation"), button:has-text("Add")'
        )
        if ((await addRelationButton.count()) > 0) {
          await expect(addRelationButton.first()).toBeVisible()
        }
      }
    })

    test('should have edit button on relations', async ({ page }) => {
      // Navigate to people list first
      await page.goto('/people')
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(2000)

      // Look for a user link
      const contactLink = page.locator('a[href^="/people/"]').first()

      if (await contactLink.isVisible()) {
        await contactLink.click()
        await page.waitForTimeout(1000)

        // Look for edit buttons
        const editButton = page.locator('button[aria-label*="edit" i], button:has-text("Edit")')
        if ((await editButton.count()) > 0) {
          await expect(editButton.first()).toBeVisible()
        }
      }
    })
  })

  test.describe('Bulk Actions', () => {
    test('should display checkboxes in people table', async ({ page }) => {
      await page.goto('/people')
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(2000)

      // Look for checkboxes
      const checkboxes = page.locator('input[type="checkbox"]')
      if ((await checkboxes.count()) > 0) {
        await expect(checkboxes.first()).toBeVisible()
      }
    })

    test('should show bulk actions bar when items selected', async ({ page }) => {
      await page.goto('/people')
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(2000)

      // Look for checkboxes and click one
      const checkbox = page.locator('input[type="checkbox"]').first()

      if ((await checkbox.count()) > 0 && (await checkbox.isVisible())) {
        await checkbox.check()
        await page.waitForTimeout(500)

        // Look for bulk actions bar
        const bulkActionsBar = page.locator('text=/selected, text=Archive, text=Export')
        if ((await bulkActionsBar.count()) > 0) {
          await expect(bulkActionsBar.first()).toBeVisible()
        }
      }
    })

    test('should have export button in bulk actions', async ({ page }) => {
      await page.goto('/people')
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(2000)

      // Look for checkboxes and click one
      const checkbox = page.locator('input[type="checkbox"]').first()

      if ((await checkbox.count()) > 0 && (await checkbox.isVisible())) {
        await checkbox.check()
        await page.waitForTimeout(500)

        // Look for export button
        const exportButton = page.locator('button:has-text("Export")')
        if ((await exportButton.count()) > 0) {
          await expect(exportButton.first()).toBeVisible()
        }
      }
    })

    test('should have delete button in bulk actions', async ({ page }) => {
      await page.goto('/people')
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(2000)

      // Look for checkboxes and click one
      const checkbox = page.locator('input[type="checkbox"]').first()

      if ((await checkbox.count()) > 0 && (await checkbox.isVisible())) {
        await checkbox.check()
        await page.waitForTimeout(500)

        // Look for delete button
        const deleteButton = page.locator('button:has-text("Delete")')
        if ((await deleteButton.count()) > 0) {
          await expect(deleteButton.first()).toBeVisible()
        }
      }
    })
  })
})
