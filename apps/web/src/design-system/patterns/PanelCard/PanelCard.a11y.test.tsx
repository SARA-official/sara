import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { PanelCard } from './PanelCard'

describe('PanelCard accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <PanelCard title="Accounts" icon="entity.integration" description="SARA reads these.">
        Content
      </PanelCard>
    )
    await expectNoAxeViolations(container)
  })
})
