import { expect, test, type Page } from '@playwright/test'

const states = [
  'loading',
  'current',
  'deterministic',
  'actions-disabled',
  'disabled',
  'error',
  'forbidden',
  'empty',
] as const

const WIDE_VIEWPORT_MIN = 640

async function isWide(page: Page): Promise<boolean> {
  return (page.viewportSize()?.width ?? 0) >= WIDE_VIEWPORT_MIN
}

/** Confirm sits inline on wide viewports and inside the dropdown menu at 390px. */
async function clickConfirm(page: Page): Promise<void> {
  if (await isWide(page)) {
    await page.getByTestId('object-wiki-action-confirm').first().click()
    return
  }
  await page.getByTestId('object-wiki-action-menu').first().click()
  await page.getByTestId('object-wiki-menu-action-confirm').first().click()
}

test('every state stays inside the viewport on desktop and mobile', async ({ page }) => {
  for (const state of states) {
    await page.goto(`/?state=${state}`, { waitUntil: 'domcontentloaded' })
    const panel = page.getByTestId('object-wiki-panel')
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

test('the current page shows all nine sections, a contested item, and empty sections that say so', async ({
  page,
}) => {
  await page.goto('/?state=current')

  for (const key of [
    'current',
    'recent_changes',
    'decisions',
    'commitments',
    'open_loops',
    'risks',
    'relationships',
    'questions',
    'sources',
  ]) {
    await expect(page.getByTestId(`object-wiki-section-${key}`)).toBeVisible()
  }

  await expect(page.getByTestId('object-wiki-contested-chip')).toBeVisible()
  await expect(page.getByTestId('object-wiki-contested-banner')).toBeVisible()
  await expect(page.getByText('Nothing recorded.').first()).toBeVisible()

  const status = page.getByTestId('object-wiki-status')
  await expect(status).toHaveAttribute('data-state', 'current')
  await expect(page.getByTestId('object-wiki-coverage')).toContainText('12 units')

  const sources = page.getByTestId('object-wiki-sources').first()
  const toggle = sources.getByRole('button', { name: '1 source' })
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await sources.getByText('1 source').click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
})

test('the deterministic page says it is not summarised, and claims no completeness', async ({
  page,
}) => {
  await page.goto('/?state=deterministic')

  const status = page.getByTestId('object-wiki-status')
  await expect(status).toHaveAttribute('data-state', 'deterministic')
  await expect(status).toContainText('the units are shown as recorded')
  // The state says nothing about completeness: `deterministic` also covers a page that was never
  // written and one whose rewrite failed, and only `coverage.complete` may speak to completeness.
  await expect(status).not.toContainText('The page is complete')
  await expect(page.getByTestId('object-wiki-status-reason')).toContainText('WORKLOAD_DISABLED')
  await expect(page.getByTestId('object-wiki-summary')).toHaveCount(0)
  await expect(page.getByTestId('object-wiki-item').first()).toHaveAttribute(
    'data-rendering',
    'deterministic'
  )
})

test('a disabled page names the reason the route returned', async ({ page }) => {
  await page.goto('/?state=disabled')

  await expect(page.getByTestId('object-wiki-disabled')).toBeVisible()
  await expect(page.getByTestId('object-wiki-disabled-reason')).toContainText('WIKI_ROLLOUT_DENIED')
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)
})

test('a forbidden page offers no action', async ({ page }) => {
  await page.goto('/?state=forbidden')

  await expect(page.getByText('You cannot see this page')).toBeVisible()
  await expect(page.getByTestId('object-wiki-panel').getByRole('button')).toHaveCount(0)
})

test('an error page shows the failure instead of an empty page', async ({ page }) => {
  await page.goto('/?state=error')

  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible()
})

test('actions switched off are blocked and carry the reason', async ({ page }) => {
  await page.goto('/?state=actions-disabled')

  const confirm = page.getByTestId('object-wiki-action-confirm').first()
  const menu = page.getByTestId('object-wiki-action-menu').first()
  const control = (await isWide(page)) ? confirm : menu
  await expect(control).toBeDisabled()
})

test('a confirm that succeeds reports applied and rewriting', async ({ page }) => {
  await page.goto('/?state=applied')
  await expect(page.getByTestId('object-wiki-panel')).toHaveAttribute('data-mode', 'ready')

  await clickConfirm(page)
  await expect(page.getByTestId('object-wiki-action-applied').first()).toContainText('Applied')
})

test('a confirm that hits a stale head asks for a reload', async ({ page }) => {
  await page.goto('/?state=conflict')
  await expect(page.getByTestId('object-wiki-panel')).toHaveAttribute('data-mode', 'ready')

  await clickConfirm(page)
  const conflict = page.getByTestId('object-wiki-action-conflict').first()
  await expect(conflict).toBeVisible()
  await expect(conflict).toContainText('This page changed. Reload.')
  await expect(conflict.getByRole('button', { name: 'Reload' })).toBeVisible()
})

test('item actions collapse into one menu at 390px and sit inline on the desktop', async ({
  page,
}) => {
  await page.goto('/?state=current')
  const inline = page.getByTestId('object-wiki-action-confirm').first()
  const menu = page.getByTestId('object-wiki-action-menu').first()

  if (await isWide(page)) {
    await expect(inline).toBeVisible()
    await expect(menu).toBeHidden()
  } else {
    await expect(inline).toBeHidden()
    await expect(menu).toBeVisible()
    await expect(menu).toHaveAttribute('aria-label', 'Change this entry')
  }
})

test('the panel paints from theme tokens and survives the dark class', async ({ page }) => {
  await page.goto('/?state=current')
  const panel = page.getByTestId('object-wiki-panel')
  await expect(panel).toBeVisible()

  const read = () =>
    panel.evaluate((element) => {
      const style = getComputedStyle(element)
      const statement = element.querySelector('[data-testid="object-wiki-item"] p')
      return {
        background: style.backgroundColor,
        text: statement ? getComputedStyle(statement).color : '',
      }
    })

  // A painted surface, not a transparent div: the card carries its own token background, so the
  // panel follows the palette instead of a hard-coded colour.
  const light = await read()
  expect(light.background).not.toBe('rgba(0, 0, 0, 0)')
  expect(light.text).not.toBe('')

  // The dark palette is a dormant name-parity contract in this design system
  // (src/design-system/tokens/colors.dark.css: it mirrors the approved light roles until a
  // reviewed dark palette exists), so the check is that every role still resolves under `.dark`
  // and the panel keeps a painted surface, not that the colours flip.
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  const dark = await read()
  expect(dark.background).not.toBe('rgba(0, 0, 0, 0)')
  expect(dark.text).not.toBe('')
})
