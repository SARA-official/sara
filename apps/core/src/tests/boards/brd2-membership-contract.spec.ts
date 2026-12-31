import { beforeEach, describe, expect, it, vi } from 'vitest'

const { bumpBoardQueryEpoch } = vi.hoisted(() => ({
  bumpBoardQueryEpoch: vi.fn(async () => undefined),
}))

vi.mock('../../services/BoardQueryService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/BoardQueryService')>()
  return { ...actual, bumpBoardQueryEpoch }
})

import { coreIntentSchema } from '../../coreengine/intents/schemas'
import { buildPlanFromIntent } from '../../coreengine/planner/buildPlan'
import { computePolicyDecision } from '../../coreengine/policy/policyEngine'
import { BoardMembershipService } from '../../services/BoardMembershipService'
import { TaskService } from '../../services/TaskService'
import { OperationError } from '../../utils/errors'

const taskId = '11111111-1111-4111-8111-111111111111'
const boardId = '22222222-2222-4222-8222-222222222222'
const viewId = '33333333-3333-4333-8333-333333333333'
const membershipId = '44444444-4444-4444-8444-444444444444'
const secondMembershipId = '55555555-5555-4555-8555-555555555555'
const tenantId = '66666666-6666-4666-8666-666666666666'

/**
 * Fake executor for the read path of `getTaskBoards`.
 *
 * It records every table the read touches, so a test can prove the legacy answer never reaches
 * `board_membership` or `board_scope` — and every `where` triple per table, because a builder double
 * whose `where` is an unexamined `vi.fn()` stays green when the filter it swallowed is deleted.
 * Tenant scoping is the filter that matters here: `loadTask` and the `task_board` lookup are the two
 * queries a legacy read makes, and both must be tenant-scoped or one tenant reads another's Task.
 *
 * `membershipStorage: false` answers the `to_regclass` census as a database where the rollout
 * relations were never applied, which is what `membership` mode looks like before its migrations.
 */
function membershipReadDb(rows: {
  task?: unknown
  board?: unknown
  objectRef?: unknown
  membershipStorage?: boolean
}) {
  const touched: string[] = []
  const whereCalls: Record<string, unknown[][]> = {}
  const chain = (result: unknown, table?: string) => {
    const node: any = {}
    for (const method of ['select', 'whereRef', 'orderBy', 'innerJoin', 'forUpdate']) {
      node[method] = vi.fn(() => node)
    }
    node.where = vi.fn((...args: unknown[]) => {
      if (table) (whereCalls[table] ??= []).push(args)
      return node
    })
    node.executeTakeFirst = vi.fn(async () => result)
    node.execute = vi.fn(async () => (Array.isArray(result) ? result : []))
    return node
  }
  const db: any = {
    selectFrom: vi.fn((table: string) => {
      touched.push(table)
      if (table === 'task') return chain(rows.task, table)
      if (table === 'task_board') return chain(rows.board, table)
      if (table === 'object_ref') return chain(rows.objectRef, table)
      return chain(undefined, table)
    }),
    selectNoFrom: vi.fn(() => {
      touched.push('to_regclass')
      const present = rows.membershipStorage ?? true
      return chain({
        board_membership_table: present ? 'public.board_membership' : null,
        board_membership_origin_table: present ? 'public.board_membership_origin' : null,
      })
    }),
  }
  return { db, touched, whereCalls }
}

describe('BRD2 governed membership contracts', () => {
  beforeEach(() => bumpBoardQueryEpoch.mockClear())

  it.each(['include', 'exclude'] as const)('plans explicit %s without losing effect', (effect) => {
    const intent = coreIntentSchema.parse({
      intent: 'boards.memberships.explicit.set',
      payload: { task_id: taskId, board_id: boardId, effect },
    })
    const plan = buildPlanFromIntent(intent)
    expect(plan.actions).toEqual([
      {
        type: 'boards.memberships.explicit.set',
        payload: { task_id: taskId, board_id: boardId, effect },
      },
    ])
    expect(computePolicyDecision(intent)).toEqual({
      gate: 'instant',
      reason: 'default:boards.memberships.explicit.set',
    })
  })

  it('plans clear/reset and preserves lossless optimistic versions', () => {
    const clear = coreIntentSchema.parse({
      intent: 'boards.memberships.explicit.clear',
      payload: { task_id: taskId, board_id: boardId },
    })
    expect(buildPlanFromIntent(clear).actions[0]?.type).toBe('boards.memberships.explicit.clear')

    const version = '900719925474099312345'
    const positions = coreIntentSchema.parse({
      intent: 'boards.views.positions.replace',
      payload: {
        board_id: boardId,
        view_id: viewId,
        group_key: 'status:todo',
        membership_ids: [membershipId],
        expected_order_version: version,
      },
    })
    const action = buildPlanFromIntent(positions).actions[0]
    expect(action.type).toBe('boards.views.positions.replace')
    if (action.type === 'boards.views.positions.replace') {
      expect(action.payload.expected_order_version).toBe(version)
    }
  })

  it.each(['legacy', 'dual_write'] as const)(
    'fails every mutating API closed in %s mode',
    async (mode) => {
      const service = new BoardMembershipService({} as any, mode)
      for (const operation of [
        () => service.listBoardMemberships(taskId, boardId, { principalId: taskId }),
        () => service.getViewPositions(taskId, boardId, viewId),
        () => service.setExplicit(taskId, taskId, boardId, taskId, 'include'),
      ]) {
        await expect(operation()).rejects.toEqual(
          expect.objectContaining<Partial<OperationError>>({
            code: 'FEATURE_DISABLED',
            statusCode: 503,
          })
        )
      }
    }
  )

  it.each(['legacy', 'dual_write'] as const)(
    'answers the Task Boards read with the legacy primary Board in %s mode',
    async (mode) => {
      const { db, touched, whereCalls } = membershipReadDb({
        task: { id: taskId, tenant_id: tenantId, board_id: boardId },
        board: { id: boardId, name: 'Main Board', archived_at: null },
      })
      const service = new BoardMembershipService(db, mode)

      const result = await service.getTaskBoards(tenantId, taskId)

      expect(result).toMatchObject({
        task_id: taskId,
        primary_board_id: boardId,
        mode,
        mutations_enabled: false,
      })
      expect(result.memberships).toHaveLength(1)
      expect(result.memberships[0]).toMatchObject({
        board_id: boardId,
        is_active: true,
        resolved_effect: 'include',
        winning_origin_kind: 'legacy_primary',
        board: { id: boardId, name: 'Main Board', archived_at: null },
      })
      expect(result.memberships[0]?.origins).toEqual([
        expect.objectContaining({ origin_kind: 'legacy_primary', origin_key: 'legacy_primary' }),
      ])
      // The rollout tables do not exist on a legacy database, so the read must not reach for them.
      expect(touched).toEqual(['task', 'task_board'])
      /* Both queries of the legacy read are tenant-scoped. Asserted on the recorded triples rather
         than on the shape of the answer, because the double returns the staged row whatever the
         filter said — deleting either `.where('tenant_id', ...)` would otherwise leave this green
         while one tenant read another's Task. */
      expect(whereCalls.task).toContainEqual(['tenant_id', '=', tenantId])
      expect(whereCalls.task).toContainEqual(['id', '=', taskId])
      expect(whereCalls.task_board).toContainEqual(['tenant_id', '=', tenantId])
      expect(whereCalls.task_board).toContainEqual(['id', '=', boardId])
    }
  )

  it('falls back to the legacy read and denies mutations when membership storage is absent', async () => {
    /* `membership` mode with the rollout migrations not yet applied. The read already fell back
       here; `mutations_enabled` did not, so the drawer offered an editor whose PUT would have hit
       a 42P01 and answered 500. The capability now means "a mutation can land". */
    const { db, touched, whereCalls } = membershipReadDb({
      task: { id: taskId, tenant_id: tenantId, board_id: boardId },
      board: { id: boardId, name: 'Main Board', archived_at: null },
      membershipStorage: false,
    })
    const service = new BoardMembershipService(db, 'membership')

    const result = await service.getTaskBoards(tenantId, taskId)

    expect(result).toMatchObject({
      task_id: taskId,
      primary_board_id: boardId,
      mode: 'membership',
      mutations_enabled: false,
    })
    expect(result.memberships[0]).toMatchObject({ winning_origin_kind: 'legacy_primary' })
    // The census is asked, and the projection is never reached.
    expect(touched).toEqual(['task', 'to_regclass', 'task_board'])
    expect(whereCalls.task).toContainEqual(['tenant_id', '=', tenantId])
    expect(whereCalls.task_board).toContainEqual(['tenant_id', '=', tenantId])
  })

  it('reports a Task without a Board as an empty read instead of failing closed', async () => {
    const { db } = membershipReadDb({
      task: { id: taskId, tenant_id: tenantId, board_id: null },
    })
    const service = new BoardMembershipService(db, 'legacy')

    await expect(service.getTaskBoards(tenantId, taskId)).resolves.toEqual({
      task_id: taskId,
      primary_board_id: null,
      memberships: [],
      mode: 'legacy',
      mutations_enabled: false,
    })
  })

  it('keeps the membership-mode read on the projection and states the capability', async () => {
    const { db, touched } = membershipReadDb({
      task: { id: taskId, tenant_id: tenantId, board_id: boardId },
      objectRef: undefined,
    })
    const service = new BoardMembershipService(db, 'membership')

    await expect(service.getTaskBoards(tenantId, taskId)).resolves.toEqual({
      task_id: taskId,
      primary_board_id: boardId,
      memberships: [],
      mode: 'membership',
      mutations_enabled: true,
    })
    expect(touched).toEqual(['task', 'to_regclass', 'object_ref'])
  })

  it('serializes scope reconciliation by locking Tasks in deterministic ID order', async () => {
    const chain: any = {}
    for (const method of ['select', 'where', 'orderBy', 'forUpdate']) {
      chain[method] = vi.fn(() => chain)
    }
    chain.execute = vi.fn(async () => [])
    const db: any = { selectFrom: vi.fn(() => chain) }
    const service = new BoardMembershipService(db, 'dual_write')

    await service.reconcileBoardScopes(db, taskId, boardId)

    expect(chain.orderBy).toHaveBeenCalledWith('id', 'asc')
    expect(chain.forUpdate).toHaveBeenCalledOnce()
  })

  it('requires the authenticated tenant when looking up a Task for update', async () => {
    const lookup: any = {}
    for (const method of ['selectAll', 'select', 'where']) {
      lookup[method] = vi.fn(() => lookup)
    }
    lookup.executeTakeFirst = vi.fn(async () => undefined)
    const db: any = {
      selectFrom: vi.fn(() => lookup),
    }
    db.transaction = vi.fn(() => ({ execute: (callback: (trx: any) => unknown) => callback(db) }))
    const service = new TaskService(db)

    await expect(
      service.update(taskId, { title: 'Scoped update' }, undefined, boardId)
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })

    expect(lookup.where).toHaveBeenCalledWith('tenant_id', '=', boardId)
  })

  it('cleans membership origins in legacy mode when membership storage exists', async () => {
    const objectRef: any = {}
    for (const method of ['select', 'where']) objectRef[method] = vi.fn(() => objectRef)
    objectRef.executeTakeFirst = vi.fn(async () => ({ id: taskId }))

    const objectRefUpdate: any = {}
    for (const method of ['set', 'where']) {
      objectRefUpdate[method] = vi.fn(() => objectRefUpdate)
    }
    objectRefUpdate.execute = vi.fn(async () => undefined)

    const membership: any = {}
    for (const method of ['select', 'where', 'orderBy', 'forNoKeyUpdate']) {
      membership[method] = vi.fn(() => membership)
    }
    membership.execute = vi.fn(async () => [{ id: membershipId }])

    const originDelete: any = {}
    originDelete.where = vi.fn(() => originDelete)
    originDelete.execute = vi.fn(async () => undefined)

    const capability = {
      executeTakeFirst: vi.fn(async () => ({
        board_membership_table: 'board_membership',
        board_membership_origin_table: 'board_membership_origin',
      })),
    }
    const db: any = {
      selectNoFrom: vi.fn(() => capability),
      selectFrom: vi.fn((table: string) => {
        if (table === 'object_ref') return objectRef
        if (table === 'board_membership') return membership
        throw new Error(`Unexpected select from ${table}`)
      }),
      updateTable: vi.fn(() => objectRefUpdate),
      deleteFrom: vi.fn(() => originDelete),
    }
    const service = new BoardMembershipService(db, 'legacy')

    await service.tombstoneTask(db, boardId, taskId)

    expect(db.selectFrom).toHaveBeenCalledWith('board_membership')
    expect(db.deleteFrom).toHaveBeenCalledWith('board_membership_origin')
    expect(originDelete.where).toHaveBeenCalledWith('tenant_id', '=', boardId)
    expect(originDelete.where).toHaveBeenCalledWith('membership_id', 'in', [membershipId])
    expect(bumpBoardQueryEpoch).toHaveBeenCalledWith(db, boardId)
  })

  it('tombstones the object ref without touching membership tables before migration', async () => {
    const objectRef: any = {}
    for (const method of ['select', 'where']) objectRef[method] = vi.fn(() => objectRef)
    objectRef.executeTakeFirst = vi.fn(async () => ({ id: taskId }))

    const objectRefUpdate: any = {}
    for (const method of ['set', 'where']) {
      objectRefUpdate[method] = vi.fn(() => objectRefUpdate)
    }
    objectRefUpdate.execute = vi.fn(async () => undefined)

    const capability = {
      executeTakeFirst: vi.fn(async () => ({
        board_membership_table: null,
        board_membership_origin_table: null,
      })),
    }
    const db: any = {
      selectNoFrom: vi.fn(() => capability),
      selectFrom: vi.fn((table: string) => {
        if (table === 'object_ref') return objectRef
        throw new Error(`Unexpected select from ${table}`)
      }),
      updateTable: vi.fn(() => objectRefUpdate),
      deleteFrom: vi.fn(),
    }
    const service = new BoardMembershipService(db, 'legacy')

    await service.tombstoneTask(db, boardId, taskId)

    expect(db.selectFrom).not.toHaveBeenCalledWith('board_membership')
    expect(db.deleteFrom).not.toHaveBeenCalled()
  })

  it('uses membership ID as the stable tie-break for equal persisted positions', async () => {
    function selectChain(input: { first?: unknown; rows?: unknown[] }) {
      const chain: any = {}
      for (const method of ['select', 'selectAll', 'where']) {
        chain[method] = vi.fn(() => chain)
      }
      chain.innerJoin = vi.fn((_table: string, callback: (join: any) => unknown) => {
        const join: any = { onRef: vi.fn(() => join) }
        callback(join)
        return chain
      })
      chain.executeTakeFirst = vi.fn(async () => input.first)
      chain.execute = vi.fn(async () => input.rows ?? [])
      return chain
    }

    const view = selectChain({ first: { id: viewId, version: '9' } })
    const members = selectChain({
      rows: [
        {
          id: secondMembershipId,
          status: 'todo',
          created_at: new Date('2026-07-13T09:00:00.000Z'),
          task_id: secondMembershipId,
        },
        {
          id: membershipId,
          status: 'todo',
          created_at: new Date('2026-07-13T09:00:00.000Z'),
          task_id: membershipId,
        },
      ],
    })
    const positions = selectChain({
      rows: [
        {
          membership_id: secondMembershipId,
          group_key: 'status:todo',
          position: 1024,
          version: '9',
        },
        {
          membership_id: membershipId,
          group_key: 'status:todo',
          position: 1024,
          version: '9',
        },
      ],
    })
    const db: any = {
      selectFrom: vi.fn((table: string) => {
        if (table === 'board_view') return view
        if (table === 'board_membership as membership') return members
        if (table === 'board_view_item_position') return positions
        throw new Error(`Unexpected select from ${table}`)
      }),
    }
    const service = new BoardMembershipService(db, 'membership')

    const result = await service.getViewPositions(boardId, taskId, viewId)

    expect(result.items.map((item) => item.membership_id)).toEqual([
      membershipId,
      secondMembershipId,
    ])
  })

  it('uses one conflict-safe origin statement and reports true database no-ops', async () => {
    const parentLock: any = {}
    for (const method of ['select', 'where', 'forNoKeyUpdate']) {
      parentLock[method] = vi.fn(() => parentLock)
    }
    parentLock.executeTakeFirstOrThrow = vi.fn(async () => ({ id: membershipId }))
    const conflict: any = {}
    conflict.columns = vi.fn(() => conflict)
    conflict.doUpdateSet = vi.fn(() => conflict)
    conflict.where = vi.fn(() => conflict)
    const insert: any = {}
    insert.values = vi.fn(() => insert)
    insert.onConflict = vi.fn((callback: (builder: any) => unknown) => {
      callback(conflict)
      return insert
    })
    insert.returning = vi.fn(() => insert)
    insert.executeTakeFirst = vi.fn(async () => undefined)
    const db: any = {
      insertInto: vi.fn(() => insert),
      selectFrom: vi.fn((table: string) => {
        if (table !== 'board_membership') {
          throw new Error('origin upsert must not use a select-then-insert race')
        }
        return parentLock
      }),
    }
    const service = new BoardMembershipService(db, 'dual_write')

    const changed = await (service as any).upsertOrigin(db, {
      tenantId: taskId,
      boardId,
      membershipId,
      kind: 'explicit',
      effect: 'include',
      originKey: 'explicit',
      createdBy: taskId,
    })

    expect(changed).toBe(false)
    expect(conflict.columns).toHaveBeenCalledWith(['tenant_id', 'membership_id', 'origin_key'])
    expect(db.selectFrom).toHaveBeenCalledOnce()
    expect(parentLock.forNoKeyUpdate).toHaveBeenCalledOnce()
  })
})
