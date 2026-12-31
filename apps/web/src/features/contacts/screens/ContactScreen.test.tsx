import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ContactScreen } from './ContactScreen'

const contactId = '00000000-0000-4000-8000-000000000001'
const targetId = '00000000-0000-4000-8000-000000000002'
const navigation = vi.hoisted(() => ({
  search: 'tab=dossier',
  replace: vi.fn(),
  details: {} as Record<string, unknown>,
  errors: {} as Record<string, unknown>,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: navigation.replace }),
  useSearchParams: () => new URLSearchParams(navigation.search),
}))
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}))
vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
  useFormatter: () => ({ dateTime: (value: Date) => value.toISOString().slice(0, 10) }),
}))
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({}) }))
vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => ({ user: null }) }))
vi.mock('@/lib/activity/destination', () => ({ useActivityDestination: vi.fn() }))
vi.mock('@/lib/queries/contacts', () => ({
  ContactsScopeChangedError: class ContactsScopeChangedError extends Error {},
  invalidateContactsV2: vi.fn(),
  useContactsV2Overview: () => ({ probe: { data: null }, read: { data: null } }),
  useContactsV2Detail: (_identity: unknown, id: string) => ({
    probe: { error: navigation.errors[id] ?? null, data: null, refetch: vi.fn() },
    read: { error: null, data: navigation.details[id] ?? null, refetch: vi.fn() },
  }),
}))
vi.mock('@/lib/api/contacts', () => ({
  ContactsV2HttpError: class ContactsV2HttpError extends Error {
    constructor(public readonly status: number) {
      super(String(status))
    }
  },
}))
vi.mock('../detail/ContactHeader', () => ({ ContactHeader: () => <div>Contact header</div> }))
vi.mock('../detail/overview/ContactOverview', () => ({ ContactOverview: () => <section data-testid="contact-overview" /> }))
vi.mock('../detail/dossier/ContactDossier', () => ({
  ContactDossier: ({ contactId: id }: { contactId: string }) => (
    <section data-testid="contact-dossier" data-contact-id={id} />
  ),
}))
vi.mock('../editors/ContactEditor', () => ({ ContactEditor: () => null }))
vi.mock('../labels/ContactLabelsEditor', () => ({ ContactLabelsEditor: () => null }))

function read(detail: Record<string, unknown>) {
  return {
    data: {
      id: contactId,
      display_name: 'Test Contact',
      record_version: 1,
      lifecycle: { state: 'active' },
      capability: { read: true, write: true, action_types: [] },
      labels: [],
      ...detail,
    },
    availability: { state: 'ready' },
    coverage: { quality: 'unknown' },
    freshness: { state: 'current' },
  }
}

beforeEach(async () => {
  navigation.search = 'tab=dossier'
  navigation.replace.mockReset()
  navigation.details = { [contactId]: read({}) }
  navigation.errors = {}
})

describe('ContactScreen dossier tab', () => {
  it('mounts one dossier inside the active tab without dossier feature slots', () => {
    render(<ContactScreen id={contactId} />)

    const dossier = screen.getByTestId('contact-dossier')
    expect(dossier).toHaveAttribute('data-contact-id', contactId)
    expect(dossier.closest('[role="tabpanel"]')).toHaveAttribute('data-state', 'active')
    expect(screen.getAllByTestId('contact-dossier')).toHaveLength(1)
    expect(screen.queryByText('slots.chapters')).not.toBeInTheDocument()
    expect(screen.queryByText('slots.sources')).not.toBeInTheDocument()
    expect(screen.queryByText('slots.history')).not.toBeInTheDocument()
  })

  it('does not mount the dossier when another tab is active', () => {
    navigation.search = 'tab=overview'
    render(<ContactScreen id={contactId} />)

    expect(screen.queryByTestId('contact-dossier')).not.toBeInTheDocument()
  })
})

describe('C002 detail states', () => {
  it('shows the not-found state for a Core 404, not a read error with Retry', async () => {
    const { ContactsV2HttpError } = await import('@/lib/api/contacts')
    navigation.details = {}
    navigation.errors = { [contactId]: new ContactsV2HttpError(404) }
    render(<ContactScreen id={contactId} />)
    expect(screen.getByRole('heading', { name: 'title' })).toBeInTheDocument()
    expect(screen.getByText('body')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /back/ })).toHaveAttribute('href', '/contacts')
    expect(screen.queryByText('readError')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'retry' })).not.toBeInTheDocument()
  })

  it('opens the contact a merged-away record became, keeping the tab and naming the source', () => {
    navigation.search = 'tab=data&return=%2Fcontacts'
    navigation.details = {
      [contactId]: read({
        merged_into: { id: targetId, merged_at: '2026-09-10T08:00:00.000Z', state: 'active' },
      }),
    }
    render(<ContactScreen id={contactId} />)
    expect(navigation.replace).toHaveBeenCalledWith(
      `/contacts/${targetId}?tab=data&return=%2Fcontacts&mergedFrom=${contactId}`,
      { scroll: false }
    )
    // The old record's tabs are not shown while it is being left.
    expect(screen.queryByTestId('contact-dossier')).not.toBeInTheDocument()
    expect(screen.getByText(/merged\.redirecting|redirecting/)).toBeInTheDocument()
  })

  it('says a merge target is gone without redirecting, and keeps the history read-only', () => {
    navigation.details = {
      [contactId]: read({
        merged_into: { id: targetId, merged_at: '2026-09-10T08:00:00.000Z', state: 'missing' },
      }),
    }
    render(<ContactScreen id={contactId} />)
    expect(navigation.replace).not.toHaveBeenCalled()
    expect(
      screen.getByText('targetMissing:{"name":"Test Contact","date":"2026-09-10"}')
    ).toBeInTheDocument()
    expect(screen.getByTestId('contact-dossier')).toBeInTheDocument()
  })

  it('names the merged-away contact on the target only when its redirect really ends here', () => {
    navigation.search = `tab=dossier&mergedFrom=${targetId}`
    navigation.details = {
      [contactId]: read({}),
      [targetId]: {
        ...read({
          id: targetId,
          display_name: 'Old Record',
          merged_into: { id: contactId, merged_at: '2026-09-10T08:00:00.000Z', state: 'active' },
        }),
      },
    }
    const { unmount } = render(<ContactScreen id={contactId} />)
    expect(
      screen.getByText('redirected:{"name":"Old Record","date":"2026-09-10"}')
    ).toBeInTheDocument()
    unmount()
    // A hand-edited mergedFrom pointing at an unrelated contact says nothing.
    navigation.details = {
      [contactId]: read({}),
      [targetId]: read({ id: targetId, display_name: 'Unrelated' }),
    }
    render(<ContactScreen id={contactId} />)
    expect(screen.queryByText(/redirected/)).not.toBeInTheDocument()
  })
})
