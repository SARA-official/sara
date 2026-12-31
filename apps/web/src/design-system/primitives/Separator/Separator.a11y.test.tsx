import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { Separator } from './Separator'

describe('Separator accessibility', () => {
  it('keeps routine dividers out of the accessibility tree', async () => {
    const { container } = render(<Separator />)
    await expectNoAxeViolations(container)
  })
})
