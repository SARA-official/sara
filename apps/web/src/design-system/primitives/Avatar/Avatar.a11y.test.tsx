import { render, screen } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectAccessibleName } from '../../../../test/a11y/helpers'
import { Avatar } from './Avatar'

describe('Avatar accessibility', () => {
  it('exposes one accessible name when standalone', async () => {
    const { container } = render(<Avatar name="Ada Lovelace" />)
    await expectNoAxeViolations(container)
    expectAccessibleName(screen.getByRole('img'))
  })
})
