import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { ColorChoice } from './ColorChoice'

describe('ColorChoice accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <ColorChoice label="Colour" value="red" onValueChange={() => undefined} options={[{ value: 'red', label: 'Red', swatch: '#c00' }, { value: 'blue', label: 'Blue', swatch: '#00c' }]} />
    )
    await expectNoAxeViolations(container)
  })
})
