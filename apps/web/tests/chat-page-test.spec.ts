import { test, expect } from '@playwright/test'
import { E2E_AUTH, WEB_BASE_URL } from './helpers/e2e-env'

test.describe('Chat Page Test After Auth Fix', () => {
  test('login and verify chat page works without 401 errors', async ({ page }) => {
    // Track all console messages
    const consoleErrors: string[] = []
    const apiCalls: Array<{ url: string; status: number; method: string }> = []

    page.on('console', (msg) => {
      const text = msg.text()
      if (
        text.toLowerCase().includes('error') ||
        text.toLowerCase().includes('401') ||
        text.toLowerCase().includes('unauthorized')
      ) {
        consoleErrors.push(`[${msg.type()}] ${text}`)
        console.log(`⚠️  CONSOLE: [${msg.type()}] ${text}`)
      }
    })

    page.on('response', async (response) => {
      const url = response.url()
      if (url.includes('/api/')) {
        apiCalls.push({
          url,
          status: response.status(),
          method: response.request().method(),
        })
        const statusIcon = response.status() >= 200 && response.status() < 300 ? '✅' : '❌'
        console.log(`${statusIcon} ${response.request().method()} ${response.status()} ${url}`)
      }
    })

    // Login
    console.log('\n🔐 Logging in...')
    await page.goto(`${WEB_BASE_URL}/login`)
    await page.fill('input[type="email"]', E2E_AUTH.email)
    await page.fill('input[type="password"]', E2E_AUTH.password)
    await page.click('button[type="submit"]')

    // Wait for navigation after login
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 })
    await page.waitForTimeout(3000)

    const loginUrl = page.url()
    console.log(`✅ Login successful, redirected to: ${loginUrl}`)

    // Navigate to Chat page
    console.log('\n📍 Navigating to Chat page...')
    await page.goto(`${WEB_BASE_URL}/chat`)
    await page.waitForLoadState('networkidle', { timeout: 15000 })
    await page.waitForTimeout(3000)

    // Screenshot of Chat page
    await page.screenshot({
      path: 'test-results/screenshots/chat-page-after-fix.png',
      fullPage: true,
    })
    console.log('📸 Screenshot saved: chat-page-after-fix.png')

    // Check page title and URL
    console.log(`\nPage URL: ${page.url()}`)
    console.log(`Page Title: ${await page.title()}`)

    // Analyze API calls
    console.log('\n📊 API Calls Analysis:')
    console.log(`Total API calls: ${apiCalls.length}`)

    // Group by endpoint
    const endpointGroups: Record<string, Array<{ status: number; method: string }>> = {}
    apiCalls.forEach((call) => {
      const url = new URL(call.url)
      const endpoint = url.pathname
      if (!endpointGroups[endpoint]) {
        endpointGroups[endpoint] = []
      }
      endpointGroups[endpoint].push({ status: call.status, method: call.method })
    })

    console.log('\nAPI Calls by Endpoint:')
    for (const [endpoint, calls] of Object.entries(endpointGroups)) {
      const successCount = calls.filter((c) => c.status >= 200 && c.status < 300).length
      const failCount = calls.filter((c) => c.status >= 400).length
      const methods = [...new Set(calls.map((c) => c.method))].join(', ')
      const statuses = calls.map((c) => c.status).join(', ')

      console.log(`\n  ${endpoint}`)
      console.log(`    Methods: ${methods}`)
      console.log(`    Statuses: ${statuses}`)
      console.log(`    Success: ${successCount}, Failed: ${failCount}`)
    }

    // Check for 401 errors specifically
    const errors401 = apiCalls.filter((call) => call.status === 401)
    console.log('\n=== 401 ERROR CHECK ===')
    if (errors401.length > 0) {
      console.log(`❌ FOUND ${errors401.length} 401 ERRORS!`)
      errors401.forEach((call) => {
        console.log(`  - ${call.method} ${call.url}`)
      })
    } else {
      console.log('✅ NO 401 ERRORS - Authentication is working!')
    }

    // Check for 500 errors
    const errors500 = apiCalls.filter((call) => call.status === 500)
    console.log('\n=== 500 ERROR CHECK ===')
    if (errors500.length > 0) {
      console.log(`⚠️  Found ${errors500.length} 500 errors:`)
      errors500.forEach((call) => {
        console.log(`  - ${call.method} ${call.url}`)
      })
    } else {
      console.log('✅ No 500 errors')
    }

    // Check for 404 errors (expected for /api/tasks)
    const errors404 = apiCalls.filter((call) => call.status === 404)
    console.log('\n=== 404 CHECK ===')
    if (errors404.length > 0) {
      console.log(`ℹ️  Found ${errors404.length} 404 errors (expected for non-existent endpoints):`)
      errors404.forEach((call) => {
        console.log(`  - ${call.method} ${call.url}`)
      })
    } else {
      console.log('✅ No 404 errors')
    }

    // Console errors summary
    console.log('\n=== CONSOLE ERRORS ===')
    if (consoleErrors.length > 0) {
      console.log(`Found ${consoleErrors.length} console error(s):`)
      consoleErrors.forEach((err) => console.log(`  ${err}`))
    } else {
      console.log('✅ No error-level console messages')
    }

    // Final screenshot if there were errors
    if (errors401.length > 0 || errors500.length > 0) {
      await page.screenshot({
        path: 'test-results/screenshots/chat-page-with-errors.png',
        fullPage: true,
      })
      console.log('\n📸 Additional screenshot: chat-page-with-errors.png')
    }

    // Summary
    console.log('\n=== FINAL SUMMARY ===')
    console.log(`Total API calls: ${apiCalls.length}`)
    console.log(
      `Successful calls (2xx/3xx): ${apiCalls.filter((c) => c.status >= 200 && c.status < 400).length}`
    )
    console.log(`401 errors: ${errors401.length} ❌` + (errors401.length === 0 ? ' (GOOD!)' : ''))
    console.log(`500 errors: ${errors500.length}`)
    console.log(`404 errors: ${errors404.length} (expected)`)

    // Assertions
    expect(errors401.length).toBe(0)
    expect(errors500.length).toBe(0)
  })
})
