import { describe, expect, it } from 'vitest'
import { EVIDENCE_RESEARCH_RUN_LIMIT_MS } from '../services/evidence-research/RecallGovernor'

import {
  buildEvidenceResearchChatDeliveryFence,
  buildEvidenceResearchPlan,
  evidenceResearchRequestFingerprint,
  evidenceResearchSearchTerms,
  evidenceResearchStrictTermAlternatives,
  normalizeEvidenceResearchPlanRequest,
  assertEvidenceResearchDateRange,
  EvidenceResearchDateRangeError,
  resolveEvidenceResearchCoverageGoal,
} from './EvidenceResearchPlanBuilder'

const request = {
  question: 'Find the complete contract transmission evidence.',
  should_any_terms: ['contract', 'agreement'],
}

describe('Evidence Research date range validation before fan-out', () => {
  it.each([
    undefined, {}, { from: '2026-09-27' }, { to: '2026-10-27T12:00:00+01:00' },
    { from: '2026-10-27T12:00+01:00' },
    { from: '2024-02-29', to: '2024-03-01' },
    { from: '2026-10-25T02:30:00+02:00', to: '2026-10-25T02:30:00+01:00' },
    { from: '2026-10-27T00:00:00.123456Z', to: '2026-10-27T23:59:59.999Z' },
  ])('retains real absolute and one-sided ranges unchanged: %j', range => {
    const before = JSON.stringify(range)
    expect(() => assertEvidenceResearchDateRange(range)).not.toThrow()
    expect(JSON.stringify(range)).toBe(before)
  })

  it.each([
    { from: '2025-XX-XX', to: '2025-XX-XX' },
    { from: 'last 30 days' }, { from: 'NaN' }, { from: '' }, { from: null },
    { from: '2026-02-29' }, { from: '2026-04-31' },
    { from: '2026-10-27T12:00:00' }, { from: '2026-10-27T24:00:00Z' },
    { from: '2026-10-27T12:00:00+01:60' },
    { from: '2026-10-27', to: '2026-09-27' },
    { from: '2026-10-25T02:30:00+01:00', to: '2026-10-25T02:30:00+02:00' },
    { from: '0000-01-01' }, { from: '0001-01-01T00:00:00+01:00' },
    { start: '2026-10-27' }, null, [],
  ])('rejects unresolved, invalid or inverted intervals before SQL: %j', range => {
    expect(() => assertEvidenceResearchDateRange(range)).toThrow(EvidenceResearchDateRangeError)
  })
})

const childBinding = {
  schema: 'sara.evidence-research.child-binding.v1' as const,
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
  capability_id: 'workspace.evidence-research' as const,
  capability_version: '2.0.0' as const,
  data_scopes: ['email:read'],
  budget_reserved: { input_tokens: 4000, output_tokens: 1200, tool_calls: 3, cost_micros: 5000 },
  deadline_at: '2026-07-24T12:12:00.000Z',
}

describe('EvidenceResearchPlanBuilder', () => {
  it('binds chat delivery to the WorkPlanner handoff without a legacy message insert', () => {
    expect(buildEvidenceResearchChatDeliveryFence('11111111-1111-4111-8111-111111111111')).toEqual({
      status: 'completed',
      output: {
        schema: 'sara.evidence-research.chat-delivery-fence.v1',
        status: 'ready',
        research_run_ref: 'evidence_research_run:11111111-1111-4111-8111-111111111111',
        delivery_owner: 'workplanner_chat_handoff',
        final_message_fence: 'chat_turn',
      },
      safe_detail: {
        delivery_owner: 'workplanner_chat_handoff',
        direct_legacy_message_inserted: false,
      },
    })
  })

  it('uses an open operation deadline for broad exhaustive chat research', () => {
    const plan = buildEvidenceResearchPlan({
      research_run_id: '11111111-1111-4111-8111-111111111111',
      request,
      coverage_goal: 'exhaustive',
    })

    expect(plan.version).toBe('sara.workplanner.plan.v2')
    expect(plan.budget_profile).toBe('background_exhaustive')
    expect(plan.operation_deadline_at).toBeNull()
    expect(plan.nodes.map((node) => node.node_key)).toEqual([
      'request_normalization',
      'source_partition',
      'dossier_reduction',
      'answer_synthesis',
      'final_pack',
      'chat_delivery',
    ])
    expect(plan.nodes[0]).toMatchObject({
      node_key: 'request_normalization',
      execution_pool: 'model',
      timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
    })
    expect(plan.nodes.map((node) => node.timeout_ms)).toEqual(Array(6).fill(EVIDENCE_RESEARCH_RUN_LIMIT_MS))
    expect(plan.nodes.find((node) => node.node_key === 'dossier_reduction')?.max_attempts).toBe(3)
    expect(plan.nodes.map((node) => node.execution_pool)).toEqual([
      'model',
      'coordinator',
      'coordinator',
      'model',
      'coordinator',
      'coordinator',
    ])
  })

  it('maps selected evidence to targeted and Quick mode to sufficient', () => {
    expect(
      resolveEvidenceResearchCoverageGoal({
        mode: 'exhaustive',
        selectedCandidateRefs: ['email_message:11111111-1111-4111-8111-111111111111'],
      })
    ).toBe('targeted')
    expect(resolveEvidenceResearchCoverageGoal({ mode: 'quick' })).toBe('sufficient')
    expect(resolveEvidenceResearchCoverageGoal({})).toBe('sufficient')
    expect(resolveEvidenceResearchCoverageGoal({ mode: 'standard' })).toBe('sufficient')
    expect(resolveEvidenceResearchCoverageGoal({ mode: 'exhaustive' })).toBe('exhaustive')
    expect(resolveEvidenceResearchCoverageGoal({ requested: 'exhaustive' })).toBe('exhaustive')

    const quick = buildEvidenceResearchPlan({
      research_run_id: '11111111-1111-4111-8111-111111111111',
      request,
      coverage_goal: 'sufficient',
      now: new Date('2026-07-24T12:00:00.000Z'),
    })
    expect(quick.budget_profile).toBe('balanced')
    expect(quick.operation_deadline_at).toBeNull()
  })

  it('honors an explicit administrative deadline without inventing a default cutoff', () => {
    const plan = buildEvidenceResearchPlan({
      research_run_id: '11111111-1111-4111-8111-111111111111',
      request,
      coverage_goal: 'sufficient',
      operation_deadline_at: '2026-07-24T12:15:00.000Z',
    })

    expect(plan.operation_deadline_at).toBe('2026-07-24T12:15:00.000Z')
  })

  it('pins admission provenance while honoring a later explicit operation deadline', () => {
    const plan = buildEvidenceResearchPlan({
      research_run_id: '11111111-1111-4111-8111-111111111111',
      request,
      coverage_goal: 'sufficient',
      operation_deadline_at: '2026-07-24T12:15:00.000Z',
      child_binding: childBinding,
    })

    expect(plan.operation_deadline_at).toBe('2026-07-24T12:15:00.000Z')
    expect(plan.nodes.every((node) => node.input.child_binding === childBinding)).toBe(true)
  })

  it('does not inherit an elapsed dispatch admission expiry as an operation deadline', () => {
    const plan = buildEvidenceResearchPlan({
      research_run_id: '11111111-1111-4111-8111-111111111111',
      request,
      coverage_goal: 'exhaustive',
      child_binding: childBinding,
      now: new Date('2026-07-24T13:00:00.000Z'),
    })

    expect(plan.operation_deadline_at).toBeNull()
    expect(plan.nodes.every((node) => node.input.child_binding === childBinding)).toBe(true)
  })

  it('does not extend a stricter existing operation deadline for a bound child', () => {
    const plan = buildEvidenceResearchPlan({
      research_run_id: '11111111-1111-4111-8111-111111111111',
      request,
      coverage_goal: 'sufficient',
      operation_deadline_at: '2026-07-24T12:10:00.000Z',
      child_binding: childBinding,
    })

    expect(plan.operation_deadline_at).toBe('2026-07-24T12:10:00.000Z')
  })

  it('treats page and node limits as slice controls rather than semantic evidence caps', () => {
    const plan = buildEvidenceResearchPlan({
      research_run_id: '11111111-1111-4111-8111-111111111111',
      request: {
        ...request,
        selected_message_ids: ['22222222-2222-4222-8222-222222222222'],
      },
      coverage_goal: 'targeted',
    })
    expect(JSON.stringify(plan)).not.toMatch(/max_messages|max_assets|max_searches/)
    expect(plan.metadata).toMatchObject({
      candidate_first: true,
      dynamic_dependency_barrier_node_key: 'dossier_reduction',
      workplanner_is_sole_scheduler: true,
      semantic_completeness_not_limited_by_projection: true,
    })
  })

  it('does not derive semantic search vocabulary from question prose', () => {
    const derived = normalizeEvidenceResearchPlanRequest({
      question: 'Find all contract transmission evidence between Acme and Sara',
    })
    expect(derived.should_any_terms).toEqual([])

    const anchors = Array.from({ length: 64 }, (_, index) => `anchor-${index}`)
    expect(
      normalizeEvidenceResearchPlanRequest({
        question: 'Research every explicit anchor.',
        should_any_terms: anchors,
      }).should_any_terms
    ).toEqual(anchors)
  })

  it('preserves the LLM planning contract without deterministic semantic rewriting', () => {
    const normalized = normalizeEvidenceResearchPlanRequest({
      question: 'Research the railway wagon project.',
      must_all_terms: ['rolling stock', 'Coastal Railways', 'QTX', 'Eisenbahnwagon'],
      should_any_terms: ['TRAMVIS'],
    })

    expect(normalized.must_all_terms).toEqual([
      'rolling stock',
      'Coastal Railways',
      'QTX',
      'Eisenbahnwagon',
    ])
    expect(normalized.should_any_terms).toEqual(['TRAMVIS'])
    expect(evidenceResearchSearchTerms(normalized)).toContain('Eisenbahnwagon')
    expect(evidenceResearchSearchTerms(normalized)).not.toContain('Eisenbahnwagen')
  })

  it('leaves semantic date-term selection to the LLM planner', () => {
    const normalized = normalizeEvidenceResearchPlanRequest({
      question: 'What did the ORMAVO and Swobinsky meeting on 14 May 2024 decide about an MoA?',
      must_all_terms: ['ORMAVO', 'Swobinsky', '14 May 2024'],
      should_any_terms: ['MoA', '14. Mai 2024', '2024-05-14', 'meeting'],
      date_range: {
        from: '2024-05-11T00:00:00Z',
        to: '2024-05-31T23:59:59Z',
      },
    })

    expect(normalized.must_all_terms).toEqual(['ORMAVO', 'Swobinsky', '14 May 2024'])
    expect(normalized.should_any_terms).toEqual(['MoA', '14. Mai 2024', '2024-05-14', 'meeting'])
    expect(normalized.date_range).toEqual({
      from: '2024-05-11T00:00:00Z',
      to: '2024-05-31T23:59:59Z',
    })
  })

  it('retains a date-only term when no structured date range exists', () => {
    expect(
      normalizeEvidenceResearchPlanRequest({
        question: 'Find the record that explicitly mentions 14 May 2024.',
        must_all_terms: ['14 May 2024'],
      }).must_all_terms
    ).toEqual(['14 May 2024'])
  })

  it('preserves explicit strict terms without interpreting a topic-specific concept', () => {
    const normalized = normalizeEvidenceResearchPlanRequest({
      question: 'Research the railway wagon project.',
      must_all_terms: ['Eisenbahnwagon', 'railway', 'wagon'],
      should_any_terms: ['TRAMVIS', 'Coastal Railways'],
    })

    expect(normalized.must_all_terms).toEqual(['Eisenbahnwagon', 'railway', 'wagon'])
    expect(normalized.should_any_terms).toEqual(['TRAMVIS', 'Coastal Railways'])
    expect(evidenceResearchSearchTerms(normalized)).toContain('Eisenbahnwagon')
  })

  it('normalizes but does not semantically classify LLM-supplied terms', () => {
    const terms = evidenceResearchSearchTerms({
      question: 'Research the railway wagon project.',
      entities: [
        { kind: 'company', value: 'TRAMVIS' },
        { kind: 'person', value: 'Zdeněk Martošek' },
        { kind: 'project', value: 'Eisenbahnwagon' },
        { kind: 'company', value: 'Israel Railways' },
      ],
      should_any_terms: [
        'Rolling',
        'stock',
        'rolling stock',
        'selling',
        'buyer.',
        'Includes',
        'structure',
        'Also',
        'any',
        'connection',
        'Dutch',
        'QTX',
        'EMU',
        'trainsets.',
      ],
    })

    expect(terms).toEqual(
      expect.arrayContaining([
        'TRAMVIS',
        'Zdeněk Martošek',
        'Eisenbahnwagon',
        'Israel Railways',
        'QTX',
        'EMU',
      ])
    )
    expect(terms).toEqual(expect.arrayContaining(['Rolling', 'stock', 'selling', 'buyer']))
  })

  it('keeps a strict concept literal without fixture-specific variants', () => {
    expect(evidenceResearchStrictTermAlternatives('Eisenbahnwagon')).toEqual(['Eisenbahnwagon'])
    expect(evidenceResearchStrictTermAlternatives('TRAMVIS')).toEqual(['TRAMVIS'])
  })

  it('fingerprints every causal request dimension while ignoring set ordering', () => {
    const base = {
      request: {
        question: 'Find contract evidence.',
        source_account_ids: ['source-b', 'source-a'],
        selected_message_ids: ['message-2', 'message-1'],
        should_any_terms: ['agreement', 'contract'],
      },
      mode: 'quick' as const,
      coverageGoal: 'sufficient' as const,
    }
    const fingerprint = evidenceResearchRequestFingerprint(base)
    expect(
      evidenceResearchRequestFingerprint({
        ...base,
        request: {
          ...base.request,
          source_account_ids: ['source-a', 'source-b'],
          selected_message_ids: ['message-1', 'message-2'],
          should_any_terms: ['contract', 'agreement'],
        },
      })
    ).toBe(fingerprint)
    expect(
      evidenceResearchRequestFingerprint({
        ...base,
        request: { ...base.request, question: 'Find invoice evidence.' },
      })
    ).not.toBe(fingerprint)
    expect(evidenceResearchRequestFingerprint({ ...base, mode: 'deep' })).not.toBe(fingerprint)
    expect(evidenceResearchRequestFingerprint({ ...base, coverageGoal: 'exhaustive' })).not.toBe(
      fingerprint
    )
  })
})
