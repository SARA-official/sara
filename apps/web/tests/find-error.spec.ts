import { test } from '@playwright/test'
import { E2E_AUTH, WEB_BASE_URL } from './helpers/e2e-env'

test.describe('Find the Error Element', () => {
  test('locate and examine the error element', async ({ page }) => {
    // Login first
    await page.goto(`${WEB_BASE_URL}/login`)
    await page.fill('input[type="email"]', E2E_AUTH.email)
    await page.fill('input[type="password"]', E2E_AUTH.password)
    await page.click('button[type="submit"]')

    await page.waitForLoadState('domcontentloaded', { timeout: 15000 })
    await page.waitForTimeout(3000)

    // Go to Settings
    await page.goto(`${WEB_BASE_URL}/settings`)
    await page.waitForLoadState('networkidle', { timeout: 10000 })
    await page.waitForTimeout(2000)

    // Find ALL elements that match the error selectors
    const errorElements = await page
      .locator('.error, [role="alert"], .text-red, [class*="error"], [class*="alert"]')
      .all()

    console.log(`\n=== ERROR ELEMENT SEARCH ===`)
    console.log(`Found ${errorElements.length} elements matching error selectors:`)

    for (let i = 0; i < errorElements.length; i++) {
      const element = errorElements[i]
      const tagName = await element.evaluate((el) => el.tagName)
      const className = await element.getAttribute('class')
      const textContent = await element.textContent()
      const textPreview = textContent?.trim() ?? ''
      const innerHTML = await element.innerHTML()
      const role = await element.getAttribute('role')
      const isVisible = await element.isVisible()

      console.log(`\n[${i + 1}] Tag: ${tagName}`)
      console.log(`    Class: ${className || '(none)'}`)
      console.log(`    Role: ${role || '(none)'}`)
      console.log(`    Visible: ${isVisible}`)
      console.log(
        `    Text: "${textPreview.substring(0, 100)}${(textContent?.length ?? 0) > 100 ? '...' : ''}"`
      )
      console.log(`    HTML: ${innerHTML.substring(0, 200)}...`)
    }

    // Also search for anything containing "error" or "alert" in the entire page
    const allTextContent = (await page.textContent('body')) ?? ''
    const errorKeywords = [
      'error',
      'Error',
      'ERROR',
      'unauthorized',
      'Unauthorized',
      '401',
      'failed',
      'Failed',
    ]

    console.log(`\n=== TEXT CONTENT SEARCH ===`)
    for (const keyword of errorKeywords) {
      if (allTextContent.includes(keyword)) {
        // Find the element containing this text
        const element = page.locator(`text=${keyword}`).first()
        if (await element.isVisible()) {
          console.log(`✅ Found visible element with "${keyword}"`)
        }
      }
    }

    // Check browser console logs
    const consoleErrors: string[] = []
    page.on('console', (msg) => {
      consoleErrors.push(`[${msg.type()}] ${msg.text()}`)
    })

    // Wait a bit to capture any delayed console output
    await page.waitForTimeout(2000)

    console.log(`\n=== CONSOLE OUTPUT ===`)
    if (consoleErrors.length > 0) {
      consoleErrors.forEach((log) => console.log(log))
    } else {
      console.log('(No console output)')
    }

    // Get page title and URL
    console.log(`\n=== PAGE INFO ===`)
    console.log(`URL: ${page.url()}`)
    console.log(`Title: ${await page.title()}`)

    // Take screenshot for visual verification
    await page.screenshot({
      path: 'test-results/screenshots/error-element-analysis.png',
      fullPage: true,
    })
    console.log('\n📸 Screenshot saved: error-element-analysis.png')
  })
})
