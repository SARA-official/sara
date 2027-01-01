import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { PreviewList, PreviewRow } from './PreviewRow'

describe('PreviewRow accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = render(
      <>
        <PreviewList role="listbox" aria-label="Mail">
          <PreviewRow role="option" aria-selected unread unreadLabel="Unread" heading="Sender" subject="Subject" date="31.12." />
        </PreviewList>
        <PreviewList>
          <PreviewRow pressable heading="Note" preview="Text" date="30.12." />
        </PreviewList>
      </>
    )
    await expectNoAxeViolations(container)
  })
})
