import { beforeEach, describe, expect, it, vi } from 'vitest'

const { execute, assertExecutionAllowed } = vi.hoisted(() => ({
  execute: vi.fn(),
  assertExecutionAllowed: vi.fn(),
}))

vi.mock('../../../../services/atomic-units/AtomicUnitProductionRuntime', () => ({
  getAtomicUnitProductionRuntime: () => ({ contextRead: { execute } }),
}))

vi.mock('../../../../toolbroker/rollout/ToolBrokerRolloutService', () => ({
  ToolBrokerRolloutService: class ToolBrokerRolloutService {
    static forTurn() { return new ToolBrokerRolloutService() }
    assertExecutionAllowed = assertExecutionAllowed
  },
}))

import { AtomicContextReadDisabledError } from '../../../../services/atomic-units/AtomicContextReadCapability'
import { ToolBrokerError } from '../../../../toolbroker/errors/ToolBrokerError'
import { executeCanonicalAgentAtomicContextTool } from './atomicContextTools'
import type { CanonicalAgentExecutorContext } from './shared'

function context(userId: string | null): CanonicalAgentExecutorContext {
  return {
    input: {
      tenantId: '10000000-0000-4000-8000-000000000001',
      agentId: '10000000-0000-4000-8000-000000000002',
      userId,
      toolName: 'item_open_questions_read',
      payload: {},
    },
    db: {} as CanonicalAgentExecutorContext['db'],
    parsed: {
      data: {
        object_ref_id: '10000000-0000-4000-8000-000000000003',
        profile: 'current',
        limit: 10,
      },
    },
  }
}

function allowedRollout(capabilityId: string) {
  return {
    capability_id: capabilityId,
    capability_version: '1.0.0',
    managed: true,
    stage: 'default',
    execution_allowed: true,
    emergency_disabled: false,
    decision_id: 'decision-1',
    reason: null,
  }
}

function deniedError(input?: {
  capabilityId?: string
  rolloutStage?: string | null
  decisionId?: string | null
  emergencyDisabled?: boolean
}) {
  const capabilityId = input?.capabilityId ?? 'semantics.context.read'
  return new ToolBrokerError({
    code: 'TOOL_DISABLED',
    message:
      'The capability is default-denied until an applied rollout decision enables this exact version.',
    retryable: false,
    safe_details: {
      capability_id: capabilityId,
      capability_version: '1.0.0',
      rollout_stage: input?.rolloutStage ?? null,
      emergency_disabled: input?.emergencyDisabled ?? false,
      rollout_decision_id: input?.decisionId ?? null,
    },
  })
}

function resolutionOutcome() {
  return {
    working_context: {
      schema: 'sara.working-context.v1',
      items: [],
      omissions: { total_count: 0, reason_codes: [] },
    },
    result: {
      schema: 'sara.atomic-semantic-resolution-result.v1',
      status: 'complete',
      working_context: {
        schema: 'sara.working-context.v1',
        items: [],
        omissions: { total_count: 0, reason_codes: [] },
      },
      // Real-shaped enough to prove content survives the trip through the executor unmodified;
      // the claim-building logic itself is exercised in AtomicUnitSemanticResolutionFacade.test.ts.
      semantic_claims: [{ claim_id: 'claim-1', current_state: 'current' }],
      contradictions: [],
      coverage: {},
      omissions: [],
      continuations: {},
      fences: {
        route_revision: 'canonical-agent.context-read.route.v1',
        visibility_policy_revision: 'atomic-context.visibility-policy.unversioned.v1',
        unit_set_hash: 'e'.repeat(64),
        prepared_generation_ref: 'f'.repeat(64),
        representation_revision: null,
      },
      trace_ref: 'trace-1',
    },
  }
}

describe('executeCanonicalAgentAtomicContextTool', () => {
  beforeEach(() => {
    execute.mockReset()
    assertExecutionAllowed.mockReset()
    assertExecutionAllowed.mockResolvedValue(allowedRollout('semantics.context.read'))
  })

  it('does not call the handler without server-owned user scope', async () => {
    const result = await executeCanonicalAgentAtomicContextTool(context(null))

    expect(JSON.parse(result ?? '{}')).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(execute).not.toHaveBeenCalled()
    expect(assertExecutionAllowed).not.toHaveBeenCalled()
  })

  it('returns bounded context through the rollout-enforcing production handler, enriched with the facade resolution', async () => {
    execute.mockResolvedValue({
      profile: 'current',
      rollout_cell_id: 'au4.context-read.current.v1',
      context: { schema: 'sara.atomic-context-result.v1', units: [] },
      semantic_resolution: resolutionOutcome().result,
    })

    const result = await executeCanonicalAgentAtomicContextTool(
      context('10000000-0000-4000-8000-000000000004')
    )

    expect(JSON.parse(result ?? '{}')).toMatchObject({
      instruction_authority: false,
      rollout_cell_id: 'au4.context-read.current.v1',
      atomic_context: { schema: 'sara.atomic-context-result.v1' },
      // The facade's resolved content reaches the tool response unmodified. The claim-building
      // logic that produces real (non-empty) semantic_claims/contradictions is exercised in
      // AtomicUnitSemanticResolutionFacade.test.ts; this only proves the executor does not drop or
      // rewrite what the facade returned.
      semantic_resolution: {
        status: 'complete',
        semantic_claims: [{ claim_id: 'claim-1', current_state: 'current' }],
        contradictions: [],
      },
    })
    expect(assertExecutionAllowed).toHaveBeenCalledWith(
      '10000000-0000-4000-8000-000000000001',
      'semantics.context.read',
      '1.0.0'
    )
  })

  it('requests raw and semantic content from one governed handler with the exact selected profile', async () => {
    execute.mockResolvedValue({
      profile: 'decisions',
      context: {},
      semantic_resolution: resolutionOutcome().result,
    })
    const objectRefId = '10000000-0000-4000-8000-000000000003'
    await executeCanonicalAgentAtomicContextTool({
      ...context('10000000-0000-4000-8000-000000000004'),
      parsed: { data: { object_ref_id: objectRefId, profile: 'decisions', limit: 25 } },
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: '10000000-0000-4000-8000-000000000001',
        user_id: '10000000-0000-4000-8000-000000000004',
        object_ref_id: objectRefId,
        profile: 'decisions',
        limit: 25,
      }),
      { includeSemanticResolution: true }
    )
  })

  it('consults the Tool Broker governance registry, then the unified AU4 capability owner, in that order', async () => {
    execute.mockResolvedValue({
      profile: 'current',
      rollout_cell_id: 'au4.context-read.current.v1',
      context: { schema: 'sara.atomic-context-result.v1', units: [] },
      semantic_resolution: resolutionOutcome().result,
    })

    await executeCanonicalAgentAtomicContextTool(context('10000000-0000-4000-8000-000000000004'))

    expect(assertExecutionAllowed).toHaveBeenCalledTimes(1)
    const brokerCallOrder = assertExecutionAllowed.mock.invocationCallOrder[0]
    const executeCallOrder = execute.mock.invocationCallOrder[0]
    expect(brokerCallOrder).toBeLessThan(executeCallOrder)
  })

  it('still enforces the AU4 rollout-cell gate (contextRead.execute) unchanged: denies and never calls the facade when it is disabled', async () => {
    // This is the second, independent, default-closed gate `AtomicContextReadCapabilityHandler`
    // enforces (AtomicUnitConsumerRoutingService -> AtomicUnitRolloutService), on top of the Tool
    // Broker check above. Routing content through the facade must not bypass it.
    execute.mockRejectedValue(
      new AtomicContextReadDisabledError('disabled', 'default', 'no decision')
    )

    const result = await executeCanonicalAgentAtomicContextTool(
      context('10000000-0000-4000-8000-000000000004')
    )

    expect(JSON.parse(result ?? '{}')).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(assertExecutionAllowed).toHaveBeenCalledTimes(1)
  })

  it('denies execution when neither the primary id nor the alias has an allowed Tool Broker rollout, and returns the single reconciled structured-error shape', async () => {
    assertExecutionAllowed.mockRejectedValue(deniedError())

    const result = await executeCanonicalAgentAtomicContextTool(
      context('10000000-0000-4000-8000-000000000004')
    )

    // Slice 5 (AU4.context-read C5): a rollout denial on the `item_open_questions_read` path must
    // surface through the canonical-agent executor's own structured-error shape
    // (`error_code` / `runtime_retryable` / `planner_retryable`) rather than escaping
    // as a raw `ToolBrokerError` for the top-level executor catch to coerce.
    const parsed = JSON.parse(result ?? '{}')
    expect(parsed).toMatchObject({
      error_code: 'UPSTREAM_UNAVAILABLE', // executorErrorCode('TOOL_DISABLED')
      runtime_retryable: false,
      planner_retryable: true,
      detected: {
        broker_error_code: 'TOOL_DISABLED',
        tool_broker_error: {
          code: 'TOOL_DISABLED',
          model_error_code: 'UPSTREAM_UNAVAILABLE',
          automatic_recovery_attempted: false,
        },
        // The alias-attempt gap: the primary error's detail now also names the
        // alias id that was tried and denied, so a denial is not silent about it.
        safe_details: {
          alias_capability_id: 'atomic-context.read',
          alias_denied: true,
          alias_broker_error_code: 'TOOL_DISABLED',
        },
      },
      recovery: { strategy: 'use_an_available_semantic_capability_or_inform_the_human' },
    })
    expect(execute).not.toHaveBeenCalled()
    // Both the promoted id and its compatibility alias were tried before denying.
    expect(assertExecutionAllowed).toHaveBeenCalledTimes(2)
    expect(assertExecutionAllowed).toHaveBeenNthCalledWith(
      1,
      '10000000-0000-4000-8000-000000000001',
      'semantics.context.read',
      '1.0.0'
    )
    expect(assertExecutionAllowed).toHaveBeenNthCalledWith(
      2,
      '10000000-0000-4000-8000-000000000001',
      'atomic-context.read',
      '1.0.0'
    )
  })

  it('propagates a non-Broker error from the rollout gate unchanged', async () => {
    const boom = new Error('unexpected failure')
    assertExecutionAllowed.mockRejectedValue(boom)

    await expect(
      executeCanonicalAgentAtomicContextTool(context('10000000-0000-4000-8000-000000000004'))
    ).rejects.toThrow(boom)

    expect(execute).not.toHaveBeenCalled()
  })

  it('reports a tool-level failure (rollout cell disabled) through the same structured shape as a rollout denial', async () => {
    // Use the real error class so `instanceof` matches inside the handler.
    const { AtomicContextReadDisabledError } =
      await import('../../../../services/atomic-units/AtomicContextReadCapability')
    execute.mockRejectedValue(
      new AtomicContextReadDisabledError('disabled_cell', 'control', 'not rolled out')
    )

    const result = await executeCanonicalAgentAtomicContextTool(
      context('10000000-0000-4000-8000-000000000004')
    )

    const parsed = JSON.parse(result ?? '{}')
    expect(parsed).toMatchObject({
      error_code: 'POLICY_DENIED',
      runtime_retryable: false,
      planner_retryable: false,
    })
  })

  it('resolves execution through the atomic-context.read alias when only the pre-cutover id has an applied decision', async () => {
    // Reproduces the measured live-data hazard: one tenant holds nine applied
    // rollout decisions keyed only on `atomic-context.read`. The primary id
    // `semantics.context.read` has no decision row and denies; the alias
    // check must still resolve so that tenant's grant keeps working.
    execute.mockResolvedValue({
      profile: 'current',
      rollout_cell_id: 'au4.context-read.current.v1',
      context: { schema: 'sara.atomic-context-result.v1', units: [] },
      semantic_resolution: resolutionOutcome().result,
    })
    assertExecutionAllowed.mockImplementation(async (_tenantId: string, capabilityId: string) => {
      if (capabilityId === 'atomic-context.read') return allowedRollout('atomic-context.read')
      throw deniedError()
    })

    const result = await executeCanonicalAgentAtomicContextTool(
      context('10000000-0000-4000-8000-000000000004')
    )

    expect(JSON.parse(result ?? '{}')).toMatchObject({
      atomic_context: { schema: 'sara.atomic-context-result.v1' },
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(assertExecutionAllowed).toHaveBeenCalledTimes(2)
    expect(assertExecutionAllowed).toHaveBeenNthCalledWith(
      1,
      '10000000-0000-4000-8000-000000000001',
      'semantics.context.read',
      '1.0.0'
    )
    expect(assertExecutionAllowed).toHaveBeenNthCalledWith(
      2,
      '10000000-0000-4000-8000-000000000001',
      'atomic-context.read',
      '1.0.0'
    )
  })

  it('does not let an enabled compatibility alias override an explicit promoted-id disable', async () => {
    assertExecutionAllowed.mockImplementation(async (_tenantId: string, capabilityId: string) => {
      if (capabilityId === 'atomic-context.read') return allowedRollout('atomic-context.read')
      throw deniedError({ rolloutStage: 'disabled', decisionId: 'primary-disabled-decision' })
    })

    const result = await executeCanonicalAgentAtomicContextTool(
      context('10000000-0000-4000-8000-000000000004')
    )

    expect(JSON.parse(result ?? '{}')).toMatchObject({
      error_code: 'UPSTREAM_UNAVAILABLE',
      detected: {
        safe_details: {
          capability_id: 'semantics.context.read',
          rollout_stage: 'disabled',
          rollout_decision_id: 'primary-disabled-decision',
        },
      },
    })
    expect(assertExecutionAllowed).toHaveBeenCalledTimes(1)
    expect(execute).not.toHaveBeenCalled()
  })

  it('does not let an enabled compatibility alias override a promoted-id emergency disable', async () => {
    assertExecutionAllowed.mockImplementation(async (_tenantId: string, capabilityId: string) => {
      if (capabilityId === 'atomic-context.read') return allowedRollout('atomic-context.read')
      throw deniedError({
        rolloutStage: 'default',
        decisionId: 'primary-emergency-decision',
        emergencyDisabled: true,
      })
    })

    const result = await executeCanonicalAgentAtomicContextTool(
      context('10000000-0000-4000-8000-000000000004')
    )

    expect(JSON.parse(result ?? '{}')).toMatchObject({
      error_code: 'UPSTREAM_UNAVAILABLE',
      detected: {
        safe_details: {
          capability_id: 'semantics.context.read',
          emergency_disabled: true,
          rollout_decision_id: 'primary-emergency-decision',
        },
      },
    })
    expect(assertExecutionAllowed).toHaveBeenCalledTimes(1)
    expect(execute).not.toHaveBeenCalled()
  })

  it('resolves directly through the promoted id without consulting the alias when it has its own applied decision', async () => {
    execute.mockResolvedValue({
      profile: 'current',
      rollout_cell_id: 'au4.context-read.current.v1',
      context: { schema: 'sara.atomic-context-result.v1', units: [] },
      semantic_resolution: resolutionOutcome().result,
    })
    assertExecutionAllowed.mockResolvedValue(allowedRollout('semantics.context.read'))

    await executeCanonicalAgentAtomicContextTool(context('10000000-0000-4000-8000-000000000004'))

    expect(assertExecutionAllowed).toHaveBeenCalledTimes(1)
    expect(assertExecutionAllowed).toHaveBeenCalledWith(
      '10000000-0000-4000-8000-000000000001',
      'semantics.context.read',
      '1.0.0'
    )
  })
})
