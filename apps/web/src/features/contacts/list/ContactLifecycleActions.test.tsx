import { render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { catalogue } from '@/features/contacts/__tests__/catalogue'
import { ContactLifecycleActions } from './ContactLifecycleActions'

const messages = { crm: catalogue('crm') }

/** The component reads its own labels from the catalogue, so it renders inside the provider. */
function renderWithCopy(element: ReactElement) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="Europe/Vienna">
      {element}
    </NextIntlClientProvider>
  )
}

describe('ContactLifecycleActions', () => {
  it('locks ordinary actions for a trashed contact and uses restore capability', () => {
    const onRestore = vi.fn()
    renderWithCopy(
      <ContactLifecycleActions
        lifecycle={{
          state: 'trash',
          canRestore: true,
          capability: { write: true, action_types: ['restore'] },
        }}
        onDelete={vi.fn()}
        onRestore={onRestore}
      />
    )
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(/in Trash/i)
    expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled()
  })

  it('does not offer restore when the server capability is missing', () => {
    renderWithCopy(
      <ContactLifecycleActions
        lifecycle={{
          state: 'trash',
          canRestore: false,
          capability: { write: true, action_types: [] },
        }}
        onRestore={vi.fn()}
      />
    )
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled()
  })
})
