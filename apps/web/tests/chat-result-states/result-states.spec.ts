import { expect, test } from '@playwright/test'

import { detectOverflow } from './overflow'

const states = [
  'loading',
  'empty',
  'partial',
  'forbidden',
  'error',
  'offline',
  'stalled',
  'runtime-live',
  'runtime-stalled',
  'runtime-terminal',
  'result',
  'cancellable',
] as const

test.beforeEach(async ({ page }) => {
  /*
   * Fail loudly when the fixture's module graph dies, instead of degrading into a timeout.
   *
   * Measured 2026-09-18: when Vite's dependency optimizer has not yet committed
   * `react-dom/client`, Vite serves the raw CommonJS file through `/@fs/` and the fixture entry
   * throws `does not provide an export named 'createRoot'`. `render()` never runs, `#root` stays
   * empty, and `page.goto` still resolves normally because the `load` event fires on a dead graph.
   * There is no 504 and no failed request, so nothing in the CI log looks wrong — every assertion
   * below then reports `element(s) not found` after the full expect budget, naming neither the
   * module nor the reason.
   *
   * That cost days. Two raised timeouts were merged against this symptom before the cause was
   * found, because the symptom is indistinguishable from slowness: waiting longer for an element
   * that is never coming looks exactly like waiting for a slow one.
   */
  page.on('pageerror', (error) => {
    throw new Error(`fixture failed to evaluate: ${error.message}`)
  })
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
})

test('every current runtime and result state stays inside the viewport', async ({ page }) => {
  for (const state of states) {
    await page.goto(`/?state=${state}`)
    await expect(page.getByTestId('fixture-root')).toHaveAttribute('data-fixture-state', state)
    expect(await detectOverflow(page), `${state} must fit`).toEqual([])
  }
})

test('the overflow detector catches a seeded violation', async ({ page }) => {
  await page.goto('/?state=deliberate-overflow')
  const violations = await detectOverflow(page)
  expect(violations).toContainEqual({
    selector: '[data-seeded-overflow]',
    reason: 'outside viewport',
  })
})

test('live status and collapsed support and source details retain their boundaries', async ({
  page,
}) => {
  await page.goto('/?state=loading')
  const loading = page.getByRole('status')
  await expect(loading).toHaveAttribute('aria-live', 'polite')
  await expect(loading).toHaveAttribute('aria-busy', 'true')

  await page.goto('/?state=error')
  await expect(page.getByRole('alert')).toHaveAttribute('aria-live', 'assertive')
  const support = page.locator('details')
  await expect(support).not.toHaveAttribute('open')
  await expect(page.getByText('trace-safe-redacted-boundary')).not.toBeVisible()

  await page.goto('/?state=runtime-live')
  const debug = page.locator('details[data-sara-chat-debug="true"]')
  await expect(debug).not.toHaveAttribute('open')
  await expect(
    page.getByText('Bounded runtime detail for the collapsed support disclosure.')
  ).not.toBeVisible()

  await page.goto('/?state=result')
  /* Sources live inside the message's Info disclosure, which is itself collapsed by default. */
  const actions = page.getByRole('button', { name: 'Message actions' })
  await expect(actions).toHaveAttribute('aria-expanded', 'false')
  const sources = page.getByRole('button', { name: '1 source' })
  await expect(sources).toHaveCount(0)
  /* Keyboard activation: on the short fixture viewports the sticky composer footer overlays the
     last message's action row, so a pointer click would be intercepted. */
  await actions.press('Enter')
  const messageDetails = page.getByRole('menuitem', { name: /^Details\b/ })
  await expect(messageDetails).toHaveAttribute('aria-expanded', 'false')
  await messageDetails.press('Enter')
  await expect(sources).toHaveAttribute('aria-expanded', 'false')
  await expect(
    page.getByText('The source detail stays collapsed until its disclosure is deliberately opened.')
  ).toHaveCount(0)
})

test('cancellation becomes terminal and remains terminal after reload', async ({
  page,
}, testInfo) => {
  await page.goto('/?state=cancellable')
  const stop = page.getByRole('button', { name: 'Stop this run' })
  if (testInfo.project.name === 'desktop-1440x900') await stop.click()
  else {
    const box = await stop.boundingBox()
    expect(box).not.toBeNull()
    await page.touchscreen.tap(box!.x + box!.width / 2, box!.y + box!.height / 2)
  }
  await expect(page.getByText('This run was stopped before an answer was ready.')).toBeVisible()
  await expect(stop).toHaveCount(0)
  await page.reload()
  await expect(page.getByText('This run was stopped before an answer was ready.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Stop this run' })).toHaveCount(0)
})

test('fresh and stalled hydrated runtime states remain distinct after reload', async ({ page }) => {
  await page.goto('/?state=runtime-live')
  await page.reload()
  await expect(page.locator('[data-sara-chat-timeline="true"]')).toHaveAttribute(
    'data-activity',
    'live'
  )

  await page.goto('/?state=runtime-stalled')
  await page.reload()
  await expect(page.locator('[data-sara-chat-timeline="true"]')).toHaveAttribute(
    'data-activity',
    'stalled'
  )
})
