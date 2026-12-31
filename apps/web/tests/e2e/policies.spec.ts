import { test, expect } from '@playwright/test'
import { WEB_BASE_URL } from '../helpers/e2e-env'
test.describe('Policy Management Page', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`${WEB_BASE_URL}/settings/policies`)
  })

  test('should load the page without errors', async ({ page }) => {
    // Wait for page to load
    await page.waitForLoadState('networkidle')

    // Check URL
    expect(page.url()).toContain('/settings/policies')

    // Take a screenshot
    await page.screenshot({ path: '/tmp/policies-page.png', fullPage: true })
  })

  test('should display policies in table', async ({ page }) => {
    // Wait for content to load
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    // Look for the policies table
    const table = page.locator('table').first()
    await expect(table).toBeVisible({ timeout: 10000 })

    // Check for policy names in the content
    const content = await page.content()
    console.log('Page content length:', content.length)

    // Look for default policies
    const hasReadOnly = content.includes('Read-Only Researcher')
    const hasFullAccess = content.includes('Full Access Administrator')
    const hasCommunicator = content.includes('Communicator')
    const hasProjectManager = content.includes('Project Manager')

    console.log('Has Read-Only Researcher:', hasReadOnly)
    console.log('Has Full Access Administrator:', hasFullAccess)
    console.log('Has Communicator:', hasCommunicator)
    console.log('Has Project Manager:', hasProjectManager)

    // Take screenshot
    await page.screenshot({ path: '/tmp/policies-with-data.png', fullPage: true })

    // Check for error messages
    const hasError = content.includes('Error loading') || content.includes('Failed to fetch')

    if (hasError) {
      console.log('ERROR: Page shows error or loading state')
      console.log('Page snippet:', content.substring(0, 1000))
    }

    expect(hasError).toBeFalsy()
  })

  test('should show 4 default policies', async ({ page }) => {
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    // Look for table rows
    const rows = page.locator('tbody tr')
    const count = await rows.count()

    console.log('Number of table rows:', count)

    // Take screenshot
    await page.screenshot({ path: '/tmp/policies-rows.png', fullPage: true })

    // Should have 4 policies
    expect(count).toBe(4)
  })

  test('should not show error messages', async ({ page }) => {
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    // Check for actual error messages (not string occurrences in code)
    const pageContent = await page.content()

    // Look for visible error text, not status codes in JS
    const hasFetchError = pageContent.includes('Failed to fetch policies')
    const hasLoadingError = pageContent.includes('Error loading policies')
    const hasNetworkError = pageContent.includes('Network error')

    const hasErrors = hasFetchError || hasLoadingError || hasNetworkError

    if (hasErrors) {
      console.log('ERROR: Page shows error state')
      await page.screenshot({ path: '/tmp/policies-error.png', fullPage: true })
    }

    expect(hasErrors).toBeFalsy()
  })

  test('debug: capture network requests', async ({ page }) => {
    const apiRequests: string[] = []

    page.on('request', (request) => {
      const url = request.url()
      if (url.includes('/api/policies')) {
        apiRequests.push(url)
        console.log('API Request:', url)
      }
    })

    page.on('response', async (response) => {
      const url = response.url()
      if (url.includes('/api/policies')) {
        const status = response.status()
        const body = await response.text().catch(() => 'Could not read body')
        console.log('API Response:', url, 'Status:', status)
        console.log('Response body:', body.substring(0, 200))
      }
    })

    await page.goto(`${WEB_BASE_URL}/settings/policies`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(5000)

    console.log('Total API requests made:', apiRequests.length)
    expect(apiRequests.length).toBeGreaterThan(0)
  })

  test('should show policy in agent create dialog', async ({ page }) => {
    // Go to employees page
    await page.goto(`${WEB_BASE_URL}/settings/employees`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(2000)

    // Click Create button
    const createButton = page.locator('button:has-text("Create New Agent")').first()
    await createButton.click()
    await page.waitForTimeout(1000)

    // Check for policy dropdown
    const content = await page.content()
    const hasPolicyField = content.includes('Policy') || content.includes('policy')

    console.log('Has Policy field:', hasPolicyField)

    // Take screenshot
    await page.screenshot({ path: '/tmp/agent-create-with-policy.png', fullPage: true })

    expect(hasPolicyField).toBeTruthy()
  })
})
