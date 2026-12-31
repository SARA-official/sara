import {
  OBJECT_WIKI_CHANGE_REPORT_SCHEMA,
  type WikiChangeReport,
  type WikiItemAction,
} from '@sara/contracts'
import { describe, expect, it, vi } from 'vitest'

import {
  ObjectWikiItemActionService,
  type ObjectWikiGovernedActionPort,
  type ObjectWikiRevisionWritePort,
} from '../ObjectWikiItemActionService'
import { wikiRevisionIdFor } from '../ObjectWikiItemActionContracts'
import type { ObjectWikiStoredProjection } from '../ObjectWikiProjectionPersistence'
import type { InitialObjectWikiRevisionRequest } from '../ObjectWikiRevisionContracts'

const tenantId = '10000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000002'
const objectId = '40000000-0000-4000-8000-000000000001'
const objectRefId = '50000000-0000-4000-8000-000000000001'
const projectionId = '60000000-0000-4000-8000-000000000001'
const unitId = '70000000-0000-4000-8000-000000000001'
const sourceRevisionId = '80000000-0000-4000-8000-000000000001'
const headKeyHash = 'ab'.repeat(32)
const unitSetHash = 'cd'.repeat(32)

type WikiChangeReportOverrides = Partial<Omit<WikiChangeReport, 'action' | 'before' | 'after'>> & {
  readonly before?: Partial<WikiChangeReport['before']>
  readonly after?: Partial<WikiChangeReport['after']>
}

function wikiChangeReport(
  action: WikiChangeReport['action'],
  overrides: WikiChangeReportOverrides = {}
): WikiChangeReport {
  const report: WikiChangeReport = {
    schema: OBJECT_WIKI_CHANGE_REPORT_SCHEMA,
    revision_id: sourceRevisionId,
    action,
    unit_id: unitId,
    before: {
      support_state: 'supported',
      confirmation_state: 'unreviewed',
      exposure_state: 'active',
      head_version: 4,
    },
    after: {
      support_state: 'supported',
      confirmation_state: action === 'confirm' ? 'user_confirmed' : 'unreviewed',
      exposure_state:
        action === 'correct' ? 'contested' : action === 'withdraw' ? 'inactive' : 'active',
      head_version: 5,
      superseding_unit_id: null,
    },
    governed_action_id: '90000000-0000-4000-8000-000000000001',
    operation_id: '90000000-0000-4000-8000-000000000002',
    projection_regeneration: 'queued_in_background',
    exact_retry: false,
  }
  return {
    ...report,
    ...overrides,
    action,
    before: { ...report.before, ...overrides.before },
    after: { ...report.after, ...overrides.after },
  }
}

function harness(action: WikiItemAction) {
  type FindRevision = ObjectWikiRevisionWritePort['findRevision']
  type FindRevisionResult = NonNullable<Awaited<ReturnType<FindRevision>>>
  const source: FindRevisionResult = {
    revision_id: sourceRevisionId,
    item_key: 'wi_0123456789abcdef01234567',
    unit_id: unitId,
    action,
    reverts_revision_id: null,
    status: 'applied' as const,
    editor_user_id: userId,
    created_at: '2026-09-18T00:00:00.000Z',
    applied_at: '2026-09-18T00:00:01.000Z',
    report: wikiChangeReport(action),
    object_ref_id: objectRefId,
  }
  const stored = {
    projection_id: projectionId,
    head_version: 7,
    unit_set_hash: unitSetHash,
  } as ObjectWikiStoredProjection
  const findRevision = vi.fn<Parameters<FindRevision>, ReturnType<FindRevision>>(
    async ({ tenantId: requestedTenantId, revisionId }) =>
      requestedTenantId === tenantId && revisionId === sourceRevisionId ? source : null
  )
  const persistInitial = vi.fn(
    async (_authority: unknown, request: InitialObjectWikiRevisionRequest) => ({
      revision: request as never,
      exactRetry: false,
    })
  )
  const settle = vi.fn(async () => undefined)
  const execute = vi.fn(async (_input: Parameters<ObjectWikiGovernedActionPort['execute']>[0]) => ({
    actionId: '90000000-0000-4000-8000-000000000003',
    operationId: '90000000-0000-4000-8000-000000000004',
    semantic: {
      status: 'unit_compensated',
      staleReadsBlocked: false,
      details: { exposureState: 'active' },
    },
    exactRetry: false,
  }))
  const enqueueRegeneration = vi.fn(async () => undefined)
  const service = new ObjectWikiItemActionService({
    subjects: {
      resolve: async () => ({
        object_type: 'contact',
        object_id: objectId,
        object_ref_id: objectRefId,
        display_name: 'Nora Sonntag',
      }),
    },
    rollout: {
      getEffectiveRollout: async () => ({
        enabled: true,
        stage: 'default',
        state: 'decision_applied',
      }),
    },
    projections: { readCurrent: async () => stored },
    fences: {
      readUnitFence: async () => ({ labelKey: 'contact.role', policyRevision: '11'.repeat(32) }),
    },
    governedActions: { execute },
    revisions: { findRevision, persistInitial, settle, listRevisions: async () => [] },
    regeneration: { enqueueRegeneration },
  })
  const input = {
    tenantId,
    userId,
    objectType: 'contact' as const,
    objectId,
    revisionId: sourceRevisionId,
    requestId: 'revert-request-1',
    expected: {
      projection_id: projectionId,
      head_version: 7,
      unit_set_hash: unitSetHash,
      unit_head: { head_key_hash: headKeyHash, head_version: 5 },
    },
  }
  return {
    service,
    input,
    source,
    findRevision,
    persistInitial,
    settle,
    execute,
    enqueueRegeneration,
  }
}

describe('Object Wiki revert service', () => {
  it.each([
    ['confirm', 'revert_confirm'],
    ['correct', 'revert_correct'],
    ['withdraw', 'reinstate'],
  ] as const)('appends %s compensation through %s', async (sourceAction, governedAction) => {
    const test = harness(sourceAction)
    const report = await test.service.revert(test.input)

    expect(test.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        action: governedAction,
        tenantId,
        actorUserId: userId,
        targetId: unitId,
        requestId: test.input.requestId,
        expectedHeadVersions: { [headKeyHash]: 5 },
        canonicalUpdate: null,
      })
    )
    expect(test.persistInitial).toHaveBeenCalledWith(
      { tenantId, editorUserId: userId },
      expect.objectContaining({
        editMode: 'revert',
        revertsRevisionId: sourceRevisionId,
        revisionId: wikiRevisionIdFor(tenantId, test.input.requestId),
      })
    )
    expect(report).toMatchObject({
      action: 'revert',
      before: { head_version: 5 },
      after: { head_version: 6, exposure_state: 'active', confirmation_state: 'unreviewed' },
      exact_retry: false,
    })
    expect(test.settle).toHaveBeenCalledWith(expect.objectContaining({ status: 'applied', report }))
    expect(test.enqueueRegeneration).toHaveBeenCalledTimes(1)
  })

  it('replays the same applied request without a second semantic write', async () => {
    const test = harness('withdraw')
    const applied: NonNullable<Awaited<ReturnType<ObjectWikiRevisionWritePort['findRevision']>>> = {
      ...test.source,
      revision_id: wikiRevisionIdFor(tenantId, test.input.requestId),
      action: 'revert' as const,
      reverts_revision_id: sourceRevisionId,
      report: wikiChangeReport('revert', {
        revision_id: wikiRevisionIdFor(tenantId, test.input.requestId),
      }),
    }
    test.findRevision.mockImplementation(async ({ tenantId: requestedTenantId, revisionId }) =>
      requestedTenantId === tenantId && revisionId === sourceRevisionId ? test.source : applied
    )

    const report = await test.service.revert(test.input)
    expect(report.exact_retry).toBe(true)
    expect(test.persistInitial).not.toHaveBeenCalled()
    expect(test.execute).not.toHaveBeenCalled()
  })

  it('rejects a changed head before writing a revision or governed action', async () => {
    const test = harness('correct')
    await expect(
      test.service.revert({
        ...test.input,
        expected: {
          ...test.input.expected,
          unit_head: { head_key_hash: headKeyHash, head_version: 6 },
        },
      })
    ).rejects.toMatchObject({ code: 'WIKI_STALE_HEAD', statusCode: 409 })
    expect(test.persistInitial).not.toHaveBeenCalled()
    expect(test.execute).not.toHaveBeenCalled()
  })
})
