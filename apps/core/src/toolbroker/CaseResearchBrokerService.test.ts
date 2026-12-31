import { describe, expect, it, vi } from 'vitest'

import {
  CaseResearchBrokerService,
  parseCaseResearchRereadMetadata,
} from './CaseResearchBrokerService'
import { ToolBrokerError } from './errors/ToolBrokerError'
import type { ToolBrokerEffectiveRollout } from './rollout/ToolBrokerRolloutService'

function runLedger(existing?: {
  status: string
  result_json?: unknown
  requested_by?: string | null
  agent_session_run_id?: string | null
  resolved_result?: unknown | null
  refresh_run?: { status: 'planning' | 'executing'; re_read_at: string }
}) {
  const initialState: Record<string, any> = {
    id: 'broker-run-1',
    trace_id: 'trace-1',
    status: existing?.status ?? 'created',
    result_json: existing?.result_json ?? null,
    requested_by: existing?.requested_by ?? null,
    agent_session_run_id:
      existing && Object.prototype.hasOwnProperty.call(existing, 'agent_session_run_id')
        ? existing.agent_session_run_id
        : 'agent-run-1',
    execution_snapshot_json: {
      server_run_lineage: {
        schema: 'sara.toolbroker.server-run-lineage.v1',
        kind: 'agent_session_run',
        run_id: 'agent-run-1',
      },
    },
  }
  const states = new Map<string, Record<string, any>>([[initialState.id, initialState]])
  let createCount = 0
  const ledger = {
    state: initialState,
    createOrReplay: vi.fn(async (input: any) => {
      createCount += 1
      if (createCount === 1) return { run: { ...initialState }, fresh: !existing }
      const id = `broker-run-${createCount}`
      const state = {
        id,
        trace_id: `trace-${createCount}`,
        status: existing?.refresh_run?.status ?? input.initialStatus ?? 'created',
        result_json: null,
        requested_by: input.requestedBy ?? null,
        agent_session_run_id: input.agentSessionRunId ?? null,
        execution_snapshot_json: {
          ...(existing?.refresh_run
            ? {
                case_research_reread: {
                  ...input.executionSnapshot.case_research_reread,
                  re_read_at: existing.refresh_run.re_read_at,
                },
              }
            : (input.executionSnapshot ?? {})),
          ...(input.agentSessionRunId
            ? {
                server_run_lineage: {
                  schema: 'sara.toolbroker.server-run-lineage.v1',
                  kind: 'agent_session_run',
                  run_id: input.agentSessionRunId,
                },
              }
            : {}),
        },
      }
      states.set(id, state)
      return { run: { ...state }, fresh: !existing?.refresh_run }
    }),
    resolvePersistedResult: vi.fn(async (input: any) => {
      const state = states.get(input.runId)
      if (!state) return null
      if ((state.requested_by ?? null) !== input.requestedBy) return null
      if (
        input.requestedBy === null &&
        (input.serverRunLineage?.kind !== 'agent_session_run' ||
          input.serverRunLineage.runId !== state.agent_session_run_id)
      )
        return null
      return existing && Object.prototype.hasOwnProperty.call(existing, 'resolved_result')
        ? existing.resolved_result
        : null
    }),
    transition: vi.fn(async (input: any) => {
      const state = states.get(input.runId)
      if (!state) throw new Error('missing broker run')
      state.status = input.to
      if (input.result !== undefined) state.result_json = input.result
      return { ...state }
    }),
    appendEvent: vi.fn(async () => ({})),
    isCancellationRequested: vi.fn(async () => false),
  }
  return ledger
}

function persistenceEnvelope() {
  return {
    schema: 'sara.toolbroker.persistence-partial.v1',
    partial: true,
    status: 'partial',
    backing: {
      schema: 'sara.toolbroker.result-backing-reference.v1',
      asset_version_id: '11111111-1111-4111-8111-111111111111',
      sha256: 'a'.repeat(64),
      size_bytes: 70_000,
      expires_at: '2026-10-28T00:00:00.000Z',
      retention_policy: 'tool-broker-result-30d-v1',
    },
  }
}

function rolloutGate() {
  return {
    assertExecutionAllowed: vi.fn(
      async (
        _tenantId: string,
        capabilityId: string,
        version: string
      ): Promise<ToolBrokerEffectiveRollout> => ({
        capability_id: capabilityId,
        capability_version: version,
        managed: false,
        stage: null,
        execution_allowed: true,
        emergency_disabled: false,
        decision_id: null,
        reason: null,
      })
    ),
  }
}

function planner() {
  return {
    createRun: vi.fn(async () => ({ id: 'planner-run-1', status: 'queued', coverage: {} })),
    processQueuedRun: vi.fn(async () => ({
      shouldContinue: false,
      retryAfterMs: null,
      run: {
        id: 'planner-run-1',
        status: 'completed',
        coverage: { source_chain_count: 1 },
        nodes: [{ node_key: 'persist_dossier' }],
      },
    })),
    requestCancellation: vi.fn(async () => ({})),
  }
}

function db() {
  const chain: any = {
    selectFrom: vi.fn(() => chain),
    select: vi.fn(() => chain),
    where: vi.fn(() => chain),
    executeTakeFirst: vi.fn(async () => ({
      status: 'completed',
      output_json: {
        dossier_ref: 'evidence_dossier:11111111-1111-4111-8111-111111111111',
        dossier_status: 'completed',
      },
      error_json: null,
    })),
  }
  return chain
}

const request = {
  tenantId: 'tenant-1',
  agentSessionRunId: 'agent-run-1',
  goal: 'Verify the document state.',
  start_refs: ['email_message:11111111-1111-4111-8111-111111111111'],
  claims: [
    {
      claim_key: 'document_exists',
      claim_type: 'document_state' as const,
      predicate: 'exists' as const,
      statement: 'The document exists.',
      evidence_refs: ['email_message:11111111-1111-4111-8111-111111111111'],
    },
  ],
}

describe('CaseResearchBrokerService', () => {
  it('rejects non-canonical re-read timestamps in persisted metadata', () => {
    expect(
      parseCaseResearchRereadMetadata({
        case_research_reread: {
          schema: 'sara.toolbroker.case-research-reread.v1',
          root_broker_run_id: 'broker-run-1',
          prior_broker_run_id: 'broker-run-1',
          generation: 1,
          re_read_at: '2026-09-28T09:22:00Z',
          stored_result_reused: false,
        },
      })
    ).toBeNull()
  })

  it('runs the exact-reference WorkPlanner plan and persists only the durable dossier result', async () => {
    const ledger = runLedger()
    const workPlanner = planner()
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rolloutGate() as any
    )
    const onProgress = vi.fn()

    const output = await service.research({ ...request, onProgress })

    expect(output).toMatchObject({
      status: 'completed',
      dossier_ref: 'evidence_dossier:11111111-1111-4111-8111-111111111111',
      replayed: false,
    })
    expect(workPlanner.createRun).toHaveBeenCalledWith(
      expect.objectContaining({ parentBrokerRunId: 'broker-run-1' })
    )
    const terminal = ledger.transition.mock.calls.find(([input]) => input.to === 'completed')?.[0]
    expect(terminal.result).toEqual(
      expect.objectContaining({
        workplanner_run_id: 'planner-run-1',
        dossier_ref: 'evidence_dossier:11111111-1111-4111-8111-111111111111',
      })
    )
    expect(JSON.stringify(terminal.result)).not.toContain('The document exists.')
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ label: 'Evidence dossier is ready.' })
    )
    expect(ledger.createOrReplay).toHaveBeenCalledWith(
      expect.objectContaining({
        policyDecision: expect.objectContaining({
          rollout: expect.objectContaining({
            capability_id: 'case.research',
            capability_version: '1.0.0',
            execution_allowed: true,
          }),
        }),
      })
    )
  })

  it('reuses a terminal result that the existing replay gates confirm without repeating work', async () => {
    const durable = {
      workplanner_run_id: 'planner-run-1',
      status: 'completed',
      dossier_ref: 'evidence_dossier:11111111-1111-4111-8111-111111111111',
      dossier_status: 'completed',
      coverage: { confirmed: true },
      limitations: [],
    }
    const ledger = runLedger({
      status: 'completed',
      result_json: durable,
      resolved_result: durable,
    })
    const workPlanner = planner()
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rolloutGate() as any
    )

    await expect(service.research(request)).resolves.toMatchObject({
      broker_run_id: 'broker-run-1',
      coverage: { confirmed: true },
      replayed: true,
    })
    expect(ledger.createOrReplay).toHaveBeenCalledTimes(1)
    expect(workPlanner.createRun).not.toHaveBeenCalled()
  })

  it('re-reads through a new durable run when a terminal result cannot be confirmed', async () => {
    const durable = {
      workplanner_run_id: 'planner-run-1',
      status: 'completed',
      dossier_ref: 'evidence_dossier:11111111-1111-4111-8111-111111111111',
      dossier_status: 'completed',
      coverage: {},
      limitations: [],
    }
    const ledger = runLedger({ status: 'completed', result_json: durable })
    const workPlanner = planner()
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      undefined,
      () => new Date('2026-09-28T09:22:00.000Z')
    )

    await expect(service.research(request)).resolves.toMatchObject({
      broker_run_id: 'broker-run-2',
      replayed: false,
      fresh_reexecution: {
        re_read_at: '2026-09-28T09:22:00.000Z',
        stored_result_reused: false,
        message: 'Re-read at 2026-09-28T09:22:00.000Z, stored result not reused.',
      },
      limitations: expect.arrayContaining([
        'Re-read at 2026-09-28T09:22:00.000Z, stored result not reused.',
      ]),
    })
    expect(ledger.resolvePersistedResult).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        runId: 'broker-run-1',
        requestedBy: null,
        serverRunLineage: { kind: 'agent_session_run', runId: 'agent-run-1' },
        binding: expect.objectContaining({
          capability_id: 'case.research',
          capability_version: '1.0.0',
          adapter_key: 'sara.prepared-evidence.case-research',
          adapter_version: '1.0.0',
          intent: expect.objectContaining({ case_type: 'forensic_evidence' }),
        }),
      })
    )
    expect(ledger.createOrReplay).toHaveBeenCalledTimes(2)
    expect(ledger.createOrReplay.mock.calls[1]?.[0]).toMatchObject({
      initialStatus: 'planning',
      executionSnapshot: {
        case_research_reread: expect.objectContaining({
          root_broker_run_id: 'broker-run-1',
          prior_broker_run_id: 'broker-run-1',
          generation: 1,
          stored_result_reused: false,
        }),
      },
    })
    expect(workPlanner.createRun).toHaveBeenCalledWith(
      expect.objectContaining({ parentBrokerRunId: 'broker-run-2' })
    )
    const terminal = ledger.transition.mock.calls.find(
      ([input]) => input.runId === 'broker-run-2' && input.to === 'completed'
    )?.[0]
    expect(terminal.result).toMatchObject({
      fresh_reexecution: expect.objectContaining({ stored_result_reused: false }),
      limitations: expect.arrayContaining([
        'Re-read at 2026-09-28T09:22:00.000Z, stored result not reused.',
      ]),
    })
  })

  it('does not read backed bytes when their stored result cannot be confirmed', async () => {
    const ledger = runLedger({
      status: 'partial',
      result_json: persistenceEnvelope(),
      resolved_result: null,
    })
    const workPlanner = planner()
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rolloutGate() as any
    )

    await expect(service.research(request)).resolves.toMatchObject({
      broker_run_id: 'broker-run-2',
      replayed: false,
      fresh_reexecution: expect.objectContaining({ stored_result_reused: false }),
    })
    expect(workPlanner.createRun).toHaveBeenCalledWith(
      expect.objectContaining({ parentBrokerRunId: 'broker-run-2' })
    )
  })

  it('starts a fresh read when a large persisted result is revoked or unavailable', async () => {
    const ledger = runLedger({
      status: 'partial',
      result_json: persistenceEnvelope(),
      resolved_result: null,
    })
    const workPlanner = planner()
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rolloutGate() as any
    )

    await expect(service.research(request)).resolves.toMatchObject({
      broker_run_id: 'broker-run-2',
      replayed: false,
      fresh_reexecution: expect.objectContaining({ stored_result_reused: false }),
    })
    expect(workPlanner.createRun).toHaveBeenCalledTimes(1)
  })

  it('uses one random durable key when the deterministic fresh claim is already terminal', async () => {
    let createCount = 0
    const createOrReplay = vi.fn(async (input: any) => {
      createCount += 1
      const fresh = createCount === 3
      return {
        fresh,
        run: {
          id: `broker-run-${createCount}`,
          trace_id: `trace-${createCount}`,
          status: fresh ? 'planning' : 'completed',
          result_json: fresh ? null : { dossier_ref: `evidence_dossier:stale-${createCount}` },
          requested_by: null,
          agent_session_run_id: 'agent-run-1',
          execution_snapshot_json: {
            ...(input.executionSnapshot ?? {}),
            server_run_lineage: {
              schema: 'sara.toolbroker.server-run-lineage.v1',
              kind: 'agent_session_run',
              run_id: 'agent-run-1',
            },
          },
        },
      }
    })
    const ledger = {
      createOrReplay,
      resolvePersistedResult: vi.fn(async () => null),
      transition: vi.fn(async (input: any) => ({
        id: input.runId,
        trace_id: 'trace-3',
        status: input.to,
        requested_by: null,
        agent_session_run_id: 'agent-run-1',
      })),
      appendEvent: vi.fn(async () => ({})),
      isCancellationRequested: vi.fn(async () => false),
    }
    const workPlanner = planner()
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      undefined,
      () => new Date('2026-09-28T09:22:00.000Z')
    )

    await expect(service.research(request)).resolves.toMatchObject({
      broker_run_id: 'broker-run-3',
      replayed: false,
    })
    expect(createOrReplay).toHaveBeenCalledTimes(3)
    expect(createOrReplay.mock.calls[2]?.[0].idempotencyKey).toMatch(
      /^toolbroker:case-reread:[a-f0-9]{64}:[0-9a-f-]{36}$/
    )
    expect(workPlanner.createRun).toHaveBeenCalledTimes(1)
    expect(workPlanner.createRun).toHaveBeenCalledWith(
      expect.objectContaining({ parentBrokerRunId: 'broker-run-3' })
    )
  })

  it('stops after the single random fresh claim instead of looping over terminal collisions', async () => {
    let createCount = 0
    const createOrReplay = vi.fn(async (input: any) => {
      createCount += 1
      return {
        fresh: false,
        run: {
          id: `broker-run-${createCount}`,
          trace_id: `trace-${createCount}`,
          status: 'completed',
          result_json: { dossier_ref: `evidence_dossier:stale-${createCount}` },
          requested_by: null,
          agent_session_run_id: 'agent-run-1',
          execution_snapshot_json: {
            ...(input.executionSnapshot ?? {}),
            server_run_lineage: {
              schema: 'sara.toolbroker.server-run-lineage.v1',
              kind: 'agent_session_run',
              run_id: 'agent-run-1',
            },
          },
        },
      }
    })
    const ledger = {
      createOrReplay,
      resolvePersistedResult: vi.fn(async () => null),
      transition: vi.fn(),
      appendEvent: vi.fn(async () => ({})),
      isCancellationRequested: vi.fn(async () => false),
    }
    const workPlanner = planner()
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rolloutGate() as any
    )

    await expect(service.research(request)).rejects.toMatchObject({
      code: 'RESOURCE_UNAVAILABLE',
      retryable: true,
    })
    expect(createOrReplay).toHaveBeenCalledTimes(3)
    expect(workPlanner.createRun).not.toHaveBeenCalled()
  })

  it('fails closed when a headless replay has no authoritative agent-run lineage', async () => {
    const durable = {
      workplanner_run_id: 'planner-run-1',
      status: 'completed',
      dossier_ref: 'evidence_dossier:11111111-1111-4111-8111-111111111111',
      dossier_status: 'completed',
      coverage: {},
      limitations: [],
    }
    const ledger = runLedger({ status: 'completed', result_json: durable })
    const workPlanner = planner()
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rolloutGate() as any
    )

    await expect(
      service.research({ ...request, agentSessionRunId: undefined })
    ).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    expect(ledger.createOrReplay).toHaveBeenCalledTimes(1)
    expect(ledger.resolvePersistedResult).not.toHaveBeenCalled()
    expect(workPlanner.createRun).not.toHaveBeenCalled()
  })

  it('queues chat research for durable WorkPlanner execution and returns a typed handoff', async () => {
    const ledger = runLedger()
    const workPlanner = planner()
    const add = vi.fn(async () => ({}))
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      { add } as any
    )

    const output = await service.research({ ...request, background: true })

    expect(output).toMatchObject({
      status: 'queued',
      dossier_ref: null,
      background_handoff: {
        schema: 'sara.toolbroker.background-handoff.v1',
        broker_run_id: 'broker-run-1',
        workplanner_run_id: 'planner-run-1',
        state: 'queued',
      },
    })
    expect(workPlanner.processQueuedRun).not.toHaveBeenCalled()
    expect(add).toHaveBeenCalledWith(
      'workplanner.run',
      expect.objectContaining({
        tenant_id: 'tenant-1',
        run_id: 'planner-run-1',
        trigger: 'start',
        continuation_sequence: 0,
      }),
      expect.objectContaining({ attempts: 1, jobId: expect.any(String) })
    )
    expect(ledger.transition).toHaveBeenCalledWith(expect.objectContaining({ to: 'executing' }))
    expect(ledger.transition).not.toHaveBeenCalledWith(expect.objectContaining({ to: 'completed' }))
  })

  it('persists the fresh-read disclosure before queuing a replacement background run', async () => {
    const ledger = runLedger({
      status: 'completed',
      result_json: { dossier_ref: 'evidence_dossier:stale' },
    })
    const workPlanner = planner()
    const add = vi.fn(async () => ({}))
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      { add } as any,
      () => new Date('2026-09-28T09:22:00.000Z')
    )

    await expect(service.research({ ...request, background: true })).resolves.toMatchObject({
      broker_run_id: 'broker-run-2',
      replayed: false,
      fresh_reexecution: {
        re_read_at: '2026-09-28T09:22:00.000Z',
        stored_result_reused: false,
        message: 'Re-read at 2026-09-28T09:22:00.000Z, stored result not reused.',
      },
      limitations: expect.arrayContaining([
        'Re-read at 2026-09-28T09:22:00.000Z, stored result not reused.',
      ]),
    })
    expect(workPlanner.createRun).toHaveBeenCalledWith(
      expect.objectContaining({ parentBrokerRunId: 'broker-run-2' })
    )
    expect(add).toHaveBeenCalledTimes(1)
  })

  it('resumes an active durable fresh-read generation instead of creating duplicate work', async () => {
    const ledger = runLedger({
      status: 'completed',
      result_json: { dossier_ref: 'evidence_dossier:stale' },
      refresh_run: {
        status: 'executing',
        re_read_at: '2026-09-28T09:22:00.000Z',
      },
    })
    const workPlanner = planner()
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rolloutGate() as any
    )

    await expect(service.research(request)).resolves.toMatchObject({
      broker_run_id: 'broker-run-2',
      replayed: false,
      fresh_reexecution: expect.objectContaining({
        re_read_at: '2026-09-28T09:22:00.000Z',
        stored_result_reused: false,
      }),
    })
    expect(ledger.createOrReplay).toHaveBeenCalledTimes(2)
    expect(workPlanner.createRun).toHaveBeenCalledTimes(1)
    expect(ledger.transition).not.toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'broker-run-2', to: 'planning' })
    )
    expect(ledger.appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'broker-run-2', eventType: 'case.plan.resumed' })
    )
  })

  it('resumes an executing durable plan after a service restart', async () => {
    const ledger = runLedger({ status: 'executing' })
    const workPlanner = planner()
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rolloutGate() as any
    )

    const output = await service.research(request)

    expect(output).toMatchObject({ status: 'completed', replayed: false })
    expect(workPlanner.createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: 'case-research:broker-run-1',
        parentBrokerRunId: 'broker-run-1',
      })
    )
    expect(workPlanner.processQueuedRun).toHaveBeenCalledTimes(1)
    expect(ledger.transition).not.toHaveBeenCalledWith(expect.objectContaining({ to: 'planning' }))
    expect(ledger.transition).toHaveBeenCalledWith(expect.objectContaining({ to: 'completed' }))
    expect(ledger.appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'case.plan.resumed' })
    )
  })

  it('blocks an applied disable before replaying or creating a case-research run', async () => {
    const durable = {
      workplanner_run_id: 'planner-run-1',
      status: 'completed',
      dossier_ref: 'evidence_dossier:11111111-1111-4111-8111-111111111111',
      dossier_status: 'completed',
      coverage: {},
      limitations: [],
    }
    const ledger = runLedger({ status: 'completed', result_json: durable })
    const workPlanner = planner()
    const rollout = rolloutGate()
    rollout.assertExecutionAllowed.mockRejectedValueOnce(
      new ToolBrokerError({
        code: 'TOOL_DISABLED',
        message: 'The capability is disabled by an applied rollout decision.',
      })
    )
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rollout as any
    )

    await expect(service.research(request)).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
    expect(ledger.createOrReplay).not.toHaveBeenCalled()
    expect(workPlanner.createRun).not.toHaveBeenCalled()
  })

  it('cancels queued planner work when emergency disable applies before worker execution', async () => {
    const ledger = runLedger()
    const workPlanner = planner()
    const rollout = rolloutGate()
    const allowed = {
      capability_id: 'case.research',
      capability_version: '1.0.0',
      managed: true,
      stage: 'canary' as const,
      execution_allowed: true,
      emergency_disabled: false,
      decision_id: 'canary-1',
      reason: 'Canary enabled.',
    }
    rollout.assertExecutionAllowed
      .mockResolvedValueOnce(allowed)
      .mockResolvedValueOnce(allowed)
      .mockRejectedValueOnce(
        new ToolBrokerError({
          code: 'TOOL_DISABLED',
          message: 'The capability is emergency-disabled by an applied rollout decision.',
        })
      )
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rollout as any
    )

    await expect(service.research(request)).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
    expect(workPlanner.createRun).toHaveBeenCalledTimes(1)
    expect(workPlanner.processQueuedRun).not.toHaveBeenCalled()
    expect(workPlanner.requestCancellation).toHaveBeenCalledWith('tenant-1', 'planner-run-1')
    expect(ledger.transition).toHaveBeenCalledWith(expect.objectContaining({ to: 'failed' }))
  })

  it('discards a run-owned dossier when cancellation wins after planner execution', async () => {
    const ledger = runLedger()
    ledger.isCancellationRequested
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValue(true)
    const workPlanner = planner()
    const discardCancelledRunArtifact = vi.fn(async () => 1)
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rolloutGate() as any,
      { discardCancelledRunArtifact } as any
    )

    await expect(service.research(request)).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(discardCancelledRunArtifact).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      workplannerRunId: 'planner-run-1',
    })
    expect(ledger.transition).toHaveBeenCalledWith(expect.objectContaining({ to: 'cancelled' }))
    expect(ledger.transition).not.toHaveBeenCalledWith(expect.objectContaining({ to: 'completed' }))
  })

  it('suppresses completed planner output when emergency disable applies before exposure', async () => {
    const ledger = runLedger()
    const workPlanner = planner()
    const rollout = rolloutGate()
    const allowed = {
      capability_id: 'case.research',
      capability_version: '1.0.0',
      managed: true,
      stage: 'canary' as const,
      execution_allowed: true,
      emergency_disabled: false,
      decision_id: 'canary-1',
      reason: 'Canary enabled.',
    }
    rollout.assertExecutionAllowed
      .mockResolvedValueOnce(allowed)
      .mockResolvedValueOnce(allowed)
      .mockResolvedValueOnce(allowed)
      .mockRejectedValueOnce(
        new ToolBrokerError({
          code: 'TOOL_DISABLED',
          message: 'The capability is emergency-disabled by an applied rollout decision.',
        })
      )
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rollout as any
    )

    await expect(service.research(request)).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
    expect(workPlanner.processQueuedRun).toHaveBeenCalledTimes(1)
    expect(workPlanner.requestCancellation).toHaveBeenCalledWith('tenant-1', 'planner-run-1')
    expect(ledger.transition).toHaveBeenCalledWith(expect.objectContaining({ to: 'failed' }))
    expect(ledger.transition).not.toHaveBeenCalledWith(
      expect.objectContaining({ to: 'completed', result: expect.any(Object) })
    )
  })

  it("never replays or links another requester's run through a reused idempotency key", async () => {
    const ledger = runLedger({
      status: 'completed',
      requested_by: '22222222-2222-4222-8222-222222222222',
      result_json: {
        dossier_ref: 'evidence_dossier:11111111-1111-4111-8111-111111111111',
        coverage: { from: 'another member mailbox' },
      },
    })
    const workPlanner = planner()
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rolloutGate() as any
    )

    const refused = service.research({
      ...request,
      requestedBy: '33333333-3333-4333-8333-333333333333',
      idempotencyKey: 'reused-key',
    })

    await expect(refused).rejects.toMatchObject({
      code: 'RESOURCE_UNAVAILABLE',
      safe_details: expect.objectContaining({
        replay_unavailable: true,
        fresh_run_required: true,
      }),
    })
    expect(ledger.createOrReplay).toHaveBeenCalledTimes(1)
    expect(ledger.resolvePersistedResult).not.toHaveBeenCalled()
    expect(workPlanner.createRun).not.toHaveBeenCalled()
  })

  it('permits the same non-null requester to re-read from a later agent-run lineage', async () => {
    const requester = '33333333-3333-4333-8333-333333333333'
    const ledger = runLedger({
      status: 'completed',
      requested_by: requester,
      agent_session_run_id: 'earlier-agent-run',
      result_json: {
        dossier_ref: 'evidence_dossier:11111111-1111-4111-8111-111111111111',
      },
    })
    const workPlanner = planner()
    const service = new CaseResearchBrokerService(
      db() as any,
      workPlanner as any,
      ledger as any,
      rolloutGate() as any
    )

    await expect(
      service.research({
        ...request,
        requestedBy: requester,
        agentSessionRunId: 'current-agent-run',
        idempotencyKey: 'reused-key',
      })
    ).resolves.toMatchObject({ broker_run_id: 'broker-run-2', replayed: false })
    expect(ledger.createOrReplay).toHaveBeenCalledTimes(2)
    expect(workPlanner.createRun).toHaveBeenCalledWith(
      expect.objectContaining({ parentBrokerRunId: 'broker-run-2' })
    )
  })
})
