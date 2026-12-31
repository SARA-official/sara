import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import { ContactActivity } from '../ContactActivity'
import { ContactLinkedRecords } from '../LinkedRecords'
import { ContactWork } from '../ContactWork'
import { activityHref, chainCount, coverageNotes } from '../activity-format'

const mocks = vi.hoisted(() => ({
  calendar: vi.fn(),
  timeline: vi.fn(),
  records: vi.fn(),
  closedTasks: vi.fn(),
  work: vi.fn(),
}))

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values && 'count' in values ? `${key}:${values.count}` : key,
  useLocale: () => 'en',
}))
vi.mock('@/lib/queries/contacts', () => ({
  ContactsScopeChangedError: class ContactsScopeChangedError extends Error {},
}))
vi.mock('@/lib/queries/contacts-relations', () => ({
  sameRevision: <T,>(pages: T[]) => pages,
  useContactWork: mocks.work,
}))
vi.mock('@/lib/queries/contacts-activity', () => ({
  useContactCalendar: mocks.calendar,
  useContactTimeline: mocks.timeline,
  useContactLinkedRecords: mocks.records,
  useContactClosedTasks: mocks.closedTasks,
}))

const contactId = '00000000-0000-4000-8000-000000000001'
const scope = {
  tenant_id: '00000000-0000-4000-8000-000000000002',
  principal_id: '00000000-0000-4000-8000-000000000003',
  permission_revision: 'revision-1',
}
const read = {
  scope: {
    ...scope,
    workspace_id: null,
    perspective: 'personal',
    account_ids: [],
    applied_filters: {},
  },
  data: { id: contactId, capability: { read: true, write: true } },
} as unknown as ContactsV2DetailRead

function query<T>(pages: T[] | null, extra: Record<string, unknown> = {}) {
  return {
    data: pages ? { pages } : undefined,
    error: null,
    isPending: !pages,
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
    ...extra,
  }
}
function page(kind: string, items: unknown[], count: object, coverage: object, extra = {}) {
  return {
    kind,
    contact_id: contactId,
    items,
    count,
    next_cursor: null,
    coverage,
    scope,
    sources: [],
    ...extra,
  }
}
const meeting = (n: number, overrides: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-00000000010${n}`,
  title: `Meeting ${n}`,
  starts_at: '2026-09-01T08:00:00.000Z',
  ends_at: null,
  all_day: false,
  location: null,
  status: 'confirmed',
  contact_role: 'attendee',
  response_status: 'accepted',
  attendee_count: 3,
  provider: 'google',
  href: '/calendar?view=day&date=2026-09-01',
  ...overrides,
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.calendar.mockImplementation((_read, _id, when: string) =>
    query(
      [
        when === 'upcoming'
          ? page(
              'calendar',
              [],
              { value: 0, relation: 'lower_bound' },
              { quality: 'partial', reason_codes: ['calendar_sync_window'] },
              { when }
            )
          : page(
              'calendar',
              [meeting(1), meeting(2, { title: null, status: 'cancelled' })],
              { value: 30, relation: 'lower_bound' },
              { quality: 'partial', reason_codes: ['calendar_sync_window'] },
              { when }
            ),
      ],
      when === 'past' ? { hasNextPage: true } : {}
    )
  )
  mocks.timeline.mockReturnValue(
    query([
      page(
        'timeline',
        [],
        { value: 0, relation: 'exact' },
        { quality: 'complete', reason_codes: [] },
        { omitted_telemetry: 2 }
      ),
    ])
  )
})

describe('ContactActivity', () => {
  it('shows meetings with their own counts, says what the sync window hides and pages on', () => {
    render(<ContactActivity read={read} />)
    expect(mocks.calendar).toHaveBeenCalledWith(read, contactId, 'upcoming', true)
    expect(mocks.calendar).toHaveBeenCalledWith(read, contactId, 'past', true)
    // Upcoming: none in the synced part is not "none at all".
    expect(screen.getByText('calendarNoneSynced')).toBeInTheDocument()
    expect(screen.queryByText('calendarNoneUpcoming')).not.toBeInTheDocument()
    expect(screen.getByText('calendarNote.syncWindow')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /calendarWhenOption\.past/ }))
    expect(screen.getByRole('link', { name: 'Meeting 1' })).toHaveAttribute(
      'href',
      '/calendar?view=day&date=2026-09-01'
    )
    expect(screen.getByRole('link', { name: 'calendarUntitled' })).toBeInTheDocument()
    expect(screen.getByText(/calendarCancelled/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'calendarLoadMore' })).toBeInTheDocument()
    // A lower bound reads "at least", never a bare number.
    expect(screen.getByText('30+')).toBeInTheDocument()
  })

  it('never calls an unknown calendar empty', () => {
    mocks.calendar.mockReturnValue(
      query([
        page(
          'calendar',
          [],
          { value: null, relation: 'unknown' },
          { quality: 'unknown', reason_codes: ['contact_has_no_address'] },
          { when: 'upcoming' }
        ),
      ])
    )
    render(<ContactActivity read={read} />)
    expect(screen.getByText('calendarNote.noAddress')).toBeInTheDocument()
    expect(screen.queryByText(/calendarNone/)).not.toBeInTheDocument()
  })

  it('lists the typed timeline, a measured none, and the telemetry it leaves out', () => {
    render(<ContactActivity read={read} />)
    expect(screen.getByText('timelineNone')).toBeInTheDocument()
    expect(screen.getByText('timelineTelemetry:2')).toBeInTheDocument()
    mocks.timeline.mockReturnValue(
      query([
        page(
          'timeline',
          [
            {
              id: '00000000-0000-4000-8000-000000000201',
              source: 'timeline_event',
              type: 'task.created',
              occurred_at: '2026-09-01T08:00:00.000Z',
              title: 'Write a summary',
              status: 'backlog',
              direction: null,
              href: '/tasks/00000000-0000-4000-8000-000000000209',
            },
          ],
          { value: 1, relation: 'exact' },
          { quality: 'complete', reason_codes: [] },
          { omitted_telemetry: 0 }
        ),
      ])
    )
    render(<ContactActivity read={read} />)
    expect(screen.getByRole('link', { name: 'Write a summary' })).toHaveAttribute(
      'href',
      '/tasks/00000000-0000-4000-8000-000000000209'
    )
    expect(screen.queryByText(/notConnected/)).not.toBeInTheDocument()
  })
})

describe('ContactLinkedRecords', () => {
  it('lists linked records with origin and counts the kinds it cannot open', () => {
    mocks.records.mockReturnValue(
      query([
        page(
          'linked_records',
          [
            {
              id: '00000000-0000-4000-8000-000000000301',
              relationship_type: 'belongs_to',
              label: 'Company affiliation',
              direction: 'outgoing',
              target: {
                type: 'company',
                id: '00000000-0000-4000-8000-000000000302',
                name: 'Analytical Engines',
                href: '/companies/00000000-0000-4000-8000-000000000302',
              },
              source_method: 'deterministic',
              confidence: 'high',
              confidence_score: null,
              valid_from: null,
              valid_to: null,
              evidence_count: 0,
              created_at: '2026-05-09T00:00:00.000Z',
            },
          ],
          { value: 1, relation: 'exact' },
          { quality: 'partial', reason_codes: ['record_kinds_not_listed'] },
          {
            unresolved: [{ object_type: 'email_message', count: 2 }],
          }
        ),
      ])
    )
    render(<ContactLinkedRecords read={read} />)
    expect(screen.getByRole('link', { name: 'Analytical Engines' })).toHaveAttribute(
      'href',
      '/companies/00000000-0000-4000-8000-000000000302'
    )
    expect(screen.getByText(/recordMethod\.deterministic/)).toBeInTheDocument()
    expect(screen.getByText('recordsUnresolved')).toBeInTheDocument()
    expect(screen.queryByText('recordsNone')).not.toBeInTheDocument()
  })
})

describe('ContactWork', () => {
  const workPage = (source: string) => ({
    source,
    items: [],
    total: 0,
    next_offset: null,
    coverage: { quality: 'complete', sources: [source] },
  })

  it('adds the closed tasks, names the missing opportunity store, and anchors its lists', () => {
    mocks.work.mockImplementation((_read, _id, source: string) => query([workPage(source)]))
    mocks.closedTasks.mockReturnValue(
      query([
        page(
          'closed_tasks',
          [
            {
              id: '00000000-0000-4000-8000-000000000401',
              title: 'Send the offer',
              status: 'cancelled',
              completed_at: null,
              updated_at: '2026-09-02T00:00:00.000Z',
              href: '/tasks/00000000-0000-4000-8000-000000000401',
            },
          ],
          { value: 1, relation: 'exact' },
          { quality: 'complete', reason_codes: [] }
        ),
      ])
    )
    const { container } = render(<ContactWork read={read} />)
    expect(screen.getByRole('link', { name: 'Send the offer' })).toBeInTheDocument()
    expect(screen.getByText(/closedTaskStatus\.cancelled/)).toBeInTheDocument()
    expect(screen.getByText('opportunitiesAbsent')).toBeInTheDocument()
    expect(screen.queryByText(/notConnected/)).not.toBeInTheDocument()
    expect(container.querySelector('#contact-tasks')).not.toBeNull()
    expect(container.querySelector('#contact-proposals')).not.toBeNull()
  })
})

describe('activity presentation helpers', () => {
  it('takes the newest page’s count and opens only known in-app routes', () => {
    expect(chainCount([])).toBeNull()
    expect(
      chainCount([
        { count: { value: 30, relation: 'lower_bound' } },
        { count: { value: 31, relation: 'lower_bound' } },
      ])
    ).toEqual({ value: 31, relation: 'lower_bound' })
    expect(chainCount([{ count: { value: null, relation: 'unknown' } }])).toEqual({
      value: null,
      relation: 'unknown',
    })
    expect(activityHref('/notes?note=00000000-0000-4000-8000-000000000001')).not.toBeNull()
    expect(activityHref('//evil.example/notes')).toBeNull()
    expect(activityHref('/admin')).toBeNull()
    expect(coverageNotes(['calendar_sync_window', 'something_new'], 'calendar')).toEqual([
      'calendarNote.syncWindow',
      'activityUnknownReason',
    ])
    expect(coverageNotes(['record_kinds_not_listed'], 'linkedRecords')).toEqual([])
  })
})
