import { describe, expect, it } from 'vitest'

import { coreIntentSchema } from './intents/schemas'
import { buildPlanFromIntent } from './planner/buildPlan'
import { DEFAULT_POLICY_MATRIX } from './policy/policyMatrix'

const boardId = '11111111-1111-4111-8111-111111111111'
const initiativeId = '22222222-2222-4222-8222-222222222222'
const initiativeBId = '33333333-3333-4333-8333-333333333333'
const goalId = '44444444-4444-4444-8444-444444444444'
const entityTypeId = '55555555-5555-4555-8555-555555555555'
const recordId = '66666666-6666-4666-8666-666666666666'
const assetId = '77777777-7777-4777-8777-777777777777'

describe('Board CoreEngine intents', () => {
  it('normalizes a bounded BRD1 scope and builds one canonical action', () => {
    const intent = coreIntentSchema.parse({
      intent: 'boards.create',
      payload: {
        name: 'Roadmap',
        primary_entity_type_id: entityTypeId,
        scopes: [
          {
            scope_type: 'initiative',
            scope_object_id: initiativeId,
            is_default_creation_context: true,
          },
          { scope_type: 'initiative', scope_object_id: initiativeBId },
          { scope_type: 'goal', scope_object_id: goalId },
        ],
      },
    })
    if (intent.intent !== 'boards.create') throw new Error('Expected boards.create intent')

    expect(intent.payload.scopes?.[0]).toMatchObject({
      mode: 'include',
      include_descendants: false,
      is_default_creation_context: true,
    })
    expect(intent.payload.scopes?.map((scope) => scope.sort_order)).toEqual([
      undefined,
      undefined,
      undefined,
    ])
    const plan = buildPlanFromIntent(intent)
    expect(plan.actions).toHaveLength(1)
    const action = plan.actions[0]
    expect(action).toMatchObject({ type: 'boards.create' })
    if (action.type !== 'boards.create') throw new Error('Expected boards.create action')
    expect(action.payload.scopes?.map((scope) => scope.sort_order)).toEqual([0, 1, 2])
    expect(action.payload.primary_entity_type_id).toBe(entityTypeId)
  })

  it('accepts BRD2 exclusion scopes while failing closed on unsupported scope types', () => {
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.scopes.replace',
        payload: {
          board_id: boardId,
          scopes: [{ scope_type: 'project', scope_object_id: initiativeId }],
        },
      }).success
    ).toBe(false)

    const exclusion = coreIntentSchema.parse({
      intent: 'boards.scopes.replace',
      payload: {
        board_id: boardId,
        scopes: [{ scope_type: 'initiative', scope_object_id: initiativeId, mode: 'exclude' }],
      },
    })
    if (exclusion.intent !== 'boards.scopes.replace') {
      throw new Error('Expected boards.scopes.replace intent')
    }
    expect(exclusion.payload.scopes[0]).toMatchObject({
      scope_type: 'initiative',
      scope_object_id: initiativeId,
      mode: 'exclude',
      is_default_creation_context: false,
    })
  })

  it('normalizes PATCH default_scope as an explicit default even when the marker is omitted', () => {
    const intent = coreIntentSchema.parse({
      intent: 'boards.update',
      payload: {
        board_id: boardId,
        default_scope: {
          scope_type: 'initiative',
          scope_object_id: initiativeId,
        },
      },
    })
    if (intent.intent !== 'boards.update') throw new Error('Expected boards.update intent')

    expect(intent.payload.default_scope).toMatchObject({
      mode: 'include',
      include_descendants: false,
      is_default_creation_context: true,
      sort_order: 0,
    })
    expect(buildPlanFromIntent(intent)).toEqual({
      actions: [{ type: 'boards.update', payload: intent.payload }],
    })
  })

  it('registers Board record Asset links as one governed instant action', () => {
    const intent = coreIntentSchema.parse({
      intent: 'boards.records.assets.set',
      payload: {
        board_id: boardId,
        record_id: recordId,
        asset_id: assetId,
        operation: 'link',
      },
    })
    expect(buildPlanFromIntent(intent)).toEqual({
      actions: [
        {
          type: 'boards.records.assets.set',
          payload: { board_id: boardId, record_id: recordId, asset_id: assetId, operation: 'link' },
        },
      ],
    })
    expect(DEFAULT_POLICY_MATRIX['boards.records.assets.set']).toBe('instant')
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.records.assets.set',
        payload: {
          board_id: boardId,
          record_id: recordId,
          asset_id: assetId,
          operation: 'link',
          tenant_id: initiativeId,
        },
      }).success
    ).toBe(false)
  })

  it('registers custom-record comments with exactly one tenant-local mention target', () => {
    const intent = coreIntentSchema.parse({
      intent: 'boards.records.comments.create',
      payload: {
        board_id: boardId,
        record_id: recordId,
        body: 'Please review this',
        parent_comment_id: null,
        mentions: [{ user_profile_id: boardId, agent_id: null }],
      },
    })
    expect(buildPlanFromIntent(intent)).toEqual({
      actions: [
        {
          type: 'boards.records.comments.create',
          payload: {
            board_id: boardId,
            record_id: recordId,
            body: 'Please review this',
            parent_comment_id: null,
            mentions: [{ user_profile_id: boardId, agent_id: null }],
          },
        },
      ],
    })
    expect(DEFAULT_POLICY_MATRIX['boards.records.comments.create']).toBe('instant')
    for (const mentions of [
      [{ user_profile_id: boardId, agent_id: recordId }],
      [{ user_profile_id: null, agent_id: null }],
    ]) {
      expect(
        coreIntentSchema.safeParse({
          intent: 'boards.records.comments.create',
          payload: { board_id: boardId, record_id: recordId, body: 'Note', mentions },
        }).success
      ).toBe(false)
    }
  })

  it('rejects unknown properties and registers every Board mutation as governed instant work', () => {
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.archive',
        payload: { board_id: boardId, tenant_id: initiativeId },
      }).success
    ).toBe(false)

    expect(DEFAULT_POLICY_MATRIX).toMatchObject({
      'boards.create': 'instant',
      'boards.update': 'instant',
      'boards.archive': 'instant',
      'boards.scopes.replace': 'instant',
    })
  })
})
