import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import type { Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../middleware/auth', () => ({ requireAuth: vi.fn() }))

import type { AuthUser } from '../middleware/auth'
import type { Database } from '../config/database'
import type { TenantAccessService } from '../services/TenantAccessService'
import { TaskResponsibilityReadModelService } from '../coordination/read-model'
import {
  TaskResponsibilityAdminOnlyAuthorizationPort,
  TaskResponsibilityMandateReadAdapter,
} from '../coordination/shared-work/responsibilityReadAdapter'
import {
  taskResponsibilityReadModelRoutes,
  taskSessionEvidenceReadModelRoutes,
} from './agent-coordination-read-model'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ADMIN = '33333333-3333-4333-8333-333333333333'
const NON_ADMIN = '44444444-4444-4444-8444-444444444444'
const TASK = '55555555-5555-4555-8555-555555555555'
const TASK_WITHOUT_MANDATE = '88888888-8888-4888-8888-888888888888'
const TASK_ONLY_IN_TENANT_B = '99999999-9999-4999-8999-999999999999'
const EMPLOYEE_A = '66666666-6666-4666-8666-666666666666'
const EMPLOYEE_B = '77777777-7777-4777-8777-777777777777'

type MandateFixture = {
  tenant_id: string
  task_id: string
  responsibility_ref: string
  responsible_employee_id: string
  mandate_version: string | number | bigint
}

function fakeDb(input: {
  tasks: readonly Record<string, unknown>[]
  mandates: readonly MandateFixture[]
}) {
  const reads: Array<{
    table: string
    filters: Array<[string, string, unknown]>
    joins: Array<[string, string, string]>
  }> = []
  const db = {
    selectFrom(table: string) {
      const filters: Array<[string, string, unknown]> = []
      const joins: Array<[string, string, string]> = []
      const builder = {
        select(_columns: readonly string[]) {
          return builder
        },
        leftJoin(_table: string, onJoin: (join: unknown) => unknown) {
          onJoin({
            onRef(left: string, _op: string, right: string) {
              joins.push([left, _op, right])
              return this
            },
          })
          return builder
        },
        where(column: string, op: string, value: unknown) {
          filters.push([column, op, value])
          return builder
        },
        async executeTakeFirst() {
          reads.push({ table, filters: [...filters], joins: [...joins] })
          const task = input.tasks.find((row) =>
            filters.every(([column, op, value]) => {
              const actual = row[column.replace('task.', '')]
              return op === '=' ? actual === value : op === 'is' && actual === value
            })
          )
          if (!task) return undefined
          const mandate = input.mandates.find(
            (row) => row.tenant_id === task.tenant_id && row.task_id === task.id
          )
          return {
            task_id: task.id,
            task_tenant_id: task.tenant_id,
            mandate_tenant_id: mandate?.tenant_id ?? null,
            mandate_task_id: mandate?.task_id ?? null,
            responsibility_ref: mandate?.responsibility_ref ?? null,
            responsible_employee_id: mandate?.responsible_employee_id ?? null,
            mandate_version: mandate?.mandate_version ?? null,
          }
        },
      }
      return builder
    },
  }
  return { db: db as unknown as Kysely<Database>, reads }
}

function authenticatedAs(actorId: string, tenantId: string) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    request.tenantId = tenantId
    request.user = {
      id: actorId,
      email: 'operator@example.invalid',
    } satisfies AuthUser
  }
}

async function buildApp(input: {
  tasks: readonly Record<string, unknown>[]
  mandates: readonly MandateFixture[]
  authPreHandler: ReturnType<typeof authenticatedAs>
  onSessionRead?: () => void
}) {
  const app = Fastify()
  const { db, reads } = fakeDb({ tasks: input.tasks, mandates: input.mandates })
  const tenantAccess: Pick<TenantAccessService, 'isPlatformAdmin'> = {
    isPlatformAdmin: vi.fn(async (actorId: string) => actorId === ADMIN),
  }
  const inspectTaskSessionEvidence = vi.fn(async () => {
    input.onSessionRead?.()
    return {
      observedAt: '2026-09-29T01:00:00.000Z',
      evidence: [
        {
          kind: 'durable_queue' as const,
          ref: 'event:event-1' as const,
          reasonRef: null,
          reevaluateAt: null,
        },
      ],
    }
  })
  const service = new TaskResponsibilityReadModelService({
    authorization: new TaskResponsibilityAdminOnlyAuthorizationPort(tenantAccess),
    mandates: new TaskResponsibilityMandateReadAdapter(db),
    sessions: { inspectTaskSessionEvidence },
  })
  await app.register(taskResponsibilityReadModelRoutes, {
    authPreHandler: input.authPreHandler,
    service,
  })
  await app.register(taskSessionEvidenceReadModelRoutes, {
    authPreHandler: input.authPreHandler,
    service,
  })
  return { app, reads, inspectTaskSessionEvidence }
}

function mandate(tenantId: string, employeeId: string, taskId = TASK): MandateFixture {
  return {
    tenant_id: tenantId,
    task_id: taskId,
    responsibility_ref: `responsibility:${taskId}`,
    responsible_employee_id: employeeId,
    mandate_version: '4',
  }
}

describe('taskResponsibilityReadModelRoutes', () => {
  it('exposes only source-labelled partial AgentSession evidence to an authorized tenant admin', async () => {
    const allowed = await buildApp({
      tasks: [{ id: TASK, tenant_id: TENANT_A, deleted_at: null }],
      mandates: [mandate(TENANT_A, EMPLOYEE_A)],
      authPreHandler: authenticatedAs(ADMIN, TENANT_A),
    })
    const route = `/api/system/agent-runtime/tasks/${TASK}/responsibility/agent-session-evidence`
    const response = await allowed.app.inject({ method: 'GET', url: route })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      scope: 'partial',
      globalLiveness: 'not_assessed',
      responsibilityRef: `responsibility:${TASK}`,
      coveredSources: [
        'agent_session',
        'agent_session_run',
        'agent_session_pending_event',
        'agent_session_step',
        'wait_request',
      ],
      pendingSources: ['P19_assignment', 'monitor', 'decision'],
      evidence: [{ kind: 'durable_queue', source: 'agent_session_pending_event' }],
    })
    expect(response.json()).not.toHaveProperty('state')
    expect(allowed.inspectTaskSessionEvidence).toHaveBeenCalledWith({
      tenantId: TENANT_A,
      taskId: TASK,
      responsibleEmployeeId: EMPLOYEE_A,
    })
    expect(allowed.reads).toHaveLength(2) // mandate revalidated after the session read

    const denied = await buildApp({
      tasks: [{ id: TASK, tenant_id: TENANT_A, deleted_at: null }],
      mandates: [mandate(TENANT_A, EMPLOYEE_A)],
      authPreHandler: authenticatedAs(NON_ADMIN, TENANT_A),
    })
    expect((await denied.app.inject({ method: 'GET', url: route })).statusCode).toBe(403)
    expect(denied.reads).toHaveLength(0)
    expect(denied.inspectTaskSessionEvidence).not.toHaveBeenCalled()

    expect(
      (await allowed.app.inject({ method: 'GET', url: `${route}?tenant_id=${TENANT_B}` }))
        .statusCode
    ).toBe(400)
    expect(allowed.inspectTaskSessionEvidence).toHaveBeenCalledTimes(1)

    const hiddenTask = await allowed.app.inject({
      method: 'GET',
      url: `/api/system/agent-runtime/tasks/${TASK_ONLY_IN_TENANT_B}/responsibility/agent-session-evidence`,
    })
    expect(hiddenTask.statusCode).toBe(404)
    expect(allowed.inspectTaskSessionEvidence).toHaveBeenCalledTimes(1)
    await allowed.app.close()
    await denied.app.close()
  })

  it('withholds evidence when the responsibility version changes during inspection', async () => {
    const mandates = [mandate(TENANT_A, EMPLOYEE_A)]
    const { app } = await buildApp({
      tasks: [{ id: TASK, tenant_id: TENANT_A, deleted_at: null }],
      mandates,
      authPreHandler: authenticatedAs(ADMIN, TENANT_A),
      onSessionRead: () => {
        mandates[0]!.mandate_version = '5'
      },
    })
    const response = await app.inject({
      method: 'GET',
      url: `/api/system/agent-runtime/tasks/${TASK}/responsibility/agent-session-evidence`,
    })
    expect(response.statusCode).toBe(500)
    expect(response.json()).toEqual({
      error: 'Read model unavailable',
      code: 'READ_MODEL_INVALID_SOURCE',
    })
    await app.close()
  })

  it('serves only the explicit tenant mandate to an admin and denies non-admin reads', async () => {
    const allowed = await buildApp({
      tasks: [
        { id: TASK, tenant_id: TENANT_B, deleted_at: null },
        { id: TASK, tenant_id: TENANT_A, deleted_at: null },
        { id: TASK_WITHOUT_MANDATE, tenant_id: TENANT_A, deleted_at: null },
        { id: TASK_ONLY_IN_TENANT_B, tenant_id: TENANT_B, deleted_at: null },
      ],
      mandates: [
        mandate(TENANT_B, EMPLOYEE_B),
        mandate(TENANT_A, EMPLOYEE_A),
        mandate(TENANT_B, EMPLOYEE_B, TASK_ONLY_IN_TENANT_B),
      ],
      authPreHandler: authenticatedAs(ADMIN, TENANT_A),
    })

    const response = await allowed.app.inject({
      method: 'GET',
      url: `/api/system/agent-runtime/tasks/${TASK}/responsibility`,
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      schemaVersion: 'task_responsibility_read.v1',
      tenantId: TENANT_A,
      taskRef: `task:${TASK}`,
      mandate: {
        responsibilityRef: `responsibility:${TASK}`,
        responsibleEmployeeId: EMPLOYEE_A,
        mandateVersion: 4,
      },
    })
    expect(allowed.reads).toEqual([
      {
        table: 'task as task',
        filters: [
          ['task.tenant_id', '=', TENANT_A],
          ['task.id', '=', TASK],
          ['task.deleted_at', 'is', null],
        ],
        joins: [
          ['mandate.tenant_id', '=', 'task.tenant_id'],
          ['mandate.task_id', '=', 'task.id'],
        ],
      },
    ])

    const denied = await buildApp({
      tasks: [{ id: TASK, tenant_id: TENANT_A, deleted_at: null }],
      mandates: [mandate(TENANT_A, EMPLOYEE_A)],
      authPreHandler: authenticatedAs(NON_ADMIN, TENANT_A),
    })
    const forbidden = await denied.app.inject({
      method: 'GET',
      url: `/api/system/agent-runtime/tasks/${TASK}/responsibility`,
    })
    expect(forbidden.statusCode).toBe(403)
    expect(denied.reads).toHaveLength(0)

    const clientTenant = await allowed.app.inject({
      method: 'GET',
      url: `/api/system/agent-runtime/tasks/${TASK}/responsibility?tenant_id=${TENANT_B}`,
    })
    expect(clientTenant.statusCode).toBe(400)
    expect(allowed.reads).toHaveLength(1)

    const crossTenant = await allowed.app.inject({
      method: 'GET',
      url: `/api/system/agent-runtime/tasks/${TASK_ONLY_IN_TENANT_B}/responsibility`,
    })
    expect(crossTenant.statusCode).toBe(404)
    expect(crossTenant.json().mandate).toBeUndefined()
  })

  it('returns an explicit null mandate when no persisted row exists', async () => {
    const { app, inspectTaskSessionEvidence } = await buildApp({
      tasks: [{ id: TASK_WITHOUT_MANDATE, tenant_id: TENANT_A, deleted_at: null }],
      mandates: [],
      authPreHandler: authenticatedAs(ADMIN, TENANT_A),
    })
    const response = await app.inject({
      method: 'GET',
      url: `/api/system/agent-runtime/tasks/${TASK_WITHOUT_MANDATE}/responsibility`,
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      tenantId: TENANT_A,
      taskRef: `task:${TASK_WITHOUT_MANDATE}`,
      mandate: null,
    })
    const partial = await app.inject({
      method: 'GET',
      url: `/api/system/agent-runtime/tasks/${TASK_WITHOUT_MANDATE}/responsibility/agent-session-evidence`,
    })
    expect(partial.statusCode).toBe(200)
    expect(partial.json()).toMatchObject({
      scope: 'partial',
      responsibilityRef: null,
      evidence: [],
      globalLiveness: 'not_assessed',
    })
    expect(inspectTaskSessionEvidence).not.toHaveBeenCalled()
  })
})
