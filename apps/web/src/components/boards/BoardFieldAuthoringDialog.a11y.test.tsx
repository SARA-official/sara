import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, it, vi } from 'vitest'
import boardsMessages from '../../../messages/en/boards.json'
import { expectNoAxeViolations } from '../../../test/a11y/axe'
import { BoardFieldAuthoringDialog } from '@/features/boards/BoardFieldAuthoringDialog'
import { FIXTURE_BOARD_ID, TASK_TYPE_ID } from './__tests__/entity-schema-fixture'

function renderDialog() {
  render(
    <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }}>
      <BoardFieldAuthoringDialog
        boardId={FIXTURE_BOARD_ID}
        entityTypeId={TASK_TYPE_ID}
        open
        onOpenChange={vi.fn()}
        onSaved={vi.fn()}
      />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
})

describe('Board field authoring accessibility', { timeout: 30_000 }, () => {
  it('has no detectable violations on the type chooser', async () => {
    renderDialog()
    await screen.findByRole('dialog', { name: 'Add a property' })
    await expectNoAxeViolations(document.body)
  })

  it('has no detectable violations on the property details step', async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByRole('button', { name: 'Text' }))
    await user.type(screen.getByRole('textbox', { name: 'Property name' }), 'Effort')
    await expectNoAxeViolations(document.body)
  })
})
