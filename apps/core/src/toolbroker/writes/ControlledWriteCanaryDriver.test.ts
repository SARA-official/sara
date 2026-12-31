import { describe, expect, it, vi } from 'vitest'
import {
  CONTROLLED_WRITE_CANARY_PREFIX,
  ControlledWriteCanaryDriver,
  type ControlledWriteCanaryInput,
  type ControlledWriteCanaryPort,
} from './ControlledWriteCanaryDriver'

const input: ControlledWriteCanaryInput = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  actorId: '22222222-2222-4222-8222-222222222222',
  activeHatId: '33333333-3333-4333-8333-333333333333',
  connectionId: '44444444-4444-4444-8444-444444444444',
  capabilityId: 'uconnector.governed-write',
  capabilityVersion: '1.0.0',
  expectedDecisionId: '55555555-5555-4555-8555-555555555555',
  providerKey: 'dolibarr',
  resourceKey: 'agendaevents',
  runId: `${CONTROLLED_WRITE_CANARY_PREFIX}-TEST-66666666-6666-4666-8666-666666666666`,
  startsAt: '2026-07-15T08:00:00.000Z',
  endsAt: '2026-07-15T08:15:00.000Z',
}

function port(): ControlledWriteCanaryPort {
  let exists = false
  let disabled = false
  let sequence = 0
  const operations = new Map<string, 'create' | 'delete'>()
  return {
    assertScope: vi.fn(async () => ({
      tenant_id: input.tenantId,
      actor_id: input.actorId,
      active_hat_id: input.activeHatId,
      connection_id: input.connectionId,
      provider_key: input.providerKey,
      resource_key: input.resourceKey,
      capability: {
        id: input.capabilityId,
        version: input.capabilityVersion,
        operations: ['create', 'delete'],
        risk: 'governed_write' as const,
      },
      rollout: {
        stage: 'canary' as const,
        decision_id: input.expectedDecisionId,
        scorecard_id: 'scorecard-1',
        emergency_disabled: false,
      },
    })),
    prepareAndConfirmMutation: vi.fn(async (request) => {
      sequence += 1
      const proposalId = `${request.operation}-proposal-${sequence}`
      operations.set(proposalId, request.operation)
      return { proposal_id: proposalId, command_id: `${request.operation}-command-${sequence}` }
    }),
    executeConfirmedMutation: vi.fn(async (request) => {
      const operation = operations.get(request.proposalId)
      if (!operation) throw new Error(`Missing operation for ${request.proposalId}.`)
      if (disabled) {
        return {
          status: 'failed' as const,
          proposal_id: request.proposalId,
          command_id: request.commandId,
          external_ref: 'agenda-1',
          provider_mutation_dispatched: false,
          replayed: false,
        }
      }
      exists = operation === 'create'
      return {
        status: 'succeeded' as const,
        proposal_id: request.proposalId,
        command_id: request.commandId,
        external_ref: 'agenda-1',
        provider_mutation_dispatched: true,
        replayed: false,
      }
    }),
    readByRunId: vi.fn(async () =>
      exists ? [{ external_ref: 'agenda-1', title: input.runId }] : []
    ),
    retryExactCommand: vi.fn(async (request) => ({
      status: 'succeeded' as const,
      proposal_id: request.proposalId,
      command_id: request.commandId,
      external_ref: 'agenda-1',
      provider_mutation_dispatched: false,
      replayed: true,
    })),
    verifyLinkage: vi.fn(async (request) => ({
      valid: true,
      proposal_id: request.proposalId,
      command_id: request.commandId,
      audit_id: `audit:${request.commandId}`,
      action_log_id: `action:${request.commandId}`,
      external_ref: 'agenda-1',
    })),
    transitionRollout: vi.fn(async (request) => {
      disabled = request.emergencyDisabled
      return {
        stage: request.toStage,
        decision_id: request.phase === 'disable' ? 'decision-disabled' : 'decision-restored',
        scorecard_id: request.scorecardId,
        emergency_disabled: request.emergencyDisabled,
      }
    }),
  }
}

describe('ControlledWriteCanaryDriver', () => {
  it('is plan-only by default and requires every bounded standalone-event input', async () => {
    const adapter = port()
    const result = await new ControlledWriteCanaryDriver(adapter).run(input)

    expect(result).toMatchObject({
      mode: 'plan',
      run_id: input.runId,
      resource_key: 'agendaevents',
      starts_at: input.startsAt,
      ends_at: input.endsAt,
      live_provider_mutation_executed: false,
    })
    expect(adapter.assertScope).not.toHaveBeenCalled()
    expect(() =>
      new ControlledWriteCanaryDriver(adapter).plan({ ...input, resourceKey: 'customers' as never })
    ).toThrow(/restricted to agendaevents/i)
    expect(() =>
      new ControlledWriteCanaryDriver(adapter).plan({
        ...input,
        endsAt: '2026-07-15T09:00:00.000Z',
      })
    ).toThrow(/30 minutes/i)
  })

  it('proves audit linkage, non-dispatching retry, disable fence, restoration, and compensation', async () => {
    const adapter = port()
    const result = await new ControlledWriteCanaryDriver(adapter).run({ ...input, execute: true })

    expect(result).toMatchObject({
      mode: 'execute',
      external_ref: 'agenda-1',
      final_decision_id: 'decision-restored',
    })
    expect(adapter.verifyLinkage).toHaveBeenCalledTimes(3)
    expect(adapter.retryExactCommand).toHaveBeenCalledOnce()
    expect(adapter.transitionRollout).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ phase: 'disable', emergencyDisabled: true })
    )
    expect(adapter.transitionRollout).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        phase: 'restore',
        toStage: 'canary',
        scorecardId: 'scorecard-1',
        expectedDecisionId: 'decision-disabled',
      })
    )
    expect(adapter.prepareAndConfirmMutation).toHaveBeenCalledTimes(3)
    expect(adapter.executeConfirmedMutation).toHaveBeenCalledTimes(3)
  })

  it('restores rollout state and compensates in finally when the disable probe throws', async () => {
    const adapter = port()
    const original = vi.mocked(adapter.executeConfirmedMutation).getMockImplementation()
    if (!original) throw new Error('Expected a canary execution implementation.')
    vi.mocked(adapter.executeConfirmedMutation)
      .mockImplementationOnce(original)
      .mockImplementationOnce(async () => {
        throw new Error('blocked probe transport failed')
      })
      .mockImplementation(original)

    await expect(
      new ControlledWriteCanaryDriver(adapter).run({ ...input, execute: true })
    ).rejects.toThrow('blocked probe transport failed')
    expect(adapter.transitionRollout).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: 'restore', emergencyDisabled: false })
    )
    expect(adapter.prepareAndConfirmMutation).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation: 'delete', targetExternalRef: 'agenda-1' })
    )
  })

  it('fails closed when durable audit linkage is incomplete and still compensates', async () => {
    const adapter = port()
    vi.mocked(adapter.verifyLinkage).mockResolvedValueOnce({
      valid: false,
      proposal_id: 'create-proposal-1',
      command_id: 'create-command-1',
      audit_id: null,
      action_log_id: null,
      external_ref: 'agenda-1',
    })

    await expect(
      new ControlledWriteCanaryDriver(adapter).run({ ...input, execute: true })
    ).rejects.toMatchObject({ code: 'CANARY_AUDIT_LINKAGE_INVALID' })
    expect(adapter.prepareAndConfirmMutation).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation: 'delete', targetExternalRef: 'agenda-1' })
    )
  })
})
