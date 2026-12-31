import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { EditableValue } from './EditableValue'

describe('EditableValue accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <EditableValue>Friday</EditableValue>
    )
    await expectNoAxeViolations(container)
  })
})
