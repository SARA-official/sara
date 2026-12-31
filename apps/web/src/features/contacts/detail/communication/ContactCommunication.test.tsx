import { fireEvent, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ContactCommunication, latencyParts } from './ContactCommunication'
import { getContactsV2Communication } from '@/lib/api/contacts'
import {
  getContactCommunicationMetrics,
  getContactCommunicationPage,
} from '@/lib/api/contacts-communication'
import { getContactCommunicationCount } from '@/lib/api/contacts-relations'
import { catalogue } from '@/features/contacts/__tests__/catalogue'

const enCrm = catalogue('crm')

vi.mock('@/lib/auth-utils', () => ({
  getAuthHeaders: async () => ({ Authorization: 'Bearer test' }),
}))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://api.example.test' }))
vi.mock('@/lib/queries/contacts', () => ({
  useContactsV2Overview: vi.fn(() => ({ probe: { data: undefined }, read: { data: undefined } })),
}))
vi.mock('@/lib/queries/contacts-relations', () => ({ useContactCommunicationCounts: vi.fn() }))
vi.mock('@/lib/queries/contacts-communication', () => ({
  useContactCommunicationList: vi.fn(),
  useContactCommunicationMetrics: vi.fn(),
}))
vi.mock('@/lib/queries/outbound', () => ({
  useOutboundCapabilities: vi.fn(),
  useOutboundOpenSends: vi.fn(),
}))
vi.mock('../ContactComposeEntry', () => ({ requestContactCompose: vi.fn(() => true) }))

const { useContactsV2Overview } = await import('@/lib/queries/contacts')
const { useContactCommunicationCounts } = await import('@/lib/queries/contacts-relations')
const { useContactCommunicationList, useContactCommunicationMetrics } =
  await import('@/lib/queries/contacts-communication')
const { useOutboundCapabilities, useOutboundOpenSends } = await import('@/lib/queries/outbound')
const { requestContactCompose } = await import('../ContactComposeEntry')
const listHook = vi.mocked(useContactCommunicationList)
const countsHook = vi.mocked(useContactCommunicationCounts)
const metricsHook = vi.mocked(useContactCommunicationMetrics)
const overviewHook = vi.mocked(useContactsV2Overview)
const capabilityHook = vi.mocked(useOutboundCapabilities)
const sendsHook = vi.mocked(useOutboundOpenSends)
const compose = vi.mocked(requestContactCompose)
const id = '10000000-0000-4000-8000-000000000011'
const message = '10000000-0000-4000-8000-000000000501'
const thread = '10000000-0000-4000-8000-000000000401'
const account = '10000000-0000-4000-8000-000000000201'

function hook<T>(value: unknown): T {
  return value as T
}

function reply(overrides: Record<string, unknown> = {}) {
  return {
    message_id: message,
    thread_id: thread,
    subject: 'Actual subject',
    to: ['jane@example.test'],
    account_id: account,
    available: true,
    reason_code: null,
    ...overrides,
  }
}

function page(hasMore = true, itemOverrides: Record<string, unknown> = {}) {
  return {
    scope: {
      tenant_id: 'tenant',
      principal_id: 'user',
      workspace_id: null,
      perspective: 'personal',
      account_ids: ['account'],
      permission_revision: 'revision',
      applied_filters: { section: 'threads' },
    },
    coverage: {
      quality: 'partial',
      reason_codes: ['continuation_available'],
      sources: [{ source: 'email_message', quality: 'complete' }],
    },
    freshness: { state: 'current', generated_at: '2026-09-18T00:00:00Z', source_watermark: null },
    data: {
      items: [
        {
          id: 'thread-1',
          kind: 'threads',
          occurred_at: '2026-09-18T00:00:00Z',
          subject: 'Actual subject',
          direction: 'unknown',
          message_count_in_scope: 4,
          message_count_total: 6,
          metric_scope: 'filtered',
          evidence_href: `/emails?message=${message}`,
          evidence_kind: 'latest_message',
          reply: reply(),
          ...itemOverrides,
        },
      ],
      count: { relation: 'exact', value: 120 },
      page_info: {
        mode: 'cursor',
        page_size: 25,
        dataset_revision: 'revision-1',
        has_more: hasMore,
        next_cursor: hasMore ? 'next' : null,
      },
    },
  }
}

/** Core's count reads for the traffic card, keyed like `useContactCommunicationCounts`. */
function counts(
  values: Record<string, number> | null,
  accountIds = ['account'],
  mail?: Record<string, unknown>
) {
  const keys = [
    'messages',
    'inbound',
    'outbound',
    'threads',
    'workstreams',
    'cohorts',
    'connections',
  ]
  return Object.fromEntries(
    keys.map((key) => [
      key,
      {
        isPending: false,
        isError: false,
        refetch: vi.fn(),
        data: {
          scope: {
            tenant_id: 'tenant',
            principal_id: 'user',
            account_ids: accountIds,
            permission_revision: 'revision',
          },
          coverage: {
            quality: values ? 'complete' : 'unknown',
            reason_codes: values ? [] : ['source_unknown'],
            ...(mail ? { mail } : {}),
          },
          freshness: { state: 'current', source_watermark: null },
          data: values ? { count: { relation: 'exact', value: values[key] ?? 0 } } : null,
        },
      },
    ])
  ) as unknown as ReturnType<typeof useContactCommunicationCounts>
}

const insufficient = {
  state: 'insufficient_sample',
  median_seconds: null,
  sample_size: 1,
  reason_code: null,
}

/** Core's metrics read: the split in basis points and the two latency figures. */
function metrics(
  exchange: Record<string, unknown> | null,
  yours: Record<string, unknown> = insufficient,
  theirs: Record<string, unknown> = insufficient
) {
  return hook<ReturnType<typeof useContactCommunicationMetrics>>({
    isError: false,
    refetch: vi.fn(),
    data: {
      data: exchange && {
        contact_id: id,
        exchange,
        reply_latency: {
          definition: 'header_reply_pairs_v1',
          unit: 'seconds',
          min_sample: 3,
          yours,
          theirs,
        },
      },
    },
  })
}

function list(value: ReturnType<typeof page> | undefined, fetchNextPage = vi.fn()) {
  return hook<ReturnType<typeof useContactCommunicationList>>({
    probe: { data: value, isError: false },
    read: {
      data: value ? { pages: [value], pageParams: [null] } : undefined,
      fetchNextPage,
      isFetchingNextPage: false,
      isError: false,
    },
  })
}

function renderTab() {
  return render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ crm: enCrm }}>
      <ContactCommunication
        contactId={id}
        contactName="Jane Example"
        identity={{ userId: 'user', activeTenantId: 'tenant' }}
      />
    </NextIntlClientProvider>
  )
}

const full = { messages: 137, inbound: 118, outbound: 19, threads: 120, workstreams: 1, cohorts: 0 }

describe('Contact communication', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    capabilityHook.mockReturnValue(hook({ data: { can_compose: true, compose_reason_code: null } }))
    sendsHook.mockReturnValue(hook({ data: undefined, isError: false }))
    metricsHook.mockReturnValue(metrics(null))
    overviewHook.mockReturnValue(hook({ probe: { data: undefined }, read: { data: undefined } }))
  })

  it('serializes the selected scope and cursor without deriving date boundaries', async () => {
    const fetchMock = vi.fn(
      async (_url: string) => new Response(JSON.stringify(page()), { status: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)
    await getContactsV2Communication(id, {
      section: 'messages',
      perspective: 'personal',
      account_ids: ['a', 'b'],
      address_ids: ['address'],
      from_date: '2026-09-01',
      to_date: '2026-09-18',
      time_zone: 'Europe/Vienna',
      cursor: 'next',
    })
    const requestUrl = fetchMock.mock.calls[0]?.[0]
    if (typeof requestUrl !== 'string') throw new Error('Expected fetch to receive a URL')
    const url = new URL(requestUrl)
    expect(url.pathname).toBe(`/api/contacts/${id}/communication`)
    expect(url.searchParams.getAll('account_ids')).toEqual(['a', 'b'])
    expect(url.searchParams.getAll('address_ids')).toEqual(['address'])
    expect(url.searchParams.get('from_date')).toBe('2026-09-01')
    expect(url.searchParams.get('time_zone')).toBe('Europe/Vienna')
    expect(url.searchParams.get('cursor')).toBe('next')
  })

  it("keeps Core's reply context and drilldown kind when reading a page, and asks for metrics under the same filters", async () => {
    const fetchMock = vi.fn(
      async (_url: string) => new Response(JSON.stringify(page()), { status: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)
    const read = await getContactCommunicationPage(id, {
      section: 'threads',
      perspective: 'personal',
      address_ids: ['address'],
      from_date: '2026-09-01',
      time_zone: 'Europe/Vienna',
    })
    expect(read.data?.items[0]).toMatchObject({
      evidence_kind: 'latest_message',
      reply: { message_id: message, available: true },
    })
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            scope: page().scope,
            coverage: page().coverage,
            freshness: page().freshness,
            data: null,
          }),
          { status: 200 }
        )
    )
    await getContactCommunicationMetrics(id, { account_ids: ['a'], to_date: '2026-09-18' })
    const url = new URL(String(fetchMock.mock.calls[1]?.[0]))
    expect(url.pathname).toBe(`/api/contacts/${id}/communication/metrics`)
    expect(url.searchParams.getAll('account_ids')).toEqual(['a'])
    expect(url.searchParams.get('to_date')).toBe('2026-09-18')
    // A date without its zone is not sent as a zone; Core refuses dates without one.
    expect(url.searchParams.has('time_zone')).toBe(false)
  })

  it('asks Core for one direction under the same filters, with the time zone only for dates', async () => {
    const fetchMock = vi.fn(
      async (_url: string) => new Response(JSON.stringify(page()), { status: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)
    await getContactCommunicationCount(id, {
      section: 'messages',
      perspective: 'personal',
      address_ids: ['address'],
      time_zone: 'Europe/Vienna',
      direction: 'inbound',
    })
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]))
    expect(url.pathname).toBe(`/api/contacts/${id}/communication`)
    expect(url.searchParams.get('direction')).toBe('inbound')
    expect(url.searchParams.getAll('address_ids')).toEqual(['address'])
    expect(url.searchParams.has('time_zone')).toBe(false)
  })

  it("shows Core counts, Core's split in basis points and the cursor list for one filter", () => {
    const fetchNextPage = vi.fn()
    countsHook.mockReturnValue(counts(full))
    metricsHook.mockReturnValue(
      metrics({
        state: 'measured',
        inbound: { relation: 'exact', value: 118 },
        outbound: { relation: 'exact', value: 19 },
        ratio_bps: { inbound: 8613, outbound: 1387 },
      })
    )
    listHook.mockReturnValue(list(page(), fetchNextPage))
    renderTab()
    expect(screen.getByText('118')).toBeInTheDocument()
    expect(screen.getByText('19 to them')).toBeInTheDocument()
    expect(screen.getByText('118 from them')).toBeInTheDocument()
    const bar = screen.getByRole('img', { name: /19 to them, 118 from them/ })
    expect((bar.children[0] as HTMLElement).style.width).toBe('13.87%')
    expect((bar.children[1] as HTMLElement).style.width).toBe('86.13%')
    // Conversations open by default once Core can read the source.
    expect(screen.getByText('Actual subject')).toBeInTheDocument()
    expect(screen.getByTestId('communication-count')).toHaveTextContent('Showing 1 of 120')
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(fetchNextPage).toHaveBeenCalledOnce()
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2026-09-01' } })
    const filters = expect.objectContaining({
      from_date: '2026-09-01',
      time_zone: expect.any(String),
    })
    expect(countsHook).toHaveBeenLastCalledWith(expect.anything(), id, filters, true)
    expect(metricsHook).toHaveBeenLastCalledWith(expect.anything(), id, filters, true)
    expect(listHook).toHaveBeenLastCalledWith(expect.anything(), id, filters, true)
  })

  it('draws a split of mail synced so far and says so', () => {
    countsHook.mockReturnValue(counts(full))
    metricsHook.mockReturnValue(
      metrics({
        state: 'measured',
        inbound: { relation: 'lower_bound', value: 3 },
        outbound: { relation: 'lower_bound', value: 1 },
        ratio_bps: { inbound: 7500, outbound: 2500 },
      })
    )
    listHook.mockReturnValue(list(undefined))
    renderTab()
    expect(screen.getByRole('img')).toBeInTheDocument()
    expect(screen.getByText(/Shares of the emails synced so far/)).toBeInTheDocument()
  })

  it('shows reply latency only as Core measured it, and how many answers it rests on', () => {
    countsHook.mockReturnValue(counts(full))
    metricsHook.mockReturnValue(
      metrics(
        {
          state: 'measured',
          inbound: { relation: 'exact', value: 3 },
          outbound: { relation: 'exact', value: 3 },
          ratio_bps: { inbound: 5000, outbound: 5000 },
        },
        { state: 'measured', median_seconds: 7200, sample_size: 4, reason_code: null },
        { state: 'insufficient_sample', median_seconds: null, sample_size: 1, reason_code: null }
      )
    )
    listHook.mockReturnValue(list(undefined))
    renderTab()
    expect(screen.getByText('2 hours')).toBeInTheDocument()
    expect(screen.getByText('median of 4 answers')).toBeInTheDocument()
    expect(screen.getByText('1 matched answer')).toBeInTheDocument()
    expect(screen.getByTitle(/Only 1 answer can be matched/)).toBeInTheDocument()
    expect(latencyParts(600)).toEqual({ unit: 'minutes', value: 10 })
    expect(latencyParts(3 * 86_400)).toEqual({ unit: 'days', value: 3 })
  })

  it("answers a row through the page composer with Core's reply context", () => {
    countsHook.mockReturnValue(counts(full))
    listHook.mockReturnValue(list(page(false)))
    renderTab()
    expect(screen.getByRole('link', { name: 'Open latest email' })).toHaveAttribute(
      'href',
      `/emails?message=${message}`
    )
    fireEvent.click(screen.getByRole('button', { name: 'Reply to “Actual subject”' }))
    expect(compose).toHaveBeenCalledWith({
      contactId: id,
      reply: {
        messageId: message,
        threadId: thread,
        subject: 'Actual subject',
        to: ['jane@example.test'],
        accountId: account,
      },
    })
  })

  it('lists connections as the contacts on the same emails, each opening that contact', () => {
    countsHook.mockReturnValue(counts({ ...full, connections: 1 }))
    const contactId = '10000000-0000-4000-8000-000000000102'
    listHook.mockImplementation((_identity, _id, query) =>
      list(
        query.section === 'connections'
          ? page(false, {
              id: contactId,
              kind: 'connections',
              subject: 'Bob Builder',
              message_count_total: null,
              evidence_href: `/contacts/${contactId}`,
              evidence_kind: 'contact',
              reply: undefined,
            })
          : undefined
      )
    )
    renderTab()
    fireEvent.click(screen.getByRole('button', { name: /Connections/ }))
    expect(screen.getByText('Bob Builder')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open contact' })).toHaveAttribute(
      'href',
      `/contacts/${contactId}`
    )
    expect(
      screen.getByText(/Addresses that belong to no contact aren’t listed/)
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Reply to/ })).not.toBeInTheDocument()
  })

  it('says why a row cannot be answered instead of offering a dead button', () => {
    countsHook.mockReturnValue(counts(full))
    listHook.mockReturnValue(
      list(
        page(false, { reply: reply({ available: false, reason_code: 'sender_reauth_required' }) })
      )
    )
    renderTab()
    expect(screen.queryByRole('button', { name: /Reply to/ })).not.toBeInTheDocument()
    expect(
      screen.getByText('Can’t reply yet: reconnect the mailbox that received it.')
    ).toBeInTheDocument()
  })

  it("names Core's reason once when nothing can be written to this contact", () => {
    capabilityHook.mockReturnValue(
      hook({ data: { can_compose: false, compose_reason_code: 'contact_in_trash' } })
    )
    countsHook.mockReturnValue(counts(full))
    listHook.mockReturnValue(list(page(false)))
    renderTab()
    expect(screen.queryByRole('button', { name: /Reply to/ })).not.toBeInTheDocument()
    expect(
      screen.getByText(/Replies from here are off: This contact is in the trash/)
    ).toBeInTheDocument()
  })

  it("lists the unfinished sends with Core's exact counts and opens one on its delivery state", () => {
    countsHook.mockReturnValue(counts(full))
    listHook.mockReturnValue(list(undefined))
    const failed = {
      id: 'send-1',
      draft_id: 'draft-1',
      draft_version: 2,
      state: 'failed',
      subject: 'Offer',
      recipients: { to: [{ email: 'jane@example.test', name: null }], cc: [], bcc: [] },
      error: {
        code: 'PROVIDER_REJECTED',
        message: 'x',
        retry_after_seconds: null,
        http_status: 400,
      },
      updated_at: '2026-09-18T10:00:00.000Z',
    }
    sendsHook.mockReturnValue(
      hook({
        isError: false,
        hasNextPage: true,
        fetchNextPage: vi.fn(),
        data: {
          pages: [
            {
              items: [failed],
              total: 3,
              counts: {
                queued: 2,
                sending: 0,
                sent: 5,
                failed: 1,
                delivery_unknown: 0,
                cancelled: 0,
              },
              next_cursor: '1',
            },
          ],
        },
      })
    )
    renderTab()
    const card = screen.getByRole('region', { name: /Your emails to Jane Example/ })
    expect(within(card).getByText('2 waiting to be sent · 1 failed')).toBeInTheDocument()
    expect(within(card).getByText('Showing 1 of 3')).toBeInTheDocument()
    expect(within(card).getByText(/The mail provider rejected the message/)).toBeInTheDocument()
    fireEvent.click(within(card).getByRole('button', { name: 'Open' }))
    expect(compose).toHaveBeenCalledWith({
      contactId: id,
      draftId: 'draft-1',
      send: { id: 'send-1', state: 'failed' },
    })
  })

  it('shows dossier sources as unknown with a reason instead of "0+"', () => {
    countsHook.mockReturnValue(counts(full))
    listHook.mockReturnValue(list(undefined))
    const overview = (value: string | null, quality: string) =>
      hook<ReturnType<typeof useContactsV2Overview>>({
        probe: { data: undefined },
        read: {
          data: {
            coverage: { sources: [{ source: 'object_wiki', quality }] },
            data: { quick_facts: [{ code: 'wiki_source_count', value }] },
          },
        },
      })
    overviewHook.mockReturnValue(overview('0', 'partial'))
    const { unmount } = renderTab()
    expect(screen.queryByText('0+')).not.toBeInTheDocument()
    expect(
      screen.getByTitle('Not known yet: the dossier hasn’t covered its sources yet')
    ).toBeInTheDocument()
    unmount()
    overviewHook.mockReturnValue(overview('4', 'partial'))
    renderTab()
    expect(screen.getByText('4+')).toBeInTheDocument()
  })

  it('says no mailbox is connected instead of showing unknown mail figures', () => {
    countsHook.mockReturnValue(counts(null, []))
    listHook.mockReturnValue(list(undefined))
    renderTab()
    expect(screen.getByText(/No mailbox of yours is connected yet/)).toBeInTheDocument()
    expect(screen.queryByText('Emails from them')).not.toBeInTheDocument()
    expect(screen.queryByText('Your reply time')).not.toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('shows no split for an exchange of zero', () => {
    countsHook.mockReturnValue(
      counts({ messages: 0, inbound: 0, outbound: 0, threads: 0, workstreams: 0, cohorts: 0 })
    )
    metricsHook.mockReturnValue(
      metrics({
        state: 'no_exchange',
        inbound: { relation: 'exact', value: 0 },
        outbound: { relation: 'exact', value: 0 },
        ratio_bps: null,
      })
    )
    listHook.mockReturnValue(list(undefined))
    renderTab()
    expect(screen.getByText(/No direct emails between you in this scope/)).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  // Decision D2: "all time" alone would claim a completeness no mailbox has. The period the
  // mailboxes are complete for stands in the scope line, beside every KPI it governs.
  it('names the period the mailboxes are complete for, in the scope line', () => {
    countsHook.mockReturnValue(
      counts(full, ['account'], {
        quality: 'complete_since',
        since: '2024-04-21T07:45:14.000Z',
        reason_code: null,
        accounts: [
          {
            account_id: account,
            provider: 'google',
            quality: 'complete_since',
            since: '2024-04-21T07:45:14.000Z',
            last_sync_at: '2026-09-20T10:00:00.000Z',
          },
        ],
      })
    )
    listHook.mockReturnValue(list(page()))
    renderTab()
    expect(screen.getByText(/complete since/)).toBeInTheDocument()
  })

  it('says the numbers are lower bounds while a mailbox is behind', () => {
    countsHook.mockReturnValue(
      counts(full, ['account'], {
        quality: 'partial',
        since: null,
        reason_code: 'mail_sync_stale',
        accounts: [],
      })
    )
    listHook.mockReturnValue(list(page()))
    renderTab()
    expect(screen.getByText(/incomplete/)).toBeInTheDocument()
    expect(screen.queryByText(/complete since/)).toBeNull()
  })
})
