import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { ColorSwatch } from './ColorSwatch'

describe('ColorSwatch accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <span>
        <ColorSwatch color="green" /> VIP
      </span>
    )
    await expectNoAxeViolations(container)
  })
})
