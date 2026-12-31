import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { FilterMenu, FilterMenuGroup } from './FilterMenu'

describe('FilterMenu accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <FilterMenu label="Filter" title="Filter" closeLabel="Close" activeCount={1} open onOpenChange={() => undefined}>
        <FilterMenuGroup label="Status" value={['open']} onValueChange={() => undefined} options={[{ value: 'open', label: 'Open' }]} />
      </FilterMenu>
    )
    await expectNoAxeViolations(container)
  })
})
