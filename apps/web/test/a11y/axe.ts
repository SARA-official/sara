import { expect } from 'vitest'
import { configureAxe } from 'vitest-axe'
import * as axeMatchers from 'vitest-axe/matchers'
import type { AxeResults } from 'axe-core'

// Registered here as well, so a component test outside the a11y config can use the helper.
expect.extend(axeMatchers)

export const WCAG_22_AA_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] as const

export const runAxe = configureAxe({
  runOnly: {
    type: 'tag',
    values: [...WCAG_22_AA_TAGS],
  },
  rules: {
    // jsdom has no canvas or paint model, so axe cannot calculate real contrast here. 4B owns it.
    'color-contrast': { enabled: false },
  },
})

/**
 * Runs the real axe-core engine and fails with vitest-axe's detailed violation report.
 * This covers only rules axe can evaluate in jsdom; use the manual helpers and 4B as well.
 */
export async function expectNoAxeViolations(container: Element): Promise<AxeResults> {
  const results = await runAxe(container)
  expect(results).toHaveNoViolations()
  return results
}
