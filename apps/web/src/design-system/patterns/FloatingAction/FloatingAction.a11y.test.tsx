import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { FloatingAction } from './FloatingAction'

describe('FloatingAction accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <FloatingAction icon="action.create" label="Add files" />
    )
    await expectNoAxeViolations(container)
  })
})
