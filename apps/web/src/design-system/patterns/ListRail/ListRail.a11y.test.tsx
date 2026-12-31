import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { ListRail, ListRailGroup, ListRailHint, ListRailItem } from './ListRail'

describe('ListRail accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <ListRail label="Contacts">
        <ListRailGroup heading="Labels" collapsible>
          <ListRailItem label="All" count={12} current />
          <ListRailItem label="Link" href="/contacts" />
        </ListRailGroup>
        <ListRailHint>Counts follow the search.</ListRailHint>
      </ListRail>
    )
    await expectNoAxeViolations(container)
  })
})
