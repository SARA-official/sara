import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { E2E_AUTH, E2E_AUTH_SKIP_REASON, hasE2EAuth, WEB_BASE_URL } from '../helpers/e2e-env'

const baseUrl = WEB_BASE_URL

test('uploads and sends 28 CSV files in one chat thread', async ({ page }) => {
  test.setTimeout(12 * 60_000)
  page.setDefaultTimeout(30_000)
  test.skip(!hasE2EAuth(), E2E_AUTH_SKIP_REASON)

  const fixtureDir = await mkdtemp(path.join(tmpdir(), 'sara-chat-upload-28-'))
  const files = await Promise.all(
    Array.from({ length: 28 }, async (_, index) => {
      const filename = `batch-${String(index + 1).padStart(2, '0')}.csv`
      const filePath = path.join(fixtureDir, filename)
      const filler = `row-${index + 1}-${'context,'.repeat(100)}`
      await writeFile(filePath, `label,amount\n${filler},0\nSK,10\n`, 'utf8')
      return filePath
    })
  )

  const threadCreateResponses: number[] = []
  const uploadResponses: number[] = []
  const messageResponses: number[] = []
  const consoleErrors: string[] = []

  page.on('response', (response) => {
    const request = response.request()
    const url = new URL(response.url())
    if (request.method() === 'POST' && url.pathname === '/api/chat/threads') {
      threadCreateResponses.push(response.status())
    }
    if (request.method() === 'POST' && url.pathname === '/api/assets/upload') {
      uploadResponses.push(response.status())
    }
    if (
      request.method() === 'POST' &&
      /^\/api\/chat\/threads\/[^/]+\/messages$/.test(url.pathname)
    ) {
      messageResponses.push(response.status())
    }
  })
  page.on('pageerror', (error) => consoleErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })

  try {
    await page.goto(`${baseUrl}/login`)
    await page.locator('#email, input[type="email"]').fill(E2E_AUTH.email)
    await page.locator('#password, input[type="password"]').fill(E2E_AUTH.password)
    await page.locator('button[type="submit"]').click()
    await page.waitForURL((url) => !url.pathname.includes('/login'), { timeout: 30_000 })

    await page.goto(`${baseUrl}/chat`)
    console.log('canary: selecting 28 files')
    await page.locator('input[type="file"]').setInputFiles(files)
    console.log('canary: file selection event completed')

    await expect(page.locator('summary').filter({ hasText: /^28 ready$/ })).toBeVisible({
      timeout: 120_000,
    })
    console.log('canary: all 28 files visible in the composer')
    expect(threadCreateResponses).toEqual([201])
    expect(uploadResponses).toHaveLength(28)
    expect(uploadResponses.every((status) => status >= 200 && status < 300)).toBe(true)

    await page
      .getByRole('textbox', { name: 'How can I help...' })
      .fill(
        'Search all 28 attached CSV files for the exact token SK. Report how many files contain it and sum the amount column. Use the multi-file uploaded-text search capability before answering.'
      )
    await page.getByRole('button', { name: 'Send message' }).click()

    await expect.poll(() => messageResponses.length, { timeout: 30_000 }).toBe(1)
    expect(messageResponses[0]).toBe(201)
    await page.waitForURL(/conversation=[0-9a-f-]{36}/, { timeout: 30_000 })

    await page.reload()
    await expect(page.getByText('28 uploaded files', { exact: true })).toBeVisible({
      timeout: 30_000,
    })
    expect(threadCreateResponses).toHaveLength(1)
    expect(
      consoleErrors.filter((message) =>
        /AbortError|Failed to send message|API error:/i.test(message)
      )
    ).toEqual([])

    await expect(page.locator('div.flex.w-full.justify-start').last()).toContainText(
      /\b280(?:[.,]00)?\b/,
      { timeout: 300_000 }
    )
  } finally {
    await rm(fixtureDir, { recursive: true, force: true })
  }
})
