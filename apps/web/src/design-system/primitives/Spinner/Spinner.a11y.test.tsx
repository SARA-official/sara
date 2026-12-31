import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { Spinner } from './Spinner'

describe('Spinner accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <Spinner label="Synchronising" />
    )
    await expectNoAxeViolations(container)
  })
})
