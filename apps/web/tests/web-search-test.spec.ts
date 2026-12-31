import { test, expect } from '@playwright/test'
import { E2E_AUTH, WEB_BASE_URL } from './helpers/e2e-env'

test.describe('Web Search E2E Test', () => {
  test.use({ viewport: { width: 1280, height: 720 } })

  test('Test web search in chat', async ({ page }) => {
    const baseUrl = WEB_BASE_URL

    // Listen for console messages
    const consoleLogs: string[] = []
    page.on('console', (msg) => {
      const text = msg.text()
      if (text.includes('search') || text.includes('Search') || text.includes('web')) {
        consoleLogs.push(text)
        console.log('[Browser Console]', text)
      }
    })

    // Listen for network requests
    const apiRequests: string[] = []
    page.on('request', (request) => {
      const url = request.url()
      if (url.includes('/api/chat') || url.includes('/api/search')) {
        console.log('[API Request]', request.method(), url)
        apiRequests.push(`${request.method()} ${url}`)
      }
    })

    page.on('response', async (response) => {
      const url = response.url()
      if (url.includes('/api/chat') || url.includes('/api/search')) {
        console.log('[API Response]', response.status(), url)
        if (response.status() >= 400) {
          try {
            const body = await response.text()
            console.log('[Error Body]', body.substring(0, 500))
          } catch (e) {
            // Ignore error body
          }
        }
      }
    })

    console.log('=== STEP 1: Login ===')
    await page.goto(`${baseUrl}/login`, { timeout: 15000 })
    await page.waitForTimeout(1000)

    // Use the configured E2E account, which must have a search API key.
    await page.locator('input[type="email"]').fill(E2E_AUTH.email)
    await page.locator('input[type="password"]').fill(E2E_AUTH.password)
    await page.locator('button[type="submit"]').click()
    await page.waitForTimeout(5000)

    console.log('=== STEP 2: Navigate to chat ===')
    await page.goto(`${baseUrl}/chat`, { timeout: 15000 })
    await page.waitForTimeout(3000)

    // Take screenshot before
    await page.screenshot({ path: '/tmp/web-search-test-1-before.png', fullPage: true })
    console.log('Screenshot saved: /tmp/web-search-test-1-before.png')

    console.log('=== STEP 3: Find chat input ===')
    const chatInput = page
      .locator(
        'textarea[placeholder*="Message"], textarea[placeholder*="message"], .chat-input textarea, [contenteditable="true"]'
      )
      .first()
    await expect(chatInput).toBeVisible({ timeout: 10000 })
    console.log('✅ Chat input found')

    console.log('=== STEP 4: Look for web search toggle ===')
    // Look for web search toggle/button
    const webSearchToggle = page
      .locator(
        'button:has-text("Search"), button:has-text("search"), [data-testid="web-search-toggle"], .web-search-toggle'
      )
      .first()
    const hasWebSearchToggle = (await webSearchToggle.count()) > 0

    if (hasWebSearchToggle) {
      console.log('✅ Web search toggle found, clicking it')
      await webSearchToggle.click()
      await page.waitForTimeout(1000)
    } else {
      console.log('⚠️  No web search toggle found, proceeding anyway')
    }

    console.log('=== STEP 5: Send message with web search ===')
    const testMessage = 'search the web for latest AI news'
    await chatInput.fill(testMessage)
    await page.waitForTimeout(500)

    // Send message
    await page.keyboard.press('Enter')
    console.log('✅ Message sent:', testMessage)

    // Wait for response - this is where it might hang
    console.log('=== STEP 6: Waiting for response (up to 60 seconds) ===')

    try {
      // Wait for any response in chat
      const responseSelector = '.message-content, .assistant-message, [data-testid="message"]'
      await page.waitForSelector(responseSelector, { timeout: 60000 })
      await page.waitForTimeout(3000)

      // Take screenshot after
      await page.screenshot({ path: '/tmp/web-search-test-2-after.png', fullPage: true })
      console.log('Screenshot saved: /tmp/web-search-test-2-after.png')

      // Check for messages
      const messages = page.locator('.message, [data-testid="message"]')
      const messageCount = await messages.count()
      console.log(`✅ Found ${messageCount} messages in chat`)

      // Look for search results or web search indicators
      const searchResults = page.locator(':text("search"), :text("Search"), :text("web")')
      const searchResultCount = await searchResults.count()
      console.log(`Found ${searchResultCount} elements mentioning search`)

      console.log('=== CONSOLE LOGS ===')
      consoleLogs.forEach((log) => console.log('  ', log))

      console.log('=== API REQUESTS ===')
      apiRequests.forEach((req) => console.log('  ', req))

      console.log('✅ TEST COMPLETED - Check screenshots in /tmp/')
    } catch (error) {
      console.error('❌ Test failed or timed out')
      await page.screenshot({ path: '/tmp/web-search-test-error.png', fullPage: true })
      throw error
    }
  })
})
