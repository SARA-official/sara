import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectNotColorOnly } from '../../../../test/a11y/helpers'
import { EmptyState } from './EmptyState'

describe('EmptyState accessibility', () => {
  it('announces truthful state without relying on colour', async () => {
    const { container } = render(
      <EmptyState
        state="failure"
        title="Could not load records"
        description="Try again or contact support."
        errorCode="RECORDS_READ_FAILED"
      />
    )
    await expectNoAxeViolations(container)
    expect(() => expectNotColorOnly(screen.getByRole('alert'), 'failure')).not.toThrow()
  })
})
