import { describe, expect, it } from 'vitest'
import { vi } from 'vitest'

import { buildToolBrokerSourceSetAuthorization } from '../toolbroker/ToolBrokerStoredSourceAuthorization'
import type { ToolBrokerRunService } from '../toolbroker/ToolBrokerRunService'
import { buildToolBrokerBriefPlan } from './ToolBrokerBriefPlanBuilder'
import { TOOL_BROKER_BRIEF_RESULT_SCHEMA } from './ToolBrokerBriefNodeExecutors'
import {
  WorkPlannerChatHandoffService,
  workPlannerChatHandoffInternals,
} from './WorkPlannerChatHandoffService'

const briefSourceAuthorization = buildToolBrokerSourceSetAuthorization({
  emailScopes: [
    {
      owner_user_id: '55555555-5555-4555-8555-555555555555',
      source_account_ids: ['11111111-1111-4111-8111-111111111111'],
      scope_digest: 'a'.repeat(64),
    },
  ],
})

const briefSourceScopeFacts = [
  {
    kind: 'email_scope' as const,
    email_scope: briefSourceAuthorization.email_scopes[0]!,
  },
]

function briefSourceAuthorities(
  emailAllowed = true,
  connectorEvidence: Record<string, unknown> = { kind: 'unavailable', reason: 'not_configured' }
) {
  return {
    email: {
      authorizeMailboxSourceAuthorization: vi.fn(async () => emailAllowed),
    },
    connector: {
      authorizeSourceAuthorization: vi.fn(async () => true),
      getBriefSourceEvidenceForRun: vi.fn(async () => connectorEvidence),
    },
  }
}

function terminalTransition(broker: Record<string, unknown>, status: 'completed' | 'failed') {
  return vi.fn(async (input: Parameters<ToolBrokerRunService['transition']>[0]) => ({
    ...broker,
    status,
    result_json: input.result,
    metrics_json: input.metrics,
  }))
}

describe('WorkPlanner chat handoff projection', () => {
  it('treats missing, malformed, or conflicting Brief source facts as unavailable', () => {
    const finalOutput = (source_scope_facts?: unknown) => ({
      output_json: {
        schema: TOOL_BROKER_BRIEF_RESULT_SCHEMA,
        ...(source_scope_facts === undefined ? {} : { source_scope_facts }),
      },
    })
    const otherAuthorization = buildToolBrokerSourceSetAuthorization({
      emailScopes: [
        {
          owner_user_id: '55555555-5555-4555-8555-555555555555',
          source_account_ids: ['11111111-1111-4111-8111-111111111111'],
          scope_digest: 'b'.repeat(64),
        },
      ],
    })

    expect(
      workPlannerChatHandoffInternals.briefSourceScopeFactsFromFinalNodes([finalOutput()])
    ).toBeNull()
    expect(
      workPlannerChatHandoffInternals.briefSourceScopeFactsFromFinalNodes([
        finalOutput([{ kind: 'connector_broker_run' }]),
      ])
    ).toBeNull()
    expect(
      workPlannerChatHandoffInternals.briefSourceScopeFactsFromFinalNodes([
        finalOutput(briefSourceScopeFacts),
        finalOutput([{ kind: 'email_scope', email_scope: otherAuthorization.email_scopes[0] }]),
      ])
    ).toBeNull()
  })

  it('reconstructs only an exact canonical Tool Broker Brief plan', () => {
    const input = {
      subject: { entity: 'company', query: 'Example Industries' },
      sources: [
        {
          source_key: 'billing',
          kind: 'semantic_connector_read' as const,
          required: false,
          max_preview_records: 10,
          semantic_intent: {
            operation: 'read',
            entity: 'invoice',
            mode: 'list',
            count: 10,
            coverage_goal: 'bounded' as const,
            result_level: 'preview',
          },
        },
        {
          source_key: 'messages',
          kind: 'email_retrieval' as const,
          required: false,
          max_preview_records: 10,
          request: { query_terms: ['Example Industries'], direction: 'inbound' as const },
        },
      ],
      budget_profile: 'balanced' as const,
      result_mode: 'summary' as const,
    }
    const plan = buildToolBrokerBriefPlan(input)

    expect(workPlannerChatHandoffInternals.reconstructToolBrokerBriefInput(plan)).toEqual(input)
    expect(
      workPlannerChatHandoffInternals.reconstructToolBrokerBriefInput({
        ...plan,
        nodes: plan.nodes.map((node) =>
          node.node_key === 'source_billing'
            ? { ...node, input: { ...node.input, untrusted_override: true } }
            : node
        ),
      })
    ).toBeNull()
  })

  it('projects canonical evidence refs into stored chat sources', () => {
    expect(
      workPlannerChatHandoffInternals.messageSourcesFromEvidenceRefs([
        'email_message:11111111-1111-4111-8111-111111111111',
        'asset_version:22222222-2222-4222-8222-222222222222',
        'email_message:11111111-1111-4111-8111-111111111111',
      ])
    ).toEqual([
      expect.objectContaining({
        title: 'Email evidence 11111111',
        url: '/emails?message=11111111-1111-4111-8111-111111111111&timeframe=all',
        entity_type: 'email_message',
        purpose: 'source',
      }),
      expect.objectContaining({
        title: 'Document evidence 22222222',
        entity_type: 'asset_version',
        purpose: 'source',
      }),
    ])
  })

  it('preserves bounded normalized brief sections and removes nested provider data', () => {
    const projected = workPlannerChatHandoffInternals.safeOutputProjection({
      schema: TOOL_BROKER_BRIEF_RESULT_SCHEMA,
      status: 'partial',
      subject: { entity: 'company', query: 'Example Industries' },
      sections: [
        {
          source_key: 'billing',
          source_kind: 'semantic_connector_read',
          status: 'success',
          previews: Array.from({ length: 8 }, (_, index) => ({
            ref: `invoice:${index + 1}`,
            entity: 'invoice',
            title: `Invoice ${index + 1}`,
            fields: {
              status: 'open',
              amount: index + 1,
              raw_provider_payload: { secret: true },
            },
            evidence_refs: [`provider_record:${index + 1}`],
            raw: { forbidden: true },
          })),
          coverage: { status: 'complete_for_request', negative_claims_allowed: true },
          limitations: [],
        },
      ],
      coverage: { source_count: 1, negative_claims_allowed: true },
      policy: { raw_provider_payloads_persisted: false },
      source_scope_facts: briefSourceScopeFacts,
    })

    expect(projected).toMatchObject({
      schema: TOOL_BROKER_BRIEF_RESULT_SCHEMA,
      sections: [
        {
          source_key: 'billing',
          previews: expect.arrayContaining([expect.objectContaining({ ref: 'invoice:1' })]),
          preview_count_omitted: 3,
        },
      ],
      policy: { raw_provider_payloads_persisted: false },
    })
    expect((projected.sections as any[])[0].previews).toHaveLength(5)
    expect(JSON.stringify(projected)).not.toMatch(/secret|"raw":/)
    expect(JSON.stringify(projected)).not.toContain('source_scope_facts')
    expect((projected.sections as any[])[0].previews[0].fields).not.toHaveProperty(
      'raw_provider_payload'
    )
  })

  it('projects an Evidence Research final pack without cursors or nested source payloads', () => {
    const approvedAnswer =
      'Résumé e\u0301vidence\r\n\r\n  Indented fact\twith internal spacing.\r\nFinal ✅'
    const projected = workPlannerChatHandoffInternals.safeOutputProjection({
      schema: 'sara.evidence-research.final-pack.v2',
      status: 'partial',
      research_run_ref: 'evidence_research_run:run-1',
      dossier_ref: 'evidence_research_dossier:run-1',
      coverage_goal: 'exhaustive',
      answer: approvedAnswer,
      evidence_refs: ['message:message-1', 'asset_text_segment:segment-1'],
      coverage: {
        completed: { count: 4, scopes: ['messages', 'segments'] },
        pending: { count: 1, scopes: ['documents'] },
        blocked: { count: 0, scopes: [] },
        uncovered: { count: 1, scopes: ['remaining_partitions'] },
        next_cursor: { message_id: 'must-not-render' },
      },
      limitations: ['Coverage is still incomplete.'],
      deterministic_fallback_used: true,
      raw_payload: { forbidden: true },
    })

    expect(projected).toMatchObject({
      schema: 'sara.evidence-research.final-pack.v2',
      status: 'partial',
      answer: approvedAnswer,
      coverage: {
        completed: { count: 4, scopes: ['messages', 'segments'] },
        pending: { count: 1, scopes: ['documents'] },
      },
      deterministic_fallback_used: true,
    })
    expect(workPlannerChatHandoffInternals.safeOutputProjection(projected)).toEqual(projected)
    expect(JSON.stringify(projected)).not.toMatch(/next_cursor|must-not-render|raw_payload/)
  })

  it('accepts only the raw producer final-pack.v2 contract for the exact research run', () => {
    const finalPack = {
      schema: 'sara.evidence-research.final-pack.v2',
      status: 'partial',
      research_run_ref: 'evidence_research_run:research-1',
      dossier_ref: 'evidence_research_run:research-1',
      coverage_goal: 'sufficient',
      answer: 'The reviewed answer with disclosed partial coverage.',
      evidence_refs: ['web:https://example.test/source'],
      coverage: {
        requested_goal: 'sufficient',
        status: 'partial',
        completed: { count: 2, scopes: ['messages'] },
        pending: { count: 1, scopes: ['documents'] },
        blocked: { count: 0, scopes: [] },
        uncovered: { count: 1, scopes: ['remaining_partitions'] },
        next_cursors: [],
      },
      limitations: ['One document partition remains.'],
    }

    expect(
      workPlannerChatHandoffInternals.isEvidenceResearchFinalPack(finalPack, 'research-1')
    ).toBe(true)
    expect(
      workPlannerChatHandoffInternals.validateEvidenceResearchFinalPack({
        output: finalPack,
        researchRunId: 'research-1',
        expectedOutputSchema: { type: 'object' },
      })
    ).toBe(true)
    const oversizedPack = { ...finalPack, answer: 'x'.repeat(129 * 1024) }
    expect(
      workPlannerChatHandoffInternals.isEvidenceResearchFinalPack(oversizedPack, 'research-1')
    ).toBe(true)
    expect(
      workPlannerChatHandoffInternals.validateEvidenceResearchFinalPack({
        output: oversizedPack,
        researchRunId: 'research-1',
        expectedOutputSchema: { type: 'object' },
      })
    ).toBe(false)
    expect(
      workPlannerChatHandoffInternals.isEvidenceResearchFinalPack(finalPack, 'another-run')
    ).toBe(false)
    expect(
      workPlannerChatHandoffInternals.isEvidenceResearchFinalPack(
        { ...finalPack, assistant_prose: 'not producer output' },
        'research-1'
      )
    ).toBe(false)
    expect(
      workPlannerChatHandoffInternals.isEvidenceResearchFinalPack(
        { ...finalPack, coverage: { ...finalPack.coverage, completed: { count: -1, scopes: [] } } },
        'research-1'
      )
    ).toBe(false)
  })

  it('projects a failed Evidence Research handoff without internal run or node identifiers', () => {
    const projected = workPlannerChatHandoffInternals.evidenceResearchFailureProjection({
      status: 'failed',
      stage: 'dossier_reduction',
      partialEvidencePreserved: true,
      coverage: {
        completed: 51,
        nested: { node_key: 'dossier_merge_01_0004' },
      },
    })

    expect(projected).toEqual({
      schema: 'sara.evidence-research.background-failure.v1',
      status: 'failed',
      stage: 'dossier_reduction',
      reason: 'required_llm_stage_exhausted',
      partial_evidence_preserved: true,
      coverage: { completed: 51 },
    })
    expect(JSON.stringify(projected)).not.toContain('dossier_merge_01_0004')
  })

  it('preserves the bounded WorkPlanner partial contract without internal source metadata', () => {
    const projected = workPlannerChatHandoffInternals.safeWorkPlannerPartialResultProjection({
      schema: 'sara.workplanner.partial-result.v1',
      status: 'partial',
      completed_nodes: ['source_messages'],
      failed_nodes: [
        { node_key: 'source_billing', required: false, error_code: 'SOURCE_UNAVAILABLE' },
      ],
      running_nodes: [],
      queued_nodes: ['final_pack'],
      usable_evidence: [{ node_key: 'source_messages', refs: ['email_message:1'] }],
      coverage_gaps: ['Billing is unavailable.'],
      recommended_next_actions: ['Retry billing.'],
      source_scope_facts: briefSourceScopeFacts,
      raw_node_output: { forbidden: true },
    })

    expect(projected).toMatchObject({
      schema: 'sara.workplanner.partial-result.v1',
      status: 'partial',
      completed_nodes: ['source_messages'],
      failed_nodes: [{ node_key: 'source_billing', error_code: 'SOURCE_UNAVAILABLE' }],
      usable_evidence: [{ node_key: 'source_messages', refs: ['email_message:1'] }],
      coverage_gaps: ['Billing is unavailable.'],
    })
    expect(JSON.stringify(projected)).not.toMatch(/source_scope_facts|raw_node_output|forbidden/)
  })
})

describe('WorkPlanner chat handoff delivery path', () => {
  it('binds a background brief to source authorization and preserves its fresh-read notice', async () => {
    const plannerRow = {
      id: 'planner-1',
      status: 'completed',
      parent_broker_run_id: 'broker-1',
      coverage_json: { status: 'complete_for_request' },
      partial_result_json: {
        schema: 'sara.workplanner.partial-result.v1',
        status: 'completed',
        completed_nodes: ['final_pack'],
        failed_nodes: [],
        running_nodes: [],
        queued_nodes: [],
        usable_evidence: [],
        coverage_gaps: [],
        recommended_next_actions: [],
        source_scope_facts: briefSourceScopeFacts,
      },
      metrics_json: {},
      error_json: null,
    }
    const broker = {
      id: 'broker-1',
      status: 'executing',
      capability_id: 'toolbroker.brief',
      agent_session_id: null,
      agent_session_run_id: null,
      plan_json: {
        fresh_reexecution: {
          re_read_at: '2026-09-28T09:21:00.000Z',
          stored_result_reused: false,
          message: 'Re-read at 2026-09-28T09:21:00.000Z, stored result not reused.',
        },
      },
    }
    const finalNode = {
      node_key: 'final_pack',
      status: 'completed',
      output_json: {
        schema: TOOL_BROKER_BRIEF_RESULT_SCHEMA,
        status: 'success',
        sections: [],
        coverage: { status: 'complete_for_request' },
        source_scope_facts: briefSourceScopeFacts,
      },
    }
    const db: any = {
      selectFrom: (table: string) => {
        const builder: any = {
          selectAll: () => builder,
          select: () => builder,
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          executeTakeFirst: async () => (table === 'workplanner_run' ? plannerRow : undefined),
          execute: async () => (table === 'workplanner_node' ? [finalNode] : []),
        }
        return builder
      },
    }
    const brokerRuns = {
      get: vi.fn(async () => broker),
      transition: terminalTransition(broker, 'completed'),
      appendEvent: vi.fn(async () => undefined),
    }
    const authorities = briefSourceAuthorities()
    const service = new WorkPlannerChatHandoffService(
      db,
      {} as any,
      brokerRuns as any,
      {} as any,
      authorities as any
    )

    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).resolves.toMatchObject({ kind: 'not_linked' })
    expect(brokerRuns.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'completed',
        sourceAuthorization: briefSourceAuthorization,
        result: expect.objectContaining({
          fresh_reexecution: {
            re_read_at: '2026-09-28T09:21:00.000Z',
            stored_result_reused: false,
            message: 'Re-read at 2026-09-28T09:21:00.000Z, stored result not reused.',
          },
          limitations: ['Re-read at 2026-09-28T09:21:00.000Z, stored result not reused.'],
        }),
      })
    )
    expect(JSON.stringify(brokerRuns.transition.mock.calls[0]?.[0].result)).not.toContain(
      'source_scope_facts'
    )
    expect(authorities.email.authorizeMailboxSourceAuthorization).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      sourceAuthorization: briefSourceAuthorization.email_scopes[0],
    })
  })

  it('stamps a canonical completion-time notice when a same-parent fresh Brief successor wins', async () => {
    const basePlan = buildToolBrokerBriefPlan({
      subject: { entity: 'company', query: 'Example Industries' },
      sources: [
        {
          source_key: 'messages',
          kind: 'email_retrieval',
          request: { query_terms: ['Example Industries'] },
        },
        {
          source_key: 'billing_messages',
          kind: 'email_retrieval',
          request: { query_terms: ['invoice'] },
        },
      ],
    })
    const plannerRow = {
      id: 'planner-2',
      status: 'completed',
      parent_broker_run_id: 'broker-1',
      plan_json: {
        ...basePlan,
        metadata: {
          ...basePlan.metadata,
          brief_fresh_recovery_schema: 'sara.toolbroker.brief-fresh-recovery.v1',
          brief_fresh_recovery_generation: 2,
          predecessor_workplanner_run_id: 'planner-1',
          fresh_reexecution_requested_at: '2026-09-28T09:20:00.000Z',
        },
      },
      coverage_json: { status: 'complete_for_request' },
      partial_result_json: null,
      metrics_json: {},
      error_json: null,
    }
    const broker = {
      id: 'broker-1',
      status: 'executing',
      capability_id: 'toolbroker.brief',
      requested_by: '55555555-5555-4555-8555-555555555555',
      agent_session_id: null,
      agent_session_run_id: null,
      plan_json: {},
    }
    const finalNode = {
      node_key: 'final_pack',
      status: 'completed',
      output_json: {
        schema: TOOL_BROKER_BRIEF_RESULT_SCHEMA,
        status: 'success',
        sections: [],
        coverage: { status: 'complete_for_request' },
        source_scope_facts: briefSourceScopeFacts,
      },
    }
    const db: any = {
      selectFrom: (table: string) => {
        const builder: any = {
          selectAll: () => builder,
          select: () => builder,
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          executeTakeFirst: async () => (table === 'workplanner_run' ? plannerRow : undefined),
          execute: async () => (table === 'workplanner_node' ? [finalNode] : []),
        }
        return builder
      },
    }
    const brokerRuns = {
      get: vi.fn(async () => broker),
      transition: terminalTransition(broker, 'completed'),
      appendEvent: vi.fn(async () => undefined),
    }
    const service = new WorkPlannerChatHandoffService(
      db,
      {} as any,
      brokerRuns as any,
      {} as any,
      briefSourceAuthorities() as any
    )

    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-2' })
    ).resolves.toMatchObject({ kind: 'not_linked' })
    const result = brokerRuns.transition.mock.calls[0]?.[0].result as Record<string, any>
    expect(result.fresh_reexecution).toMatchObject({
      stored_result_reused: false,
      message: expect.stringMatching(/^Re-read at .*Z, stored result not reused\.$/),
    })
    expect(new Date(result.fresh_reexecution.re_read_at).toISOString()).toBe(
      result.fresh_reexecution.re_read_at
    )
    expect(result.limitations).toContain(result.fresh_reexecution.message)
  })

  it('stamps a canonical completion-time notice when an exact-source terminal successor wins', async () => {
    const plannerRow = {
      id: 'planner-2',
      status: 'completed',
      parent_broker_run_id: 'broker-2',
      plan_json: buildToolBrokerBriefPlan({
        subject: { entity: 'company', query: 'Example Industries' },
        sources: [
          {
            source_key: 'messages',
            kind: 'email_retrieval',
            request: { query_terms: ['Example Industries'] },
          },
          {
            source_key: 'billing_messages',
            kind: 'email_retrieval',
            request: { query_terms: ['invoice'] },
          },
        ],
      }),
      coverage_json: { status: 'complete_for_request' },
      partial_result_json: null,
      metrics_json: {},
      error_json: null,
    }
    const broker = {
      id: 'broker-2',
      status: 'executing',
      capability_id: 'toolbroker.brief',
      requested_by: '55555555-5555-4555-8555-555555555555',
      agent_session_id: null,
      agent_session_run_id: null,
      plan_json: {
        terminal_replay: {
          schema: 'sara.toolbroker.brief-terminal-replay.v1',
          predecessor_broker_run_id: 'broker-1',
          predecessor_workplanner_run_id: 'planner-1',
          generation: 1,
          requested_at: '2026-09-28T10:00:00.000Z',
        },
      },
    }
    const finalNode = {
      node_key: 'final_pack',
      status: 'completed',
      output_json: {
        schema: TOOL_BROKER_BRIEF_RESULT_SCHEMA,
        status: 'success',
        sections: [],
        coverage: { status: 'complete_for_request' },
        source_scope_facts: briefSourceScopeFacts,
      },
    }
    const db: any = {
      selectFrom: (table: string) => {
        const builder: any = {
          selectAll: () => builder,
          select: () => builder,
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          executeTakeFirst: async () => (table === 'workplanner_run' ? plannerRow : undefined),
          execute: async () => (table === 'workplanner_node' ? [finalNode] : []),
        }
        return builder
      },
    }
    const brokerRuns = {
      get: vi.fn(async () => broker),
      transition: terminalTransition(broker, 'completed'),
      appendEvent: vi.fn(async () => undefined),
    }
    const service = new WorkPlannerChatHandoffService(
      db,
      {} as any,
      brokerRuns as any,
      {} as any,
      briefSourceAuthorities() as any
    )

    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-2' })
    ).resolves.toMatchObject({ kind: 'not_linked' })
    const result = brokerRuns.transition.mock.calls[0]?.[0].result as Record<string, any>
    expect(result.fresh_reexecution).toMatchObject({
      stored_result_reused: false,
      message: expect.stringMatching(/^Re-read at .*Z, stored result not reused\.$/),
    })
    expect(new Date(result.fresh_reexecution.re_read_at).toISOString()).toBe(
      result.fresh_reexecution.re_read_at
    )
    expect(result.fresh_reexecution.re_read_at).not.toBe('2026-09-28T10:00:00.000Z')
    expect(result.limitations).toContain(result.fresh_reexecution.message)
  })

  it('accepts only exact canonical terminal-replay metadata', () => {
    const terminalReplay = {
      schema: 'sara.toolbroker.brief-terminal-replay.v1',
      predecessor_broker_run_id: 'broker-1',
      predecessor_workplanner_run_id: 'planner-1',
      generation: 1,
      requested_at: '2026-09-28T10:00:00.000Z',
    }

    expect(
      workPlannerChatHandoffInternals.briefTerminalReplayRequestedAt({
        terminal_replay: terminalReplay,
      })
    ).toBe(terminalReplay.requested_at)
    expect(() =>
      workPlannerChatHandoffInternals.briefTerminalReplayRequestedAt({
        terminal_replay: { ...terminalReplay, requested_at: '2026-09-28T10:00:00Z' },
      })
    ).toThrow('Background brief terminal-replay metadata is malformed.')
    expect(() =>
      workPlannerChatHandoffInternals.briefTerminalReplayRequestedAt({
        terminal_replay: { ...terminalReplay, untrusted: true },
      })
    ).toThrow('Background brief terminal-replay metadata is malformed.')
  })

  it('publishes a newly completed no-revision Brief once with a model-visible replay limit', async () => {
    const terminalReplayInput = {
      subject: { entity: 'company', query: 'Example Industries' },
      sources: [
        {
          source_key: 'billing',
          kind: 'semantic_connector_read' as const,
          required: false,
          max_preview_records: 10,
          semantic_intent: {
            operation: 'read',
            entity: 'invoice',
            mode: 'list',
            count: 10,
            coverage_goal: 'bounded' as const,
            result_level: 'preview',
          },
        },
        {
          source_key: 'messages',
          kind: 'email_retrieval' as const,
          required: false,
          max_preview_records: 10,
          request: { query_terms: ['Example Industries'] },
        },
      ],
    }
    const connectorFacts = [
      {
        kind: 'connector_broker_run' as const,
        broker_run_id: 'nested-broker-1',
        node_key: 'source-billing',
        attempt: 1,
      },
      briefSourceScopeFacts[0]!,
    ]
    const plannerRow = {
      id: 'planner-1',
      status: 'completed',
      parent_broker_run_id: 'broker-1',
      coverage_json: { status: 'complete_for_request' },
      partial_result_json: null,
      metrics_json: {},
      error_json: null,
      plan_json: buildToolBrokerBriefPlan(terminalReplayInput),
    }
    const broker = {
      id: 'broker-1',
      status: 'executing',
      capability_id: 'toolbroker.brief',
      requested_by: '55555555-5555-4555-8555-555555555555',
      agent_session_id: null,
      agent_session_run_id: null,
      idempotency_key: 'original-brief-key',
      plan_json: {},
    }
    const finalNode = {
      node_key: 'final_pack',
      status: 'completed',
      output_json: {
        schema: TOOL_BROKER_BRIEF_RESULT_SCHEMA,
        status: 'success',
        sections: [],
        coverage: { status: 'complete_for_request' },
        source_scope_facts: connectorFacts,
      },
    }
    const db: any = {
      selectFrom: (table: string) => {
        const builder: any = {
          selectAll: () => builder,
          select: () => builder,
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          executeTakeFirst: async () => (table === 'workplanner_run' ? plannerRow : undefined),
          execute: async () => (table === 'workplanner_node' ? [finalNode] : []),
        }
        return builder
      },
    }
    const brokerRuns = {
      get: vi.fn(async () => broker),
      transition: terminalTransition(broker, 'completed'),
      appendEvent: vi.fn(async () => undefined),
    }
    const limitation =
      'This fresh connector result has no replayable credential revision; a later replay will re-read and re-synthesize the Brief.'
    const authorities = briefSourceAuthorities(true, {
      kind: 'fresh_only',
      nested_run_id: 'nested-broker-1',
      nested_run_result_sha256: 'a'.repeat(64),
      limitation,
    })
    const briefBroker = {
      briefFreshFromTerminalReplay: vi.fn(async () => ({
        broker_run_id: 'broker-2',
        workplanner_run_id: 'planner-2',
      })),
      briefFreshFromRecovery: vi.fn(),
    }
    const service = new WorkPlannerChatHandoffService(
      db,
      {} as any,
      brokerRuns as any,
      {} as any,
      authorities as any,
      briefBroker as any
    )

    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).resolves.toMatchObject({ kind: 'not_linked' })
    expect(brokerRuns.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({ limitations: [limitation] }),
      })
    )
    expect(brokerRuns.transition.mock.calls[0]?.[0]).not.toHaveProperty('sourceAuthorization')
    expect(briefBroker.briefFreshFromRecovery).not.toHaveBeenCalled()

    authorities.email.authorizeMailboxSourceAuthorization.mockResolvedValue(false)
    briefBroker.briefFreshFromRecovery.mockResolvedValue({
      broker_run_id: 'broker-1',
      workplanner_run_id: 'planner-revoked-refresh',
    })
    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).resolves.toMatchObject({
      kind: 'not_ready',
      workplanner_run_id: 'planner-revoked-refresh',
    })
    expect(briefBroker.briefFreshFromRecovery).toHaveBeenCalledTimes(1)

    Object.assign(broker, {
      status: 'completed',
      result_json: {
        schema: 'sara.toolbroker.persistence-partial.v1',
        partial: true,
        status: 'partial',
        backing: { asset_version_id: 'backing-1' },
      },
      metrics_json: { terminal_workplanner_run_id: 'planner-1' },
    })
    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).resolves.toEqual({
      kind: 'not_ready',
      workplanner_run_id: 'planner-2',
      broker_run_id: 'broker-2',
      chat: null,
    })
    expect(brokerRuns.transition).toHaveBeenCalledTimes(1)
    expect(briefBroker.briefFreshFromTerminalReplay).toHaveBeenCalledWith(
      expect.objectContaining({
        ...terminalReplayInput,
        background: true,
      }),
      'broker-1',
      'planner-1'
    )
    expect(briefBroker.briefFreshFromRecovery).toHaveBeenCalledTimes(1)
  })

  it('requeues the complete canonical Brief plan when a source cannot authorize old final bytes', async () => {
    const recoveryInput = {
      subject: { entity: 'company', query: 'Example Industries' },
      sources: [
        {
          source_key: 'billing',
          kind: 'semantic_connector_read' as const,
          required: true,
          max_preview_records: 10,
          semantic_intent: {
            operation: 'read',
            entity: 'invoice',
            mode: 'list',
            count: 10,
            coverage_goal: 'bounded' as const,
            result_level: 'preview',
          },
        },
        {
          source_key: 'messages',
          kind: 'email_retrieval' as const,
          required: false,
          max_preview_records: 10,
          request: { query_terms: ['Example Industries'] },
        },
      ],
      budget_profile: 'balanced' as const,
      result_mode: 'summary' as const,
    }
    const connectorFacts = [
      {
        kind: 'connector_broker_run' as const,
        broker_run_id: 'nested-broker-1',
        node_key: 'source-billing',
        attempt: 1,
      },
      briefSourceScopeFacts[0]!,
    ]
    const plannerRow = {
      id: 'planner-1',
      status: 'completed',
      parent_broker_run_id: 'broker-1',
      coverage_json: { status: 'complete_for_request' },
      partial_result_json: null,
      metrics_json: {},
      error_json: null,
      plan_json: buildToolBrokerBriefPlan(recoveryInput),
    }
    const broker = {
      id: 'broker-1',
      status: 'executing',
      capability_id: 'toolbroker.brief',
      requested_by: '55555555-5555-4555-8555-555555555555',
      agent_session_id: null,
      agent_session_run_id: null,
      plan_json: {},
    }
    const finalNode = {
      node_key: 'final_pack',
      status: 'completed',
      output_json: {
        schema: TOOL_BROKER_BRIEF_RESULT_SCHEMA,
        status: 'success',
        sections: [],
        coverage: { status: 'complete_for_request' },
        source_scope_facts: connectorFacts,
      },
    }
    const db: any = {
      selectFrom: (table: string) => {
        const builder: any = {
          selectAll: () => builder,
          select: () => builder,
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          executeTakeFirst: async () => (table === 'workplanner_run' ? plannerRow : undefined),
          execute: async () => (table === 'workplanner_node' ? [finalNode] : []),
        }
        return builder
      },
    }
    const brokerRuns = {
      get: vi.fn(async () => broker),
      transition: vi.fn(),
      appendEvent: vi.fn(async () => undefined),
    }
    const authorities = briefSourceAuthorities(true, {
      kind: 'unavailable',
      reason: 'nested_run_not_terminal',
    })
    const briefBroker = {
      briefFreshFromRecovery: vi.fn(async () => ({
        broker_run_id: 'broker-1',
        workplanner_run_id: 'planner-2',
        predecessor_workplanner_run_id: 'planner-1',
        fresh_reexecution_requested_at: '2026-09-28T09:20:00.000Z',
        recovery_generation: 1,
        queue_intent_id: 'intent-1',
        queue_delivery_pending: false,
        status: 'queued',
      })),
    }
    const service = new WorkPlannerChatHandoffService(
      db,
      {} as any,
      brokerRuns as any,
      {} as any,
      authorities as any,
      briefBroker as any
    )

    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).resolves.toEqual({
      kind: 'not_ready',
      workplanner_run_id: 'planner-2',
      broker_run_id: 'broker-1',
      chat: null,
    })
    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).resolves.toMatchObject({ kind: 'not_ready', workplanner_run_id: 'planner-2' })
    expect(briefBroker.briefFreshFromRecovery).toHaveBeenCalledTimes(2)
    expect(briefBroker.briefFreshFromRecovery).toHaveBeenCalledWith(
      expect.objectContaining({
        ...recoveryInput,
        tenantId: 'tenant-1',
        requestedBy: '55555555-5555-4555-8555-555555555555',
        background: true,
        priorWorkPlannerRunId: 'planner-1',
      }),
      'broker-1'
    )
    expect(brokerRuns.transition).not.toHaveBeenCalled()
    expect(authorities.connector.getBriefSourceEvidenceForRun).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      requestedBy: '55555555-5555-4555-8555-555555555555',
      brokerRunId: 'nested-broker-1',
      workPlannerRunId: 'planner-1',
      nodeKey: 'source-billing',
      attempt: 1,
    })
    expect(authorities.email.authorizeMailboxSourceAuthorization).not.toHaveBeenCalled()

    authorities.connector.getBriefSourceEvidenceForRun.mockResolvedValue({
      kind: 'unavailable',
      reason: 'nested_run_requester_mismatch',
    })
    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).rejects.toThrow('source authorization is missing or malformed')
    expect(briefBroker.briefFreshFromRecovery).toHaveBeenCalledTimes(2)

    const recoveryLimitation =
      'This fresh connector result remains non-replayable and will be re-read on a later request.'
    authorities.connector.getBriefSourceEvidenceForRun.mockResolvedValue({
      kind: 'fresh_only',
      nested_run_id: 'nested-broker-2',
      nested_run_result_sha256: 'b'.repeat(64),
      limitation: recoveryLimitation,
    })
    ;(plannerRow as any).plan_json = {
      ...buildToolBrokerBriefPlan(recoveryInput),
      metadata: {
        ...buildToolBrokerBriefPlan(recoveryInput).metadata,
        brief_fresh_recovery_schema: 'sara.toolbroker.brief-fresh-recovery.v1',
        brief_fresh_recovery_generation: 1,
        predecessor_workplanner_run_id: 'planner-1',
        fresh_reexecution_requested_at: '2026-09-28T09:20:00.000Z',
      },
    }
    brokerRuns.transition.mockImplementation(
      terminalTransition(broker, 'completed').getMockImplementation()!
    )
    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-2' })
    ).resolves.toMatchObject({ kind: 'not_linked', workplanner_run_id: 'planner-2' })
    expect(briefBroker.briefFreshFromRecovery).toHaveBeenCalledTimes(2)
    expect(brokerRuns.transition).toHaveBeenCalledTimes(1)
    expect(brokerRuns.transition.mock.calls[0]?.[0].result).toMatchObject({
      fresh_reexecution: { stored_result_reused: false },
      limitations: expect.arrayContaining([recoveryLimitation]),
    })

    authorities.connector.getBriefSourceEvidenceForRun.mockResolvedValue({
      kind: 'unavailable',
      reason: 'brief_fresh_recovery_required',
    })
    ;(plannerRow as any).plan_json = {
      ...buildToolBrokerBriefPlan(recoveryInput),
      nodes: buildToolBrokerBriefPlan(recoveryInput).nodes.map((node) =>
        node.node_key === 'source_billing'
          ? { ...node, input: { ...node.input, untrusted_override: true } }
          : node
      ),
    }
    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).rejects.toThrow('canonical recovery plan is missing or malformed')
    expect(briefBroker.briefFreshFromRecovery).toHaveBeenCalledTimes(2)
  })

  it('persists the Case Research fresh-read disclosure in the model-visible handoff result', async () => {
    const plannerRow = {
      id: 'planner-1',
      status: 'completed',
      parent_broker_run_id: 'broker-1',
      coverage_json: { source_chain_count: 1 },
      partial_result_json: null,
      metrics_json: {},
      error_json: null,
    }
    const broker = {
      id: 'broker-1',
      status: 'executing',
      capability_id: 'case.research',
      agent_session_id: null,
      agent_session_run_id: null,
      execution_snapshot_json: {
        case_research_reread: {
          schema: 'sara.toolbroker.case-research-reread.v1',
          root_broker_run_id: 'stale-broker-run',
          prior_broker_run_id: 'stale-broker-run',
          generation: 1,
          re_read_at: '2026-09-28T09:22:00.000Z',
          stored_result_reused: false,
        },
      },
    }
    const db: any = {
      selectFrom: (table: string) => {
        const builder: any = {
          selectAll: () => builder,
          select: () => builder,
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          executeTakeFirst: async () => (table === 'workplanner_run' ? plannerRow : undefined),
          execute: async () =>
            table === 'workplanner_node'
              ? [
                  {
                    node_key: 'persist_dossier',
                    status: 'completed',
                    output_json: { dossier_ref: 'evidence_dossier:fresh' },
                  },
                ]
              : [],
        }
        return builder
      },
    }
    const brokerRuns = {
      get: vi.fn(async () => broker),
      transition: terminalTransition(broker, 'completed'),
      appendEvent: vi.fn(async () => undefined),
    }
    const service = new WorkPlannerChatHandoffService(db, {} as any, brokerRuns as any, {} as any)

    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).resolves.toMatchObject({ kind: 'not_linked' })
    expect(brokerRuns.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({
          fresh_reexecution: {
            re_read_at: '2026-09-28T09:22:00.000Z',
            stored_result_reused: false,
            message: 'Re-read at 2026-09-28T09:22:00.000Z, stored result not reused.',
          },
          limitations: ['Re-read at 2026-09-28T09:22:00.000Z, stored result not reused.'],
        }),
      })
    )
  })

  it('includes the Case Research fresh-read disclosure in direct evidence delivery', async () => {
    const plannerRow = {
      id: 'planner-1',
      status: 'completed',
      parent_broker_run_id: 'broker-1',
      coverage_json: { source_chain_count: 1 },
      partial_result_json: null,
      metrics_json: {},
      error_json: null,
    }
    const evidenceProjection = {
      id: 'evidence-1',
      status: 'completed',
      handoff_message_id: null,
      interim_result_json: null,
      coverage_json: { source_chain_count: 1 },
      result_json: null,
    }
    const broker = {
      id: 'broker-1',
      status: 'executing',
      capability_id: 'case.research',
      agent_session_id: 'session-1',
      agent_session_run_id: 'session-run-1',
      execution_snapshot_json: {
        case_research_reread: {
          schema: 'sara.toolbroker.case-research-reread.v1',
          root_broker_run_id: 'stale-broker-run',
          prior_broker_run_id: 'stale-broker-run',
          generation: 1,
          re_read_at: '2026-09-28T09:22:00.000Z',
          stored_result_reused: false,
        },
      },
    }
    const finalPack = {
      node_key: 'answer_synthesis',
      status: 'completed',
      output_json: {
        schema: 'sara.evidence-research.final-pack.v2',
        status: 'completed',
        answer: 'Reviewed fresh answer.',
        evidence_refs: ['email_message:11111111-1111-4111-8111-111111111111'],
        coverage: {},
        limitations: [],
      },
    }
    const db: any = {
      selectFrom: (table: string) => {
        const builder: any = {
          selectAll: () => builder,
          select: () => builder,
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          executeTakeFirst: async () =>
            table === 'workplanner_run'
              ? plannerRow
              : table === 'evidence_research_run'
                ? evidenceProjection
                : table === 'agent_session_run'
                  ? { chat_turn_id: 'turn-1' }
                  : undefined,
          execute: async () => (table === 'workplanner_node' ? [finalPack] : []),
        }
        return builder
      },
    }
    const brokerRuns = {
      get: vi.fn(async () => broker),
      transition: terminalTransition(broker, 'completed'),
      appendEvent: vi.fn(async () => undefined),
    }
    const chatTurns = {
      finalizeBackgroundDependencyResult: vi.fn(async () => ({
        kind: 'created',
        message: null,
      })),
      resumeBackgroundDependency: vi.fn(),
    }
    const service = new WorkPlannerChatHandoffService(
      db,
      {} as any,
      brokerRuns as any,
      chatTurns as any
    )

    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).resolves.toMatchObject({ kind: 'delivered' })
    expect(chatTurns.finalizeBackgroundDependencyResult).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          'Re-read at 2026-09-28T09:22:00.000Z, stored result not reused.\n\nReviewed fresh answer.',
      })
    )
    expect(chatTurns.resumeBackgroundDependency).not.toHaveBeenCalled()
  })

  it('requeues the canonical Brief before terminalization when final source facts are missing', async () => {
    const recoveryInput = {
      subject: { entity: 'company', query: 'Example Industries' },
      sources: [
        {
          source_key: 'messages',
          kind: 'email_retrieval' as const,
          required: false,
          max_preview_records: 10,
          request: { query_terms: ['Example Industries'] },
        },
        {
          source_key: 'billing',
          kind: 'email_retrieval' as const,
          required: false,
          max_preview_records: 10,
          request: { query_terms: ['invoice'] },
        },
      ],
    }
    const plannerRow = {
      id: 'planner-1',
      status: 'completed',
      parent_broker_run_id: 'broker-1',
      coverage_json: {},
      partial_result_json: null,
      metrics_json: {},
      plan_json: buildToolBrokerBriefPlan(recoveryInput),
    }
    const broker = {
      id: 'broker-1',
      status: 'executing',
      capability_id: 'toolbroker.brief',
      requested_by: '55555555-5555-4555-8555-555555555555',
      agent_session_id: null,
      agent_session_run_id: null,
    }
    const brokerRuns = {
      get: vi.fn(async () => broker),
      transition: vi.fn(),
    }
    const db: any = {
      selectFrom: (table: string) => {
        const builder: any = {
          selectAll: () => builder,
          select: () => builder,
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          executeTakeFirst: async () => (table === 'workplanner_run' ? plannerRow : undefined),
          execute: async () =>
            table === 'workplanner_node'
              ? [
                  {
                    node_key: 'final_pack',
                    status: 'completed',
                    output_json: { schema: TOOL_BROKER_BRIEF_RESULT_SCHEMA, status: 'success' },
                  },
                ]
              : [],
        }
        return builder
      },
    }
    const briefBroker = {
      briefFreshFromTerminalReplay: vi.fn(),
      briefFreshFromRecovery: vi.fn(async () => ({
        broker_run_id: 'broker-1',
        workplanner_run_id: 'planner-2',
      })),
    }
    const service = new WorkPlannerChatHandoffService(
      db,
      {} as any,
      brokerRuns as any,
      {} as any,
      undefined,
      briefBroker as any
    )

    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).resolves.toMatchObject({
      kind: 'not_ready',
      workplanner_run_id: 'planner-2',
      broker_run_id: 'broker-1',
    })
    expect(briefBroker.briefFreshFromRecovery).toHaveBeenCalledWith(
      expect.objectContaining({ ...recoveryInput, priorWorkPlannerRunId: 'planner-1' }),
      'broker-1'
    )
    expect(brokerRuns.transition).not.toHaveBeenCalled()
  })

  it('uses the existing background failure resume path when no reviewed final pack exists', async () => {
    const plannerRow = {
      id: 'planner-1',
      status: 'failed',
      parent_broker_run_id: 'broker-1',
      coverage_json: { status: 'partial' },
      partial_result_json: { preserved: true },
      metrics_json: {},
      error_json: { code: 'WORKPLANNER_REQUIRED_NODE_FAILED' },
    }
    const evidenceProjection = {
      id: 'evidence-1',
      status: 'failed',
      handoff_message_id: null,
      interim_result_json: { preserved: true },
      coverage_json: { status: 'partial' },
      result_json: null,
    }
    const broker = {
      id: 'broker-1',
      status: 'executing',
      agent_session_id: 'session-1',
      agent_session_run_id: 'session-run-1',
    }
    const db: any = {
      selectFrom: (table: string) => {
        const builder: any = {
          selectAll: () => builder,
          select: () => builder,
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          executeTakeFirst: async () =>
            table === 'workplanner_run'
              ? plannerRow
              : table === 'evidence_research_run'
                ? evidenceProjection
                : table === 'workplanner_node'
                  ? { node_type: 'answer_synthesis' }
                  : table === 'agent_session_run'
                    ? { chat_turn_id: 'turn-1' }
                    : undefined,
          execute: async () => [],
        }
        return builder
      },
    }
    const brokerRuns = {
      get: vi.fn(async () => broker),
      transition: terminalTransition(broker, 'failed'),
      appendEvent: vi.fn().mockResolvedValue(undefined),
    }
    const chatTurns = {
      finalizeBackgroundDependencyResult: vi.fn(),
      resumeBackgroundDependency: vi.fn(async () => ({
        kind: 'dispatched',
        turn: { id: 'turn-1', status: 'dispatching' },
        queueJobId: 'job-1',
      })),
    }
    const service = new WorkPlannerChatHandoffService(
      db,
      {} as any,
      brokerRuns as any,
      chatTurns as any
    )

    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).resolves.toMatchObject({ kind: 'delivered' })
    expect(chatTurns.finalizeBackgroundDependencyResult).not.toHaveBeenCalled()
    expect(chatTurns.resumeBackgroundDependency).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        turnId: 'turn-1',
        dependencyRunId: 'planner-1',
        dependencyStatus: 'failed',
        safeResult: {
          schema: 'sara.evidence-research.background-failure.v1',
          status: 'failed',
          stage: 'answer_synthesis',
          reason: 'required_llm_stage_exhausted',
          partial_evidence_preserved: true,
          coverage: { status: 'partial' },
        },
      })
    )
  })

  it('does not deliver local bytes when another WorkPlanner run wins the parent Broker terminal CAS', async () => {
    const plannerRow = {
      id: 'planner-1',
      status: 'completed',
      parent_broker_run_id: 'broker-1',
      coverage_json: {},
      partial_result_json: null,
      metrics_json: {},
      error_json: null,
    }
    const broker = {
      id: 'broker-1',
      status: 'executing',
      agent_session_id: 'session-1',
      agent_session_run_id: 'session-run-1',
    }
    const db: any = {
      selectFrom: (table: string) => {
        const builder: any = {
          selectAll: () => builder,
          select: () => builder,
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          executeTakeFirst: async () => (table === 'workplanner_run' ? plannerRow : undefined),
          execute: async () => [],
        }
        return builder
      },
    }
    const brokerRuns = {
      get: vi.fn(async () => broker),
      transition: vi.fn(async () => ({
        ...broker,
        status: 'completed',
        result_json: { workplanner_run_id: 'planner-2' },
        metrics_json: { terminal_workplanner_run_id: 'planner-2' },
      })),
      appendEvent: vi.fn(),
    }
    const chatTurns = { resumeBackgroundDependency: vi.fn() }
    const service = new WorkPlannerChatHandoffService(
      db,
      {} as any,
      brokerRuns as any,
      chatTurns as any
    )

    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).resolves.toEqual({
      kind: 'not_ready',
      workplanner_run_id: 'planner-1',
      broker_run_id: 'broker-1',
      chat: null,
    })
    expect(brokerRuns.appendEvent).not.toHaveBeenCalled()
    expect(chatTurns.resumeBackgroundDependency).not.toHaveBeenCalled()
  })

  it('rejects a pre-existing terminal parent owned by another WorkPlanner run before projection', async () => {
    const plannerRow = {
      id: 'planner-1',
      status: 'completed',
      parent_broker_run_id: 'broker-1',
    }
    const brokerRuns = {
      get: vi.fn(async () => ({
        id: 'broker-1',
        status: 'completed',
        result_json: { workplanner_run_id: 'planner-2' },
        metrics_json: { terminal_workplanner_run_id: 'planner-2' },
      })),
      transition: vi.fn(),
    }
    const db: any = {
      selectFrom: () => {
        const builder: any = {
          selectAll: () => builder,
          where: () => builder,
          executeTakeFirst: async () => plannerRow,
        }
        return builder
      },
    }
    const briefBroker = {
      briefFreshFromRecovery: vi.fn(),
      briefFreshFromTerminalReplay: vi.fn(),
    }
    const service = new WorkPlannerChatHandoffService(
      db,
      {} as any,
      brokerRuns as any,
      {} as any,
      undefined,
      briefBroker as any
    )

    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).resolves.toMatchObject({ kind: 'not_ready', broker_run_id: 'broker-1' })
    expect(brokerRuns.transition).not.toHaveBeenCalled()
    expect(briefBroker.briefFreshFromTerminalReplay).not.toHaveBeenCalled()
  })

  it('starts one deterministic fresh Broker for a markerless legacy backed terminal result', async () => {
    const legacyInput = {
      subject: { entity: 'company', query: 'Legacy Industries' },
      sources: [
        {
          source_key: 'messages',
          kind: 'email_retrieval' as const,
          required: false,
          max_preview_records: 10,
          request: { query_terms: ['Legacy Industries'] },
        },
        {
          source_key: 'billing',
          kind: 'email_retrieval' as const,
          required: false,
          max_preview_records: 10,
          request: { query_terms: ['invoice'] },
        },
      ],
    }
    const plannerRow = {
      id: 'planner-1',
      status: 'completed',
      parent_broker_run_id: 'broker-1',
      plan_json: buildToolBrokerBriefPlan(legacyInput),
    }
    const broker = {
      id: 'broker-1',
      status: 'completed',
      capability_id: 'toolbroker.brief',
      requested_by: '55555555-5555-4555-8555-555555555555',
      agent_session_id: null,
      agent_session_run_id: null,
      result_json: {
        schema: 'sara.toolbroker.persistence-partial.v1',
        partial: true,
        status: 'partial',
        backing: { asset_version_id: 'legacy-backing' },
      },
      metrics_json: {},
    }
    const brokerRuns = {
      get: vi.fn(async () => broker),
      transition: vi.fn(),
    }
    const db: any = {
      selectFrom: () => {
        const builder: any = {
          selectAll: () => builder,
          where: () => builder,
          executeTakeFirst: async () => plannerRow,
        }
        return builder
      },
    }
    const briefBroker = {
      briefFreshFromRecovery: vi.fn(),
      briefFreshFromTerminalReplay: vi.fn(async () => ({
        broker_run_id: 'broker-2',
        workplanner_run_id: 'planner-2',
      })),
    }
    const service = new WorkPlannerChatHandoffService(
      db,
      {} as any,
      brokerRuns as any,
      {} as any,
      undefined,
      briefBroker as any
    )

    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).resolves.toEqual({
      kind: 'not_ready',
      workplanner_run_id: 'planner-2',
      broker_run_id: 'broker-2',
      chat: null,
    })
    expect(brokerRuns.transition).not.toHaveBeenCalled()
    expect(briefBroker.briefFreshFromTerminalReplay).toHaveBeenCalledWith(
      expect.objectContaining({ ...legacyInput, background: true }),
      'broker-1',
      'planner-1'
    )
  })
})

describe('WorkPlanner chat handoff cancellation fence', () => {
  it('cancels the linked background turn when Broker cancellation wins after planner completion', async () => {
    const plannerRow = {
      id: 'planner-1',
      status: 'completed',
      parent_broker_run_id: 'broker-1',
      coverage_json: {},
      partial_result_json: {},
      metrics_json: {},
    }
    const broker = {
      id: 'broker-1',
      status: 'cancel_requested',
      agent_session_id: 'session-1',
      agent_session_run_id: 'session-run-1',
    }
    const db: any = {
      selectFrom: (table: string) => {
        const builder: any = {
          selectAll: () => builder,
          select: () => builder,
          where: () => builder,
          executeTakeFirst: async () =>
            table === 'workplanner_run'
              ? plannerRow
              : table === 'agent_session_run'
                ? { chat_turn_id: 'turn-1' }
                : undefined,
        }
        return builder
      },
    }
    const brokerRuns = {
      get: vi.fn(async () => broker),
      transition: vi.fn(async () => ({ ...broker, status: 'cancelled' })),
      appendEvent: vi.fn().mockResolvedValue(undefined),
    }
    const chatTurns = {
      cancelBackgroundDependency: vi.fn(async () => ({
        kind: 'cancelled',
        turn: { id: 'turn-1', status: 'cancelled' },
        queueJobId: null,
      })),
      resumeBackgroundDependency: vi.fn(),
    }
    const service = new WorkPlannerChatHandoffService(
      db,
      {} as any,
      brokerRuns as any,
      chatTurns as any
    )

    await expect(
      service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    ).resolves.toMatchObject({
      kind: 'cancelled',
      workplanner_run_id: 'planner-1',
      broker_run_id: 'broker-1',
    })
    expect(brokerRuns.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        runId: 'broker-1',
        from: ['cancel_requested'],
        to: 'cancelled',
        result: null,
      })
    )
    expect(chatTurns.cancelBackgroundDependency).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        turnId: 'turn-1',
        originRunId: 'session-run-1',
        dependencyRunId: 'planner-1',
      })
    )
    expect(chatTurns.resumeBackgroundDependency).not.toHaveBeenCalled()
  })

  it('does not resume chat when cancellation wins the Broker CAS during delivery', async () => {
    let enterTransition!: () => void
    let releaseTransition!: () => void
    const transitionEntered = new Promise<void>((resolve) => {
      enterTransition = resolve
    })
    const cancellationWon = new Promise<void>((resolve) => {
      releaseTransition = resolve
    })
    const plannerRow = {
      id: 'planner-1',
      status: 'completed',
      parent_broker_run_id: 'broker-1',
      coverage_json: {},
      partial_result_json: {},
      metrics_json: {},
    }
    const broker = {
      id: 'broker-1',
      status: 'executing',
      agent_session_id: 'session-1',
      agent_session_run_id: 'session-run-1',
    }
    const db: any = {
      selectFrom: (table: string) => {
        const builder: any = {
          selectAll: () => builder,
          select: () => builder,
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          executeTakeFirst: async () => (table === 'workplanner_run' ? plannerRow : undefined),
          execute: async () =>
            table === 'workplanner_node'
              ? [
                  {
                    node_key: 'final-pack',
                    status: 'completed',
                    output_json: {
                      schema: 'sara.evidence-research.final-pack.v2',
                      status: 'complete',
                      answer: 'Persisted answer.',
                    },
                  },
                ]
              : [],
        }
        return builder
      },
    }
    const brokerRuns = {
      get: vi.fn(async () => broker),
      transition: vi.fn(async () => {
        enterTransition()
        await cancellationWon
        return { ...broker, status: 'cancel_requested' }
      }),
      appendEvent: vi.fn(),
    }
    const chatTurns = {
      resumeBackgroundDependency: vi.fn(),
    }
    const service = new WorkPlannerChatHandoffService(
      db,
      {} as any,
      brokerRuns as any,
      chatTurns as any
    )

    const delivery = service.deliverForRun({ tenantId: 'tenant-1', runId: 'planner-1' })
    await transitionEntered
    expect(chatTurns.resumeBackgroundDependency).not.toHaveBeenCalled()
    releaseTransition()

    await expect(delivery).resolves.toMatchObject({
      kind: 'not_ready',
      workplanner_run_id: 'planner-1',
      broker_run_id: 'broker-1',
      chat: null,
    })
    expect(brokerRuns.appendEvent).not.toHaveBeenCalled()
    expect(chatTurns.resumeBackgroundDependency).not.toHaveBeenCalled()
  })
})
