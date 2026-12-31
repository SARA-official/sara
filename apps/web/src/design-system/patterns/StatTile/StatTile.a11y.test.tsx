import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { StatTile } from './StatTile'

describe('StatTile accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <>
        <StatTile label="Open tasks" value="31" hint="4 due" />
        <StatTile label="Blocked" value="2" onSelect={() => undefined} pressed={false} />
      </>
    )
    await expectNoAxeViolations(container)
  })
})
