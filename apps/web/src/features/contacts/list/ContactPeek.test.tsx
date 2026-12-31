import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ContactPeek } from './ContactPeek'

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values && Object.keys(values).length
      ? `${key}(${Object.entries(values)
          .map(([name, value]) => `${name}=${String(value)}`)
          .join(',')})`
      : key,
  useFormatter: () => ({ dateTime: (value: Date) => value.toISOString().slice(0, 10) }),
}))
vi.mock('@/lib/queries/contacts', () => ({
  ContactsScopeChangedError: class ContactsScopeChangedError extends Error {},
  useContactsV2Overview: () => ({
    probe: { error: null, data: null, refetch: vi.fn() },
    read: {
      error: null,
      data: {
        data: {
          contact_id: '00000000-0000-4000-8000-000000000001',
          summary: 'Server-provided summary',
          attention_items: [{ id: 'attention-1', code: 'waiting_on_us', evidence_href: null }],
          ready_items: [],
          traffic: {
            inbound: { value: 2, relation: 'exact' },
            outbound: { value: null, relation: 'unknown' },
          },
          quick_facts: [],
          previews: [
            {
              section: 'emails',
              items: [{ id: 'message-1', title: 'Follow up' }],
              count: { value: 1, relation: 'exact' },
              full_view_href: '/contacts/1?tab=communication',
            },
          ],
        },
        coverage: {
          quality: 'partial',
          reason_codes: [],
          sources: [],
          from: null,
          to: null,
          mail: {
            quality: 'complete_since',
            since: '2024-04-21T07:45:14.000Z',
            reason_code: null,
            accounts: [
              {
                account_id: 'a',
                provider: 'google',
                quality: 'complete_since',
                since: '2024-04-21T07:45:14.000Z',
                last_sync_at: '2026-09-20T10:00:00.000Z',
              },
            ],
          },
        },
      },
      refetch: vi.fn(),
    },
  }),
}))

describe('ContactPeek', () => {
  it('W03-A3-T04 renders the canonical overview and profile link, preserving unknown counts', () => {
    render(
      <ContactPeek
        id="00000000-0000-4000-8000-000000000001"
        identity={{ userId: 'user', activeTenantId: 'tenant' }}
        returnHref="/contacts"
        onClose={vi.fn()}
      />
    )
    expect(screen.getByText('Server-provided summary')).toBeInTheDocument()
    expect(screen.getByText('Follow up')).toBeInTheDocument()
    // C020: the preview is cut to four items, so the section's own count stands beside it --
    // otherwise a reader cannot tell whether what is listed is all there is.
    expect(screen.getByText('emails')).toBeInTheDocument()
    expect(screen.getByText('1')).toBeInTheDocument()
    expect(screen.getByText(/countUnknown/)).toBeInTheDocument()
    // Decision D2: the two traffic numbers carry the period they hold for, in the same line.
    expect(screen.getByText(/sinceClaim\(date=2024-04-21\)/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'peek.openProfile' })).toHaveAttribute(
      'href',
      '/contacts/00000000-0000-4000-8000-000000000001?return=%2Fcontacts'
    )
    expect(screen.getByRole('dialog', { name: 'slots.quickPeek' })).toBeInTheDocument()
  })

  it('W09-A2-T02 closes the modal with Escape and returns focus to its row action', async () => {
    const user = userEvent.setup()
    const id = '00000000-0000-4000-8000-000000000001'
    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" data-peek-contact-id={id} onClick={() => setOpen(true)}>
            Open peek
          </button>
          {open ? (
            <ContactPeek
              id={id}
              identity={{ userId: 'user', activeTenantId: 'tenant' }}
              returnHref="/contacts"
              onClose={() => setOpen(false)}
            />
          ) : null}
        </>
      )
    }
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: 'Open peek' })
    await user.click(trigger)
    expect(screen.getByRole('dialog', { name: 'slots.quickPeek' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(trigger).toHaveFocus()
    })
  })
})
