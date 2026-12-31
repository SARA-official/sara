import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { ActionRow, ActionRowList } from './ActionRow'

describe('ActionRow accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <ActionRowList label="File">
        <ActionRow icon="action.edit" label="Rename" description="The old name stays searchable" />
      </ActionRowList>
    )
    await expectNoAxeViolations(container)
  })
})
