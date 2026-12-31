/**
 * BRD-M07 `boards.items.move` — CoreEngine registration in all four sites (intent schema, policy
 * matrix, planner, executor) and the executor fence it shares with `boards.views.positions.replace`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { coreIntentSchema } from '../../coreengine/intents/schemas'
import { buildPlanFromIntent } from '../../coreengine/planner/buildPlan'
import { actionPlanSchema } from '../../coreengine/planner/actionSchemas'
import { computePolicyDecision } from '../../coreengine/policy/policyEngine'
import { DEFAULT_POLICY_MATRIX } from '../../coreengine/policy/policyMatrix'
import { executePlan } from '../../coreengine/executor/executePlan'
import type { ResolvedCoreContext } from '../../coreengine/types'
import { boardItemMoveService, type BoardItemMoveResult } from '../../services/BoardItemMoveService'
import { OperationError } from '../../utils/errors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = '33333333-3333-4333-8333-333333333333'
const viewId = '44444444-4444-4444-8444-444444444444'
const membershipId = '55555555-5555-4555-8555-555555555555'
const anchorId = '66666666-6666-4666-8666-666666666666'
const hatId = '77777777-7777-4777-8777-777777777777'

const payload = {
  board_id: boardId,
  view_id: viewId,
  membership_id: membershipId,
  expected_source_group_key: 'status:todo',
  target_group_key: 'status:review',
  before_membership_id: null,
  after_membership_id: anchorId,
  expected_object_version: '9007199254740993',
  expected_order_version: '12',
  idempotency_key: 'move-0000000001',
}

const context: ResolvedCoreContext = {
  tenant_id: tenantId,
  hat_id: hatId,
  actor: { type: 'user', id: userId },
  principal: { type: 'human', id: userId },
}

const moved: BoardItemMoveResult = {
  membership_id: membershipId,
  board_id: boardId,
  view_id: viewId,
  view_kind: 'legacy_manual',
  previous_group_key: 'status:todo',
  group_key: 'status:review',
  position: 2048,
  object_version: '9007199254740994',
  order_version: '13',
  changed: true,
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('boards.items.move registration', () => {
  it('parses, plans one unchanged action, and validates as an executor action', () => {
    const intent = coreIntentSchema.parse({ intent: 'boards.items.move', payload })
    const plan = buildPlanFromIntent(intent)

    expect(plan.actions).toEqual([{ type: 'boards.items.move', payload }])
    expect(actionPlanSchema.parse(plan).actions[0]).toEqual({ type: 'boards.items.move', payload })
  })

  it('shares the instant tier of positions.replace — no extra approval gate', () => {
    expect(DEFAULT_POLICY_MATRIX['boards.items.move']).toBe('instant')
    expect(DEFAULT_POLICY_MATRIX['boards.items.move']).toBe(
      DEFAULT_POLICY_MATRIX['boards.views.positions.replace']
    )
    expect(
      computePolicyDecision(coreIntentSchema.parse({ intent: 'boards.items.move', payload }))
    ).toEqual({ gate: 'instant', reason: 'default:boards.items.move' })
  })

  it.each([
    ['a free column name', { ...payload, column: 'status' }],
    ['a client tenant', { ...payload, tenant_id: tenantId }],
    ['an omitted anchor', (({ before_membership_id: _b, ...rest }) => rest)(payload)],
    ['a non-decimal version', { ...payload, expected_object_version: '1e3' }],
    ['a missing idempotency key', (({ idempotency_key: _k, ...rest }) => rest)(payload)],
    [
      'a missing expected source group',
      (({ expected_source_group_key: _s, ...rest }) => rest)(payload),
    ],
  ])('rejects %s', (_label, candidate) => {
    expect(
      coreIntentSchema.safeParse({ intent: 'boards.items.move', payload: candidate }).success
    ).toBe(false)
  })
})

describe('boards.items.move executor', () => {
  const plan = () => actionPlanSchema.parse({ actions: [{ type: 'boards.items.move', payload }] })

  it('threads the authenticated tenant and human actor into one service call', async () => {
    const move = vi.spyOn(boardItemMoveService, 'move').mockResolvedValue(moved)

    const result = await executePlan({
      context,
      plan: plan(),
      gate: 'instant',
      traceId: 'brd7-move-executor',
      source: 'ui',
    })

    expect(move).toHaveBeenCalledTimes(1)
    expect(move).toHaveBeenCalledWith({
      tenantId,
      actorUserId: userId,
      actorContext: expect.objectContaining({ actorId: userId }),
      boardId,
      viewId,
      membershipId,
      expectedSourceGroupKey: 'status:todo',
      targetGroupKey: 'status:review',
      beforeMembershipId: null,
      afterMembershipId: anchorId,
      expectedObjectVersion: '9007199254740993',
      expectedOrderVersion: '12',
      customCellWriteAuthorized: false,
    })
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(result.data[0]).toEqual({ type: 'boards.items.move.result', ...moved })
    expect(result.system_actions.map((action) => action.type)).toEqual(['board.item_moved'])
  })

  it('counts an unchanged drop as no mutation', async () => {
    vi.spyOn(boardItemMoveService, 'move').mockResolvedValue({ ...moved, changed: false })

    const result = await executePlan({
      context,
      plan: plan(),
      gate: 'instant',
      traceId: 'brd7-move-executor-noop',
      source: 'ui',
    })

    expect(result.execution.mutation_count).toBe(0)
    expect(result.system_actions).toEqual([])
  })

  it('threads a custom cell token and only direct human execution gains cell-write authority', async () => {
    const move = vi.spyOn(boardItemMoveService, 'move').mockResolvedValue(moved)
    const customPayload = { ...payload, expected_cell_token: null }
    const customPlan = actionPlanSchema.parse({
      actions: [{ type: 'boards.items.move', payload: customPayload }],
    })
    await executePlan({
      context,
      plan: customPlan,
      gate: 'instant',
      lane: 'execution',
      traceId: 'brd7-custom-human',
      source: 'ui',
    })
    expect(move).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expectedCellToken: null,
        customCellWriteAuthorized: true,
      })
    )
    await executePlan({
      context,
      plan: customPlan,
      gate: 'instant',
      lane: 'execution',
      traceId: 'brd7-custom-system',
      source: 'system',
    })
    expect(move).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expectedCellToken: null,
        customCellWriteAuthorized: false,
      })
    )
  })

  it('propagates a typed conflict unchanged', async () => {
    vi.spyOn(boardItemMoveService, 'move').mockRejectedValue(
      new OperationError('stale', 'OBJECT_VERSION_CONFLICT', 409)
    )
    await expect(
      executePlan({
        context,
        plan: plan(),
        gate: 'instant',
        traceId: 'brd7-move-executor-conflict',
        source: 'ui',
      })
    ).rejects.toMatchObject({ code: 'OBJECT_VERSION_CONFLICT', statusCode: 409 })
  })

  it.each([
    ['chat', context],
    ['agent', context],
    [
      'ui',
      {
        ...context,
        actor: { type: 'agent' as const, id: userId },
        principal: { type: 'agent' as const, id: userId },
      },
    ],
  ])('keeps the positions.replace fence for %s execution', async (source, deniedContext) => {
    const move = vi.spyOn(boardItemMoveService, 'move')

    await expect(
      executePlan({
        context: deniedContext,
        plan: plan(),
        gate: 'instant',
        traceId: 'brd7-move-executor-denied',
        source: source as 'ui',
      })
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION', statusCode: 403 })
    expect(move).not.toHaveBeenCalled()
  })
})
