import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import type { ContactsV2Detail, ContactsV2DetailRead } from '@/lib/api/contacts'
import { ContactTrashBanner } from './ContactTrashBanner'

// The stamp itself is covered by the formats test; here only which instant is shown matters.
vi.mock('@/i18n/formats', () => ({
  STAMP: {},
  formatDisplayStamp: (_locale: unknown, value: string) => new Date(value).toISOString(),
}))
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values && 'purgeAt' in values ? `${key}:${String(values.purgeAt)}` : key,
}))
vi.mock('@/lib/api/contacts', () => ({
  restoreContactsV2: vi.fn(),
  ContactsV2HttpError: class ContactsV2HttpError extends Error {},
}))
vi.mock('@/lib/queries/contacts', () => ({ invalidateContactsV2: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn() } }))

const purgeAt = '2026-10-01T00:00:00.000Z'

function trashedRead(capability: ContactsV2Detail['capability']): ContactsV2DetailRead {
  return {
    data: {
      id: '00000000-0000-4000-8000-000000000001',
      display_name: 'Ada Lovelace',
      record_version: 8,
      lifecycle: {
        state: 'trash',
        deleted_at: '2026-09-01T00:00:00.000Z',
        deleted_by: '00000000-0000-4000-8000-000000000009',
        purge_at: purgeAt,
      },
      capability,
    },
  } as unknown as ContactsV2DetailRead
}

function renderBanner(read: ContactsV2DetailRead) {
  const client = new QueryClient()
  return render(
    <QueryClientProvider client={client}>
      <ContactTrashBanner read={read} identity={null} />
    </QueryClientProvider>
  )
}

const base = { read: true, write: false, manage: false, binding_state: 'ready' as const }

describe('D-2 trash banner', () => {
  it('tells a read-only role that its role, not the deadline, keeps it from restoring', () => {
    renderBanner(trashedRead({ ...base, reason_code: 'role_read_only', action_types: [] }))
    expect(screen.getByText('bannerRoleReadOnly')).toBeInTheDocument()
    expect(screen.getByText(`bannerDeadline:${purgeAt}`)).toBeInTheDocument()
    expect(screen.queryByText(/bannerExpired|bannerRestorable/)).not.toBeInTheDocument()
    // Nothing is offered that Core would refuse.
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('offers restore to a writer before the deadline', () => {
    renderBanner(
      trashedRead({ ...base, reason_code: 'contact_in_trash', action_types: ['restore'] })
    )
    expect(screen.getByText(`bannerRestorable:${purgeAt}`)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'restore' })).toBeEnabled()
  })

  it('says the deadline passed for a writer after it', () => {
    renderBanner(trashedRead({ ...base, reason_code: 'restore_expired', action_types: [] }))
    expect(screen.getByText(`bannerExpired:${purgeAt}`)).toBeInTheDocument()
    expect(screen.queryByText('bannerRoleReadOnly')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'restore' })).toBeDisabled()
  })
})
