import { describe, expect, it, vi } from 'vitest'

import { buildToolBrokerBriefPlan } from '../workplanner/ToolBrokerBriefPlanBuilder'
import { ToolBrokerBriefBrokerService } from './ToolBrokerBriefBrokerService'
import { buildToolBrokerSourceSetAuthorization } from './ToolBrokerStoredSourceAuthorization'

const briefSourceAuthorization = buildToolBrokerSourceSetAuthorization({
  emailScopes: [
    {
      owner_user_id: '55555555-5555-4555-8555-555555555555',
      source_account_ids: ['11111111-1111-4111-8111-111111111111'],
      scope_digest: 'a'.repeat(64),
    },
  ],
  connectorTargets: [
    {
      connection_id: '22222222-2222-4222-8222-222222222222',
      resource_id: '33333333-3333-4333-8333-333333333333',
      resource_key: 'invoices',
      provider: 'runtime-provider',
      entity: 'invoice',
      capability_id: 'provider.invoice.read',
      capability_version: '1.0.0',
      adapter_id: 'runtime-provider.invoice',
      adapter_version: '1.0.0',
      credential_api_key_id: '44444444-4444-4444-8444-444444444444',
      credential_revision: 1,
    },
  ],
})

const briefSourceScopeFacts = [
  {
    kind: 'connector_broker_run',
    broker_run_id: '66666666-6666-4666-8666-666666666666',
    node_key: 'source_billing',
    attempt: 1,
  },
  {
    kind: 'email_scope',
    email_scope: briefSourceAuthorization.email_scopes[0]!,
  },
].sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))

interface ExistingRun {
  status: string
  result_json?: unknown
  requested_by?: string | null
  agent_session_run_id?: string | null
  resolved_result?: unknown | null
  source_authorization?: unknown
}

function runLedger(existing?: ExistingRun) {
  const state: Record<string, any> = {
    id: 'broker-run-1',
    trace_id: 'trace-1',
    requested_by:
      existing && Object.prototype.hasOwnProperty.call(existing, 'requested_by')
        ? existing.requested_by
        : 'user-1',
    agent_session_run_id: existing?.agent_session_run_id ?? null,
    status: existing?.status ?? 'created',
    result_json: existing?.result_json ?? null,
    capability_id: 'toolbroker.brief',
    capability_version: '1.0.0',
    adapter_key: 'sara.workplanner.brief',
    adapter_version: '1.0.0',
    normalized_schema_version: 'sara.toolbroker.brief.v1',
    intent_json: {
      operation: 'brief',
      subject: { entity: 'company', query: 'Example Industries' },
      source_descriptors: [
        { source_key: 'mail', source_kind: 'email_retrieval', required: false },
        { source_key: 'billing', source_kind: 'semantic_connector_read', required: false },
      ],
      budget_profile: 'balanced',
      result_mode: 'summary',
    },
    execution_snapshot_json: existing
      ? {
          source_authorization: Object.prototype.hasOwnProperty.call(
            existing,
            'source_authorization'
          )
            ? existing.source_authorization
            : briefSourceAuthorization,
        }
      : {},
  }
  const resolvedResult =
    existing && Object.prototype.hasOwnProperty.call(existing, 'resolved_result')
      ? existing.resolved_result
      : state.result_json
  return {
    state,
    create: vi.fn(async (input: any) =>
      existing
        ? { ...state }
        : {
            ...state,
            requested_by: input.requestedBy ?? null,
            agent_session_run_id: input.agentSessionRunId ?? null,
            capability_id: input.capabilityId,
            capability_version: input.capabilityVersion,
            adapter_key: input.adapterKey,
            adapter_version: input.adapterVersion,
            normalized_schema_version: input.normalizedSchemaVersion,
            intent_json: input.intent,
          }
    ),
    createOrReplay: vi.fn(async (input: any) => ({
      fresh: !existing,
      run: existing
        ? { ...state }
        : {
            ...state,
            requested_by: input.requestedBy ?? null,
            agent_session_run_id: input.agentSessionRunId ?? null,
            capability_id: input.capabilityId,
            capability_version: input.capabilityVersion,
            adapter_key: input.adapterKey,
            adapter_version: input.adapterVersion,
            normalized_schema_version: input.normalizedSchemaVersion,
            intent_json: input.intent,
          },
    })),
    get: vi.fn(async () => ({ ...state })),
    resolvePersistedResult: vi.fn(async (input: any) => {
      if ((state.requested_by ?? null) !== input.requestedBy) return null
      if (
        input.requestedBy === null &&
        (input.serverRunLineage?.kind !== 'agent_session_run' ||
          input.serverRunLineage.runId !== state.agent_session_run_id)
      )
        return null
      if (
        state.result_json?.schema === 'sara.toolbroker.persistence-partial.v1' &&
        input.authorizeBeforeBackingRead &&
        !(await input.authorizeBeforeBackingRead(
          state.execution_snapshot_json.source_authorization
        ))
      ) {
        return null
      }
      return resolvedResult
    }),
    transition: vi.fn(async (input: any) => {
      state.status = input.to
      if (input.result !== undefined) state.result_json = input.result
      return { ...state }
    }),
    appendEvent: vi.fn(async () => ({})),
    isCancellationRequested: vi.fn(async () => false),
  }
}

function sourceAuthorities(input?: { email?: boolean; connector?: boolean; freshOnly?: boolean }) {
  const exactEvidence = {
    kind: 'exact' as const,
    nested_run_id: '66666666-6666-4666-8666-666666666666',
    source_authorization: briefSourceAuthorization.connector_targets[0]!,
  }
  const getBriefSourceEvidenceForRun = vi.fn(async () =>
    input?.freshOnly
      ? {
          kind: 'fresh_only' as const,
          nested_run_id: '66666666-6666-4666-8666-666666666666',
          limitation:
            'A connector source was read live without an exact credential revision; this brief cannot reuse the stored result and will re-read that source on a future request.',
        }
      : exactEvidence
  )
  return {
    email: {
      authorizeMailboxSourceAuthorization: vi.fn(async () => input?.email ?? true),
    },
    connector: {
      authorizeSourceAuthorization: vi.fn(async () => input?.connector ?? true),
      getBriefSourceEvidenceForRun,
    },
  }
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

function durableBrief(large = false) {
  return {
    workplanner_run_id: 'planner-run-1',
    status: 'completed',
    result: {
      schema: 'sara.toolbroker.brief-result.v1',
      narrative: large ? 'x'.repeat(70_000) : 'A bounded brief.',
    },
    coverage: { complete: true },
    limitations: [],
  }
}

function rolloutGate() {
  return {
    assertExecutionAllowed: vi.fn(async () => ({
      capability_id: 'toolbroker.brief',
      capability_version: '1.0.0',
      managed: true,
      stage: 'canary',
      execution_allowed: true,
      emergency_disabled: false,
      decision_id: 'decision-1',
      reason: 'Canary enabled.',
    })),
  }
}

function ingressProvenance() {
  return {
    ingressEnvironment: 'dev' as const,
    ingressReleaseSha: 'f'.repeat(40),
  }
}

const request = {
  tenantId: 'tenant-1',
  requestedBy: 'user-1',
  subject: { entity: 'company', query: 'Example Industries' },
  sources: [
    {
      source_key: 'mail',
      kind: 'email_retrieval' as const,
      request: { query_terms: ['Example Industries'] },
    },
    {
      source_key: 'billing',
      kind: 'semantic_connector_read' as const,
      semantic_intent: {
        operation: 'read',
        entity: 'invoice',
        mode: 'latest_n',
        provider: 'runtime-provider',
        count: 3,
        result_level: 'preview',
      },
    },
  ],
}

describe('ToolBrokerBriefBrokerService', () => {
  it('creates one governed durable plan and returns the canonical background handoff', async () => {
    const ledger = runLedger()
    const planner = {
      createRun: vi.fn(async () => ({ id: 'planner-run-1', status: 'queued', coverage: {} })),
      processQueuedRun: vi.fn(),
      requestCancellation: vi.fn(),
    }
    const add = vi.fn(async () => ({}))
    const service = new ToolBrokerBriefBrokerService(
      {} as any,
      planner as any,
      ledger as any,
      rolloutGate() as any,
      { add } as any,
      undefined,
      undefined,
      ingressProvenance
    )

    const output = await service.brief({ ...request, background: true })

    expect(output).toMatchObject({
      schema: 'sara.toolbroker.brief-execution.v1',
      broker_run_id: 'broker-run-1',
      workplanner_run_id: 'planner-run-1',
      status: 'queued',
      result: null,
      background_handoff: {
        schema: 'sara.toolbroker.background-handoff.v1',
        state: 'queued',
      },
    })
    expect(ledger.createOrReplay).toHaveBeenCalledWith(
      expect.objectContaining({
        capabilityId: 'toolbroker.brief',
        capabilityVersion: '1.0.0',
        requestedBy: 'user-1',
        plan: expect.objectContaining({ raw_provider_payloads_persisted: false }),
      })
    )
    expect(planner.createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        parentBrokerRunId: 'broker-run-1',
        idempotencyKey: 'toolbroker-brief:broker-run-1',
        ingressEnvironment: 'dev',
        ingressReleaseSha: 'f'.repeat(40),
      })
    )
    expect(planner.processQueuedRun).not.toHaveBeenCalled()
    expect(add).toHaveBeenCalledWith(
      'workplanner.run',
      expect.objectContaining({
        tenant_id: 'tenant-1',
        user_id: 'user-1',
        run_id: 'planner-run-1',
        continuation_sequence: 0,
      }),
      expect.objectContaining({ attempts: 1, jobId: expect.any(String) })
    )
  })

  it('does not create a run when capability rollout denies execution', async () => {
    const ledger = runLedger()
    const rollout = rolloutGate()
    rollout.assertExecutionAllowed.mockRejectedValueOnce(new Error('disabled'))
    const service = new ToolBrokerBriefBrokerService(
      {} as any,
      {} as any,
      ledger as any,
      rollout as any,
      { add: vi.fn() } as any
    )

    await expect(service.brief({ ...request, background: true })).rejects.toThrow('disabled')
    expect(ledger.createOrReplay).not.toHaveBeenCalled()
  })

  it('replays a normal inline result through the canonical persisted-result resolver', async () => {
    const durable = durableBrief()
    const ledger = runLedger({ status: 'completed', result_json: durable })
    const planner = { createRun: vi.fn() }
    const service = new ToolBrokerBriefBrokerService(
      {} as any,
      planner as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      sourceAuthorities() as any
    )

    const output = await service.brief(request)

    expect(output).toMatchObject({ replayed: true, result: durable.result })
    expect(ledger.resolvePersistedResult).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        runId: 'broker-run-1',
        requestedBy: 'user-1',
        serverRunLineage: null,
        binding: expect.objectContaining({
          capability_id: 'toolbroker.brief',
          capability_version: '1.0.0',
          adapter_key: 'sara.workplanner.brief',
          adapter_version: '1.0.0',
          intent: expect.objectContaining({ operation: 'brief', result_mode: 'summary' }),
        }),
      })
    )
    expect(planner.createRun).not.toHaveBeenCalled()
  })

  it('replays the exact large result instead of exposing its compact persistence envelope', async () => {
    const exact = durableBrief(true)
    const ledger = runLedger({
      status: 'partial',
      result_json: persistenceEnvelope(),
      resolved_result: exact,
    })
    const service = new ToolBrokerBriefBrokerService(
      {} as any,
      {} as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      sourceAuthorities() as any
    )

    const output = await service.brief(request)

    expect(output.replayed).toBe(true)
    expect(output.result).toEqual(exact.result)
    expect(JSON.stringify(output)).not.toContain('result-backing-reference')
  })

  it('fails closed when a large persisted result is revoked or unavailable', async () => {
    const ledger = runLedger({
      status: 'partial',
      result_json: persistenceEnvelope(),
      resolved_result: null,
    })
    const service = new ToolBrokerBriefBrokerService(
      {} as any,
      {} as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      sourceAuthorities() as any
    )

    await expect(service.brief(request)).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
  })

  it('fails closed when a headless replay has no authoritative agent-run lineage', async () => {
    const ledger = runLedger({
      status: 'completed',
      result_json: durableBrief(),
      requested_by: null,
      agent_session_run_id: 'agent-run-1',
    })
    const service = new ToolBrokerBriefBrokerService(
      {} as any,
      {} as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      sourceAuthorities() as any
    )

    await expect(service.brief({ ...request, requestedBy: null })).rejects.toMatchObject({
      code: 'RESOURCE_UNAVAILABLE',
    })
    expect(ledger.resolvePersistedResult).not.toHaveBeenCalled()
  })

  it.each([
    ['inline', durableBrief()],
    ['large', persistenceEnvelope()],
  ])("does not replay another requester's %s result", async (_kind, persisted) => {
    const ledger = runLedger({
      status: 'completed',
      result_json: persisted,
      requested_by: 'user-2',
      resolved_result: durableBrief(true),
    })
    const service = new ToolBrokerBriefBrokerService(
      {} as any,
      {} as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      sourceAuthorities() as any
    )

    await expect(service.brief(request)).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    expect(ledger.resolvePersistedResult).not.toHaveBeenCalled()
  })

  it('runs a fresh durable brief when a captured replay source is revoked', async () => {
    const ledger = runLedger({ status: 'completed', result_json: durableBrief() })
    const authorities = sourceAuthorities({ connector: false })
    authorities.connector.authorizeSourceAuthorization
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true)
    ledger.createOrReplay
      .mockResolvedValueOnce({ run: { ...ledger.state }, fresh: false })
      .mockImplementationOnce(async (input: any) => ({
        fresh: true,
        run: {
          ...ledger.state,
          id: 'broker-run-2',
          trace_id: 'trace-2',
          status: 'created',
          result_json: null,
          requested_by: input.requestedBy ?? null,
          agent_session_run_id: input.agentSessionRunId ?? null,
          capability_id: input.capabilityId,
          capability_version: input.capabilityVersion,
          adapter_key: input.adapterKey,
          adapter_version: input.adapterVersion,
          normalized_schema_version: input.normalizedSchemaVersion,
          intent_json: input.intent,
          execution_snapshot_json: {},
        },
      }))
    const internalResult = {
      schema: 'sara.toolbroker.brief.v1',
      status: 'success',
      sections: [],
      limitations: [],
      source_scope_facts: briefSourceScopeFacts,
    }
    const db = {
      selectFrom: vi.fn(() => {
        const builder: any = {
          select: () => builder,
          where: () => builder,
          executeTakeFirst: async () => ({ status: 'completed', output_json: internalResult }),
        }
        return builder
      }),
    }
    const planner = {
      createRun: vi.fn(async () => ({ id: 'planner-run-2', status: 'queued', coverage: {} })),
      processQueuedRun: vi.fn(async () => ({
        run: { status: 'completed', coverage: {}, nodes: [] },
        shouldContinue: false,
      })),
      requestCancellation: vi.fn(),
    }
    const service = new ToolBrokerBriefBrokerService(
      db as any,
      planner as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      authorities as any
    )

    const output = await service.brief(request)

    expect(output).toMatchObject({
      broker_run_id: 'broker-run-2',
      workplanner_run_id: 'planner-run-2',
      replayed: false,
      fresh_reexecution: {
        re_read_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        stored_result_reused: false,
        message: expect.stringMatching(/^Re-read at .* stored result not reused\.$/),
      },
    })
    expect(ledger.resolvePersistedResult).not.toHaveBeenCalled()
    expect(planner.processQueuedRun).toHaveBeenCalledTimes(1)
    expect(ledger.createOrReplay).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedBy: 'user-1',
        idempotencyKey: expect.stringMatching(/^toolbroker:fresh:/),
        plan: expect.objectContaining({
          fresh_reexecution_started_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        }),
      })
    )
    expect(ledger.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'broker-run-2',
        result: expect.objectContaining({ fresh_reexecution: output.fresh_reexecution }),
      })
    )
  })

  it('fails closed before replay when immutable source metadata is missing', async () => {
    const ledger = runLedger({
      status: 'completed',
      result_json: durableBrief(),
      source_authorization: null,
    })
    const service = new ToolBrokerBriefBrokerService(
      {} as any,
      {} as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      sourceAuthorities() as any
    )

    await expect(service.brief(request)).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    expect(ledger.resolvePersistedResult).not.toHaveBeenCalled()
  })

  it('does not execute a colliding created brief row', async () => {
    const ledger = runLedger({ status: 'created' })
    const planner = { createRun: vi.fn() }
    const service = new ToolBrokerBriefBrokerService(
      {} as any,
      planner as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      sourceAuthorities() as any
    )

    await expect(service.brief(request)).rejects.toMatchObject({ code: 'RUN_ALREADY_ACTIVE' })
    expect(planner.createRun).not.toHaveBeenCalled()
    expect(ledger.transition).not.toHaveBeenCalled()
  })

  it('routes a terminal brief row with no stored result into the durable fresh key', async () => {
    const ledger = runLedger({ status: 'completed', result_json: null })
    ledger.createOrReplay
      .mockResolvedValueOnce({ run: { ...ledger.state }, fresh: false })
      .mockImplementationOnce(async (input: any) => ({
        fresh: false,
        run: {
          ...ledger.state,
          id: 'fresh-failed-run',
          status: 'failed',
          idempotency_key: input.idempotencyKey,
          plan_json: input.plan,
        },
      }))
    const service = new ToolBrokerBriefBrokerService(
      {} as any,
      {} as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      sourceAuthorities() as any
    )

    await expect(service.brief(request)).rejects.toMatchObject({ code: 'PRIOR_RUN_TERMINAL' })
    expect(ledger.createOrReplay).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ idempotencyKey: expect.stringMatching(/^toolbroker:fresh:/) })
    )
  })

  it('atomically stores source authority without returning it in the active brief', async () => {
    const ledger = runLedger()
    const internalResult = {
      schema: 'sara.toolbroker.brief.v1',
      status: 'success',
      sections: [],
      limitations: [],
      source_scope_facts: briefSourceScopeFacts,
    }
    const db = {
      selectFrom: vi.fn(() => {
        const builder: any = {
          select: () => builder,
          where: () => builder,
          executeTakeFirst: async () => ({ status: 'completed', output_json: internalResult }),
        }
        return builder
      }),
    }
    const planner = {
      createRun: vi.fn(async () => ({ id: 'planner-run-1', status: 'queued', coverage: {} })),
      processQueuedRun: vi.fn(async () => ({
        run: { status: 'completed', coverage: {}, nodes: [] },
        shouldContinue: false,
      })),
      requestCancellation: vi.fn(),
    }
    const service = new ToolBrokerBriefBrokerService(
      db as any,
      planner as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      sourceAuthorities() as any
    )

    const output = await service.brief(request)

    expect(output.result).not.toHaveProperty('source_scope_facts')
    expect(ledger.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'completed',
        sourceAuthorization: briefSourceAuthorization,
        result: expect.objectContaining({
          result: expect.not.objectContaining({ source_scope_facts: expect.anything() }),
        }),
      })
    )
  })

  it('publishes a current fresh-only brief without turning incomplete evidence into replay authority', async () => {
    const ledger = runLedger()
    const internalResult = {
      schema: 'sara.toolbroker.brief.v1',
      status: 'success',
      sections: [],
      limitations: [],
      source_scope_facts: briefSourceScopeFacts,
    }
    const db = {
      selectFrom: vi.fn(() => {
        const builder: any = {
          select: () => builder,
          where: () => builder,
          executeTakeFirst: async () => ({ status: 'completed', output_json: internalResult }),
        }
        return builder
      }),
    }
    const planner = {
      createRun: vi.fn(async () => ({ id: 'planner-run-1', status: 'queued', coverage: {} })),
      processQueuedRun: vi.fn(async () => ({
        run: { status: 'completed', coverage: {}, nodes: [] },
        shouldContinue: false,
      })),
      requestCancellation: vi.fn(),
    }
    const service = new ToolBrokerBriefBrokerService(
      db as any,
      planner as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      sourceAuthorities({ freshOnly: true }) as any
    )

    const output = await service.brief(request)

    expect(output.limitations).toContain(
      'A connector source was read live without an exact credential revision; this brief cannot reuse the stored result and will re-read that source on a future request.'
    )
    const terminal = ledger.transition.mock.calls.find(([input]: any[]) => input.to === 'completed')
    expect(terminal?.[0]).not.toHaveProperty('sourceAuthorization')
    expect(terminal?.[0]).toMatchObject({
      result: { limitations: output.limitations },
    })
  })

  it('re-synthesizes an executing resumed brief whose completed final pack is fresh-only', async () => {
    const ledger = runLedger({ status: 'executing' })
    ledger.createOrReplay
      .mockResolvedValueOnce({ run: { ...ledger.state }, fresh: false })
      .mockImplementationOnce(async (input: any) => ({
        fresh: true,
        run: {
          ...ledger.state,
          id: 'broker-run-2',
          trace_id: 'trace-2',
          status: 'created',
          result_json: null,
          requested_by: input.requestedBy ?? null,
          agent_session_run_id: input.agentSessionRunId ?? null,
          capability_id: input.capabilityId,
          capability_version: input.capabilityVersion,
          adapter_key: input.adapterKey,
          adapter_version: input.adapterVersion,
          normalized_schema_version: input.normalizedSchemaVersion,
          intent_json: input.intent,
          execution_snapshot_json: {},
        },
      }))
    const internalResult = {
      schema: 'sara.toolbroker.brief.v1',
      status: 'success',
      sections: [],
      limitations: [],
      source_scope_facts: briefSourceScopeFacts,
    }
    const db = {
      selectFrom: vi.fn(() => {
        const builder: any = {
          select: () => builder,
          where: () => builder,
          executeTakeFirst: async () => ({ status: 'completed', output_json: internalResult }),
        }
        return builder
      }),
    }
    const planner = {
      createRun: vi
        .fn()
        .mockResolvedValueOnce({ id: 'planner-run-1', status: 'completed', coverage: {} })
        .mockResolvedValueOnce({ id: 'planner-run-2', status: 'queued', coverage: {} }),
      processQueuedRun: vi.fn(async () => ({
        run: { status: 'completed', coverage: {}, nodes: [] },
        shouldContinue: false,
      })),
      requestCancellation: vi.fn(),
    }
    const service = new ToolBrokerBriefBrokerService(
      db as any,
      planner as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      sourceAuthorities({ freshOnly: true }) as any
    )

    const output = await service.brief(request)

    expect(output).toMatchObject({
      broker_run_id: 'broker-run-2',
      workplanner_run_id: 'planner-run-2',
      replayed: false,
      fresh_reexecution: { stored_result_reused: false },
    })
    expect(planner.processQueuedRun).toHaveBeenCalledTimes(2)
    expect(ledger.createOrReplay).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ idempotencyKey: expect.stringMatching(/^toolbroker:fresh:/) })
    )
    const completedTransitions = ledger.transition.mock.calls.filter(
      ([input]: any[]) => input.to === 'completed'
    )
    expect(completedTransitions).toHaveLength(1)
    expect(completedTransitions[0]?.[0]).toMatchObject({ runId: 'broker-run-2' })
  })

  it('fails closed when a source is revoked between its read and terminal publication', async () => {
    const ledger = runLedger()
    const internalResult = {
      schema: 'sara.toolbroker.brief.v1',
      status: 'success',
      sections: [],
      limitations: [],
      source_scope_facts: briefSourceScopeFacts,
    }
    const db = {
      selectFrom: vi.fn(() => {
        const builder: any = {
          select: () => builder,
          where: () => builder,
          executeTakeFirst: async () => ({ status: 'completed', output_json: internalResult }),
        }
        return builder
      }),
    }
    const planner = {
      createRun: vi.fn(async () => ({ id: 'planner-run-1', status: 'queued', coverage: {} })),
      processQueuedRun: vi.fn(async () => ({
        run: { status: 'completed', coverage: {}, nodes: [] },
        shouldContinue: false,
      })),
      requestCancellation: vi.fn(),
    }
    const authorities = sourceAuthorities({ connector: false })
    const service = new ToolBrokerBriefBrokerService(
      db as any,
      planner as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      authorities as any
    )

    await expect(service.brief(request)).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    expect(authorities.connector.getBriefSourceEvidenceForRun).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      brokerRunId: '66666666-6666-4666-8666-666666666666',
      workPlannerRunId: 'planner-run-1',
      nodeKey: 'source_billing',
      attempt: 1,
    })
    expect(ledger.transition).not.toHaveBeenCalledWith(expect.objectContaining({ to: 'completed' }))
  })

  it('reserves the deterministic terminal replay key namespace before Broker creation', async () => {
    const ledger = runLedger()
    const rollout = rolloutGate()
    const service = new ToolBrokerBriefBrokerService(
      {} as any,
      {} as any,
      ledger as any,
      rollout as any,
      undefined,
      sourceAuthorities() as any
    )

    await expect(
      service.brief({
        ...request,
        idempotencyKey: `toolbroker-brief-terminal-replay:${'a'.repeat(64)}`,
      })
    ).rejects.toMatchObject({ code: 'INVALID_EXECUTION_CONTEXT' })
    expect(rollout.assertExecutionAllowed).not.toHaveBeenCalled()
    expect(ledger.createOrReplay).not.toHaveBeenCalled()
    expect(ledger.transition).not.toHaveBeenCalled()
  })

  it('prevents a normal request from resuming a server-owned terminal recovery run', async () => {
    const ledger = runLedger({ status: 'executing' })
    ledger.createOrReplay.mockResolvedValue({
      fresh: false,
      run: {
        ...ledger.state,
        plan_json: {
          strategy: 'parallel_normalized_sources_to_bounded_brief',
          workplanner_plan_version: 'sara.workplanner.plan.v1',
          source_count: 2,
          raw_provider_payloads_persisted: false,
          terminal_replay: {
            schema: 'sara.toolbroker.brief-terminal-replay.v1',
            predecessor_broker_run_id: 'prior-broker-run',
            predecessor_workplanner_run_id: 'prior-planner-run',
            generation: 1,
            requested_at: '2026-09-28T12:00:00.000Z',
          },
        },
      },
    })
    const planner = { createRun: vi.fn() }
    const service = new ToolBrokerBriefBrokerService(
      {} as any,
      planner as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      sourceAuthorities() as any
    )

    await expect(
      service.brief({ ...request, idempotencyKey: 'normal-user-controlled-key' })
    ).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    expect(ledger.createOrReplay).toHaveBeenCalledTimes(1)
    expect(ledger.transition).not.toHaveBeenCalled()
    expect(planner.createRun).not.toHaveBeenCalled()
  })

  it('deduplicates markerless terminal Handoff recovery on the exact predecessor pair', async () => {
    const priorBroker: Record<string, any> = {
      ...runLedger({ status: 'completed' }).state,
      result_json: {},
      metrics_json: {},
    }
    let childBroker: Record<string, any> | null = null
    const ledger = {
      get: vi.fn(async (_tenantId: string, runId: string) =>
        runId === priorBroker.id ? { ...priorBroker } : childBroker ? { ...childBroker } : null
      ),
      createOrReplay: vi.fn(async (input: any) => {
        if (!childBroker) {
          childBroker = {
            ...priorBroker,
            id: 'terminal-recovery-broker-1',
            trace_id: 'terminal-recovery-trace-1',
            status: 'created',
            result_json: null,
            metrics_json: {},
            requested_by: input.requestedBy ?? null,
            agent_session_run_id: input.agentSessionRunId ?? null,
            capability_id: input.capabilityId,
            capability_version: input.capabilityVersion,
            adapter_key: input.adapterKey,
            adapter_version: input.adapterVersion,
            normalized_schema_version: input.normalizedSchemaVersion,
            intent_json: input.intent,
            plan_json: input.plan,
          }
          return { fresh: true, run: { ...childBroker } }
        }
        return { fresh: false, run: { ...childBroker } }
      }),
      transition: vi.fn(async (input: any) => {
        if (childBroker && childBroker.id === input.runId) childBroker.status = input.to
        return { ...childBroker }
      }),
      appendEvent: vi.fn(async () => ({})),
      isCancellationRequested: vi.fn(async () => false),
      resolvePersistedResult: vi.fn(),
    }
    const priorPlan = buildToolBrokerBriefPlan(request)
    const db = {
      selectFrom: vi.fn(() => {
        const builder: any = {
          select: () => builder,
          where: () => builder,
          executeTakeFirst: async () => ({
            id: 'planner-run-1',
            parent_broker_run_id: 'broker-run-1',
            requested_by: 'user-1',
            capability_id: 'toolbroker.brief',
            capability_version: '1.0.0',
            plan_json: priorPlan,
            completed_at: new Date('2026-09-28T11:10:00.000Z'),
          }),
        }
        return builder
      }),
    }
    const planner = {
      createRun: vi.fn(async () => ({
        id: 'terminal-recovery-planner-1',
        status: 'queued',
        coverage: {},
      })),
    }
    const add = vi.fn(async () => ({}))
    const rollout = rolloutGate()
    const service = new ToolBrokerBriefBrokerService(
      db as any,
      planner as any,
      ledger as any,
      rollout as any,
      { name: 'queue.dev.workplanner.coordinator', add } as any,
      sourceAuthorities() as any,
      undefined,
      ingressProvenance
    )

    const first = await service.briefFreshFromTerminalReplay(
      request,
      'broker-run-1',
      'planner-run-1'
    )
    const repeated = await service.briefFreshFromTerminalReplay(
      { ...request, idempotencyKey: 'client-cannot-select-recovery-key' },
      'broker-run-1',
      'planner-run-1'
    )

    expect(first).toMatchObject({
      broker_run_id: 'terminal-recovery-broker-1',
      workplanner_run_id: 'terminal-recovery-planner-1',
      status: 'queued',
      fresh_reexecution_requested_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      background_handoff: { state: 'queued' },
    })
    expect(repeated).toMatchObject({
      broker_run_id: first.broker_run_id,
      workplanner_run_id: first.workplanner_run_id,
      fresh_reexecution_requested_at: first.fresh_reexecution_requested_at,
    })
    const recoveryCreates = ledger.createOrReplay.mock.calls.map(([input]: any[]) => input)
    expect(recoveryCreates[0].idempotencyKey).toMatch(/^toolbroker-brief-terminal-replay:/)
    expect(recoveryCreates[1].idempotencyKey).toBe(recoveryCreates[0].idempotencyKey)
    expect(recoveryCreates[0].plan).toMatchObject({
      terminal_replay: {
        schema: 'sara.toolbroker.brief-terminal-replay.v1',
        predecessor_broker_run_id: 'broker-run-1',
        predecessor_workplanner_run_id: 'planner-run-1',
        generation: 1,
        requested_at: first.fresh_reexecution_requested_at,
      },
    })
    expect(planner.createRun).toHaveBeenCalledTimes(2)
    expect(planner.createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        parentBrokerRunId: 'terminal-recovery-broker-1',
        idempotencyKey: 'toolbroker-brief:terminal-recovery-broker-1',
        ingressEnvironment: 'dev',
        ingressReleaseSha: 'f'.repeat(40),
      })
    )
    expect(add).toHaveBeenCalledTimes(2)
    expect(ledger.resolvePersistedResult).not.toHaveBeenCalled()
  })

  it('rejects a same-user preclaim of the predictable terminal recovery key', async () => {
    const priorBroker: Record<string, any> = {
      ...runLedger({ status: 'completed' }).state,
      result_json: { ...durableBrief(), workplanner_run_id: 'planner-run-1' },
      metrics_json: { terminal_workplanner_run_id: 'planner-run-1' },
    }
    const preclaimed = {
      ...priorBroker,
      id: 'same-user-preclaim',
      trace_id: 'preclaim-trace',
      status: 'created',
      result_json: null,
      metrics_json: {},
      plan_json: {
        strategy: 'parallel_normalized_sources_to_bounded_brief',
        workplanner_plan_version: 'sara.workplanner.plan.v1',
        source_count: 2,
        raw_provider_payloads_persisted: false,
      },
    }
    const ledger = {
      get: vi.fn(async () => ({ ...priorBroker })),
      createOrReplay: vi.fn(async () => ({ fresh: false, run: { ...preclaimed } })),
      transition: vi.fn(),
      appendEvent: vi.fn(),
      isCancellationRequested: vi.fn(async () => false),
      resolvePersistedResult: vi.fn(),
    }
    const priorPlan = buildToolBrokerBriefPlan(request)
    const db = {
      selectFrom: vi.fn(() => {
        const builder: any = {
          select: () => builder,
          where: () => builder,
          executeTakeFirst: async () => ({
            id: 'planner-run-1',
            parent_broker_run_id: 'broker-run-1',
            requested_by: 'user-1',
            capability_id: 'toolbroker.brief',
            capability_version: '1.0.0',
            plan_json: priorPlan,
            completed_at: new Date('2026-09-28T11:10:00.000Z'),
          }),
        }
        return builder
      }),
    }
    const planner = { createRun: vi.fn() }
    const add = vi.fn()
    const service = new ToolBrokerBriefBrokerService(
      db as any,
      planner as any,
      ledger as any,
      rolloutGate() as any,
      { name: 'queue.dev.workplanner.coordinator', add } as any,
      sourceAuthorities() as any,
      undefined,
      ingressProvenance
    )

    await expect(
      service.briefFreshFromTerminalReplay(request, 'broker-run-1', 'planner-run-1')
    ).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    expect(ledger.createOrReplay).toHaveBeenCalledTimes(1)
    expect(ledger.transition).not.toHaveBeenCalled()
    expect(planner.createRun).not.toHaveBeenCalled()
    expect(add).not.toHaveBeenCalled()
  })

  it('rejects a conflicting terminal winner before creating a recovery Broker', async () => {
    const ledger = runLedger({ status: 'completed', result_json: durableBrief() })
    ledger.get.mockResolvedValue({
      ...ledger.state,
      result_json: { ...durableBrief(), workplanner_run_id: 'different-planner-run' },
      metrics_json: { terminal_workplanner_run_id: 'planner-run-1' },
    })
    const service = new ToolBrokerBriefBrokerService(
      {} as any,
      {} as any,
      ledger as any,
      rolloutGate() as any,
      undefined,
      sourceAuthorities() as any,
      undefined,
      ingressProvenance
    )

    await expect(
      service.briefFreshFromTerminalReplay(request, 'broker-run-1', 'planner-run-1')
    ).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    expect(ledger.createOrReplay).not.toHaveBeenCalled()
  })

  it('creates and delivers one crash-safe same-parent WorkPlanner recovery successor', async () => {
    const ledger = runLedger({ status: 'executing' })
    const priorPlan = buildToolBrokerBriefPlan(request)
    const db = {
      selectFrom: vi.fn(() => {
        const builder: any = {
          select: () => builder,
          where: () => builder,
          executeTakeFirst: async () => ({
            id: 'planner-run-1',
            parent_broker_run_id: 'broker-run-1',
            requested_by: 'user-1',
            capability_id: 'toolbroker.brief',
            capability_version: '1.0.0',
            plan_json: priorPlan,
            completed_at: new Date('2026-09-28T10:40:00.000Z'),
            ingress_environment: null,
            ingress_release_sha: null,
          }),
        }
        return builder
      }),
    }
    const planner = {
      createRun: vi.fn(async (_input: unknown) => ({
        id: 'planner-run-2',
        status: 'queued',
        coverage: {},
      })),
    }
    const rollout = rolloutGate()
    const queue = { name: 'queue.dev.workplanner.coordinator', add: vi.fn() }
    const outbox = {
      requestInitial: vi.fn(async () => ({
        intent_id: '41',
        continuation_sequence: 41,
        delivered: false,
      })),
      activateIntent: vi.fn(async () => true),
      deliverIntent: vi.fn(async () => ({
        intent_id: '41',
        continuation_sequence: 41,
        delivered: true,
      })),
    }
    const service = new ToolBrokerBriefBrokerService(
      db as any,
      planner as any,
      ledger as any,
      rollout as any,
      queue as any,
      sourceAuthorities() as any,
      outbox as any,
      ingressProvenance
    )
    const recoveryInput = { ...request, priorWorkPlannerRunId: 'planner-run-1' }

    const first = await service.briefFreshFromRecovery(recoveryInput, 'broker-run-1')
    const repeated = await service.briefFreshFromRecovery(recoveryInput, 'broker-run-1')

    expect(first).toEqual({
      broker_run_id: 'broker-run-1',
      workplanner_run_id: 'planner-run-2',
      predecessor_workplanner_run_id: 'planner-run-1',
      fresh_reexecution_requested_at: '2026-09-28T10:40:00.000Z',
      recovery_generation: 1,
      queue_intent_id: '41',
      queue_delivery_pending: false,
      status: 'queued',
    })
    expect(repeated).toEqual(first)
    expect(rollout.assertExecutionAllowed).toHaveBeenCalledWith(
      'tenant-1',
      'toolbroker.brief',
      '1.0.0',
      { executionRole: 'user' }
    )
    expect(planner.createRun).toHaveBeenCalledTimes(2)
    const [firstCreate] = planner.createRun.mock.calls[0]!
    const [repeatedCreate] = planner.createRun.mock.calls[1]!
    expect(firstCreate).toEqual(repeatedCreate)
    expect(firstCreate).toMatchObject({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      parentBrokerRunId: 'broker-run-1',
      idempotencyKey: expect.stringMatching(/^toolbroker-brief-recovery:/),
      ingressEnvironment: 'dev',
      ingressReleaseSha: 'f'.repeat(40),
      initialQueueIntent: {
        queueName: 'queue.dev.workplanner.coordinator',
        userId: 'user-1',
        trigger: 'recover',
      },
      plan: expect.objectContaining({
        metadata: expect.objectContaining({
          brief_fresh_recovery_schema: 'sara.toolbroker.brief-fresh-recovery.v1',
          brief_fresh_recovery_generation: 1,
          predecessor_workplanner_run_id: 'planner-run-1',
          fresh_reexecution_requested_at: '2026-09-28T10:40:00.000Z',
        }),
      }),
    })
    expect(outbox.requestInitial).toHaveBeenCalledTimes(2)
    expect(outbox.activateIntent).toHaveBeenCalledWith({ tenantId: 'tenant-1', intentId: '41' })
    expect(outbox.deliverIntent).toHaveBeenCalledWith({ tenantId: 'tenant-1', intentId: '41' })
  })

  it('increments recovery generation from the immediate predecessor and refuses terminal parents', async () => {
    const ledger = runLedger({ status: 'executing' })
    const priorPlan = buildToolBrokerBriefPlan(request)
    priorPlan.metadata = {
      ...priorPlan.metadata,
      brief_fresh_recovery_schema: 'sara.toolbroker.brief-fresh-recovery.v1',
      brief_fresh_recovery_generation: 1,
      predecessor_workplanner_run_id: 'planner-run-1',
      fresh_reexecution_requested_at: '2026-09-28T10:40:00.000Z',
    }
    const db = {
      selectFrom: vi.fn(() => {
        const builder: any = {
          select: () => builder,
          where: () => builder,
          executeTakeFirst: async () => ({
            id: 'planner-run-2',
            parent_broker_run_id: 'broker-run-1',
            requested_by: 'user-1',
            capability_id: 'toolbroker.brief',
            capability_version: '1.0.0',
            plan_json: priorPlan,
            completed_at: new Date('2026-09-28T10:45:00.000Z'),
            ingress_environment: 'dev',
            ingress_release_sha: 'b'.repeat(40),
          }),
        }
        return builder
      }),
    }
    const planner = {
      createRun: vi.fn(async () => ({ id: 'planner-run-3', status: 'queued', coverage: {} })),
    }
    const outbox = {
      requestInitial: vi.fn(async () => ({
        intent_id: '42',
        continuation_sequence: 42,
        delivered: false,
      })),
      activateIntent: vi.fn(async () => true),
      deliverIntent: vi.fn(async () => ({
        intent_id: '42',
        continuation_sequence: 42,
        delivered: false,
      })),
    }
    const service = new ToolBrokerBriefBrokerService(
      db as any,
      planner as any,
      ledger as any,
      rolloutGate() as any,
      { name: 'queue.dev.workplanner.coordinator', add: vi.fn() } as any,
      sourceAuthorities() as any,
      outbox as any,
      ingressProvenance
    )

    const output = await service.briefFreshFromRecovery(
      { ...request, priorWorkPlannerRunId: 'planner-run-2' },
      'broker-run-1'
    )

    expect(output).toMatchObject({
      workplanner_run_id: 'planner-run-3',
      predecessor_workplanner_run_id: 'planner-run-2',
      recovery_generation: 2,
      queue_delivery_pending: true,
    })
    expect(planner.createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        plan: expect.objectContaining({
          metadata: expect.objectContaining({
            brief_fresh_recovery_generation: 2,
            predecessor_workplanner_run_id: 'planner-run-2',
          }),
        }),
      })
    )

    ledger.state.status = 'completed'
    await expect(
      service.briefFreshFromRecovery(
        { ...request, priorWorkPlannerRunId: 'planner-run-2' },
        'broker-run-1'
      )
    ).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    expect(planner.createRun).toHaveBeenCalledTimes(1)
  })
})
