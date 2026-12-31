import type { WikiItem } from '@sara/contracts'
import { describe, expect, it, vi } from 'vitest'

import {
  ObjectWikiItemActionError,
  ObjectWikiItemActionRequestSchema,
  wikiRevisionIdFor,
} from './ObjectWikiItemActionContracts'
import {
  ObjectWikiItemActionService,
  type ObjectWikiGovernedActionPort,
  type ObjectWikiItemActionServiceDependencies,
} from './ObjectWikiItemActionService'
import { computeObjectWikiHeadKeyHash } from './ObjectWikiProjectionContracts'
import type { ObjectWikiPersistedContent } from './ObjectWikiProjectionContracts'
import type { ObjectWikiStoredProjection } from './ObjectWikiProjectionPersistence'
import type { InitialObjectWikiRevisionRequest } from './ObjectWikiRevisionContracts'

/**
 * The item-action write path with every boundary faked: what the fence lets through, what it
 * refuses, what reaches AU7, and what the change report says afterwards. Nothing here touches a
 * database -- `object_wiki_revision` grants nothing to `sara_app` yet, so an integration proof of
 * this path is not available on this host and is named as a gap rather than simulated.
 */
type GovernedActionCall = Parameters<ObjectWikiGovernedActionPort['execute']>[0]

const TENANT = '10000000-0000-4000-8000-000000000001'
const USER = '10000000-0000-4000-8000-000000000002'
const OBJECT_ID = '40000000-0000-4000-8000-000000000001'
const OBJECT_REF_ID = '50000000-0000-4000-8000-000000000001'
const PROJECTION_ID = '60000000-0000-4000-8000-000000000001'
const UNIT_ID = '70000000-0000-4000-8000-000000000001'
const HEAD_HASH = 'ab'.repeat(32)
const UNIT_SET_HASH = 'cd'.repeat(32)
const ITEM_KEY = 'wi_0123456789abcdef01234567'

function item(overrides: Partial<WikiItem> = {}): WikiItem {
  return {
    item_key: ITEM_KEY,
    section: 'current',
    statement: 'Nora leads the Northstar rollout.',
    rendering: 'llm',
    unit_ids: [UNIT_ID],
    unit_heads: [{ unit_id: UNIT_ID, head_key_hash: HEAD_HASH, head_version: 4 }],
    support_state: 'supported',
    confirmation_state: 'unreviewed',
    contested: false,
    observed_at: '2026-08-29T10:00:00.000Z',
    valid_from: null,
    valid_until: null,
    limitations: [],
    sources: [],
    last_revision_id: null,
    ...overrides,
  }
}

function content(wikiItem: WikiItem = item()): ObjectWikiPersistedContent {
  return {
    schema: 'object_wiki.contact.v1',
    record_type: 'object_wiki',
    subject: {
      object_type: 'contact',
      object_id: OBJECT_ID,
      object_ref_id: OBJECT_REF_ID,
      display_name: 'Nora Sonntag',
    },
    language: 'en',
    summary: null,
    sections: [{ key: 'current', items: [wikiItem] }],
    coverage: { unit_count: 1, source_count: 0, contested_count: 0, omitted: [], complete: true },
    limitations: [],
    generation: {
      state: 'current',
      reason: null,
      generated_at: '2026-08-29T10:00:00.000Z',
      fingerprint: 'ff'.repeat(32),
      prompt_version: 'object-wiki-generation.v1',
      renderer_version: 'object-wiki-renderer.v1',
      model: null,
      llm_items_accepted: 1,
      llm_items_dropped: {},
      deterministic_items: 0,
    },
  }
}

function stored(overrides: Partial<ObjectWikiStoredProjection> = {}): ObjectWikiStoredProjection {
  return {
    projection_id: PROJECTION_ID,
    head_version: 3,
    unit_set_hash: UNIT_SET_HASH,
    selection_revision: '1',
    fingerprint: 'ff'.repeat(32),
    generated_at: '2026-08-29T10:00:00.000Z',
    writer_decision_id: '80000000-0000-4000-8000-000000000001',
    content: content(),
    // An item action fences on the head, so it only ever sees an exposed record.
    exposed: true,
    ...overrides,
  }
}

function request(overrides: Record<string, unknown> = {}) {
  return ObjectWikiItemActionRequestSchema.parse({
    request_id: 'wiki-request-1',
    action: 'confirm',
    unit_id: UNIT_ID,
    expected: {
      projection_id: PROJECTION_ID,
      head_version: 3,
      unit_set_hash: UNIT_SET_HASH,
      unit_head: { head_key_hash: HEAD_HASH, head_version: 4 },
    },
    ...overrides,
  })
}

// The harness type is inferred rather than declared: the fakes carry their own call signatures,
// and a hand-written `Mock<any[], unknown>` would erase exactly the argument types the assertions
// below read.
function harness(
  overrides: Partial<ObjectWikiItemActionServiceDependencies> = {},
  projection: ObjectWikiStoredProjection | null = stored()
) {
  const persistInitial = vi.fn(
    async (_authority: unknown, revisionRequest: InitialObjectWikiRevisionRequest) => ({
      revision: revisionRequest as never,
      exactRetry: false,
    })
  )
  const settle = vi.fn(async () => undefined)
  const execute = vi.fn(async (_input: GovernedActionCall) => ({
    actionId: '90000000-0000-4000-8000-000000000001',
    operationId: '90000000-0000-4000-8000-000000000002',
    semantic: {
      status: 'unit_confirm',
      staleReadsBlocked: false,
      details: { confirmationState: 'user_confirmed', exposureState: 'active' },
    },
    exactRetry: false,
  }))
  const enqueueRegeneration = vi.fn(async () => undefined)
  const deps: ObjectWikiItemActionServiceDependencies = {
    subjects: {
      resolve: async () => ({
        object_type: 'contact',
        object_id: OBJECT_ID,
        object_ref_id: OBJECT_REF_ID,
        display_name: 'Nora Sonntag',
      }),
    },
    rollout: {
      getEffectiveRollout: async () => ({
        enabled: true,
        stage: 'default',
        state: 'decision_applied',
        reason: null,
      }),
    },
    projections: { readCurrent: async () => projection },
    fences: {
      readUnitFence: async () => ({ labelKey: 'contact.role', policyRevision: '11'.repeat(32) }),
    },
    governedActions: { execute } as never,
    revisions: {
      persistInitial,
      settle,
      listRevisions: async () => [],
      findRevision: async () => null,
    } as never,
    regeneration: { enqueueRegeneration },
    ...overrides,
  }
  return {
    service: new ObjectWikiItemActionService(deps),
    deps,
    persistInitial,
    settle,
    execute,
    enqueueRegeneration,
  }
}

async function failure(promise: Promise<unknown>): Promise<ObjectWikiItemActionError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof ObjectWikiItemActionError) return error
    throw error
  }
  throw new Error('expected the action to fail')
}

const action = {
  tenantId: TENANT,
  userId: USER,
  objectType: 'contact' as const,
  objectId: OBJECT_ID,
  language: 'en' as const,
  itemKey: ITEM_KEY,
}

/**
 * A `historical_event` unit has no `atomic_unit_head` by construction, so the
 * renderer publishes no `unit_heads` entry for it and AU7 has nothing to fence on
 * (AtomicUnitGovernedSemanticAdapter.ts:198 throws for an empty `expectedHeadVersions`). The
 * action must refuse with the real reason instead of a generic staleness the user cannot resolve
 * by reloading, and must never reach AU7 or write a revision.
 */
describe('object wiki item actions on a head-less historical unit', () => {
  it('refuses with the missing-capability reason and touches nothing', async () => {
    const test = harness({}, stored({ content: { ...content(item({ unit_heads: [] })) } }))

    const error = await failure(test.service.submit({ ...action, request: request() }))

    expect(error.code).toBe('WIKI_STALE_HEAD')
    expect(error.statusCode).toBe(409)
    expect(error.message).toContain('HISTORICAL_UNIT_NOT_ACTIONABLE')
    expect(error.message).toContain('append-only historical event')
    expect(error.current).toEqual({ projection_id: PROJECTION_ID, head_version: 3 })
    expect(test.execute).not.toHaveBeenCalled()
    expect(test.persistInitial).not.toHaveBeenCalled()
    expect(test.enqueueRegeneration).not.toHaveBeenCalled()
  })

  it('refuses Withdraw and Correct for the same reason, not only Confirm', async () => {
    for (const request_ of [
      request({ action: 'withdraw' }),
      request({ action: 'correct', correction_text: 'It was Tuesday.' }),
    ]) {
      const test = harness({}, stored({ content: { ...content(item({ unit_heads: [] })) } }))
      const error = await failure(test.service.submit({ ...action, request: request_ }))
      expect(error.message).toContain('HISTORICAL_UNIT_NOT_ACTIONABLE')
      expect(test.execute).not.toHaveBeenCalled()
    }
  })
})

describe('object wiki item actions', () => {
  it('confirms an item: one revision, one governed action, one applied settlement, one enqueued regeneration', async () => {
    const test = harness()

    const report = await test.service.submit({ ...action, request: request() })

    expect(report.action).toBe('confirm')
    expect(report.unit_id).toBe(UNIT_ID)
    expect(report.before).toMatchObject({
      confirmation_state: 'unreviewed',
      exposure_state: 'active',
      head_version: 4,
    })
    expect(report.after).toMatchObject({
      confirmation_state: 'user_confirmed',
      exposure_state: 'active',
      head_version: 5,
      superseding_unit_id: null,
    })
    expect(report.projection_regeneration).toBe('queued_in_background')
    expect(report.exact_retry).toBe(false)

    const persisted = test.persistInitial.mock.calls[0]?.[1]
    expect(persisted).toMatchObject({
      clientRevisionId: 'wiki-request-1',
      baseProjectionId: PROJECTION_ID,
      baseHeadVersion: '3',
      baseUnitSetHash: UNIT_SET_HASH,
      contentSensitivity: 'internal',
      operationKind: 'semantic_item',
      editMode: 'structured',
      itemKey: ITEM_KEY,
      atomicUnitId: UNIT_ID,
    })
    expect(persisted.submitted.markdown).toBeNull()

    expect(test.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'confirm',
        targetKind: 'unit',
        targetId: UNIT_ID,
        requestId: 'wiki-request-1',
        reasonCode: 'USER_CONFIRM',
        expectedPolicyRevision: '11'.repeat(32),
        expectedHeadVersions: { [HEAD_HASH]: 4 },
        canonicalUpdate: null,
        proposedScope: null,
        scope: expect.objectContaining({
          consumerId: 'object-wiki',
          objectFamily: 'contact',
          profileId: 'object_wiki.v1',
          labelKey: 'contact.role',
          sourceClass: 'current-policy-visible-lineage',
          capabilityId: 'semantics.wiki.edit',
          capabilityVersion: '1.0.0',
        }),
      })
    )
    expect(test.settle).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'applied', sensitivity: 'internal', errorCode: null })
    )
    expect(test.enqueueRegeneration).toHaveBeenCalledTimes(1)
  })

  it('reads the projection under the exact head key the page was generated for', async () => {
    const readCurrent = vi.fn(async () => stored())
    const test = harness({ projections: { readCurrent } })

    await test.service.submit({ ...action, request: request() })

    expect(readCurrent).toHaveBeenCalledWith({
      tenantId: TENANT,
      headKeyHash: computeObjectWikiHeadKeyHash({
        tenantId: TENANT,
        workspaceKey: '00000000-0000-0000-0000-000000000000',
        objectRefId: OBJECT_REF_ID,
        language: 'en',
      }),
    })
  })

  /**
   * The A/B of the optimistic fence: the same request against the head it was made on succeeds,
   * and against a head that has moved by one it is a 409 that names the current head. Nothing
   * reaches AU7 in the B case, so a stale click can never mutate a unit.
   */
  it('accepts the fenced head and refuses the moved one with the current head', async () => {
    const fresh = harness()
    await expect(fresh.service.submit({ ...action, request: request() })).resolves.toBeTruthy()

    const moved = harness({}, stored({ head_version: 4 }))
    const error = await failure(moved.service.submit({ ...action, request: request() }))

    expect(error.code).toBe('WIKI_STALE_HEAD')
    expect(error.statusCode).toBe(409)
    expect(error.current).toEqual({ projection_id: PROJECTION_ID, head_version: 4 })
    expect(moved.execute).not.toHaveBeenCalled()
    expect(moved.persistInitial).not.toHaveBeenCalled()
  })

  it('refuses a fence whose unit set or projection id no longer matches', async () => {
    const otherUnits = harness({}, stored({ unit_set_hash: 'ee'.repeat(32) }))
    expect((await failure(otherUnits.service.submit({ ...action, request: request() }))).code).toBe(
      'WIKI_STALE_HEAD'
    )

    const otherProjection = harness(
      {},
      stored({ projection_id: '60000000-0000-4000-8000-000000000009' })
    )
    expect(
      (await failure(otherProjection.service.submit({ ...action, request: request() }))).code
    ).toBe('WIKI_STALE_HEAD')
  })

  it('refuses a unit head the page does not expose for that unit', async () => {
    const test = harness()
    const error = await failure(
      test.service.submit({
        ...action,
        request: request({
          expected: {
            projection_id: PROJECTION_ID,
            head_version: 3,
            unit_set_hash: UNIT_SET_HASH,
            unit_head: { head_key_hash: HEAD_HASH, head_version: 9 },
          },
        }),
      })
    )
    expect(error.code).toBe('WIKI_STALE_HEAD')
    expect(test.execute).not.toHaveBeenCalled()
  })

  /**
   * SQLSTATE 23514 is `object_wiki_revision_guard_v1` re-checking the base-projection fence at
   * INSERT. It is the second half of the same optimistic concurrency, and it has to reach the user
   * as the same reloadable conflict, not as a 500.
   */
  it('turns the database guard 23514 into a 409 conflict carrying the current head', async () => {
    const persistInitial = vi.fn(async () => {
      throw Object.assign(new Error('Wiki revision base projection fence does not match'), {
        code: '23514',
      })
    })
    const test = harness({
      revisions: {
        persistInitial,
        settle: vi.fn(),
        listRevisions: vi.fn(),
        findRevision: vi.fn(),
      } as never,
    })

    const error = await failure(test.service.submit({ ...action, request: request() }))

    expect(error.code).toBe('WIKI_STALE_HEAD')
    expect(error.statusCode).toBe(409)
    expect(error.current).toEqual({ projection_id: PROJECTION_ID, head_version: 3 })
    expect(test.execute).not.toHaveBeenCalled()
  })

  it('reports a reused request id with different content as an idempotency conflict', async () => {
    const persistInitial = vi.fn(async () => {
      throw Object.assign(new Error('conflict'), { code: 'WIKI_REVISION_IDEMPOTENCY_CONFLICT' })
    })
    const test = harness({
      revisions: {
        persistInitial,
        settle: vi.fn(),
        listRevisions: vi.fn(),
        findRevision: vi.fn(),
      } as never,
    })

    expect((await failure(test.service.submit({ ...action, request: request() }))).code).toBe(
      'AU7_IDEMPOTENCY_CONFLICT'
    )
  })

  it('derives the same revision id for the same request id and a different one otherwise', () => {
    expect(wikiRevisionIdFor(TENANT, 'wiki-request-1')).toBe(
      wikiRevisionIdFor(TENANT, 'wiki-request-1')
    )
    expect(wikiRevisionIdFor(TENANT, 'wiki-request-1')).not.toBe(
      wikiRevisionIdFor(TENANT, 'wiki-request-2')
    )
    expect(wikiRevisionIdFor(TENANT, 'wiki-request-1')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/
    )
  })

  it('stores a correction verbatim, seals it, and marks the head contested', async () => {
    const execute = vi.fn(async (_input: GovernedActionCall) => ({
      actionId: '90000000-0000-4000-8000-000000000001',
      operationId: '90000000-0000-4000-8000-000000000002',
      semantic: {
        status: 'correction_candidate_pending_review',
        staleReadsBlocked: true,
        details: { exposureState: 'contested', lifecyclePending: true },
      },
      exactRetry: false,
    }))
    const test = harness({ governedActions: { execute } as never })

    const report = await test.service.submit({
      ...action,
      request: request({ action: 'correct', correction_text: '  She left the rollout in July.  ' }),
    })

    const persisted = test.persistInitial.mock.calls[0]?.[1]
    expect(persisted.contentSensitivity).toBe('restricted')
    expect(persisted.submitted.markdown).toBe('  She left the rollout in July.  ')
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      action: 'correct',
      reasonCode: 'USER_CORRECT',
      correctionText: '  She left the rollout in July.  ',
    })
    expect(report.after.exposure_state).toBe('contested')
    expect(report.after.superseding_unit_id).toBeNull()
    expect(test.settle).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'applied', sensitivity: 'restricted' })
    )
  })

  it('maps Withdraw to retract, never to forget, and leaves the assessment states alone', async () => {
    const execute = vi.fn(async (_input: GovernedActionCall) => ({
      actionId: '90000000-0000-4000-8000-000000000001',
      operationId: '90000000-0000-4000-8000-000000000002',
      semantic: {
        status: 'unit_retract',
        staleReadsBlocked: true,
        details: { exposureState: 'inactive', nextState: 'invalidated' },
      },
      exactRetry: false,
    }))
    const test = harness({ governedActions: { execute } as never })

    const report = await test.service.submit({
      ...action,
      request: request({ action: 'withdraw' }),
    })

    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      action: 'retract',
      reasonCode: 'USER_WITHDRAW',
    })
    expect(report.action).toBe('withdraw')
    expect(report.after).toMatchObject({
      exposure_state: 'inactive',
      confirmation_state: 'unreviewed',
      support_state: 'supported',
      head_version: 5,
    })
  })

  it('rejects a request whose shape the wire contract forbids', () => {
    expect(() => request({ action: 'correct' })).toThrow()
    expect(() => request({ correction_text: 'not allowed on confirm' })).toThrow()
    expect(() => request({ reason_code: 'lower case' })).toThrow()
  })

  it('refuses an action on a unit the item does not cite', async () => {
    const test = harness()
    const error = await failure(
      test.service.submit({
        ...action,
        request: request({ unit_id: '70000000-0000-4000-8000-000000000009' }),
      })
    )
    expect(error.code).toBe('INVALID_REQUEST')
    expect(error.statusCode).toBe(400)
  })

  it('refuses an item key this page does not carry', async () => {
    const test = harness()
    const error = await failure(
      test.service.submit({ ...action, itemKey: 'wi_ffffffffffffffffffffffff', request: request() })
    )
    expect(error.code).toBe('INVALID_REQUEST')
    expect(error.statusCode).toBe(404)
  })

  it('fails closed when the edit capability has no applied decision, and says which state it is in', async () => {
    const missing = harness({
      rollout: {
        getEffectiveRollout: async () => ({
          enabled: false,
          stage: 'disabled',
          state: 'decision_missing',
          reason: 'no decision row',
        }),
      },
    })
    const missingError = await failure(missing.service.submit({ ...action, request: request() }))
    expect(missingError.code).toBe('AU7_DECISION_MISSING')
    expect(missingError.statusCode).toBe(403)
    expect(missingError.message).toContain('decision_missing')
    expect(missingError.message).toContain('no decision row')

    const disabled = harness({
      rollout: {
        getEffectiveRollout: async () => ({
          enabled: false,
          stage: 'default',
          state: 'emergency_disabled',
          reason: 'operator switch',
        }),
      },
    })
    const disabledError = await failure(disabled.service.submit({ ...action, request: request() }))
    expect(disabledError.code).toBe('WIKI_ACTIONS_DISABLED')
    expect(disabledError.statusCode).toBe(403)
    expect(disabled.persistInitial).not.toHaveBeenCalled()
  })

  it('settles the revision as conflicted and reports 409 when AU7 blocks a stale precondition', async () => {
    const execute = vi.fn(async () => {
      throw Object.assign(new Error('The governed action used a stale precondition.'), {
        code: 'AU7_STALE_PRECONDITION',
      })
    })
    const test = harness({ governedActions: { execute } as never })

    const error = await failure(test.service.submit({ ...action, request: request() }))

    expect(error.code).toBe('AU7_STALE_PRECONDITION')
    expect(error.statusCode).toBe(409)
    expect(error.current).toEqual({ projection_id: PROJECTION_ID, head_version: 3 })
    expect(test.settle).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'conflicted', errorCode: 'AU7_STALE_PRECONDITION' })
    )
    expect(test.enqueueRegeneration).not.toHaveBeenCalled()
  })

  it('does not translate an unknown governed failure into a reloadable conflict', async () => {
    const execute = vi.fn(async () => {
      throw new Error('something else entirely')
    })
    const test = harness({ governedActions: { execute } as never })

    const error = await failure(test.service.submit({ ...action, request: request() }))

    expect(error.code).toBe('WIKI_ACTION_FAILED')
    expect(error.statusCode).toBe(500)
    expect(test.settle).toHaveBeenCalledWith(expect.objectContaining({ status: 'rejected' }))
  })

  it('reports a governed exact retry without acting twice', async () => {
    const execute = vi.fn(async () => ({
      actionId: '90000000-0000-4000-8000-000000000001',
      operationId: '90000000-0000-4000-8000-000000000002',
      semantic: {
        status: 'unit_confirm',
        staleReadsBlocked: false,
        details: { confirmationState: 'user_confirmed', exposureState: 'active', exactRetry: true },
      },
      exactRetry: true,
    }))
    const test = harness({ governedActions: { execute } as never })

    const report = await test.service.submit({ ...action, request: request() })

    expect(report.exact_retry).toBe(true)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('does not fail the action when regeneration fails: the change is already durable', async () => {
    const onRegenerationError = vi.fn()
    const test = harness({
      regeneration: {
        enqueueRegeneration: async () => {
          throw new Error('generation unavailable')
        },
      },
      onRegenerationError,
    })

    await expect(test.service.submit({ ...action, request: request() })).resolves.toBeTruthy()
    expect(onRegenerationError).toHaveBeenCalledTimes(1)
  })

  it('refuses to act when the object has no current projection at all', async () => {
    const test = harness({}, null)
    const error = await failure(test.service.submit({ ...action, request: request() }))
    expect(error.code).toBe('WIKI_STALE_HEAD')
    expect(error.current).toBeNull()
  })

  it('refuses a revert with the code the client renders, and names the missing AU7 action', async () => {
    const findRevision = vi.fn(async () => ({
      revision_id: '90000000-0000-4000-8000-00000000000a',
      item_key: ITEM_KEY,
      unit_id: UNIT_ID,
      action: 'withdraw' as const,
      reverts_revision_id: null,
      status: 'applied' as const,
      editor_user_id: USER,
      created_at: '2026-08-29T10:00:00.000Z',
      applied_at: '2026-08-29T10:00:01.000Z',
      report: null,
      object_ref_id: OBJECT_REF_ID,
    }))
    const test = harness({
      revisions: {
        persistInitial: vi.fn(),
        settle: vi.fn(),
        listRevisions: vi.fn(),
        findRevision,
      } as never,
    })

    const error = await failure(
      test.service.revert({
        tenantId: TENANT,
        objectType: 'contact',
        objectId: OBJECT_ID,
        revisionId: '90000000-0000-4000-8000-00000000000a',
      })
    )

    expect(error.code).toBe('WIKI_REVERT_UNAVAILABLE')
    expect(error.statusCode).toBe(409)
    expect(error.message).toContain('REINSTATE_ACTION_NOT_AVAILABLE')
  })

  it('lists history for exactly the requested object and item', async () => {
    const listRevisions = vi.fn(async () => [])
    const test = harness({
      revisions: {
        persistInitial: vi.fn(),
        settle: vi.fn(),
        listRevisions,
        findRevision: vi.fn(),
      } as never,
    })

    await test.service.listRevisions({
      tenantId: TENANT,
      userId: USER,
      objectType: 'contact',
      objectId: OBJECT_ID,
      itemKey: ITEM_KEY,
      limit: 100,
    })

    expect(listRevisions).toHaveBeenCalledWith({
      tenantId: TENANT,
      objectRefId: OBJECT_REF_ID,
      itemKey: ITEM_KEY,
      limit: 100,
    })
  })
})
