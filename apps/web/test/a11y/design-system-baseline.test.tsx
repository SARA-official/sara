import { render } from '@testing-library/react'

import { SaraIcon } from '@/design-system'

import { expectNoAxeViolations } from './axe'

describe('current design-system accessibility baseline', () => {
  it('has zero automated violations for the current renderable icon contract', async () => {
    const { container } = render(
      <div>
        <SaraIcon name="action.create" label="Create" />
        <SaraIcon name="status.success" decorative />
      </div>
    )

    const results = await expectNoAxeViolations(container)
    expect(results.violations).toHaveLength(0)
  })
})
