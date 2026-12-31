/**
 * BRD-M07 `boards.items.move` — service-level proof of BRD7.kanban-reconciliation.
 *
 * Two layers, both at the repository's usual seam (no shared database):
 *
 * 1. `BoardItemMoveService` with every collaborator injected. This proves the transaction order
 *    (authorize → versions → anchors → grouped field → positions → object version), the typed
 *    refusals, and that a refused move writes nothing.
 * 2. `BoardMembershipService.planLegacyMove` / `applyLegacyMove` against a recording Kysely
 *    double. This proves anchors resolve against the complete server-side group — including cards
 *    a partial page never loaded — and that integer positions are inserted or renumbered without
 *    deleting another card's row.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BoardViewConfigSchema, type BoardViewConfig } from '@sara/contracts'

const { bumpBoardQueryEpoch } = vi.hoisted(() => ({
  bumpBoardQueryEpoch: vi.fn(async () => undefined),
}))

vi.mock('../../services/BoardQueryService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/BoardQueryService')>()
  return { ...actual, bumpBoardQueryEpoch }
})

import {
  BoardMembershipService,
  type BoardMoveSubject,
  type LegacyMovePlan,
} from '../../services/BoardMembershipService'
import {
  BoardItemMoveService,
  boardItemMoveStore,
  type BoardItemMoveDependencies,
  type BoardItemMoveInput,
  type SavedViewRow,
} from '../../services/BoardItemMoveService'
import { CellConflictSignal } from '../../services/EntityValueService'
import { OperationError } from '../../utils/errors'

beforeEach(() => bumpBoardQueryEpoch.mockClear())

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = '33333333-3333-4333-8333-333333333333'
const legacyViewId = '44444444-4444-4444-8444-444444444444'
const savedViewId = '55555555-5555-4555-8555-555555555555'
const membershipId = '66666666-6666-4666-8666-666666666661'
const anchorA = '66666666-6666-4666-8666-666666666662'
const anchorB = '66666666-6666-4666-8666-666666666663'
const unloaded = '66666666-6666-4666-8666-666666666664'
const taskId = '77777777-7777-4777-8777-777777777777'
const customFieldId = '88888888-8888-4888-8888-888888888888'

const TRX = { trx: true } as const

function savedView(overrides: Partial<SavedViewRow> = {}, config: Record<string, unknown> = {}) {
  return {
    id: savedViewId,
    key: 'pipeline',
    view_type: 'kanban',
    config_revision: '4',
    is_default: false,
    visibility: 'shared',
    owner_user_id: null,
    archived_at: null,
    config_json: {
      view_type: 'kanban',
      schema_version: 1,
      config_version: 1,
      query: {
        scope: { entity_type_key: 'task', board_id: boardId },
        filter: null,
        sort: [{ field_key: 'title', field_type: 'text', direction: 'asc', nulls: 'last' }],
      },
      order_mode: 'sorted',
      grouping: {
        group_by: { field_key: 'status', field_type: 'text' },
        subgroup_by: null,
        group_order: 'option',
        group_metric_key: null,
      },
      ...config,
    },
    ...overrides,
  } satisfies SavedViewRow
}

function harness(
  options: {
    legacyView?: { id: string; version: string } | null
    saved?: SavedViewRow | null
    subject?: BoardMoveSubject | null
    plan?: Partial<LegacyMovePlan>
    failWith?: unknown
  } = {}
) {
  const events: string[] = []
  const subject: BoardMoveSubject | null =
    options.subject === undefined
      ? {
          membership_id: membershipId,
          version: '7',
          task_id: taskId,
          status: 'todo',
          priority: 'low',
        }
      : options.subject
  const plan: LegacyMovePlan = {
    tenantId,
    viewId: legacyViewId,
    membershipId,
    targetGroupKey: 'status:review',
    position: 1536,
    writes: [{ membership_id: membershipId, position: 1536 }],
    noop: false,
    ...options.plan,
  }
  const deps = {
    viewConfigs: { computeCurrentDefault: vi.fn(async (): Promise<BoardViewConfig | null> => null) },
    store: {
      assertBoardWritable: vi.fn(async () => {
        events.push('authorize')
      }),
      loadSavedView: vi.fn(async () => options.saved ?? null),
      loadCustomSelectField: vi.fn(async (): Promise<string | null> => customFieldId),
      lockCustomMoveSubject: vi.fn(async () => ({ version: '7' })),
    },
    memberships: {
      assertPositionMutationEnabled: vi.fn(),
      lockLegacyView: vi.fn(
        async (_trx: unknown, _tenant: string, _board: string, id: string | null) => {
          const view =
            options.legacyView === undefined
              ? { id: legacyViewId, version: '12' }
              : options.legacyView
          if (!view) return null
          if (id !== null && id !== view.id) return null
          events.push('lock-view')
          return view
        }
      ),
      lockMoveSubject: vi.fn(async () => {
        events.push('lock-subject')
        return subject
      }),
      planLegacyMove: vi.fn(async () => {
        events.push('anchors')
        return plan
      }),
      applyLegacyMove: vi.fn(async (_trx: unknown, applied: LegacyMovePlan, version: string) => {
        events.push('positions')
        return applied.noop
          ? { position: applied.position, order_version: version, changed: false }
          : { position: applied.position, order_version: '13', changed: true }
      }),
      advanceMembershipVersion: vi.fn(async () => {
        events.push('object-version')
        return '8'
      }),
    },
    tasks: {
      updateWithinTransaction: vi.fn(
        async (_trx: unknown, id: string, input: { status?: string }) => {
          events.push('grouped-field')
          return { task: { id, status: input.status, tenant_id: tenantId }, previousStatus: 'todo' }
        }
      ),
      afterTaskUpdateCommitted: vi.fn(async () => {
        events.push('after-commit')
      }),
    },
    values: {
      moveSelectCellWithinTransaction: vi.fn(async () => {
        events.push('custom-cell')
        return { outcome: 'set' }
      }),
      currentSelectCellAfterConflict: vi.fn(async () => {
        events.push('conflict-read-after-rollback')
        return null
      }),
    },
  }
  const db = {
    transaction: () => ({
      execute: async <T>(callback: (trx: unknown) => Promise<T>): Promise<T> => {
        events.push('begin')
        if (options.failWith) {
          events.push('rollback')
          throw options.failWith
        }
        try {
          const result = await callback(TRX)
          events.push('commit')
          return result
        } catch (error) {
          events.push('rollback')
          throw error
        }
      },
    }),
  }
  const service = new BoardItemMoveService({
    db: db as unknown as BoardItemMoveDependencies['db'],
    store: deps.store as unknown as BoardItemMoveDependencies['store'],
    viewConfigs: deps.viewConfigs as unknown as BoardItemMoveDependencies['viewConfigs'],
    memberships: deps.memberships as unknown as BoardItemMoveDependencies['memberships'],
    tasks: deps.tasks as unknown as BoardItemMoveDependencies['tasks'],
    values: deps.values as unknown as BoardItemMoveDependencies['values'],
  })
  return { service, deps, events }
}

function move(overrides: Partial<BoardItemMoveInput> = {}): BoardItemMoveInput {
  return {
    tenantId,
    actorUserId: userId,
    actorContext: { actorType: 'user', actorId: userId } as BoardItemMoveInput['actorContext'],
    boardId,
    viewId: legacyViewId,
    membershipId,
    expectedSourceGroupKey: 'status:todo',
    targetGroupKey: 'status:review',
    beforeMembershipId: anchorB,
    afterMembershipId: anchorA,
    expectedObjectVersion: '7',
    expectedOrderVersion: '12',
    ...overrides,
  }
}

const WRITES = ['grouped-field', 'positions', 'object-version', 'after-commit'] as const

function expectNoWrites(events: string[]) {
  for (const write of WRITES) expect(events).not.toContain(write)
}

describe('BoardItemMoveService — legacy manual Task Kanban', () => {
  it('moves across lanes in one transaction, in the specified order', async () => {
    const { service, deps, events } = harness()

    const result = await service.move(move())

    expect(result).toEqual({
      membership_id: membershipId,
      board_id: boardId,
      view_id: legacyViewId,
      view_kind: 'legacy_manual',
      previous_group_key: 'status:todo',
      group_key: 'status:review',
      position: 1536,
      object_version: '8',
      order_version: '13',
      changed: true,
    })
    expect(events).toEqual([
      'begin',
      'authorize',
      'lock-view',
      'lock-subject',
      'anchors',
      'grouped-field',
      'positions',
      'object-version',
      'commit',
      'after-commit',
    ])
    expect(deps.tasks.updateWithinTransaction).toHaveBeenCalledWith(
      TRX,
      taskId,
      { status: 'review' },
      expect.objectContaining({ actorId: userId }),
      tenantId
    )
    expect(deps.memberships.planLegacyMove).toHaveBeenCalledWith(TRX, {
      tenantId,
      boardId,
      viewId: legacyViewId,
      membershipId,
      sourceGroupKey: 'status:todo',
      targetGroupKey: 'status:review',
      beforeMembershipId: anchorB,
      afterMembershipId: anchorA,
    })
    expect(deps.memberships.advanceMembershipVersion).toHaveBeenCalledWith(
      TRX,
      tenantId,
      membershipId,
      '7'
    )
  })

  it('reorders within a lane without touching the Task', async () => {
    const { service, deps } = harness({
      subject: {
        membership_id: membershipId,
        version: '7',
        task_id: taskId,
        status: 'review',
        priority: 'low',
      },
    })

    const result = await service.move(move({ expectedSourceGroupKey: 'status:review' }))

    expect(result.previous_group_key).toBe('status:review')
    expect(result.changed).toBe(true)
    expect(deps.tasks.updateWithinTransaction).not.toHaveBeenCalled()
    expect(deps.tasks.afterTaskUpdateCommitted).not.toHaveBeenCalled()
  })

  it('reports an unchanged drop without advancing any version', async () => {
    const { service, deps } = harness({
      subject: {
        membership_id: membershipId,
        version: '7',
        task_id: taskId,
        status: 'review',
        priority: 'low',
      },
      plan: { noop: true, writes: [], position: 2048 },
    })

    const result = await service.move(move({ expectedSourceGroupKey: 'status:review' }))

    expect(result).toMatchObject({ changed: false, object_version: '7', order_version: '12' })
    expect(deps.memberships.advanceMembershipVersion).not.toHaveBeenCalled()
  })

  it('refuses a stale object version with 409 before any anchor or write', async () => {
    const { service, events } = harness()

    await expect(service.move(move({ expectedObjectVersion: '6' }))).rejects.toMatchObject({
      code: 'OBJECT_VERSION_CONFLICT',
      statusCode: 409,
    })
    expect(events).not.toContain('anchors')
    expectNoWrites(events)
    expect(events.at(-1)).toBe('rollback')
  })

  it('refuses a stale order version with 409 before locking the card', async () => {
    const { service, events } = harness()

    await expect(service.move(move({ expectedOrderVersion: '11' }))).rejects.toMatchObject({
      code: 'ORDER_VERSION_CONFLICT',
      statusCode: 409,
    })
    expect(events).not.toContain('lock-subject')
    expectNoWrites(events)
  })

  it.each([
    ['before', { beforeMembershipId: membershipId }],
    ['after', { afterMembershipId: membershipId }],
  ])(
    'refuses the card as its own %s anchor before opening a transaction',
    async (_side, anchor) => {
      const { service, events } = harness()

      await expect(service.move(move(anchor))).rejects.toMatchObject({
        code: 'BOARD_MOVE_SELF_ANCHOR',
        statusCode: 400,
      })
      expect(events).toEqual([])
    }
  )

  it('refuses the same card as both anchors', async () => {
    const { service } = harness()
    await expect(
      service.move(move({ beforeMembershipId: anchorA, afterMembershipId: anchorA }))
    ).rejects.toMatchObject({ code: 'BOARD_MOVE_ANCHOR_CONFLICT', statusCode: 400 })
  })

  it('rolls back when the anchor is missing from the target group', async () => {
    const { service, deps, events } = harness()
    deps.memberships.planLegacyMove.mockRejectedValueOnce(
      new OperationError('missing', 'BOARD_MOVE_ANCHOR_NOT_FOUND', 409)
    )

    await expect(service.move(move())).rejects.toMatchObject({
      code: 'BOARD_MOVE_ANCHOR_NOT_FOUND',
      statusCode: 409,
    })
    expectNoWrites(events)
    expect(events.at(-1)).toBe('rollback')
  })

  it('rolls back the move when TaskService refuses to close the Task', async () => {
    const { service, deps, events } = harness({ plan: { targetGroupKey: 'status:done' } })
    const failure = new OperationError('No result artifact exists yet.', 'TASK_CLOSE_NOT_READY', 409)
    deps.tasks.updateWithinTransaction.mockRejectedValueOnce(failure)

    await expect(service.move(move({ targetGroupKey: 'status:done' }))).rejects.toBe(failure)
    expect(deps.tasks.updateWithinTransaction).toHaveBeenCalledWith(
      TRX,
      taskId,
      { status: 'done' },
      expect.anything(),
      tenantId
    )
    expectNoWrites(events)
    expect(events.at(-1)).toBe('rollback')
  })

  it('moves into done through TaskService', async () => {
    const { service, deps } = harness({ plan: { targetGroupKey: 'status:done' } })

    await service.move(move({ targetGroupKey: 'status:done' }))

    expect(deps.tasks.updateWithinTransaction).toHaveBeenCalledWith(
      TRX,
      taskId,
      { status: 'done' },
      expect.anything(),
      tenantId
    )
  })

  it('refuses a drag from a lane the card has already left, with the current group', async () => {
    // A loads the card in todo at object version 7; B moves the Task to in_progress through
    // TaskService, which does not advance the membership version; A drags todo→done with v7.
    const { service, events } = harness({
      subject: {
        membership_id: membershipId,
        version: '7',
        task_id: taskId,
        status: 'in_progress',
        priority: 'low',
      },
      plan: { targetGroupKey: 'status:done' },
    })

    await expect(
      service.move(move({ expectedSourceGroupKey: 'status:todo', targetGroupKey: 'status:done' }))
    ).rejects.toMatchObject({
      code: 'OBJECT_VERSION_CONFLICT',
      statusCode: 409,
      current_group_key: 'status:in_progress',
    })
    expect(events).not.toContain('anchors')
    expectNoWrites(events)
    expect(events.at(-1)).toBe('rollback')
  })

  it.each([
    ['a deadlock', '40P01'],
    ['a serialization failure', '40001'],
  ])('answers %s with the stable retryable BOARD_MOVE_RETRY 409', async (_label, code) => {
    const { service } = harness({ failWith: Object.assign(new Error('pg'), { code }) })
    await expect(service.move(move())).rejects.toMatchObject({
      code: 'BOARD_MOVE_RETRY',
      statusCode: 409,
    })
  })

  it('passes any other database failure through unchanged', async () => {
    const failure = Object.assign(new Error('pg'), { code: '23505' })
    const { service } = harness({ failWith: failure })
    await expect(service.move(move())).rejects.toBe(failure)
  })

  it.each([
    ['another field', 'priority:high', 409],
    ['an unknown status', 'status:shipped', 400],
    ['a malformed key', 'status', 400],
  ])('refuses %s as the target group', async (_label, targetGroupKey, statusCode) => {
    const { service, events } = harness()
    await expect(service.move(move({ targetGroupKey }))).rejects.toMatchObject({
      code: 'BOARD_MOVE_INVALID_GROUP',
      statusCode,
    })
    expectNoWrites(events)
  })

  it('answers another tenant’s card with the same non-leaking NOT_FOUND', async () => {
    const { service, events } = harness({ subject: null })

    await expect(service.move(move())).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
    expectNoWrites(events)
  })

  it('answers an unknown view identity with NOT_FOUND', async () => {
    const { service } = harness({ legacyView: null, saved: null })
    await expect(service.move(move())).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
  })

  it('refuses an archived Board', async () => {
    const { service, deps, events } = harness()
    deps.store.assertBoardWritable.mockRejectedValueOnce(
      new OperationError('Archived Boards cannot be edited', 'BOARD_ARCHIVED', 409)
    )
    await expect(service.move(move())).rejects.toMatchObject({ code: 'BOARD_ARCHIVED' })
    expectNoWrites(events)
  })

  it('stays behind the membership rollout gate', async () => {
    const { service, deps, events } = harness()
    deps.memberships.assertPositionMutationEnabled.mockImplementationOnce(() => {
      throw new OperationError('disabled', 'FEATURE_DISABLED', 503)
    })
    await expect(service.move(move())).rejects.toMatchObject({ code: 'FEATURE_DISABLED' })
    expect(events).toEqual([])
  })

  it('resolves the saved-view row of the legacy key to the legacy position identity', async () => {
    const { service, deps } = harness({
      saved: savedView(
        { key: 'legacy-kanban' },
        { order_mode: 'manual', grouping: null, query: { scope: { entity_type_key: 'task' } } }
      ),
    })

    const result = await service.move(move({ viewId: savedViewId }))

    expect(result.view_kind).toBe('legacy_manual')
    expect(result.view_id).toBe(legacyViewId)
    expect(deps.memberships.lockLegacyView).toHaveBeenLastCalledWith(TRX, tenantId, boardId, null)
  })
})

describe('BoardItemMoveService — query-sorted saved views', () => {
  const savedMove = (overrides: Partial<BoardItemMoveInput> = {}) =>
    move({
      viewId: savedViewId,
      beforeMembershipId: null,
      afterMembershipId: null,
      expectedOrderVersion: '4',
      ...overrides,
    })

  it('changes only the grouped field and never writes a position', async () => {
    const { service, deps, events } = harness({ saved: savedView() })

    const result = await service.move(savedMove())

    expect(result).toEqual({
      membership_id: membershipId,
      board_id: boardId,
      view_id: savedViewId,
      view_kind: 'saved_sorted',
      previous_group_key: 'status:todo',
      group_key: 'status:review',
      position: null,
      object_version: '8',
      order_version: '4',
      changed: true,
    })
    expect(deps.memberships.planLegacyMove).not.toHaveBeenCalled()
    expect(deps.memberships.applyLegacyMove).not.toHaveBeenCalled()
    expect(events).toEqual([
      'begin',
      'authorize',
      'lock-subject',
      'grouped-field',
      'object-version',
      'commit',
      'after-commit',
    ])
  })

  it('writes a priority grouping through TaskService', async () => {
    const { service, deps } = harness({
      saved: savedView(
        {},
        {
          grouping: {
            group_by: { field_key: 'priority', field_type: 'text' },
            subgroup_by: null,
            group_order: 'option',
            group_metric_key: null,
          },
        }
      ),
    })

    const result = await service.move(
      savedMove({ expectedSourceGroupKey: 'priority:low', targetGroupKey: 'priority:urgent' })
    )

    expect(result.previous_group_key).toBe('priority:low')
    expect(deps.tasks.updateWithinTransaction).toHaveBeenCalledWith(
      TRX,
      taskId,
      { priority: 'urgent' },
      expect.anything(),
      tenantId
    )
  })

  it('refuses a priority drag from a stale source group', async () => {
    const { service, events } = harness({
      saved: savedView(
        {},
        {
          grouping: {
            group_by: { field_key: 'priority', field_type: 'text' },
            subgroup_by: null,
            group_order: 'option',
            group_metric_key: null,
          },
        }
      ),
      subject: {
        membership_id: membershipId,
        version: '7',
        task_id: taskId,
        status: 'todo',
        priority: 'high',
      },
    })

    await expect(
      service.move(
        savedMove({ expectedSourceGroupKey: 'priority:low', targetGroupKey: 'priority:urgent' })
      )
    ).rejects.toMatchObject({
      code: 'OBJECT_VERSION_CONFLICT',
      statusCode: 409,
      current_group_key: 'priority:high',
    })
    expectNoWrites(events)
  })

  it('compares expected_order_version with the view revision', async () => {
    const { service, events } = harness({ saved: savedView() })
    await expect(service.move(savedMove({ expectedOrderVersion: '3' }))).rejects.toMatchObject({
      code: 'ORDER_VERSION_CONFLICT',
      statusCode: 409,
    })
    expectNoWrites(events)
  })

  it('refuses a stale object version with 409', async () => {
    const { service, events } = harness({ saved: savedView() })
    await expect(service.move(savedMove({ expectedObjectVersion: '1' }))).rejects.toMatchObject({
      code: 'OBJECT_VERSION_CONFLICT',
      statusCode: 409,
    })
    expectNoWrites(events)
  })

  it('denies a manual reorder inside a group with sorted_view', async () => {
    const { service, events } = harness({ saved: savedView() })
    await expect(service.move(savedMove({ targetGroupKey: 'status:todo' }))).rejects.toMatchObject({
      code: 'BOARD_MOVE_DENIED_SORTED_VIEW',
      statusCode: 422,
      reason: 'sorted_view',
    })
    expectNoWrites(events)
  })

  it('denies anchors on a sorted view before locking the card', async () => {
    const { service, events } = harness({ saved: savedView() })
    await expect(service.move(savedMove({ afterMembershipId: anchorA }))).rejects.toMatchObject({
      code: 'BOARD_MOVE_DENIED_SORTED_VIEW',
      reason: 'sorted_view',
    })
    expect(events).not.toContain('lock-subject')
  })

  it.each([
    ['multi_select', 'tags', 'multivalue_group_field'],
    ['relation', 'accounts', 'multivalue_group_field'],
    ['formula', 'score', 'readonly_group_field'],
    ['text', 'completed_at', 'readonly_group_field'],
  ])(
    'denies a %s grouping (%s) with %s and writes nothing',
    async (fieldType, fieldKey, reason) => {
      const { service, events } = harness({
        saved: savedView(
          {},
          {
            grouping: {
              group_by: { field_key: fieldKey, field_type: fieldType },
              subgroup_by: null,
              group_order: 'option',
              group_metric_key: null,
            },
          }
        ),
      })
      await expect(
        service.move(savedMove({ targetGroupKey: `${fieldKey}:x` }))
      ).rejects.toMatchObject({
        code: `BOARD_MOVE_DENIED_${reason.toUpperCase()}`,
        statusCode: 422,
        reason,
      })
      expect(events).not.toContain('lock-subject')
      expectNoWrites(events)
    }
  )

  it('denies a Task Board-local select move without the trusted human UI authorization', async () => {
    const { service, deps, events } = harness({
      saved: savedView(
        {},
        {
          grouping: { group_by: { field_key: 'stage', field_type: 'select' }, subgroup_by: null },
        }
      ),
      legacyView: null,
    })
    await expect(
      service.move(
        savedMove({
          expectedSourceGroupKey: 'stage:',
          targetGroupKey: 'stage:new',
          expectedCellToken: null,
        })
      )
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION', statusCode: 403 })
    expect(deps.store.loadCustomSelectField).not.toHaveBeenCalled()
    expectNoWrites(events)
  })

  it('fails closed for a non-Task entity grouping instead of a last-write-wins overwrite', async () => {
    const { service } = harness({
      saved: savedView(
        {},
        {
          query: {
            scope: { entity_type_key: 'opportunity', board_id: boardId },
            filter: null,
            sort: [],
          },
        }
      ),
    })
    await expect(
      service.move(savedMove({ customCellWriteAuthorized: true, expectedCellToken: null }))
    ).rejects.toMatchObject({
      reason: 'grouped_field_cas_unavailable',
    })
  })

  it('denies an ungrouped view', async () => {
    const { service } = harness({ saved: savedView({}, { grouping: null }) })
    await expect(service.move(savedMove())).rejects.toMatchObject({
      code: 'BOARD_MOVE_DENIED_VIEW_NOT_GROUPED',
      reason: 'view_not_grouped',
    })
  })

  it('hides another user’s private view as NOT_FOUND', async () => {
    const { service } = harness({
      saved: savedView({ visibility: 'private', owner_user_id: anchorA }),
    })
    await expect(service.move(savedMove())).rejects.toMatchObject({
      code: 'NOT_FOUND',
      statusCode: 404,
    })
  })

  it('admits the owner of a private view', async () => {
    const { service } = harness({
      saved: savedView({ visibility: 'private', owner_user_id: userId }),
    })
    await expect(service.move(savedMove())).resolves.toMatchObject({ changed: true })
  })

  it('refuses an archived saved view', async () => {
    const { service } = harness({ saved: savedView({ archived_at: new Date() }) })
    await expect(service.move(savedMove())).rejects.toMatchObject({ code: 'BOARD_VIEW_ARCHIVED' })
  })

  it('rolls back a saved view move when TaskService refuses completion', async () => {
    const { service, deps, events } = harness({ saved: savedView() })
    deps.tasks.updateWithinTransaction.mockRejectedValueOnce(
      new OperationError('1 subtask(s) still open.', 'TASK_CLOSE_NOT_READY', 409)
    )
    await expect(service.move(savedMove({ targetGroupKey: 'status:done' }))).rejects.toMatchObject({
      code: 'TASK_CLOSE_NOT_READY',
    })
    expectNoWrites(events)
  })
})

/**
 * Recording Kysely double for the legacy position primitives. Reads are served per table; every
 * write is captured with the rows it would have sent, so the assertions are about what reaches the
 * database, not about which builder methods were called.
 */
function positionsDb(input: {
  members: Array<{ id: string; status: string; created_at: Date; task_id: string }>
  persisted: Array<{ membership_id: string; group_key: string; position: number; version: string }>
}) {
  const writes: { deletes: unknown[][]; inserts: unknown[]; viewUpdates: unknown[] } = {
    deletes: [],
    inserts: [],
    viewUpdates: [],
  }
  const memberQueries: Array<Array<[string, string, unknown]>> = []
  function chain(rows: Array<Record<string, unknown>>, record?: Array<[string, string, unknown]>) {
    const wheres: Array<[string, string, unknown]> = record ?? []
    const c: any = {}
    for (const method of ['select', 'selectAll', 'forUpdate']) c[method] = vi.fn(() => c)
    c.where = vi.fn((column: string, operator: string, value: unknown) => {
      wheres.push([column, operator, value])
      return c
    })
    c.innerJoin = vi.fn((_table: string, callback: (join: any) => unknown) => {
      const join: any = { onRef: vi.fn(() => join) }
      callback(join)
      return c
    })
    // The member query filters the group's status in SQL; the double applies that filter too.
    c.execute = vi.fn(async () => {
      const status = wheres.find(([column]) => column === 'task.status')
      return status ? rows.filter((row) => row.status === status[2]) : rows
    })
    c.executeTakeFirst = vi.fn(async () => rows[0])
    return c
  }
  const db: any = {
    selectFrom: vi.fn((table: string) => {
      if (table === 'board_membership as membership') {
        const record: Array<[string, string, unknown]> = []
        memberQueries.push(record)
        return chain(input.members, record)
      }
      if (table === 'board_view_item_position') return chain(input.persisted)
      throw new Error(`Unexpected select from ${table}`)
    }),
    deleteFrom: vi.fn(() => {
      const wheres: unknown[] = []
      const c: any = {
        where: vi.fn((...args: unknown[]) => {
          wheres.push(args)
          return c
        }),
        execute: vi.fn(async () => {
          writes.deletes.push(wheres)
          return []
        }),
      }
      return c
    }),
    insertInto: vi.fn(() => {
      const c: any = {
        values: vi.fn((rows: unknown) => {
          writes.inserts.push(rows)
          return c
        }),
        onConflict: vi.fn(() => c),
        execute: vi.fn(async () => []),
      }
      return c
    }),
    updateTable: vi.fn(() => {
      const c: any = {
        set: vi.fn((values: unknown) => {
          writes.viewUpdates.push(values)
          return c
        }),
        where: vi.fn(() => c),
        execute: vi.fn(async () => []),
      }
      return c
    }),
  }
  return { db, writes, memberQueries }
}

const at = (minute: number) => new Date(`2026-09-25T08:${String(minute).padStart(2, '0')}:00.000Z`)

describe.each(['q11_custom', 'task'])(
  'BoardItemMoveService — saved Board-local select (%s)',
  (entityTypeKey) => {
    const customView = () =>
      savedView(
        { visibility: 'private', owner_user_id: userId },
        {
          schema_version: 2,
          query: {
            scope: { entity_type_key: entityTypeKey, board_id: boardId },
            filter: null,
            sort: [],
          },
          grouping: {
            group_by: { field_key: 'qa_status', field_type: 'select' },
            subgroup_by: null,
            group_order: 'alphabetical',
            group_metric_key: null,
          },
        }
      )
    const customMove = (overrides: Partial<BoardItemMoveInput> = {}) =>
      move({
        viewId: savedViewId,
        beforeMembershipId: null,
        afterMembershipId: null,
        expectedOrderVersion: '4',
        expectedSourceGroupKey: 'qa_status:',
        targetGroupKey: 'qa_status:blue',
        expectedCellToken: null,
        customCellWriteAuthorized: true,
        ...overrides,
      })

    const defaultView = () => {
      const saved = customView()
      return {
        ...saved,
        is_default: true,
        config_json: BoardViewConfigSchema.parse({
          ...(saved.config_json as Record<string, unknown>),
          density: 'comfortable', metrics: [], hidden_group_keys: [], show_empty_groups: true,
          visible_fields: [], card_fields: [], column_layout: [],
        }),
      }
    }

    it('uses the shared current default for the field CAS without rewriting the saved row', async () => {
      const saved = defaultView()
      const before = JSON.stringify(saved)
      const computed = BoardViewConfigSchema.parse({ ...saved.config_json, schema_version: 3 })
      const { service, deps } = harness({ saved, legacyView: null })
      deps.viewConfigs.computeCurrentDefault.mockResolvedValue(computed)
      deps.store.loadCustomSelectField.mockImplementation(async (...args: unknown[]) =>
        args[4] === 3 ? customFieldId : null)
      await expect(service.move(customMove())).resolves.toMatchObject({
        changed: true, order_version: '4', group_key: 'qa_status:blue',
      })
      expect(deps.viewConfigs.computeCurrentDefault).toHaveBeenCalledWith(
        TRX, expect.objectContaining({ tenant_id: tenantId, board_id: boardId, id: savedViewId }),
        saved.config_json)
      expect(deps.store.loadCustomSelectField).toHaveBeenCalledWith(
        TRX, tenantId, boardId, entityTypeKey, 3, 'qa_status')
      expect(JSON.stringify(saved)).toBe(before)
    })

    it('does not resolve a foreign private default before rejecting visibility', async () => {
      const saved = { ...defaultView(), owner_user_id: anchorA }
      const { service, deps, events } = harness({ saved, legacyView: null })
      await expect(service.move(customMove())).rejects.toMatchObject({ code: 'NOT_FOUND' })
      expect(deps.viewConfigs.computeCurrentDefault).not.toHaveBeenCalled()
      expectNoWrites(events)
    })

    it('keeps an unresolved default denied without changing its revision or cell', async () => {
      const saved = defaultView()
      const before = JSON.stringify(saved)
      const { service, deps, events } = harness({ saved, legacyView: null })
      deps.store.loadCustomSelectField.mockResolvedValue(null)
      await expect(service.move(customMove())).rejects.toMatchObject({
        reason: 'grouped_field_cas_unavailable',
      })
      expect(deps.viewConfigs.computeCurrentDefault).toHaveBeenCalledOnce()
      expect(JSON.stringify(saved)).toBe(before)
      expectNoWrites(events)
    })

    it('retains the view revision CAS even when a current default is available', async () => {
      const saved = defaultView()
      const { service, deps, events } = harness({ saved, legacyView: null })
      deps.viewConfigs.computeCurrentDefault.mockResolvedValue(
        BoardViewConfigSchema.parse({ ...saved.config_json, schema_version: 3 }))
      await expect(service.move(customMove({ expectedOrderVersion: '3' })))
        .rejects.toMatchObject({ code: 'ORDER_VERSION_CONFLICT' })
      expectNoWrites(events)
    })

    it('writes only the saved Board-local field with its observed token in one transaction', async () => {
      const { service, deps, events } = harness({ saved: customView(), legacyView: null })
      const result = await service.move(customMove())
      expect(result).toMatchObject({
        view_kind: 'saved_sorted',
        previous_group_key: 'qa_status:',
        group_key: 'qa_status:blue',
        object_version: '8',
        order_version: '4',
        changed: true,
      })
      expect(deps.store.loadCustomSelectField).toHaveBeenCalledWith(
        TRX,
        tenantId,
        boardId,
        entityTypeKey,
        2,
        'qa_status'
      )
      expect(deps.values.moveSelectCellWithinTransaction).toHaveBeenCalledWith(
        TRX,
        tenantId,
        expect.objectContaining({
          board_membership_id: membershipId,
          field_id: customFieldId,
          field_key: 'qa_status',
          expected: null,
          expected_source_option_key: '',
          target_option_key: 'blue',
        }),
        { type: 'user', id: userId }
      )
      expect(events).toEqual(['begin', 'authorize', 'custom-cell', 'object-version', 'commit'])
      expect(deps.tasks.updateWithinTransaction).not.toHaveBeenCalled()
      expect(deps.tasks.afterTaskUpdateCommitted).not.toHaveBeenCalled()
    })

    it('fails closed for omitted token, non-human source, and a foreign or stale field', async () => {
      const { service, deps, events } = harness({ saved: customView(), legacyView: null })
      const omitted = customMove()
      delete omitted.expectedCellToken
      await expect(service.move(omitted)).rejects.toMatchObject({
        code: 'BOARD_MOVE_CELL_TOKEN_REQUIRED',
      })
      await expect(
        service.move(customMove({ customCellWriteAuthorized: false }))
      ).rejects.toMatchObject({
        code: 'POLICY_VIOLATION',
        statusCode: 403,
      })
      deps.store.loadCustomSelectField.mockResolvedValue(null)
      await expect(service.move(customMove())).rejects.toMatchObject({
        code: 'BOARD_MOVE_DENIED_GROUPED_FIELD_CAS_UNAVAILABLE',
      })
      expect(events).not.toContain('custom-cell')
    })

    it('rejects stale membership and view versions before writing a Board-local cell', async () => {
      const { service, deps, events } = harness({ saved: customView(), legacyView: null })
      deps.store.lockCustomMoveSubject.mockResolvedValue({ version: '8' })
      await expect(service.move(customMove())).rejects.toMatchObject({
        code: 'OBJECT_VERSION_CONFLICT',
        statusCode: 409,
      })
      await expect(service.move(customMove({ expectedOrderVersion: '3' }))).rejects.toMatchObject({
        code: 'ORDER_VERSION_CONFLICT',
        statusCode: 409,
      })
      expect(deps.values.moveSelectCellWithinTransaction).not.toHaveBeenCalled()
      expect(deps.tasks.updateWithinTransaction).not.toHaveBeenCalled()
      expectNoWrites(events)
    })

    it('rejects a foreign Board in the saved grouping scope before the cell writer', async () => {
      const view = customView()
      const config = view.config_json as { query: { scope: { board_id: string } } }
      config.query.scope.board_id = anchorA
      const { service, deps } = harness({ saved: view, legacyView: null })
      await expect(service.move(customMove())).rejects.toMatchObject({ code: 'DATA_ERROR' })
      expect(deps.values.moveSelectCellWithinTransaction).not.toHaveBeenCalled()
      expect(deps.tasks.updateWithinTransaction).not.toHaveBeenCalled()
    })

    it('translates a stale cell token only after rollback and never advances the membership', async () => {
      const { service, deps, events } = harness({ saved: customView(), legacyView: null })
      deps.values.moveSelectCellWithinTransaction.mockImplementation(async () => {
        events.push('custom-cell')
        throw new CellConflictSignal()
      })
      await expect(service.move(customMove())).rejects.toMatchObject({
        code: 'BOARD_VALUE_CONFLICT',
        statusCode: 409,
      })
      expect(events).toEqual([
        'begin',
        'authorize',
        'custom-cell',
        'rollback',
        'conflict-read-after-rollback',
      ])
      expect(deps.memberships.advanceMembershipVersion).not.toHaveBeenCalled()
    })

    it('rolls the cell write back when the final membership CAS fails', async () => {
      const { service, deps, events } = harness({ saved: customView(), legacyView: null })
      deps.memberships.advanceMembershipVersion.mockImplementation(async () => {
        events.push('object-version')
        throw new OperationError('Card changed', 'OBJECT_VERSION_CONFLICT', 409)
      })
      await expect(service.move(customMove())).rejects.toMatchObject({
        code: 'OBJECT_VERSION_CONFLICT',
        statusCode: 409,
      })
      expect(events).toEqual(['begin', 'authorize', 'custom-cell', 'object-version', 'rollback'])
    })
  }
)

describe('Board-local select field resolution', () => {
  const entityId = '99999999-9999-4999-8999-999999999999'
  function fieldStore(
    overrides: { entity?: Record<string, unknown>; field?: Record<string, unknown> } = {}
  ) {
    const rows: Record<string, unknown[]> = {
      task_board: [{ primary_entity_type_id: entityId }],
      entity_type_definition: [
        {
          id: entityId,
          schema_version: 2,
          entity_kind: 'system',
          backing_type: 'native_table',
          backing_object_type: 'task',
          ...overrides.entity,
        },
      ],
      entity_field_definition: [
        {
          id: customFieldId,
          field_type: 'select',
          scope: 'board_membership',
          board_id: boardId,
          is_system: false,
          native_column: null,
          archived_at: null,
          retired_in_schema_version: null,
          ...overrides.field,
        },
      ],
    }
    const predicates: Record<string, unknown[][]> = {}
    const db = {
      selectFrom: (table: string) => {
        predicates[table] = []
        const chain = {
          select: () => chain,
          where: (...args: unknown[]) => {
            predicates[table]!.push(args)
            return chain
          },
          forShare: () => chain,
          executeTakeFirst: async () => rows[table]?.[0],
          execute: async () => rows[table] ?? [],
        }
        return chain
      },
    }
    return { db, predicates }
  }

  it('resolves only the Board-bound native Task select and scopes every read by tenant', async () => {
    const { db, predicates } = fieldStore()
    await expect(
      boardItemMoveStore.loadCustomSelectField(db as never, tenantId, boardId, 'task', 2, 'stage')
    ).resolves.toBe(customFieldId)
    for (const table of ['task_board', 'entity_type_definition', 'entity_field_definition'])
      expect(predicates[table]).toContainEqual(['tenant_id', '=', tenantId])
    expect(predicates.task_board).toContainEqual(['id', '=', boardId])
    expect(predicates.entity_type_definition).toContainEqual(['id', '=', entityId])
    expect(predicates.entity_type_definition).toContainEqual(['key', '=', 'task'])
    expect(predicates.entity_field_definition).toContainEqual(['entity_type_id', '=', entityId])
  })

  it.each([
    { field: { board_id: anchorA } },
    { field: { field_type: 'text' } },
    { field: { is_system: true } },
    { field: { native_column: 'status' } },
    { entity: { entity_kind: 'custom', backing_type: 'generic_record' } },
    { entity: { backing_object_type: 'company' } },
    { entity: { schema_version: 3 } },
  ])(
    'refuses a foreign, native, wrong-type or stale Task select definition %#',
    async (overrides) => {
      const { db } = fieldStore(overrides)
      await expect(
        boardItemMoveStore.loadCustomSelectField(db as never, tenantId, boardId, 'task', 2, 'stage')
      ).resolves.toBeNull()
    }
  )
})

describe('BoardMembershipService legacy anchor positions', () => {
  const service = () => new BoardMembershipService({} as never, 'membership')
  const planInput = {
    tenantId,
    boardId,
    viewId: legacyViewId,
    membershipId,
    sourceGroupKey: 'status:todo',
    targetGroupKey: 'status:review',
    beforeMembershipId: null as string | null,
    afterMembershipId: null as string | null,
  }

  it('writes only the moved row when the neighbours leave an integer gap', async () => {
    const { db } = positionsDb({
      members: [
        { id: anchorA, status: 'review', created_at: at(1), task_id: anchorA },
        { id: anchorB, status: 'review', created_at: at(2), task_id: anchorB },
      ],
      persisted: [
        { membership_id: anchorA, group_key: 'status:review', position: 1024, version: '3' },
        { membership_id: anchorB, group_key: 'status:review', position: 2048, version: '3' },
      ],
    })

    const plan = await service().planLegacyMove(db, {
      ...planInput,
      afterMembershipId: anchorA,
      beforeMembershipId: anchorB,
    })

    expect(plan.writes).toEqual([{ membership_id: membershipId, position: 1536 }])
    expect(plan.position).toBe(1536)
  })

  it('anchors to a loaded card without dropping or reordering cards the page never loaded', async () => {
    // The client loaded only anchorA; `unloaded` has no persisted row and sorts after it.
    const { db, writes } = positionsDb({
      members: [
        { id: anchorA, status: 'review', created_at: at(1), task_id: anchorA },
        { id: unloaded, status: 'review', created_at: at(5), task_id: unloaded },
      ],
      persisted: [
        { membership_id: anchorA, group_key: 'status:review', position: 1024, version: '3' },
      ],
    })

    const plan = await service().planLegacyMove(db, { ...planInput, afterMembershipId: anchorA })
    await service().applyLegacyMove(db, plan, '12')

    expect(plan.writes).toEqual([
      { membership_id: anchorA, position: 1024 },
      { membership_id: membershipId, position: 2048 },
      { membership_id: unloaded, position: 3072 },
    ])
    // Only the moved card's rows in other groups are deleted — never another card's row.
    expect(writes.deletes).toHaveLength(1)
    expect(writes.deletes[0]).toContainEqual(['membership_id', '=', membershipId])
    expect(writes.deletes[0]).toContainEqual(['group_key', '<>', 'status:review'])
  })

  it('renumbers the whole group when no integer gap is left', async () => {
    const { db } = positionsDb({
      members: [
        { id: anchorA, status: 'review', created_at: at(1), task_id: anchorA },
        { id: anchorB, status: 'review', created_at: at(2), task_id: anchorB },
      ],
      persisted: [
        { membership_id: anchorA, group_key: 'status:review', position: 7, version: '3' },
        { membership_id: anchorB, group_key: 'status:review', position: 8, version: '3' },
      ],
    })

    const plan = await service().planLegacyMove(db, {
      ...planInput,
      afterMembershipId: anchorA,
      beforeMembershipId: anchorB,
    })

    expect(plan.writes).toEqual([
      { membership_id: anchorA, position: 1024 },
      { membership_id: membershipId, position: 2048 },
      { membership_id: anchorB, position: 3072 },
    ])
  })

  it('appends to an empty lane and to the end when no anchor is given', async () => {
    const empty = positionsDb({ members: [], persisted: [] })
    expect((await service().planLegacyMove(empty.db, planInput)).writes).toEqual([
      { membership_id: membershipId, position: 1024 },
    ])

    const full = positionsDb({
      members: [{ id: anchorA, status: 'review', created_at: at(1), task_id: anchorA }],
      persisted: [
        { membership_id: anchorA, group_key: 'status:review', position: 4096, version: '3' },
      ],
    })
    expect((await service().planLegacyMove(full.db, planInput)).writes).toEqual([
      { membership_id: membershipId, position: 5120 },
    ])
  })

  it('refuses an anchor that is not a live card of the target group', async () => {
    const { db } = positionsDb({
      // anchorB is live, but in another lane.
      members: [
        { id: anchorA, status: 'review', created_at: at(1), task_id: anchorA },
        { id: anchorB, status: 'todo', created_at: at(2), task_id: anchorB },
      ],
      persisted: [],
    })

    await expect(
      service().planLegacyMove(db, { ...planInput, beforeMembershipId: anchorB })
    ).rejects.toMatchObject({ code: 'BOARD_MOVE_ANCHOR_NOT_FOUND', statusCode: 409 })
    await expect(
      service().planLegacyMove(db, { ...planInput, afterMembershipId: unloaded })
    ).rejects.toMatchObject({ code: 'BOARD_MOVE_ANCHOR_NOT_FOUND', statusCode: 409 })
  })

  it('loads only the target group from the database, not the whole Board', async () => {
    const { db, memberQueries } = positionsDb({ members: [], persisted: [] })
    await service().planLegacyMove(db, planInput)
    expect(memberQueries).toHaveLength(1)
    expect(memberQueries[0]).toContainEqual(['task.status', '=', 'review'])
    expect(memberQueries[0]).toContainEqual(['membership.tenant_id', '=', tenantId])
  })

  it('refuses anchors that are no longer adjacent', async () => {
    const { db } = positionsDb({
      members: [
        { id: anchorA, status: 'review', created_at: at(1), task_id: anchorA },
        { id: unloaded, status: 'review', created_at: at(2), task_id: unloaded },
        { id: anchorB, status: 'review', created_at: at(3), task_id: anchorB },
      ],
      persisted: [
        { membership_id: anchorA, group_key: 'status:review', position: 1024, version: '3' },
        { membership_id: unloaded, group_key: 'status:review', position: 2048, version: '3' },
        { membership_id: anchorB, group_key: 'status:review', position: 3072, version: '3' },
      ],
    })

    await expect(
      service().planLegacyMove(db, {
        ...planInput,
        afterMembershipId: anchorA,
        beforeMembershipId: anchorB,
      })
    ).rejects.toMatchObject({ code: 'BOARD_MOVE_ANCHOR_CONFLICT', statusCode: 409 })
  })

  it('treats a drop onto the current place as unchanged and writes nothing', async () => {
    const { db, writes } = positionsDb({
      members: [
        { id: anchorA, status: 'review', created_at: at(1), task_id: anchorA },
        { id: membershipId, status: 'review', created_at: at(2), task_id: membershipId },
      ],
      persisted: [
        { membership_id: anchorA, group_key: 'status:review', position: 1024, version: '3' },
        { membership_id: membershipId, group_key: 'status:review', position: 2048, version: '3' },
      ],
    })

    const plan = await service().planLegacyMove(db, {
      ...planInput,
      sourceGroupKey: 'status:review',
      afterMembershipId: anchorA,
    })
    const applied = await service().applyLegacyMove(db, plan, '12')

    expect(plan.noop).toBe(true)
    expect(applied).toEqual({ position: 2048, order_version: '12', changed: false })
    expect(writes.inserts).toEqual([])
    expect(writes.viewUpdates).toEqual([])
    // An unchanged drop writes nothing, so the Board query epoch does not advance either.
    expect(bumpBoardQueryEpoch).not.toHaveBeenCalled()
  })

  it('advances the view order version and stamps every written row with it', async () => {
    const { db, writes } = positionsDb({
      members: [{ id: anchorA, status: 'review', created_at: at(1), task_id: anchorA }],
      persisted: [
        { membership_id: anchorA, group_key: 'status:review', position: 1024, version: '3' },
      ],
    })

    const plan = await service().planLegacyMove(db, { ...planInput, beforeMembershipId: anchorA })
    const applied = await service().applyLegacyMove(db, plan, '9007199254740993')

    expect(applied).toEqual({ position: 511, order_version: '9007199254740994', changed: true })
    expect(writes.inserts).toEqual([
      [
        expect.objectContaining({
          tenant_id: tenantId,
          view_id: legacyViewId,
          membership_id: membershipId,
          group_key: 'status:review',
          position: 511,
          version: '9007199254740994',
        }),
      ],
    ])
    expect(writes.viewUpdates).toEqual([expect.objectContaining({ version: '9007199254740994' })])
    // One epoch bump after each of the three writes, on the move's own transaction.
    expect(bumpBoardQueryEpoch).toHaveBeenCalledTimes(3)
    expect(bumpBoardQueryEpoch).toHaveBeenCalledWith(db, tenantId)
  })
})

describe('BoardMembershipService.lockMoveSubject lock order', () => {
  it('locks Task → membership → object_ref, each FOR NO KEY UPDATE in its own statement', async () => {
    const statements: Array<{ table: string; lock: string | null }> = []
    function chain(table: string, row: unknown) {
      const entry = { table, lock: null as string | null }
      statements.push(entry)
      const c: any = {}
      for (const method of ['select', 'where']) c[method] = vi.fn(() => c)
      c.innerJoin = vi.fn((_t: string, callback: (join: any) => unknown) => {
        const join: any = { onRef: vi.fn(() => join) }
        callback(join)
        return c
      })
      for (const lock of ['forUpdate', 'forNoKeyUpdate', 'forShare', 'forKeyShare']) {
        c[lock] = vi.fn(() => {
          entry.lock = lock
          return c
        })
      }
      c.executeTakeFirst = vi.fn(async () => row)
      return c
    }
    const db: any = {
      selectFrom: vi.fn((table: string) => {
        if (table === 'board_membership as membership') {
          return chain(table, { object_ref_id: 'ref-1', object_id: taskId })
        }
        if (table === 'task') return chain(table, { id: taskId, status: 'todo', priority: 'low' })
        if (table === 'board_membership') return chain(table, { id: membershipId, version: '7' })
        if (table === 'object_ref') return chain(table, { id: 'ref-1' })
        throw new Error(`Unexpected select from ${table}`)
      }),
    }

    const subject = await new BoardMembershipService({} as never, 'membership').lockMoveSubject(
      db,
      tenantId,
      boardId,
      membershipId
    )

    expect(subject).toEqual({
      membership_id: membershipId,
      version: '7',
      task_id: taskId,
      status: 'todo',
      priority: 'low',
    })
    expect(statements).toEqual([
      { table: 'board_membership as membership', lock: null },
      { table: 'task', lock: 'forNoKeyUpdate' },
      { table: 'board_membership', lock: 'forNoKeyUpdate' },
      { table: 'object_ref', lock: 'forNoKeyUpdate' },
    ])
  })
})
