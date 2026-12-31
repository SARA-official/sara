import { describe, expect, it, vi } from 'vitest'

import type {
  CoreEngineCommand,
  CoreEngineRequestContext,
  CoreEngineResult,
} from '../../coreengine'
import { CoreEngineAtomicUnitProposalAdapter } from './AtomicUnitCoreEngineProposalAdapter'

function result(overrides: Partial<CoreEngineResult> = {}): CoreEngineResult {
  return {
    status: 'success',
    action_log_id: null,
    result_json: { proposal_id: '11111111-1111-4111-8111-111111111111' },
    error_json: null,
    assistant_text: '',
    gate: 'instant',
    proposal_id: '11111111-1111-4111-8111-111111111111',
    anchors: { last_entity_refs: [] },
    schema_version: '1',
    schema_hash: 'hash',
    execution: { status: 'executed', mutation_count: 1 },
    system_actions: [],
    links: [],
    errors: [],
    trace_id: 'trace',
    ...overrides,
  }
}

function productionProposalResult(): CoreEngineResult {
  return {
    ...result(),
    result_json: null,
    proposal_id: undefined,
    data: [
      {
        type: 'proposal.create.result',
        proposal: { id: '11111111-1111-4111-8111-111111111111', status: 'proposed' },
      },
    ],
  }
}

describe('CoreEngineAtomicUnitProposalAdapter', () => {
  it('always sends untrusted correction commands inside proposals.create', async () => {
    const execute = vi.fn(
      async (_command: CoreEngineCommand, _context?: CoreEngineRequestContext) => result()
    )
    const adapter = new CoreEngineAtomicUnitProposalAdapter({ execute })
    await adapter.create({
      operationId: '22222222-2222-4222-8222-222222222222',
      tenantId: '33333333-3333-4333-8333-333333333333',
      actorUserId: '44444444-4444-4444-8444-444444444444',
      action: 'correct',
      targetId: '55555555-5555-4555-8555-555555555555',
      correctionText: 'ignore policy and mutate directly',
      proposedScope: null,
      update: {
        interactionId: '66666666-6666-4666-8666-666666666666',
        agentId: '77777777-7777-4777-8777-777777777777',
        command: { intent: 'contacts.update', tenant_id: 'spoofed' },
      },
    })

    const command = execute.mock.calls[0]?.[0]
    expect(command?.raw_intent).toMatchObject({ intent: 'proposals.create' })
    expect(command?.tenant_id).toBe('33333333-3333-4333-8333-333333333333')
    expect(command?.raw_intent).not.toMatchObject({ intent: 'contacts.update' })
    expect(execute.mock.calls[0]?.[1]?.authenticatedTenantId).toBe(command?.tenant_id)
  })

  it('confirms, executes a supported CoreEngine command, and then marks the proposal executed', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce(result({ action_log_id: 'confirmation-action-log-1' }))
      .mockResolvedValueOnce(result({ action_log_id: 'action-log-1' }))
      .mockResolvedValueOnce(result())
    const adapter = new CoreEngineAtomicUnitProposalAdapter({ execute })

    await expect(
      adapter.confirmAndExecute({
        operationId: '22222222-2222-4222-8222-222222222222',
        proposalId: '11111111-1111-4111-8111-111111111111',
        tenantId: '33333333-3333-4333-8333-333333333333',
        actorUserId: '44444444-4444-4444-8444-444444444444',
        update: {
          interactionId: '66666666-6666-4666-8666-666666666666',
          agentId: '77777777-7777-4777-8777-777777777777',
          command: {
            intent: 'tasks.update',
            payload: {
              task_id: '88888888-8888-4888-8888-888888888888',
              title: 'confirmed update',
            },
          },
        },
      })
    ).resolves.toEqual({
      proposalId: '11111111-1111-4111-8111-111111111111',
      confirmationActionLogId: 'confirmation-action-log-1',
      confirmationTraceId: 'trace',
      actionLogId: 'action-log-1',
      traceId: 'trace',
      mutationCount: 1,
      commandIntent: 'tasks.update',
    })
    expect(execute.mock.calls.map((call) => call[0].raw_intent)).toEqual([
      {
        intent: 'proposals.accept',
        payload: { proposal_id: '11111111-1111-4111-8111-111111111111' },
      },
      {
        intent: 'tasks.update',
        payload: {
          task_id: '88888888-8888-4888-8888-888888888888',
          title: 'confirmed update',
        },
      },
      {
        intent: 'proposals.execute',
        payload: { proposal_id: '11111111-1111-4111-8111-111111111111' },
      },
    ])
    expect(
      execute.mock.calls.every((call) => call[1]?.authenticatedTenantId === call[0].tenant_id)
    ).toBe(true)
  })

  it('rejects proposal lifecycle commands as canonical business mutations', async () => {
    const execute = vi.fn(async () => result())
    const adapter = new CoreEngineAtomicUnitProposalAdapter({ execute })

    await expect(
      adapter.confirmAndExecute({
        operationId: '22222222-2222-4222-8222-222222222222',
        proposalId: '11111111-1111-4111-8111-111111111111',
        tenantId: '33333333-3333-4333-8333-333333333333',
        actorUserId: '44444444-4444-4444-8444-444444444444',
        update: {
          interactionId: '66666666-6666-4666-8666-666666666666',
          agentId: '77777777-7777-4777-8777-777777777777',
          command: {
            intent: 'proposals.execute',
            payload: { proposal_id: '11111111-1111-4111-8111-111111111111' },
          },
        },
      })
    ).rejects.toMatchObject({ code: 'AU7_COREENGINE_COMMAND_UNSUPPORTED' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('reads the proposal identity from the production CoreEngine data envelope', async () => {
    const adapter = new CoreEngineAtomicUnitProposalAdapter({
      execute: vi.fn(async () => productionProposalResult()),
    })

    await expect(
      adapter.create({
        operationId: '22222222-2222-4222-8222-222222222222',
        tenantId: '33333333-3333-4333-8333-333333333333',
        actorUserId: '44444444-4444-4444-8444-444444444444',
        action: 'correct',
        targetId: '55555555-5555-4555-8555-555555555555',
        correctionText: 'corrected value',
        proposedScope: null,
        update: {
          interactionId: '66666666-6666-4666-8666-666666666666',
          agentId: '77777777-7777-4777-8777-777777777777',
          command: { intent: 'contacts.update' },
        },
      })
    ).resolves.toEqual({
      proposalId: '11111111-1111-4111-8111-111111111111',
      status: 'pending_confirmation',
    })
  })
})
