import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { PhoneFooterAction } from './PhoneFooterAction'

describe('PhoneFooterAction accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <PhoneFooterAction icon="action.create" label="New" emphasis="primary" />
    )
    await expectNoAxeViolations(container)
  })
})
