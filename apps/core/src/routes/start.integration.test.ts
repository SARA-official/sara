import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    const tenantId = request.headers['x-test-tenant-id']
    if (typeof tenantId !== 'string' || tenantId.length === 0) return
    request.tenantId = tenantId
    request.user = {
      id: String(request.headers['x-test-user-id'] ?? 'user-a'),
      email: 'start-integration@example.invalid',
      tenant_id: tenantId,
      role: 'admin',
    }
  },
}))

import { startRoutes } from './start'
import { StartService, startService } from '../services/StartService'

const tenantA = id()
const tenantB = id()
const userA = id()
const userB = id()
let db: Kysely<Database>
let service: StartService

function tenantStartSettings(marker: string) {
  const layoutId = `tenant:${marker}`
  return {
    start: {
      version: 'v1',
      default_layout_id: layoutId,
      tenant_templates: {
        [layoutId]: {
          version: 'v1',
          id: layoutId,
          name: `Template ${marker}`,
          description: null,
          scope: 'tenant',
          preset_key: null,
          blocks: [],
          created_at: '2026-08-09T00:00:00.000Z',
          updated_at: '2026-08-09T00:00:00.000Z',
        },
      },
      template_order: [layoutId],
      updated_at: '2026-08-09T00:00:00.000Z',
    },
  }
}

async function seedUserState(tenantId: string, userId: string, marker: string) {
  await db
    .insertInto('user_settings')
    .values({
      id: id(),
      tenant_id: tenantId,
      user_id: userId,
      key: 'start.v1',
      value: {
        version: 'v1',
        active_layout_id: null,
        personal_layouts: {
          [`personal:${marker}`]: {
            version: 'v1',
            id: `personal:${marker}`,
            name: `Personal ${marker}`,
            description: null,
            scope: 'personal',
            preset_key: null,
            blocks: [],
            created_at: '2026-08-09T00:00:00.000Z',
            updated_at: '2026-08-09T00:00:00.000Z',
          },
        },
        resume_state: null,
        last_visit_at: null,
        updated_at: '2026-08-09T00:00:00.000Z',
      },
      is_encrypted: false,
      value_encrypted: null,
      created_at: new Date(),
      updated_at: new Date(),
    })
    .execute()
}

async function seedRun(input: {
  runId: string
  tenantId: string
  userId: string
  status: 'paused' | 'needs_input'
  goal: string
  updatedAt: Date
}) {
  await db
    .insertInto('agent_runs')
    .values({
      id: input.runId,
      tenant_id: input.tenantId,
      created_by: input.userId,
      goal: input.goal,
      run_type: 'general',
      status: input.status,
      hat_id: null,
      acting_agent_id: null,
      current_step: 1,
      max_steps: 3,
      memory_context: {},
      total_cost_microcents: 0,
      budget_limit_microcents: 0,
      lease_owner: null,
      lease_expires_at: null,
      config_hash: null,
      input_hash: null,
      replay_of_run_id: null,
      inputs_snapshot: {},
      outputs_summary: {},
      created_at: input.updatedAt,
      updated_at: input.updatedAt,
    })
    .execute()
}

async function createServer() {
  const server = Fastify({ logger: false })
  await server.register(startRoutes)
  return server
}

describe('Start route tenant integration', () => {
  beforeAll(async () => {
    db = createTestDb()
    service = new StartService(db)
    await ensureTenant(db, tenantA)
    await ensureTenant(db, tenantB)
  })

  beforeEach(async () => {
    vi.restoreAllMocks()
    await db.deleteFrom('agent_runs').where('tenant_id', 'in', [tenantA, tenantB]).execute()
    await db.deleteFrom('user_settings').where('tenant_id', 'in', [tenantA, tenantB]).execute()
    await db
      .updateTable('tenant')
      .set({ settings: tenantStartSettings('a'), updated_at: new Date() })
      .where('id', '=', tenantA)
      .execute()
    await db
      .updateTable('tenant')
      .set({ settings: tenantStartSettings('b'), updated_at: new Date() })
      .where('id', '=', tenantB)
      .execute()
    await seedUserState(tenantA, userA, 'a')
    await seedUserState(tenantB, userB, 'b')
    vi.spyOn(startService, 'getLayouts').mockImplementation((input) => service.getLayouts(input))
    vi.spyOn(startService, 'getOverview').mockImplementation((input) => service.getOverview(input))
  })

  afterAll(async () => {
    vi.restoreAllMocks()
    await db.deleteFrom('agent_runs').where('tenant_id', 'in', [tenantA, tenantB]).execute()
    await db.deleteFrom('user_settings').where('tenant_id', 'in', [tenantA, tenantB]).execute()
    await cleanupTenant(db, tenantA)
    await cleanupTenant(db, tenantB)
    await db.destroy()
  })

  it('rejects requests without authenticated tenant context using the canonical envelope', async () => {
    const server = await createServer()
    const response = await server.inject({ method: 'GET', url: '/api/start/layouts' })

    expect(response.statusCode).toBe(401)
    expect(response.json()).toMatchObject({
      error: { code: 'START_AUTH_REQUIRED', retryable: false },
    })
    await server.close()
  })

  it('preserves legacy layout fields while isolating tenant and user-owned layouts', async () => {
    const server = await createServer()
    const responseA = await server.inject({
      method: 'GET',
      url: '/api/start/layouts',
      headers: { 'x-test-tenant-id': tenantA, 'x-test-user-id': userA },
    })
    const responseB = await server.inject({
      method: 'GET',
      url: '/api/start/layouts',
      headers: { 'x-test-tenant-id': tenantB, 'x-test-user-id': userB },
    })

    expect(responseA.statusCode).toBe(200)
    expect(responseB.statusCode).toBe(200)
    expect(responseA.json()).toMatchObject({
      version: 'v1',
      tenant_default_layout_id: 'tenant:a',
      tenant_templates: [{ id: 'tenant:a', name: 'Template a', scope: 'tenant' }],
      personal_layouts: [{ id: 'personal:a', name: 'Personal a', scope: 'personal' }],
    })
    expect(responseB.json()).toMatchObject({
      version: 'v1',
      tenant_default_layout_id: 'tenant:b',
      tenant_templates: [{ id: 'tenant:b', name: 'Template b', scope: 'tenant' }],
      personal_layouts: [{ id: 'personal:b', name: 'Personal b', scope: 'personal' }],
    })
    expect(JSON.stringify(responseA.json())).not.toContain('tenant:b')
    expect(JSON.stringify(responseA.json())).not.toContain('personal:b')
    expect(JSON.stringify(responseB.json())).not.toContain('tenant:a')
    expect(JSON.stringify(responseB.json())).not.toContain('personal:a')
    await server.close()
  })

  it('keeps older high-relevance decisions across the SQL limit and emits only tenant-owned items', async () => {
    const equalUpdatedAt = new Date('2026-08-09T10:00:00.000Z')
    const staleUpdatedAt = new Date('2026-07-18T10:00:00.000Z')
    const pausedIds = Array.from({ length: 10 }, () => id()).sort()
    const needsInputA = id()
    const needsInputB = id()

    for (const [index, runId] of pausedIds.entries()) {
      await seedRun({
        runId,
        tenantId: tenantA,
        userId: userA,
        status: 'paused',
        goal: `  Paused\n run ${index}  `,
        updatedAt: equalUpdatedAt,
      })
    }
    await seedRun({
      runId: needsInputA,
      tenantId: tenantA,
      userId: userA,
      status: 'needs_input',
      goal: '  Needs\n input A  ',
      updatedAt: staleUpdatedAt,
    })
    await seedRun({
      runId: needsInputB,
      tenantId: tenantB,
      userId: userB,
      status: 'needs_input',
      goal: 'Needs input B',
      updatedAt: equalUpdatedAt,
    })

    const server = await createServer()
    const responseA = await server.inject({
      method: 'GET',
      url: '/api/start',
      headers: { 'x-test-tenant-id': tenantA, 'x-test-user-id': userA },
    })
    const responseB = await server.inject({
      method: 'GET',
      url: '/api/start',
      headers: { 'x-test-tenant-id': tenantB, 'x-test-user-id': userB },
    })

    expect(responseA.statusCode).toBe(200)
    expect(responseB.statusCode).toBe(200)

    const attentionA = responseA.json().blocks.attention_queue.items
    expect(attentionA).toHaveLength(10)
    expect(attentionA[0]).toMatchObject({
      id: `run:${needsInputA}`,
      title: 'Needs input A',
      rank: 1,
      reason_key: 'start.reason.runNeedsInput',
      reason_params: { status: 'needs_input' },
      urgency_band: 'high',
      is_stale: true,
      reason: 'The run needs your input.',
      priority: 98,
    })
    expect(attentionA.slice(1).map((item: { id: string }) => item.id)).toEqual(
      pausedIds.slice(0, 9).map((runId) => `run:${runId}`)
    )
    expect(attentionA.map((item: { rank: number }) => item.rank)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ])
    expect(JSON.stringify(responseA.json())).not.toContain(needsInputB)

    const workforceA = responseA.json().blocks.workforce_updates.groups[0].updates
    expect(workforceA[0]).toMatchObject({
      id: `run:${needsInputA}`,
      rank: 1,
      reason_key: 'start.reason.workforceNeedsInput',
      urgency_band: 'high',
      is_stale: true,
    })
    expect(responseB.json().blocks.attention_queue.items[0].id).toBe(`run:${needsInputB}`)
    expect(JSON.stringify(responseB.json())).not.toContain(needsInputA)
    await server.close()
  })
})
