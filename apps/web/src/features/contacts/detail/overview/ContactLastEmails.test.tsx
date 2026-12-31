import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ContactLastEmails } from './ContactLastEmails'
import type { ContactsV2CommunicationRead } from '@/lib/api/contacts'

const id = '00000000-0000-4000-8000-000000000001'
const state = vi.hoisted(() => ({ response: null as unknown }))
vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTranslations: () => (key: string, values?: { count?: number }) =>
    values?.count === undefined ? key : `${key}:${values.count}`,
  useFormatter: () => ({ dateTime: () => 'exact-date', relativeTime: () => 'relative-date' }),
}))
vi.mock('@/lib/api/contacts', () => ({
  ContactsV2HttpError: class ContactsV2HttpError extends Error {},
}))
vi.mock('@/lib/queries/contacts', () => ({
  ContactsScopeChangedError: class ContactsScopeChangedError extends Error {},
  useContactsV2Communication: () => ({
    probe: { data: state.response, error: null, refetch: vi.fn() },
    read: { data: null, error: null, refetch: vi.fn() },
  }),
}))

function response(
  count:
    | { value: number; relation: 'exact' | 'lower_bound' }
    | { value: null; relation: 'unknown' },
  items: number
) {
  return {
    coverage: {
      quality:
        count.relation === 'unknown'
          ? 'unknown'
          : items < (count.value ?? 0)
            ? 'partial'
            : 'complete',
    },
    data: {
      count,
      items: Array.from({ length: items }, (_, index) => ({
        id: `message-${index}`,
        subject: `Subject ${index}`,
        direction: 'inbound',
        occurred_at: '2026-09-18T00:00:00Z',
        evidence_href: `/messages/${index}`,
      })),
    },
  } as ContactsV2CommunicationRead
}

describe('ContactLastEmails', () => {
  it('W08-A3-T01/T03 limits the preview to four and links to the complete view', () => {
    state.response = response({ value: 9, relation: 'lower_bound' }, 5)
    render(<ContactLastEmails contactId={id} identity={null} />)
    expect(screen.getAllByText(/Subject/)).toHaveLength(4)
    // A lower bound is announced as "at least", never as the exact total.
    expect(screen.getByText('countAtLeast:9')).toBeInTheDocument()
    expect(screen.getByText(/overview\.shown:4/)).toBeInTheDocument()
    expect(screen.getAllByRole('link', { name: 'overview.allTraffic' })[0]).toHaveAttribute(
      'href',
      `/contacts/${id}?tab=communication`
    )
  })

  it('W08-A3-T02 distinguishes verified empty from unknown', () => {
    state.response = response({ value: 0, relation: 'exact' }, 0)
    const { rerender } = render(<ContactLastEmails contactId={id} identity={null} />)
    expect(screen.getByText('overview.noEmails')).toBeInTheDocument()
    state.response = response({ value: null, relation: 'unknown' }, 0)
    rerender(<ContactLastEmails contactId={id} identity={null} />)
    expect(screen.queryByText('overview.noEmails')).not.toBeInTheDocument()
    expect(screen.getByText(/countUnknown/)).toBeInTheDocument()
    state.response = {
      ...response({ value: 0, relation: 'exact' }, 0),
      coverage: { quality: 'partial' },
    }
    rerender(<ContactLastEmails contactId={id} identity={null} />)
    expect(screen.queryByText('overview.noEmails')).not.toBeInTheDocument()
  })
})
