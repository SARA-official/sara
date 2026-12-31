import { describe, expect, it, vi } from 'vitest'
import type {
  ClaimToolBrokerWriteResult,
  StoredToolBrokerWriteBundle,
  ToolBrokerWriteArtifactRepository,
} from '../../toolbroker/writes/ToolBrokerWriteArtifactStore'
import {
  TOOL_BROKER_WRITE_LIMITS,
  buildToolBrokerWriteCompensation,
  type ToolBrokerGovernedWriteResult,
} from '../../toolbroker/writes/contracts'
import type { ToolBrokerWritePreconditionValidatorPort } from '../../toolbroker/writes/ToolBrokerWritePreconditionValidator'
import { ToolBrokerWriteError } from '../../toolbroker/writes/errors'
import {
  CoreEngineControlledWriteExecutor,
  type CoreEngineGovernedWritePort,
} from './ToolBrokerControlledWriteExecutor'

const tenantId = '11111111-1111-4111-8111-111111111111'
const proposalId = '22222222-2222-4222-8222-222222222222'
const commandId = '33333333-3333-4333-8333-333333333333'
const actorId = '44444444-4444-4444-8444-444444444444'
const hatId = '55555555-5555-4555-8555-555555555555'

function bundle(
  status: StoredToolBrokerWriteBundle['proposal']['status'] = 'confirmed'
): StoredToolBrokerWriteBundle {
  return {
    proposal: {
      schema: 'sara.toolbroker.write-proposal.v1' as const,
      id: proposalId,
      tenant_id: tenantId,
      created_by: { type: 'agent' as const, id: actorId },
      origin: {
        source: 'chat' as const,
        requested_by_user_id: actorId,
        active_hat_id: hatId,
        agent_session_id: null,
        agent_session_run_id: null,
        thread_id: null,
        user_message_id: null,
        broker_run_id: null,
        tool_session_id: null,
        trace_id: null,
        intent_text: 'Update object one.',
        selected_refs: ['object:1'],
        evidence_refs: [],
      },
      capability: {
        id: 'dynamic.write',
        version: '1.0.0',
        graph_snapshot_id: '66666666-6666-4666-8666-666666666666',
        graph_hash: 'a'.repeat(64),
      },
      target: {
        provider_key: 'dynamic',
        connection_id: '77777777-7777-4777-8777-777777777777',
        resource_key: 'objects',
        action_key: 'object.update',
      },
      risk: 'external' as const,
      confirmation_policy: {
        version: 'sara.toolbroker.write-policy.v1' as const,
        gate: 'proposal_required' as const,
        explicit_human_confirmation_required: true as const,
        reason: 'External write confirmation required.',
        hash: 'b'.repeat(64),
      },
      status,
      parameters: { value: 'new' },
      preconditions: {
        expected_decision_id: commandId,
        expected_write_authorization_revision: 1,
        compensation: buildToolBrokerWriteCompensation('update'),
      },
      preview: { summary: 'Update object.', changes: [], warnings: [], affected_refs: [] },
      idempotency_key: 'proposal-idempotency',
      proposal_hash: 'c'.repeat(64),
      expires_at: '2026-07-13T09:00:00.000Z',
      confirmed_by: { type: 'human' as const, id: actorId },
      confirmed_at: '2026-07-13T08:00:00.000Z',
      cancelled_by: null,
      cancelled_at: null,
      created_at: '2026-07-13T08:00:00.000Z',
      updated_at: '2026-07-13T08:00:00.000Z',
    },
    command: {
      schema: 'sara.toolbroker.write-command.v1' as const,
      id: commandId,
      tenant_id: tenantId,
      proposal_id: proposalId,
      status: status === 'succeeded' ? ('succeeded' as const) : ('confirmed' as const),
      idempotency_key: 'toolbroker-write:proposal',
      command_hash: 'd'.repeat(64),
      action_log_id: status === 'succeeded' ? actorId : null,
      trace_id: status === 'succeeded' ? hatId : null,
      result: status === 'succeeded' ? { provider_status: 200 } : null,
      error: null,
      provider_request_started_at: null,
      completed_at: status === 'succeeded' ? '2026-07-13T08:01:00.000Z' : null,
      created_at: '2026-07-13T08:00:00.000Z',
      updated_at: '2026-07-13T08:00:00.000Z',
    },
    mechanics: {
      kind: 'uconnector' as const,
      connection_id: '77777777-7777-4777-8777-777777777777',
      activation_id: '88888888-8888-4888-8888-888888888888',
      operation_binding_id: '99999999-9999-4999-8999-999999999999',
      operation_role: 'update' as const,
      credential_revision: 1,
      write_authorization_revision: 1,
      auth_config_fingerprint: 'auth-v1',
      activation_updated_at: '2026-07-13T08:00:00.000Z',
      binding_updated_at: '2026-07-13T08:00:00.000Z',
      target_record_id: null,
      target_record_payload_hash: null,
      target_external_id: 'object-1',
      provider_payload: { value: 'new' },
    },
  } satisfies StoredToolBrokerWriteBundle
}

function repository(initial = bundle()) {
  let current = initial
  let claimed = false
  const repo: ToolBrokerWriteArtifactRepository = {
    create: vi.fn(),
    get: vi.fn(async () => current),
    confirm: vi.fn(),
    cancel: vi.fn(),
    expire: vi.fn(async () => {
      current = bundle('expired')
      return current
    }),
    markStale: vi.fn(async () => {
      current = bundle('stale')
      return current
    }),
    recoverStaleExecution: vi.fn(async () => {
      if (current.command?.status === 'executing') {
        current.proposal.status = 'ambiguous'
        current.command.status = 'ambiguous'
        current.command.result = {
          provider_outcome: 'unknown',
          automatic_retry_allowed: false,
        }
      }
      return current
    }),
    claim: vi.fn(async (): Promise<ClaimToolBrokerWriteResult> => {
      if (current.command?.status === 'succeeded') return { kind: 'replay', bundle: current }
      if (claimed) return { kind: 'in_progress', bundle: current }
      claimed = true
      return {
        kind: 'claimed',
        bundle: current,
        actionLogId: actorId,
        traceId: hatId,
      }
    }),
    finalize: vi.fn(async ({ result }) => {
      current = bundle(result.outcome === 'succeeded' ? 'succeeded' : result.outcome)
      if (current.command) {
        current.command.status = result.outcome
        current.command.result = result.safe_result
        current.command.error = result.safe_error
      }
      return current
    }),
  }
  return repo
}

const validValidator: ToolBrokerWritePreconditionValidatorPort = {
  validate: vi.fn(async () => ({ valid: true, issues: [] })),
}

const success: ToolBrokerGovernedWriteResult = {
  outcome: 'succeeded',
  external_ref: 'object-1',
  safe_result: { provider_status: 200 },
  safe_error: null,
}

describe('CoreEngineControlledWriteExecutor', () => {
  it('is disabled by default and cannot dispatch a provider mutation', async () => {
    const port: CoreEngineGovernedWritePort = { execute: vi.fn(async () => success) }
    const executor = new CoreEngineControlledWriteExecutor(repository(), validValidator, port)
    await expect(
      executor.execute({
        tenantId,
        proposalId,
        expectedProposalHash: 'c'.repeat(64),
        expectedCommandId: commandId,
        executionActor: { type: 'human', id: actorId },
        hatId,
      })
    ).rejects.toMatchObject({ code: 'WRITE_EXECUTION_DISABLED' })
    expect(port.execute).not.toHaveBeenCalled()
  })

  it('fails closed on stale preconditions before claiming or dispatching', async () => {
    const repo = repository()
    const port: CoreEngineGovernedWritePort = { execute: vi.fn(async () => success) }
    const validator: ToolBrokerWritePreconditionValidatorPort = {
      validate: vi.fn(async () => ({
        valid: false,
        issues: [{ code: 'CREDENTIAL_ROTATED', field: 'credential_revision', message: 'changed' }],
      })),
    }
    const executor = new CoreEngineControlledWriteExecutor(repo, validator, port, {
      executionEnabled: true,
      clock: { now: () => new Date('2026-07-13T08:10:00.000Z') },
    })
    await expect(
      executor.execute({
        tenantId,
        proposalId,
        expectedProposalHash: 'c'.repeat(64),
        expectedCommandId: commandId,
        executionActor: { type: 'agent', id: actorId },
        hatId,
      })
    ).rejects.toMatchObject({ code: 'WRITE_REVALIDATION_FAILED' })
    expect(repo.markStale).toHaveBeenCalledOnce()
    expect(repo.claim).not.toHaveBeenCalled()
    expect(port.execute).not.toHaveBeenCalled()
  })

  it('revalidates again after claim and finalizes a raced change without provider dispatch', async () => {
    const repo = repository()
    const port: CoreEngineGovernedWritePort = { execute: vi.fn(async () => success) }
    const validator: ToolBrokerWritePreconditionValidatorPort = {
      validate: vi
        .fn()
        .mockResolvedValueOnce({ valid: true, issues: [] })
        .mockResolvedValueOnce({
          valid: false,
          issues: [{ code: 'ROLLOUT_DECISION_CHANGED', field: 'rollout', message: 'changed' }],
        }),
    }
    const executor = new CoreEngineControlledWriteExecutor(repo, validator, port, {
      executionEnabled: true,
      clock: { now: () => new Date('2026-07-13T08:10:00.000Z') },
    })

    await expect(
      executor.execute({
        tenantId,
        proposalId,
        expectedProposalHash: 'c'.repeat(64),
        expectedCommandId: commandId,
        executionActor: { type: 'human', id: actorId },
        hatId,
      })
    ).rejects.toMatchObject({ code: 'WRITE_REVALIDATION_FAILED' })
    expect(validator.validate).toHaveBeenCalledTimes(2)
    expect(repo.finalize).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({
          outcome: 'failed',
          safe_result: expect.objectContaining({ provider_dispatch_started: false }),
        }),
      })
    )
    expect(port.execute).not.toHaveBeenCalled()
  })

  it('rejects stale proposal hashes and command ids before revalidation or dispatch', async () => {
    const repo = repository()
    const validator: ToolBrokerWritePreconditionValidatorPort = {
      validate: vi.fn(async () => ({ valid: true, issues: [] })),
    }
    const port: CoreEngineGovernedWritePort = { execute: vi.fn(async () => success) }
    const executor = new CoreEngineControlledWriteExecutor(repo, validator, port, {
      executionEnabled: true,
    })

    await expect(
      executor.execute({
        tenantId,
        proposalId,
        expectedProposalHash: '0'.repeat(64),
        expectedCommandId: commandId,
        executionActor: { type: 'human', id: actorId },
        hatId,
      })
    ).rejects.toMatchObject({ code: 'WRITE_PROPOSAL_CHANGED' })
    await expect(
      executor.execute({
        tenantId,
        proposalId,
        expectedProposalHash: 'c'.repeat(64),
        expectedCommandId: '99999999-9999-4999-8999-999999999999',
        executionActor: { type: 'human', id: actorId },
        hatId,
      })
    ).rejects.toMatchObject({ code: 'WRITE_COMMAND_CHANGED' })
    expect(validator.validate).not.toHaveBeenCalled()
    expect(repo.claim).not.toHaveBeenCalled()
    expect(port.execute).not.toHaveBeenCalled()
  })

  it('expires an elapsed proposal instead of relabeling it as stale', async () => {
    const repo = repository()
    const port: CoreEngineGovernedWritePort = { execute: vi.fn(async () => success) }
    const validator: ToolBrokerWritePreconditionValidatorPort = {
      validate: vi.fn(async () => ({
        valid: false,
        issues: [{ code: 'PROPOSAL_EXPIRED', field: 'expires_at', message: 'expired' }],
      })),
    }
    const executor = new CoreEngineControlledWriteExecutor(repo, validator, port, {
      executionEnabled: true,
      clock: { now: () => new Date('2026-07-13T09:10:00.000Z') },
    })
    await expect(
      executor.execute({
        tenantId,
        proposalId,
        expectedProposalHash: 'c'.repeat(64),
        expectedCommandId: commandId,
        executionActor: { type: 'human', id: actorId },
        hatId,
      })
    ).rejects.toMatchObject({ code: 'WRITE_PROPOSAL_EXPIRED' })
    expect(repo.expire).toHaveBeenCalledOnce()
    expect(repo.markStale).not.toHaveBeenCalled()
    expect(repo.claim).not.toHaveBeenCalled()
    expect(port.execute).not.toHaveBeenCalled()
  })

  it('dispatches once and replays the completed command without a second provider call', async () => {
    const repo = repository()
    const port: CoreEngineGovernedWritePort = { execute: vi.fn(async () => success) }
    const executor = new CoreEngineControlledWriteExecutor(repo, validValidator, port, {
      executionEnabled: true,
      clock: { now: () => new Date('2026-07-13T08:10:00.000Z') },
    })
    const request = {
      tenantId,
      proposalId,
      expectedProposalHash: 'c'.repeat(64),
      expectedCommandId: commandId,
      executionActor: { type: 'human' as const, id: actorId },
      hatId,
    }
    await expect(executor.execute(request)).resolves.toMatchObject({
      command: { status: 'succeeded' },
    })
    await expect(executor.execute(request)).resolves.toMatchObject({
      command: { status: 'succeeded' },
    })
    expect(port.execute).toHaveBeenCalledOnce()
    expect(port.execute).toHaveBeenCalledWith(
      expect.objectContaining({ expectedDecisionId: commandId })
    )
  })

  it('records thrown provider outcomes as ambiguous and never retries automatically', async () => {
    const repo = repository()
    const port: CoreEngineGovernedWritePort = {
      execute: vi.fn(async () => {
        throw new Error('socket closed after request send')
      }),
    }
    const executor = new CoreEngineControlledWriteExecutor(repo, validValidator, port, {
      executionEnabled: true,
      clock: { now: () => new Date('2026-07-13T08:10:00.000Z') },
    })
    const result = await executor.execute({
      tenantId,
      proposalId,
      expectedProposalHash: 'c'.repeat(64),
      expectedCommandId: commandId,
      executionActor: { type: 'human', id: actorId },
      hatId,
    })
    expect(result.command).toMatchObject({
      status: 'ambiguous',
      result: { automatic_retry_allowed: false },
    })
    expect(port.execute).toHaveBeenCalledOnce()
  })

  it('records a dispatch-fence rejection as failed, never as an ambiguous provider outcome', async () => {
    const repo = repository()
    const port: CoreEngineGovernedWritePort = {
      execute: vi.fn(async () => {
        throw new ToolBrokerWriteError(
          'WRITE_REVALIDATION_FAILED',
          'rollout changed under dispatch fence'
        )
      }),
    }
    const executor = new CoreEngineControlledWriteExecutor(repo, validValidator, port, {
      executionEnabled: true,
      clock: { now: () => new Date('2026-07-13T08:10:00.000Z') },
    })

    await expect(
      executor.execute({
        tenantId,
        proposalId,
        expectedProposalHash: 'c'.repeat(64),
        expectedCommandId: commandId,
        executionActor: { type: 'human', id: actorId },
        hatId,
      })
    ).rejects.toMatchObject({ code: 'WRITE_REVALIDATION_FAILED' })
    expect(repo.finalize).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({
          outcome: 'failed',
          safe_result: expect.objectContaining({ provider_dispatch_started: false }),
        }),
      })
    )
  })

  it('recovers an abandoned executing command as ambiguous without provider replay', async () => {
    const repo = repository()
    const running = bundle()
    running.proposal.status = 'executing'
    if (running.command) {
      running.command.status = 'executing'
      running.command.provider_request_started_at = '2026-07-13T07:00:00.000Z'
    }
    vi.mocked(repo.claim).mockResolvedValueOnce({ kind: 'in_progress', bundle: running })
    vi.mocked(repo.recoverStaleExecution).mockResolvedValueOnce({
      ...running,
      proposal: { ...running.proposal, status: 'ambiguous' },
      command: running.command ? { ...running.command, status: 'ambiguous' } : null,
    })
    const port: CoreEngineGovernedWritePort = { execute: vi.fn(async () => success) }
    const executor = new CoreEngineControlledWriteExecutor(repo, validValidator, port, {
      executionEnabled: true,
      clock: { now: () => new Date('2026-07-13T08:10:00.000Z') },
    })

    await expect(
      executor.execute({
        tenantId,
        proposalId,
        expectedProposalHash: 'c'.repeat(64),
        expectedCommandId: commandId,
        executionActor: { type: 'human', id: actorId },
        hatId,
      })
    ).resolves.toMatchObject({ command: { status: 'ambiguous' } })
    expect(port.execute).not.toHaveBeenCalled()
  })

  it('finalizes an invalid provider result as ambiguous instead of leaving it executing', async () => {
    const repo = repository()
    const port: CoreEngineGovernedWritePort = {
      execute: vi.fn(
        async (): Promise<ToolBrokerGovernedWriteResult> => ({
          outcome: 'succeeded',
          external_ref: 'object-1',
          safe_result: { oversized: 'x'.repeat(TOOL_BROKER_WRITE_LIMITS.resultBytes + 1) },
          safe_error: null,
        })
      ),
    }
    const executor = new CoreEngineControlledWriteExecutor(repo, validValidator, port, {
      executionEnabled: true,
      clock: { now: () => new Date('2026-07-13T08:10:00.000Z') },
    })
    const result = await executor.execute({
      tenantId,
      proposalId,
      expectedProposalHash: 'c'.repeat(64),
      expectedCommandId: commandId,
      executionActor: { type: 'human', id: actorId },
      hatId,
    })
    expect(result.command).toMatchObject({
      status: 'ambiguous',
      result: { automatic_retry_allowed: false },
    })
    expect(repo.finalize).toHaveBeenCalledOnce()
  })
})
