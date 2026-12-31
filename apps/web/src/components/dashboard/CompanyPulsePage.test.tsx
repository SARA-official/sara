import { render, screen } from '@testing-library/react'
import { useQuery } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CompanyPulseResponse } from '@sara/contracts'
import {
  ActivityIntelligenceRequestError,
  isActivityIntelligenceForbidden,
} from '@/lib/api/activity-intelligence'
import { CompanyPulsePage } from './CompanyPulsePage'

vi.mock('@tanstack/react-query', () => ({ useQuery: vi.fn() }))

const pulse: CompanyPulseResponse = {
  schema: 'sara.activity-intelligence.company-pulse.v1',
  scope: {
    kind: 'workspace',
    tenant_id: '00000000-0000-4000-8000-000000000001',
    workspace_id: '00000000-0000-4000-8000-000000000001',
    user_id: '00000000-0000-4000-8000-000000000002',
  },
  as_of: '2026-09-20T12:00:00.000Z',
  window: {
    basis: 'activity_events.occurred_at',
    days: 14,
    from: '2026-09-06T12:00:00.000Z',
    to: '2026-09-20T12:00:00.000Z',
  },
  freshness: {
    state: 'current',
    measured_at: '2026-09-20T12:00:00.000Z',
    current_within_seconds: 86400,
    lag_seconds: 120,
    latest_event_occurred_at: '2026-09-20T11:55:00.000Z',
    latest_event_received_at: '2026-09-20T11:58:00.000Z',
    latest_projection_calculated_at: null,
  },
  coverage: {
    state: 'partial',
    sources: {
      activity_events: 'complete',
      current_tasks: 'complete',
      friction_support: 'complete',
      authorized_links: 'partial',
      daily_projection: 'unavailable',
    },
    limitations: ['No daily activity projection has been calculated yet.'],
  },
  activity: {
    state: 'available',
    event_count: 2,
    active_user_count: 1,
    active_day_count: 1,
    unique_object_count: 1,
    task_created_count: 1,
    task_completed_count: 0,
    task_blocked_count: 0,
    sprint_started_count: 0,
    sprint_completed_count: 0,
    suggestion_generated_count: 0,
    suggestion_accepted_count: 0,
    approval_requested_count: 0,
    approval_approved_count: 0,
    approval_denied_count: 0,
  },
  backlog: {
    state: 'available',
    basis: 'current_task_rows',
    measured_at: '2026-09-20T12:00:00.000Z',
    open_count: 1,
    overdue_count: 0,
    blocked_count: 0,
    stale: {
      state: 'unavailable',
      count: null,
      reason: 'CANONICAL_STALE_PREDICATE_UNAVAILABLE',
    },
  },
  friction_support: {
    state: 'available',
    measured_at: '2026-09-20T12:00:00.000Z',
    tasks_needing_support: 0,
    elevated_support_count: 0,
    most_common_friction_reason: null,
  },
  links: [
    {
      object_type: 'task',
      object_id: '00000000-0000-4000-8000-000000000003',
      title: 'Prepare launch brief',
      href: '/tasks?task=00000000-0000-4000-8000-000000000003',
      last_activity_at: '2026-09-20T11:58:00.000Z',
    },
  ],
}

function queryState(
  overrides: Partial<{
    data: CompanyPulseResponse | undefined
    error: Error | null
    isLoading: boolean
  }> = {}
) {
  return {
    data: undefined,
    error: null,
    isLoading: false,
    isFetching: false,
    refetch: vi.fn(),
    ...overrides,
  } as never
}

describe('CompanyPulsePage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(useQuery).mockReturnValue(queryState({ data: pulse }))
  })

  it('renders the loaded workspace-scoped composition and authorized destinations', () => {
    render(<CompanyPulsePage />)

    expect(screen.getByRole('heading', { name: 'Company Pulse' })).toBeInTheDocument()
    expect(screen.getByText('Workspace scope')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Activity summary' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Current backlog' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Friction and support' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Authorized destinations' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Prepare launch brief task' })).toHaveAttribute(
      'href',
      pulse.links[0]?.href
    )
    expect(screen.getByRole('link', { name: 'Open activity ledger' })).toHaveAttribute(
      'href',
      '/operations/activity-intelligence'
    )
  })

  it('distinguishes loading from a loaded response', () => {
    vi.mocked(useQuery).mockReturnValue(queryState({ isLoading: true }))

    render(<CompanyPulsePage />)

    expect(screen.getByRole('status')).toBeInTheDocument()
    expect(screen.getByText('Loading Company Pulse.')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Activity summary' })).not.toBeInTheDocument()
  })

  it('shows an explicit empty-window state without hiding current snapshots', () => {
    vi.mocked(useQuery).mockReturnValue(
      queryState({
        data: {
          ...pulse,
          activity: { ...pulse.activity, event_count: 0 },
          freshness: { ...pulse.freshness, state: 'unavailable', lag_seconds: null },
        },
      })
    )

    render(<CompanyPulsePage />)

    expect(screen.getByText(/No activity events were recorded in this window/)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Current backlog' })).toBeInTheDocument()
    expect(screen.getByText('Freshness: Unavailable')).toBeInTheDocument()
  })

  it('labels stale and partial coverage instead of presenting data as current', () => {
    vi.mocked(useQuery).mockReturnValue(
      queryState({
        data: {
          ...pulse,
          freshness: { ...pulse.freshness, state: 'stale', lag_seconds: 90000 },
        },
      })
    )

    render(<CompanyPulsePage />)

    expect(screen.getByText(/Freshness: Stale/)).toBeInTheDocument()
    expect(screen.getByText(/Freshness: Stale/).closest('[data-tone]')).toHaveAttribute(
      'data-tone',
      'danger'
    )
    expect(screen.getByText(/Freshness is stale/)).toBeInTheDocument()
    expect(screen.getByText('Coverage: partial')).toBeInTheDocument()
    expect(screen.getByText('Coverage limitations')).toBeInTheDocument()
  })

  it('keeps unavailable values explicit instead of converting them to zero', () => {
    vi.mocked(useQuery).mockReturnValue(
      queryState({
        data: {
          ...pulse,
          freshness: { ...pulse.freshness, state: 'unavailable', lag_seconds: null },
          backlog: { ...pulse.backlog, stale: { ...pulse.backlog.stale, count: null } },
        },
      })
    )

    render(<CompanyPulsePage />)

    expect(screen.getByText('Freshness: Unavailable')).toBeInTheDocument()
    expect(screen.getByText('Stale tasks')).toBeInTheDocument()
    expect(
      screen.getByText(
        'No canonical stale predicate is available, so this value is not treated as zero.'
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(/^Stale tasks\s+0$/)).not.toBeInTheDocument()
  })

  it('distinguishes forbidden and request failure alerts', () => {
    const forbidden = new ActivityIntelligenceRequestError(403, 'FORBIDDEN', 'Forbidden')
    expect(isActivityIntelligenceForbidden(forbidden)).toBe(true)
    vi.mocked(useQuery).mockReturnValue(queryState({ error: forbidden }))

    const { unmount } = render(<CompanyPulsePage />)
    expect(
      screen.getByRole('heading', { name: 'Company Pulse access is restricted' })
    ).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveAttribute('data-tone', 'danger')

    unmount()
    vi.mocked(useQuery).mockReturnValue(queryState({ error: new Error('server failure') }))
    render(<CompanyPulsePage />)
    expect(
      screen.getByRole('heading', { name: 'Company Pulse could not be loaded' })
    ).toBeInTheDocument()
  })

  it('keeps the page inside the application main region', () => {
    render(<CompanyPulsePage />)

    expect(screen.queryByRole('main')).not.toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: 'Operations sections' })).toBeInTheDocument()
  })
})
