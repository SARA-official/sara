import { expect, test } from './fixtures/deterministic'
import { advanceVisualReadiness } from './helpers/readiness'

const axePath = require.resolve('axe-core/axe.min.js')

type AxeFinding = {
  help: string
  id: string
  impact: string | null
  nodes: Array<{ html: string; target: string[] }>
}

type AxeResult = {
  incomplete: AxeFinding[]
  violations: AxeFinding[]
}

type OpenStateAxeResult = {
  popup: AxeResult
  trigger: AxeResult
}

const RADIX_TRIGGER_SELECTORS = [
  '.sara-dialog__trigger',
  '.sara-alert-dialog__trigger',
  '.sara-sheet__trigger',
  '.sara-popover__trigger',
] as const

test('reports zero real-browser WCAG 2.2 AA violations on the preview route', async ({
  openDesignSystem,
  page,
}, testInfo) => {
  await openDesignSystem()
  await page.addScriptTag({ path: axePath })
  const resultPromise = page.evaluate<AxeResult>(async () => {
    const axe = (
      window as typeof window & {
        axe: {
          run: (context: Document, options: Record<string, unknown>) => Promise<AxeResult>
        }
      }
    ).axe
    return axe.run(document, {
      runOnly: {
        type: 'tag',
        values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'],
      },
      rules: { 'color-contrast': { enabled: true } },
    })
  })
  await advanceVisualReadiness(page)
  const result = await resultPromise

  await testInfo.attach('axe-incomplete.json', {
    body: Buffer.from(JSON.stringify(result.incomplete, null, 2)),
    contentType: 'application/json',
  })
  expect(result.violations).toEqual([])
})

test('proves generated Radix aria-controls IDs while each popup is open', async ({
  openDesignSystem,
  page,
}, testInfo) => {
  await openDesignSystem()
  await page.addScriptTag({ path: axePath })
  const proof: Array<{ controlledId: string; result: OpenStateAxeResult; selector: string }> = []

  for (const selector of RADIX_TRIGGER_SELECTORS) {
    const trigger = page.locator(selector).first()
    await expect(trigger).toBeVisible()
    const controlledId = await trigger.getAttribute('aria-controls')
    expect(controlledId).toMatch(/\S/u)
    if (!controlledId) throw new Error(`${selector} has no generated aria-controls ID.`)

    await trigger.click()
    await advanceVisualReadiness(page)
    await expect
      .poll(() => page.evaluate((id) => document.getElementById(id) !== null, controlledId))
      .toBe(true)

    const resultPromise = page.evaluate<
      OpenStateAxeResult,
      { controlledId: string; selector: string }
    >(
      async ({ controlledId: id, selector: triggerSelector }) => {
        const triggerElement = document.querySelector(triggerSelector)
        const popupElement = document.getElementById(id)
        if (!(triggerElement instanceof HTMLElement) || !(popupElement instanceof HTMLElement)) {
          throw new Error('The generated Radix trigger/popup pair is not mounted.')
        }
        const axe = (
          window as typeof window & {
            axe: {
              run: (context: Element, options: Record<string, unknown>) => Promise<AxeResult>
            }
          }
        ).axe
        const options = {
          runOnly: { type: 'rule', values: ['aria-valid-attr-value'] },
        }
        const triggerResult = await axe.run(triggerElement, options)
        const popupResult = await axe.run(popupElement, options)
        return { trigger: triggerResult, popup: popupResult }
      },
      { controlledId, selector }
    )
    await advanceVisualReadiness(page)
    const result = await resultPromise

    expect(result.trigger.violations).toEqual([])
    expect(result.trigger.incomplete).toEqual([])
    expect(result.popup.violations).toEqual([])
    expect(result.popup.incomplete).toEqual([])
    proof.push({ controlledId, result, selector })

    await page.keyboard.press('Escape')
    await advanceVisualReadiness(page)
    if (selector === '.sara-alert-dialog__trigger') {
      await expect(trigger).toHaveAttribute('aria-expanded', 'true')
      await page.locator('.sara-alert-dialog__button--cancel').click()
      await advanceVisualReadiness(page)
    }
    await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  }

  await testInfo.attach('axe-radix-open-controls.json', {
    body: Buffer.from(JSON.stringify(proof, null, 2)),
    contentType: 'application/json',
  })
})
