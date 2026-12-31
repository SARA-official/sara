import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { StatusDot } from './StatusDot'

describe('StatusDot accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <StatusDot tone="warning">Sign in again</StatusDot>
    )
    await expectNoAxeViolations(container)
  })
})
