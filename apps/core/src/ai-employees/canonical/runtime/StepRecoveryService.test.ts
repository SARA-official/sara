import { describe, expect, it, vi } from 'vitest'

import {
  computeStepInputHash,
  compactSideEffectUnknownForModel,
  decideStepRecovery,
  deriveStepRecoveryToolMetadata,
  SAFEST_STEP_RECOVERY_TOOL_METADATA,
  sideEffectUnknownError,
  StepRecoveryService,
  type DurableStepRecord,
  type DurableStepStatus,
  type StepReconciliationOutcome,
  type StepRecoveryToolMetadata,
} from './StepRecoveryService'

function step(overrides: Partial<DurableStepRecord> = {}): DurableStepRecord {
  return {
    id: 'step-1',
    runId: 'run-1',
    stepIndex: 0,
    toolCallId: 'call-1',
    toolKey: 'task_create',
    attempt: 1,
    status: 'running',
    inputHash: null,
    checkpointJson: null,
    startedAt: new Date('2026-08-14T10:00:00Z'),
    completedAt: null,
    errorJson: null,
    ...overrides,
  }
}

const READ_ONLY: StepRecoveryToolMetadata = {
  idempotent: true,
  sideEffects: false,
  reconciliation: 'core_engine',
}
const IDEMPOTENT_WRITE: StepRecoveryToolMetadata = {
  idempotent: true,
  sideEffects: true,
  reconciliation: 'core_engine',
}
const CORE_ENGINE_WRITE: StepRecoveryToolMetadata = {
  idempotent: false,
  sideEffects: true,
  reconciliation: 'core_engine',
}
const EXTERNAL_WRITE: StepRecoveryToolMetadata = {
  idempotent: false,
  sideEffects: true,
  reconciliation: 'external',
}
const UNCLASSIFIED_WRITE: StepRecoveryToolMetadata = {
  idempotent: false,
  sideEffects: true,
  reconciliation: 'unknown',
}

function service(
  outcome: StepReconciliationOutcome | Error,
  metadata: StepRecoveryToolMetadata | null = CORE_ENGINE_WRITE,
  maxAttempts = 3
) {
  const reconcile = vi.fn(async () => {
    if (outcome instanceof Error) throw outcome
    return outcome
  })
  return {
    reconcile,
    instance: new StepRecoveryService({
      toolMetadata: () => metadata,
      reconciler: { reconcile },
      options: { maxAttempts },
    }),
  }
}

describe('step recovery decision table', () => {
  it('row 1 — completed steps are skipped for every tool shape and never re-executed', () => {
    for (const metadata of [
      READ_ONLY,
      IDEMPOTENT_WRITE,
      CORE_ENGINE_WRITE,
      EXTERNAL_WRITE,
      UNCLASSIFIED_WRITE,
      null,
    ]) {
      expect(decideStepRecovery(step({ status: 'completed' }), metadata)).toEqual({
        kind: 'skip',
        reason: 'already_completed',
      })
    }
  })

  it('row 2 — a failed step whose error is runtime_retryable retries with attempt + 1', () => {
    const verdict = decideStepRecovery(
      step({ status: 'failed', attempt: 1, errorJson: { runtime_retryable: true } }),
      CORE_ENGINE_WRITE
    )

    expect(verdict).toEqual({ kind: 'retry', nextAttempt: 2 })
  })

  it('row 3 — a failed step that is not retryable surfaces its recorded error to the model', () => {
    const errorJson = { error_code: 'PERMISSION_DENIED', runtime_retryable: false }

    expect(decideStepRecovery(step({ status: 'failed', errorJson }), CORE_ENGINE_WRITE)).toEqual({
      kind: 'skip',
      reason: 'failed_not_retryable',
      surfacedError: errorJson,
    })
  })

  it('row 3 — a missing runtime_retryable flag is treated as not retryable', () => {
    expect(
      decideStepRecovery(
        step({ status: 'failed', errorJson: { error_code: 'UPSTREAM_UNAVAILABLE' } }),
        CORE_ENGINE_WRITE
      )
    ).toMatchObject({ kind: 'skip', reason: 'failed_not_retryable' })

    expect(
      decideStepRecovery(step({ status: 'failed', errorJson: null }), CORE_ENGINE_WRITE)
    ).toMatchObject({ kind: 'skip', reason: 'failed_not_retryable' })
  })

  it('row 4 — an idempotent tool is re-executed under the same idempotency key', () => {
    for (const status of ['running', 'unknown'] satisfies DurableStepStatus[]) {
      expect(decideStepRecovery(step({ status }), IDEMPOTENT_WRITE)).toEqual({
        kind: 'reexecute',
        nextAttempt: 2,
        reuseIdempotencyKey: true,
      })
    }
  })

  it('row 4 — idempotency wins over side effects, as six canonical tools declare both', () => {
    expect(IDEMPOTENT_WRITE.sideEffects).toBe(true)

    expect(decideStepRecovery(step({ status: 'unknown' }), IDEMPOTENT_WRITE)).toMatchObject({
      kind: 'reexecute',
    })
  })

  it('row 5 — a side-effectful CoreEngine-backed tool reconciles before deciding', () => {
    for (const status of ['running', 'unknown'] satisfies DurableStepStatus[]) {
      expect(decideStepRecovery(step({ status }), CORE_ENGINE_WRITE)).toEqual({
        kind: 'reconcile_then',
        onLanded: 'skip',
        onMissing: 'reexecute',
      })
    }
  })

  it('row 6 — a side-effectful external tool stops and asks instead of blind-retrying', () => {
    for (const status of ['running', 'unknown'] satisfies DurableStepStatus[]) {
      const verdict = decideStepRecovery(step({ status }), EXTERNAL_WRITE)

      expect(verdict.kind).toBe('stop_side_effect_unknown')
      expect(verdict).toMatchObject({
        error: {
          error_code: 'SIDE_EFFECT_UNKNOWN',
          cause: 'external_side_effect',
          retryable_by_agent: false,
        },
      })
    }
  })

  it('a non-idempotent, side-effect-free tool is simply re-executed', () => {
    expect(
      decideStepRecovery(step({ status: 'running' }), {
        idempotent: false,
        sideEffects: false,
        reconciliation: 'core_engine',
      })
    ).toMatchObject({ kind: 'reexecute', nextAttempt: 2 })
  })
})

describe('step recovery edge cases', () => {
  it('unknown status with missing tool metadata falls to the safest row', () => {
    expect(SAFEST_STEP_RECOVERY_TOOL_METADATA).toEqual({
      idempotent: false,
      sideEffects: true,
      reconciliation: 'unknown',
    })

    const verdict = decideStepRecovery(step({ status: 'unknown', toolKey: 'gone_tool' }), null)

    expect(verdict).toMatchObject({
      kind: 'stop_side_effect_unknown',
      error: { cause: 'unclassified_side_effect', tool_key: 'gone_tool' },
    })
  })

  it('bounded retry refuses a further attempt once the budget is spent', () => {
    const exhausted = step({
      status: 'failed',
      attempt: 3,
      errorJson: { runtime_retryable: true },
    })

    expect(decideStepRecovery(exhausted, CORE_ENGINE_WRITE, { maxAttempts: 3 })).toMatchObject({
      kind: 'skip',
      reason: 'retry_budget_exhausted',
    })
    expect(
      decideStepRecovery({ ...exhausted, attempt: 2 }, CORE_ENGINE_WRITE, {
        maxAttempts: 3,
      })
    ).toEqual({ kind: 'retry', nextAttempt: 3 })
  })

  it('bounded retry also caps re-execution of idempotent steps, so a crash loop cannot spin', () => {
    expect(
      decideStepRecovery(step({ status: 'running', attempt: 3 }), IDEMPOTENT_WRITE, {
        maxAttempts: 3,
      })
    ).toMatchObject({ kind: 'skip', reason: 'retry_budget_exhausted' })
  })

  it('rejects a non-positive attempt budget rather than allowing an unbounded loop', () => {
    expect(
      () =>
        new StepRecoveryService({
          toolMetadata: () => CORE_ENGINE_WRITE,
          reconciler: { reconcile: async () => ({ kind: 'not_found' }) },
          options: { maxAttempts: 0 },
        })
    ).toThrow(/positive integer/)
  })

  it('derives metadata conservatively: side-effectful tools stay unknown unless named', () => {
    const canonical = { idempotent: false, side_effects: true }

    expect(deriveStepRecoveryToolMetadata(canonical, { toolKey: 'task_create' })).toMatchObject({
      reconciliation: 'unknown',
    })
    expect(
      deriveStepRecoveryToolMetadata(canonical, {
        toolKey: 'task_create',
        coreEngineBackedToolKeys: new Set(['task_create']),
      })
    ).toMatchObject({ reconciliation: 'core_engine' })
    expect(deriveStepRecoveryToolMetadata(null, { toolKey: 'task_create' })).toEqual(
      SAFEST_STEP_RECOVERY_TOOL_METADATA
    )
    expect(
      deriveStepRecoveryToolMetadata(
        { idempotent: true, side_effects: false },
        {
          toolKey: 'crm_contact_lookup_one',
        }
      )
    ).toEqual({ idempotent: true, sideEffects: false, reconciliation: 'core_engine' })
  })

  it('hashes step input by structure, so key order does not change identity', () => {
    expect(computeStepInputHash({ a: 1, b: [2, { c: 3 }] })).toBe(
      computeStepInputHash({ b: [2, { c: 3 }], a: 1 })
    )
    expect(computeStepInputHash({ a: 1 })).not.toBe(computeStepInputHash({ a: 2 }))
    expect(computeStepInputHash({ a: 1, b: undefined })).toBe(computeStepInputHash({ a: 1 }))
  })

  it('renders a bounded model-facing summary of a blocked recovery', () => {
    expect(compactSideEffectUnknownForModel([])).toBeNull()

    const rendered = compactSideEffectUnknownForModel([
      sideEffectUnknownError(
        step({ toolKey: 'uconnector_connection_action' }),
        'external_side_effect'
      ),
    ])

    expect(rendered).toContain('uconnector_connection_action')
    expect(rendered).toContain('Do not repeat these calls.')
    expect(rendered?.length).toBeLessThanOrEqual(4_000)
  })
})

describe('step recovery reconciliation', () => {
  it('reconcile-found skips the step and does not increment attempt', async () => {
    const { instance, reconcile } = service({ kind: 'landed', actionLogId: 'action-9' })
    const target = step({ status: 'unknown', attempt: 1 })

    const verdict = await instance.resolve({ tenantId: 'tenant-1', step: target })

    expect(verdict).toEqual({ kind: 'skip', reason: 'reconciled_landed', actionLogId: 'action-9' })
    expect(verdict).not.toHaveProperty('nextAttempt')
    expect(target.attempt).toBe(1)
    expect(reconcile).toHaveBeenCalledTimes(1)
  })

  it('reconcile-missing re-executes with attempt + 1 under the same idempotency key', async () => {
    const { instance } = service({ kind: 'not_found' })

    expect(
      await instance.resolve({
        tenantId: 'tenant-1',
        step: step({ status: 'running', attempt: 1 }),
      })
    ).toEqual({ kind: 'reexecute', nextAttempt: 2, reuseIdempotencyKey: true })
  })

  it('reconcile-missing still honours the retry budget', async () => {
    const { instance } = service({ kind: 'not_found' }, CORE_ENGINE_WRITE, 2)

    expect(
      await instance.resolve({
        tenantId: 'tenant-1',
        step: step({ status: 'running', attempt: 2 }),
      })
    ).toMatchObject({ kind: 'skip', reason: 'retry_budget_exhausted' })
  })

  it('an in-progress write can be neither confirmed nor ruled out, so it stops', async () => {
    const { instance } = service({ kind: 'in_progress', actionLogId: 'action-3' })

    expect(
      await instance.resolve({ tenantId: 'tenant-1', step: step({ status: 'unknown' }) })
    ).toMatchObject({
      kind: 'stop_side_effect_unknown',
      error: { cause: 'reconciliation_in_progress' },
    })
  })

  it('an unsupported reconciler stops rather than falling through to a retry', async () => {
    const { instance } = service({ kind: 'unsupported', reason: 'no adapter' })

    expect(
      await instance.resolve({ tenantId: 'tenant-1', step: step({ status: 'unknown' }) })
    ).toMatchObject({
      kind: 'stop_side_effect_unknown',
      error: { cause: 'reconciliation_unsupported' },
    })
  })

  it('a throwing reconciler stops instead of propagating or blind-retrying', async () => {
    const { instance } = service(new Error('action log unavailable'))

    expect(
      await instance.resolve({ tenantId: 'tenant-1', step: step({ status: 'unknown' }) })
    ).toMatchObject({
      kind: 'stop_side_effect_unknown',
      error: { cause: 'reconciliation_failed' },
    })
  })

  it('never consults the action log for a completed step', async () => {
    const { instance, reconcile } = service({ kind: 'landed', actionLogId: 'action-1' })

    await instance.resolve({ tenantId: 'tenant-1', step: step({ status: 'completed' }) })

    expect(reconcile).not.toHaveBeenCalled()
  })
})

describe('step recovery plan', () => {
  it('resolves a whole run in step order and reports the blocking steps', async () => {
    const metadataByTool: Record<string, StepRecoveryToolMetadata> = {
      crm_contact_lookup_one: READ_ONLY,
      task_create: CORE_ENGINE_WRITE,
      uconnector_connection_action: EXTERNAL_WRITE,
    }
    const instance = new StepRecoveryService({
      toolMetadata: (toolKey) => metadataByTool[toolKey] ?? null,
      reconciler: { reconcile: async () => ({ kind: 'not_found' }) },
    })

    const plan = await instance.plan({
      tenantId: 'tenant-1',
      runId: 'run-1',
      steps: [
        step({
          id: 'step-3',
          stepIndex: 2,
          status: 'running',
          toolKey: 'uconnector_connection_action',
        }),
        step({
          id: 'step-1',
          stepIndex: 0,
          status: 'completed',
          toolKey: 'crm_contact_lookup_one',
        }),
        step({ id: 'step-2', stepIndex: 1, status: 'unknown', toolKey: 'task_create' }),
      ],
    })

    expect(plan.schema).toBe('sara.step-recovery.v1')
    expect(plan.decisions.map((decision) => decision.stepId)).toEqual([
      'step-1',
      'step-2',
      'step-3',
    ])
    expect(plan.decisions.map((decision) => decision.verdict.kind)).toEqual([
      'skip',
      'stop_continuation_unavailable',
      'stop_side_effect_unknown',
    ])
    expect(plan.blocked).toBe(true)
    expect(plan.sideEffectUnknownErrors).toHaveLength(1)
    expect(plan.sideEffectUnknownErrors[0]?.tool_key).toBe('uconnector_connection_action')
    expect(plan.continuationUnavailableErrors).toHaveLength(1)
    expect(plan.continuationUnavailableErrors[0]).toMatchObject({
      error_code: 'STEP_CONTINUATION_UNAVAILABLE',
      requested_action: 'reexecute',
      step_id: 'step-2',
    })
  })

  it('a run with nothing unprovable is not blocked', async () => {
    const instance = new StepRecoveryService({
      toolMetadata: () => READ_ONLY,
      reconciler: { reconcile: async () => ({ kind: 'not_found' }) },
    })

    const plan = await instance.plan({
      tenantId: 'tenant-1',
      runId: 'run-1',
      steps: [step({ status: 'completed' })],
    })

    expect(plan.blocked).toBe(false)
    expect(plan.sideEffectUnknownErrors).toEqual([])
    expect(plan.continuationUnavailableErrors).toEqual([])
  })

  it('fails a retry plan closed when no exact-run continuation executor exists', async () => {
    const instance = new StepRecoveryService({
      toolMetadata: () => CORE_ENGINE_WRITE,
      reconciler: { reconcile: async () => ({ kind: 'not_found' }) },
    })

    const plan = await instance.plan({
      tenantId: 'tenant-1',
      runId: 'run-1',
      steps: [
        step({ status: 'failed', errorJson: { runtime_retryable: true }, toolKey: 'task_create' }),
      ],
    })

    expect(plan.decisions[0]?.verdict).toMatchObject({
      kind: 'stop_continuation_unavailable',
      error: { requested_action: 'retry', retryable_by_agent: false },
    })
    expect(plan.blocked).toBe(true)
  })
})
