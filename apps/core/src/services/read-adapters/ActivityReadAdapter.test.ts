import { describe, expect, it, vi } from 'vitest'

import { ANSWER_CONTRACTS, type AnswerContract } from './answerability'
import {
  ACTIVITY_READ_DOMAIN,
  ActivityReadAdapter,
  parseActivityRecordRef,
  selectActivityReadShape,
  type ActivityDailyMetricsRow,
  type ActivityIntelligenceReadPort,
  type ActivityObjectBehaviorRow,
  type ActivityTaskFrictionState,
  type ActivityWorkspaceReadInput,
  type TaskFrictionReadPort,
} from './ActivityReadAdapter'
import { ReadAdapterRequestError } from './ReadAdapter'

const TENANT = '00000000-0000-4000-8000-000000000001'
const WORKSPACE = '00000000-0000-4000-8000-000000000004'
const USER = '10000000-0000-4000-8000-000000000001'
const OTHER_USER = '10000000-0000-4000-8000-000000000002'
const TASK_ID = '33333333-3333-4333-8333-333333333333'
const NOTE_ID = '44444444-4444-4444-8444-444444444444'
const CHAT_ID = '55555555-5555-4555-8555-555555555555'
const FOREIGN_APPROVAL_ID = '66666666-6666-4666-8666-666666666666'
const UNAVAILABLE_MESSAGE = 'Activity behavior details are unavailable for this request.'

function recentItem(index: number) {
  return {
    object_type: 'task' as const,
    object_id: `0000000${index}-1111-4111-8111-111111111111`,
    title: `Objekt ${index}`,
    href: `/tasks/0000000${index}-1111-4111-8111-111111111111`,
    last_opened_at: `2026-08-2${index}T09:00:00.000Z`,
  }
}

/**
 * A deliberately partial row: the port's return type is the full `daily_user_metrics` selectable
 * (id, tenant_id, workspace_id, ... every column), and this fixture carries only the columns the
 * adapter actually reads. The cast says so rather than retyping every internal column the test
 * never inspects.
 */
function dailyRow(date: string): ActivityDailyMetricsRow {
  return {
    metric_date: date,
    timezone: 'Europe/Vienna',
    first_active_at: new Date(`${date}T07:00:00.000Z`),
    last_active_at: new Date(`${date}T17:00:00.000Z`),
    session_count: 3,
    total_duration_ms: 36_000_000,
    total_active_ms: 30_000_000,
    total_idle_ms: 6_000_000,
    surfaces_opened_count: 5,
    unique_surfaces_count: 3,
    unique_objects_touched_count: 4,
    todo_captured_count: 1,
    todo_converted_count: 1,
    todo_ignored_count: 0,
    task_created_count: 2,
    task_started_count: 2,
    task_completed_count: 1,
    task_postponed_count: 0,
    task_blocked_count: 0,
    task_unblocked_count: 0,
    task_reopened_count: 0,
    sprint_started_count: 1,
    sprint_completed_count: 1,
    sprint_abandoned_count: 0,
    sprint_total_planned_minutes: 25,
    sprint_total_actual_ms: 1_500_000,
    sara_suggestion_generated_count: 2,
    sara_suggestion_accepted_count: 1,
    sara_suggestion_rejected_count: 0,
    sara_suggestion_ignored_count: 1,
    permission_requested_count: 0,
    permission_approved_count: 0,
    permission_denied_count: 0,
    tool_execution_started_count: 4,
    tool_execution_completed_count: 4,
    tool_execution_failed_count: 0,
    open_task_count: 6,
    overdue_task_count: 1,
    blocked_task_count: 0,
    stale_task_count: 2,
  } as unknown as ActivityDailyMetricsRow
}

/** Same partial-fixture convention as {@link dailyRow}, for `object_behavior_profile`. */
function objectBehaviorProfile(
  objectType: 'task' | 'chat_thread' = 'task'
): ActivityObjectBehaviorRow {
  return {
    object_type: objectType,
    object_title: 'Angebot pruefen',
    parent_object_type: null,
    parent_object_id: null,
    first_seen_at: new Date('2026-08-01T00:00:00.000Z'),
    last_touched_at: new Date('2026-08-20T00:00:00.000Z'),
    last_state_change_at: new Date('2026-08-19T00:00:00.000Z'),
    open_count: 5,
    view_count: 5,
    update_count: 2,
    total_view_duration_ms: 12_000,
    total_active_duration_ms: 10_000,
    total_idle_duration_ms: 2_000,
    completed_count: 0,
    postponed_count: 2,
    blocked_count: 1,
    unblocked_count: 1,
    reopened_count: 0,
    sprint_started_count: 1,
    sprint_completed_count: 0,
    sprint_abandoned_count: 0,
    sara_suggestion_count: 3,
    sara_suggestion_accepted_count: 1,
    sara_suggestion_rejected_count: 0,
    current_status: 'in_progress',
    current_priority: 'high',
    current_category: null,
    known_friction_reason: 'too_big',
    recommended_support_level: 2,
    recommended_next_action: 'Split into smaller tasks',
    current_score_summary: {
      stale_score: 0.1,
      friction_score: 0.4,
      support_needed_score: 0.3,
      drift_score: 0,
    },
    calculated_at: new Date('2026-08-20T06:00:00.000Z'),
  } as unknown as ActivityObjectBehaviorRow
}

/** Same partial-fixture convention as {@link dailyRow}, for `TaskSupportService.getFrictionStateForTask`. */
function frictionState(): ActivityTaskFrictionState {
  return {
    id: TASK_ID,
    title: 'Angebot pruefen',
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
    last_friction_check_at: new Date('2026-08-19T00:00:00.000Z'),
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
  } as unknown as ActivityTaskFrictionState
}

function activityPort(
  overrides: Partial<ActivityIntelligenceReadPort> = {}
): ActivityIntelligenceReadPort {
  return {
    getRecents: vi.fn(async () => []),
    searchRecents: vi.fn(),
    getDailyMetrics: vi.fn(async () => []),
    getObjectBehavior: vi.fn(async () => undefined),
    ...overrides,
  }
}

function taskPort(overrides: Partial<TaskFrictionReadPort> = {}): TaskFrictionReadPort {
  return {
    getFrictionStateForTask: vi.fn(async () => null),
    ...overrides,
  }
}

function request(overrides: Partial<ActivityWorkspaceReadInput> = {}): ActivityWorkspaceReadInput {
  return {
    domain: ACTIVITY_READ_DOMAIN,
    tenantId: TENANT,
    workspaceId: TENANT,
    userId: USER,
    answerContract: 'list',
    readMode: 'recents',
    count: 5,
    ...overrides,
  }
}

async function readRefusal(read: Promise<unknown>): Promise<ReadAdapterRequestError> {
  try {
    await read
  } catch (error) {
    if (error instanceof ReadAdapterRequestError) return error
    throw error
  }
  throw new Error('Expected a ReadAdapterRequestError')
}

describe('parseActivityRecordRef', () => {
  it('parses a known object_type prefix', () => {
    expect(parseActivityRecordRef(`task:${TASK_ID}`)).toEqual({
      objectType: 'task',
      objectId: TASK_ID,
    })
  })

  it('refuses an object_type outside the activity destination registry', () => {
    expect(() => parseActivityRecordRef(`email_thread:${TASK_ID}`)).toThrow(/one of/)
  })

  it('refuses a non-uuid id', () => {
    expect(() => parseActivityRecordRef('task:not-a-uuid')).toThrow(/uuid/)
  })
})

describe('selectActivityReadShape', () => {
  it('maps each read mode to its own shape', () => {
    expect(selectActivityReadShape({ answerContract: 'list', readMode: 'recents' })).toBe(
      'activity.recents'
    )
    expect(selectActivityReadShape({ answerContract: 'fact', readMode: 'task_support' })).toBe(
      'activity.task_support'
    )
  })

  it('refuses interpretive contracts with one shared reason', () => {
    for (const contract of ['relationship', 'explain', 'research'] as AnswerContract[]) {
      expect(selectActivityReadShape({ answerContract: contract, readMode: 'recents' })).toBe(
        'activity.interpretive_unavailable'
      )
    }
  })

  it('refuses aggregate distinctly', () => {
    expect(selectActivityReadShape({ answerContract: 'aggregate', readMode: 'recents' })).toBe(
      'activity.aggregate_unavailable'
    )
  })

  it('leaves every other contract on a real shape', () => {
    const served = ANSWER_CONTRACTS.filter(
      (contract) => !['relationship', 'explain', 'research', 'aggregate'].includes(contract)
    )
    for (const contract of served) {
      expect(selectActivityReadShape({ answerContract: contract, readMode: 'recents' })).toBe(
        'activity.recents'
      )
    }
  })
})

describe('ActivityReadAdapter request validation', () => {
  it('refuses record_ref on recents', async () => {
    const adapter = new ActivityReadAdapter(activityPort(), taskPort())
    await expect(adapter.read(request({ recordRef: `task:${TASK_ID}` }))).rejects.toThrow(
      ReadAdapterRequestError
    )
  })

  it('refuses date_range on object_behavior', async () => {
    const adapter = new ActivityReadAdapter(activityPort(), taskPort())
    await expect(
      adapter.read(
        request({
          readMode: 'object_behavior',
          recordRef: `task:${TASK_ID}`,
          dateRange: { from: '2026-08-01T00:00:00.000Z', to: '2026-08-02T00:00:00.000Z' },
        })
      )
    ).rejects.toThrow(/does not take date_range/)
  })

  it('refuses object_behavior without record_ref', async () => {
    const adapter = new ActivityReadAdapter(activityPort(), taskPort())
    await expect(adapter.read(request({ readMode: 'object_behavior' }))).rejects.toThrow(
      /requires record_ref/
    )
  })

  it('refuses daily_metrics without both date_range bounds', async () => {
    const adapter = new ActivityReadAdapter(activityPort(), taskPort())
    await expect(
      adapter.read(
        request({ readMode: 'daily_metrics', dateRange: { from: '2026-08-01T00:00:00.000Z' } })
      )
    ).rejects.toThrow(/requires date_range/)
  })

  it('refuses daily_metrics when from is after to', async () => {
    const adapter = new ActivityReadAdapter(activityPort(), taskPort())
    await expect(
      adapter.read(
        request({
          readMode: 'daily_metrics',
          dateRange: { from: '2026-08-10T00:00:00.000Z', to: '2026-08-01T00:00:00.000Z' },
        })
      )
    ).rejects.toThrow(/must not be after/)
  })

  it('refuses daily_metrics spanning more than 92 days', async () => {
    const adapter = new ActivityReadAdapter(activityPort(), taskPort())
    await expect(
      adapter.read(
        request({
          readMode: 'daily_metrics',
          dateRange: { from: '2026-01-01T00:00:00.000Z', to: '2026-12-31T00:00:00.000Z' },
        })
      )
    ).rejects.toThrow(/serves at most 92 days/)
  })

  it('refuses task_support with a record_ref of the wrong object_type', async () => {
    const adapter = new ActivityReadAdapter(activityPort(), taskPort())
    await expect(
      adapter.read(request({ readMode: 'task_support', recordRef: `note:${NOTE_ID}` }))
    ).rejects.toThrow(/must be task:<uuid>/)
  })
})

describe('ActivityReadAdapter recents', () => {
  it('reports predicate_exhausted when fewer items than requested come back', async () => {
    const port = activityPort({ getRecents: vi.fn(async () => [recentItem(1), recentItem(2)]) })
    const adapter = new ActivityReadAdapter(port, taskPort())

    const result = await adapter.read(
      request({ readMode: 'recents', workspaceId: WORKSPACE, count: 5 })
    )

    expect(port.getRecents).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        workspaceId: WORKSPACE,
        userId: USER,
        limit: 6,
      })
    )
    expect(result.records).toHaveLength(2)
    expect(result.meta.coverage.predicate_exhausted).toBe(true)
    expect(result.meta.coverage.has_more).toBe(false)
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
  })

  it('probes one extra item to prove more activity exists', async () => {
    const items = [recentItem(1), recentItem(2), recentItem(3)]
    const port = activityPort({ getRecents: vi.fn(async () => items) })
    const adapter = new ActivityReadAdapter(port, taskPort())

    const result = await adapter.read(request({ readMode: 'recents', count: 2 }))

    expect(result.records).toHaveLength(2)
    expect(result.meta.coverage.has_more).toBe(true)
    expect(result.meta.coverage.predicate_exhausted).toBe(false)
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
  })

  it('cannot tell whether more exists once the request saturates the service ceiling', async () => {
    const items = Array.from({ length: 20 }, (_, index) => recentItem((index % 9) + 1))
    const port = activityPort({ getRecents: vi.fn(async () => items) })
    const adapter = new ActivityReadAdapter(port, taskPort())

    const result = await adapter.read(request({ readMode: 'recents', count: 20 }))

    expect(port.getRecents).toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }))
    expect(result.records).toHaveLength(20)
    expect(result.meta.coverage.has_more).toBe(true)
    expect(result.meta.limitations[0]).toContain('cannot tell whether further activity exists')
  })
})

describe('ActivityReadAdapter daily_metrics', () => {
  it('reads the complete population of the date_range and windows it by count', async () => {
    const rows = [dailyRow('2026-08-20'), dailyRow('2026-08-19'), dailyRow('2026-08-18')]
    const port = activityPort({ getDailyMetrics: vi.fn(async () => rows) })
    const adapter = new ActivityReadAdapter(port, taskPort())

    const result = await adapter.read(
      request({
        readMode: 'daily_metrics',
        count: 2,
        dateRange: { from: '2026-08-01T00:00:00.000Z', to: '2026-08-20T00:00:00.000Z' },
      })
    )

    expect(port.getDailyMetrics).toHaveBeenCalledWith(
      TENANT,
      USER,
      new Date('2026-08-01T00:00:00.000Z'),
      new Date('2026-08-20T00:00:00.000Z'),
      TENANT
    )
    expect(result.records).toHaveLength(2)
    expect(result.meta.coverage.predicate_exhausted).toBe(true)
    expect(result.meta.coverage.has_more).toBe(true)
    expect(result.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
  })

  it('is authoritative when count is not smaller than the matched population', async () => {
    const rows = [dailyRow('2026-08-20')]
    const port = activityPort({ getDailyMetrics: vi.fn(async () => rows) })
    const adapter = new ActivityReadAdapter(port, taskPort())

    const result = await adapter.read(
      request({
        readMode: 'daily_metrics',
        count: 10,
        dateRange: { from: '2026-08-20T00:00:00.000Z', to: '2026-08-20T00:00:00.000Z' },
      })
    )

    expect(result.records).toHaveLength(1)
    expect(result.records[0]).toMatchObject({
      open_task_count: 6,
      overdue_task_count: 1,
      blocked_task_count: 0,
      stale_task_count: 2,
      historical_backlog: {
        state: 'unavailable',
        reason: 'HISTORICAL_BACKLOG_NOT_MATERIALIZED',
      },
    })
    expect(result.meta.coverage.has_more).toBe(false)
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.limitations.join(' ')).toContain('not materialized historical backlog facts')
  })

  it('keeps an unmeasurable duration null and a measured zero zero in the same read', async () => {
    // Both poles in one test on purpose. A guard that only pins the `null` day passes while a
    // measured zero is still serialized as `null`, and a guard that only pins the `0` day passes
    // while `Number(null)` is still quietly restating "not measured" as "measured, and it was 0".
    const unmeasured = {
      ...dailyRow('2026-08-20'),
      total_active_ms: null,
      total_idle_ms: null,
    } as unknown as ActivityDailyMetricsRow
    const measuredZero = {
      ...dailyRow('2026-08-19'),
      total_active_ms: 0,
      total_idle_ms: 0,
    } as unknown as ActivityDailyMetricsRow
    const port = activityPort({ getDailyMetrics: vi.fn(async () => [unmeasured, measuredZero]) })
    const adapter = new ActivityReadAdapter(port, taskPort())

    const result = await adapter.read(
      request({
        readMode: 'daily_metrics',
        dateRange: { from: '2026-08-19T00:00:00.000Z', to: '2026-08-20T00:00:00.000Z' },
      })
    )

    expect(result.records[0]).toMatchObject({
      metric_date: '2026-08-20',
      total_active_ms: null,
      total_idle_ms: null,
    })
    expect(result.records[1]).toMatchObject({
      metric_date: '2026-08-19',
      total_active_ms: 0,
      total_idle_ms: 0,
    })
    expect(result.meta.limitations.join(' ')).toContain('Do not read a null as zero')
  })

  it('allows the negative claim of an empty range', async () => {
    const port = activityPort({ getDailyMetrics: vi.fn(async () => []) })
    const adapter = new ActivityReadAdapter(port, taskPort())

    const result = await adapter.read(
      request({
        readMode: 'daily_metrics',
        answerContract: 'fact',
        dateRange: { from: '2026-08-20T00:00:00.000Z', to: '2026-08-20T00:00:00.000Z' },
      })
    )

    expect(result.records).toEqual([])
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
  })

  it('forwards the active workspace instead of substituting the tenant', async () => {
    const port = activityPort({ getDailyMetrics: vi.fn(async () => []) })
    const adapter = new ActivityReadAdapter(port, taskPort())

    await adapter.read(
      request({
        workspaceId: WORKSPACE,
        readMode: 'daily_metrics',
        dateRange: { from: '2026-08-20T00:00:00.000Z', to: '2026-08-20T00:00:00.000Z' },
      })
    )

    expect(port.getDailyMetrics).toHaveBeenCalledWith(
      TENANT,
      USER,
      new Date('2026-08-20T00:00:00.000Z'),
      new Date('2026-08-20T00:00:00.000Z'),
      WORKSPACE
    )
  })
})

describe('ActivityReadAdapter object_behavior', () => {
  it('returns an honest empty result for an accessible object with no computed profile', async () => {
    const port = activityPort({ getObjectBehavior: vi.fn(async () => undefined) })
    const adapter = new ActivityReadAdapter(port, taskPort())

    const result = await adapter.read(
      request({ readMode: 'object_behavior', recordRef: `task:${TASK_ID}` })
    )

    expect(port.getObjectBehavior).toHaveBeenCalledWith(TENANT, 'task', TASK_ID, USER, TENANT)
    expect(result.records).toEqual([])
    expect(result.meta.source_refs).toEqual([`task:${TASK_ID}`])
    expect(result.meta.coverage).toMatchObject({
      returned_count: 0,
      predicate_exhausted: true,
      negative_claims_allowed: true,
    })
    expect(result.meta.limitations.join(' ')).toContain('No computed activity behavior profile')
  })

  it('returns the profile counters when one exists', async () => {
    const port = activityPort({ getObjectBehavior: vi.fn(async () => objectBehaviorProfile()) })
    const adapter = new ActivityReadAdapter(port, taskPort())

    const result = await adapter.read(
      request({ readMode: 'object_behavior', recordRef: `task:${TASK_ID}` })
    )

    expect(port.getObjectBehavior).toHaveBeenCalledWith(TENANT, 'task', TASK_ID, USER, TENANT)
    expect(result.records[0]).toMatchObject({
      ref: `task:${TASK_ID}`,
      known_friction_reason: 'too_big',
      recommended_support_level: 2,
    })
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
  })

  it('keeps an unmeasurable profile duration null and a measured zero zero', async () => {
    // Same both-pole construction as the daily_metrics guard: `getObjectBehavior` overlays these
    // two fields from `metadata.duration_coverage`, which is `null` when the recorded-close
    // coverage could not pair the events. `Number(null)` would publish that as a measured `0`.
    const unmeasured = {
      ...objectBehaviorProfile(),
      total_active_duration_ms: null,
      total_idle_duration_ms: 0,
    } as unknown as ActivityObjectBehaviorRow
    const port = activityPort({ getObjectBehavior: vi.fn(async () => unmeasured) })
    const adapter = new ActivityReadAdapter(port, taskPort())

    const result = await adapter.read(
      request({ readMode: 'object_behavior', recordRef: `task:${TASK_ID}` })
    )

    expect(result.records[0]).toMatchObject({
      total_active_duration_ms: null,
      total_idle_duration_ms: 0,
    })
    expect(result.meta.limitations.join(' ')).toContain('Do not read a null as zero')
  })

  it('passes the owner identity when authorizing a private chat thread profile', async () => {
    const getObjectBehavior = vi.fn(
      async (_tenantId: string, _objectType: string, _objectId: string, viewerUserId: string) =>
        viewerUserId === USER ? objectBehaviorProfile('chat_thread') : null
    )
    const adapter = new ActivityReadAdapter(activityPort({ getObjectBehavior }), taskPort())

    const result = await adapter.read(
      request({ readMode: 'object_behavior', recordRef: `chat_thread:${CHAT_ID}` })
    )

    expect(getObjectBehavior).toHaveBeenCalledWith(TENANT, 'chat_thread', CHAT_ID, USER, TENANT)
    expect(result.records).toHaveLength(1)
    expect(result.records[0]).toMatchObject({
      ref: `chat_thread:${CHAT_ID}`,
      object_type: 'chat_thread',
    })
  })

  it('gives a non-owner a generic reference-free refusal', async () => {
    const getObjectBehavior = vi.fn(
      async (_tenantId: string, _objectType: string, _objectId: string, viewerUserId: string) =>
        viewerUserId === USER ? objectBehaviorProfile('chat_thread') : null
    )
    const adapter = new ActivityReadAdapter(activityPort({ getObjectBehavior }), taskPort())

    const refusal = await readRefusal(
      adapter.read(
        request({
          userId: OTHER_USER,
          readMode: 'object_behavior',
          recordRef: `chat_thread:${CHAT_ID}`,
        })
      )
    )

    expect(getObjectBehavior).toHaveBeenCalledWith(
      TENANT,
      'chat_thread',
      CHAT_ID,
      OTHER_USER,
      TENANT
    )
    expect(refusal).toBeInstanceOf(ReadAdapterRequestError)
    expect(refusal).toMatchObject({ code: 'not_found', message: UNAVAILABLE_MESSAGE })
    expect(refusal.message).not.toContain(CHAT_ID)
    expect(refusal.message).not.toContain('Angebot pruefen')
  })

  it('refuses a foreign-tenant object without attributing a missing profile or returning provenance', async () => {
    const port = activityPort({ getObjectBehavior: vi.fn(async () => null) })
    const adapter = new ActivityReadAdapter(port, taskPort())

    const refusal = await readRefusal(
      adapter.read(
        request({
          readMode: 'object_behavior',
          recordRef: `approval:${FOREIGN_APPROVAL_ID}`,
        })
      )
    )

    expect(port.getObjectBehavior).toHaveBeenCalledWith(
      TENANT,
      'approval',
      FOREIGN_APPROVAL_ID,
      USER,
      TENANT
    )
    expect(refusal).toBeInstanceOf(ReadAdapterRequestError)
    expect(refusal).toMatchObject({ code: 'not_found', message: UNAVAILABLE_MESSAGE })
    expect(refusal.message).not.toContain(FOREIGN_APPROVAL_ID)
    expect(refusal).not.toHaveProperty('meta')
  })
})

describe('ActivityReadAdapter task_support', () => {
  it('turns a task that does not exist into a named refusal', async () => {
    const adapter = new ActivityReadAdapter(activityPort(), taskPort())

    await expect(
      adapter.read(request({ readMode: 'task_support', recordRef: `task:${TASK_ID}` }))
    ).rejects.toMatchObject({ name: 'ReadAdapterRequestError', code: 'not_found' })
  })

  it('returns the friction state and support options for one task', async () => {
    const port = taskPort({ getFrictionStateForTask: vi.fn(async () => frictionState()) })
    const adapter = new ActivityReadAdapter(activityPort(), port)

    const result = await adapter.read(
      request({ readMode: 'task_support', recordRef: `task:${TASK_ID}` })
    )

    expect(port.getFrictionStateForTask).toHaveBeenCalledWith(TENANT, TASK_ID)
    expect(result.records[0]).toMatchObject({
      ref: `task:${TASK_ID}`,
      friction_reason: 'too_big',
      support_level: 2,
    })
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
  })
})

describe('ActivityReadAdapter unserved contracts', () => {
  it('runs nothing for a contract no reviewed shape serves, and says so first', async () => {
    const port = activityPort()
    const adapter = new ActivityReadAdapter(port, taskPort())

    const result = await adapter.read(request({ answerContract: 'explain' }))

    expect(port.getRecents).not.toHaveBeenCalled()
    expect(result.records).toEqual([])
    expect(result.meta.answerability.reason_code).toBe('no_shape_serves_contract')
    expect(result.meta.limitations[0]).toContain('ran no query at all')
  })

  it('refuses to state a number for aggregate', async () => {
    const adapter = new ActivityReadAdapter(activityPort(), taskPort())

    const result = await adapter.read(request({ answerContract: 'aggregate' }))

    expect(result.meta.limitations.join(' ')).toContain('summing across days or objects')
  })
})

it('leaves out a task that is closed to AI in every mode that names one, and counts it in the list', async () => {
  const [first, second] = [recentItem(1), recentItem(2)]
  const adapter = new ActivityReadAdapter(activityPort({ getRecents: vi.fn(async () => [first, second]) }), taskPort(),
    async (_tenant, ids) => new Set(ids.filter(id => id === first.object_id || id === TASK_ID)))
  const read = await adapter.read(request({ readMode: 'recents', workspaceId: WORKSPACE, count: 5 }))
  expect(read.records.map(row => row.title)).toEqual([second.title])
  expect(JSON.stringify(read)).not.toContain(first.object_id)
  expect(read.meta.limitations.join(' ')).toContain('1 of the last opened objects is a task closed to AI')
  for (const readMode of ['task_support', 'object_behavior'] as const)
    await expect(adapter.read(request({ readMode, recordRef: `task:${TASK_ID}`, workspaceId: WORKSPACE }))).rejects.toMatchObject({ code: 'not_found' })
})

it('finds matching visible activity beyond the first source page and binds continuation to the caller', async () => {
  const source = activityPort({ searchRecents: vi.fn(async ({ offset }) => ({
    items: [{ ...recentItem(offset ? 4 : 3), title: 'Example' }],
    examined: 3, matches: 2, withheld: 1, remaining: offset ? 0 : 1,
    nextOffset: offset ? null : 3, shown: offset ? 1 : 0,
  })) })
  const reader = new ActivityReadAdapter(source, taskPort(), async () => { throw Error('A second lookup is not needed') })
  const first = await reader.read(request({ name: 'example', count: 1 }))
  expect(first.records.map(row => row.ref)).toEqual(['task:' + recentItem(3).object_id])
  expect(first.meta.coverage).toMatchObject({ examined_count: 3, total_count: 2, omitted_count: 1, shown_before: 0 })
  expect(first.meta.limitations.join(' ')).toContain('1 opened task')
  const cursor = first.meta.continuation.token!
  for (const change of [{ userId: OTHER_USER }, { name: 'another' }, { workspaceId: WORKSPACE }])
    await expect(reader.read(request({ name: 'example', count: 1, cursor, ...change }))).rejects.toMatchObject({ code: 'stale_cursor' })
  const last = await reader.read(request({ name: 'example', count: 1, cursor }))
  expect(last.records.map(row => row.ref)).toEqual(['task:' + recentItem(4).object_id])
  expect(last.meta.coverage).toMatchObject({ examined_count: 3, total_count: 2, omitted_count: 0, shown_before: 1, has_more: false })
  expect(source.searchRecents).toHaveBeenCalledTimes(2)
  expect(source.searchRecents).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'example', offset: 3, limit: 1 }))
})
