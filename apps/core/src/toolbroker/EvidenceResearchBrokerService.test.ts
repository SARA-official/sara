import { describe, expect, it, vi } from 'vitest'

import { env } from '../config/env'
import { evidenceResearchRequestFingerprint } from '../workplanner/EvidenceResearchPlanBuilder'
import {
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE,
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID,
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION,
  EVIDENCE_RESEARCH_CHILD_SELECTOR_REF,
  EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE,
  type EvidenceResearchChildBinding,
} from '../ai-employees/canonical/subprocess/contracts'
import {
  EvidenceResearchBrokerService,
  evidenceResearchRecoveryScopeForQueue,
} from './EvidenceResearchBrokerService'

function ledger() {
  const state: Record<string, any> = {
    id: 'broker-run-1',
    trace_id: 'trace-1',
    status: 'created',
    requested_by: 'user-1',
    agent_session_id: 'session-1',
    agent_session_run_id: 'session-run-1',
    surface: 'chat',
    capability_id: 'workspace.evidence-research',
    capability_version: '2.0.0',
    adapter_key: 'sara.workplanner.evidence-research',
    adapter_version: '2.0.0',
    intent_json: {},
    execution_snapshot_json: {},
  }
  return {
    state,
    create: vi.fn(async (input: any) => {
      state.requested_by = input.requestedBy
      state.agent_session_id = input.agentSessionId
      state.agent_session_run_id = input.agentSessionRunId
      state.execution_snapshot_json = input.executionSnapshot ?? {}
      if (state.status === 'created' && !state.intent_json.request_fingerprint) {
        state.intent_json = input.intent
      }
      return { ...state }
    }),
    transition: vi.fn(async (input: any) => {
      state.status = input.to
      return { ...state }
    }),
    appendEvent: vi.fn(async () => ({})),
  }
}

function planner() {
  const identity: Record<string, unknown> = {
    requested_by: 'user-1',
    parent_broker_run_id: 'broker-run-1',
    idempotency_key: 'evidence-research:broker-run-1',
    capability_id: 'workspace.evidence-research',
    capability_version: '2.0.0',
  }
  return {
    createRun: vi.fn(async (input: any) => {
      identity.requested_by = input.requestedBy
      return { id: 'workplanner-run-1', status: 'queued', coverage: {} }
    }),
    getCausalIdentity: vi.fn(async () => ({ ...identity })),
  }
}

function projections() {
  const row = { id: 'evidence-run-1', created_at: new Date('2026-07-24T12:00:00.000Z') }
  return {
    ensureWorkPlannerProjection: vi.fn(async () => row),
    linkWorkPlannerRun: vi.fn(async () => ({
      ...row,
      workplanner_run_id: 'workplanner-run-1',
    })),
  }
}

function outbox() {
  let sequence = 40
  return {
    requestInitial: vi.fn(async () => ({
      intent_id: String(++sequence),
      continuation_sequence: sequence,
      delivered: true,
    })),
  }
}

const request = {
  tenantId: 'tenant-1',
  requestedBy: 'user-1',
  agentSessionId: 'session-1',
  agentSessionRunId: 'session-run-1',
  chatThreadId: 'thread-1',
  chatTurnId: 'turn-1',
  sourceMessageId: 'message-1',
  request: {
    question: 'Find all contract transmission evidence.',
    should_any_terms: ['contract'],
  },
}

const childBinding: EvidenceResearchChildBinding = {
  schema: 'sara.evidence-research.child-binding.v1',
  tenant_id: '00000000-0000-4000-8000-000000000001',
  agent_id: '00000000-0000-4000-8000-000000000002',
  dispatch_id: '00000000-0000-4000-8000-000000000003',
  child_session_id: '00000000-0000-4000-8000-000000000004',
  child_run_id: '00000000-0000-4000-8000-000000000005',
  parent_session_id: '00000000-0000-4000-8000-000000000006',
  parent_run_id: '00000000-0000-4000-8000-000000000007',
  source_chat_turn_id: '00000000-0000-4000-8000-000000000008',
  requested_by_user_id: '00000000-0000-4000-8000-000000000009',
  capability_graph_snapshot_id: '00000000-0000-4000-8000-000000000010',
  capability_id: EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID,
  capability_version: EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION,
  data_scopes: ['email:read'],
  budget_reserved: { input_tokens: 10_000, output_tokens: 2_000, tool_calls: 10, cost_micros: 500 },
  deadline_at: '2099-10-06T05:00:00.000Z',
}

const ingressProvenance = () => ({
  ingressEnvironment: 'dev' as const,
  ingressReleaseSha: 'a'.repeat(40),
})

describe('EvidenceResearchBrokerService', () => {
  it('keeps dev staged recovery off the legacy compatibility queue', () => {
    expect(evidenceResearchRecoveryScopeForQueue('queue.dev.workplanner.coordinator')).toBe('dev')
    expect(evidenceResearchRecoveryScopeForQueue('queue.production.workplanner.coordinator')).toBe(
      'production'
    )
    expect(evidenceResearchRecoveryScopeForQueue('queue.workplanner.run')).toBe(
      'production_or_legacy'
    )
  })

  it('returns the canonical typed handoff and never uses the legacy evidence queue', async () => {
    const runs = ledger()
    const workPlanner = planner()
    const projection = projections()
    const add = vi.fn(async () => ({}))
    const queueOutbox = outbox()
    const service = new EvidenceResearchBrokerService(
      {} as any,
      workPlanner as any,
      runs as any,
      projection as any,
      { add } as any,
      queueOutbox as any,
      ingressProvenance
    )

    const output = await service.research(request)

    expect(output).toMatchObject({
      schema: 'sara.toolbroker.evidence-research-execution.v2',
      evidence_research_run_id: 'evidence-run-1',
      execution_strategy: 'workplanner_v2',
      coverage_goal: 'exhaustive',
      background_handoff: {
        schema: 'sara.toolbroker.background-handoff.v1',
        broker_run_id: 'broker-run-1',
        workplanner_run_id: 'workplanner-run-1',
        state: 'queued',
      },
    })
    expect(workPlanner.createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        parentBrokerRunId: 'broker-run-1',
        idempotencyKey: 'evidence-research:broker-run-1',
        ingressEnvironment: 'dev',
        ingressReleaseSha: 'a'.repeat(40),
      })
    )
    expect(queueOutbox.requestInitial).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'workplanner-run-1', trigger: 'start' })
    )
    expect(JSON.stringify(runs.create.mock.calls[0][0])).toContain(
      '"legacy_evidence_queue_used":false'
    )
  })

  it('binds the Broker run to its durable Chat session before queue delivery', async () => {
    const queueOutbox = outbox()
    const markBrokerRunActive = vi.fn(async () => ({}))
    const attachBrokerRun = vi.fn(async () => ({}))
    const service = new EvidenceResearchBrokerService(
      {} as any,
      planner() as any,
      ledger() as any,
      projections() as any,
      { add: vi.fn(async () => ({})) } as any,
      queueOutbox as any,
      ingressProvenance,
      { markBrokerRunActive, attachBrokerRun } as any
    )

    await service.research({
      ...request,
      toolBrokerSessionId: 'tool-broker-session-1',
    })

    expect((service as any).brokerRuns.create).toHaveBeenCalledWith(
      expect.objectContaining({
        toolBrokerSessionId: 'tool-broker-session-1',
      })
    )
    expect(markBrokerRunActive).toHaveBeenCalledWith({
      tenantId: request.tenantId,
      sessionId: 'tool-broker-session-1',
      brokerRunId: 'broker-run-1',
      agentSessionRunId: request.agentSessionRunId,
    })
    expect(markBrokerRunActive.mock.invocationCallOrder[0]).toBeLessThan(
      queueOutbox.requestInitial.mock.invocationCallOrder[0]
    )
    expect(attachBrokerRun).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: request.tenantId,
        sessionId: 'tool-broker-session-1',
        brokerRunId: 'broker-run-1',
        agentSessionRunId: request.agentSessionRunId,
        statePatch: {
          workplanner_run_id: 'workplanner-run-1',
          evidence_research_run_id: 'evidence-run-1',
        },
      })
    )
    expect(attachBrokerRun.mock.invocationCallOrder[0]).toBeLessThan(
      queueOutbox.requestInitial.mock.invocationCallOrder[0]
    )
  })

  it('double invocation converges on one Broker, WorkPlanner, and compatibility identity', async () => {
    const runs = ledger()
    const workPlanner = planner()
    const projection = projections()
    const add = vi.fn(async () => ({}))
    const queueOutbox = outbox()
    const service = new EvidenceResearchBrokerService(
      {} as any,
      workPlanner as any,
      runs as any,
      projection as any,
      { add } as any,
      queueOutbox as any,
      ingressProvenance
    )

    const first = await service.research(request)
    const second = await service.research(request)

    expect(new Set([first.broker_run_id, second.broker_run_id])).toEqual(new Set(['broker-run-1']))
    expect(new Set([first.workplanner_run_id, second.workplanner_run_id])).toEqual(
      new Set(['workplanner-run-1'])
    )
    expect(new Set([first.evidence_research_run_id, second.evidence_research_run_id])).toEqual(
      new Set(['evidence-run-1'])
    )
    const brokerKeys = runs.create.mock.calls.map(([input]) => input.idempotencyKey)
    const plannerKeys = workPlanner.createRun.mock.calls.map(([input]) => input.idempotencyKey)
    expect(new Set(brokerKeys).size).toBe(1)
    expect(new Set(plannerKeys).size).toBe(1)
    expect(second.replayed).toBe(true)
  })

  it('keys an opted-in child only by its immutable dispatch, not a per-call key', async () => {
    const runs = ledger()
    const workPlanner = planner()
    const projection = projections()
    const queueOutbox = outbox()
    const service = new EvidenceResearchBrokerService(
      {} as any,
      workPlanner as any,
      runs as any,
      projection as any,
      { add: vi.fn(async () => ({})) } as any,
      queueOutbox as any,
      ingressProvenance,
      {
        markBrokerRunActive: vi.fn(async () => ({})),
        attachBrokerRun: vi.fn(async () => ({})),
      } as any
    )
    const childRequest = {
      ...request,
      tenantId: childBinding.tenant_id,
      agentId: childBinding.agent_id,
      requestedBy: childBinding.requested_by_user_id,
      agentSessionId: childBinding.child_session_id,
      agentSessionRunId: childBinding.child_run_id,
      chatThreadId: '00000000-0000-4000-8000-000000000011',
      chatTurnId: childBinding.source_chat_turn_id,
      sourceMessageId: '00000000-0000-4000-8000-000000000012',
      toolBrokerSessionId: '00000000-0000-4000-8000-000000000013',
      capabilityGraphSnapshotId: childBinding.capability_graph_snapshot_id,
      childBinding,
    }

    const first = await service.research({ ...childRequest, idempotencyKey: 'first-call-key' })
    const replay = await service.research({ ...childRequest, idempotencyKey: 'changed-call-key' })

    expect(replay.broker_run_id).toBe(first.broker_run_id)
    expect(replay.workplanner_run_id).toBe(first.workplanner_run_id)
    expect(replay.evidence_research_run_id).toBe(first.evidence_research_run_id)
    expect(runs.create.mock.calls[0][0].idempotencyKey).toBe(
      runs.create.mock.calls[1][0].idempotencyKey
    )
    expect(runs.create.mock.calls[0][0].executionSnapshot).toEqual({ child_binding: childBinding })
    expect(workPlanner.createRun.mock.calls[0][0].plan.nodes[0].input.child_binding).toEqual(
      childBinding
    )
    expect(workPlanner.createRun.mock.calls[0][0].plan.operation_deadline_at).toBeNull()
    const createdRunCount = runs.create.mock.calls.length
    const createdPlanCount = workPlanner.createRun.mock.calls.length
    for (const foreignIdentity of [
      { requestedBy: '00000000-0000-4000-8000-000000000099' },
      { tenantId: '00000000-0000-4000-8000-000000000098' },
    ]) {
      await expect(
        service.research({ ...childRequest, ...foreignIdentity, idempotencyKey: 'foreign-child' })
      ).rejects.toMatchObject({
        code: 'INVALID_EXECUTION_CONTEXT',
        retryable: false,
        safe_details: { failed_dimension: 'child_lineage' },
      })
    }
    expect(runs.create).toHaveBeenCalledTimes(createdRunCount)
    expect(workPlanner.createRun).toHaveBeenCalledTimes(createdPlanCount)
  })

  it('rejects an idempotency key replayed with a different normalized request', async () => {
    const runs = ledger()
    const service = new EvidenceResearchBrokerService(
      {} as any,
      planner() as any,
      runs as any,
      projections() as any,
      { add: vi.fn() } as any,
      outbox() as any,
      ingressProvenance
    )
    await service.research({ ...request, idempotencyKey: 'same-key' })
    await expect(
      service.research({
        ...request,
        idempotencyKey: 'same-key',
        request: {
          question: 'Find unrelated invoice evidence.',
          source_account_ids: ['different-source'],
          selected_message_ids: ['different-message'],
          should_any_terms: ['invoice'],
        },
      })
    ).rejects.toThrow('EVIDENCE_RESEARCH_IDEMPOTENCY_CAUSAL_IDENTITY_MISMATCH')
  })

  it('repairs a broker-stage crash by reconstructing the exact projection and planner identity', async () => {
    const normalizedRequest = {
      question: 'Find all contract transmission evidence.',
      should_any_terms: ['contract'],
    }
    const fingerprint = evidenceResearchRequestFingerprint({
      request: normalizedRequest,
      mode: 'exhaustive',
      coverageGoal: 'exhaustive',
    })
    const join: any = { onRef: () => join, on: () => join }
    const query: any = {
      innerJoin: (_table: string, callback: (join: any) => unknown) => {
        callback(join)
        return query
      },
      leftJoin: (_table: string, callback: (join: any) => unknown) => {
        callback(join)
        return query
      },
      select: () => query,
      where: () => query,
      orderBy: () => query,
      limit: () => query,
      execute: async () => [
        {
          broker_id: 'broker-run-1',
          requested_by: 'user-1',
          intent_json: { request_fingerprint: fingerprint },
          plan_json: {
            normalized_request: normalizedRequest,
            mode: 'exhaustive',
            coverage_goal: 'exhaustive',
          },
          created_at: new Date('2026-07-24T12:00:00.000Z'),
          chat_turn_id: 'turn-1',
          thread_id: 'thread-1',
          user_message_id: 'message-1',
          projection_id: null,
          workplanner_run_id: null,
        },
      ],
    }
    const workPlanner = planner()
    const projection = projections()
    const service = new EvidenceResearchBrokerService(
      { selectFrom: () => query } as any,
      workPlanner as any,
      ledger() as any,
      projection as any,
      { name: 'queue.dev.workplanner.coordinator', add: vi.fn() } as any,
      outbox() as any,
      ingressProvenance
    )
    await expect(service.recoverStagedOperations({ tenantId: 'tenant-1' })).resolves.toEqual({
      scanned: 1,
      repaired: 1,
      failed: 0,
    })
    expect(workPlanner.createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        parentBrokerRunId: 'broker-run-1',
        ingressEnvironment: 'dev',
        ingressReleaseSha: 'a'.repeat(40),
        initialQueueIntent: expect.objectContaining({ trigger: 'start' }),
      })
    )
    expect(projection.linkWorkPlannerRun).toHaveBeenCalledWith(
      expect.objectContaining({
        toolBrokerRunId: 'broker-run-1',
        workPlannerRunId: 'workplanner-run-1',
      })
    )
  })

  it('recovers a bound child whose agent run has no chat_turn_id only from its exact dispatch refs', async () => {
    const normalizedRequest = {
      question: 'Find all contract transmission evidence.',
      should_any_terms: ['contract'],
    }
    const fingerprint = evidenceResearchRequestFingerprint({
      request: normalizedRequest,
      mode: 'exhaustive',
      coverageGoal: 'exhaustive',
    })
    const queryJoin: any = { onRef: () => queryJoin, on: () => queryJoin }
    const childRow = {
      broker_id: 'broker-child-1',
      requested_by: childBinding.requested_by_user_id,
      agent_session_id: childBinding.child_session_id,
      agent_session_run_id: childBinding.child_run_id,
      execution_snapshot_json: { child_binding: childBinding },
      intent_json: { request_fingerprint: fingerprint },
      plan_json: {
        normalized_request: normalizedRequest,
        mode: 'exhaustive',
        coverage_goal: 'exhaustive',
      },
      created_at: new Date(),
      current_agent_run_id: childBinding.child_run_id,
      current_agent_session_id: childBinding.child_session_id,
      child_agent_id: childBinding.agent_id,
      child_source_entity_type: 'agent_subprocess_dispatch',
      child_source_entity_id: childBinding.dispatch_id,
      child_active_run_id: childBinding.child_run_id,
      dispatch_id: childBinding.dispatch_id,
      dispatch_tenant_id: childBinding.tenant_id,
      dispatch_owner_employee_id: childBinding.agent_id,
      dispatch_parent_session_id: childBinding.parent_session_id,
      dispatch_parent_run_id: childBinding.parent_run_id,
      dispatch_child_session_id: childBinding.child_session_id,
      dispatch_context_refs_json: [
        EVIDENCE_RESEARCH_CHILD_SELECTOR_REF,
        {
          ref_type: EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE,
          ref_id: childBinding.source_chat_turn_id,
        },
        {
          ref_type: EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE,
          ref_id: childBinding.capability_graph_snapshot_id,
        },
      ],
      dispatch_allowed_tools_json: ['evidence_research_start'],
      dispatch_denied_tools_json: [],
      dispatch_write_scope_json: { data_scopes: childBinding.data_scopes },
      dispatch_budget_reserved_json: childBinding.budget_reserved,
      dispatch_deadline_at: new Date(childBinding.deadline_at),
      chat_turn_id: childBinding.source_chat_turn_id,
      thread_id: '00000000-0000-4000-8000-000000000011',
      user_message_id: '00000000-0000-4000-8000-000000000012',
      projection_id: null,
      workplanner_run_id: null,
    }
    const query: any = {
      innerJoin: (_table: string, callback: (join: any) => unknown) => {
        callback(queryJoin)
        return query
      },
      leftJoin: (_table: string, callback: (join: any) => unknown) => {
        callback(queryJoin)
        return query
      },
      select: () => query,
      where: () => query,
      orderBy: () => query,
      limit: () => query,
      execute: async () => [childRow],
    }
    const workPlanner = planner()
    const projection = projections()
    const service = new EvidenceResearchBrokerService(
      { selectFrom: () => query } as any,
      workPlanner as any,
      ledger() as any,
      projection as any,
      { name: 'queue.dev.workplanner.coordinator', add: vi.fn() } as any,
      outbox() as any,
      ingressProvenance
    )

    await expect(
      service.recoverStagedOperations({ tenantId: childBinding.tenant_id })
    ).resolves.toEqual({
      scanned: 1,
      repaired: 1,
      failed: 0,
    })
    expect(workPlanner.createRun.mock.calls[0][0].plan.nodes[0].input.child_binding).toEqual(
      childBinding
    )
    expect(workPlanner.createRun.mock.calls[0][0].plan.operation_deadline_at).toBeNull()
    expect(projection.ensureWorkPlannerProjection).toHaveBeenCalledWith(
      expect.objectContaining({
        chatTurnId: childBinding.source_chat_turn_id,
        userId: childBinding.requested_by_user_id,
      })
    )
  })

  it('filters old and unknown broker source times before applying the recovery limit', async () => {
    const previousCutoff = env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
    env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = '2026-09-29T08:20:00Z'
    try {
      const normalizedRequest = {
        question: 'Find all contract transmission evidence.',
        should_any_terms: ['contract'],
      }
      const fingerprint = evidenceResearchRequestFingerprint({
        request: normalizedRequest,
        mode: 'exhaustive',
        coverageGoal: 'exhaustive',
      })
      const stagedRows = [
        { id: 'old', created_at: new Date('2026-09-29T08:19:59Z') },
        { id: 'equal', created_at: new Date('2026-09-29T08:20:00Z') },
        { id: 'unknown', created_at: undefined },
        { id: 'fresh', created_at: new Date('2026-09-29T08:20:01Z') },
      ].map(({ id, created_at }) => ({
        broker_id: `broker-${id}`,
        requested_by: 'user-1',
        intent_json: { request_fingerprint: fingerprint },
        plan_json: {
          normalized_request: normalizedRequest,
          mode: 'exhaustive',
          coverage_goal: 'exhaustive',
        },
        created_at,
        chat_turn_id: 'turn-1',
        thread_id: 'thread-1',
        user_message_id: 'message-1',
        projection_id: null,
        workplanner_run_id: null,
      }))
      let sourceCutoff: Date | undefined
      let limit = stagedRows.length
      let returnUnknownDespitePredicate = false
      const join: any = { onRef: () => join, on: () => join }
      const query: any = {
        innerJoin: (_table: string, callback: (join: any) => unknown) => {
          callback(join)
          return query
        },
        leftJoin: (_table: string, callback: (join: any) => unknown) => {
          callback(join)
          return query
        },
        select: () => query,
        where: (...args: any[]) => {
          if (args[0] === 'broker.created_at' && args[1] === '>') sourceCutoff = args[2]
          return query
        },
        orderBy: () => query,
        limit: (value: number) => {
          limit = value
          return query
        },
        execute: async () =>
          returnUnknownDespitePredicate
            ? stagedRows.filter((row) => row.broker_id === 'broker-unknown')
            : stagedRows
                .filter((row) =>
                  sourceCutoff
                    ? row.created_at instanceof Date && row.created_at > sourceCutoff
                    : true
                )
                .slice(0, limit),
      }
      const workPlanner = planner()
      const projection = projections()
      const service = new EvidenceResearchBrokerService(
        { selectFrom: () => query } as any,
        workPlanner as any,
        ledger() as any,
        projection as any,
        { name: 'queue.dev.workplanner.coordinator', add: vi.fn() } as any,
        outbox() as any,
        ingressProvenance
      )

      await expect(
        service.recoverStagedOperations({ tenantId: 'tenant-1', limit: 1 })
      ).resolves.toEqual({ scanned: 1, repaired: 1, failed: 0 })
      expect(sourceCutoff).toEqual(new Date('2026-09-29T08:20:00Z'))
      expect(workPlanner.createRun).toHaveBeenCalledTimes(1)
      expect(workPlanner.createRun).toHaveBeenCalledWith(
        expect.objectContaining({ parentBrokerRunId: 'broker-fresh' })
      )
      returnUnknownDespitePredicate = true
      await expect(
        service.recoverStagedOperations({ tenantId: 'tenant-1', limit: 1 })
      ).resolves.toEqual({
        scanned: 1,
        repaired: 0,
        failed: 0,
      })
      expect(workPlanner.createRun).toHaveBeenCalledTimes(1)
    } finally {
      if (previousCutoff === undefined) delete env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
      else env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = previousCutoff
    }
  })
})
