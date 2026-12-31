import { expect, test } from '@playwright/test'

import { detectOverflow } from './overflow'

const states = ['tenant', 'platform', 'unknown', 'denied'] as const

test.beforeEach(async ({ page }) => {
  /*
   * Fail loudly when the fixture's module graph dies, instead of degrading into a timeout.
   *
   * This suite is the sibling of tests/chat-result-states, which learned this on 2026-09-18 and
   * carries the same hook: when Vite's dependency optimizer has not yet committed
   * `react-dom/client`, Vite serves the raw CommonJS file through `/@fs/`, the fixture entry
   * throws `does not provide an export named 'createRoot'`, `render()` never runs and `#root`
   * stays empty. `page.goto` still resolves, because `load` fires on a dead graph too. No 504,
   * no failed request — every locator below then reports `element(s) not found` after the full
   * budget, naming neither the module nor the reason.
   *
   * Measured here 2026-09-19 on dev at 072ae8c8a: `keyboard-applied dashboard filters are the
   * filters exported to CSV` spent the whole 120 s waiting for the Provider textbox on
   * mobile-390x844 while the identical desktop test and the fifteen tests before it passed, and
   * the same suite passed locally in 25.8 s. That shape is a dead graph, not a slow machine —
   * a rendered element does not take two minutes to appear. The trace that would have shown the
   * empty root was discarded with the CI workspace.
   *
   * Only the hook belongs here. Raising the budget against this symptom is the documented
   * mistake: waiting longer for an element that is never coming looks exactly like waiting for
   * a slow one.
   */
  page.on('pageerror', (error) => {
    throw new Error(`fixture failed to evaluate: ${error.message}`)
  })
})

for (const state of states) {
  test(`${state} release state stays inside the viewport`, async ({ page }) => {
    await page.goto(`/?state=${state}`)
    await expect(page.getByTestId('fixture-root')).toHaveAttribute('data-fixture-state', state)
    if (state === 'denied') await expect(page.getByRole('alert')).toBeVisible()
    expect(await detectOverflow(page), `${state} must fit`).toEqual([])
  })
}

test('the overflow detector catches a seeded violation', async ({ page }) => {
  await page.goto('/?state=deliberate-overflow')
  expect(await detectOverflow(page)).toContainEqual({
    selector: '[data-seeded-overflow]',
    reason: 'outside viewport',
  })
})

test('tenant and platform projections preserve their content boundary', async ({ page }) => {
  await page.goto('/?state=tenant')
  await expect(page.getByRole('heading', { name: 'Effective upload limits' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Upload usage and reservations' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'AI usage and cost quality' })).toBeVisible()
  await expect(page.getByText('Unmatched provider evidence')).toHaveCount(0)
  await expect(page.getByText('Effective price versions')).toHaveCount(0)

  await page.goto('/?state=platform')
  await expect(page.getByRole('heading', { name: 'Platform upload policy' })).toBeVisible()
  await expect(page.getByText(/Explicit workspace target:/)).toBeVisible()
  await expect(page.getByText('Unmatched provider evidence')).toBeVisible()
  await expect(page.getByText('Effective price versions')).toBeVisible()
  await expect(page.getByText(/provider-row-with-a-long-content-free-identifier-44/)).toBeVisible()
})

test('unknown and denied states remain explicit and deterministic', async ({ page }) => {
  await page.goto('/?state=unknown')
  await expect(page.getByText(/No provider attempts were recorded/)).toBeVisible()
  await expect(
    page.getByText(/Unknown usage or price is never displayed as zero or free/)
  ).toBeVisible()
  await expect(page.getByText('$0.00')).toHaveCount(0)

  await page.goto('/?state=denied')
  await expect(page.getByRole('alert')).toContainText('Usage access denied')
  await expect(page.getByRole('alert')).toContainText(
    'Your account does not have permission to view this usage scope.'
  )
})

test('keyboard-applied dashboard filters are the filters exported to CSV', async ({ page }) => {
  await page.goto('/?state=tenant')
  await expect(page.getByTestId('fixture-root')).toHaveAttribute('data-fixture-state', 'tenant')
  await page.getByRole('textbox', { name: 'Provider' }).fill('openai')
  await page.getByRole('textbox', { name: 'Model' }).fill('gpt-5.4-mini')
  await page.getByRole('textbox', { name: 'Workload' }).fill('chat.core')
  await page.getByRole('button', { name: 'Apply filters' }).press('Enter')
  await expect
    .poll(() => page.evaluate(() => document.body.dataset.lastReportFilters ?? null))
    .not.toBeNull()
  await page.getByRole('button', { name: 'Download CSV' }).press('Enter')

  const filters = await page.evaluate(() => ({
    report: document.body.dataset.lastReportFilters,
    csv: document.body.dataset.lastExportFilters,
  }))
  expect(JSON.parse(filters.csv!)).toEqual(JSON.parse(filters.report!))
  expect(JSON.parse(filters.csv!)).toMatchObject({
    provider: 'openai',
    model: 'gpt-5.4-mini',
    workload: 'chat.core',
  })
})
