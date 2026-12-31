import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { TabNav } from './TabNav'

describe('TabNav accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <TabNav label="Mail settings" items={[{ href: '/overview', label: 'Overview', current: true }, { href: '/rules', label: 'Rules' }]} />
    )
    await expectNoAxeViolations(container)
  })
})
