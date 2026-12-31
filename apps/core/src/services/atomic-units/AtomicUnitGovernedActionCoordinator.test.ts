import { describe, expect, it, vi } from 'vitest'

import type { CoreEngineResult } from '../../coreengine'
import {
  DisabledAtomicUnitAu7GovernanceGate,
  type AtomicUnitAu7Decision,
  type AtomicUnitAu7GovernanceGate,
} from './AtomicUnitAu7Governance'
import { CoreEngineAtomicUnitProposalAdapter } from './AtomicUnitCoreEngineProposalAdapter'
import {
  ATOMIC_UNIT_GOVERNED_ACTIONS,
  AtomicUnitGovernedActionCoordinator,
  AtomicUnitGovernedActionError,
  type AtomicUnitGovernedActionInput,
  type AtomicUnitGovernedActionRecord,
  type AtomicUnitGovernedActionStore,
} from './AtomicUnitGovernedActionCoordinator'
import { stableHash, stableOperationId } from './AtomicUnitStore'

// Adapter cases inject their engine; the global production engine is outside this unit's path.
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))

const tenantId = '11111111-1111-4111-8111-111111111111'

function coreEngineResult(overrides: Partial<CoreEngineResult> = {}): CoreEngineResult {
  return {
    status: 'success',
    action_log_id: null,
    result_json: null,
    error_json: null,
    assistant_text: '',
    gate: 'instant',
    anchors: { last_entity_refs: [] },
    schema_version: '1',
    schema_hash: 'hash',
    execution: { status: 'executed', mutation_count: 1 },
    system_actions: [],
    links: [],
    errors: [],
    trace_id: 'core-trace',
    ...overrides,
  }
}

function input(): AtomicUnitGovernedActionInput {
  return {
    action: 'correct',
    tenantId,
    actorUserId: '22222222-2222-4222-8222-222222222222',
    scope: {
      tenantId,
      consumerId: 'governed-action-route',
      objectFamily: 'contact',
      profileId: 'default',
      labelKey: 'contact.role',
      sourceClass: 'user',
      capabilityId: 'atomic-unit-governed-actions',
      capabilityVersion: '1',
    },
    targetKind: 'unit',
    targetId: '33333333-3333-4333-8333-333333333333',
    requestId: 'request-1',
    reasonCode: 'USER_CORRECTION',
    expectedRevision: null,
    expectedPolicyRevision: 'policy-revision',
    expectedHeadVersions: { ['a'.repeat(64)]: 1 },
    correctionText: '<script>untrusted correction</script>',
    proposedScope: null,
    canonicalUpdate: {
      interactionId: '44444444-4444-4444-8444-444444444444',
      agentId: '55555555-5555-4555-8555-555555555555',
      command: {
        intent: 'tasks.update',
        payload: {
          task_id: '99999999-9999-4999-8999-999999999999',
          title: '<untrusted>',
        },
      },
    },
  }
}

function gate(): AtomicUnitAu7GovernanceGate {
  return {
    resolve: vi.fn(
      async (scope): Promise<AtomicUnitAu7Decision> => ({
        schema: 'sara.atomic-unit-au7-decision.v1',
        scope,
        stage: 'canary',
        enabled: true,
        decisionId: '66666666-6666-4666-8666-666666666666',
        decisionRevision: 'decision-1',
        evidenceHash: 'b'.repeat(64),
        allowedOperations: ['governed_update'],
        decidedBy: 'operator',
      })
    ),
  }
}

function memoryStore(): {
  readonly store: AtomicUnitGovernedActionStore
  readonly transitions: string[]
} {
  let current: AtomicUnitGovernedActionRecord | null = null
  const transitions: string[] = []
  return {
    transitions,
    store: {
      begin: vi.fn(async ({ operationId, payloadHash }) => {
        if (current) return { record: current, inserted: false }
        current = {
          id: '77777777-7777-4777-8777-777777777777',
          operationId,
          tenantId,
          payloadHash,
          latestSequence: 1,
          latestState: 'requested',
          result: {},
          coreProposalId: null,
        }
        return { record: current, inserted: true }
      }),
      append: vi.fn(async ({ action, expectedSequence, state, result, coreProposalId }) => {
        if (action.latestSequence !== expectedSequence) return null
        transitions.push(state)
        current = {
          ...action,
          latestSequence: expectedSequence + 1,
          latestState: state,
          result,
          coreProposalId,
        }
        return current
      }),
    },
  }
}

function persistedStore(record: AtomicUnitGovernedActionRecord): {
  readonly store: AtomicUnitGovernedActionStore
  readonly transitions: string[]
} {
  let current = record
  const transitions: string[] = []
  return {
    transitions,
    store: {
      begin: vi.fn(async () => ({ record: current, inserted: false })),
      append: vi.fn(async ({ action, expectedSequence, state, result, coreProposalId }) => {
        if (action.latestSequence !== expectedSequence) return null
        transitions.push(state)
        current = {
          ...action,
          latestSequence: expectedSequence + 1,
          latestState: state,
          result,
          coreProposalId,
        }
        return current
      }),
    },
  }
}

describe('AtomicUnitGovernedActionCoordinator', () => {
  it('registers each Wiki compensation action exactly once', () => {
    for (const action of ['revert_confirm', 'revert_correct', 'reinstate']) {
      expect(
        ATOMIC_UNIT_GOVERNED_ACTIONS.filter((registered) => registered === action)
      ).toHaveLength(1)
    }
  })

  it('performs no governed or semantic write while the exact feature cell is off', async () => {
    const memory = memoryStore()
    const semantic = { apply: vi.fn() }
    const proposals = { create: vi.fn(), confirmAndExecute: vi.fn() }
    const coordinator = new AtomicUnitGovernedActionCoordinator(
      new DisabledAtomicUnitAu7GovernanceGate(),
      memory.store,
      semantic,
      proposals
    )

    await expect(coordinator.execute(input())).rejects.toMatchObject({ code: 'AU7_DEFAULT_OFF' })
    expect(memory.store.begin).not.toHaveBeenCalled()
    expect(semantic.apply).not.toHaveBeenCalled()
    expect(proposals.create).not.toHaveBeenCalled()
  })

  it('reports a durable canonical proposal as pending review instead of completed', async () => {
    const memory = memoryStore()
    const semantic = {
      apply: vi.fn(async () => ({
        status: 'correction_candidate_pending_review',
        staleReadsBlocked: true,
        details: {
          lifecyclePending: true,
          canonicalCandidateId: '88888888-8888-4888-8888-888888888888',
        },
      })),
    }
    const coordinator = new AtomicUnitGovernedActionCoordinator(gate(), memory.store, semantic, {
      create: vi.fn(),
      confirmAndExecute: vi.fn(),
    })
    const pendingInput = { ...input(), canonicalUpdate: null }

    const first = await coordinator.execute(pendingInput)
    const retry = await coordinator.execute(pendingInput)

    expect(first.state).toBe('candidate_pending_review')
    expect(retry).toMatchObject({ state: 'candidate_pending_review', exactRetry: true })
    expect(semantic.apply).toHaveBeenCalledOnce()
    expect(memory.transitions).toEqual(['semantic_applied', 'completed'])
  })

  it('does not overclaim lifecycle completion after a separate CoreEngine update executes', async () => {
    const memory = memoryStore()
    const semantic = {
      apply: vi.fn(async () => ({
        status: 'correction_candidate_pending_review',
        staleReadsBlocked: true,
        details: {
          lifecyclePending: true,
          canonicalCandidateId: '88888888-8888-4888-8888-888888888888',
        },
      })),
    }
    const proposals = {
      create: vi.fn(async () => ({
        proposalId: '99999999-9999-4999-8999-999999999999',
        status: 'pending_confirmation' as const,
      })),
      confirmAndExecute: vi.fn(async () => ({
        proposalId: '99999999-9999-4999-8999-999999999999',
        confirmationActionLogId: 'confirmation-action-log-1',
        confirmationTraceId: 'confirmation-trace-1',
        actionLogId: 'action-log-1',
        traceId: 'trace-1',
        mutationCount: 1,
        commandIntent: 'tasks.update',
      })),
    }
    const coordinator = new AtomicUnitGovernedActionCoordinator(
      gate(),
      memory.store,
      semantic,
      proposals
    )

    await expect(coordinator.execute(input())).resolves.toMatchObject({
      state: 'proposal_pending_confirmation',
    })
    const executed = await coordinator.confirmAndExecute(input())
    const retry = await coordinator.execute(input())

    expect(executed).toMatchObject({
      state: 'candidate_pending_review',
      semantic: { details: { lifecyclePending: true } },
      canonicalUpdateProposal: { status: 'executed' },
    })
    expect(retry).toMatchObject({
      state: 'candidate_pending_review',
      exactRetry: true,
      canonicalUpdateProposal: { status: 'executed' },
    })
    expect(proposals.confirmAndExecute).toHaveBeenCalledOnce()
  })

  it('executes semantic and proposal work once across an exact retry', async () => {
    const memory = memoryStore()
    const semantic = {
      apply: vi.fn(async () => ({ status: 'unit_correct', staleReadsBlocked: true, details: {} })),
    }
    const proposals = {
      create: vi.fn(async () => ({
        proposalId: '88888888-8888-4888-8888-888888888888',
        status: 'pending_confirmation' as const,
      })),
      confirmAndExecute: vi.fn(async () => ({
        proposalId: '88888888-8888-4888-8888-888888888888',
        confirmationActionLogId: 'confirmation-action-log-1',
        confirmationTraceId: 'confirmation-trace-1',
        actionLogId: 'action-log-1',
        traceId: 'trace-1',
        mutationCount: 1,
        commandIntent: 'tasks.update',
      })),
    }
    const coordinator = new AtomicUnitGovernedActionCoordinator(
      gate(),
      memory.store,
      semantic,
      proposals
    )

    const first = await coordinator.execute(input())
    const retry = await coordinator.execute(input())

    expect(first.exactRetry).toBe(false)
    expect(retry.exactRetry).toBe(true)
    expect(semantic.apply).toHaveBeenCalledOnce()
    expect(proposals.create).toHaveBeenCalledOnce()
    expect(first.state).toBe('proposal_pending_confirmation')
    expect(retry.state).toBe('proposal_pending_confirmation')
    expect(proposals.confirmAndExecute).not.toHaveBeenCalled()
    expect(memory.transitions).toEqual([
      'semantic_applied',
      'proposal_created',
      'proposal_pending_confirmation',
    ])
  })

  it('compensates proposal failure while preserving synchronous stale-read blocking', async () => {
    const memory = memoryStore()
    const coordinator = new AtomicUnitGovernedActionCoordinator(
      gate(),
      memory.store,
      {
        apply: vi.fn(async () => ({
          status: 'unit_correct',
          staleReadsBlocked: true,
          details: {},
        })),
      },
      {
        create: vi.fn(async () => Promise.reject(new Error('downstream unavailable'))),
        confirmAndExecute: vi.fn(),
      }
    )

    await expect(coordinator.execute(input())).rejects.toMatchObject({
      code: 'AU7_CANONICAL_PROPOSAL_FAILED',
    })
    expect(memory.transitions).toEqual(['semantic_applied', 'compensated'])
    await expect(coordinator.execute(input())).rejects.toBeInstanceOf(AtomicUnitGovernedActionError)
  })

  it('records rejected after a transactional semantic rollback', async () => {
    const memory = memoryStore()
    const coordinator = new AtomicUnitGovernedActionCoordinator(
      gate(),
      memory.store,
      { apply: vi.fn(async () => Promise.reject(new Error('stale head'))) },
      { create: vi.fn(), confirmAndExecute: vi.fn() }
    )

    await expect(coordinator.execute(input())).rejects.toThrow('stale head')
    expect(memory.transitions).toEqual(['rejected'])
  })

  it.each(['40001', 'AU7_REPRESENTATION_ENQUEUE_RETRY_REQUIRED'])(
    'keeps a retryable semantic action resumable under the same request id: %s',
    async (code) => {
      const memory = memoryStore()
      const failure = Object.assign(new Error('retry required'), { code })
      const coordinator = new AtomicUnitGovernedActionCoordinator(
        gate(),
        memory.store,
        { apply: vi.fn(async () => Promise.reject(failure)) },
        { create: vi.fn(), confirmAndExecute: vi.fn() }
      )

      await expect(coordinator.execute({ ...input(), canonicalUpdate: null })).rejects.toBe(failure)
      expect(memory.transitions).toEqual([])
    }
  )

  it('resumes a durable requested action after an interruption', async () => {
    const expected = input()
    const pending = persistedStore({
      id: '77777777-7777-4777-8777-777777777777',
      operationId: stableOperationId('atomic-unit-governed-action-v1', {
        tenantId,
        requestId: expected.requestId,
      }),
      tenantId,
      payloadHash: stableHash('atomic-unit-governed-action-payload-v1', expected),
      latestSequence: 1,
      latestState: 'requested',
      result: {},
      coreProposalId: null,
    })
    const semantic = {
      apply: vi.fn(async () => ({ status: 'unit_correct', staleReadsBlocked: true, details: {} })),
    }
    const proposals = {
      create: vi.fn(async () => ({
        proposalId: '88888888-8888-4888-8888-888888888888',
        status: 'pending_confirmation' as const,
      })),
      confirmAndExecute: vi.fn(),
    }
    const coordinator = new AtomicUnitGovernedActionCoordinator(
      gate(),
      pending.store,
      semantic,
      proposals
    )

    await expect(coordinator.execute(expected)).resolves.toMatchObject({
      state: 'proposal_pending_confirmation',
    })
    expect(pending.transitions).toEqual([
      'semantic_applied',
      'proposal_created',
      'proposal_pending_confirmation',
    ])
  })

  it('resumes from semantic audit without applying semantic state twice', async () => {
    const expected = input()
    const semanticApplied = {
      id: '77777777-7777-4777-8777-777777777777',
      operationId: stableOperationId('atomic-unit-governed-action-v1', {
        tenantId,
        requestId: expected.requestId,
      }),
      tenantId,
      payloadHash: stableHash('atomic-unit-governed-action-payload-v1', expected),
      latestSequence: 2,
      latestState: 'semantic_applied' as const,
      result: {
        semantic: { status: 'unit_correct', staleReadsBlocked: true, details: {} },
      },
      coreProposalId: null,
    }
    const persisted = persistedStore(semanticApplied)
    const semantic = { apply: vi.fn() }
    const proposals = {
      create: vi.fn(async () => ({
        proposalId: '88888888-8888-4888-8888-888888888888',
        status: 'pending_confirmation' as const,
      })),
      confirmAndExecute: vi.fn(),
    }

    const resumed = new AtomicUnitGovernedActionCoordinator(
      gate(),
      persisted.store,
      semantic,
      proposals
    )
    await expect(resumed.execute(expected)).resolves.toMatchObject({
      state: 'proposal_pending_confirmation',
    })
    expect(semantic.apply).not.toHaveBeenCalled()
    expect(persisted.transitions).toEqual(['proposal_created', 'proposal_pending_confirmation'])
  })

  it('persists completed only after proposal confirmation and CoreEngine execution evidence', async () => {
    const memory = memoryStore()
    const semantic = {
      apply: vi.fn(async () => ({ status: 'unit_correct', staleReadsBlocked: true, details: {} })),
    }
    const proposals = {
      create: vi.fn(async () => ({
        proposalId: '88888888-8888-4888-8888-888888888888',
        status: 'pending_confirmation' as const,
      })),
      confirmAndExecute: vi.fn(async () => ({
        proposalId: '88888888-8888-4888-8888-888888888888',
        confirmationActionLogId: 'confirmation-action-log-1',
        confirmationTraceId: 'confirmation-trace-1',
        actionLogId: 'action-log-1',
        traceId: 'trace-1',
        mutationCount: 1,
        commandIntent: 'tasks.update',
      })),
    }
    const coordinator = new AtomicUnitGovernedActionCoordinator(
      gate(),
      memory.store,
      semantic,
      proposals
    )

    await expect(coordinator.execute(input())).resolves.toMatchObject({
      state: 'proposal_pending_confirmation',
    })
    const executed = await coordinator.confirmAndExecute(input())

    expect(executed).toMatchObject({
      state: 'completed',
      canonicalUpdateProposal: {
        status: 'executed',
        executionEvidence: {
          actionLogId: 'action-log-1',
          mutationCount: 1,
          commandIntent: 'tasks.update',
        },
      },
    })
    expect(proposals.create).toHaveBeenCalledOnce()
    expect(proposals.confirmAndExecute).toHaveBeenCalledOnce()
    expect(memory.transitions).toEqual([
      'semantic_applied',
      'proposal_created',
      'proposal_pending_confirmation',
      'completed',
    ])
  })

  it('coordinates the adapter engine port before persisting completed', async () => {
    const memory = memoryStore()
    const engineExecute = vi
      .fn()
      .mockResolvedValueOnce(
        coreEngineResult({
          proposal_id: '88888888-8888-4888-8888-888888888888',
          result_json: { proposal_id: '88888888-8888-4888-8888-888888888888' },
        })
      )
      .mockResolvedValueOnce(coreEngineResult({ action_log_id: 'confirmation-action-log-1' }))
      .mockResolvedValueOnce(coreEngineResult({ action_log_id: 'business-action-log-1' }))
      .mockResolvedValueOnce(coreEngineResult())
    const coordinator = new AtomicUnitGovernedActionCoordinator(
      gate(),
      memory.store,
      {
        apply: vi.fn(async () => ({
          status: 'unit_correct',
          staleReadsBlocked: true,
          details: {},
        })),
      },
      new CoreEngineAtomicUnitProposalAdapter({ execute: engineExecute })
    )

    const proposed = await coordinator.execute(input())

    expect(proposed.state).toBe('proposal_pending_confirmation')
    expect(memory.transitions).not.toContain('completed')
    expect(engineExecute.mock.calls.map((call) => call[0].raw_intent)).toEqual([
      expect.objectContaining({ intent: 'proposals.create' }),
    ])

    await expect(coordinator.confirmAndExecute(input())).resolves.toMatchObject({
      state: 'completed',
      canonicalUpdateProposal: {
        status: 'executed',
        executionEvidence: {
          confirmationActionLogId: 'confirmation-action-log-1',
          actionLogId: 'business-action-log-1',
          mutationCount: 1,
          commandIntent: 'tasks.update',
        },
      },
    })
    expect(engineExecute.mock.calls.map((call) => call[0].raw_intent)).toEqual([
      expect.objectContaining({ intent: 'proposals.create' }),
      {
        intent: 'proposals.accept',
        payload: { proposal_id: '88888888-8888-4888-8888-888888888888' },
      },
      input().canonicalUpdate?.command,
      {
        intent: 'proposals.execute',
        payload: { proposal_id: '88888888-8888-4888-8888-888888888888' },
      },
    ])
    expect(memory.transitions.at(-1)).toBe('completed')
  })

  it('requires reconciliation when compensation persistence loses its CAS', async () => {
    const memory = memoryStore()
    const append = vi.mocked(memory.store.append)
    append.mockImplementation(
      async ({ action, expectedSequence, state, result, coreProposalId }) => {
        if (state === 'compensated') return null
        return {
          ...action,
          latestSequence: expectedSequence + 1,
          latestState: state,
          result,
          coreProposalId,
        }
      }
    )
    const coordinator = new AtomicUnitGovernedActionCoordinator(
      gate(),
      memory.store,
      {
        apply: vi.fn(async () => ({
          status: 'unit_correct',
          staleReadsBlocked: true,
          details: {},
        })),
      },
      {
        create: vi.fn(async () => Promise.reject(new Error('downstream unavailable'))),
        confirmAndExecute: vi.fn(),
      }
    )

    await expect(coordinator.execute(input())).rejects.toMatchObject({
      code: 'AU7_RECONCILIATION_REQUIRED',
      statusCode: 500,
    })
  })
})
