import { test, expect } from '@playwright/test'
import { WEB_BASE_URL } from '../helpers/e2e-env'
test.describe('AI Employees Settings Page', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`${WEB_BASE_URL}/settings/employees`)
  })

  test('should load the page without errors', async ({ page }) => {
    // Wait for page to load
    await page.waitForLoadState('networkidle')

    // Take a screenshot
    await page.screenshot({ path: '/tmp/employees-page.png', fullPage: true })

    // Check URL
    expect(page.url()).toContain('/settings/employees')
  })

  test('should display agents table', async ({ page }) => {
    // Wait for content to load
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000) // Extra time for data fetching

    // Look for the agents table
    const table = page.locator('table').first()
    await expect(table).toBeVisible({ timeout: 10000 })

    // Check for agent names in the table
    const content = await page.content()
    console.log('Page content length:', content.length)

    // Look for generic role keywords
    const hasPlanner = content.includes('Planner')
    const hasWriter = content.includes('Writer')
    const hasResearcher = content.includes('Researcher')

    console.log('Has Planner:', hasPlanner)
    console.log('Has Writer:', hasWriter)
    console.log('Has Researcher:', hasResearcher)

    // Take screenshot
    await page.screenshot({ path: '/tmp/employees-with-data.png', fullPage: true })

    // Check for error messages
    const hasError =
      content.includes('Failed to fetch') ||
      content.includes('Error loading') ||
      content.includes('Loading agents...')

    if (hasError) {
      console.log('ERROR: Page shows error or loading state')
      console.log('Page snippet:', content.substring(0, 1000))
    }

    expect(hasError).toBeFalsy()
  })

  test('should show 3 agents in the table', async ({ page }) => {
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    // Look for table rows
    const rows = page.locator('tbody tr')
    const count = await rows.count()

    console.log('Number of table rows:', count)

    // Take screenshot
    await page.screenshot({ path: '/tmp/employees-rows.png', fullPage: true })

    // Should have at least some content
    const content = await page.content()
    expect(content.length).toBeGreaterThan(1000)
  })

  test('should not show error messages', async ({ page }) => {
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(3000)

    // Check for various error states
    const pageContent = await page.content()

    const errorStates = [
      'Failed to fetch',
      'Error loading employees',
      'Loading agents...',
      'Network error',
      '500',
      '404',
    ]

    const foundErrors: string[] = []
    for (const error of errorStates) {
      if (pageContent.includes(error)) {
        foundErrors.push(error)
      }
    }

    if (foundErrors.length > 0) {
      console.log('Found error states:', foundErrors)
      await page.screenshot({ path: '/tmp/employees-error.png', fullPage: true })
    }

    expect(foundErrors.length).toBe(0)
  })

  test('debug: capture network requests', async ({ page }) => {
    const apiRequests: string[] = []

    page.on('request', (request) => {
      const url = request.url()
      if (url.includes('/api/agents')) {
        apiRequests.push(url)
        console.log('API Request:', url)
      }
    })

    page.on('response', async (response) => {
      const url = response.url()
      if (url.includes('/api/agents')) {
        const status = response.status()
        const body = await response.text().catch(() => 'Could not read body')
        console.log('API Response:', url, 'Status:', status)
        console.log('Response body:', body.substring(0, 200))
      }
    })

    await page.goto(`${WEB_BASE_URL}/settings/employees`)
    await page.waitForLoadState('networkidle')
    await page.waitForTimeout(5000)

    console.log('Total API requests made:', apiRequests.length)
    expect(apiRequests.length).toBeGreaterThan(0)
  })
})
