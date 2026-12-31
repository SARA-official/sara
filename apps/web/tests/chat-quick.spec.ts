import { test, expect } from '@playwright/test'
import { E2E_AUTH, WEB_BASE_URL } from './helpers/e2e-env'

test.describe('Chat Quick Verification', () => {
  test.use({ viewport: { width: 375, height: 812 } })

  test('Verify chat page loads without console errors', async ({ page }) => {
    const baseUrl = WEB_BASE_URL

    // Listen for console errors
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.toString()))
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(`Console: ${msg.text()}`)
      }
    })

    console.log('=== Navigating to login ===')
    await page.goto(`${baseUrl}/login`, { timeout: 15000 })
    await page.waitForTimeout(1000)

    console.log('=== Filling login form ===')
    await page.locator('#email, input[type="email"]').fill(E2E_AUTH.email)
    await page.locator('#password, input[type="password"]').fill(E2E_AUTH.password)
    await page.locator('button[type="submit"]').click()
    await page.waitForTimeout(5000)

    console.log('=== Navigating to chat page ===')
    await page.goto(`${baseUrl}/chat`, { timeout: 15000 })
    await page.waitForTimeout(5000)

    // Take screenshot
    await page.screenshot({ path: '/tmp/screenshots/chat-verify-1.png' })

    console.log('=== Checking for errors ===')
    console.log(`Total errors found: ${errors.length}`)
    if (errors.length > 0) {
      console.log('ERRORS:')
      errors.forEach((err) => console.log('  -', err))
    } else {
      console.log('✅ NO ERRORS!')
    }

    // Check if chat sidebar loaded
    const chatList = page.locator('[data-testid="chat-list"], .chat-list, nav').first()
    const hasChatList = (await chatList.count()) > 0
    console.log(`Chat sidebar visible: ${hasChatList}`)

    expect(errors.length).toBe(0)
  })
})
