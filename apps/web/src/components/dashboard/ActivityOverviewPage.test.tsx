import { readFileSync } from 'node:fs'
import path from 'node:path'

import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useQuery } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CompanyPulseResponse, ObjectContextGraphResponse } from '@sara/contracts'
import type {
  ActivityEventsDiagnosticsResponse,
  DailyUserMetric,
  ObjectBehaviorProfile,
  RecentActivityItem,
  SupportLevelOverview,
} from '@/lib/api/activity-intelligence'
import { ActivityIntelligenceRequestError } from '@/lib/api/activity-intelligence'
import { ActivityOverviewPage } from './ActivityOverviewPage'
import styles from './dashboard.module.css'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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
    days: 30,
    from: '2026-08-21T12:00:00.000Z',
    to: '2026-09-20T12:00:00.000Z',
  },
  freshness: {
    state: 'current',
    measured_at: '2026-09-20T12:00:00.000Z',
    current_within_seconds: 86400,
    lag_seconds: 60,
    latest_event_occurred_at: '2026-09-20T11:59:00.000Z',
    latest_event_received_at: '2026-09-20T11:59:30.000Z',
    latest_projection_calculated_at: null,
  },
  coverage: {
    state: 'partial',
    sources: {
      activity_events: 'complete',
      current_tasks: 'complete',
      friction_support: 'complete',
      authorized_links: 'complete',
      daily_projection: 'available',
    },
    limitations: ['Daily projection is authenticated-user scoped'],
  },
  activity: {
    state: 'available',
    event_count: 12,
    active_user_count: 2,
    active_day_count: 4,
    unique_object_count: 3,
    task_created_count: 2,
    task_completed_count: 1,
    task_blocked_count: 1,
    sprint_started_count: 1,
    sprint_completed_count: 1,
    suggestion_generated_count: 3,
    suggestion_accepted_count: 2,
    approval_requested_count: 1,
    approval_approved_count: 1,
    approval_denied_count: 0,
  },
  backlog: {
    state: 'available',
    basis: 'current_task_rows',
    measured_at: '2026-09-20T12:00:00.000Z',
    open_count: 4,
    overdue_count: 1,
    blocked_count: 1,
    stale: {
      state: 'unavailable',
      count: null,
      reason: 'CANONICAL_STALE_PREDICATE_UNAVAILABLE',
    },
  },
  friction_support: {
    state: 'available',
    measured_at: '2026-09-20T12:00:00.000Z',
    tasks_needing_support: 2,
    elevated_support_count: 1,
    most_common_friction_reason: 'waiting_for_input',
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

const recents: RecentActivityItem[] = [
  {
    object_type: 'task',
    object_id: '00000000-0000-4000-8000-000000000003',
    title: 'Prepare launch brief',
    href: '/tasks?task=00000000-0000-4000-8000-000000000003',
    last_opened_at: '2026-09-20T11:58:00.000Z',
  },
]

const outOfOrderRecents: RecentActivityItem[] = [
  { ...recents[0], object_id: '00000000-0000-4000-8000-000000000013', title: 'Latest work', last_opened_at: '2026-09-20T11:58:00.000Z' },
  { ...recents[0], object_id: '00000000-0000-4000-8000-000000000011', title: 'Earliest work', last_opened_at: '2026-09-20T09:15:00.000Z' },
  { ...recents[0], object_id: '00000000-0000-4000-8000-000000000012', title: 'Middle work', last_opened_at: '2026-09-20T10:30:00.000Z' },
]

const manyRecents: RecentActivityItem[] = Array.from({ length: 10 }, (_, index) => ({
  ...recents[0],
  object_id: `00000000-0000-4000-8000-${String(index + 20).padStart(12, '0')}`,
  title: `Recent object ${index + 1}`,
  last_opened_at: `2026-09-${String(20 - index).padStart(2, '0')}T11:58:00.000Z`,
}))

const daily: DailyUserMetric[] = [
  {
    id: '00000000-0000-4000-8000-000000000010',
    tenant_id: '00000000-0000-4000-8000-000000000001',
    workspace_id: '00000000-0000-4000-8000-000000000001',
    user_id: '00000000-0000-4000-8000-000000000002',
    hat_id: null,
    metric_date: '2026-09-20',
    timezone: 'Europe/Vienna',
    first_active_at: '2026-09-20T09:00:00.000Z',
    last_active_at: '2026-09-20T11:00:00.000Z',
    session_count: 2,
    total_duration_ms: '7200000',
    total_active_ms: '3600000',
    total_idle_ms: '3600000',
    surfaces_opened_count: 5,
    unique_surfaces_count: 3,
    unique_objects_touched_count: 2,
    todo_captured_count: 0,
    todo_converted_count: 0,
    todo_ignored_count: 0,
    task_created_count: 1,
    task_started_count: 1,
    task_completed_count: 1,
    task_postponed_count: 0,
    task_blocked_count: 0,
    task_unblocked_count: 0,
    task_reopened_count: 0,
    sprint_started_count: 0,
    sprint_completed_count: 0,
    sprint_abandoned_count: 0,
    sprint_total_planned_minutes: 60,
    sprint_total_actual_ms: '3600000',
    sara_suggestion_generated_count: 1,
    sara_suggestion_accepted_count: 1,
    sara_suggestion_rejected_count: 0,
    sara_suggestion_ignored_count: 0,
    permission_requested_count: 1,
    permission_approved_count: 1,
    permission_denied_count: 0,
    tool_execution_started_count: 1,
    tool_execution_completed_count: 1,
    tool_execution_failed_count: 0,
    open_task_count: 4,
    overdue_task_count: 1,
    blocked_task_count: 1,
    stale_task_count: 0,
    metadata: {},
    calculated_at: '2026-09-20T12:00:00.000Z',
    created_at: '2026-09-20T12:00:00.000Z',
    updated_at: '2026-09-20T12:00:00.000Z',
  },
]

const descendingDaily: DailyUserMetric[] = Array.from({ length: 9 }, (_, index) => ({
  ...daily[0],
  id: `00000000-0000-4000-8000-${String(index + 30).padStart(12, '0')}`,
  metric_date: new Date(Date.UTC(2026, 8, 20 - index)).toISOString().slice(0, 10),
  total_active_ms: String((index + 1) * 600000),
  total_idle_ms: String((index + 1) * 300000),
}))

const missingTrackingDaily = [{
  ...daily[0],
  total_duration_ms: null,
  total_active_ms: null,
  total_idle_ms: null,
}]

const zeroTrackingDaily = [{
  ...daily[0],
  total_duration_ms: '0',
  total_active_ms: '0',
  total_idle_ms: '0',
}]

// One day the system could not measure, one day it measured as zero. The pair is the point: a
// guard that only checks the `null` pole passes while a measured zero is still hidden as `n/a`,
// and a guard that only checks the `0` pole passes while an absent measurement is still invented.
const mixedTrackingDaily = [
  {
    ...daily[0],
    id: '00000000-0000-4000-8000-000000000098',
    metric_date: '2026-09-20',
    total_duration_ms: '0',
    total_active_ms: '0',
    total_idle_ms: '0',
  },
  {
    ...daily[0],
    id: '00000000-0000-4000-8000-000000000099',
    metric_date: '2026-09-19',
    total_duration_ms: null,
    total_active_ms: null,
    total_idle_ms: null,
  },
]

const diagnostics: ActivityEventsDiagnosticsResponse = {
  events: [
    {
      id: '00000000-0000-4000-8000-000000000004',
      client_event_id: null,
      visit_id: null,
      timezone: 'Europe/Vienna',
      destination_href: '/tasks',
      event_type: 'task.opened',
      event_version: 1,
      occurred_at: '2026-09-20T11:58:00.000Z',
      received_at: '2026-09-20T11:58:01.000Z',
      workspace_id: '00000000-0000-4000-8000-000000000001',
      tenant_id: '00000000-0000-4000-8000-000000000001',
      user_id: '00000000-0000-4000-8000-000000000002',
      hat_id: null,
      actor_type: 'human_user',
      session_id: null,
      device_id: null,
      client: 'web',
      app_version: null,
      route: '/tasks',
      surface: 'tasks',
      entry_point: 'sidebar',
      referrer_surface: null,
      object_type: 'task',
      object_id: '00000000-0000-4000-8000-000000000003',
      object_title: 'Prepare launch brief',
      parent_object_type: null,
      parent_object_id: null,
      action: 'opened',
      result: 'success',
      duration_ms: 1200,
      metadata: {},
      created_at: '2026-09-20T11:58:01.000Z',
    },
  ],
  next_cursor: 'opaque-next-page',
  quality: {
    total: 12,
    missing_object_id: 1,
    missing_surface: 0,
    event_type_count: 4,
    destination_open_count: 5,
    destination_close_count: 4,
    missing_visit_id: 2,
    missing_destination_href: 1,
    missing_object_title: 0,
    orphan_close_count: 0,
    stale_open_visit_count: 0,
    duplicate_client_event_attempt_count: 1,
    invalid_event_count: 2,
    active_duration_ms: 3600000,
    idle_duration_ms: 1800000,
    visible_duration_ms: 5400000,
  },
}

const nonNavigationDiagnostics: ActivityEventsDiagnosticsResponse = {
  ...diagnostics,
  events: [
    {
      ...diagnostics.events[0],
      event_type: 'object.updated',
      route: null,
      surface: null,
      entry_point: null,
      action: 'updated',
    },
  ],
}

const zeroDurationDiagnostics: ActivityEventsDiagnosticsResponse = {
  ...diagnostics,
  quality: {
    ...diagnostics.quality,
    active_duration_ms: 0,
    idle_duration_ms: 0,
    visible_duration_ms: 0,
  },
}

const support: SupportLevelOverview = {
  summary: {
    tasks_needing_support: 2,
    elevated_support_count: 1,
    most_common_friction_reason: 'waiting_for_input',
  },
  items: [],
}

const supportWithTask: SupportLevelOverview = {
  ...support,
  items: [
    {
      object_type: 'task',
      object_id: '00000000-0000-4000-8000-000000000003',
      title: 'Prepare launch brief',
      href: '/tasks?task=00000000-0000-4000-8000-000000000003',
      support_level: 4,
      friction_reason: 'waiting_for_input',
      last_friction_check_at: '2026-09-20T11:58:00.000Z',
    },
  ],
}

const behavior = {
  view_count: 4,
  open_count: 2,
  total_active_duration_ms: '3600000',
  recommended_support_level: 2,
  current_status: 'in_progress',
  known_friction_reason: 'waiting_for_input',
  recommended_next_action: 'Review dependencies',
} as unknown as ObjectBehaviorProfile

const graph: ObjectContextGraphResponse = {
  ok: true,
  graph: {
    depth: 1,
    relationships: [
      {
        id: '00000000-0000-4000-8000-000000000005',
        tenant_id: '00000000-0000-4000-8000-000000000001',
        workspace_id: '00000000-0000-4000-8000-000000000001',
        user_id: null,
        hat_id: null,
        source_object_type: 'task',
        source_object_id: '00000000-0000-4000-8000-000000000003',
        relationship_type: 'belongs_to',
        target_object_type: 'sprint',
        target_object_id: '00000000-0000-4000-8000-000000000006',
        confidence: 1,
        source: 'backend_lifecycle',
        confirmed_by_user: false,
        created_by_actor_type: 'system',
        created_by_user_id: null,
        metadata: {},
        created_at: '2026-09-20T11:58:00.000Z',
        updated_at: '2026-09-20T11:58:00.000Z',
        deleted_at: null,
      },
    ],
  },
}

function queryState<T>(data: T | undefined, error: Error | null = null) {
  return { data, error, isLoading: false, isFetching: false, refetch: vi.fn() }
}

function installQueries(overrides: Record<string, unknown> = {}) {
  vi.mocked(useQuery).mockImplementation(((options: { queryKey: unknown[] }) => {
    const key = String(options.queryKey[0])
    return (overrides[key] ??
      {
        'activity-overview-company-pulse': queryState(pulse),
        'activity-overview-daily-metrics': queryState(daily),
        'activity-overview-recents': queryState(recents),
        'activity-overview-support': queryState(support),
        'activity-overview-diagnostics': queryState(diagnostics),
        'activity-overview-event-stream': queryState(diagnostics),
        'activity-overview-object-behavior': queryState(behavior),
        'activity-overview-object-graph': queryState(graph),
      }[key] ??
      queryState(undefined)) as never
  }) as never)
}

const clickdummyBlocksByTab: Record<string, string[]> = {
  Overview: [
    'Today', 'Work output today', 'Today at a glance', 'Day shape', 'Work stream',
    'Activity → Progress', 'Activity over time', 'Top objects', 'Needs attention', 'Attention',
    'Attention moved mostly between', 'Recent work', 'SARA contribution', 'SARA runtime', 'Data quality',
  ],
  Time: ['Time', 'Sessions', 'Daily activity', 'Session timeline', 'Session length', 'Working pattern', 'Breaks', 'Day of week'],
  Navigation: ['Surface time', 'Top transitions', 'Switch rates', 'Entry points', 'Devices', 'Navigation timeline', 'Route usage'],
  Objects: ['Recents', 'Top objects', 'Object engagement', 'Revisit pattern', 'Attention concentration', 'Object scores', 'Behaviour'],
  Tasks: ['Task snapshot', 'Status', 'Priority', 'Task flow', 'Cycle time', 'Deadline performance', 'Waiting and blockers', 'Churn', 'Coverage and results', 'Touched but not progressed'],
  Sprints: ['Sprints', 'Planned vs actual', 'Outcome', 'Friction reason', 'Energy before → after', 'Support mode', 'Context'],
  Support: ['Friction snapshot', 'Friction reasons', 'Support funnel', 'Support level', 'What support did', 'Waiting for'],
  'SARA / AI': ['SARA actions', 'AI runtime', 'Model mix', 'Who did the work', 'Permissions', 'Tool calls', 'Failures'],
  Relationships: ['Graph', 'Object graph', 'Relation types', 'Where they come from', 'Relationships', 'Work rollups'],
  Context: ['Calendar', 'Email', 'Meetings per day', 'Email volume', 'Tracked activity vs scheduled context'],
  Quality: ['Events', 'Lifecycle quality', 'Coverage', 'Ingest lag', 'Coverage by surface', 'Coverage by client', 'Warnings'],
  Events: ['Recent activity events', 'Event types in scope', 'What a row opens'],
}

const clickdummyKindsByTab: Record<string, Record<string, string>> = {
  Overview: {
    Today: 'kpis', 'Work output today': 'kpis', 'Today at a glance': 'rows', 'Day shape': 'rows',
    'Work stream': 'stream', 'Activity → Progress': 'actProg', 'Activity over time': 'chart', 'Top objects': 'bars',
    'Needs attention': 'attn', Attention: 'rows', 'Attention moved mostly between': 'bars', 'Recent work': 'list',
    'SARA contribution': 'rows', 'SARA runtime': 'kpis', 'Data quality': 'kpis',
  },
  Time: {
    Time: 'kpis', Sessions: 'kpis', 'Daily activity': 'chart', 'Session timeline': 'timeline',
    'Session length': 'bars', 'Working pattern': 'heat', Breaks: 'rows', 'Day of week': 'bars',
  },
  Navigation: {
    'Surface time': 'bars', 'Top transitions': 'bars', 'Switch rates': 'rows', 'Entry points': 'bars',
    Devices: 'bars', 'Navigation timeline': 'list', 'Route usage': 'table',
  },
  Objects: {
    Recents: 'list', 'Top objects': 'bars', 'Object engagement': 'table', 'Revisit pattern': 'bars',
    'Attention concentration': 'bars', 'Object scores': 'bars', Behaviour: 'rows',
  },
  Tasks: {
    'Task snapshot': 'kpis', Status: 'bars', Priority: 'bars', 'Task flow': 'rows', 'Cycle time': 'rows',
    'Deadline performance': 'bars', 'Waiting and blockers': 'table', Churn: 'rows', 'Coverage and results': 'rows',
    'Touched but not progressed': 'list',
  },
  Sprints: {
    Sprints: 'kpis', 'Planned vs actual': 'paired', Outcome: 'bars', 'Friction reason': 'bars',
    'Energy before → after': 'heat', 'Support mode': 'bars', Context: 'rows',
  },
  Support: {
    'Friction snapshot': 'kpis', 'Friction reasons': 'bars', 'Support funnel': 'funnel', 'Support level': 'bars',
    'What support did': 'rows', 'Waiting for': 'table',
  },
  'SARA / AI': {
    'SARA actions': 'kpis', 'AI runtime': 'rows', 'Model mix': 'bars', 'Who did the work': 'bars',
    Permissions: 'rows', 'Tool calls': 'table', Failures: 'rows',
  },
  Relationships: {
    Graph: 'kpis', 'Object graph': 'flow', 'Relation types': 'bars', 'Where they come from': 'bars',
    Relationships: 'table', 'Work rollups': 'rows',
  },
  Context: {
    Calendar: 'rows', Email: 'rows', 'Meetings per day': 'chart', 'Email volume': 'bars',
    'Tracked activity vs scheduled context': 'timeline',
  },
  Quality: {
    Events: 'kpis', 'Lifecycle quality': 'kpis', Coverage: 'bars', 'Ingest lag': 'chart',
    'Coverage by surface': 'bars', 'Coverage by client': 'bars', Warnings: 'warns',
  },
  Events: {
    'Recent activity events': 'table', 'Event types in scope': 'bars', 'What a row opens': 'rows',
  },
}

/** The element that holds one label with its value: a stat tile keeps the label in its head, a plain row beside the value. */
function metricOf(label: HTMLElement): HTMLElement {
  return (label.closest('[data-appearance="plain"][data-size="sm"]') ?? label.parentElement) as HTMLElement
}

describe('ActivityOverviewPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    installQueries()
  })

  it('renders all twelve tabs and real scoped values without sample data', async () => {
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()

    expect(screen.getByRole('heading', { name: 'Activity Overview' })).toBeInTheDocument()
    expect(screen.getByText('Workspace Pulse · rolling 30 × 24h')).toBeInTheDocument()
    expect(screen.getByText('Daily metrics · authenticated user · UTC date rows')).toBeInTheDocument()
    expect(screen.getAllByText('Events').length).toBeGreaterThan(0)
    expect(screen.getAllByText('12').length).toBeGreaterThan(0)
    expect(screen.getByText('Comparison: n/a')).toBeInTheDocument()
    expect(screen.getAllByRole('tab')).toHaveLength(12)
    expect(screen.getByRole('button', { name: 'User scope' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Hat scope' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Period scope' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Filters' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Compare previous period: n/a' })).toBeDisabled()
    expect(screen.getByText('Coverage limitations')).toBeInTheDocument()
    expect(screen.getByText('Daily projection is authenticated-user scoped')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Time' }))
    expect(await screen.findByText('Daily timeline')).toBeInTheDocument()
    expect(screen.getByText('Metric date')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Sprints' }))
    expect(
      await screen.findByRole('heading', { name: 'Workspace Pulse · event window' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'Authenticated user · daily projection' })
    ).toBeInTheDocument()
    expect(screen.getByText('Sprints started')).toBeInTheDocument()
    expect(screen.getAllByText(/Planned minutes/).length).toBeGreaterThan(0)

    await user.click(screen.getByRole('tab', { name: 'SARA / AI' }))
    expect(
      await screen.findByRole('heading', { name: 'Workspace Pulse · event window' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'Authenticated user · daily projection' })
    ).toBeInTheDocument()
    expect(screen.getAllByText('Suggestions generated').length).toBeGreaterThan(0)
    expect(screen.getByText('Permission requests')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Relationships' }))
    expect((await screen.findAllByText('task belongs_to sprint')).length).toBeGreaterThan(0)

    await user.click(screen.getByRole('tab', { name: 'Quality' }))
    expect((await screen.findAllByText('Invalid attempts')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('2').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Destination opens').length).toBeGreaterThan(0)
    expect(screen.getByText('Visible duration')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Context' }))
    expect((await screen.findAllByText('Calendar context')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('n/a').length).toBeGreaterThan(0)

    await user.click(screen.getByRole('tab', { name: 'Events' }))
    expect(await screen.findByRole('button', { name: 'Load next page' })).toBeInTheDocument()
    expect(screen.getByText('Actor')).toBeInTheDocument()
    expect(screen.getAllByText('Object').length).toBeGreaterThan(0)
    expect(screen.getByText('Duration')).toBeInTheDocument()
    expect(screen.getByText('Session')).toBeInTheDocument()
    const eventTables = screen.getAllByRole('table', { name: 'Recent activity events' })
    expect(eventTables).toHaveLength(1)
    const eventTable = eventTables[0]
    expect(within(eventTable).getByText('human_user')).toBeInTheDocument()
    expect(within(eventTable).getByText('Prepare launch brief')).toBeInTheDocument()
    expect(within(eventTable).getByText('1.2s')).toBeInTheDocument()
    expect(within(eventTable).getAllByText('n/a').length).toBeGreaterThan(0)
    await user.type(screen.getByRole('textbox', { name: 'Filter event type' }), 'task.closed')
    await user.click(screen.getByRole('tab', { name: 'Quality' }))
    expect((await screen.findAllByText('Invalid attempts')).length).toBeGreaterThan(0)
  }, 40000)

  it('recomputes the daily date window when Refresh is activated', async () => {
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()
    const queryKeysBefore = vi.mocked(useQuery).mock.calls
      .map(([options]) => (options as { queryKey: unknown[] }).queryKey)
      .filter((queryKey) => queryKey[0] === 'activity-overview-daily-metrics')
      .map((queryKey) => JSON.stringify(queryKey))

    await user.click(screen.getByRole('button', { name: 'Refresh' }))

    const queryKeysAfter = vi.mocked(useQuery).mock.calls
      .map(([options]) => (options as { queryKey: unknown[] }).queryKey)
      .filter((queryKey) => queryKey[0] === 'activity-overview-daily-metrics')
      .map((queryKey) => JSON.stringify(queryKey))
    expect(queryKeysBefore.length).toBe(1)
    expect(new Set(queryKeysAfter).size).toBeGreaterThan(1)
  })

  it('renders every named clickdummy block in its intended tab with explicit unavailable states', async () => {
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()

    for (const [tab, titles] of Object.entries(clickdummyBlocksByTab)) {
      await user.click(screen.getByRole('tab', { name: tab }))
      for (const title of titles) {
        expect(screen.getByRole('heading', { name: title })).toBeInTheDocument()
      }
    }

    const qualifiedTitles = Object.entries(clickdummyBlocksByTab).flatMap(([tab, titles]) =>
      titles.map((title) => `${tab}:${title}`)
    )
    expect(qualifiedTitles).toHaveLength(88)
    expect(new Set(qualifiedTitles).size).toBe(88)
    expect(screen.getAllByText('n/a').length).toBeGreaterThan(0)
    expect(screen.getByText(/No event detail route or drill-down contract is available/)).toBeInTheDocument()
  }, 40000)

  it('maps every one of the 88 clickdummy titles to its exact kind and hierarchy', async () => {
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()
    const kindRows = Object.entries(clickdummyKindsByTab).flatMap(([tab, kinds]) =>
      Object.entries(kinds).map(([title, kind]) => ({ tab, title, kind }))
    )

    expect(kindRows).toHaveLength(88)
    expect(new Set(kindRows.map(({ tab, title }) => `${tab}:${title}`)).size).toBe(88)

    for (const [tab, kinds] of Object.entries(clickdummyKindsByTab)) {
      await user.click(screen.getByRole('tab', { name: tab }))
      const panel = screen.getByRole('tabpanel')
      for (const [title, kind] of Object.entries(kinds)) {
        const heading = within(panel).getByRole('heading', { name: title })
        const card = heading.closest('[data-clickdummy-kind]')
        expect(card).not.toBeNull()
        expect(card).toHaveAttribute('data-clickdummy-kind', kind)
        expect(card).toHaveAttribute(
          'data-clickdummy-layout',
          tab === 'Overview' && ['Work stream', 'Activity → Progress'].includes(title) ? 'wide' : 'standard'
        )
      }
    }
  }, 40000)

  it('preserves every registered child descriptor and representative clickdummy structure', async () => {
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()

    for (const [tab, titles] of Object.entries(clickdummyBlocksByTab)) {
      await user.click(screen.getByRole('tab', { name: tab }))
      const panel = screen.getByRole('tabpanel')
      for (const title of titles) {
        expect(within(panel).getByRole('heading', { name: title })).toBeInTheDocument()
      }
    }

    await user.click(screen.getByRole('tab', { name: 'Overview' }))
    const today = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Today' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(within(today).getByText('Active time')).toBeInTheDocument()
    expect(within(today).getByText('Visible time')).toBeInTheDocument()
    expect(within(today).getByText('Idle time')).toBeInTheDocument()
    expect(within(today).getByText('Sessions')).toBeInTheDocument()
    expect(within(today).getByText('Active ratio')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Support' }))
    const funnel = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Support funnel' }).closest('[data-clickdummy-kind]') as HTMLElement
    for (const stage of ['Offered', 'Accepted', 'Rejected', 'Ignored']) expect(within(funnel).getByText(stage)).toBeInTheDocument()
    expect(within(funnel).getByRole('list', { name: 'Support funnel funnel' })).toHaveAttribute('data-visual-type', 'funnel')

    await user.click(screen.getByRole('tab', { name: 'Overview' }))
    const overviewPanel = screen.getByRole('tabpanel')
    const streamCard = within(overviewPanel).getByRole('heading', { name: 'Work stream' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(within(streamCard).getByRole('list', { name: 'Work stream' })).toHaveAttribute('data-visual-type', 'stream')
    const progressCard = within(overviewPanel).getByRole('heading', { name: 'Activity → Progress' }).closest('[data-clickdummy-kind]') as HTMLElement
    for (const row of ['Events', 'Tasks completed', 'Sprints completed']) expect(within(progressCard).getByText(row)).toBeInTheDocument()
    const attentionCard = within(overviewPanel).getByRole('heading', { name: 'Needs attention' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(within(attentionCard).getByRole('region', { name: 'Needs attention items' })).toBeInTheDocument()
  }, 40000)

  it('renders every named child of partial cards with authorized values or n/a', async () => {
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()

    await user.click(screen.getByRole('tab', { name: 'Time' }))
    const sessions = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Sessions' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(within(sessions).getByRole('heading', { name: 'Sessions' })).toBeInTheDocument()
    for (const label of ['Average', 'Median', 'Longest', 'Unique human time']) expect(within(sessions).getByText(label)).toBeInTheDocument()
    expect(within(sessions).getAllByText('n/a').length).toBeGreaterThanOrEqual(4)

    await user.click(screen.getByRole('tab', { name: 'SARA / AI' }))
    const actions = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'SARA actions' }).closest('[data-clickdummy-kind]') as HTMLElement
    for (const label of ['Generated', 'Accepted', 'Rejected', 'Ignored', 'Edited']) expect(within(actions).getByText(label)).toBeInTheDocument()
    for (const label of ['Rejected', 'Ignored', 'Edited']) expect(metricOf(within(actions).getByText(label))).toHaveTextContent('n/a')

    const permissions = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Permissions' }).closest('[data-clickdummy-kind]') as HTMLElement
    for (const label of ['Requested', 'Approved', 'Denied', 'Median decision time']) expect(within(permissions).getByText(label)).toBeInTheDocument()
    expect(metricOf(within(permissions).getByText('Median decision time'))).toHaveTextContent('n/a')
  }, 40000)

  it('uses neutral unavailable slots instead of clickdummy example identities', async () => {
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()

    await user.click(screen.getByRole('tab', { name: 'Objects' }))
    const topObjects = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Top objects' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(topObjects).toHaveTextContent('Object 1')
    expect(topObjects).not.toHaveTextContent('Anna Berger')
    expect(topObjects).not.toHaveTextContent('Meeting agenda North')

    await user.click(screen.getByRole('tab', { name: 'Relationships' }))
    const objectGraph = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Object graph' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(objectGraph).not.toHaveTextContent('Anna Berger')
    expect(objectGraph).not.toHaveTextContent('Meeting agenda North')
    expect(objectGraph).not.toHaveTextContent('Follow-up application')
  }, 40000)

  it('keeps support predicates distinct and confines unavailable attention items to their item area', async () => {
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()

    await user.click(screen.getByRole('tab', { name: 'Support' }))
    const friction = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Friction snapshot' }).closest('[data-clickdummy-kind]') as HTMLElement
    for (const label of ['High friction', 'Medium friction', 'Low friction', 'Waiting', 'Blocked']) {
      expect(metricOf(within(friction).getByText(label))).toHaveTextContent('n/a')
    }
    expect(metricOf(within(friction).getByText('Tasks needing support'))).toHaveTextContent('2')
    expect(metricOf(within(friction).getByText('Elevated support'))).toHaveTextContent('1')

    await user.click(screen.getByRole('tab', { name: 'Overview' }))
    const attention = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Needs attention' }).closest('[data-clickdummy-kind]') as HTMLElement
    const metrics = attention.querySelector('[data-attention-metrics]') as HTMLElement
    expect(metrics).not.toBeNull()
    expect(within(metrics).queryByText('Attention item 1')).not.toBeInTheDocument()
    const itemSlots = within(attention).getByRole('list', { name: 'Needs attention item slots' })
    expect(within(itemSlots).getByText('Attention item 1')).toBeInTheDocument()
    expect(metricOf(within(itemSlots).getByText('Attention item 1'))).toHaveTextContent('n/a')
  }, 40000)

  it('suppresses neutral dynamic placeholders when authorized rows are present', async () => {
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()

    await user.click(screen.getByRole('tab', { name: 'Overview' }))
    const recentWork = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Recent work' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(within(recentWork).getByText('Prepare launch brief')).toBeInTheDocument()
    expect(within(recentWork).queryByText('Recent object 1')).not.toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Objects' }))
    const recentsCard = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Recents' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(within(recentsCard).getByText('Prepare launch brief')).toBeInTheDocument()
    expect(within(recentsCard).queryByText('Recent object 1')).not.toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Navigation' }))
    const timeline = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Navigation timeline' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(within(timeline).queryByText(/task · tasks · opened/)).not.toBeInTheDocument()
    expect(within(timeline).getByText('Navigation event 1')).toBeInTheDocument()
    expect(within(timeline).getAllByText(/Canonical navigation-only events are unavailable/).length).toBeGreaterThan(0)
  }, 40000)

  it('sorts an out-of-order Work stream by authorized activity time', async () => {
    installQueries({ 'activity-overview-recents': queryState(outOfOrderRecents) })
    render(<ActivityOverviewPage />)
    const stream = screen.getByRole('list', { name: 'Work stream' })
    const items = within(stream).getAllByRole('listitem')
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining('Earliest work'),
      expect.stringContaining('Middle work'),
      expect.stringContaining('Latest work'),
    ])
  }, 40000)

  it('scales a two-series daily chart to the larger series and exposes navigable values', async () => {
    const idleHeavyDaily = daily.map((metric) => ({ ...metric, total_active_ms: '600000', total_idle_ms: '1800000' }))
    installQueries({ 'activity-overview-daily-metrics': queryState(idleHeavyDaily) })
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: 'Time' }))

    const chart = screen.getByRole('figure', { name: 'Daily activity chart' })
    expect(chart).toHaveAttribute('data-chart-scale-max', '1800000')
    const summary = within(chart).getByRole('table', { name: 'Daily activity daily values' })
    expect(within(summary).getByText('10.0m')).toBeInTheDocument()
    expect(within(summary).getByText('30.0m')).toBeInTheDocument()
    expect(within(summary).getByRole('columnheader', { name: 'Active' })).toBeInTheDocument()
    expect(within(summary).getByRole('columnheader', { name: 'Idle' })).toBeInTheDocument()
  }, 40000)

  it('selects the newest seven descending daily rows and displays them chronologically', async () => {
    installQueries({ 'activity-overview-daily-metrics': queryState(descendingDaily) })
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: 'Time' }))

    const chart = screen.getByRole('figure', { name: 'Daily activity chart' })
    const rows = within(within(chart).getByRole('table', { name: 'Daily activity daily values' }))
      .getAllByRole('row')
      .slice(1)
    expect(rows.map((row) => within(row).getByRole('rowheader').textContent)).toEqual([
      '2026-09-14', '2026-09-15', '2026-09-16', '2026-09-17', '2026-09-18', '2026-09-19', '2026-09-20',
    ])
    expect(within(chart).queryByText('2026-09-13')).not.toBeInTheDocument()
  }, 40000)

  it('does not turn absent daily tracking fields into measured zeroes', async () => {
    installQueries({ 'activity-overview-daily-metrics': queryState(missingTrackingDaily) })
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: 'Time' }))

    const timeCard = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Time' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(metricOf(within(timeCard).getByText('Active ratio'))).toHaveTextContent('n/a')
    expect(metricOf(within(timeCard).getByText('Active'))).toHaveTextContent('n/a')
    expect(metricOf(within(timeCard).getByText('Idle'))).toHaveTextContent('n/a')
    expect(within(timeCard).queryByText('0%')).not.toBeInTheDocument()
  }, 40000)

  it('presents a measured zero duration as a zero instead of hiding it as unavailable', async () => {
    installQueries({
      'activity-overview-daily-metrics': queryState(zeroTrackingDaily),
      'activity-overview-diagnostics': queryState(zeroDurationDiagnostics),
    })
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: 'Time' }))

    const chart = screen.getByRole('figure', { name: 'Daily activity chart' })
    const summary = within(chart).getByRole('table', { name: 'Daily activity daily values' })
    expect(within(summary).getAllByText('0ms')).toHaveLength(2)
    expect(within(summary).queryByText('n/a')).not.toBeInTheDocument()
    expect(within(screen.getByRole('tabpanel')).getAllByText(/a measured zero is shown as a zero/).length).toBeGreaterThan(0)

    await user.click(screen.getByRole('tab', { name: 'Quality' }))
    const qualityPanel = screen.getByRole('tabpanel')
    for (const label of ['Active duration', 'Idle duration', 'Visible duration']) {
      const metric = metricOf(within(qualityPanel).getByText(label)) as HTMLElement
      expect(metric).toHaveTextContent('0ms')
      expect(metric).not.toHaveTextContent('n/a')
    }
  }, 40000)

  it('separates an unmeasurable duration from a measured zero in one daily chart', async () => {
    installQueries({ 'activity-overview-daily-metrics': queryState(mixedTrackingDaily) })
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: 'Time' }))

    const chart = screen.getByRole('figure', { name: 'Daily activity chart' })
    const summary = within(chart).getByRole('table', { name: 'Daily activity daily values' })
    const rows = within(summary).getAllByRole('row').slice(1)
    const cells = (row: HTMLElement) => within(row).getAllByRole('cell').map((cell) => cell.textContent)

    expect(within(rows[0]!).getByRole('rowheader')).toHaveTextContent('2026-09-19')
    expect(cells(rows[0]!)).toEqual(['n/a', 'n/a'])
    expect(within(rows[1]!).getByRole('rowheader')).toHaveTextContent('2026-09-20')
    expect(cells(rows[1]!)).toEqual(['0ms', '0ms'])
  }, 40000)

  it('does not derive authenticated period totals, ratios, or sprint outcomes in the UI', async () => {
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()

    await user.click(screen.getByRole('tab', { name: 'Time' }))
    const timePanel = screen.getByRole('tabpanel')
    expect(metricOf(within(timePanel).getByText('Sessions (period total)'))).toHaveTextContent('n/a')
    for (const ratio of within(timePanel).getAllByText('Active ratio')) {
      expect(metricOf(ratio)).toHaveTextContent('n/a')
    }
    expect(metricOf(within(timePanel).getByText('Distinct objects touched (period total)'))).toHaveTextContent('n/a')
    expect(within(timePanel).getAllByText('Per-day rows are shown below.').length).toBeGreaterThan(0)

    await user.click(screen.getByRole('tab', { name: 'Sprints' }))
    const sprintPanel = screen.getByRole('tabpanel')
    expect(metricOf(within(sprintPanel).getByText('Planned minutes (period)'))).toHaveTextContent('n/a')
    expect(metricOf(within(sprintPanel).getByText('Actual duration (period)'))).toHaveTextContent('n/a')
    expect(within(sprintPanel).getAllByText(/not rolled up in the UI/).length).toBeGreaterThanOrEqual(2)

    await user.click(screen.getByRole('tab', { name: 'SARA / AI' }))
    const saraPanel = screen.getByRole('tabpanel')
    expect(metricOf(within(saraPanel).getByText('Permission requests'))).toHaveTextContent('n/a')
    expect(metricOf(within(saraPanel).getByText('Tool completions'))).toHaveTextContent('n/a')
  }, 40000)

  it('keeps Work stream to the newest eight objects before chronological presentation', async () => {
    installQueries({ 'activity-overview-recents': queryState(manyRecents) })
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: 'Overview' }))

    const streamCard = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Work stream' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(streamCard).toHaveTextContent('Distinct recently opened objects')
    const stream = screen.getByRole('list', { name: 'Work stream' })
    const titles = within(stream).getAllByRole('listitem').map((item) => item.textContent)
    expect(titles).toEqual([
      expect.stringContaining('Recent object 8'),
      expect.stringContaining('Recent object 7'),
      expect.stringContaining('Recent object 6'),
      expect.stringContaining('Recent object 5'),
      expect.stringContaining('Recent object 4'),
      expect.stringContaining('Recent object 3'),
      expect.stringContaining('Recent object 2'),
      expect.stringContaining('Recent object 1'),
    ])
    expect(within(stream).queryByText('Recent object 9')).not.toBeInTheDocument()
    expect(within(stream).queryByText('Recent object 10')).not.toBeInTheDocument()
  }, 40000)

  it('keeps structural measures exclusive and labels unsupported predicates explicitly', async () => {
    installQueries({ 'activity-overview-support': queryState(supportWithTask) })
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()

    await user.click(screen.getByRole('tab', { name: 'Time' }))
    const timeCard = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Time' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(metricOf(within(timeCard).getByText('Active ratio'))).toHaveTextContent('n/a')
    expect(within(timeCard).getByText('Visible')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Tasks' }))
    const snapshot = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Task snapshot' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(metricOf(within(snapshot).getByText('Open'))).toHaveTextContent('4')
    expect(within(snapshot).queryByText('Open backlog')).not.toBeInTheDocument()
    expect(metricOf(within(snapshot).getByText('Waiting'))).toHaveTextContent('n/a')

    await user.click(screen.getByRole('tab', { name: 'Support' }))
    expect(screen.getByText(/Tenant-scoped task support recommendations/)).toBeInTheDocument()
    const supportLevel = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Support level' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(within(supportLevel).getByRole('list', { name: 'Support level distribution' })).toHaveAttribute('data-visual-state', 'unavailable')
    expect(metricOf(within(supportLevel).getByText('Level 1 · hint'))).toHaveTextContent('n/a')
    expect(within(supportLevel).getByRole('heading', { name: 'Authorized task rows' })).toBeInTheDocument()
    expect(within(supportLevel).getByText('Prepare launch brief')).toBeInTheDocument()
    expect(within(supportLevel).getByText('Level 4')).toBeInTheDocument()
  }, 40000)

  it('labels diagnostic evidence as an unfiltered feed rather than navigation', async () => {
    installQueries({
      'activity-overview-diagnostics': queryState(nonNavigationDiagnostics),
      'activity-overview-event-stream': queryState(nonNavigationDiagnostics),
    })
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: 'Navigation' }))

    const timeline = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'Navigation timeline' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(within(timeline).queryByText('object.updated')).not.toBeInTheDocument()
    expect(within(timeline).getByText('Navigation event 1')).toBeInTheDocument()
    expect(within(timeline).getAllByText(/Canonical navigation-only events are unavailable/).length).toBeGreaterThan(0)
    expect(screen.getByRole('heading', { name: 'Diagnostic event evidence' })).toBeInTheDocument()
    expect(screen.getByText(/Unfiltered diagnostic event feed/)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Diagnostic event evidence' }).closest('section')).toHaveTextContent('object.updated')
  }, 40000)

  it('keeps content inside its active tab panel and preserves clickdummy shells and scopes', async () => {
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()

    const overviewPanel = screen.getByRole('tabpanel')
    expect(within(overviewPanel).getByRole('heading', { name: 'Today' })).toBeInTheDocument()
    expect(within(overviewPanel).getByRole('figure', { name: 'Activity over time chart' })).toHaveAttribute('data-visual-type', 'chart')

    await user.click(screen.getByRole('tab', { name: 'Time' }))
    const timePanel = screen.getByRole('tabpanel')
    expect(within(timePanel).getByRole('figure', { name: 'Daily activity chart' })).toHaveAttribute('data-visual-type', 'chart')
    expect(within(timePanel).getByRole('list', { name: 'Session timeline timeline' })).toHaveAttribute('data-visual-type', 'timeline')

    await user.click(screen.getByRole('tab', { name: 'Sprints' }))
    expect(screen.getByText('Workspace — started')).toBeInTheDocument()
    expect(screen.getByText('Authenticated user — planned minutes')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'SARA / AI' }))
    const saraActions = within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'SARA actions' }).closest('[data-clickdummy-kind]') as HTMLElement
    expect(within(saraActions).getByText('Generated')).toBeInTheDocument()
    expect(within(saraActions).getByText('Accepted')).toBeInTheDocument()
    expect(within(saraActions).getAllByText('Workspace event window')).toHaveLength(2)
    expect(within(saraActions).getByText('Authenticated user — daily generated')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Objects' }))
    expect(screen.getByRole('group', { name: 'Top objects sort controls' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Active' })).toBeDisabled()
    expect(screen.getByText(/Sorting is unavailable/)).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Relationships' }))
    expect(screen.getAllByRole('group', { name: 'Graph mode controls' }).length).toBe(2)
    expect(screen.getAllByRole('button', { name: 'Canonical' }).every((button) => (button as HTMLButtonElement).disabled)).toBe(true)

    await user.click(screen.getByRole('tab', { name: 'Events' }))
    expect(screen.getByRole('table', { name: 'Recent activity events' })).toHaveAttribute('data-visual-type', 'table')
    expect(screen.getAllByRole('table', { name: 'Recent activity events' })).toHaveLength(1)
  }, 40000)

  it('keeps tab navigation keyboard-accessible and tabular shells horizontally scrollable', async () => {
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()

    const overviewTab = screen.getByRole('tab', { name: 'Overview' })
    await act(async () => overviewTab.focus())
    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('tab', { name: 'Time' })).toHaveAttribute('data-state', 'active')
    expect(screen.getByRole('figure', { name: 'Daily activity chart' })).toBeInTheDocument()
    expect(document.querySelector('[data-table-scroll-container="true"] > table')).toBeInTheDocument()
  })

  it('declares responsive CSS layout and preserves wide-table overflow', async () => {
    render(<ActivityOverviewPage />)
    const user = userEvent.setup()
    const overviewGrid = screen.getByRole('tabpanel').querySelector('[data-content-grid="responsive"]')
    expect(overviewGrid).toHaveAttribute('data-mobile-layout', 'stacked')
    expect(overviewGrid).toHaveClass(styles.blockGrid)
    const css = readFileSync(path.resolve(process.cwd(), 'src/components/dashboard/dashboard.module.css'), 'utf8')
    expect(css).toMatch(/\.blockGrid,[^{}]*\{\s*display: grid;\s*grid-template-columns: repeat\(2, /)
    expect(css).toMatch(/@media \(width < 768px\) \{[\s\S]*\.blockGrid,[^{}]*\{\s*grid-template-columns: minmax\(0, 1fr\);/)

    await user.click(screen.getByRole('tab', { name: 'Events' }))
    const eventsPanel = screen.getByRole('tabpanel')
    const table = within(eventsPanel).getByRole('table', { name: 'Recent activity events' })
    expect(table.parentElement).toHaveAttribute('data-table-scroll-container', 'true')
    expect(eventsPanel.querySelector('[data-content-grid="responsive"]')).toHaveAttribute('data-mobile-layout', 'stacked')
  })

  it('keeps unavailable projection and unsupported comparison states explicit', async () => {
    installQueries({
      'activity-overview-daily-metrics': queryState(undefined, new Error('daily unavailable')),
      'activity-overview-diagnostics': queryState(undefined, new Error('diagnostics unavailable')),
    })

    render(<ActivityOverviewPage />)

    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: 'Time' }))
    expect(
      await screen.findByText(/Daily metrics is unavailable for this authorized scope/)
    ).toBeInTheDocument()
    expect(
      await screen.findByText(/No previous-period comparison contract exists/)
    ).toBeInTheDocument()
  })

  it('does not invent a limitation when a partial pulse returns an empty limitation list', () => {
    installQueries({
      'activity-overview-company-pulse': queryState({
        ...pulse,
        coverage: { ...pulse.coverage, limitations: [] },
      }),
    })

    render(<ActivityOverviewPage />)

    expect(screen.getByText('No limitations were returned.')).toBeInTheDocument()
  })

  it('keeps user-scoped data visible when diagnostics capability is denied', async () => {
    const forbidden = new ActivityIntelligenceRequestError(403, 'FORBIDDEN', 'Forbidden')
    installQueries({
      'activity-overview-company-pulse': queryState(undefined, forbidden),
      'activity-overview-diagnostics': queryState(undefined, forbidden),
      'activity-overview-event-stream': queryState(undefined, forbidden),
    })

    render(<ActivityOverviewPage />)

    expect(screen.getByText(/workspace\.runtime_diagnostics\.read capability/i)).toBeInTheDocument()
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: 'Time' }))
    expect((await screen.findAllByText('Sessions')).length).toBeGreaterThan(0)
  })

  it('does not use an unrelated diagnostic event for selected-object context', async () => {
    const unrelatedDiagnostics = {
      ...diagnostics,
      events: [
        {
          ...diagnostics.events[0],
          object_id: '00000000-0000-4000-8000-000000000007',
        },
      ],
    }
    installQueries({
      'activity-overview-diagnostics': queryState(unrelatedDiagnostics),
      'activity-overview-event-stream': queryState(unrelatedDiagnostics),
    })

    render(<ActivityOverviewPage />)

    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: 'Context' }))
    expect(
      await screen.findByText(/No diagnostic event matching the selected object/)
    ).toBeInTheDocument()
    expect(screen.getAllByText('n/a').length).toBeGreaterThan(0)
  })
})
