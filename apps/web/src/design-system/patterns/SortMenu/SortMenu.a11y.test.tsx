import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { SortMenu } from './SortMenu'

describe('SortMenu accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <SortMenu label="Name" title="Sort" closeLabel="Close" sortLabel="Sort by" options={[{ value: 'name', label: 'Name' }]} value="name" onSortChange={() => undefined} open onOpenChange={() => undefined} />
    )
    await expectNoAxeViolations(container)
  })
})
