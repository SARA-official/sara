import { beforeEach, describe, expect, it, vi } from 'vitest'

import { authFetch, getAuthHeaders } from '@/lib/auth-utils'
import {
  ActivityIntelligenceRequestError,
  getActivityEventsDiagnostics,
  getActivityEventsDebug,
  getCompanyPulse,
  getObjectContextGraph,
  getTaskSupport,
} from './activity-intelligence'

vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://core.example.test' }))
vi.mock('@/lib/auth-utils', () => ({ authFetch: vi.fn(), getAuthHeaders: vi.fn() }))

const pulse = {
  schema: 'sara.activity-intelligence.company-pulse.v1' as const,
  scope: {
    kind: 'workspace' as const,
    tenant_id: '00000000-0000-4000-8000-000000000001',
    workspace_id: '00000000-0000-4000-8000-000000000001',
    user_id: '00000000-0000-4000-8000-000000000002',
  },
  as_of: '2026-09-20T12:00:00.000Z',
  window: {
    basis: 'activity_events.occurred_at' as const,
    days: 14,
    from: '2026-09-06T12:00:00.000Z',
    to: '2026-09-20T12:00:00.000Z',
  },
  freshness: {
    state: 'current' as const,
    measured_at: '2026-09-20T12:00:00.000Z',
    current_within_seconds: 86400,
    lag_seconds: 120,
    latest_event_occurred_at: '2026-09-20T11:55:00.000Z',
    latest_event_received_at: '2026-09-20T11:58:00.000Z',
    latest_projection_calculated_at: null,
  },
  coverage: {
    state: 'partial' as const,
    sources: {
      activity_events: 'complete' as const,
      current_tasks: 'complete' as const,
      friction_support: 'complete' as const,
      authorized_links: 'partial' as const,
      daily_projection: 'unavailable' as const,
    },
    limitations: ['No daily activity projection has been calculated yet.'],
  },
  activity: {
    state: 'available' as const,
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
    state: 'available' as const,
    basis: 'current_task_rows' as const,
    measured_at: '2026-09-20T12:00:00.000Z',
    open_count: 1,
    overdue_count: 0,
    blocked_count: 0,
    stale: {
      state: 'unavailable' as const,
      count: null,
      reason: 'CANONICAL_STALE_PREDICATE_UNAVAILABLE' as const,
    },
  },
  friction_support: {
    state: 'available' as const,
    measured_at: '2026-09-20T12:00:00.000Z',
    tasks_needing_support: 0,
    elevated_support_count: 0,
    most_common_friction_reason: null,
  },
  links: [],
}

function response(body: unknown, status = 200, statusText = 'OK'): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('Company Pulse API client', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('uses the authenticated canonical endpoint and parses the shared response contract', async () => {
    vi.mocked(authFetch).mockResolvedValue(response(pulse))

    await expect(getCompanyPulse({ windowDays: 14, linkLimit: 5 })).resolves.toEqual(pulse)
    expect(authFetch).toHaveBeenCalledWith(
      'https://core.example.test/api/activity-intelligence/company-pulse?window_days=14&link_limit=5',
      expect.objectContaining({ cache: 'no-store' })
    )
  })

  it('fails closed when the server response does not match the contract', async () => {
    vi.mocked(authFetch).mockResolvedValue(response({ schema: 'wrong' }))

    await expect(getCompanyPulse()).rejects.toMatchObject({
      status: 502,
      code: 'INVALID_COMPANY_PULSE_RESPONSE',
    })
  })

  it('preserves forbidden and server failure status for distinct UI states', async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(
      response({ error_code: 'FORBIDDEN' }, 403, 'Forbidden')
    )
    const forbidden = await getCompanyPulse().catch((error) => error)
    expect(forbidden).toBeInstanceOf(ActivityIntelligenceRequestError)
    expect(forbidden).toMatchObject({ status: 403, code: 'FORBIDDEN' })

    vi.mocked(authFetch).mockResolvedValueOnce(
      response({ message: 'Try again later' }, 500, 'Boom')
    )
    const failed = await getCompanyPulse().catch((error) => error)
    expect(failed).toMatchObject({ status: 500, message: 'Try again later' })
  })
})

describe('task support API client', () => {
  const taskId = '00000000-0000-4000-8000-000000000003'
  const state = {
    id: taskId,
    tenant_id: '00000000-0000-4000-8000-000000000001',
    hat_id: '00000000-0000-4000-8000-000000000004',
    title: 'Prepare customer follow-up',
    status: 'in_progress',
    priority: 'high',
    energy_required: 'medium',
    cognitive_load: 'medium',
    emotional_friction: 'low',
    support_level: 2,
    support_source: 'sara_inferred',
    friction_reason: 'too_big',
    friction_source: 'sara_inferred',
    friction_reason_details: null,
    blocked_reason: null,
    blocked_by_text: null,
    waiting_for_object_type: null,
    waiting_for_object_id: null,
    waiting_for_person_name: null,
    waiting_since: null,
    follow_up_at: null,
    definition_of_done: null,
    next_action: 'Split into smaller tasks',
    last_friction_check_at: '2026-09-20T12:00:00.000Z',
    last_support_offered_at: null,
    last_support_accepted_at: null,
    last_support_rejected_at: null,
    support_options: [
      {
        support_type: 'breakdown',
        label: 'Split into smaller tasks',
        support_level: 2,
        recommended: true,
      },
    ],
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('reads the authenticated task-specific endpoint and returns its support state', async () => {
    vi.mocked(authFetch).mockResolvedValue(response({ ok: true, state }))

    await expect(getTaskSupport(taskId)).resolves.toEqual(state)
    expect(authFetch).toHaveBeenCalledWith(
      `https://core.example.test/api/activity-intelligence/tasks/${taskId}/support`,
      expect.objectContaining({ cache: 'no-store', signal: undefined })
    )
  })

  it('preserves not-found and unavailable errors for the later selection UI', async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(
      response({ ok: false, error_code: 'TASK_NOT_FOUND' }, 404, 'Not Found')
    )
    await expect(getTaskSupport(taskId)).rejects.toMatchObject({
      status: 404,
      code: 'TASK_NOT_FOUND',
    })

    vi.mocked(authFetch).mockResolvedValueOnce(
      response({ ok: false, error_code: 'ACTIVITY_UNAVAILABLE' }, 503, 'Unavailable')
    )
    await expect(getTaskSupport(taskId)).rejects.toMatchObject({
      status: 503,
      code: 'ACTIVITY_UNAVAILABLE',
    })
  })

  it('preserves authorization errors and rejects malformed successful payloads', async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(
      response({ error_code: 'FORBIDDEN' }, 403, 'Forbidden')
    )
    const forbidden = await getTaskSupport(taskId).catch((error) => error)
    expect(forbidden).toBeInstanceOf(ActivityIntelligenceRequestError)
    expect(forbidden).toMatchObject({ status: 403, code: 'FORBIDDEN' })

    vi.mocked(authFetch).mockResolvedValueOnce(response({ ok: true }, 200, 'OK'))
    await expect(getTaskSupport(taskId)).rejects.toMatchObject({
      status: 502,
      code: 'INVALID_TASK_SUPPORT_RESPONSE',
    })
  })

  it('forwards an abort signal so stale task selections can cancel the request', async () => {
    const controller = new AbortController()
    const abortError = new DOMException('The operation was aborted.', 'AbortError')
    vi.mocked(authFetch).mockRejectedValue(abortError)

    await expect(getTaskSupport(taskId, controller.signal)).rejects.toBe(abortError)
    expect(authFetch).toHaveBeenCalledWith(
      `https://core.example.test/api/activity-intelligence/tasks/${taskId}/support`,
      expect.objectContaining({ signal: controller.signal })
    )
  })
})

describe('activity event diagnostics API client', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getAuthHeaders).mockResolvedValue({ Authorization: 'Bearer test' })
  })

  it('forwards an opaque continuation cursor and retains the next cursor', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        response({ events: [], next_cursor: 'opaque-page-2', quality: { total: 0 } })
      )
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      getActivityEventsDebug({ eventType: 'task.opened', cursor: 'opaque-page-1', limit: 25 })
    ).resolves.toMatchObject({ next_cursor: 'opaque-page-2' })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://core.example.test/api/activity-events/debug?event_type=task.opened&limit=25&cursor=opaque-page-1',
      expect.objectContaining({ cache: 'no-store' })
    )

    vi.unstubAllGlobals()
  })

  it('reads the full current quality contract, including durable invalid attempts', async () => {
    vi.mocked(authFetch).mockResolvedValue(
      response({
        events: [],
        next_cursor: null,
        quality: {
          total: 4,
          missing_object_id: 1,
          missing_surface: 2,
          event_type_count: 3,
          destination_open_count: 2,
          destination_close_count: 1,
          missing_visit_id: 1,
          missing_destination_href: 1,
          missing_object_title: 1,
          orphan_close_count: 0,
          stale_open_visit_count: 0,
          duplicate_client_event_attempt_count: 1,
          invalid_event_count: 2,
          active_duration_ms: 1000,
          idle_duration_ms: 200,
          visible_duration_ms: 1200,
        },
      })
    )

    await expect(
      getActivityEventsDiagnostics({ surface: 'tasks', limit: 25 })
    ).resolves.toMatchObject({ quality: { invalid_event_count: 2 } })
    expect(vi.mocked(authFetch)).toHaveBeenCalledWith(
      'https://core.example.test/api/activity-events/debug?surface=tasks&limit=25',
      expect.objectContaining({ cache: 'no-store' })
    )
  })

  it('reads the authenticated object context graph and normalizes numeric confidence', async () => {
    vi.mocked(authFetch).mockResolvedValue(
      response({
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
              confidence: '1.000',
              source: 'backend_lifecycle',
              confirmed_by_user: false,
              created_by_actor_type: 'system',
              created_by_user_id: null,
              metadata: {},
              created_at: '2026-09-20T12:00:00.000Z',
              updated_at: '2026-09-20T12:00:00.000Z',
              deleted_at: null,
            },
          ],
        },
      })
    )

    await expect(
      getObjectContextGraph('task', '00000000-0000-4000-8000-000000000003', 2)
    ).resolves.toMatchObject({ graph: { depth: 1, relationships: [{ confidence: 1 }] } })
    expect(vi.mocked(authFetch)).toHaveBeenCalledWith(
      'https://core.example.test/api/activity-intelligence/object-graph?object_type=task&object_id=00000000-0000-4000-8000-000000000003&depth=2',
      expect.objectContaining({ cache: 'no-store' })
    )
  })
})
