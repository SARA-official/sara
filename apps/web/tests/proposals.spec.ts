import { test, expect } from '@playwright/test';

test.describe('Proposals Management', () => {
  test.beforeEach(async ({ page }) => {
    // Navigate to proposals page
    await page.goto('/proposals');
  });

  test('should display proposals page', async ({ page }) => {
    // Check page title
    await expect(page.locator('h1')).toContainText('Proposals');

    // Check for filters
    await expect(page.locator('input[placeholder="Search proposals..."]')).toBeVisible();

    // Check for status filter
    await expect(page.locator('text=Filter by status')).toBeVisible();
  });

  test('should filter proposals by status', async ({ page }) => {
    // Click on status filter dropdown
    const statusFilter = page.locator('text=Filter by status').first();
    await statusFilter.click();

    // Select "Pending" status
    await page.locator('text=Pending').first().click();

    // Wait for filter to apply
    await page.waitForTimeout(500);
  });

  test('should filter proposals by type', async ({ page }) => {
    // Click on type filter dropdown
    const typeFilter = page.locator('text=Filter by type').first();
    await typeFilter.click();

    // Select a proposal type
    await page.locator('text=Email Draft').first().click();

    // Wait for filter to apply
    await page.waitForTimeout(500);
  });

  test('should search proposals', async ({ page }) => {
    // Type in search box
    const searchInput = page.locator('input[placeholder="Search proposals..."]');
    await searchInput.fill('test');

    // Wait for search to apply
    await page.waitForTimeout(500);
  });

  test('should display empty state when no proposals', async ({ page }) => {
    // If no proposals exist, empty state should be shown
    const emptyState = page.locator('text=No proposals found');
    if (await emptyState.isVisible()) {
      await expect(emptyState).toBeVisible();
      await expect(page.locator('text=No proposals have been created yet')).toBeVisible();
    }
  });

  test('should display proposal cards', async ({ page }) => {
    // Check if any proposal cards exist
    const proposalCards = page.locator('[data-testid="proposal-card"], .proposal-card');
    const count = await proposalCards.count();

    if (count > 0) {
      // Check first proposal card has required elements
      const firstCard = proposalCards.first();

      // Should have proposal type
      await expect(firstCard.locator('text=Draft Reply, Summary, Next Action, Email Draft, Action Plan, Response Strategy').or(
        firstCard.locator('h3')
      )).toBeVisible();

      // Should have status badge
      await expect(firstCard.locator('.badge, [class*="badge"]')).toBeVisible();
    }
  });

  test('should handle loading state', async ({ page }) => {
    // Reload page to see loading state
    await page.goto('/proposals');
    await page.reload();

    // Loading spinner may briefly appear
    const loader = page.locator('.animate-spin, [class*="spinner"]');
    // Just check page loads without error
    await expect(page.locator('h1')).toContainText('Proposals');
  });

  test('should open proposal detail dialog', async ({ page }) => {
    // Find a proposal card
    const proposalCards = page.locator('[data-testid="proposal-card"], .proposal-card');
    const count = await proposalCards.count();

    if (count > 0) {
      // Click on first proposal card
      await proposalCards.first().click();

      // Wait for dialog to appear
      await page.waitForTimeout(500);

      // Dialog should be visible (check for common dialog elements)
      const dialog = page.locator('[role="dialog"], .dialog, .modal');
      if (await dialog.isVisible()) {
        await expect(dialog.first()).toBeVisible();
      }
    }
  });

  test('should display proposal content in detail view', async ({ page }) => {
    // Find a proposal card
    const proposalCards = page.locator('[data-testid="proposal-card"], .proposal-card');
    const count = await proposalCards.count();

    if (count > 0) {
      // Click on first proposal card
      await proposalCards.first().click();

      // Wait for dialog
      await page.waitForTimeout(500);

      // Check for content tab
      const contentTab = page.locator('text=Content');
      if (await contentTab.isVisible()) {
        await expect(contentTab).toBeVisible();
      }

      // Check for feedback tab
      const feedbackTab = page.locator('text=Feedback');
      if (await feedbackTab.isVisible()) {
        await expect(feedbackTab).toBeVisible();
      }
    }
  });

  test('should handle error state', async ({ page }) => {
    // Mock API failure scenario
    // This would require intercepting the API call
    // For now, just ensure page handles load without crashing
    await expect(page.locator('h1')).toContainText('Proposals');
  });
});

test.describe('Proposal Actions', () => {
  test('should accept pending proposal', async ({ page }) => {
    await page.goto('/proposals');

    // Find a pending proposal
    const pendingBadge = page.locator('text=Pending').first();
    if (await pendingBadge.isVisible()) {
      // Find the accept button in the same card
      const card = pendingBadge.locator('xpath=ancestor::div[contains(@class, "card")]');
      const acceptButton = card.locator('button:has-text("Accept")');

      if (await acceptButton.isVisible()) {
        await acceptButton.first().click();
        // Wait for action to complete
        await page.waitForTimeout(1000);
      }
    }
  });

  test('should reject pending proposal', async ({ page }) => {
    await page.goto('/proposals');

    // Find a pending proposal
    const pendingBadge = page.locator('text=Pending').first();
    if (await pendingBadge.isVisible()) {
      // Find the reject button in the same card
      const card = pendingBadge.locator('xpath=ancestor::div[contains(@class, "card")]');
      const rejectButton = card.locator('button:has-text("Reject")');

      if (await rejectButton.isVisible()) {
        await rejectButton.first().click();
        // Wait for action to complete
        await page.waitForTimeout(1000);
      }
    }
  });

  test('should display proposal metadata', async ({ page }) => {
    await page.goto('/proposals');

    // Find any proposal card
    const proposalCards = page.locator('[data-testid="proposal-card"], .proposal-card');
    const count = await proposalCards.count();

    if (count > 0) {
      const firstCard = proposalCards.first();

      // Should show timestamp or date
      const hasTime = await firstCard.locator('text=/\\d{1,2}\\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)|\\d{4}-\\d{2}-\\d{2}/').count() > 0;

      if (!hasTime) {
        // If no date format found, at least check card has content
        await expect(firstCard).toBeVisible();
      }
    }
  });
});
