import { expect, test } from '@playwright/test'

const states = ['loading', 'empty', 'partial', 'error', 'disabled'] as const

test('all explicit states remain bounded on desktop and mobile', async ({ page }) => {
  for (const state of states) {
    await page.goto(`/?state=${state}`)
    const panel = page.getByTestId('atomic-context-panel')
    await expect(panel).toBeVisible()

    const bounds = await panel.boundingBox()
    const viewport = page.viewportSize()
    expect(bounds).not.toBeNull()
    expect(viewport).not.toBeNull()
    expect(bounds!.x).toBeGreaterThanOrEqual(0)
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport!.width)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      viewport!.width
    )
    expect(await panel.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(
      await panel.evaluate((element) => element.clientWidth)
    )
  }
})

test('partial and stale content exposes semantics with collapsed technical details', async ({
  page,
}) => {
  await page.goto('/?state=partial')
  await expect(page.getByText('Contradictions')).toBeVisible()
  await expect(page.getByText('Coverage and omissions')).toBeVisible()
  await expect(page.getByText('Prepared generation')).toBeVisible()
  await expect(page.getByText('More context is available')).toBeVisible()

  const details = page.getByRole('button', { name: 'Technical details' })
  await expect(details).toHaveAttribute('aria-expanded', 'false')
  await details.click()
  await expect(details).toHaveAttribute('aria-expanded', 'true')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width
  )
})

test('controls are keyboard reachable and live states use status or alert roles', async ({
  page,
}) => {
  await page.goto('/?state=partial')
  const continuation = page.getByRole('button', { name: 'Load more context' })
  await continuation.focus()
  await expect(continuation).toBeFocused()

  await page.goto('/?state=loading')
  await expect(page.getByRole('status', { name: 'Loading Atomic Context' })).toBeVisible()

  await page.goto('/?state=error')
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Retry Atomic Context' })).toBeVisible()
})
