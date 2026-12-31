import { test, expect } from '@playwright/test'
import { WEB_BASE_URL } from './helpers/e2e-env'

// Viewport configurations matching the specs
const MOBILE_VIEWPORT = { width: 430, height: 932 } // iPhone 14 Pro Max
const DESKTOP_VIEWPORT = { width: 1920, height: 1080 } // Full HD

// Base URL for the development server
const BASE_URL = WEB_BASE_URL

test.describe('Chat Screenshots', () => {
  test.beforeAll(async () => {
    // Ensure dev server is running
    console.log(`Taking screenshots against: ${BASE_URL}`)
  })

  test.describe('Mobile (430x932)', () => {
    test.use({ viewport: MOBILE_VIEWPORT })

    test('Chat list page', async ({ page }) => {
      await page.goto(`${BASE_URL}/chat`)
      await page.waitForLoadState('networkidle')
      await page.screenshot({
        path: '.ralph/screenshots/chat-list-mobile.png',
        fullPage: true,
      })
    })

    test('Conversation page', async ({ page }) => {
      await page.goto(`${BASE_URL}/chat/test-conversation-123`)
      await page.waitForLoadState('networkidle')
      await page.screenshot({
        path: '.ralph/screenshots/chat-conversation-mobile.png',
        fullPage: true,
      })
    })
  })

  test.describe('Desktop (1920x1080)', () => {
    test.use({ viewport: DESKTOP_VIEWPORT })

    test('Chat list page', async ({ page }) => {
      await page.goto(`${BASE_URL}/chat`)
      await page.waitForLoadState('networkidle')
      await page.screenshot({
        path: '.ralph/screenshots/chat-list-desktop.png',
        fullPage: true,
      })
    })

    test('Conversation page', async ({ page }) => {
      await page.goto(`${BASE_URL}/chat/test-conversation-123`)
      await page.waitForLoadState('networkidle')
      await page.screenshot({
        path: '.ralph/screenshots/chat-conversation-desktop.png',
        fullPage: true,
      })
    })
  })
})
