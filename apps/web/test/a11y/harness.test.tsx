import { render } from '@testing-library/react'

import { expectNoAxeViolations, runAxe, WCAG_22_AA_TAGS } from './axe'
import { CleanFixture, MissingAccessibleNameFixture } from './fixtures/BrokenFixtures'

describe('axe-backed accessibility harness', () => {
  it('runs only the configured WCAG 2.2 AA rule tags', () => {
    expect(WCAG_22_AA_TAGS).toEqual(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
  })

  it('reports no automated violations for a labelled native control', async () => {
    const { container } = render(<CleanFixture />)
    await expectNoAxeViolations(container)
  })

  it('catches the deliberate missing-name violation with the real engine', async () => {
    const { container } = render(<MissingAccessibleNameFixture />)
    const results = await runAxe(container)

    expect(results.violations.map((violation) => violation.id)).toEqual(['button-name'])
    expect(results.violations[0]?.nodes).toHaveLength(1)
    await expect(expectNoAxeViolations(container)).rejects.toThrow(/button-name/i)
  })
})
