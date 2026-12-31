import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { Alert } from './Alert'

describe('Alert accessibility', () => {
  it('has no axe violations in any tone', async () => {
    const { container } = render(
      <>
        {(['neutral', 'info', 'success', 'warning', 'danger'] as const).map((tone) => (
          <Alert key={tone} tone={tone} icon="status.info" title="Title" description="Description" />
        ))}
      </>
    )
    await expectNoAxeViolations(container)
  })
})
