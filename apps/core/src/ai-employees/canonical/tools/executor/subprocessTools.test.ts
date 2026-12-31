import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { executeCanonicalAgentTool } from '.'
import { coreEngineSubprocessAuthority } from '../../../../coreengine/subprocessPersistencePorts'
import { requestSubprocessCancellation } from './subprocessTools'

const runtime = {
  sessionId: '10000000-0000-4000-8000-000000000004',
  runId: '10000000-0000-4000-8000-000000000005',
  stepId: '10000000-0000-4000-8000-000000000006',
  toolCallId: 'tool-call-1',
  expectedSessionVersion: 7,
  runLeaseOwner: 'worker-1',
  runLeaseGeneration: 3,
}

const payload = {
  objective: 'Inspect the explicit source and return structured findings.',
  expected_output_schema_json: { type: 'object' },
  context_refs: [{ ref_type: 'object_ref', ref_id: 'object_ref:1' }],
  evidence_refs: [],
  allowed_tools: ['connected_system_read'],
  denied_tools: [],
  data_scopes: ['object:read'],
  write_scopes: [],
  budget_requested: { input_tokens: 10, output_tokens: 10, tool_calls: 1, cost_micros: 10 },
  deadline_at: '2099-08-15T12:00:00.000Z',
}

describe('helper_run_start thin CoreEngine adapter', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('has no native persistence or scheduling bypass', () => {
    const source = readFileSync(join(__dirname, 'subprocessTools.ts'), 'utf8')

    expect(source).toContain('coreEngineSubprocessAuthority.execute')
    expect(source).not.toMatch(
      /insertInto|updateTable|deleteFrom|getDatabase|enqueue|emitRuntimeEvent/
    )
  })

  it('remains fail-closed when called directly before P11/P12 readiness', async () => {
    const result = await executeCanonicalAgentTool(
      {
        tenantId: '10000000-0000-4000-8000-000000000001',
        agentId: '10000000-0000-4000-8000-000000000002',
        toolName: 'helper_run_start',
        payload,
        runtime,
      },
      {} as never
    )

    expect(JSON.parse(result)).toMatchObject({
      error_code: 'POLICY_DENIED',
      runtime_retryable: false,
      planner_retryable: false,
    })
  })

  it('rejects model attempts to supply server-owned identity and lineage', async () => {
    const result = await executeCanonicalAgentTool(
      {
        tenantId: '10000000-0000-4000-8000-000000000001',
        agentId: '10000000-0000-4000-8000-000000000002',
        toolName: 'helper_run_start',
        payload: { ...payload, owner_employee_id: '10000000-0000-4000-8000-000000000099' },
        runtime,
      },
      {} as never
    )

    expect(JSON.parse(result)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
  })

  it('returns only the server-derived parent intersection as a planner-retryable correction', async () => {
    vi.spyOn(coreEngineSubprocessAuthority, 'execute').mockResolvedValue({
      status: 'rejected',
      code: 'SUBPROCESS_SCOPE_WIDENING',
      message: 'must not echo arbitrary server result detail',
      idempotencyKey: 'server-owned-idempotency-key',
      correlationId: 'server-owned-correlation-id',
      permittedAuthority: {
        allowed_tools: ['connected_system_read'],
        data_scopes: ['object:read'],
        write_scopes: [],
      },
    })

    const result = await executeCanonicalAgentTool(
      {
        tenantId: '10000000-0000-4000-8000-000000000001',
        agentId: '10000000-0000-4000-8000-000000000002',
        toolName: 'helper_run_start',
        payload,
        runtime,
      },
      {} as never
    )
    const structured = JSON.parse(result)

    expect(structured).toEqual({
      error_code: 'POLICY_DENIED',
      message:
        'SUBPROCESS_SCOPE_WIDENING: requested subprocess authority exceeded the parent authority; retry using only the permitted scope below.',
      detected: {
        subprocess_rejection_code: 'SUBPROCESS_SCOPE_WIDENING',
        permitted_scope: {
          allowed_tools: ['connected_system_read'],
          data_scopes: ['object:read'],
          write_scopes: [],
        },
      },
      recovery: {
        strategy: 'retry_spawn_subprocess_with_permitted_authority',
        tool_name: 'helper_run_start',
        example: {
          allowed_tools: ['connected_system_read'],
          data_scopes: ['object:read'],
          write_scopes: [],
        },
      },
      runtime_retryable: false,
      planner_retryable: true,
    })
    expect(structured).not.toHaveProperty('idempotencyKey')
    expect(structured).not.toHaveProperty('correlationId')
    expect(result).not.toContain('must not echo arbitrary server result detail')
  })

  it.each([
    ['context-ref widening', 'SUBPROCESS_SCOPE_WIDENING'],
    ['tenant/principal denial', 'SUBPROCESS_PRINCIPAL_MISMATCH'],
  ])('keeps %s non-retryable and does not offer a scope correction', async (_label, code) => {
    vi.spyOn(coreEngineSubprocessAuthority, 'execute').mockResolvedValue({
      status: 'rejected',
      code: code as 'SUBPROCESS_SCOPE_WIDENING' | 'SUBPROCESS_PRINCIPAL_MISMATCH',
      message: 'server policy denial',
      idempotencyKey: 'server-owned-idempotency-key',
      correlationId: 'server-owned-correlation-id',
    })

    const result = await executeCanonicalAgentTool(
      {
        tenantId: '10000000-0000-4000-8000-000000000001',
        agentId: '10000000-0000-4000-8000-000000000002',
        toolName: 'helper_run_start',
        payload,
        runtime,
      },
      {} as never
    )
    const structured = JSON.parse(result)

    expect(structured).toMatchObject({
      error_code: 'POLICY_DENIED',
      runtime_retryable: false,
      planner_retryable: false,
    })
    expect(structured.detected).toBeUndefined()
    expect(structured.recovery).toBeUndefined()
  })

  it('does not make another rejection code retryable even if an unexpected correction is attached', async () => {
    vi.spyOn(coreEngineSubprocessAuthority, 'execute').mockResolvedValue({
      status: 'rejected',
      code: 'SUBPROCESS_PRINCIPAL_MISMATCH',
      message: 'server policy denial',
      idempotencyKey: 'server-owned-idempotency-key',
      correlationId: 'server-owned-correlation-id',
      permittedAuthority: {
        allowed_tools: ['connected_system_read'],
        data_scopes: ['object:read'],
        write_scopes: [],
      },
    })

    const result = await executeCanonicalAgentTool(
      {
        tenantId: '10000000-0000-4000-8000-000000000001',
        agentId: '10000000-0000-4000-8000-000000000002',
        toolName: 'helper_run_start',
        payload,
        runtime,
      },
      {} as never
    )

    expect(JSON.parse(result)).toMatchObject({
      error_code: 'POLICY_DENIED',
      runtime_retryable: false,
      planner_retryable: false,
    })
    expect(result).not.toContain('permitted_scope')
  })
})

describe('requestSubprocessCancellation: the production caller for the cancellation seam', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('has no native persistence or scheduling bypass', () => {
    const source = readFileSync(join(__dirname, 'subprocessTools.ts'), 'utf8')

    expect(source).toContain('coreEngineSubprocessAuthority.executeCancel')
    expect(source).not.toMatch(
      /insertInto|updateTable|deleteFrom|getDatabase|enqueue|emitRuntimeEvent/
    )
  })

  it('rejects a call with an incomplete runtime fence before ever reaching CoreEngine', async () => {
    const executeCancelSpy = vi.spyOn(coreEngineSubprocessAuthority, 'executeCancel')

    await expect(
      requestSubprocessCancellation({
        tenantId: '10000000-0000-4000-8000-000000000001',
        agentId: '10000000-0000-4000-8000-000000000002',
        runtime: { ...runtime, stepId: undefined },
        subprocessId: '10000000-0000-4000-8000-000000000007',
        reasonCode: 'owner_requested',
        expectedCancellationVersion: 0,
      })
    ).rejects.toThrow(
      /requires the exact server-owned session, run lease, step, and tool-call fence/
    )

    expect(executeCancelSpy).not.toHaveBeenCalled()
  })

  it('builds the exact CoreEngine cancel command from a well-formed request and forwards it', async () => {
    const executeCancelSpy = vi
      .spyOn(coreEngineSubprocessAuthority, 'executeCancel')
      .mockResolvedValue({
        status: 'rejected',
        code: 'SUBPROCESS_STATE_CONFLICT',
        message: 'stub',
        idempotencyKey: 'stub',
        correlationId: 'stub',
      })

    const result = await requestSubprocessCancellation({
      tenantId: '10000000-0000-4000-8000-000000000001',
      agentId: '10000000-0000-4000-8000-000000000002',
      runtime,
      subprocessId: '10000000-0000-4000-8000-000000000007',
      reasonCode: 'owner_requested',
      expectedCancellationVersion: 0,
    })

    expect(executeCancelSpy).toHaveBeenCalledWith({
      type: 'agent_coordination.subprocess.cancel',
      command: {
        tenantId: '10000000-0000-4000-8000-000000000001',
        ownerEmployeeId: '10000000-0000-4000-8000-000000000002',
        sessionId: runtime.sessionId,
        expectedSessionVersion: runtime.expectedSessionVersion,
        runId: runtime.runId,
        runLeaseOwner: runtime.runLeaseOwner,
        runLeaseGeneration: runtime.runLeaseGeneration,
        stepId: runtime.stepId,
        toolCallId: runtime.toolCallId,
        subprocessId: '10000000-0000-4000-8000-000000000007',
        reasonCode: 'owner_requested',
        expectedCancellationVersion: 0,
      },
    })
    expect(result.status).toBe('rejected')
  })

  it('dispatches the model-selected cancellation through CoreEngine and preserves its terminal winner', async () => {
    const executeCancelSpy = vi
      .spyOn(coreEngineSubprocessAuthority, 'executeCancel')
      .mockResolvedValue({
        status: 'cancelled',
        actionLogId: '10000000-0000-4000-8000-000000000008',
        cancellationResultId: '10000000-0000-4000-8000-000000000009',
        subprocessId: '10000000-0000-4000-8000-000000000007',
        cancellationVersion: 1,
        idempotencyKey: 'cancel-idempotency-key',
        correlationId: 'cancel-correlation-id',
        runtimeAbort: 'deferred',
      })

    const result = await executeCanonicalAgentTool(
      {
        tenantId: '10000000-0000-4000-8000-000000000001',
        agentId: '10000000-0000-4000-8000-000000000002',
        toolName: 'helper_run_cancel',
        payload: { subprocess_id: '10000000-0000-4000-8000-000000000007' },
        runtime,
      },
      {} as never
    )

    expect(executeCancelSpy).toHaveBeenCalledWith({
      type: 'agent_coordination.subprocess.cancel',
      command: {
        tenantId: '10000000-0000-4000-8000-000000000001',
        ownerEmployeeId: '10000000-0000-4000-8000-000000000002',
        sessionId: runtime.sessionId,
        expectedSessionVersion: runtime.expectedSessionVersion,
        runId: runtime.runId,
        runLeaseOwner: runtime.runLeaseOwner,
        runLeaseGeneration: runtime.runLeaseGeneration,
        stepId: runtime.stepId,
        toolCallId: runtime.toolCallId,
        subprocessId: '10000000-0000-4000-8000-000000000007',
        reasonCode: 'agent_requested',
        expectedCancellationVersion: 0,
      },
    })
    expect(JSON.parse(result)).toMatchObject({
      subprocess: {
        status: 'cancelled',
        cancellationResultId: '10000000-0000-4000-8000-000000000009',
      },
    })
  })

  it('denies spoofed runtime authority and does not reach CoreEngine', async () => {
    const executeCancelSpy = vi.spyOn(coreEngineSubprocessAuthority, 'executeCancel')
    const result = await executeCanonicalAgentTool(
      {
        tenantId: '10000000-0000-4000-8000-000000000001',
        agentId: '10000000-0000-4000-8000-000000000002',
        toolName: 'helper_run_cancel',
        payload: {
          subprocess_id: '10000000-0000-4000-8000-000000000007',
          owner_employee_id: '10000000-0000-4000-8000-000000000099',
        },
        runtime,
      },
      {} as never
    )

    expect(JSON.parse(result)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(executeCancelSpy).not.toHaveBeenCalled()
  })

  it('returns an existing completed terminal winner without pretending cancellation won', async () => {
    vi.spyOn(coreEngineSubprocessAuthority, 'executeCancel').mockResolvedValue({
      status: 'already_terminal',
      resultId: '10000000-0000-4000-8000-000000000010',
      subprocessId: '10000000-0000-4000-8000-000000000007',
      cancellationVersion: 0,
      idempotencyKey: 'cancel-idempotency-key',
      correlationId: 'cancel-correlation-id',
      runtimeAbort: 'not_requested',
    })

    const result = await executeCanonicalAgentTool(
      {
        tenantId: '10000000-0000-4000-8000-000000000001',
        agentId: '10000000-0000-4000-8000-000000000002',
        toolName: 'helper_run_cancel',
        payload: { subprocess_id: '10000000-0000-4000-8000-000000000007' },
        runtime,
      },
      {} as never
    )

    expect(JSON.parse(result)).toMatchObject({
      subprocess: { status: 'already_terminal', resultId: '10000000-0000-4000-8000-000000000010' },
    })
  })
})
