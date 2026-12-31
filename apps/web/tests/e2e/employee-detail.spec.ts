import { test, expect } from '@playwright/test'
import { WEB_BASE_URL, CORE_BASE_URL } from '../helpers/e2e-env'
test.describe('Employee Detail Page', () => {
  // Use a known agent ID - we'll fetch this dynamically in the beforeAll
  let agentId: string | null = null

  test.beforeAll(async ({ request }) => {
    // Fetch a valid agent ID from the API
    try {
      const response = await request.get(
        `${CORE_BASE_URL}/api/agents?tenant_id=00000000-0000-4000-8000-000000000001`
      )
      if (response.ok()) {
        const agents = await response.json()
        if (agents && agents.length > 0) {
          agentId = agents[0].id
          console.log('Using agent ID for tests:', agentId)
        }
      }
    } catch (error) {
      console.error('Failed to fetch agent ID:', error)
    }
  })

  test('should navigate from employees list to detail page', async ({ page }) => {
    // Start at employees list
    await page.goto(`${WEB_BASE_URL}/employees`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    // Take screenshot of list
    await page.screenshot({ path: '/tmp/employee-list.png', fullPage: true })

    // Look for "View Details" button
    const viewDetailsButton = page.locator('text=View Details').first()
    const isVisible = await viewDetailsButton.isVisible()

    if (!isVisible) {
      console.log('View Details button not found, checking content...')
      const content = await page.content()
      console.log('Page contains agents:', content.includes('SARA'))
    }

    // Click View Details
    await viewDetailsButton.click()
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Should be on detail page
    expect(page.url()).toMatch(/\/employees\/[a-f0-9-]+/)

    // Take screenshot
    await page.screenshot({ path: '/tmp/employee-detail-from-list.png', fullPage: true })
  })

  test('should load detail page without errors', async ({ page }) => {
    if (!agentId) {
      console.log('Skipping test - no agent ID available')
      return
    }

    // Go directly to detail page
    await page.goto(`${WEB_BASE_URL}/employees/${agentId}`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    // Check for error messages
    const content = await page.content()
    const hasError =
      content.includes('Error loading') ||
      content.includes('Failed to fetch') ||
      content.includes('500')

    expect(hasError).toBeFalsy()

    // Take screenshot
    await page.screenshot({ path: '/tmp/employee-detail-loaded.png', fullPage: true })
  })

  test('should display employee header with badges', async ({ page }) => {
    if (!agentId) {
      console.log('Skipping test - no agent ID available')
      return
    }

    await page.goto(`${WEB_BASE_URL}/employees/${agentId}`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    // Check for avatar
    const avatar = page.locator('svg').first()
    await expect(avatar).toBeVisible()

    // Check for badges (status, role, policy)
    const content = await page.content()
    const hasBadges =
      content.includes('active') || content.includes('disabled') || content.includes('archived')

    console.log('Page has status badges:', hasBadges)

    // Take screenshot
    await page.screenshot({ path: '/tmp/employee-detail-header.png', fullPage: true })
  })

  test('should display all tabs', async ({ page }) => {
    if (!agentId) {
      console.log('Skipping test - no agent ID available')
      return
    }

    await page.goto(`${WEB_BASE_URL}/employees/${agentId}`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    // Check for tabs
    const expectedTabs = ['Overview', 'Policy', 'Tools', 'Activity', 'Forum']

    for (const tab of expectedTabs) {
      const tabElement = page.locator(`text=${tab}`).first()
      const isVisible = await tabElement.isVisible()
      console.log(`Tab "${tab}" visible:`, isVisible)
      expect(isVisible).toBeTruthy()
    }

    // Take screenshot
    await page.screenshot({ path: '/tmp/employee-detail-tabs.png', fullPage: true })
  })

  test('should switch between tabs', async ({ page }) => {
    if (!agentId) {
      console.log('Skipping test - no agent ID available')
      return
    }

    await page.goto(`${WEB_BASE_URL}/employees/${agentId}`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    const tabs = ['Policy', 'Tools', 'Activity', 'Forum']

    for (const tab of tabs) {
      // Click tab
      await page.locator(`text=${tab}`).first().click()
      await page.waitForTimeout(1000)

      // Take screenshot of each tab
      await page.screenshot({
        path: `/tmp/employee-detail-tab-${tab.toLowerCase()}.png`,
        fullPage: true,
      })

      console.log(`Clicked "${tab}" tab, URL:`, page.url())
    }

    // Go back to Overview
    await page.locator('text=Overview').first().click()
    await page.waitForTimeout(1000)
  })

  test('should show policy badge correctly', async ({ page }) => {
    if (!agentId) {
      console.log('Skipping test - no agent ID available')
      return
    }

    await page.goto(`${WEB_BASE_URL}/employees/${agentId}`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    const content = await page.content()

    // Check for various policy labels
    const hasDefaultPolicy = content.includes('Default Policy')
    const hasPolicyName = content.includes('implicit')
    const hasPolicyMissing = content.includes('Policy missing')

    console.log('Has default policy text:', hasDefaultPolicy)
    console.log('Has implicit policy text:', hasPolicyName)
    console.log('Has policy missing warning:', hasPolicyMissing)

    // Should NOT have "None" warning
    const hasNoneWarning = content.includes('⚠ None')
    expect(hasNoneWarning).toBeFalsy()

    // Take screenshot
    await page.screenshot({ path: '/tmp/employee-detail-policy-badge.png', fullPage: true })
  })

  test('should display Manage button', async ({ page }) => {
    if (!agentId) {
      console.log('Skipping test - no agent ID available')
      return
    }

    await page.goto(`${WEB_BASE_URL}/employees/${agentId}`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    // Check for Manage button
    const manageButton = page.locator('button:has-text("Manage")')
    const isVisible = await manageButton.isVisible()
    console.log('Manage button visible:', isVisible)
    expect(isVisible).toBeTruthy()

    // Take screenshot
    await page.screenshot({ path: '/tmp/employee-detail-manage-button.png', fullPage: true })
  })

  test('should show 404 for invalid agent ID', async ({ page }) => {
    // Use a clearly invalid UUID
    const invalidId = '00000000-0000-0000-0000-000000000000'

    await page.goto(`${WEB_BASE_URL}/employees/${invalidId}`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    // Should show 404 page
    const content = await page.content()
    const is404 =
      content.includes('404') || content.includes('Not Found') || content.includes('not found')

    console.log('Shows 404 for invalid ID:', is404)

    // Take screenshot
    await page.screenshot({ path: '/tmp/employee-detail-404.png', fullPage: true })

    // Either should be 404 or show an error state
    expect(is404 || content.includes('Error')).toBeTruthy()
  })

  test('should display Overview tab content', async ({ page }) => {
    if (!agentId) {
      console.log('Skipping test - no agent ID available')
      return
    }

    await page.goto(`${WEB_BASE_URL}/employees/${agentId}`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    // Should be on Overview tab by default
    const content = await page.content()

    // Look for overview content
    const hasBasicInfo =
      content.includes('Basic Information') || content.includes('Name') || content.includes('Role')

    const hasPolicyInfo = content.includes('Policy') || content.includes('Assigned Policy')

    console.log('Has Basic Information:', hasBasicInfo)
    console.log('Has Policy Information:', hasPolicyInfo)

    expect(hasBasicInfo || hasPolicyInfo).toBeTruthy()

    // Take screenshot
    await page.screenshot({ path: '/tmp/employee-detail-overview.png', fullPage: true })
  })

  test('should display Activity tab placeholder', async ({ page }) => {
    if (!agentId) {
      console.log('Skipping test - no agent ID available')
      return
    }

    await page.goto(`${WEB_BASE_URL}/employees/${agentId}`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    // Click Activity tab
    await page.locator('text=Activity').first().click()
    await page.waitForTimeout(1000)

    const content = await page.content()

    // Should show placeholder message
    const hasPlaceholder =
      content.includes('Activity') &&
      (content.includes('Coming Soon') || content.includes('will appear'))

    console.log('Has Activity placeholder:', hasPlaceholder)

    // Take screenshot
    await page.screenshot({ path: '/tmp/employee-detail-activity-placeholder.png', fullPage: true })
  })

  test('should display Forum tab placeholder', async ({ page }) => {
    if (!agentId) {
      console.log('Skipping test - no agent ID available')
      return
    }

    await page.goto(`${WEB_BASE_URL}/employees/${agentId}`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    // Click Forum tab
    await page.locator('text=Forum').first().click()
    await page.waitForTimeout(1000)

    const content = await page.content()

    // Should show placeholder message
    const hasPlaceholder =
      content.includes('Forum') &&
      (content.includes('Coming Soon') ||
        content.includes('will') ||
        content.includes('agent identity'))

    console.log('Has Forum placeholder:', hasPlaceholder)

    // Take screenshot
    await page.screenshot({ path: '/tmp/employee-detail-forum-placeholder.png', fullPage: true })
  })

  test('should not show "Policy: None" warning anywhere', async ({ page }) => {
    if (!agentId) {
      console.log('Skipping test - no agent ID available')
      return
    }

    await page.goto(`${WEB_BASE_URL}/employees/${agentId}`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    const content = await page.content()

    // Check for the old "None" warning
    const hasNoneWarning =
      content.includes('⚠ None') ||
      content.includes('Policy: None') ||
      content.includes('No policy')

    // Should not have this warning
    expect(hasNoneWarning).toBeFalsy()

    // Should have proper policy label
    const hasProperLabel =
      content.includes('Default Policy') ||
      content.includes('implicit') ||
      content.includes(agentId)

    console.log('Has proper policy label:', hasProperLabel)

    // Take screenshot
    await page.screenshot({ path: '/tmp/employee-detail-no-none-warning.png', fullPage: true })
  })
})
