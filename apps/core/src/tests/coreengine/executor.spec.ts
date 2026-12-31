import { expect, test, vi } from 'vitest'

const manifestApply = vi.hoisted(() => vi.fn())
vi.mock('../../services/BoardManifestApplyService', () => ({
  boardManifestApplyService: { apply: manifestApply },
}))

import { executePlan } from '../../coreengine/executor/executePlan'

const context = {
  tenant_id: '00000000-0000-4000-8000-000000000001',
  hat_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  actor: {
    type: 'user' as const,
    id: '11111111-1111-4111-8111-111111111111',
  },
  principal: {
    type: 'human' as const,
    id: '11111111-1111-4111-8111-111111111111',
  },
}

const emptyPlan = {
  intent: 'tasks.search' as const,
  actions: [],
}

test('executePlan returns noop for confirm gate', async () => {
  const result = await executePlan({
    context,
    plan: emptyPlan,
    gate: 'confirm',
    traceId: 'trace-confirm',
    source: 'chat',
  })

  expect(result.execution.status).toBe('noop')
  expect(result.execution.mutation_count).toBe(0)
  expect(result.system_actions).toEqual([])
  expect(result.links).toEqual([])
})

test('executePlan returns queued for proposal_required gate', async () => {
  const result = await executePlan({
    context,
    plan: emptyPlan,
    gate: 'proposal_required',
    traceId: 'trace-proposal',
    source: 'chat',
  })

  expect(result.execution.status).toBe('queued')
  expect(result.execution.mutation_count).toBe(0)
  expect(result.system_actions).toEqual([])
  expect(result.links).toEqual([])
})

test('executePlan with instant gate and empty actions performs no mutations', async () => {
  const result = await executePlan({
    context,
    plan: emptyPlan,
    gate: 'instant',
    traceId: 'trace-instant',
    source: 'chat',
  })

  expect(result.execution.status).toBe('noop')
  expect(result.execution.mutation_count).toBe(0)
  expect(result.system_actions).toEqual([])
  expect(result.links).toEqual([])
  expect(result.data).toEqual([])
})

test('executePlan refuses manifest Apply from a non-UI source before service dispatch', async () => {
  await expect(
    executePlan({
      context,
      plan: {
        intent: 'boards.import_manifest',
        actions: [
          {
            type: 'boards.import_manifest',
            payload: {
              target: { mode: 'new' },
              manifest: {},
              expected_current_hash: null,
              confirmed: true,
            },
          },
        ],
      } as never,
      gate: 'confirm',
      traceId: 'trace-manifest-apply-agent-deny',
      source: 'chat',
      lane: 'execution',
    })
  ).rejects.toMatchObject({ code: 'POLICY_VIOLATION', statusCode: 403 })
})

test.each([
  ['applied', 'executed', 1],
  ['no_op', 'noop', 0],
  ['conflict', 'error', 0],
  ['unavailable', 'error', 0],
] as const)(
  'executePlan preserves manifest Apply status %s without overstating mutations',
  async (status, expectedExecutionStatus, expectedMutationCount) => {
    const response = {
      contract: 'board-manifest-apply.v1',
      status,
      target:
        status === 'conflict' || status === 'unavailable'
          ? null
          : {
              mode: 'existing',
              board_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              name: 'QA Template',
            },
      manifest:
        status === 'conflict' || status === 'unavailable'
          ? null
          : {
              board_key: 'qa_template',
              name: 'QA Template',
              primary_entity_type_key: 'qa_item',
              manifest_hash: 'a'.repeat(64),
              source: 'sara.template.qa',
              revision: 'r1',
              counts: {
                entity_types: 1,
                fields: 1,
                views: 0,
                relations: 0,
                formulas: 0,
                templates: 0,
                seed_records: 0,
              },
            },
      diagnostics:
        status === 'conflict' || status === 'unavailable'
          ? [{ kind: status, subject: 'manifest', code: 'blocked', message: 'Blocked' }]
          : [],
    }
    manifestApply.mockResolvedValue(response)

    const result = await executePlan({
      context,
      plan: {
        intent: 'boards.import_manifest',
        actions: [
          {
            type: 'boards.import_manifest',
            payload: {
              target: { mode: 'existing', board_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
              manifest: {},
              expected_current_hash: null,
              confirmed: true,
            },
          },
        ],
      } as never,
      gate: 'confirm',
      traceId: 'trace-manifest-apply-executor',
      source: 'ui',
      lane: 'execution',
      boardManifestPrincipalContext: {
        id: context.principal.id,
        tenantRole: 'user',
        isPlatformAdmin: false,
      },
      boardManifestRequestContext: {
        authenticatedTenantId: context.tenant_id,
        authenticatedUserId: context.principal.id,
      },
    })

    expect(manifestApply).toHaveBeenCalledWith({
      tenantId: context.tenant_id,
      actor: context.actor,
      principal: {
        id: context.principal.id,
        tenantRole: 'user',
        isPlatformAdmin: false,
      },
      traceId: 'trace-manifest-apply-executor',
      target: { mode: 'existing', board_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      manifest: {},
      expectedCurrentHash: null,
    })
    expect(result.data).toEqual([{ type: 'boards.import_manifest.result', ...response }])
    expect(result.execution).toEqual({
      status: expectedExecutionStatus,
      mutation_count: expectedMutationCount,
    })
  }
)
