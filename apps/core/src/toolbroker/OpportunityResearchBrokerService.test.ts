import { describe, expect, it, vi } from 'vitest'
import {
  OpportunityResearchBrokerService,
  OPPORTUNITY_RESEARCH_NORMALIZED_SCHEMA_VERSION,
} from './OpportunityResearchBrokerService'
import { ToolBrokerError } from './errors/ToolBrokerError'
import type { ToolBrokerEffectiveRollout } from './rollout/ToolBrokerRolloutService'
import { buildToolBrokerSourceSetAuthorization } from './ToolBrokerStoredSourceAuthorization'

const emailSourceAuthorization = {
  owner_user_id: '55555555-5555-4555-8555-555555555555',
  source_account_ids: ['11111111-1111-4111-8111-111111111111'],
  scope_digest: 'a'.repeat(64),
}
const opportunitySourceSet = buildToolBrokerSourceSetAuthorization({
  emailScopes: [emailSourceAuthorization],
})

function runLedger(existing?: {
  status: string
  result_json?: unknown
  requested_by?: string | null
  agent_session_run_id?: string | null
  resolved_result?: unknown | null
  source_authorization?: unknown
}) {
  const state: Record<string, any> = {
    id: 'broker-run-1',
    trace_id: 'trace-1',
    requested_by:
      existing && Object.prototype.hasOwnProperty.call(existing, 'requested_by')
        ? existing.requested_by
        : '55555555-5555-4555-8555-555555555555',
    agent_session_run_id: existing?.agent_session_run_id ?? null,
    status: existing?.status ?? 'created',
    result_json: existing?.result_json ?? null,
    capability_id: 'opportunity.research',
    capability_version: '1.0.0',
    adapter_key: 'sara.email.opportunity_research',
    adapter_version: '1.0.0',
    normalized_schema_version: OPPORTUNITY_RESEARCH_NORMALIZED_SCHEMA_VERSION,
    intent_json: {
      profile: 'missed_unanswered_inbound_requests',
      research_goal: null,
      budget_profile: 'balanced',
      start_offset: 0,
      query_terms: ['Example'],
      date_range: null,
      mailbox_roles: ['business'],
      candidate_limit: null,
      result_limit: null,
    },
    execution_snapshot_json: existing
      ? {
          source_authorization: Object.prototype.hasOwnProperty.call(
            existing,
            'source_authorization'
          )
            ? existing.source_authorization
            : opportunitySourceSet,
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

function researchPort(result?: ReturnType<typeof researchResult>, authorize = true) {
  return {
    captureSourceAuthorization: vi.fn(async () => emailSourceAuthorization),
    authorizeSourceAuthorization: vi.fn(async () => authorize),
    research: result ? vi.fn(async () => result) : vi.fn(),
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

function researchResult() {
  return {
    schema: 'sara.opportunity-research.v2',
    status: 'partial',
    capability: {
      id: 'opportunity.research',
      version: '1.0.0',
      profile: 'missed_unanswered_inbound_requests',
    },
    source_policy: {
      raw_source_inspected: true,
      raw_bodies_included: false,
      raw_headers_included: false,
      file_bytes_accessed: false,
      prepared_signals_preferred: true,
      semantic_business_verdict_produced: true,
    },
    decision_boundary: {
      candidate_set_only: false,
      exact_source_semantic_review_completed: true,
      missed_opportunity_claim_allowed: false,
      no_reply_claim_requires_high_coverage: true,
    },
    retrieval: {
      query_terms: ['Example'],
      preferred_mailbox_roles: ['business'],
      result_status: 'partial',
      candidate_pool_has_more: false,
      pages_screened: 1,
      candidates_screened: 1,
      next_candidate_offset: null,
      budget_profile: 'balanced',
      budget_exhausted: false,
    },
    candidate_groups: {
      qualified_candidates: [
        {
          ref: 'email_message:11111111-1111-4111-8111-111111111111',
          object_ref: 'object_ref:22222222-2222-4222-8222-222222222222',
          thread_ref: 'email_thread:33333333-3333-4333-8333-333333333333',
          title: 'Sensitive subject must not be persisted by broker wrapper',
          timestamp: '2026-07-09T10:00:00.000Z',
          sender: { email: 'person@example.test', name: 'Person Example' },
          source: { provider: 'imap', account_email: 'business@example.test' },
          mailbox: { role: 'business', role_known: true, owned_reply_identity: true },
          ranking: { kind: 'ranking_score_uncalibrated', value: 0.8 },
          prepared_signals: {
            noise: { level: 'low', classification: 'low_noise', materialized_current: true },
            reply_state: {
              state: 'no_reply_detected_high_coverage',
              negative_claim_allowed: true,
              caveats: [],
            },
            semantic_hint: {
              available: true,
              semantic_status: 'complete',
              relevance_score: 0.7,
              feature_keys: ['request_like'],
              interpretation_boundary: 'Hints only.',
            },
          },
          semantic_review: {
            status: 'complete',
            classification: 'paid_project_request',
            response_expected: true,
            commercial_value: 'commercial',
            confidence_kind: 'model_score_uncalibrated',
            confidence: 0.8,
            reason: 'The source requests paid work.',
            source_excerpt: 'Sensitive body must not be persisted by broker wrapper',
          },
          reasons: ['requires_exact_review'],
          evidence_refs: ['email_message:11111111-1111-4111-8111-111111111111'],
          limitations: ['No body read.'],
        },
      ],
      demoted: [],
      excluded: [],
      unknown: [],
    },
    counts: { qualified_candidates: 1, demoted: 0, excluded: 0, unknown: 0 },
    coverage: { returned_count: 1 },
    limitations: ['Partial coverage.'],
    recommended_next_actions: [{ tool: 'email_message_lookup_one', when: 'Read exact source.' }],
  }
}

describe('OpportunityResearchBrokerService', () => {
  it('persists only candidate refs and safe coverage while returning the bounded active preview', async () => {
    const ledger = runLedger()
    const research = researchPort(researchResult())
    const service = new OpportunityResearchBrokerService(
      undefined as any,
      research as any,
      ledger as any,
      rolloutGate() as any
    )
    const onProgress = vi.fn()

    const output = await service.research({
      tenantId: 'tenant-1',
      requestedBy: '55555555-5555-4555-8555-555555555555',
      queryTerms: ['Example'],
      onProgress,
    })

    expect(output.replayed_from_durable_candidate_set).toBe(false)
    expect((output.result as any).candidate_groups.qualified_candidates[0].title).toContain(
      'Sensitive subject'
    )
    const terminalTransition = ledger.transition.mock.calls.find(
      ([input]) => input.to === 'partial' || input.to === 'completed'
    )?.[0]
    expect(terminalTransition.result.schema).toBe(OPPORTUNITY_RESEARCH_NORMALIZED_SCHEMA_VERSION)
    expect(terminalTransition.sourceAuthorization).toEqual(opportunitySourceSet)
    expect(JSON.stringify(terminalTransition.result)).not.toContain('Sensitive subject')
    expect(JSON.stringify(terminalTransition.result)).not.toContain('person@example.test')
    expect(JSON.stringify(output.result)).not.toContain('source_authorization')
    expect(terminalTransition.result.candidate_groups.qualified_candidates[0]).toMatchObject({
      ref: 'email_message:11111111-1111-4111-8111-111111111111',
      reasons: ['requires_exact_review'],
    })
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ label: 'Loading email trust, reply coverage, and semantic hints.' })
    )
    expect(ledger.createOrReplay).toHaveBeenCalledWith(
      expect.objectContaining({
        policyDecision: expect.objectContaining({
          rollout: expect.objectContaining({
            capability_id: 'opportunity.research',
            capability_version: '1.0.0',
            execution_allowed: true,
          }),
        }),
      })
    )
    expect(research.captureSourceAuthorization).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      requestedBy: '55555555-5555-4555-8555-555555555555',
    })
    expect(research.research).toHaveBeenCalledWith(
      expect.objectContaining({ sourceAuthorization: emailSourceAuthorization })
    )
    expect(research.captureSourceAuthorization.mock.invocationCallOrder[0]).toBeLessThan(
      research.research.mock.invocationCallOrder[0]!
    )
  })

  it('replays a durable candidate set without running retrieval again', async () => {
    const durable = {
      schema: OPPORTUNITY_RESEARCH_NORMALIZED_SCHEMA_VERSION,
      status: 'partial',
      candidate_groups: { qualified_candidates: [] },
    }
    const ledger = runLedger({ status: 'partial', result_json: durable })
    const research = researchPort()
    const service = new OpportunityResearchBrokerService(
      undefined as any,
      research as any,
      ledger as any,
      rolloutGate() as any
    )

    const output = await service.research({
      tenantId: 'tenant-1',
      requestedBy: '55555555-5555-4555-8555-555555555555',
      queryTerms: ['Example'],
    })

    expect(output.replayed_from_durable_candidate_set).toBe(true)
    expect(output.result).toEqual(durable)
    expect(ledger.resolvePersistedResult).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        runId: 'broker-run-1',
        requestedBy: '55555555-5555-4555-8555-555555555555',
        serverRunLineage: null,
        binding: expect.objectContaining({
          capability_id: 'opportunity.research',
          capability_version: '1.0.0',
          adapter_key: 'sara.email.opportunity_research',
          adapter_version: '1.0.0',
          intent: expect.objectContaining({
            profile: 'missed_unanswered_inbound_requests',
            query_terms: ['Example'],
          }),
        }),
      })
    )
    expect(research.research).not.toHaveBeenCalled()
    expect(research.captureSourceAuthorization).not.toHaveBeenCalled()
    expect(research.authorizeSourceAuthorization).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      sourceAuthorization: emailSourceAuthorization,
    })
  })

  it('replays the exact large result instead of exposing its compact persistence envelope', async () => {
    const exact = {
      schema: OPPORTUNITY_RESEARCH_NORMALIZED_SCHEMA_VERSION,
      status: 'partial',
      candidate_groups: { qualified_candidates: [] },
      limitations: ['x'.repeat(70_000)],
    }
    const ledger = runLedger({
      status: 'partial',
      result_json: persistenceEnvelope(),
      resolved_result: exact,
    })
    const research = researchPort()
    const service = new OpportunityResearchBrokerService(
      undefined as any,
      research as any,
      ledger as any,
      rolloutGate() as any
    )

    const output = await service.research({
      tenantId: 'tenant-1',
      requestedBy: '55555555-5555-4555-8555-555555555555',
      queryTerms: ['Example'],
    })

    expect(output.replayed_from_durable_candidate_set).toBe(true)
    expect(output.result).toEqual(exact)
    expect(JSON.stringify(output)).not.toContain('result-backing-reference')
    expect(research.research).not.toHaveBeenCalled()
    expect(research.authorizeSourceAuthorization).toHaveBeenCalledTimes(2)
  })

  it('fails closed when a large persisted result is revoked or unavailable', async () => {
    const ledger = runLedger({
      status: 'partial',
      result_json: persistenceEnvelope(),
      resolved_result: null,
    })
    const research = researchPort()
    const service = new OpportunityResearchBrokerService(
      undefined as any,
      research as any,
      ledger as any,
      rolloutGate() as any
    )

    await expect(
      service.research({
        tenantId: 'tenant-1',
        requestedBy: '55555555-5555-4555-8555-555555555555',
        queryTerms: ['Example'],
      })
    ).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    expect(research.research).not.toHaveBeenCalled()
  })

  it('runs fresh durable research when the captured replay mailbox scope is revoked', async () => {
    const durable = {
      schema: OPPORTUNITY_RESEARCH_NORMALIZED_SCHEMA_VERSION,
      status: 'partial',
      candidate_groups: { qualified_candidates: [] },
    }
    const ledger = runLedger({ status: 'partial', result_json: durable })
    const research = researchPort(researchResult())
    research.authorizeSourceAuthorization.mockResolvedValueOnce(false).mockResolvedValue(true)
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
    const service = new OpportunityResearchBrokerService(
      undefined as any,
      research as any,
      ledger as any,
      rolloutGate() as any
    )

    const output = await service.research({
      tenantId: 'tenant-1',
      requestedBy: '55555555-5555-4555-8555-555555555555',
      queryTerms: ['Example'],
    })

    expect(output).toMatchObject({
      broker_run_id: 'broker-run-2',
      replayed_from_durable_candidate_set: false,
      fresh_reexecution: {
        re_read_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        stored_result_reused: false,
        message: expect.stringMatching(/^Re-read at .* stored result not reused\.$/),
      },
    })
    expect(ledger.resolvePersistedResult).not.toHaveBeenCalled()
    expect(research.captureSourceAuthorization).toHaveBeenCalledTimes(1)
    expect(research.research).toHaveBeenCalledTimes(1)
    expect(ledger.createOrReplay).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedBy: '55555555-5555-4555-8555-555555555555',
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

  it('fails closed before replay when immutable mailbox scope metadata is missing', async () => {
    const ledger = runLedger({
      status: 'partial',
      result_json: { schema: OPPORTUNITY_RESEARCH_NORMALIZED_SCHEMA_VERSION },
      source_authorization: null,
    })
    const research = researchPort()
    const service = new OpportunityResearchBrokerService(
      undefined as any,
      research as any,
      ledger as any,
      rolloutGate() as any
    )

    await expect(
      service.research({
        tenantId: 'tenant-1',
        requestedBy: '55555555-5555-4555-8555-555555555555',
        queryTerms: ['Example'],
      })
    ).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    expect(research.authorizeSourceAuthorization).not.toHaveBeenCalled()
    expect(ledger.resolvePersistedResult).not.toHaveBeenCalled()
  })

  it('does not execute a colliding created opportunity row', async () => {
    const ledger = runLedger({ status: 'created' })
    const research = researchPort()
    const service = new OpportunityResearchBrokerService(
      undefined as any,
      research as any,
      ledger as any,
      rolloutGate() as any
    )

    await expect(
      service.research({
        tenantId: 'tenant-1',
        requestedBy: '55555555-5555-4555-8555-555555555555',
        queryTerms: ['Example'],
      })
    ).rejects.toMatchObject({ code: 'RUN_ALREADY_ACTIVE' })
    expect(research.captureSourceAuthorization).not.toHaveBeenCalled()
    expect(research.research).not.toHaveBeenCalled()
    expect(ledger.transition).not.toHaveBeenCalled()
  })

  it('routes a terminal opportunity row with no stored result into the durable fresh key', async () => {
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
    const service = new OpportunityResearchBrokerService(
      undefined as any,
      researchPort() as any,
      ledger as any,
      rolloutGate() as any
    )

    await expect(
      service.research({
        tenantId: 'tenant-1',
        requestedBy: '55555555-5555-4555-8555-555555555555',
        queryTerms: ['Example'],
      })
    ).rejects.toMatchObject({ code: 'PRIOR_RUN_TERMINAL' })
    expect(ledger.createOrReplay).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ idempotencyKey: expect.stringMatching(/^toolbroker:fresh:/) })
    )
  })

  it.each([
    [
      'inline',
      {
        schema: OPPORTUNITY_RESEARCH_NORMALIZED_SCHEMA_VERSION,
        status: 'partial',
        candidate_groups: { qualified_candidates: [] },
      },
    ],
    ['large', persistenceEnvelope()],
  ])("does not replay another requester's %s result", async (_kind, persisted) => {
    const ledger = runLedger({
      status: 'partial',
      result_json: persisted,
      requested_by: '66666666-6666-4666-8666-666666666666',
      resolved_result: persisted,
    })
    const research = researchPort()
    const service = new OpportunityResearchBrokerService(
      undefined as any,
      research as any,
      ledger as any,
      rolloutGate() as any
    )

    await expect(
      service.research({
        tenantId: 'tenant-1',
        requestedBy: '55555555-5555-4555-8555-555555555555',
        queryTerms: ['Example'],
      })
    ).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    expect(ledger.resolvePersistedResult).not.toHaveBeenCalled()
    expect(research.research).not.toHaveBeenCalled()
  })

  it('blocks an applied disable before replaying or creating a research run', async () => {
    const durable = {
      schema: OPPORTUNITY_RESEARCH_NORMALIZED_SCHEMA_VERSION,
      status: 'partial',
      candidate_groups: { qualified_candidates: [] },
    }
    const ledger = runLedger({ status: 'partial', result_json: durable })
    const research = researchPort()
    const rollout = rolloutGate()
    rollout.assertExecutionAllowed.mockRejectedValueOnce(
      new ToolBrokerError({
        code: 'TOOL_DISABLED',
        message: 'The capability is disabled by an applied rollout decision.',
      })
    )
    const service = new OpportunityResearchBrokerService(
      undefined as any,
      research as any,
      ledger as any,
      rollout as any
    )

    await expect(
      service.research({
        tenantId: 'tenant-1',
        requestedBy: '55555555-5555-4555-8555-555555555555',
        queryTerms: ['Example'],
      })
    ).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
    expect(ledger.createOrReplay).not.toHaveBeenCalled()
    expect(research.research).not.toHaveBeenCalled()
  })

  it('rechecks rollout before retrieval and blocks work after emergency disable', async () => {
    const ledger = runLedger()
    const research = researchPort()
    const rollout = rolloutGate()
    rollout.assertExecutionAllowed
      .mockResolvedValueOnce({
        capability_id: 'opportunity.research',
        capability_version: '1.0.0',
        managed: true,
        stage: 'canary',
        execution_allowed: true,
        emergency_disabled: false,
        decision_id: 'canary-1',
        reason: 'Canary enabled.',
      })
      .mockRejectedValueOnce(
        new ToolBrokerError({
          code: 'TOOL_DISABLED',
          message: 'The capability is emergency-disabled by an applied rollout decision.',
        })
      )
    const service = new OpportunityResearchBrokerService(
      undefined as any,
      research as any,
      ledger as any,
      rollout as any
    )

    await expect(
      service.research({
        tenantId: 'tenant-1',
        requestedBy: '55555555-5555-4555-8555-555555555555',
        queryTerms: ['Example'],
      })
    ).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
    expect(ledger.createOrReplay).toHaveBeenCalledTimes(1)
    expect(research.research).not.toHaveBeenCalled()
    expect(ledger.transition).toHaveBeenCalledWith(expect.objectContaining({ to: 'failed' }))
  })

  it('does not expose a completed retrieval result after an in-flight emergency disable', async () => {
    const ledger = runLedger()
    const research = researchPort(researchResult())
    const rollout = rolloutGate()
    const allowed = {
      capability_id: 'opportunity.research',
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
    const service = new OpportunityResearchBrokerService(
      undefined as any,
      research as any,
      ledger as any,
      rollout as any
    )

    await expect(
      service.research({
        tenantId: 'tenant-1',
        requestedBy: '55555555-5555-4555-8555-555555555555',
        queryTerms: ['Example'],
      })
    ).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
    expect(research.research).toHaveBeenCalledTimes(1)
    expect(ledger.transition).toHaveBeenCalledWith(expect.objectContaining({ to: 'failed' }))
    expect(ledger.transition).not.toHaveBeenCalledWith(
      expect.objectContaining({ to: 'partial', result: expect.any(Object) })
    )
  })

  it('does not publish a first-run result when its captured mailbox scope is revoked during research', async () => {
    const ledger = runLedger()
    const research = researchPort(researchResult())
    research.research.mockImplementationOnce(async () => {
      research.authorizeSourceAuthorization.mockResolvedValue(false)
      return researchResult()
    })
    const service = new OpportunityResearchBrokerService(
      undefined as any,
      research as any,
      ledger as any,
      rolloutGate() as any
    )

    await expect(
      service.research({
        tenantId: 'tenant-1',
        requestedBy: '55555555-5555-4555-8555-555555555555',
        queryTerms: ['Example'],
      })
    ).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    expect(research.research).toHaveBeenCalledTimes(1)
    expect(research.authorizeSourceAuthorization).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      sourceAuthorization: emailSourceAuthorization,
    })
    expect(ledger.transition).toHaveBeenCalledWith(expect.objectContaining({ to: 'failed' }))
    expect(ledger.transition).not.toHaveBeenCalledWith(
      expect.objectContaining({ to: 'partial', result: expect.any(Object) })
    )
  })

  // Review of #1292: the research reads the requester's own mailboxes, so a request without a
  // usable requester is refused before a run row exists or anything is read.
  it.each([undefined, null, '', 'not-a-user'])(
    'refuses requestedBy=%s before creating a run or researching',
    async (requestedBy) => {
      const ledger = runLedger()
      const research = researchPort()
      const service = new OpportunityResearchBrokerService(
        undefined as any,
        research as any,
        ledger as any,
        rolloutGate() as any
      )
      await expect(
        service.research({
          tenantId: 'tenant-1',
          requestedBy: requestedBy as any,
          queryTerms: ['Example'],
        })
      ).rejects.toMatchObject({ code: 'INVALID_EXECUTION_CONTEXT' })
      expect(ledger.createOrReplay).not.toHaveBeenCalled()
      expect(research.research).not.toHaveBeenCalled()
    }
  )
})
