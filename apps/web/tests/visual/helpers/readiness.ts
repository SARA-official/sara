import type { Page } from '@playwright/test'

export const VISUAL_READINESS_ADVANCE_MS = 34
export const VISUAL_READINESS_MAX_CALLS_PER_TEST = 20
export const VISUAL_READINESS_MAX_ADVANCE_MS =
  VISUAL_READINESS_ADVANCE_MS * VISUAL_READINESS_MAX_CALLS_PER_TEST

const readinessCalls = new WeakMap<Page, number>()

export async function advanceVisualReadiness(page: Page) {
  const callCount = (readinessCalls.get(page) ?? 0) + 1
  if (callCount > VISUAL_READINESS_MAX_CALLS_PER_TEST) {
    throw new Error('Visual readiness exceeded its bounded fake-clock advancement budget.')
  }
  readinessCalls.set(page, callCount)

  const token = await page.evaluate(() => {
    const state = window as typeof window & {
      __saraVisualReadinessReady?: number
      __saraVisualReadinessToken?: number
    }
    const nextToken = (state.__saraVisualReadinessToken ?? 0) + 1
    state.__saraVisualReadinessToken = nextToken
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        state.__saraVisualReadinessReady = nextToken
      })
    })
    return nextToken
  })

  await page.clock.runFor(VISUAL_READINESS_ADVANCE_MS)
  const ready = await page.evaluate(
    (expectedToken) =>
      (
        window as typeof window & {
          __saraVisualReadinessReady?: number
        }
      ).__saraVisualReadinessReady === expectedToken,
    token
  )
  if (!ready) throw new Error('Visual readiness frames did not complete within the bounded step.')
}
