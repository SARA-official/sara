import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import type { Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../middleware/auth', () => ({ requireAuth: vi.fn() }))

import type { AuthUser } from '../middleware/auth'
import type { Database } from '../config/database'
import type { TenantAccessService } from '../services/TenantAccessService'
import { TeamReadModelService } from '../coordination/read-model'
import {
  SubprocessAdminOnlyAuthorizationPort,
  SubprocessReadModelSourcePort,
  UnreachableTeamCapabilityReadPort,
} from '../coreengine/subprocessReadModelAdapter'
import { subprocessReadModelRoutes } from './agent-coordination-read-model'

/** Same minimal fake as `subprocessReadModelAdapter.test.ts`; see that file for the shape it covers. */
function fakeDb(tables: {
  agent_subprocess_dispatch: Record<string, unknown>[]
  agent_subprocess_result: Record<string, unknown>[]
}): Kysely<Database> {
  function project(row: Record<string, unknown>, cols: readonly string[] | null) {
    if (!cols) return { ...row }
    const projected: Record<string, unknown> = {}
    for (const col of cols) projected[col] = row[col]
    return projected
  }
  function selectFrom(table: keyof typeof tables) {
    let rows = [...tables[table]]
    let cols: readonly string[] | null = null
    const builder = {
      select(columns: readonly string[]) {
        cols = columns
        return builder
      },
      where(column: string, op: string, value: unknown) {
        rows = rows.filter((row) => {
          if (op === '=') return row[column] === value
          if (op === 'in') return Array.isArray(value) && value.includes(row[column])
          throw new Error(`fakeDb: unsupported operator "${op}"`)
        })
        return builder
      },
      async execute() {
        return rows.map((row) => project(row, cols))
      },
      async executeTakeFirst() {
        return rows.length > 0 ? project(rows[0], cols) : undefined
      },
    }
    return builder
  }
  return { selectFrom } as unknown as Kysely<Database>
}

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ADMIN_ACTOR = '33333333-3333-4333-8333-333333333333'
const NON_ADMIN_ACTOR = '44444444-4444-4444-8444-444444444444'
const OWNER = '55555555-5555-4555-8555-555555555555'

function dispatchRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'dispatch-target',
    tenant_id: TENANT_A,
    owner_employee_id: OWNER,
    parent_session_id: 'session-parent',
    child_session_id: 'session-child',
    ...overrides,
  }
}

function authenticatedAs(actorId: string, tenantId: string) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    request.tenantId = tenantId
    request.user = {
      id: actorId,
      email: 'operator@example.invalid',
      // The service-layer authorization port is what actually decides admin-only access here
      // (see `SubprocessAdminOnlyAuthorizationPort`), so these role fields deliberately do not
      // encode admin status -- this test proves the real gate the adapter applies, not a
      // request-level shortcut.
    } satisfies AuthUser
  }
}

function buildApp(input: {
  dispatch: Record<string, unknown>[]
  result?: Record<string, unknown>[]
  isPlatformAdmin: (actorId: string) => boolean
  authPreHandler: ReturnType<typeof authenticatedAs>
}) {
  const app = Fastify()
  const db = fakeDb({
    agent_subprocess_dispatch: input.dispatch,
    agent_subprocess_result: input.result ?? [],
  })
  const tenantAccess: Pick<TenantAccessService, 'isPlatformAdmin'> = {
    isPlatformAdmin: vi.fn(async (actorId: string) => input.isPlatformAdmin(actorId)),
  }
  const service = new TeamReadModelService({
    sources: new SubprocessReadModelSourcePort(db),
    authorization: new SubprocessAdminOnlyAuthorizationPort(tenantAccess),
    capabilities: new UnreachableTeamCapabilityReadPort(),
  })
  return app
    .register(subprocessReadModelRoutes, {
      authPreHandler: input.authPreHandler,
      service,
    })
    .then(() => app)
}

describe('subprocessReadModelRoutes wired to the real adapter', () => {
  it('serves an admin caller real subprocess data scoped to their own tenant', async () => {
    const app = await buildApp({
      dispatch: [dispatchRow()],
      isPlatformAdmin: (actorId) => actorId === ADMIN_ACTOR,
      authPreHandler: authenticatedAs(ADMIN_ACTOR, TENANT_A),
    })

    const response = await app.inject({
      method: 'GET',
      url: '/api/system/agent-runtime/subprocesses/dispatch-target',
    })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.tenantId).toBe(TENANT_A)
    expect(body.subprocess.subprocessRef).toBe('subprocess:dispatch-target')
    expect(body.subprocess.ownerEmployeeId).toBe(OWNER)
    expect(body.requesterEmployeeId).toBe(OWNER)
    expect(body.responseOwnerEmployeeId).toBe(OWNER)
    await app.close()
  })

  it('rejects a non-admin caller with 403 and never leaks the record', async () => {
    const app = await buildApp({
      dispatch: [dispatchRow()],
      isPlatformAdmin: () => false,
      authPreHandler: authenticatedAs(NON_ADMIN_ACTOR, TENANT_A),
    })

    const response = await app.inject({
      method: 'GET',
      url: '/api/system/agent-runtime/subprocesses/dispatch-target',
    })

    expect(response.statusCode).toBe(403)
    expect(response.json()).toMatchObject({ code: 'READ_MODEL_UNAUTHORIZED' })
    await app.close()
  })

  it('returns 404 for an admin reading a subprocess that belongs to a different tenant', async () => {
    const app = await buildApp({
      dispatch: [dispatchRow({ tenant_id: TENANT_A })],
      isPlatformAdmin: () => true,
      // Same admin actor, but scoped (by the authenticated request) to TENANT_B: the dispatch row
      // genuinely belongs to TENANT_A, so the tenant-scoped query must find nothing.
      authPreHandler: authenticatedAs(ADMIN_ACTOR, TENANT_B),
    })

    const response = await app.inject({
      method: 'GET',
      url: '/api/system/agent-runtime/subprocesses/dispatch-target',
    })

    expect(response.statusCode).toBe(404)
    await app.close()
  })
})
