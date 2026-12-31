import { afterEach, describe, expect, it, vi } from 'vitest'

// The executor's service imports load the Core config module; unit tests use this inert URL only
// to satisfy eager config validation and never open a database connection.
vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:5432/unused'
})

import { boardService, type TaskBoard } from '../../services/BoardService'
import {
  boardMembershipService,
  type BoardMembershipSummary,
} from '../../services/BoardMembershipService'
import { taskService } from '../../services/TaskService'
import { assetService } from '../../services/AssetService'
import { entityValueService } from '../../services/EntityValueService'
import { OperationError } from '../../utils/errors'
import type { ResolvedCoreContext } from '../types'
import { actionPlanSchema } from '../planner/actionSchemas'
import { executePlan } from './executePlan'

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '1e1e1e1e-1e1e-4e1e-8e1e-1e1e1e1e1e1e'
const boardId = '22222222-2222-4222-8222-222222222222'
const initiativeId = '33333333-3333-4333-8333-333333333333'
const goalId = '44444444-4444-4444-8444-444444444444'
const hatId = '55555555-5555-4555-8555-555555555555'
const userId = '66666666-6666-4666-8666-666666666666'
const taskId = '77777777-7777-4777-8777-777777777777'
const membershipId = '88888888-8888-4888-8888-888888888888'
const objectRefId = '99999999-9999-4999-8999-999999999999'
const viewId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const entityTypeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const recordId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const assetId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const context: ResolvedCoreContext = {
  tenant_id: tenantId,
  hat_id: hatId,
  actor: { type: 'user', id: userId },
  principal: { type: 'human', id: userId },
}

function board(name: string, archivedAt: string | null = null): TaskBoard {
  return {
    id: boardId,
    tenant_id: tenantId,
    name,
    description: `${name} description`,
    inactivity_days: 3,
    owner_type: 'none',
    initiative_id: null,
    initiative_name: null,
    goal_id: null,
    goal_title: null,
    hat_id: hatId,
    task_count: 0,
    archived_at: archivedAt,
    created_at: '2026-07-13T08:00:00.000Z',
    updated_at: '2026-07-13T09:00:00.000Z',
  }
}

function membership(effect: 'include' | 'exclude'): BoardMembershipSummary {
  return {
    id: membershipId,
    board_id: boardId,
    object_ref_id: objectRefId,
    is_active: effect === 'include',
    resolved_effect: effect,
    winning_origin_kind: 'explicit',
    version: '9007199254740993',
    board: { id: boardId, name: 'Membership board', archived_at: null },
    origins: [
      {
        id: membershipId,
        origin_kind: 'explicit',
        effect,
        origin_key: 'explicit',
        board_scope_id: null,
        created_by: userId,
      },
    ],
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Board CoreEngine executor actions', () => {
  it('checks the Board record gate before linking an Asset and carries tenant and actor scope', async () => {
    const readRecord = vi
      .spyOn(entityValueService, 'readBoardRecord')
      .mockResolvedValue({} as never)
    const setLink = vi.spyOn(assetService, 'setBoardRecordAssetLink').mockResolvedValue({
      asset_id: assetId,
      record_id: recordId,
      operation: 'link',
      changed: true,
    })
    const plan = actionPlanSchema.parse({
      actions: [
        {
          type: 'boards.records.assets.set',
          payload: { board_id: boardId, record_id: recordId, asset_id: assetId, operation: 'link' },
        },
      ],
    })

    const result = await executePlan({
      context,
      plan,
      gate: 'instant',
      traceId: 'board-record-asset-link',
      source: 'ui',
      lane: 'execution',
    })

    expect(readRecord).toHaveBeenCalledWith({
      tenantId,
      boardId,
      recordId,
      includeArchived: false,
      includeHistory: false,
      requesterKind: 'human',
    })
    expect(setLink).toHaveBeenCalledWith({
      tenant_id: tenantId,
      actor_id: userId,
      board_id: boardId,
      record_id: recordId,
      asset_id: assetId,
      operation: 'link',
    })
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
  })

  it('does not reach the Asset writer when Board membership denies the record', async () => {
    const denied = new OperationError('Board record not found', 'NOT_FOUND', 404)
    const readRecord = vi
      .spyOn(entityValueService, 'readBoardRecord')
      .mockRejectedValue(denied)
    const setLink = vi.spyOn(assetService, 'setBoardRecordAssetLink').mockResolvedValue({
      asset_id: assetId,
      record_id: recordId,
      operation: 'link',
      changed: true,
    })
    const plan = actionPlanSchema.parse({
      actions: [
        {
          type: 'boards.records.assets.set',
          payload: { board_id: boardId, record_id: recordId, asset_id: assetId, operation: 'link' },
        },
      ],
    })

    await expect(
      executePlan({
        context: { ...context, tenant_id: otherTenantId },
        plan,
        gate: 'instant',
        traceId: 'board-record-asset-foreign-tenant',
        source: 'ui',
        lane: 'execution',
      })
    ).rejects.toBe(denied)
    expect(readRecord).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: otherTenantId, boardId, recordId })
    )
    expect(setLink).not.toHaveBeenCalled()
  })

  it('creates a custom-record comment only after the active Board membership gate', async () => {
    const comment = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', record_id: recordId }
    const readRecord = vi
      .spyOn(entityValueService, 'readBoardRecord')
      .mockResolvedValue({} as never)
    const createComment = vi
      .spyOn(taskService, 'createBoardRecordComment')
      .mockResolvedValue(comment as never)
    const plan = actionPlanSchema.parse({
      actions: [
        {
          type: 'boards.records.comments.create',
          payload: {
            board_id: boardId,
            record_id: recordId,
            body: 'Please review',
            parent_comment_id: null,
            mentions: [{ user_profile_id: userId, agent_id: null }],
          },
        },
      ],
    })

    const result = await executePlan({
      context,
      plan,
      gate: 'instant',
      traceId: 'board-record-comment-create',
      source: 'ui',
      lane: 'execution',
    })

    expect(readRecord).toHaveBeenCalledWith({
      tenantId,
      boardId,
      recordId,
      includeArchived: false,
      includeHistory: false,
      requesterKind: 'human',
    })
    expect(createComment).toHaveBeenCalledWith({
      recordId,
      tenantId,
      userId,
      parentCommentId: null,
      body: 'Please review',
      mentions: [{ userProfileId: userId, agentId: null }],
    })
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
  })

  it('does not reach the custom-record comment writer when Board membership denies the record', async () => {
    const denied = new OperationError('Board record not found', 'NOT_FOUND', 404)
    const readRecord = vi
      .spyOn(entityValueService, 'readBoardRecord')
      .mockRejectedValue(denied)
    const createComment = vi
      .spyOn(taskService, 'createBoardRecordComment')
      .mockResolvedValue({} as never)
    const plan = actionPlanSchema.parse({
      actions: [
        {
          type: 'boards.records.comments.create',
          payload: {
            board_id: boardId,
            record_id: recordId,
            body: 'Please review',
          },
        },
      ],
    })

    await expect(
      executePlan({
        context: { ...context, tenant_id: otherTenantId },
        plan,
        gate: 'instant',
        traceId: 'board-record-comment-foreign-tenant',
        source: 'ui',
        lane: 'execution',
      })
    ).rejects.toBe(denied)
    expect(readRecord).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: otherTenantId, boardId, recordId })
    )
    expect(createComment).not.toHaveBeenCalled()
  })

  it('threads the authenticated tenant through Task status moves', async () => {
    const movedTask = { id: taskId, title: 'Tenant-scoped Task' } as any
    const moveTask = vi.spyOn(taskService, 'moveTask').mockResolvedValue(movedTask)
    const expectedUpdatedAt = '2026-07-13T10:00:00.000Z'
    const plan = actionPlanSchema.parse({
      actions: [
        {
          type: 'task.move_status',
          payload: {
            task_ids: [taskId],
            status: 'done',
            expected_updated_at: expectedUpdatedAt,
          },
        },
      ],
    })

    const result = await executePlan({
      context,
      plan,
      gate: 'instant',
      traceId: 'task-move-tenant-test',
      source: 'ui',
    })

    expect(moveTask).toHaveBeenCalledWith(
      taskId,
      'done',
      expect.objectContaining({ tenantId, actorId: userId }),
      tenantId,
      { expectedUpdatedAt }
    )
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
  })

  it('maps every Board action to BoardService and reports all executed mutations', async () => {
    const created = board('Created board')
    const updated = board('Updated board')
    const archived = board('Archived board', '2026-07-13T10:00:00.000Z')
    const scopesReplaced = board('Scoped board')

    const create = vi.spyOn(boardService, 'create').mockResolvedValue(created)
    const update = vi.spyOn(boardService, 'update').mockResolvedValue(updated)
    const archive = vi.spyOn(boardService, 'archive').mockResolvedValue(archived)
    const replaceScopes = vi.spyOn(boardService, 'replaceScopes').mockResolvedValue([])
    const get = vi.spyOn(boardService, 'get').mockResolvedValue(scopesReplaced)

    const plan = actionPlanSchema.parse({
      actions: [
        {
          type: 'boards.create',
          payload: {
            name: 'Created board',
            description: 'Create description',
            primary_entity_type_id: entityTypeId,
            scopes: [
              {
                scope_type: 'initiative',
                scope_object_id: initiativeId,
                mode: 'include',
                include_descendants: true,
                is_default_creation_context: true,
                sort_order: 2,
              },
            ],
          },
        },
        {
          type: 'boards.update',
          payload: {
            board_id: boardId,
            name: 'Updated board',
            description: null,
            default_scope: {
              scope_type: 'goal',
              scope_object_id: goalId,
              mode: 'include',
              include_descendants: false,
              is_default_creation_context: true,
              sort_order: 0,
            },
          },
        },
        {
          type: 'boards.archive',
          payload: { board_id: boardId },
        },
        {
          type: 'boards.scopes.replace',
          payload: {
            board_id: boardId,
            scopes: [
              {
                scope_type: 'initiative',
                scope_object_id: initiativeId,
                mode: 'include',
                include_descendants: true,
                is_default_creation_context: false,
                sort_order: 4,
              },
              {
                scope_type: 'goal',
                scope_object_id: goalId,
                mode: 'include',
                include_descendants: false,
                is_default_creation_context: true,
                sort_order: 5,
              },
            ],
          },
        },
      ],
    })

    const result = await executePlan({
      context,
      plan,
      gate: 'instant',
      traceId: 'board-executor-test',
      source: 'ui',
    })

    expect(create).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenNthCalledWith(1, {
      tenantId,
      name: 'Created board',
      description: 'Create description',
      primaryEntityTypeId: entityTypeId,
      scopes: [
        {
          scopeType: 'initiative',
          scopeObjectId: initiativeId,
          mode: 'include',
          includeDescendants: true,
          isDefaultCreationContext: true,
          sortOrder: 2,
        },
      ],
    })
    expect(update).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenNthCalledWith(1, boardId, tenantId, {
      name: 'Updated board',
      description: null,
      defaultScope: {
        scopeType: 'goal',
        scopeObjectId: goalId,
        mode: 'include',
        includeDescendants: false,
        isDefaultCreationContext: true,
        sortOrder: 0,
      },
    })
    expect(archive).toHaveBeenCalledTimes(1)
    expect(archive).toHaveBeenNthCalledWith(1, boardId, tenantId)
    expect(replaceScopes).toHaveBeenCalledTimes(1)
    expect(replaceScopes).toHaveBeenNthCalledWith(1, boardId, tenantId, [
      {
        scopeType: 'initiative',
        scopeObjectId: initiativeId,
        mode: 'include',
        includeDescendants: true,
        isDefaultCreationContext: false,
        sortOrder: 4,
      },
      {
        scopeType: 'goal',
        scopeObjectId: goalId,
        mode: 'include',
        includeDescendants: false,
        isDefaultCreationContext: true,
        sortOrder: 5,
      },
    ])
    expect(get).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenNthCalledWith(1, boardId, tenantId)

    expect(result.execution).toEqual({ status: 'executed', mutation_count: 4 })
    expect(result.data).toEqual([
      { type: 'boards.create.result', board: created },
      { type: 'boards.update.result', board: updated },
      { type: 'boards.archive.result', board: archived },
      { type: 'boards.scopes.replace.result', board: scopesReplaced },
    ])
    expect(result.links).toEqual([
      { type: 'board', id: boardId, url: `/boards/${boardId}` },
      { type: 'board', id: boardId, url: `/boards/${boardId}` },
      { type: 'board', id: boardId, url: `/boards/${boardId}` },
      { type: 'board', id: boardId, url: `/boards/${boardId}` },
    ])
    expect(result.system_actions.map((action) => action.type)).toEqual([
      'board.created',
      'board.updated',
      'board.archived',
      'board.scopes_replaced',
    ])
  })

  it('executes governed include, exclude, clear, and optimistic position actions for UI users', async () => {
    const setExplicit = vi
      .spyOn(boardMembershipService, 'setExplicit')
      .mockResolvedValueOnce({ membership: membership('include'), changed: true })
      .mockResolvedValueOnce({ membership: membership('exclude'), changed: true })
    const clearExplicit = vi.spyOn(boardMembershipService, 'clearExplicit').mockResolvedValue({
      membership: null,
      changed: true,
    })
    const replaceViewPositions = vi
      .spyOn(boardMembershipService, 'replaceViewPositions')
      .mockResolvedValue({
        changed: true,
        result: {
          items: [
            {
              membership_id: membershipId,
              group_key: 'status:todo',
              position: 1024,
              version: '9007199254740994',
            },
          ],
          order_version: '9007199254740994',
        },
      })

    const plan = actionPlanSchema.parse({
      actions: [
        {
          type: 'boards.memberships.explicit.set',
          payload: { task_id: taskId, board_id: boardId, effect: 'include' },
        },
        {
          type: 'boards.memberships.explicit.set',
          payload: { task_id: taskId, board_id: boardId, effect: 'exclude' },
        },
        {
          type: 'boards.memberships.explicit.clear',
          payload: { task_id: taskId, board_id: boardId },
        },
        {
          type: 'boards.views.positions.replace',
          payload: {
            board_id: boardId,
            view_id: viewId,
            group_key: 'status:todo',
            membership_ids: [membershipId],
            expected_order_version: '9007199254740993',
          },
        },
      ],
    })

    const result = await executePlan({
      context,
      plan,
      gate: 'instant',
      traceId: 'board-membership-executor-test',
      source: 'ui',
    })

    expect(setExplicit).toHaveBeenNthCalledWith(1, tenantId, taskId, boardId, userId, 'include')
    expect(setExplicit).toHaveBeenNthCalledWith(2, tenantId, taskId, boardId, userId, 'exclude')
    expect(clearExplicit).toHaveBeenCalledWith(tenantId, taskId, boardId)
    expect(replaceViewPositions).toHaveBeenCalledWith({
      tenantId,
      boardId,
      viewId,
      groupKey: 'status:todo',
      membershipIds: [membershipId],
      expectedOrderVersion: '9007199254740993',
    })
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 4 })
    expect((result.data[0] as any).membership.version).toBe('9007199254740993')
    expect((result.data[3] as any).order_version).toBe('9007199254740994')
    expect(result.system_actions.map((action) => action.type)).toEqual([
      'board.membership_added',
      'board.membership_excluded',
      'board.membership_removed',
      'board.positions_replaced',
    ])
  })

  it.each([
    ['chat', context],
    [
      'ui',
      {
        ...context,
        actor: { type: 'agent' as const, id: userId },
        principal: { type: 'agent' as const, id: userId },
      },
    ],
  ])('denies Board membership writes from %s/agent execution', async (source, deniedContext) => {
    const setExplicit = vi.spyOn(boardMembershipService, 'setExplicit')
    const plan = actionPlanSchema.parse({
      actions: [
        {
          type: 'boards.memberships.explicit.set',
          payload: { task_id: taskId, board_id: boardId, effect: 'include' },
        },
      ],
    })

    await expect(
      executePlan({
        context: deniedContext,
        plan,
        gate: 'instant',
        traceId: 'board-membership-denied-test',
        source,
      })
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION', statusCode: 403 })
    expect(setExplicit).not.toHaveBeenCalled()
  })
})
