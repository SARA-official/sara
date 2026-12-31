import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, it, vi } from 'vitest'
import boardsMessages from '../../../messages/en/boards.json'
import { expectNoAxeViolations } from '../../../test/a11y/axe'
import { BoardCustomTypeDialog } from '@/features/boards/BoardCustomTypeDialog'

function renderDialog() {
  render(
    <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }}>
      <BoardCustomTypeDialog open onOpenChange={vi.fn()} onCreated={vi.fn()} />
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

describe('custom type authoring accessibility', { timeout: 30_000 }, () => {
  it('has no detectable violations on the form step', async () => {
    renderDialog()
    await screen.findByRole('dialog', { name: 'Create custom record type' })
    await expectNoAxeViolations(document.body)
  })

  it('has no detectable violations on the confirmation step', async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.type(screen.getByRole('textbox', { name: 'Singular name' }), 'Invoice')
    await user.type(screen.getByRole('textbox', { name: 'Plural name' }), 'Invoices')
    await user.click(screen.getByRole('button', { name: 'Review creation' }))
    await screen.findByRole('alertdialog', { name: 'Create this record type?' })
    await expectNoAxeViolations(document.body)
  })
})
