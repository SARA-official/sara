import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ContactOverview } from './ContactOverview'
import type { ContactsV2Detail, ContactsV2OverviewRead } from '@/lib/api/contacts'

const id = '00000000-0000-4000-8000-000000000001'
const state = vi.hoisted(() => ({ response: null as unknown }))
vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useFormatter: () => ({
    dateTime: (value: Date) => value.toISOString().slice(0, 10),
  }),
  useTranslations: () => {
    const translate = (key: string, values?: { count?: number; window?: string }) =>
      values?.window !== undefined
        ? `${key}:${values.window}`
        : values?.count === undefined
          ? key
          : `${key}:${values.count}`
    // next-intl's `t.has`; the components ask before showing an optional code-keyed sentence.
    translate.has = (key: string) => !key.includes('unmapped')
    return translate
  },
}))
vi.mock('@/lib/queries/contacts', () => ({
  ContactsScopeChangedError: class ContactsScopeChangedError extends Error {},
  useContactsV2Overview: () => ({
    probe: { data: state.response, error: null, refetch: vi.fn() },
    read: { data: state.response, error: null, refetch: vi.fn() },
  }),
}))
vi.mock('@/lib/api/contacts', () => ({
  ContactsV2HttpError: class ContactsV2HttpError extends Error {},
}))
vi.mock('./ContactLastEmails', () => ({
  ContactLastEmails: () => <section data-testid="last-emails" />,
}))
vi.mock('./ContactProposalDetail', () => ({
  ContactProposalDetail: () => <section data-testid="proposal-detail" />,
}))

const contact = {
  id,
  display_name: 'Ada Example',
  formality: null,
  preferred_language: 'en',
} as ContactsV2Detail
const base = {
  data: {
    contact_id: id,
    summary: 'Verified wiki statement',
    attention_items: [{ id: 'a1', code: 'waiting_for_us', evidence_href: '/api/evidence' }],
    ready_items: [
      { id: 'proposal:p1', proposal_id: 'p1', code: 'proposal_pending', capability: 'ready' },
    ],
    traffic: {
      inbound: { value: 0, relation: 'exact' },
      outbound: { value: null, relation: 'unknown' },
    },
    quick_facts: [],
    previews: [
      {
        section: 'proposals',
        items: [{ id: 'p1', title: 'Real proposal' }],
        count: { value: 2, relation: 'lower_bound' },
        full_view_href: '/api/proposals',
      },
    ],
  },
  coverage: {
    quality: 'partial',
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
    sources: [
      { source: 'object_wiki', quality: 'complete' },
      { source: 'contact_waiting_assessment', quality: 'partial' },
      { source: 'communication_metrics', quality: 'partial' },
      { source: 'contacts_work', quality: 'partial' },
    ],
  },
  scope: { tenant_id: '00000000-0000-4000-8000-000000000002' },
} as unknown as ContactsV2OverviewRead

function withTraffic(traffic: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    ...base,
    data: { ...(base as unknown as { data: object }).data, traffic, ...extra },
  } as unknown as ContactsV2OverviewRead
}

describe('ContactOverview', () => {
  // Decision D2: "last 90 days" alone would read as a complete 90 days. The traffic card says
  // from when its mailboxes are actually complete, in the card head, beside the two counts.
  it('puts the mail window in the traffic head, next to the two counts', () => {
    state.response = withTraffic({
      inbound: { value: 1, relation: 'exact' },
      outbound: { value: 3, relation: 'exact' },
      ratio_bps: { inbound: 2500, outbound: 7500 },
    })
    render(<ContactOverview contact={contact} identity={null} />)
    expect(screen.getByText(/trafficWindowSince:sinceClaim/)).toBeInTheDocument()
  })

  it('states the needs-you count Core measured, not the items it happens to hold', async () => {
    // One item is on screen; Core counted four of this viewer's own across every source. Counting
    // the listed ones would print 1 (C070) -- and "1" would read as "one thing needs you".
    state.response = withTraffic(
      { inbound: { value: 0, relation: 'exact' }, outbound: { value: 0, relation: 'exact' } },
      {
        attention_items: [
          {
            id: 'a1',
            code: 'waiting_for_us',
            evidence_href: '/api/evidence',
            owner_ref: 'user-1',
            action: { code: 'review_waiting', target_ref: `contact:${id}`, href: '/contacts' },
          },
        ],
        needs_you_count: { value: 4, relation: 'exact' },
      }
    )
    render(
      <ContactOverview
        contact={contact}
        identity={{ userId: 'user-1', activeTenantId: 'tenant-1' }}
      />
    )
    expect(await screen.findByText('4')).toBeInTheDocument()
  })

  it('draws the exchange share Core states and computes none of its own', () => {
    state.response = withTraffic({
      inbound: { value: 1, relation: 'exact' },
      outbound: { value: 3, relation: 'exact' },
      ratio_bps: { inbound: 2500, outbound: 7500 },
    })
    const { container } = render(<ContactOverview contact={contact} identity={null} />)
    const widths = [...container.querySelectorAll('[aria-hidden] > span')].map(
      (element) => (element as HTMLElement).style.width
    )
    expect(widths.filter(Boolean)).toEqual(['75%', '25%'])
    expect(screen.getByText('fromYou:3')).toBeInTheDocument()
  })

  it('says nothing was exchanged only for two exact zeros, and draws no share without Core’s', () => {
    state.response = withTraffic({
      inbound: { value: 0, relation: 'exact' },
      outbound: { value: 0, relation: 'exact' },
      ratio_bps: null,
    })
    const { unmount } = render(<ContactOverview contact={contact} identity={null} />)
    expect(screen.getByText('noExchange')).toBeInTheDocument()
    unmount()
    state.response = withTraffic({
      inbound: { value: 2, relation: 'exact' },
      outbound: { value: 1, relation: 'exact' },
    })
    render(<ContactOverview contact={contact} identity={null} />)
    expect(screen.queryByText(/fromYou|fromThem|noExchange/)).not.toBeInTheDocument()
  })

  it('names a source missing from Core’s answer precisely, never with a wave label', () => {
    state.response = {
      ...base,
      coverage: {
        ...(base as unknown as { coverage: object }).coverage,
        sources: [{ source: 'contact_waiting_assessment', quality: 'complete' }],
      },
    }
    render(<ContactOverview contact={contact} identity={null} />)
    expect(screen.getAllByText('detail3.overview.sourceMissing').length).toBeGreaterThan(0)
    expect(screen.queryByText(/notConnected/)).not.toBeInTheDocument()
  })

  it('links a ready proposal to its row in the full list and drops the dead no-action branch', () => {
    state.response = withTraffic(
      (base as unknown as { data: { traffic: object } }).data.traffic as Record<string, unknown>,
      {
        ready_items: [
          {
            id: 'proposal:p1',
            proposal_id: 'p1',
            code: 'proposal_proposed',
            capability: 'ready',
            href: `/contacts/${id}?tab=data#proposal-p1`,
          },
          { id: 'other:1', code: 'something_else', capability: 'unavailable' },
        ],
      }
    )
    render(<ContactOverview contact={contact} identity={null} />)
    expect(screen.getByRole('link', { name: 'proposalInList' })).toHaveAttribute(
      'href',
      `/contacts/${id}?tab=data#proposal-p1`
    )
    expect(screen.queryByText('overview.proposalActionsUnavailable')).not.toBeInTheDocument()
  })

  it('W08-A3-T01/T02 shows sourced facts and distinct zero, unknown, partial and unbound states', () => {
    state.response = base
    render(<ContactOverview contact={contact} identity={null} />)
    expect(screen.getByText('Verified wiki statement')).toBeInTheDocument()
    // Exact zero stays a measured 0; unknown is "?" with its reason, never 0.
    expect(screen.getByText('0')).toBeInTheDocument()
    expect(screen.getByText('trafficUnknown')).toBeInTheDocument()
    // Lower bounds are announced as "at least": the partial preview and the partial ready list.
    expect(screen.getByText('countAtLeast:2')).toBeInTheDocument()
    expect(screen.getByText('countAtLeast:1')).toBeInTheDocument()
    // No exchange bar is drawn from an unknown count.
    expect(screen.queryByText(/fromYou|fromThem|noExchange/)).not.toBeInTheDocument()
    // A partial waiting assessment never claims that nothing needs you.
    expect(screen.queryByText('nothingNeedsYou')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'openDraft' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /proposal/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /accept|reject|snooze/i })).not.toBeInTheDocument()
  })

  it('D-2 offers each open draft as "Continue draft" into the composer, and shows Core’s total', () => {
    const draftId = '00000000-0000-4000-8000-0000000000d1'
    state.response = withTraffic(
      (base as unknown as { data: { traffic: object } }).data.traffic as Record<string, unknown>,
      {
        ready_items: [
          {
            id: `draft:${draftId}`,
            code: 'outbound_draft',
            capability: 'ready',
            detail: 'Ada <ada@example.test>',
            href: `/contacts/${id}?compose=${draftId}`,
            actions: ['continue'],
          },
          // Only Core's exact in-app composer shape becomes a link.
          {
            id: 'draft:foreign',
            code: 'outbound_draft',
            capability: 'ready',
            title: 'Foreign',
            href: 'https://evil.example/?compose=1',
          },
        ],
        ready_count: { value: 19, relation: 'exact' },
        previews: [
          {
            section: 'drafts',
            items: [],
            count: { value: 1, relation: 'exact' },
            full_view_href: `/contacts/${id}?compose=new`,
          },
        ],
      }
    )
    render(<ContactOverview contact={contact} identity={null} />)
    const links = screen.getAllByRole('link', { name: 'continueDraft' })
    expect(links).toHaveLength(1)
    expect(links[0]).toHaveAttribute('href', `/contacts/${id}?compose=${draftId}`)
    // A draft without a subject is named as such, never by its code.
    expect(screen.getByText('drafts.noSubject')).toBeInTheDocument()
    expect(screen.queryByText('outbound_draft')).not.toBeInTheDocument()
    expect(screen.getByText('draftTo')).toBeInTheDocument()
    expect(screen.getByText('overview.drafts')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'seeAll' })).toHaveAttribute(
      'href',
      `/contacts/${id}?compose=new`
    )
    // Core's total of everything ready, not the two items listed here.
    expect(screen.getByText('19')).toBeInTheDocument()
  })

  it('W08-A3-T03 links to the complete dossier and communication tab', () => {
    state.response = base
    render(<ContactOverview contact={contact} identity={null} />)
    expect(screen.getByRole('link', { name: /overview\.readDossier/ })).toHaveAttribute(
      'href',
      `/contacts/${id}?tab=dossier`
    )
    expect(screen.getByRole('link', { name: 'overview.allTraffic' })).toHaveAttribute(
      'href',
      `/contacts/${id}?tab=communication`
    )
  })

  it('W08-A3-T02 mounts the local proposal detail only for a signed-in identity', () => {
    state.response = base
    render(
      <ContactOverview contact={contact} identity={{ userId: 'user-1', activeTenantId: null }} />
    )
    fireEvent.click(screen.getByRole('button', { name: 'openDraft' }))
    expect(screen.getByTestId('proposal-detail')).toBeInTheDocument()
  })
  // Decision D3: a waiting state SARA derived itself must show its reasoning - which rule fired,
  // which message it read and since when - so the reader can check it instead of trusting it.
  it('D3 shows the rule, the time and who derived a waiting item', () => {
    state.response = {
      ...base,
      data: {
        ...(base as unknown as { data: { attention_items: unknown } }).data,
        attention_items: [
          {
            id: `waiting:${id}:us`,
            code: 'waiting_for_us',
            evidence_href: `/api/contacts/${id}/waiting-assessments`,
            owner_ref: 'user-1',
            action: {
              code: 'review_waiting',
              target_ref: `contact:${id}`,
              href: `/contacts/${id}?tab=communication`,
            },
            derived_by: 'rule_v1',
            reason_code: 'rule_v1.inbound_request_overdue',
            waiting_since: '2026-03-05T09:00:00.000Z',
            due_at: '2026-03-09T23:00:00.000Z',
            source_refs: ['email_message:m1', 'pattern:de.koennten_sie'],
          },
        ],
      },
    } as unknown as ContactsV2OverviewRead
    render(
      <ContactOverview contact={contact} identity={{ userId: 'user-1', activeTenantId: null }} />
    )
    expect(screen.getByText('overview.waitingForUs')).toBeInTheDocument()
    const why = screen.getByText(/waiting\.reason\.rule_v1\.inbound_request_overdue/)
    expect(why).toHaveTextContent('waiting.since')
    expect(why).toHaveTextContent('waiting.derivedBy.rule_v1')
  })

  it('D3 names why a waiting state is unknown instead of showing an empty card', () => {
    state.response = {
      ...base,
      coverage: {
        ...(base as unknown as { coverage: object }).coverage,
        reason_codes: ['source_incomplete'],
      },
    } as unknown as ContactsV2OverviewRead
    render(<ContactOverview contact={contact} identity={null} />)
    expect(screen.getByText('waiting.unknown.source_incomplete')).toBeInTheDocument()
    expect(screen.queryByText('nothingNeedsYou')).not.toBeInTheDocument()
  })
})
