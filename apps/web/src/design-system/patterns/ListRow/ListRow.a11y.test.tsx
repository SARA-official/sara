import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { ListRow } from './ListRow'

describe('ListRow accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <>
        <ListRow title="Notes" preview="Two questions" meta="Yesterday" selected />
        <ListRow title="Transcript" href="/files/1" density="compact" />
      </>
    )
    await expectNoAxeViolations(container)
  })
})
