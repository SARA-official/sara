import type { Kysely } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))

const { emitLifecycle, resolveDestination } = vi.hoisted(() => ({
  emitLifecycle: vi.fn(async () => undefined),
  resolveDestination: vi.fn(async (input: { objectType: string; objectId: string }) =>
    input.objectType === 'task' ? { objectType: 'task', objectId: input.objectId } : null
  ),
}))
vi.mock('./ActivityEventService', () => ({
  activityEventService: { emitObjectLifecycleEventBestEffort: emitLifecycle },
}))
vi.mock('./ActivityDestinationResolver', () => ({
  ActivityDestinationResolver: class {
    resolve(input: { objectType: string; objectId: string }) {
      return resolveDestination(input)
    }
  },
}))

import type { Database } from '../config/database'
import { ObjectRelationshipService } from './ObjectRelationshipService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const OTHER_USER = '33333333-3333-4333-8333-333333333333'
const ROOT = '44444444-4444-4444-8444-444444444444'
const OBJECT_A = '55555555-5555-4555-8555-555555555555'
const OBJECT_B = '66666666-6666-4666-8666-666666666666'
const STALE_ROOT = '99999999-9999-4999-8999-999999999999'
const RELATIONSHIP_A = '77777777-7777-4777-8777-777777777777'
const RELATIONSHIP_B = '88888888-8888-4888-8888-888888888888'

function relationship(overrides: Record<string, unknown> = {}) {
  return {
    id: RELATIONSHIP_A,
    tenant_id: TENANT,
    workspace_id: TENANT,
    user_id: USER,
    hat_id: null,
    source_object_type: 'task',
    source_object_id: ROOT,
    relationship_type: 'belongs_to',
    target_object_type: 'initiative',
    target_object_id: OBJECT_A,
    confidence: 1,
    source: 'backend_lifecycle',
    confirmed_by_user: false,
    created_by_actor_type: 'system',
    created_by_user_id: null,
    metadata: { internal_secret: 'must-not-cross-the-graph-boundary' },
    created_at: new Date('2026-09-20T12:00:00.000Z'),
    updated_at: new Date('2026-09-20T12:00:00.000Z'),
    deleted_at: null,
    ...overrides,
  }
}

function database(results: unknown[][], takeFirstResults: unknown[] = []) {
  type MockFunction = (...args: unknown[]) => unknown
  type MockBuilder = Record<string, MockFunction>
  const builders: MockBuilder[] = []
  const db = {
    selectFrom: vi.fn(() => {
      const builder: MockBuilder = {}
      for (const method of ['select', 'selectAll', 'where', 'orderBy']) {
        builder[method] = vi.fn((..._args: unknown[]) => builder)
      }
      builder.execute = vi.fn(async (..._args: unknown[]) => results.shift() ?? [])
      builder.executeTakeFirst = vi.fn(async (..._args: unknown[]) => takeFirstResults.shift())
      builders.push(builder)
      return builder
    }),
  }
  return { db: db as unknown as Kysely<Database>, builders }
}

describe('ObjectRelationshipService graph visibility', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('uses the canonical destination resolver and active sprint lookup for sprint-to-task edges', async () => {
    const edge = relationship({
      user_id: null,
      source_object_type: 'sprint',
      source_object_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      target_object_type: 'task',
      target_object_id: ROOT,
    })
    const { db } = database([[edge]], [{ id: edge.source_object_id }])
    const service = new ObjectRelationshipService(db)

    const graph = await service.getObjectContextGraph(TENANT, USER, 'task', ROOT, 1)

    expect(graph.relationships).toEqual([{ ...edge, metadata: {} }])
    expect(resolveDestination).toHaveBeenCalledTimes(2)
    expect(resolveDestination).toHaveBeenCalledWith({
      tenantId: TENANT,
      userId: USER,
      objectType: 'task',
      objectId: ROOT,
    })
  })

  it('authorizes root and both endpoints at every depth, keeps system edges, and strips metadata', async () => {
    const first = relationship({ user_id: null })
    const second = relationship({
      id: RELATIONSHIP_B,
      source_object_type: 'initiative',
      source_object_id: OBJECT_A,
      target_object_type: 'goal',
      target_object_id: OBJECT_B,
    })
    const { db, builders } = database([[first], [], [second]])
    const visible = new Set([
      `task:${ROOT}`,
      `initiative:${OBJECT_A}`,
      `goal:${OBJECT_B}`,
    ])
    const service = new ObjectRelationshipService(db, async (input) =>
      visible.has(`${input.objectType}:${input.objectId}`)
    )

    const graph = await service.getObjectContextGraph(TENANT, USER, 'task', ROOT, 2)

    expect(graph.relationships).toEqual([
      { ...first, metadata: {} },
      { ...second, metadata: {} },
    ])
    expect(builders).toHaveLength(3)
    for (const builder of builders) {
      expect(builder.where).toHaveBeenCalledWith('tenant_id', '=', TENANT)
      expect(builder.where).toHaveBeenCalledWith('workspace_id', '=', TENANT)
      expect(builder.where).not.toHaveBeenCalledWith('user_id', '=', USER)
      expect(builder.where).toHaveBeenCalledWith('deleted_at', 'is', null)
    }
  })

  it('drops rows with an inaccessible target or stale relationship even when the query mock ignores predicates', async () => {
    const visible = new Set([`task:${ROOT}`])
    const { db } = database([
      [
        relationship({
          target_object_type: 'initiative',
          target_object_id: OTHER_USER,
        }),
        relationship({
          id: RELATIONSHIP_B,
          deleted_at: new Date('2026-09-20T13:00:00.000Z'),
        }),
      ],
    ])
    const service = new ObjectRelationshipService(db, async (input) =>
      visible.has(`${input.objectType}:${input.objectId}`)
    )

    const graph = await service.getObjectContextGraph(TENANT, USER, 'task', ROOT, 1)

    expect(graph.relationships).toEqual([])
  })

  it('drops an inaccessible second-hop endpoint without suppressing the authorized first hop', async () => {
    const first = relationship()
    const second = relationship({
      id: RELATIONSHIP_B,
      source_object_type: 'initiative',
      source_object_id: OBJECT_A,
      target_object_type: 'goal',
      target_object_id: OBJECT_B,
    })
    const { db } = database([[first], [], [second]])
    const visible = new Set([`task:${ROOT}`, `initiative:${OBJECT_A}`])
    const service = new ObjectRelationshipService(db, async (input) =>
      visible.has(`${input.objectType}:${input.objectId}`)
    )

    const graph = await service.getObjectContextGraph(TENANT, USER, 'task', ROOT, 2)

    expect(graph.relationships).toEqual([{ ...first, metadata: {} }])
  })

  it('fails closed for an inaccessible or stale root before returning graph rows', async () => {
    const { db } = database([[relationship()]])
    const service = new ObjectRelationshipService(db, async (input) => {
      return input.objectId !== ROOT && input.objectId !== STALE_ROOT
    })

    const inaccessible = await service.getObjectContextGraph(TENANT, USER, 'task', ROOT, 2)
    const stale = await service.getObjectContextGraph(TENANT, USER, 'task', STALE_ROOT, 2)

    expect(inaccessible).toEqual({ depth: 2, relationships: [] })
    expect(stale).toEqual({ depth: 2, relationships: [] })
  })

  it('fails closed when the authenticated user scope is absent', async () => {
    const { db } = database([[relationship({ user_id: OTHER_USER })]])
    const service = new ObjectRelationshipService(db)

    const graph = await service.getObjectContextGraph(TENANT, '' as string, 'task', ROOT, 2)

    expect(graph).toEqual({ depth: 2, relationships: [] })
    expect(db.selectFrom).not.toHaveBeenCalled()
  })
})
