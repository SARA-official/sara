import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectNotColorOnly } from '../../../../test/a11y/helpers'
import { StatusBadge } from './Badge'

describe('Badge accessibility', () => {
  it('conveys status with text and a shape cue', async () => {
    const { container } = render(<StatusBadge status="blocked" translate={() => 'Blocked'} />)
    await expectNoAxeViolations(container)
    expect(() => expectNotColorOnly(screen.getByRole('status'), 'warning')).not.toThrow()
  })
})
