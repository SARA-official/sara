import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { Slider } from './Slider'

describe('Slider accessibility', () => {
  it('has no axe violations with a named thumb', async () => {
    const { container } = render(<Slider defaultValue={[30]} thumbLabel="Importance" />)
    await expectNoAxeViolations(container)
  })
})
