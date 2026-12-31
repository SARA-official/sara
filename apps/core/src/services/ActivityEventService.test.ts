import { describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import {
  ActivityEventService,
  ActivityEventValidationError,
  deriveActivityEventQualityAttemptScope,
  MAX_BROWSER_EVENT_FUTURE_SKEW_MS,
  sanitizeActivityMetadataForDiagnostics,
  sanitizeActivityRoute,
} from './ActivityEventService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const OBJECT_ID = '33333333-3333-4333-8333-333333333333'
const CLIENT_EVENT_ID = '44444444-4444-4444-8444-444444444444'
const VISIT_ID = '55555555-5555-4555-8555-555555555555'

function service(): ActivityEventService {
  return new ActivityEventService({} as Kysely<Database>)
}

describe('ActivityEventService API normalization', () => {
  it('derives diagnostic dimensions while keeping identity server-owned', () => {
    expect(
      deriveActivityEventQualityAttemptScope({
        tenantId: TENANT_ID,
        workspaceId: TENANT_ID,
        userId: USER_ID,
        payload: {
          tenant_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          event_type: 'task.opened',
          context: { surface: 'tasks' },
          object: { object_type: 'task', object_id: OBJECT_ID },
          session: { session_id: VISIT_ID },
        },
      })
    ).toEqual({
      tenantId: TENANT_ID,
      workspaceId: TENANT_ID,
      userId: USER_ID,
      eventType: 'task.opened',
      objectType: 'task',
      objectId: OBJECT_ID,
      sessionId: VISIT_ID,
      surface: 'tasks',
    })
  })

  it('uses authenticated scope and forces browser telemetry to human_user', () => {
    const normalized = service().normalizeApiPayload({
      tenantId: TENANT_ID,
      userId: USER_ID,
      payload: {
        event_type: 'surface.opened',
        occurred_at: '2026-09-16T08:00:00.000Z',
        actor_type: 'sara_ai',
        action: 'opened',
        context: { route: '/tasks?q=private+search&task=33333333-3333-4333-8333-333333333333' },
      },
    })

    expect(normalized.tenantId).toBe(TENANT_ID)
    expect(normalized.workspaceId).toBe(TENANT_ID)
    expect(normalized.userId).toBe(USER_ID)
    expect(normalized.actorType).toBe('human_user')
    expect(normalized.route).toBe('/tasks?task=33333333-3333-4333-8333-333333333333')
  })

  it('retains only semantic route parameters', () => {
    expect(
      sanitizeActivityRoute(
        '/chat?conversation=33333333-3333-4333-8333-333333333333&token=secret&returnUrl=%2Fadmin'
      )
    ).toBe('/chat?conversation=33333333-3333-4333-8333-333333333333')
    expect(sanitizeActivityRoute('/notes?note=abc&view=split&code=oauth')).toBe(
      '/notes?note=abc&view=split'
    )
  })

  it('preserves approval destinations while stripping unrelated query parameters', () => {
    const normalized = service().normalizeApiPayload({
      tenantId: TENANT_ID,
      userId: USER_ID,
      payload: {
        destination_href: '/approvals?approval=approval-1&secret=private-value',
        event_type: 'surface.opened',
        occurred_at: '2026-09-16T08:00:00.000Z',
        action: 'opened',
        context: { surface: 'approvals' },
      },
    })

    expect(normalized.destinationHref).toBe('/approvals?approval=approval-1')
  })

  it('rejects nested raw-content metadata', () => {
    expect(() =>
      service().normalizeApiPayload({
        tenantId: TENANT_ID,
        userId: USER_ID,
        payload: {
          event_type: 'surface.opened',
          occurred_at: '2026-09-16T08:00:00.000Z',
          action: 'opened',
          metadata: { diagnostic: { transcript: 'private content' } },
        },
      })
    ).toThrow(ActivityEventValidationError)
  })

  it('redacts raw and provider content recursively from diagnostic metadata', () => {
    expect(
      sanitizeActivityMetadataForDiagnostics({
        duration_bucket: 'short',
        nested: {
          body: 'private body',
          provider_payload: { token: 'private provider data' },
          safe_code: 'TASK_OPENED',
        },
        items: [{ transcript: 'private transcript' }, { count: 2 }],
      })
    ).toEqual({
      duration_bucket: 'short',
      nested: { safe_code: 'TASK_OPENED' },
      items: [{}, { count: 2 }],
    })
  })

  it('accepts bounded browser clock skew and rejects materially future events', () => {
    const now = new Date('2026-09-20T12:00:00.000Z')
    const payload = {
      event_type: 'surface.opened',
      action: 'opened',
      context: { surface: 'tasks' },
    } as const

    expect(() =>
      service().normalizeApiPayload({
        tenantId: TENANT_ID,
        userId: USER_ID,
        now,
        payload: {
          ...payload,
          occurred_at: new Date(now.getTime() + MAX_BROWSER_EVENT_FUTURE_SKEW_MS).toISOString(),
        },
      })
    ).not.toThrow()

    expect(() =>
      service().normalizeApiPayload({
        tenantId: TENANT_ID,
        userId: USER_ID,
        now,
        payload: {
          ...payload,
          occurred_at: new Date(now.getTime() + MAX_BROWSER_EVENT_FUTURE_SKEW_MS + 1).toISOString(),
        },
      })
    ).toThrow(/allowed browser clock skew/)
  })

  it('validates destination events against the shared lifecycle contract', () => {
    const normalized = service().normalizeApiPayload({
      tenantId: TENANT_ID,
      userId: USER_ID,
      payload: {
        client_event_id: CLIENT_EVENT_ID,
        visit_id: VISIT_ID,
        timezone: 'Europe/Berlin',
        destination_href: `/tasks?task=${OBJECT_ID}`,
        event_type: 'task.opened',
        occurred_at: '2026-09-16T08:00:00.000Z',
        action: 'opened',
        result: 'success',
        context: { surface: 'tasks' },
        object: { object_type: 'task', object_id: OBJECT_ID, object_title: 'Task A' },
      },
    })

    expect(normalized.objectType).toBe('task')
    expect(normalized.destinationHref).toBe(`/tasks?task=${OBJECT_ID}`)

    expect(() =>
      service().normalizeApiPayload({
        tenantId: TENANT_ID,
        userId: USER_ID,
        payload: {
          client_event_id: CLIENT_EVENT_ID,
          visit_id: VISIT_ID,
          timezone: 'Europe/Berlin',
          destination_href: `/notes?note=${OBJECT_ID}`,
          event_type: 'note.opened',
          occurred_at: '2026-09-16T08:00:00.000Z',
          action: 'opened',
          context: { surface: 'notes' },
          object: { object_type: 'task', object_id: OBJECT_ID, object_title: 'Wrong type' },
        },
      })
    ).toThrow(/object_type must match/)
  })

  it('rejects destination close durations that do not reconcile', () => {
    expect(() =>
      service().normalizeApiPayload({
        tenantId: TENANT_ID,
        userId: USER_ID,
        payload: {
          client_event_id: CLIENT_EVENT_ID,
          visit_id: VISIT_ID,
          timezone: 'Europe/Berlin',
          destination_href: `/tasks?task=${OBJECT_ID}`,
          event_type: 'task.closed',
          occurred_at: '2026-09-16T08:01:00.000Z',
          action: 'closed',
          result: 'success',
          context: { surface: 'tasks' },
          object: { object_type: 'task', object_id: OBJECT_ID },
          duration_ms: 1_000,
          metadata: {
            active_duration_ms: 600,
            idle_duration_ms: 300,
            close_reason: 'surface_leave',
          },
        },
      })
    ).toThrow(/duration must equal/)
  })
})
