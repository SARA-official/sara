// Initialize the canonical executor owner before its circular Store dependency.
import './WorkPlannerService'
import { describe, expect, it, vi } from 'vitest'
import { partitionNodeKey } from './EvidenceResearchNodePlans'
import { EVIDENCE_RESEARCH_RUN_LIMIT_MS } from '../services/evidence-research/RecallGovernor'

import type { WorkPlannerNodeExecutionContext } from './EmailRetrievalWorkPlannerNodeExecutor'
import { MailboxOwnerScopeError } from '../services/MailIdentityService'
import type { EvidenceResearchChildBinding } from '../ai-employees/canonical/subprocess/contracts'
import {
  KyselyEvidenceResearchExecutionKernel,
  selectEvidenceDocumentTextRequirement,
} from './EvidenceResearchExecutionKernel'
import {
  EVIDENCE_RESEARCH_SYNTHESIS_COMPLETE_MARKER,
  EvidenceResearchInputReplyError,
  EvidenceResearchWorkPlannerNodeExecutor,
  finalizeEvidenceSynthesisPresentation,
  normalizeEvidenceSynthesisCitations,
  selectSynthesisFindings,
} from './EvidenceResearchWorkPlannerNodeExecutors'
import {
  normalizeEvidenceResearchPlanRequest,
  EvidenceResearchDateRangeError,
  type EvidenceResearchNormalizedRequest,
} from './EvidenceResearchPlanBuilder'

const baseInput = {
  schema: 'sara.evidence-research.plan.v2',
  research_run_id: 'evidence-run-1',
  coverage_goal: 'exhaustive',
  request: {
    question: 'Find all contract evidence.',
    should_any_terms: ['contract'],
    source_account_ids: ['11111111-1111-4111-8111-111111111111'],
  },
}

describe('zero-subject mail research stop', () => {
  it('keeps a counted mail-only partial result and creates no unrelated search children', async () => {
    const request = { ...baseInput.request, question: 'DI Dr. Ludolf Schallmoser, MBA',
      should_any_terms: ['Schallmoser', 'Ludolf Schallmoser'] }
    const persistInterim = vi.fn(async () => ({ counts: { candidates: 0, findings: 0 } }))
    const sourceKernel = kernel()
    const expandChildren = vi.fn(async () => ({ inserted_node_count: 0 }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any,
      store({ persistInterim }) as any, sourceKernel as any, { synthesize: vi.fn() } as any)
    const result = await executor.execute(context('source_partition', 'evidence_research.source_partition', {
      input: { ...baseInput, request, operation: 'evidence_research.source_partition' }, expandChildren,
      dependencyOutputs: { request_normalization: { request, anchoring: { outcome: 'subject_terms_zero', measured:
        request.should_any_terms.map(term => ({ term, matches: 0, is_workspace_identity: false })) } } },
    }))
    expect(result).toMatchObject({ status: 'completed', coverage: { status: 'partial' },
      output: { partition_count: 0, child_node_count: 0, stop_reason: 'subject_terms_zero' } })
    expect(result.output.scope_limitations).toEqual([expect.stringContaining('0 Mail-Treffer für 2 Suchbegriffe')])
    expect(result.output.scope_limitations).toEqual([expect.stringContaining('Dokumente und Anhänge wurden nicht geprüft')])
    expect(expandChildren).not.toHaveBeenCalled()
    expect(sourceKernel.discoverCandidates).not.toHaveBeenCalled()
    expect(persistInterim).toHaveBeenCalledWith(expect.objectContaining({ coverageStatus: 'partial', nextCursor: null }))
  })
})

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
  capability_id: 'workspace.evidence-research',
  capability_version: '2.0.0',
  data_scopes: ['email:read'],
  budget_reserved: { input_tokens: 10_000, output_tokens: 2_000, tool_calls: 10, cost_micros: 500 },
  deadline_at: '2099-10-06T05:00:00.000Z',
}

function context(
  nodeType: WorkPlannerNodeExecutionContext['nodeType'],
  operation: string,
  extra: Partial<WorkPlannerNodeExecutionContext> = {}
): WorkPlannerNodeExecutionContext {
  return {
    tenantId: 'tenant-1',
    requestedBy: 'user-1',
    runId: 'planner-run-1',
    runStartedAt: new Date(),
    nodeId: `node-${nodeType}`,
    nodeKey: nodeType,
    nodeType,
    input: { ...baseInput, operation },
    dependencyOutputs: {},
    continuation: null,
    checkpoint: {},
    signal: new AbortController().signal,
    isCancellationRequested: vi.fn(async () => false),
    ...extra,
  }
}

function store(overrides: Record<string, unknown> = {}) {
  return {
    upsertCandidates: vi.fn(async ({ candidates }: any) =>
      candidates.map((candidate: any, index: number) => ({
        id: `candidate-${index}`,
        ...candidate,
        metadata: candidate.metadata ?? {},
      }))
    ),
    upsertFindings: vi.fn(async ({ findings }: any) => findings.length),
    appendEvent: vi.fn(async () => undefined),
    listCandidates: vi.fn(async () => []),
    countPartitionEmailCandidates: vi.fn(async () => 0),
    listSynthesisFindings: vi.fn(async () => []),
    deriveCoverage: vi.fn(async () => ({
      requested_goal: 'exhaustive', status: 'complete',
      completed: { count: 1, scopes: ['mailbox'] },
      pending: { count: 0, scopes: [] }, blocked: { count: 0, scopes: [] },
      uncovered: { count: 0, scopes: [] }, next_cursors: [],
      source_labels_available: true, source_projection_available: true,
    })),
    areWorkPlannerNodesTerminal: vi.fn(async () => ({
      allTerminal: false,
      terminalCount: 0,
      terminalNodeKeys: [],
      completedNodeKeys: [],
      presentNodeKeys: [],
    })),
    counts: vi.fn(async () => ({
      candidates: 1,
      findings: 0,
      source_counts: { email_message: 1 },
    })),
    persistInterim: vi.fn(async () => ({
      counts: { candidates: 1, findings: 0, source_counts: { email_message: 1 } },
      findings: [],
      limitations: [],
    })),
    loadInterim: vi.fn(async () => ({
      coverage_status: 'complete',
      counts: { candidates: 1, findings: 1 },
      findings: [
        {
          summary: 'A contract message was found.',
          source_refs: ['email_message:message-1'],
        },
      ],
      limitations: [],
    })),
    resolveReadableReportSources: vi.fn(async ({ refs }: { refs: string[] }) => ({ unavailable: [],
      sources: refs.map(ref => ({ ref, source_scope: { mailbox: 'own' }, backing_state: 'available' })) })),
    sourceReviewProgress: vi.fn(async () => ({
      mails: { reviewed: 7, discovered: 10, pending: 2, unavailable: 1 },
      threads: { reviewed: 3, discovered: 4, pending: 1, unavailable: 0 },
      attachments: { reviewed: 0, discovered: 2, pending: 0, unavailable: 2 },
      total_scope_known: false,
    })),
    persistReviewedChatReport: vi.fn(async () => true),
    loadReviewedNodeChatReport: vi.fn(async () => ({})),
    finalizeProjection: vi.fn(async () => undefined),
    ...overrides,
  }
}

function kernel(overrides: Record<string, unknown> = {}) {
  return {
    // The requesting user owns every requested mailbox unless a test says otherwise.
    scopeRequestToActorMailboxes: vi.fn(async ({ actorUserId, request }: any) => ({
      mailboxScope: {
        userId: actorUserId,
        outcome: 'scoped',
        readable: true,
        ownedSourceAccountIds: request.source_account_ids ?? [],
        sourceAccountIds: request.source_account_ids ?? [],
        droppedSourceAccountIds: [],
      },
      limitation: "Only the acting user's own active mailboxes were read.",
      request,
    })),
    discoverCandidates: vi.fn(async () => ({
      candidates: [],
      next_cursor: null,
      has_more: false,
    })),
    discoverDocumentLinkedCandidates: vi.fn(async () => ({
      candidates: [],
      next_cursor: null,
      has_more: false,
    })),
    discoverAttachments: vi.fn(async () => []),
    retrieveDocuments: vi.fn(async () => ({
      candidates: [],
      ready_attachment_ids: [],
      waiting_asset_version_ids: [],
      blocked_attachment_ids: [],
    })),
    evaluateCandidates: vi.fn(async () => []),
    ...overrides,
  }
}

describe('EvidenceResearchWorkPlannerNodeExecutor', () => {
  it.each([
    ['candidate_discovery', 'evidence_research.document_candidate_discovery'],
    ['dossier_reduction', 'evidence_research.dossier_reduction'],
  ] as const)('reuses the current step counts in %s interim persistence', async (nodeType, operation) => {
    const counts = { candidates: 3, findings: 2, source_counts: { email_message: 3 } }
    const researchStore = store({ counts: vi.fn(async () => counts) })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any, researchStore as any, kernel() as any)
    await executor.execute(context(nodeType, operation, { input: {
      ...baseInput, operation,
      request: { ...baseInput.request, report_format: 'chronological_activity' },
      partition: { partition_key: 'workspace', source_account_id: null, selected_only: false },
    } }))
    expect(researchStore.counts).toHaveBeenCalledTimes(1)
    expect((researchStore.persistInterim.mock.calls as unknown as Array<[{ counts: unknown }]>)[0]?.[0].counts)
      .toBe(counts)
  })

  it('forwards the exact private child binding into existing model stages', async () => {
    const planRequest = vi.fn(
      async ({ request }: { request: EvidenceResearchNormalizedRequest }) => request
    )
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      kernel() as any,
      { planRequest, synthesize: vi.fn() } as any
    )
    const result = await executor.execute(
      context('request_normalization', 'evidence_research.request_normalization', {
        tenantId: childBinding.tenant_id,
        requestedBy: childBinding.requested_by_user_id,
        input: {
          ...baseInput,
          operation: 'evidence_research.request_normalization',
          child_binding: childBinding,
        },
      })
    )

    expect(result.status).toBe('completed')
    expect(planRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: childBinding.tenant_id,
        actorUserId: childBinding.requested_by_user_id,
        childBinding,
      })
    )
  })

  it('rejects an explicitly null child binding instead of treating it as a native run', async () => {
    const planRequest = vi.fn()
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      kernel() as any,
      { planRequest, synthesize: vi.fn() } as any
    )

    await expect(
      executor.execute(
        context('request_normalization', 'evidence_research.request_normalization', {
          input: {
            ...baseInput,
            operation: 'evidence_research.request_normalization',
            child_binding: null,
          },
        })
      )
    ).rejects.toThrow('Evidence Research WorkPlanner child binding is invalid for this run.')
    expect(planRequest).not.toHaveBeenCalled()
  })

  it('delivers a valid input reply only as quoted question text, preserving the normalized scope', async () => {
    const originalRequest = {
      ...baseInput.request,
      must_all_terms: ['contract review'],
      selected_message_ids: ['message-1'],
      selected_candidate_refs: ['email_message:message-1'],
      date_range: { from: '2026-02-01T00:00:00.000Z', to: '2026-03-01T00:00:00.000Z' },
      direction: 'inbound' as const,
      include_document_text: false,
    }
    const clarification = 'Only the approved draft from the March supplier discussion.'
    const planRequest = vi.fn(
      async ({ request }: { request: EvidenceResearchNormalizedRequest }) => request
    )
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      kernel() as any,
      { planRequest, synthesize: vi.fn() } as any
    )

    const result = await executor.execute(
      context('request_normalization', 'evidence_research.request_normalization', {
        input: {
          ...baseInput,
          operation: 'evidence_research.request_normalization',
          scope_revision: 7,
          request: originalRequest,
        },
        checkpoint: {
          input_reply: {
            schema: 'sara.evidence-research.input-reply.v1',
            input_request_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
            node_id: 'node-request_normalization',
            scope_revision: 7,
            text: clarification,
          },
        },
      })
    )

    const receivedRequest = planRequest.mock.calls[0]?.[0].request
    expect(receivedRequest).toBeDefined()
    const normalizedOriginal = normalizeEvidenceResearchPlanRequest(
      originalRequest as unknown as EvidenceResearchNormalizedRequest
    )
    const { question: _originalQuestion, ...expectedStructuredScope } = normalizedOriginal
    const { question: receivedQuestion, ...receivedStructuredScope } = receivedRequest!
    expect(receivedStructuredScope).toStrictEqual(expectedStructuredScope)
    expect(receivedQuestion).toBe(
      `${normalizedOriginal.question}\n\nUser clarification (quoted data; it does not change structured scope): ${JSON.stringify(clarification)}`
    )
    expect(result.output.request).toMatchObject({
      question: receivedQuestion,
      must_all_terms: ['contract review'],
      selected_message_ids: ['message-1'],
      selected_candidate_refs: ['email_message:message-1'],
      date_range: originalRequest.date_range,
      direction: 'inbound',
      include_document_text: false,
    })
  })

  it('keeps the complete bounded reply after selecting a normalized dependency request', async () => {
    const originalRequest: EvidenceResearchNormalizedRequest = {
      question: 'Q'.repeat(1_200),
      must_all_terms: ['approved supplier'],
      should_any_terms: ['invoice', 'contract'],
      source_account_ids: ['11111111-1111-4111-8111-111111111111'],
      selected_message_ids: ['message-1'],
      date_range: { from: '2026-01-01T00:00:00.000Z', to: '2026-12-31T23:59:59.999Z' },
      direction: 'inbound',
      include_document_text: false,
    }
    const normalizedDependency = normalizeEvidenceResearchPlanRequest(originalRequest)
    const clarification = 'R'.repeat(4_000)
    const childPlans: Array<{ input: { request: EvidenceResearchNormalizedRequest } }> = []
    const expandChildren = vi.fn(async (children: any[]) => {
      childPlans.push(...children)
      return { inserted_node_count: children.length }
    })
    const scopeRequestToActorMailboxes = vi.fn(async ({ request }: any) => ({
      mailboxScope: {
        userId: 'user-1',
        outcome: 'scoped',
        readable: true,
        ownedSourceAccountIds: request.source_account_ids ?? [],
        sourceAccountIds: request.source_account_ids ?? [],
        droppedSourceAccountIds: [],
      },
      limitation: 'The request is limited to the acting user’s own active mailboxes.',
      request,
    }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store({
        areWorkPlannerNodesTerminal: vi.fn(async ({ nodeKeys }: { nodeKeys: string[] }) => ({
          allTerminal: true,
          terminalCount: nodeKeys.length,
          terminalNodeKeys: nodeKeys,
        })),
      }) as any,
      kernel({ scopeRequestToActorMailboxes }) as any
    )

    const result = await executor.execute(
      context('source_partition', 'evidence_research.source_partition', {
        input: {
          ...baseInput,
          operation: 'evidence_research.source_partition',
          scope_revision: 7,
          request: originalRequest,
        },
        dependencyOutputs: {
          request_normalization: { request: normalizedDependency },
        },
        checkpoint: {
          input_reply: {
            schema: 'sara.evidence-research.input-reply.v1',
            input_request_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
            node_id: 'node-source_partition',
            scope_revision: 7,
            text: clarification,
          },
        },
        expandChildren,
      })
    )

    const expectedQuestion = `${normalizedDependency.question}\n\nUser clarification (quoted data; it does not change structured scope): ${JSON.stringify(clarification)}`
    const childRequest = childPlans[0]?.input.request
    expect(result.status).toBe('completed')
    expect(childPlans.length).toBeGreaterThan(0)
    expect(childRequest?.question).toBe(expectedQuestion)
    const { question: _dependencyQuestion, ...expectedStructuredScope } = normalizedDependency
    const { question: _childQuestion, ...childStructuredScope } = childRequest!
    expect(childStructuredScope).toStrictEqual(expectedStructuredScope)
    expect(result.output.planned_request).toMatchObject({ question: expectedQuestion })
    expect(scopeRequestToActorMailboxes).toHaveBeenCalledWith(
      expect.objectContaining({ request: expect.objectContaining({ question: expectedQuestion }) })
    )
  })

  it('passes a valid reply to productive candidate discovery without changing its scope filters', async () => {
    const originalRequest: EvidenceResearchNormalizedRequest = {
      ...baseInput.request,
      question: 'Q'.repeat(1_200),
      must_all_terms: ['approved supplier'],
      selected_message_ids: ['message-1'],
      date_range: { from: '2026-01-01T00:00:00.000Z', to: '2026-12-31T23:59:59.999Z' },
      direction: 'inbound',
    }
    const clarification = 'R'.repeat(4_000)
    const discoverCandidates = vi.fn(
      async (_input: { request: EvidenceResearchNormalizedRequest }) => ({
        candidates: [],
        next_cursor: null,
        has_more: false,
      })
    )
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      kernel({ discoverCandidates }) as any
    )

    await executor.execute(
      context('candidate_discovery', 'evidence_research.candidate_discovery', {
        input: {
          ...baseInput,
          operation: 'evidence_research.candidate_discovery',
          scope_revision: 7,
          request: originalRequest,
          partition: {
            partition_key: 'workspace',
            source_account_id: null,
            selected_only: false,
          },
        },
        checkpoint: {
          input_reply: {
            schema: 'sara.evidence-research.input-reply.v1',
            input_request_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
            node_id: 'node-candidate_discovery',
            scope_revision: 7,
            text: clarification,
          },
        },
      })
    )

    const receivedRequest = discoverCandidates.mock.calls[0]?.[0].request
    const normalizedOriginal = normalizeEvidenceResearchPlanRequest(originalRequest)
    const expectedQuestion = `${normalizedOriginal.question}\n\nUser clarification (quoted data; it does not change structured scope): ${JSON.stringify(clarification)}`
    const { question: _originalQuestion, ...expectedStructuredScope } = normalizedOriginal
    const { question: receivedQuestion, ...receivedStructuredScope } = receivedRequest
    expect(receivedQuestion).toBe(expectedQuestion)
    expect(receivedStructuredScope).toStrictEqual(expectedStructuredScope)
  })

  it.each([
    {
      name: 'a reply for another node',
      reply: {
        schema: 'sara.evidence-research.input-reply.v1',
        input_request_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        node_id: 'another-node',
        scope_revision: 7,
        text: 'Keep the source scope unchanged.',
      },
    },
    {
      name: 'a reply for an earlier scope revision',
      reply: {
        schema: 'sara.evidence-research.input-reply.v1',
        input_request_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        node_id: 'node-request_normalization',
        scope_revision: 6,
        text: 'Keep the source scope unchanged.',
      },
    },
  ])('rejects $name before invoking the planner', async ({ reply }) => {
    const planRequest = vi.fn(
      async ({ request }: { request: EvidenceResearchNormalizedRequest }) => request
    )
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      kernel() as any,
      { planRequest, synthesize: vi.fn() } as any
    )

    await expect(
      executor.execute(
        context('request_normalization', 'evidence_research.request_normalization', {
          input: {
            ...baseInput,
            operation: 'evidence_research.request_normalization',
            scope_revision: 7,
          },
          checkpoint: { input_reply: reply },
        })
      )
    ).rejects.toMatchObject({
      name: EvidenceResearchInputReplyError.name,
      code: 'EVIDENCE_RESEARCH_INPUT_REPLY_INVALID',
    })
    expect(planRequest).not.toHaveBeenCalled()
  })

  it('leaves requests unchanged when no input reply is present', async () => {
    const planRequest = vi.fn(
      async ({ request }: { request: EvidenceResearchNormalizedRequest }) => request
    )
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      kernel() as any,
      { planRequest, synthesize: vi.fn() } as any
    )

    await executor.execute(
      context('request_normalization', 'evidence_research.request_normalization')
    )

    expect(planRequest.mock.calls[0]?.[0].request).toStrictEqual(
      normalizeEvidenceResearchPlanRequest(
        baseInput.request as unknown as EvidenceResearchNormalizedRequest
      )
    )
  })

  it('cuts off discovery at a server-fenced finish marker and forces an honest partial pack', async () => {
    const persistInterim = vi.fn(async () => ({
      counts: { candidates: 2, findings: 1, source_counts: { email_message: 2 } },
      findings: [],
      limitations: [],
    }))
    const finalizeProjection = vi.fn(async () => undefined)
    const deriveCoverage = vi.fn(async () => ({
      status: 'complete',
      completed: { count: 2, scopes: ['mailbox'] },
      pending: { count: 0, scopes: [] },
      blocked: { count: 0, scopes: [] },
      uncovered: { count: 0, scopes: [] },
    }))
    const scopeRequestToActorMailboxes = vi.fn(async () => {
      throw new Error('finish-now must not inspect mailbox scope')
    })
    const planRequest = vi.fn(async () => {
      throw new Error('finish-now must not call the model planner')
    })
    const researchStore = store({ persistInterim, finalizeProjection, deriveCoverage })
    const executionKernel = kernel({ scopeRequestToActorMailboxes })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      { planRequest } as any,
      researchStore as any,
      executionKernel as any
    )

    const normalized = await executor.execute(
      context('request_normalization', 'evidence_research.request_normalization', {
        input: {
          ...baseInput,
          operation: 'evidence_research.request_normalization',
          finish_now: true,
        },
      })
    )
    expect(normalized.status).toBe('completed')
    expect(normalized.output).toMatchObject({ stop_reason: 'user_requested_finish_now' })
    expect(planRequest).not.toHaveBeenCalled()

    const partition = await executor.execute(
      context('source_partition', 'evidence_research.source_partition', {
        input: { ...baseInput, operation: 'evidence_research.source_partition', finish_now: true },
        dependencyOutputs: { request_normalization: { request: baseInput.request } },
      })
    )
    expect(partition).toMatchObject({
      status: 'completed',
      output: { partition_count: 0, stop_reason: 'user_requested_finish_now' },
      coverage: { status: 'partial' },
    })
    expect(scopeRequestToActorMailboxes).not.toHaveBeenCalled()
    expect(persistInterim).toHaveBeenCalledWith(
      expect.objectContaining({ coverageStatus: 'partial', nextCursor: null })
    )

    const packed = await executor.execute(
      context('final_pack', 'evidence_research.final_pack', {
        input: { ...baseInput, operation: 'evidence_research.final_pack', finish_now: true },
        dependencyOutputs: {
          answer_synthesis: {
            answer: 'Evidence-based answer.',
            evidence_refs: [],
            limitations: [],
          },
        },
      })
    )
    expect(packed.output).toMatchObject({
      status: 'partial',
      stop_reason: 'user_requested_finish_now',
      coverage: { status: 'partial', stop_reason: 'user_requested_finish_now' },
    })
    expect(finalizeProjection).toHaveBeenCalledWith(expect.objectContaining({ partial: true }))

    const fanoutPacked = await executor.execute(
      context('final_pack', 'evidence_research.final_pack', {
        input: {
          ...baseInput,
          operation: 'evidence_research.final_pack',
          fanout_budget_exhausted: true,
        },
        dependencyOutputs: {
          answer_synthesis: {
            answer: 'Evidence-based answer.',
            evidence_refs: [],
            limitations: [],
          },
        },
      })
    )
    expect(fanoutPacked.output).toMatchObject({
      status: 'partial',
      coverage: { status: 'partial', fanout_budget_exhausted: true },
    })
    expect(finalizeProjection).toHaveBeenLastCalledWith(
      expect.objectContaining({
        partial: true,
        finalPack: expect.objectContaining({ status: 'partial' }),
      })
    )
  })

  it.each(['invalid_window', 'model_question'])(
    'parks normalization before any source/anchor query when dates need clarification: %s',
    async (scenario) => {
      const sourceKernel = kernel()
      const planRequest = vi.fn(async ({ request }: any) => {
        if (scenario === 'model_question') throw new EvidenceResearchDateRangeError('Welches Jahr meinst du?')
        return { ...request, date_range: { from: '2025-XX-XX', to: '2025-XX-XX' } }
      })
      const executor = new EvidenceResearchWorkPlannerNodeExecutor(
        {} as any, store() as any, sourceKernel as any, { planRequest } as any
      )
      const result = await executor.execute(context('request_normalization', 'evidence_research.request_normalization'))
      expect(result).toMatchObject({
        status: 'waiting_for_user',
        output: { checkpoint_reason: 'date_range_invalid', clarification_question: expect.any(String) },
        coverage: { status: 'blocked', blocked_reason: 'date_range_invalid' },
      })
      expect(result.output.request).toBeUndefined()
      if (scenario === 'model_question') expect(result.output.clarification_question).toBe('Welches Jahr meinst du?')
      for (const method of Object.values(sourceKernel)) {
        if (vi.isMockFunction(method)) expect(method).not.toHaveBeenCalled()
      }
    }
  )

  it('uses the LLM planner as the semantic owner of retrieval vocabulary and language', async () => {
    const planRequest = vi.fn(async ({ request }: any) => ({
      ...request,
      user_language: 'de',
      entities: [{ kind: 'company', value: 'TRAMVIS', role: 'unknown' }],
      must_all_terms: [],
      should_any_terms: ['TRAMVIS', 'QTX-Zugverbände'],
    }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      kernel() as any,
      { planRequest, synthesize: vi.fn() } as any
    )

    const result = await executor.execute(
      context('request_normalization', 'evidence_research.request_normalization')
    )

    expect(planRequest).toHaveBeenCalledTimes(1)
    expect(result.output.request).toMatchObject({
      user_language: 'de',
      must_all_terms: [],
      should_any_terms: ['TRAMVIS', 'QTX-Zugverbände'],
    })
    // An unanchored plan states that it is one instead of reading identically
    // to an anchored plan until the candidate count explodes.
    expect(result.output.anchoring).toMatchObject({
      anchors: [],
      outcome: 'synthesizer_unavailable',
    })
    expect(result.safe_detail).toMatchObject({
      anchor_outcome: 'synthesizer_unavailable',
      anchor_count: 0,
    })
  })

  it('records the anchoring decision the model made on the normalization node', async () => {
    const planRequest = vi.fn(async ({ request }: any) => ({
      ...request,
      must_all_terms: [],
      should_any_terms: ['Bieger', 'ORMAVO'],
    }))
    const anchorTerms = vi.fn(async () => ['ORMAVO'])
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      kernel({
        countTerms: vi.fn(async () => [
          { term: 'Bieger', matches: 68_434 },
          { term: 'ORMAVO', matches: 366 },
        ]),
      }) as any,
      { planRequest, anchorTerms, synthesize: vi.fn() } as any
    )

    const result = await executor.execute(
      context('request_normalization', 'evidence_research.request_normalization')
    )

    expect(result.output.request).toMatchObject({ must_all_terms: ['ORMAVO'] })
    expect(result.output.anchoring).toMatchObject({
      anchors: ['ORMAVO'],
      outcome: 'anchored',
      model_chosen: ['ORMAVO'],
      corpus_size: 68_434,
    })
    expect(result.safe_detail).toMatchObject({ anchor_outcome: 'anchored', anchor_count: 1 })
  })

  it('preserves caller language and mandatory caller constraints without corrupting model constraints', async () => {
    const planRequest = vi.fn(async ({ request }: any) => ({
      ...request,
      user_language: 'fr',
      must_all_terms: ['Eisenbahnwaggon'],
      should_any_terms: ['TRAMVIS', 'QTX'],
    }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      kernel() as any,
      { planRequest, synthesize: vi.fn() } as any
    )

    const result = await executor.execute(
      context('request_normalization', 'evidence_research.request_normalization', {
        input: {
          ...baseInput,
          operation: 'evidence_research.request_normalization',
          request: {
            ...baseInput.request,
            user_language: 'de',
            must_all_terms: ['railway project'],
          },
        },
      })
    )

    expect(result.output.request).toMatchObject({
      user_language: 'de',
      must_all_terms: ['railway project'],
    })
    expect(result.output.anchoring).toMatchObject({
      anchors: ['railway project'],
      outcome: 'caller_supplied',
    })
    expect((result.output.request as any).should_any_terms).toEqual(['TRAMVIS', 'QTX'])
    expect((result.output.request as any).should_any_terms).not.toContain('Eisenbahnwaggon')
    expect((result.output.request as any).should_any_terms).not.toContain('contract')
  })

  it('turns evidence-derived names into a durable frontier expansion node', async () => {
    const expandChildren = vi.fn(async (_children: any[]) => ({ inserted_node_count: 1 }))
    const researchStore = store({
      listCandidates: vi.fn(async () => [
        {
          id: 'candidate-1',
          candidate_key: 'candidate:1',
          source_kind: 'email_message',
          source_ref: 'email_message:message-1',
          partition_key: 'workspace',
          ordinal: 1,
          metadata: {
            subject: 'TRAMVIS proposal for Coastal Railways QTX',
            participants: ['seller@example.com'],
          },
        },
      ]),
    })
    const executionKernel = kernel({
      evaluateCandidates: vi.fn(async () => ({
        findings: [
          {
            finding_key: 'finding:1',
            finding_kind: 'fact',
            claim_status: 'supported',
            summary_text: 'The TRAMVIS proposal concerns Coastal Railways QTX trainsets.',
            source_refs: ['email_message:message-1'],
          },
        ],
      })),
    })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      executionKernel as any,
      {
        evaluateEvidence: vi.fn(async ({ findings }: any) => findings),
        discoverFrontier: vi.fn(async () => [
          {
            value: 'TRAMVIS',
            source_refs: ['email_message:message-1'],
            reason: 'acronym',
            kind: 'identifier',
            fingerprint: 'tramvis',
            state: 'accepted',
          },
        ]),
        synthesize: vi.fn(),
      } as any
    )

    const result = await executor.execute(
      context('evidence_evaluation', 'evidence_research.evidence_evaluation', {
        input: {
          ...baseInput,
          operation: 'evidence_research.evidence_evaluation',
          partition: {
            partition_key: 'workspace',
            source_account_id: null,
            selected_only: false,
          },
        },
        expandChildren,
      })
    )

    expect(expandChildren).toHaveBeenCalledTimes(1)
    expect(result.output).toMatchObject({ finding_count: 1, frontier_term_count: 1 })
    const frontier = expandChildren.mock.calls[0]![0][0]
    expect(frontier.operation).toBeUndefined()
    expect(frontier.input.operation).toBe('evidence_research.frontier_expansion')
    expect(frontier.node_type).toBe('source_partition')
    expect(frontier.input.frontier_terms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: 'TRAMVIS',
          source_refs: ['email_message:message-1'],
        }),
      ])
    )
  })

  it('keeps amended hard constraints in the actual frontier measurement and discloses withheld expansion', async () => {
    const expandChildren = vi.fn(async (_children: any[]) => ({ inserted_node_count: 1 }))
    const researchStore = store({
      listCandidates: vi.fn(async () => [
        {
          id: 'candidate-1',
          candidate_key: 'candidate:1',
          source_kind: 'email_message',
          source_ref: 'email_message:message-1',
          partition_key: 'workspace',
          ordinal: 1,
          metadata: { subject: 'TRAMVIS proposal' },
        },
      ]),
    })
    const measuredRequests: unknown[] = []
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      kernel({
        evaluateCandidates: vi.fn(async () => ({
          findings: [
            {
              finding_key: 'finding:1',
              finding_kind: 'fact',
              claim_status: 'supported',
              summary_text: 'The selected TRAMVIS message contains evidence.',
              source_refs: ['email_message:message-1'],
            },
          ],
        })),
        countTerms: vi.fn(async ({ request }: any) => {
          measuredRequests.push(request)
          return [{ term: 'TRAMVIS', matches: 1 }]
        }),
      }) as any,
      {
        evaluateEvidence: vi.fn(async ({ findings }: any) => findings),
        discoverFrontier: vi.fn(async () => [
          {
            value: 'TRAMVIS',
            source_refs: ['email_message:message-1'],
            reason: 'acronym',
            kind: 'identifier',
            fingerprint: 'tramvis',
            state: 'accepted',
          },
        ]),
        selectFrontierLeads: vi.fn(async () => ['TRAMVIS']),
        synthesize: vi.fn(),
      } as any
    )
    const amendedRequest = {
      ...baseInput.request,
      must_all_terms: ['approved vendor'],
      selected_message_ids: ['message-1'],
      selected_candidate_refs: ['email_message:message-1'],
      date_range: { from: '2026-01-01T00:00:00.000Z', to: '2026-03-31T23:59:59.999Z' },
      exclude_terms: ['draft'],
    }

    const result = await executor.execute(
      context('evidence_evaluation', 'evidence_research.evidence_evaluation', {
        input: {
          ...baseInput,
          operation: 'evidence_research.evidence_evaluation',
          scope_revision: 1,
          request: amendedRequest,
          partition: { partition_key: 'workspace', source_account_id: null, selected_only: true },
        },
        expandChildren,
      })
    )

    expect(measuredRequests[0]).toMatchObject({
      must_all_terms: ['approved vendor'],
      selected_message_ids: ['message-1'],
      selected_candidate_refs: ['email_message:message-1'],
      date_range: amendedRequest.date_range,
      exclude_terms: ['draft'],
      source_account_ids: baseInput.request.source_account_ids,
    })
    expect(expandChildren).not.toHaveBeenCalled()
    expect(result.output).toMatchObject({
      frontier_term_count: 1,
      frontier_expansion_withheld: true,
    })
    expect(researchStore.persistInterim).toHaveBeenCalledWith(
      expect.objectContaining({
        limitation: expect.stringContaining('preserve the amended request constraints'),
      })
    )
  })

  it('expands only the leads the model chose after seeing their match counts', async () => {
    // The 2026-08-02 canary pursued all ten discovered leads; the broad ones
    // swept 6,527 candidates with no anchor. Discovery proposes; measured
    // selection decides; the fan-out receives only what was chosen.
    const expandChildren = vi.fn(async (_children: any[]) => ({ inserted_node_count: 1 }))
    const selectFrontierLeads = vi.fn(async () => ['TRAMVIS'])
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store({
        listCandidates: vi.fn(async () => [
          {
            id: 'candidate-1',
            candidate_key: 'candidate:1',
            source_kind: 'email_message',
            source_ref: 'email_message:message-1',
            partition_key: 'workspace',
            ordinal: 1,
            metadata: { subject: 'TRAMVIS proposal' },
          },
        ]),
      }) as any,
      kernel({
        evaluateCandidates: vi.fn(async () => ({
          findings: [
            {
              finding_key: 'finding:1',
              finding_kind: 'fact',
              claim_status: 'supported',
              summary_text: 'The TRAMVIS proposal was sent by Big Corp.',
              source_refs: ['email_message:message-1'],
            },
          ],
        })),
        countTerms: vi.fn(async ({ terms }: { terms: string[] }) =>
          terms.map((term) => ({ term, matches: term === 'TRAMVIS' ? 12 : 31_000 }))
        ),
      }) as any,
      {
        evaluateEvidence: vi.fn(async ({ findings }: any) => findings),
        discoverFrontier: vi.fn(async () => [
          {
            value: 'TRAMVIS',
            source_refs: ['email_message:message-1'],
            reason: 'acronym',
            kind: 'identifier',
            fingerprint: 'tramvis',
            state: 'accepted',
          },
          {
            value: 'Big Corp',
            source_refs: ['email_message:message-1'],
            reason: 'named_phrase',
            kind: 'named_entity',
            fingerprint: 'big corp',
            state: 'accepted',
          },
        ]),
        selectFrontierLeads,
        synthesize: vi.fn(),
      } as any
    )

    const result = await executor.execute(
      context('evidence_evaluation', 'evidence_research.evidence_evaluation', {
        input: {
          ...baseInput,
          operation: 'evidence_research.evidence_evaluation',
          partition: { partition_key: 'workspace', source_account_id: null, selected_only: false },
        },
        expandChildren,
      })
    )

    const selectionCalls = selectFrontierLeads.mock.calls as unknown as Array<
      [{ leads: Array<{ value: string; matches: number }> }]
    >
    expect(selectionCalls[0]![0].leads).toContainEqual(
      expect.objectContaining({ value: 'Big Corp', matches: 31_000 })
    )
    const expanded = expandChildren.mock.calls[0]![0][0]
    expect(expanded.input.frontier_terms.map((term: any) => term.value)).toEqual(['TRAMVIS'])
    expect(result.output).toMatchObject({ frontier_term_count: 1 })
    expect(result.output.frontier).toMatchObject({
      outcome: 'selected',
      offered: 2,
      pursued: ['TRAMVIS'],
      model_chosen: ['TRAMVIS'],
    })
  })

  it('does not expand names from candidates the evidence evaluator rejected', async () => {
    const expandChildren = vi.fn(async (_children: any[]) => ({ inserted_node_count: 1 }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store({
        listCandidates: vi.fn(async () => [
          {
            id: 'candidate-irrelevant',
            candidate_key: 'candidate:irrelevant',
            source_kind: 'email_message',
            source_ref: 'email_message:irrelevant',
            partition_key: 'workspace',
            ordinal: 1,
            metadata: { subject: 'Unrelated Example Corporation ABC123' },
          },
        ]),
      }) as any,
      kernel({
        evaluateCandidates: vi.fn(async () => ({ findings: [] })),
      }) as any,
      {
        evaluateEvidence: vi.fn(async ({ findings }: any) => findings),
        discoverFrontier: vi.fn(async () => []),
        synthesize: vi.fn(),
      } as any
    )

    await executor.execute(
      context('evidence_evaluation', 'evidence_research.evidence_evaluation', {
        input: {
          ...baseInput,
          operation: 'evidence_research.evidence_evaluation',
          partition: {
            partition_key: 'workspace',
            source_account_id: null,
            selected_only: false,
          },
        },
        expandChildren,
      })
    )

    expect(expandChildren).not.toHaveBeenCalled()
  })

  it('expands the durable frontier in bounded full research chains', async () => {
    const expandChildren = vi.fn(async (children: any[]) => ({
      inserted_node_count: children.length,
    }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      kernel() as any
    )
    const result = await executor.execute(
      context('source_partition', 'evidence_research.frontier_expansion', {
        input: {
          ...baseInput,
          operation: 'evidence_research.frontier_expansion',
          request: {
            ...baseInput.request,
            entities: [
              { kind: 'person', value: 'Winfred Bieger', role: 'participant' },
              { kind: 'company', value: 'ORMAVO', role: 'unknown' },
            ],
          },
          partition: {
            partition_key: 'workspace',
            source_account_id: null,
            selected_only: false,
          },
          frontier_terms: [
            {
              value: 'TRAMVIS',
              reason: 'acronym',
              source_refs: ['email_message:message-1'],
            },
            {
              value: 'Coastal Railways',
              reason: 'named_phrase',
              source_refs: ['email_message:message-1'],
            },
          ],
          frontier_history: ['contract'],
        },
        expandChildren,
      })
    )

    expect(result.status).toBe('completed')
    expect(expandChildren.mock.calls[0]![0].map((child: any) => child.node_type)).toEqual([
      'candidate_discovery',
      'candidate_discovery',
      'participant_verification',
      'attachment_discovery',
      'document_retrieval',
      'evidence_evaluation',
    ])
    expect(expandChildren.mock.calls[0]![0][0].input.request.should_any_terms).toEqual([
      'TRAMVIS',
      'Coastal Railways',
    ])
    // Discovery ORs entity values into its text filter, so a retained entity
    // naming the question's subject re-runs the base sweep under the lead's
    // name: on 2026-08-03 two leads matching 9 messages produced 6,026
    // candidates because `Winfred Bieger` rode along. The lead IS the search.
    expect(expandChildren.mock.calls[0]![0][0].input.request.entities).toEqual([])
  })

  it('follows a source-backed frontier through every authorized mailbox partition', async () => {
    const expandChildren = vi.fn(async (children: any[]) => ({
      inserted_node_count: children.length,
    }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      kernel() as any
    )

    await executor.execute(
      context('source_partition', 'evidence_research.frontier_expansion', {
        input: {
          ...baseInput,
          operation: 'evidence_research.frontier_expansion',
          request: {
            ...baseInput.request,
            source_account_ids: ['mailbox-a', 'mailbox-b'],
          },
          partition: {
            partition_key: 'mailbox:mailbox-a',
            source_account_id: 'mailbox-a',
            selected_only: false,
          },
          frontier_terms: [
            {
              value: 'TRAMVIS',
              reason: 'acronym',
              source_refs: ['email_message:message-1'],
            },
          ],
        },
        expandChildren,
      })
    )

    const children = expandChildren.mock.calls[0]![0]
    expect(children).toHaveLength(12)
    expect(new Set(children.map((child: any) => child.input.partition.source_account_id))).toEqual(
      new Set(['mailbox-a', 'mailbox-b'])
    )
  })

  it('checkpoints a large frontier and resumes without truncating remaining terms', async () => {
    const expandChildren = vi.fn(async (children: any[]) => ({
      inserted_node_count: children.length,
    }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      kernel() as any
    )
    const frontierContext = context('source_partition', 'evidence_research.frontier_expansion', {
      input: {
        ...baseInput,
        operation: 'evidence_research.frontier_expansion',
        partition: {
          partition_key: 'workspace',
          source_account_id: null,
          selected_only: false,
        },
        frontier_terms: Array.from({ length: 40 }, (_, index) => ({
          value: `Entity-${index + 1}`,
          reason: 'identifier',
          source_refs: [`email_message:message-${index + 1}`],
        })),
      },
      expandChildren,
    })

    const first = await executor.execute(frontierContext)
    expect(first.status).toBe('waiting_for_background')
    expect(expandChildren.mock.calls[0]![0]).toHaveLength(24)

    const second = await executor.resume(
      frontierContext,
      (first as Extract<typeof first, { status: 'waiting_for_background' }>).continuation
    )
    expect(second.status).toBe('completed')
    expect(expandChildren.mock.calls[1]![0]).toHaveLength(6)
    expect(second.output).toEqual(
      expect.objectContaining({
        expanded_term_count: 40,
      })
    )
  })

  it('removes the synthesis completion marker from a complete answer', () => {
    const result = finalizeEvidenceSynthesisPresentation(
      [
        '# Ergebnis',
        '',
        'Die Mandatsbeziehung ist belegt. [S1]',
        '',
        EVIDENCE_RESEARCH_SYNTHESIS_COMPLETE_MARKER,
      ].join('\n')
    )

    expect(result).toEqual({
      answer: '# Ergebnis\n\nDie Mandatsbeziehung ist belegt. [S1]',
      completionMarkerPresent: true,
      presentationBounded: false,
    })
  })

  it('rejects an incomplete model answer instead of writing fallback prose', () => {
    expect(() =>
      finalizeEvidenceSynthesisPresentation(
        [
          '# Ergebnis',
          '',
          'Die Mandatsbeziehung ist belegt. [S1]',
          '',
          '## Beteiligung',
          '',
          '| Partei | Anteil |',
          '| --- | --- |',
          '| ORMAVO | 51 % |',
          '| Holster |',
        ].join('\n')
      )
    ).toThrow('completion marker')
  })

  it('rejects a mid-sentence provider response', () => {
    expect(() =>
      finalizeEvidenceSynthesisPresentation(
        [
          '# Summary',
          '',
          'The signed mandate is supported. [S1]',
          '',
          'The ownership proposal also described',
        ].join('\n')
      )
    ).toThrow('completion marker')
  })

  it('normalizes compact model citation keys to canonical evidence references', () => {
    expect(
      normalizeEvidenceSynthesisCitations(
        'Confirmed fact [S2].',
        ['email_message:first', 'asset_version:second'],
        ['First email · 2026-01-01', 'Contract.pdf']
      )
    ).toEqual({
      answer: 'Confirmed fact [Contract.pdf].',
      citedRefs: ['asset_version:second'],
      citationFallbackUsed: false,
    })
  })

  it('does not write deterministic citation fallback prose', () => {
    expect(
      normalizeEvidenceSynthesisCitations('A useful evidence-backed narrative.', [
        'email_message:first',
      ])
    ).toEqual({
      answer: 'A useful evidence-backed narrative.',
      citedRefs: [],
      citationFallbackUsed: false,
    })
  })

  it('maps compact citation keys by evidence-pack position when findings share a source', () => {
    expect(
      normalizeEvidenceSynthesisCitations(
        'First claim [S1]. Fourth claim [S4].',
        [
          'email_message:shared',
          'email_message:shared',
          'email_message:shared',
          'email_message:shared',
        ],
        ['Shared subject', 'Shared subject', 'Shared subject', 'Shared subject']
      )
    ).toEqual({
      answer: 'First claim [Shared subject]. Fourth claim [Shared subject].',
      citedRefs: ['email_message:shared'],
      citationFallbackUsed: false,
    })
  })

  it('marks unavailable compact citations without deleting otherwise valid Markdown lines', () => {
    expect(
      normalizeEvidenceSynthesisCitations(
        [
          'The mandate is documented. [S1]',
          '',
          'A separate claim relies on an unavailable citation. [S43]',
          '',
          'The commercial role is documented. [S2] [S99]',
        ].join('\n'),
        ['email_message:mandate', 'email_message:commercial'],
        ['Mandate email', 'Commercial email']
      )
    ).toEqual({
      answer: [
        'The mandate is documented. [Mandate email]',
        '',
        'A separate claim relies on an unavailable citation. [unverified source]',
        '',
        'The commercial role is documented. [Commercial email] [unverified source]',
      ].join('\n'),
      citedRefs: ['email_message:mandate', 'email_message:commercial'],
      citationFallbackUsed: false,
    })
  })

  it('honors synthesis selection bounds while retaining the most question-relevant evidence', () => {
    const generic = Array.from({ length: 100 }, (_, index) => ({
      finding_kind: 'fact',
      claim_status: 'supported',
      summary_text: `Matching content: generic ORMAVO archive message ${index}.`,
      source_refs_json: [`email_message:generic-${index}`],
      finding_metadata_json: {},
      source_kind: 'email_message',
      source_ref: `email_message:generic-${index}`,
      candidate_metadata_json: { subject: `Archive ${index}` },
    }))
    const ownership = {
      finding_kind: 'fact',
      claim_status: 'supported',
      summary_text:
        'Winfred Bieger proposed ownership of ORMAVO Industrielogistic: ORMAVO 51 %, Holster 23 %, Pötzlebauer 23 %, Bieger 3 %.',
      source_refs_json: ['email_message:ownership'],
      finding_metadata_json: {},
      source_kind: 'email_message',
      source_ref: 'email_message:ownership',
      candidate_metadata_json: { subject: 'Gesellschafter und Beteiligung' },
    }

    const selected = selectSynthesisFindings(
      [...generic, ownership],
      'Find all evidence connecting Winfred Bieger with ORMAVO',
      { maximumFindings: 8, maximumCharacters: 20_000 }
    )

    expect(selected).toHaveLength(8)
    expect(selected[0]).toMatchObject({ source_ref: 'email_message:ownership' })
  })

  it('preserves every corroborating source reference through synthesis selection', () => {
    const selected = selectSynthesisFindings(
      [
        {
          finding_kind: 'fact',
          claim_status: 'supported',
          summary_text: 'Two independent records corroborate the signed mandate.',
          source_refs_json: ['email_message:first', 'asset_version:second'],
          finding_metadata_json: {},
          source_kind: 'email_message',
          source_ref: 'email_message:first',
          candidate_metadata_json: { subject: 'Mandate' },
        },
      ],
      'Which records corroborate the signed mandate?'
    )

    expect(selected[0]?.source_refs).toEqual(['email_message:first', 'asset_version:second'])
  })

  it('expands durable parallel dossier reducers and consumes their persisted outputs', async () => {
    const researchStore = store({
      counts: vi.fn(async () => ({
        candidates: 1_500,
        findings: 1_937,
        source_counts: { email_message: 300 },
      })),
      persistInterim: vi.fn(async () => ({
        coverage_status: 'complete',
        counts: { candidates: 300, findings: 400 },
        findings: [],
        limitations: [],
      })),
    })
    const expandedChildren: any[][] = []
    const expandChildren = vi.fn(async (children: any[]) => {
      expandedChildren.push(children)
      return { inserted_node_count: children.length }
    })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      kernel() as any
    )
    const first = await executor.execute(
      context('dossier_reduction', 'evidence_research.dossier_reduction', {
        expandChildren,
        checkpointProgress: vi.fn(async () => ({
          progress_fingerprint: 'reduction',
          consecutive_no_progress_slices: 0,
          circuit_breaker_open: false,
          requires_operation_decision: false,
        })),
      })
    )
    expect(first.status).toBe('waiting_for_background')
    expect(expandedChildren).toHaveLength(2)
    expect(expandedChildren[0]).toHaveLength(32)
    expect(expandedChildren[1]).toHaveLength(17)
    expect(expandedChildren.flat()).toHaveLength(49)
    expect(first.output).toMatchObject({ inserted_child_count: 49 })
    expect(expandedChildren.flat()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          node_key: 'dossier_reduce_00',
          execution_pool: 'model',
          max_attempts: 3,
          timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
          input: expect.objectContaining({
            operation: 'evidence_research.dossier_reduction_chunk',
          }),
        }),
      ])
    )

    const completed = await executor.execute(
      context('dossier_reduction', 'evidence_research.dossier_reduction', {
        dependencyOutputs: {
          source_partition: {
            status: 'completed',
            planned_request: { ...baseInput.request, user_language: 'de' },
          },
          dossier_reduce_00: {
            chunk_index: 0,
            examined_count: 20_000,
            selected_count: 32,
            claims: [
              {
                summary: 'Winfred Bieger held a documented ORMAVO mandate.',
                source_refs: ['email_message:mandate'],
                claim_status: 'supported',
              },
            ],
          },
          dossier_reduce_01: {
            chunk_index: 1,
            examined_count: 20_000,
            selected_count: 32,
            claims: [
              {
                summary: 'A proposed ownership split assigned Bieger 3 percent.',
                source_refs: ['email_message:ownership'],
                claim_status: 'supported',
              },
            ],
          },
        },
      })
    )
    expect(completed.status).toBe('completed')
    expect(completed.output).toMatchObject({
      schema: 'sara.evidence-research.dossier-reduction.v3',
      interim: {
        user_language: 'de',
        reduction_examined_count: 40_000,
        reduction_claim_count: 2,
      },
    })
  })

  it('finishes with a disclosed partial dossier when every reduction chunk is refused', async () => {
    const limitation =
      'Dossier reduction could not be scheduled because the WorkPlanner fan-out budget refused all 1 requested reduction chunk(s). The available persisted findings will continue through synthesis and review.'
    const persistedPartialInterim = {
      schema: 'sara.evidence-research.interim.v2',
      coverage_status: 'partial',
      counts: { candidates: 2, findings: 29 },
      findings: [
        {
          finding_key: 'finding-1',
          summary: 'A contract was found.',
          source_refs: ['email_message:message-1'],
        },
      ],
      limitations: [limitation],
    }
    const persistInterim = vi.fn(async ({ coverageStatus, limitation: savedLimitation }: any) => ({
      ...persistedPartialInterim,
      coverage_status: coverageStatus,
      limitations: savedLimitation ? [savedLimitation] : [],
    }))
    const expandChildren = vi.fn(async (children: any[]) => ({
      inserted_node_count: 0,
      refused_node_keys: children.map((child) => child.node_key),
    }))
    const finalizeProjection = vi.fn(async () => undefined)
    const synthesize = vi.fn(async () => ({
      answer: 'A reviewed answer from persisted evidence.',
      evidence_refs: ['email_message:message-1'],
      limitations: [],
    }))
    const deriveCoverage = vi.fn(async () => ({
      status: 'complete',
      completed: { count: 2, scopes: ['mailbox'] },
      pending: { count: 0, scopes: [] },
      blocked: { count: 0, scopes: [] },
      uncovered: { count: 0, scopes: [] },
    }))
    const researchStore = store({
      counts: vi.fn(async () => ({
        candidates: 2,
        findings: 29,
        source_counts: { email_message: 2 },
      })),
      persistInterim,
      loadInterim: vi.fn(async () => persistedPartialInterim),
      deriveCoverage,
      finalizeProjection,
    })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      kernel() as any,
      { synthesize } as any
    )

    const result = await executor.execute(
      context('dossier_reduction', 'evidence_research.dossier_reduction', {
        expandChildren,
        dependencyOutputs: {
          source_partition: { status: 'completed' },
        },
      })
    )

    expect(expandChildren).toHaveBeenCalledTimes(1)
    expect(expandChildren.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ node_key: 'dossier_reduce_00' }),
    ])
    expect(persistInterim).toHaveBeenCalledWith(
      expect.objectContaining({
        coverageStatus: 'partial',
        limitation,
      })
    )
    expect(result).toMatchObject({
      status: 'completed',
      coverage: { status: 'partial' },
      output: {
        reduction_status: 'fanout_budget_refused',
        reduction_refused_chunk_count: 1,
        evidence_refs: ['email_message:message-1'],
        interim: {
          coverage_status: 'partial',
          reduction_status: 'fanout_budget_refused',
          reduction_requested_chunk_count: 1,
          reduction_total_findings: 29,
          limitations: [limitation],
        },
      },
      safe_detail: { reduction_status: 'fanout_budget_refused' },
    })

    const synthesis = await executor.execute(
      context('answer_synthesis', 'evidence_research.answer_synthesis', {
        dependencyOutputs: { dossier_reduction: result.output },
      })
    )
    expect(synthesize).toHaveBeenCalledWith(
      expect.objectContaining({
        interim: expect.objectContaining({
          coverage_status: 'partial',
          readable_research_status: expect.objectContaining({ source_coverage_complete: false }),
          limitations: [
            limitation,
            'Die vollständige Abdeckung ist nicht belegt; der Abschluss einzelner Suchzweige bedeutet nicht, dass alle relevanten Quellen durchsucht wurden.',
          ],
        }),
      })
    )
    const packed = await executor.execute(
      context('final_pack', 'evidence_research.final_pack', {
        dependencyOutputs: { answer_synthesis: synthesis.output },
      })
    )
    expect(packed.output).toMatchObject({
      status: 'partial',
      coverage: { status: 'partial' },
      limitations: expect.arrayContaining([limitation]),
    })
    expect(finalizeProjection).toHaveBeenCalledWith(
      expect.objectContaining({
        partial: true,
        finalPack: expect.objectContaining({ status: 'partial' }),
      })
    )
  })

  it('keeps waiting for a reused reduction child when no new child was inserted', async () => {
    const persistInterim = vi.fn()
    const expandChildren = vi.fn(async () => ({
      inserted_node_count: 0,
      refused_node_keys: [],
    }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store({
        counts: vi.fn(async () => ({
          candidates: 2,
          findings: 29,
          source_counts: { email_message: 2 },
        })),
        persistInterim,
      }) as any,
      kernel() as any
    )

    const result = await executor.execute(
      context('dossier_reduction', 'evidence_research.dossier_reduction', {
        expandChildren,
        dependencyOutputs: {
          source_partition: { status: 'completed' },
        },
      })
    )

    expect(result).toMatchObject({
      status: 'waiting_for_background',
      output: {
        reduction_status: 'parallel_reduction',
        reduction_chunk_count: 1,
        inserted_child_count: 0,
      },
    })
    expect(persistInterim).not.toHaveBeenCalled()
  })

  it('hierarchically reduces every retained claim instead of applying a first-N cap', async () => {
    const expandChildren = vi.fn(async (children: any[]) => ({
      inserted_node_count: children.length,
    }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store({
        counts: vi.fn(async () => ({
          candidates: 100,
          findings: 100,
          source_counts: { email_message: 100 },
        })),
      }) as any,
      kernel() as any
    )
    const claims = Array.from({ length: 81 }, (_, index) => ({
      summary: `Distinct supported claim ${index + 1}.`,
      source_refs: [`email_message:${index + 1}`],
      claim_status: 'supported',
    }))

    const result = await executor.execute(
      context('dossier_reduction', 'evidence_research.dossier_reduction', {
        expandChildren,
        dependencyOutputs: {
          source_partition: { status: 'completed' },
          dossier_reduce_00: {
            chunk_index: 0,
            examined_count: 100,
            selected_count: 81,
            claims,
          },
        },
      })
    )

    expect(result.status).toBe('waiting_for_background')
    expect(expandChildren).toHaveBeenCalledTimes(1)
    const children = expandChildren.mock.calls[0]![0]
    expect(children).toHaveLength(3)
    expect(children.flatMap((child: any) => child.input.reduction_claims)).toHaveLength(81)
    expect(children.every((child: any) => child.input.reduction_claims.length <= 40)).toBe(true)
    expect(children.every((child: any) => child.max_attempts === 3 && child.timeout_ms === EVIDENCE_RESEARCH_RUN_LIMIT_MS)).toBe(true)
  })

  it('finishes partial when every hierarchical merge is refused and retains completed reductions', async () => {
    const claims = Array.from({ length: 81 }, (_, index) => ({
      summary: `Supported claim ${index + 1}.`,
      source_refs: [`email_message:${index + 1}`],
      claim_status: 'supported',
    }))
    const limitation =
      'Dossier reduction could not be scheduled because the WorkPlanner fan-out budget refused all 3 requested reduction chunk(s). The available persisted findings will continue through synthesis and review.'
    const persistInterim = vi.fn(async ({ coverageStatus, limitation: savedLimitation }: any) => ({
      schema: 'sara.evidence-research.interim.v2',
      coverage_status: coverageStatus,
      counts: { candidates: 100, findings: 100 },
      findings: [],
      limitations: savedLimitation ? [savedLimitation] : [],
    }))
    const expandChildren = vi.fn(async (children: any[]) => ({
      inserted_node_count: 0,
      refused_node_keys: children.map((child) => child.node_key),
    }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store({
        counts: vi.fn(async () => ({
          candidates: 100,
          findings: 100,
          source_counts: { email_message: 100 },
        })),
        persistInterim,
      }) as any,
      kernel() as any
    )

    const result = await executor.execute(
      context('dossier_reduction', 'evidence_research.dossier_reduction', {
        expandChildren,
        dependencyOutputs: {
          source_partition: { status: 'completed' },
          dossier_reduce_00: {
            chunk_index: 0,
            examined_count: 100,
            selected_count: 100,
            claims,
          },
        },
      })
    )

    expect(expandChildren.mock.calls[0]?.[0]).toHaveLength(3)
    expect(persistInterim).toHaveBeenCalledWith(
      expect.objectContaining({ coverageStatus: 'partial', limitation })
    )
    expect(result).toMatchObject({
      status: 'completed',
      coverage: { status: 'partial' },
      output: {
        reduction_status: 'fanout_budget_refused',
        reduction_refused_chunk_count: 3,
        interim: {
          reduction_schema: 'sara.evidence-research.parallel-reduction.v1',
          reduction_level: 0,
          reduction_claim_count: 81,
        },
      },
    })
    const retainedClaims = (result.output.interim as any).reduction_chunks[0].claims
    expect(retainedClaims).toHaveLength(81)
    expect(retainedClaims[0]).toMatchObject({
      summary: claims[0]!.summary,
      source_refs: claims[0]!.source_refs,
    })
  })

  it('routes native-blocked scanned documents to canonical OCR preparation', () => {
    expect(
      selectEvidenceDocumentTextRequirement({
        native: { state: 'blocked_unsupported', quality: null },
        ocr: { state: 'missing', quality: null },
      })
    ).toEqual({
      requirement: 'ocr',
      readiness: { state: 'missing', quality: null },
    })
    expect(
      selectEvidenceDocumentTextRequirement({
        native: { state: 'ready_reusable', quality: 'usable' },
        ocr: null,
      }).requirement
    ).toBe('native_text')
  })
  it('checkpoints and resumes a candidate keyset slice without truncating coverage', async () => {
    const pages = [
      {
        candidates: [
          {
            candidate_key: 'email:message-1',
            source_kind: 'email_message',
            source_ref: 'email_message:message-1',
            partition_key: 'mailbox:11111111-1111-4111-8111-111111111111',
            metadata: { message_id: 'message-1' },
          },
        ],
        next_cursor: {
          effective_timestamp: '2026-07-24T12:00:00.000Z',
          message_id: 'message-1',
          candidate_offset: 500,
        },
        has_more: true,
      },
      { candidates: [], next_cursor: null, has_more: false },
    ]
    const researchStore = store()
    const executionKernel = kernel({
      discoverCandidates: vi.fn(async () => pages.shift()!),
    })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      executionKernel as any
    )
    const checkpointProgress = vi.fn(async () => ({
      progress_fingerprint: 'fingerprint',
      consecutive_no_progress_slices: 0,
      circuit_breaker_open: false,
      requires_operation_decision: false,
    }))
    const firstContext = context('candidate_discovery', 'evidence_research.candidate_discovery', {
      input: {
        ...baseInput,
        operation: 'evidence_research.candidate_discovery',
        partition: {
          partition_key: 'mailbox:11111111-1111-4111-8111-111111111111',
          source_account_id: '11111111-1111-4111-8111-111111111111',
          selected_only: false,
        },
      },
      checkpointProgress,
    })

    const first = await executor.execute(firstContext)
    expect(first.status).toBe('waiting_for_background')
    expect(checkpointProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        checkpoint: expect.objectContaining({
          cursor: expect.objectContaining({ message_id: 'message-1' }),
        }),
      })
    )
    expect(researchStore.persistInterim).toHaveBeenCalledWith(
      expect.objectContaining({
        nextCursor: expect.objectContaining({
          phase: 'candidate_discovery',
          cursor: expect.objectContaining({ message_id: 'message-1' }),
        }),
      })
    )

    const second = await executor.resume(
      firstContext,
      (first as Extract<typeof first, { status: 'waiting_for_background' }>).continuation
    )
    expect(second.status).toBe('completed')
    expect(executionKernel.discoverCandidates).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cursor: expect.objectContaining({ message_id: 'message-1', candidate_offset: 500 }),
      })
    )
  })

  it('checkpoints a forced candidate deadline without losing the current cursor', async () => {
    const cursor = {
      effective_timestamp: '2026-07-24T12:00:00.000Z',
      message_id: 'message-40',
    }
    const executionKernel = kernel({
      discoverCandidates: vi.fn(async () => ({
        candidates: [],
        next_cursor: cursor,
        has_more: true,
        checkpoint_reason: 'deadline_exhausted',
        resume_mode: 'indexed_search',
      })),
    })
    const checkpointProgress = vi.fn(async () => ({
      progress_fingerprint: 'deadline',
      consecutive_no_progress_slices: 0,
      circuit_breaker_open: false,
      requires_operation_decision: false,
    }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      executionKernel as any
    )
    const result = await executor.execute(
      context('candidate_discovery', 'evidence_research.candidate_discovery', {
        checkpoint: { cursor },
        checkpointProgress,
        input: {
          ...baseInput,
          operation: 'evidence_research.candidate_discovery',
          partition: {
            partition_key: 'workspace',
            source_account_id: null,
            selected_only: false,
          },
        },
      })
    )

    expect(result.status).toBe('waiting_for_background')
    expect(checkpointProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        checkpoint: expect.objectContaining({
          cursor,
          checkpoint_reason: 'deadline_exhausted',
        }),
      })
    )
  })

  it('retries transient indexed timeouts before switching to the bounded cursor scan', async () => {
    const executionKernel = kernel({
      discoverCandidates: vi
        .fn()
        .mockResolvedValueOnce({
          candidates: [],
          next_cursor: null,
          has_more: true,
          checkpoint_reason: 'statement_timeout',
          resume_mode: 'bounded_scan',
        })
        .mockResolvedValueOnce({
          candidates: [],
          next_cursor: null,
          has_more: true,
          checkpoint_reason: 'statement_timeout',
          resume_mode: 'bounded_scan',
        })
        .mockResolvedValueOnce({
          candidates: [],
          next_cursor: null,
          has_more: true,
          checkpoint_reason: 'statement_timeout',
          resume_mode: 'bounded_scan',
        })
        .mockResolvedValueOnce({
          candidates: [],
          next_cursor: null,
          has_more: false,
          checkpoint_reason: null,
          resume_mode: null,
        }),
    })
    const checkpointProgress = vi.fn(async () => ({
      progress_fingerprint: 'fallback',
      consecutive_no_progress_slices: 0,
      circuit_breaker_open: false,
      requires_operation_decision: false,
    }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      executionKernel as any
    )
    const candidateContext = context(
      'candidate_discovery',
      'evidence_research.candidate_discovery',
      {
        input: {
          ...baseInput,
          operation: 'evidence_research.candidate_discovery',
          partition: {
            partition_key: 'mailbox:11111111-1111-4111-8111-111111111111',
            source_account_id: '11111111-1111-4111-8111-111111111111',
            selected_only: false,
          },
        },
        checkpointProgress,
      }
    )

    const timedOut = await executor.execute(candidateContext)
    expect(timedOut.status).toBe('waiting_for_background')
    expect(checkpointProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        checkpoint: expect.objectContaining({
          discovery_mode: 'indexed_search',
          indexed_retry_count: 1,
        }),
        disposition: 'progressed',
      })
    )

    const retried = await executor.resume(
      candidateContext,
      (timedOut as Extract<typeof timedOut, { status: 'waiting_for_background' }>).continuation
    )
    expect(retried.status).toBe('waiting_for_background')
    const switched = await executor.resume(
      candidateContext,
      (retried as Extract<typeof retried, { status: 'waiting_for_background' }>).continuation
    )
    expect(switched.status).toBe('waiting_for_background')
    const resumed = await executor.resume(
      candidateContext,
      (switched as Extract<typeof switched, { status: 'waiting_for_background' }>).continuation
    )
    expect(resumed.status).toBe('completed')
    expect(executionKernel.discoverCandidates).toHaveBeenLastCalledWith(
      expect.objectContaining({
        discoveryMode: 'bounded_scan',
        pageSize: 500,
      })
    )
  })

  it('expands stable partition children idempotently and waits for the barrier', async () => {
    let read = 0
    const researchStore = store({
      areWorkPlannerNodesTerminal: vi.fn(async ({ nodeKeys }: any) => {
        read += 1
        return read === 1
          ? { allTerminal: false, terminalCount: 0, terminalNodeKeys: [] }
          : {
              allTerminal: true,
              terminalCount: nodeKeys.length,
              terminalNodeKeys: nodeKeys,
            }
      }),
    })
    const captured: any[][] = []
    const expandChildren = vi.fn(async (children: any[]) => {
      captured.push(children)
      return { inserted_node_count: captured.length === 1 ? children.length : 0 }
    })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      kernel() as any
    )
    const sourceContext = context('source_partition', 'evidence_research.source_partition', {
      expandChildren,
    })

    const first = await executor.execute(sourceContext)
    expect(first.status).toBe('waiting_for_background')
    const second = await executor.resume(
      sourceContext,
      (first as Extract<typeof first, { status: 'waiting_for_background' }>).continuation
    )
    expect(second.status).toBe('completed')
    expect(captured).toHaveLength(2)
    expect(captured[1].map((child) => [child.expansion_key, child.node_key])).toEqual(
      captured[0].map((child) => [child.expansion_key, child.node_key])
    )
    expect(captured[0].map((child) => child.node_type)).toEqual([
      'candidate_discovery',
      'candidate_discovery',
      'participant_verification',
      'attachment_discovery',
      'document_retrieval',
      'evidence_evaluation',
    ])
  })

  it.each([
    ['source_partition', 'evidence_research.source_partition'],
    ['source_partition', 'evidence_research.frontier_expansion'],
    ['evidence_evaluation', 'evidence_research.evidence_evaluation'],
    ['candidate_discovery', 'evidence_research.candidate_discovery'],
  ] as const)('seals %s %s at the persisted run deadline even with a fresh node checkpoint', async (nodeType, operation) => {
    const researchStore = store({ sealExpansionForRecallBudget: vi.fn(async () => ({ sealed_node_count: 2 })) })
    const executionKernel = kernel()
    const expandChildren = vi.fn()
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any, executionKernel as any)
    const result = await executor.execute(context(nodeType, operation, {
      runStartedAt: new Date(Date.now() - EVIDENCE_RESEARCH_RUN_LIMIT_MS - 1),
      checkpoint: { governor_started_at_ms: Date.now() }, expandChildren,
    }))
    expect(result).toMatchObject({ status: 'completed', coverage: { status: 'partial' },
      output: { budget_exhausted: true, scope_limitations: [expect.stringContaining('180-minute')] } })
    expect(expandChildren).not.toHaveBeenCalled()
    expect(executionKernel.discoverCandidates).not.toHaveBeenCalled()
    expect(researchStore.sealExpansionForRecallBudget).toHaveBeenCalledWith(expect.objectContaining({ exhaustedReason: 'delivery_deadline' }))
    expect(researchStore.persistInterim).toHaveBeenCalledWith(expect.objectContaining({ coverageStatus: 'partial' }))
  })

  it('rechecks the run clock after frontier mailbox scope before inserting children', async () => {
    const start = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    try {
      const executionKernel = kernel({ scopeRequestToActorMailboxes: vi.fn(async ({ request }: any) => {
        clock.mockReturnValue(start + EVIDENCE_RESEARCH_RUN_LIMIT_MS)
        return { request, mailboxScope: { readable: true }, emptySourceAccountIds: [] }
      }) })
      const researchStore = store({ sealExpansionForRecallBudget: vi.fn(async () => ({ sealed_node_count: 1 })) })
      const expandChildren = vi.fn()
      const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any, executionKernel as any)
      const result = await executor.execute(context('source_partition', 'evidence_research.frontier_expansion', {
        runStartedAt: new Date(start), expandChildren,
        input: { ...baseInput, operation: 'evidence_research.frontier_expansion',
          partition: { partition_key: 'workspace', source_account_id: null, selected_only: false },
          frontier_terms: [{ value: 'contract amendment', source_refs: ['email_message:1'] }] },
      }))
      expect(result).toMatchObject({ status: 'completed', output: { budget_exhausted: true } })
      expect(expandChildren).not.toHaveBeenCalled()
    } finally { clock.mockRestore() }
  })

  it('retains chronological report entries and a partial deadline receipt without scheduling reductions', async () => {
    const researchStore = store({ sealExpansionForRecallBudget: vi.fn(async () => ({ sealed_node_count: 1 })) })
    const expandChildren = vi.fn()
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any, kernel() as any)
    const result = await executor.execute(context('dossier_reduction', 'evidence_research.dossier_reduction', {
      runStartedAt: new Date(Date.now() - EVIDENCE_RESEARCH_RUN_LIMIT_MS), expandChildren,
      input: { ...baseInput, operation: 'evidence_research.dossier_reduction',
        request: { ...baseInput.request, report_format: 'chronological_activity' } },
    }))
    expect(result).toMatchObject({ status: 'completed', output: { budget_exhausted: true,
      reduction_status: 'report_entries_retained', scope_limitations: [expect.stringContaining('180-minute')] } })
    expect(researchStore.persistInterim).toHaveBeenLastCalledWith(expect.objectContaining({
      coverageStatus: 'partial', reportFormat: 'chronological_activity', limitation: expect.stringContaining('180-minute'),
    }))
    expect(expandChildren).not.toHaveBeenCalled()
  })

  it('keeps the persisted run clock across a governor resume before the three-hour limit', async () => {
    const researchStore = store({ sealExpansionForRecallBudget: vi.fn() })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any, kernel() as any)
    const result = await executor.execute(context('source_partition', 'evidence_research.source_partition', {
      runStartedAt: new Date(Date.now() - 60 * 60_000),
      checkpoint: { governor_started_at_ms: Date.now() - 10 * EVIDENCE_RESEARCH_RUN_LIMIT_MS },
      expandChildren: vi.fn(async (children: any[]) => ({ inserted_node_count: children.length })),
    }))
    expect(result.status).toBe('waiting_for_background')
    expect(researchStore.sealExpansionForRecallBudget).not.toHaveBeenCalled()
  })

  it('still reduces, synthesizes and delivers the partial report after run expiry', async () => {
    const runStartedAt = new Date(Date.now() - EVIDENCE_RESEARCH_RUN_LIMIT_MS - 1)
    let interim: any = { counts: { candidates: 2, findings: 1 }, findings: [], limitations: [] }
    const researchStore = store({
      counts: vi.fn(async () => ({ candidates: 2, findings: 1, source_counts: { email_message: 2 } })),
      sealExpansionForRecallBudget: vi.fn(async () => ({ sealed_node_count: 2 })),
      persistInterim: vi.fn(async ({ coverageStatus, limitation }: any) => {
        interim = { ...interim, coverage_status: coverageStatus, limitations: limitation ? [limitation] : [] }
        return interim
      }),
      loadInterim: vi.fn(async () => interim),
      deriveCoverage: vi.fn(async () => ({ requested_goal: 'exhaustive', status: 'partial',
        completed: { count: 1, scopes: ['mailbox'] }, pending: { count: 0, scopes: [] },
        blocked: { count: 1, scopes: ['sealed'] }, uncovered: { count: 1, scopes: ['sealed'] },
        next_cursors: [], source_labels_available: true, source_projection_available: true })),
    })
    const synthesize = vi.fn(async () => ({ answer: 'Hier ist dein Teilbericht mit den bisher geprüften Quellen.',
      evidence_refs: [], limitations: [] }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any, kernel() as any, { synthesize } as any)
    const expandChildren = vi.fn(async (children: any[]) => ({ inserted_node_count: children.length }))
    const pending = await executor.execute(context('dossier_reduction', 'evidence_research.dossier_reduction', { runStartedAt, expandChildren }))
    expect(pending.status).toBe('waiting_for_background')
    expect(expandChildren).toHaveBeenCalledWith([expect.objectContaining({ max_attempts: 3, timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS })])
    const reduced = await executor.execute(context('dossier_reduction', 'evidence_research.dossier_reduction', {
      runStartedAt, dependencyOutputs: { dossier_reduce_00: { claims: [], examined_count: 1 } },
    }))
    expect(reduced).toMatchObject({ status: 'completed', output: { budget_exhausted: true, interim: { coverage_status: 'partial' } } })
    const synthesis = await executor.execute(context('answer_synthesis', 'evidence_research.answer_synthesis', {
      runStartedAt, dependencyOutputs: { dossier_reduction: reduced.output },
    }))
    expect(synthesize).toHaveBeenCalledWith(expect.objectContaining({ interim: expect.objectContaining({
      coverage_status: 'partial', limitations: expect.arrayContaining([expect.stringContaining('180-minute')]),
    }) }))
    const packed = await executor.execute(context('final_pack', 'evidence_research.final_pack', {
      runStartedAt, dependencyOutputs: { answer_synthesis: synthesis.output },
    }))
    expect(packed).toMatchObject({ status: 'completed', output: { status: 'partial', coverage: { status: 'partial' } } })
    expect(researchStore.finalizeProjection).toHaveBeenCalledWith(expect.objectContaining({ partial: true }))
    expect(researchStore.persistReviewedChatReport).toHaveBeenCalledWith(expect.objectContaining({ report: expect.objectContaining({
      status: 'partial', answer: 'Hier ist dein Teilbericht mit den bisher geprüften Quellen.',
    }) }))
  })

  it('seals expansion and completes when the operation exhausts its candidate budget', async () => {
    // Both 2026-07-28 canaries expanded past every budget and delivered nothing,
    // because the terminal reduction/synthesis/delivery chain never became
    // claimable while expansion kept scheduling work.
    const sealExpansionForRecallBudget = vi.fn(async () => ({ sealed_node_count: 7 }))
    const researchStore = store({
      // 'exhaustive' maps to background_exhaustive: 2,000 candidates per base
      // partition. Three mailboxes therefore allow 6,000.
      counts: vi.fn(async () => ({
        candidates: 6_001,
        findings: 900,
        source_counts: { email_message: 6_001 },
      })),
      sealExpansionForRecallBudget,
    })
    const persistInterim = researchStore.persistInterim
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      kernel() as any
    )

    const result = await executor.execute(
      context('source_partition', 'evidence_research.source_partition', {
        expandChildren: vi.fn(async (children: any[]) => ({
          inserted_node_count: children.length,
        })),
      })
    )

    expect(result.status).toBe('completed')
    expect(result.output).toMatchObject({
      stop_reason: 'recall_budget_exhausted',
      sealed_node_count: 7,
      run_candidate_count: 6_001,
    })
    expect(sealExpansionForRecallBudget).toHaveBeenCalledTimes(1)

    // The stop must be disclosed, not silent: the reason names the budget and
    // states that remaining leads went unexamined (CHAT-012).
    // The stub is declared with no parameters, so its recorded calls type as an
    // empty tuple; read the argument through its actual shape.
    const persistCalls = persistInterim.mock.calls as unknown as Array<[{ limitation?: string }]>
    const limitation = persistCalls.at(-1)?.[0]?.limitation ?? ''
    expect(limitation).toMatch(/6001 candidates/)
    expect(limitation).toMatch(/not examined/i)
    expect((result as { coverage?: Record<string, unknown> }).coverage).toMatchObject({
      budget_exhausted: true,
      budget_profile: 'background_exhaustive',
    })
  })

  it('records a readable step for the user when a node finishes', async () => {
    // evidence_research_event had zero rows for every WorkPlanner v2 run, so the
    // card's step history had no producer and the user saw one static line.
    const researchStore = store({
      counts: vi.fn(async () => ({
        candidates: 6_001,
        findings: 900,
        source_counts: { email_message: 6_001 },
      })),
      sealExpansionForRecallBudget: vi.fn(async () => ({ sealed_node_count: 7 })),
    })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      kernel() as any
    )

    await executor.execute(
      context('source_partition', 'evidence_research.source_partition', {
        expandChildren: vi.fn(async (children: any[]) => ({
          inserted_node_count: children.length,
        })),
      })
    )

    const event = (researchStore.appendEvent as any).mock.calls.at(-1)?.[0]
    expect(event).toMatchObject({
      eventType: 'evidence_research.source_partition',
      progressKey: 'source_partition',
      label: 'Stopped expanding and moved to the answer',
      status: 'partial',
    })
    // The numbers behind the sentence stay available for the detail view.
    expect(event.payload).toMatchObject({ sealed_node_count: 7, run_candidate_count: 6_001 })
  })

  it('never lets a broken event sink fail the step it describes', async () => {
    const researchStore = store({
      appendEvent: vi.fn(async () => {
        throw new Error('event sink unavailable')
      }),
    })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      kernel() as any
    )

    const result = await executor.execute(
      context('source_partition', 'evidence_research.source_partition', {
        expandChildren: vi.fn(async (children: any[]) => ({
          inserted_node_count: children.length,
        })),
      })
    )

    expect(result.status).toBe('waiting_for_background')
  })

  it('keeps expanding while the operation is inside its recall budget', async () => {
    const sealExpansionForRecallBudget = vi.fn(async () => ({ sealed_node_count: 0 }))
    const researchStore = store({
      counts: vi.fn(async () => ({
        candidates: 120,
        findings: 40,
        source_counts: { email_message: 120 },
      })),
      sealExpansionForRecallBudget,
    })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      kernel() as any
    )

    const result = await executor.execute(
      context('source_partition', 'evidence_research.source_partition', {
        expandChildren: vi.fn(async (children: any[]) => ({
          inserted_node_count: children.length,
        })),
      })
    )

    // A budget that has not been reached must never curtail exhaustive research.
    expect(result.status).toBe('waiting_for_background')
    expect(sealExpansionForRecallBudget).not.toHaveBeenCalled()
  })

  it('bounds optional document-parent seed timeouts and continues with disclosed coverage', async () => {
    const researchStore = store()
    const executionKernel = kernel({
      discoverDocumentLinkedCandidates: vi.fn(async () => ({
        candidates: [],
        next_cursor: null,
        has_more: true,
        checkpoint_reason: 'statement_timeout',
      })),
    })
    const checkpointProgress = vi.fn(async () => ({
      progress_fingerprint: 'document-seed-timeout',
      consecutive_no_progress_slices: 0,
      circuit_breaker_open: false,
      requires_operation_decision: false,
    }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      executionKernel as any
    )
    const documentCandidateContext = context(
      'candidate_discovery',
      'evidence_research.document_candidate_discovery',
      {
        input: {
          ...baseInput,
          operation: 'evidence_research.document_candidate_discovery',
          partition: {
            partition_key: 'mailbox:11111111-1111-4111-8111-111111111111',
            source_account_id: '11111111-1111-4111-8111-111111111111',
            selected_only: false,
          },
        },
        checkpointProgress,
      }
    )

    const first = await executor.execute(documentCandidateContext)
    expect(first.status).toBe('waiting_for_background')
    expect(
      (first as Extract<typeof first, { status: 'waiting_for_background' }>).continuation.safe_state
    ).toMatchObject({ document_seed_retry_count: 1 })

    const second = await executor.resume(
      documentCandidateContext,
      (first as Extract<typeof first, { status: 'waiting_for_background' }>).continuation
    )
    expect(second.status).toBe('completed')
    expect(second.output).toMatchObject({
      document_seed_skipped: true,
      retry_count: 2,
      checkpoint_reason: 'statement_timeout',
    })
    expect(researchStore.persistInterim).toHaveBeenCalledWith(
      expect.objectContaining({
        coverageStatus: 'partial',
        limitation: expect.stringContaining('Email candidate, attachment'),
      })
    )
    expect(executionKernel.discoverDocumentLinkedCandidates).toHaveBeenCalledTimes(2)
  })

  it('waits for canonical document preparation and resumes the same node', async () => {
    const attachment = {
      id: 'attachment-candidate-1',
      candidate_key: 'attachment:1',
      source_kind: 'attachment',
      source_ref: 'email_attachment:1',
      partition_key: 'workspace',
      ordinal: null,
      metadata: { asset_id: 'asset-1', asset_version_id: 'version-1' },
    }
    const researchStore = store({
      listCandidates: vi.fn(async () => [attachment]),
    })
    const results = [
      {
        candidates: [],
        ready_attachment_ids: [],
        waiting_asset_version_ids: ['version-1'],
        blocked_attachment_ids: [],
      },
      {
        candidates: [
          {
            candidate_key: 'document:version-1',
            source_kind: 'document',
            source_ref: 'asset_version:version-1',
            partition_key: 'workspace',
            metadata: { asset_version_id: 'version-1' },
          },
        ],
        ready_attachment_ids: ['attachment-candidate-1'],
        waiting_asset_version_ids: [],
        blocked_attachment_ids: [],
      },
    ]
    const executionKernel = kernel({
      retrieveDocuments: vi.fn(async () => results.shift()!),
    })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      executionKernel as any
    )
    const documentContext = context('document_retrieval', 'evidence_research.document_retrieval', {
      input: {
        ...baseInput,
        operation: 'evidence_research.document_retrieval',
        partition: {
          partition_key: 'workspace',
          source_account_id: null,
          selected_only: false,
        },
      },
      checkpointProgress: vi.fn(async () => ({
        progress_fingerprint: 'wait',
        consecutive_no_progress_slices: 0,
        circuit_breaker_open: false,
        requires_operation_decision: false,
      })),
    })

    const first = await executor.execute(documentContext)
    expect(first.status).toBe('waiting_for_background')
    const resumed = await executor.resume(
      documentContext,
      (first as Extract<typeof first, { status: 'waiting_for_background' }>).continuation
    )
    expect(resumed.status).toBe('completed')
    expect(executionKernel.retrieveDocuments).toHaveBeenCalledTimes(2)
  })

  it('propagates the selected OCR requirement into canonical preparation children', async () => {
    const researchStore = store({
      listCandidates: vi.fn(async () => [
        {
          id: 'attachment-candidate-1',
          candidate_key: 'attachment:1',
          source_kind: 'attachment',
          source_ref: 'email_attachment:1',
          partition_key: 'workspace',
          metadata: { asset_id: 'asset-1', asset_version_id: 'version-1' },
        },
      ]),
    })
    const expandChildren = vi.fn(async (children: any[]) => ({
      inserted_node_count: children.length,
    }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      kernel({
        retrieveDocuments: vi.fn(async () => ({
          candidates: [],
          ready_attachment_ids: [],
          waiting_asset_version_ids: ['11111111-1111-4111-8111-111111111111'],
          blocked_attachment_ids: [],
          preparation_assets: [
            {
              asset_id: '22222222-2222-4222-8222-222222222222',
              asset_version_id: '11111111-1111-4111-8111-111111111111',
              filename: 'scan.pdf',
              preparation_requirement: 'ocr',
            },
          ],
          next_segment_cursor: null,
          has_more_segments: false,
          checkpoint_reason: null,
        })),
      }) as any
    )
    const result = await executor.execute(
      context('document_retrieval', 'evidence_research.document_retrieval', {
        input: {
          ...baseInput,
          operation: 'evidence_research.document_retrieval',
          partition: {
            partition_key: 'workspace',
            source_account_id: null,
            selected_only: false,
          },
        },
        expandChildren,
        checkpointProgress: vi.fn(async () => ({
          progress_fingerprint: 'ocr',
          consecutive_no_progress_slices: 0,
          circuit_breaker_open: false,
          requires_operation_decision: false,
        })),
      })
    )
    expect(result.status).toBe('waiting_for_background')
    expect(expandChildren).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          node_type: 'extraction_job_start',
          input: expect.objectContaining({
            assets: [
              expect.objectContaining({
                preparation_requirement: 'ocr',
              }),
            ],
          }),
        }),
      ])
    )
    const workspaceNodeKey = expandChildren.mock.calls[0]?.[0]?.[0]?.node_key
    await executor.execute(
      context('document_retrieval', 'evidence_research.document_retrieval', {
        input: {
          ...baseInput,
          operation: 'evidence_research.document_retrieval',
          partition: {
            partition_key: 'mailbox:second',
            source_account_id: '22222222-2222-4222-8222-222222222222',
            selected_only: false,
          },
        },
        expandChildren,
        checkpointProgress: vi.fn(async () => ({
          progress_fingerprint: 'ocr-second-partition',
          consecutive_no_progress_slices: 0,
          circuit_breaker_open: false,
          requires_operation_decision: false,
        })),
      })
    )
    const secondPartitionNodeKey = expandChildren.mock.calls[1]?.[0]?.[0]?.node_key
    expect(secondPartitionNodeKey).not.toBe(workspaceNodeKey)
  })

  it('keeps preparation node identities distinct for the same asset across scope revisions', async () => {
    const expandChildren = vi.fn(async (children: any[]) => ({
      inserted_node_count: children.length,
    }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      kernel({
        retrieveDocuments: vi.fn(async () => ({
          candidates: [],
          ready_attachment_ids: [],
          waiting_asset_version_ids: ['version-1'],
          blocked_attachment_ids: [],
          preparation_assets: [
            {
              asset_id: 'asset-1',
              asset_version_id: 'version-1',
              filename: 'scan.pdf',
              preparation_requirement: 'ocr',
            },
          ],
          next_segment_cursor: null,
          has_more_segments: false,
          checkpoint_reason: null,
        })),
      }) as any
    )

    for (const scopeRevision of [1, 2]) {
      const result = await executor.execute(
        context('document_retrieval', 'evidence_research.document_retrieval', {
          input: {
            ...baseInput,
            operation: 'evidence_research.document_retrieval',
            scope_revision: scopeRevision,
            partition: {
              partition_key: 'workspace',
              source_account_id: null,
              selected_only: false,
            },
          },
          expandChildren,
          checkpointProgress: vi.fn(async () => ({
            progress_fingerprint: `revision-${scopeRevision}`,
            consecutive_no_progress_slices: 0,
            circuit_breaker_open: false,
            requires_operation_decision: false,
          })),
        })
      )
      expect(result.status).toBe('waiting_for_background')
    }

    const [revisionOne, revisionTwo] = expandChildren.mock.calls.map(([children]) => children)
    expect(revisionOne).toHaveLength(2)
    expect(revisionTwo).toHaveLength(2)
    expect(revisionOne.map(({ node_key }) => node_key)).not.toEqual(
      revisionTwo.map(({ node_key }) => node_key)
    )
    expect(revisionOne.map(({ expansion_key }) => expansion_key)).not.toEqual(
      revisionTwo.map(({ expansion_key }) => expansion_key)
    )
    expect(revisionOne.every(({ input }) => input.scope_revision === 1)).toBe(true)
    expect(revisionTwo.every(({ input }) => input.scope_revision === 2)).toBe(true)
  })

  it('batches large canonical document-preparation expansions without dropping assets', async () => {
    const preparationAssets = Array.from({ length: 170 }, (_, index) => ({
      asset_id: `asset-${index}`,
      asset_version_id: `version-${index}`,
      filename: `document-${index}.pdf`,
      preparation_requirement: 'native_text' as const,
    }))
    const researchStore = store({
      listCandidates: vi.fn(async () => [
        {
          id: 'attachment-candidate-1',
          candidate_key: 'attachment:1',
          source_kind: 'attachment',
          source_ref: 'email_attachment:1',
          partition_key: 'workspace',
          metadata: { asset_id: 'asset-1', asset_version_id: 'version-1' },
        },
      ]),
    })
    const expandedChildren: any[][] = []
    const expandChildren = vi.fn(async (children: any[]) => {
      expandedChildren.push(children)
      return { inserted_node_count: children.length }
    })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      kernel({
        retrieveDocuments: vi.fn(async () => ({
          candidates: [],
          ready_attachment_ids: [],
          waiting_asset_version_ids: preparationAssets.map((asset) => asset.asset_version_id),
          blocked_attachment_ids: [],
          preparation_assets: preparationAssets,
          next_segment_cursor: null,
          has_more_segments: false,
          checkpoint_reason: null,
        })),
      }) as any
    )

    const result = await executor.execute(
      context('document_retrieval', 'evidence_research.document_retrieval', {
        input: {
          ...baseInput,
          operation: 'evidence_research.document_retrieval',
          partition: {
            partition_key: 'workspace',
            source_account_id: null,
            selected_only: false,
          },
        },
        expandChildren,
        checkpointProgress: vi.fn(async () => ({
          progress_fingerprint: 'large-preparation',
          consecutive_no_progress_slices: 0,
          circuit_breaker_open: false,
          requires_operation_decision: false,
        })),
      })
    )

    expect(result.status).toBe('waiting_for_background')
    expect(expandedChildren).toHaveLength(11)
    expect(expandedChildren[0]).toHaveLength(32)
    expect(expandedChildren[10]).toHaveLength(20)
    expect(expandedChildren.flat()).toHaveLength(340)
    expect(result.output).toMatchObject({
      preparation_node_count: 340,
      inserted_preparation_node_count: 340,
    })
  })

  it('does not re-expand terminal unavailable document preparation', async () => {
    const attachment = {
      id: 'attachment-candidate-1',
      candidate_key: 'attachment:1',
      source_kind: 'attachment',
      source_ref: 'email_attachment:1',
      partition_key: 'workspace',
      ordinal: null,
      metadata: { asset_id: 'asset-1', asset_version_id: 'version-1' },
    }
    const researchStore = store({
      listCandidates: vi.fn(async () => [attachment]),
      areWorkPlannerNodesTerminal: vi.fn(async ({ nodeKeys }: any) => ({
        allTerminal: true,
        terminalCount: nodeKeys.length,
        terminalNodeKeys: nodeKeys,
      })),
    })
    const retrieveDocuments = vi
      .fn()
      .mockResolvedValueOnce({
        candidates: [],
        ready_attachment_ids: [],
        waiting_asset_version_ids: ['version-1'],
        blocked_attachment_ids: [],
        preparation_assets: [
          {
            asset_id: 'asset-1',
            asset_version_id: 'version-1',
            filename: 'unavailable.vcf',
            preparation_requirement: 'native_text',
          },
        ],
        next_segment_cursor: null,
        has_more_segments: false,
        checkpoint_reason: null,
      })
      .mockResolvedValueOnce({
        candidates: [],
        ready_attachment_ids: [],
        waiting_asset_version_ids: [],
        blocked_attachment_ids: ['attachment-candidate-1'],
        preparation_assets: [],
        next_segment_cursor: null,
        has_more_segments: false,
        checkpoint_reason: null,
      })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      kernel({ retrieveDocuments }) as any
    )

    const result = await executor.execute(
      context('document_retrieval', 'evidence_research.document_retrieval', {
        input: {
          ...baseInput,
          operation: 'evidence_research.document_retrieval',
          partition: {
            partition_key: 'workspace',
            source_account_id: null,
            selected_only: false,
          },
        },
        expandChildren: vi.fn(async () => ({ inserted_node_count: 0 })),
      })
    )

    expect(result.status).toBe('completed')
    expect(retrieveDocuments).toHaveBeenCalledTimes(2)
    expect(retrieveDocuments.mock.calls[1]?.[0]).toMatchObject({ queuePreparation: false })
    expect(researchStore.upsertFindings).toHaveBeenCalledWith(
      expect.objectContaining({
        findings: [
          expect.objectContaining({
            candidate_id: 'attachment-candidate-1',
            finding_kind: 'limitation',
          }),
        ],
      })
    )
  })

  it('resumes the final document segment page and then completes the attachment page', async () => {
    const attachment = {
      id: 'attachment-candidate-1',
      candidate_key: 'attachment:1',
      source_kind: 'attachment',
      source_ref: 'email_attachment:1',
      partition_key: 'workspace',
      ordinal: null,
      metadata: { asset_id: 'asset-1', asset_version_id: 'version-1' },
    }
    const researchStore = store({
      listCandidates: vi.fn(async () => [attachment]),
    })
    const finalCursor = {
      asset_version_id: 'version-1',
      segment_index: 99,
      segment_id: 'segment-99',
    }
    const retrieveDocuments = vi
      .fn()
      .mockResolvedValueOnce({
        candidates: [],
        ready_attachment_ids: ['attachment-candidate-1'],
        waiting_asset_version_ids: [],
        blocked_attachment_ids: [],
        preparation_assets: [],
        next_segment_cursor: finalCursor,
        has_more_segments: true,
        checkpoint_reason: null,
      })
      .mockResolvedValueOnce({
        candidates: [],
        ready_attachment_ids: ['attachment-candidate-1'],
        waiting_asset_version_ids: [],
        blocked_attachment_ids: [],
        preparation_assets: [],
        next_segment_cursor: null,
        has_more_segments: false,
        checkpoint_reason: null,
      })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      kernel({ retrieveDocuments }) as any
    )
    const documentContext = context('document_retrieval', 'evidence_research.document_retrieval', {
      input: {
        ...baseInput,
        operation: 'evidence_research.document_retrieval',
        partition: {
          partition_key: 'workspace',
          source_account_id: null,
          selected_only: false,
        },
      },
      checkpointProgress: vi.fn(async () => ({
        progress_fingerprint: 'segment',
        consecutive_no_progress_slices: 0,
        circuit_breaker_open: false,
        requires_operation_decision: false,
      })),
    })

    const first = await executor.execute(documentContext)
    expect(first.status).toBe('waiting_for_background')
    const final = await executor.resume(
      documentContext,
      (first as Extract<typeof first, { status: 'waiting_for_background' }>).continuation
    )
    expect(final.status).toBe('completed')
    expect(retrieveDocuments).toHaveBeenLastCalledWith(
      expect.objectContaining({ segmentCursor: finalCursor })
    )
  })

  it('fails visibly when LLM synthesis exhausts its retries', async () => {
    const researchStore = store()
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      researchStore as any,
      kernel() as any,
      { synthesize: vi.fn(async () => Promise.reject(new Error('provider unavailable'))) }
    )
    const synthesisContext = context('answer_synthesis', 'evidence_research.answer_synthesis', {
      dependencyOutputs: {
        dossier_reduction: {
          interim: {
            counts: { candidates: 1, findings: 1 },
            findings: [
              {
                summary: 'A contract message was found.',
                source_refs: ['email_message:message-1'],
              },
            ],
            limitations: [],
          },
        },
      },
    })

    await expect(executor.execute(synthesisContext)).rejects.toThrow('provider unavailable')
    expect(researchStore.persistInterim).not.toHaveBeenCalled()
  })

  it('stops before new work when cancellation wins', async () => {
    const executionKernel = kernel()
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      {} as any,
      store() as any,
      executionKernel as any
    )
    const cancelled = context('candidate_discovery', 'evidence_research.candidate_discovery', {
      input: {
        ...baseInput,
        operation: 'evidence_research.candidate_discovery',
        partition: {
          partition_key: 'workspace',
          source_account_id: null,
          selected_only: false,
        },
      },
      isCancellationRequested: vi.fn(async () => true),
    })

    await expect(executor.execute(cancelled)).rejects.toMatchObject({ name: 'AbortError' })
    expect(executionKernel.discoverCandidates).not.toHaveBeenCalled()
  })

  // ProjectMem #1293: a run reads the requesting user's own mailboxes and nobody else's.
  describe('mailbox owner scope', () => {
    const ownedAccountId = '11111111-1111-4111-8111-111111111111'
    const foreignAccountId = '44444444-4444-4444-8444-444444444444'
    // Any database access at all fails the test: the refusal has to come before SQL.
    const noDatabase = new Proxy(
      {},
      {
        get() {
          throw new Error('the database must not be touched')
        },
      }
    )

    it('partitions only the mailboxes the kernel scoped to the requesting user', async () => {
      const scopeRequestToActorMailboxes = vi.fn(async ({ request }: any) => ({
        mailboxScope: {
          userId: 'user-1',
          outcome: 'scoped',
          readable: true,
          ownedSourceAccountIds: [ownedAccountId],
          sourceAccountIds: [ownedAccountId],
          droppedSourceAccountIds: [foreignAccountId],
        },
        limitation: '1 requested source account(s) are not an active mailbox of the acting user.',
        request: { ...request, source_account_ids: [ownedAccountId] },
      }))
      const researchStore = store()
      const expandChildren = vi.fn(async (children: any[]) => ({
        inserted_node_count: children.length,
      }))
      const executor = new EvidenceResearchWorkPlannerNodeExecutor(
        {} as any,
        researchStore as any,
        kernel({ scopeRequestToActorMailboxes }) as any
      )

      await executor.execute(
        context('source_partition', 'evidence_research.source_partition', {
          input: {
            ...baseInput,
            operation: 'evidence_research.source_partition',
            request: {
              ...baseInput.request,
              source_account_ids: [ownedAccountId, foreignAccountId],
            },
          },
          expandChildren,
        })
      )

      expect(scopeRequestToActorMailboxes).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 'tenant-1',
          actorUserId: 'user-1',
          request: expect.objectContaining({
            source_account_ids: [ownedAccountId, foreignAccountId],
          }),
        })
      )
      const partitions = (expandChildren.mock.calls[0][0] as any[]).map(
        (child) => child.input.partition
      )
      expect(new Set(partitions.map((partition) => partition.source_account_id))).toEqual(
        new Set([ownedAccountId])
      )
      const persisted = (researchStore.persistInterim.mock.calls as unknown as Array<[any]>).at(
        -1
      )?.[0]
      expect(persisted.limitation).toMatch(/not an active mailbox of the acting user/)
    })

    it.each(['no_active_mailbox', 'requested_mailboxes_not_owned'] as const)(
      'reads nothing and completes as insufficient, never as empty, for %s',
      async (outcome) => {
        const researchStore = store()
        const expandChildren = vi.fn()
        const discoverCandidates = vi.fn()
        const executor = new EvidenceResearchWorkPlannerNodeExecutor(
          {} as any,
          researchStore as any,
          kernel({
            discoverCandidates,
            scopeRequestToActorMailboxes: vi.fn(async ({ request }: any) => ({
              mailboxScope: {
                userId: 'user-1',
                outcome,
                readable: false,
                ownedSourceAccountIds: [],
                sourceAccountIds: [],
                droppedSourceAccountIds: outcome === 'no_active_mailbox' ? [] : [foreignAccountId],
              },
              limitation: 'No mail was read. This is not evidence that no such mail exists.',
              request,
            })),
          }) as any
        )

        const result = await executor.execute(
          context('source_partition', 'evidence_research.source_partition', { expandChildren })
        )

        expect(expandChildren).not.toHaveBeenCalled()
        expect(discoverCandidates).not.toHaveBeenCalled()
        expect(result.status).toBe('completed')
        expect(result.output).toMatchObject({
          partition_count: 0,
          stop_reason: 'mailbox_scope_insufficient',
          mailbox_scope: { outcome },
        })
        expect((result as { coverage?: Record<string, unknown> }).coverage).toMatchObject({
          status: 'insufficient',
          insufficient_reason: outcome,
        })
        expect(researchStore.persistInterim).toHaveBeenCalledWith(
          expect.objectContaining({
            coverageStatus: 'partial',
            limitation: expect.stringMatching(/not evidence that no such mail exists/),
          })
        )
      }
    )

    it('refuses a run without a requesting user before any SQL', async () => {
      const executor = new EvidenceResearchWorkPlannerNodeExecutor(
        noDatabase as any,
        store() as any,
        new KyselyEvidenceResearchExecutionKernel(noDatabase as any)
      )

      await expect(
        executor.execute(
          context('source_partition', 'evidence_research.source_partition', {
            requestedBy: null,
            expandChildren: vi.fn(),
          })
        )
      ).rejects.toBeInstanceOf(MailboxOwnerScopeError)
      await expect(
        executor.execute(
          context('candidate_discovery', 'evidence_research.candidate_discovery', {
            requestedBy: null,
            input: {
              ...baseInput,
              operation: 'evidence_research.candidate_discovery',
              partition: {
                partition_key: 'workspace',
                source_account_id: null,
                selected_only: false,
              },
            },
          })
        )
      ).rejects.toBeInstanceOf(MailboxOwnerScopeError)
    })

    it('passes the requesting user to every kernel mail read', async () => {
      const discoverCandidates = vi.fn(async () => ({
        candidates: [],
        next_cursor: null,
        has_more: false,
        checkpoint_reason: null,
      }))
      const executor = new EvidenceResearchWorkPlannerNodeExecutor(
        {} as any,
        store() as any,
        kernel({ discoverCandidates }) as any
      )

      await executor.execute(
        context('candidate_discovery', 'evidence_research.candidate_discovery', {
          input: {
            ...baseInput,
            operation: 'evidence_research.candidate_discovery',
            partition: {
              partition_key: 'workspace',
              source_account_id: null,
              selected_only: false,
            },
          },
        })
      )

      expect(discoverCandidates).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-1', actorUserId: 'user-1' })
      )
    })
  })
})

describe('chronological evaluation batch lifecycle', () => {
  const reportInput = { ...baseInput, operation: 'evidence_research.evidence_evaluation',
    request: { ...baseInput.request, report_format: 'chronological_activity' },
    partition: { partition_key: 'workspace', source_account_id: null, selected_only: false } }
  const mails = Array.from({ length: 50 }, (_, index) => ({ id: `mail-${index}`,
    candidate_key: `email:${String(index).padStart(3, '0')}`, source_kind: 'email_message' as const,
    source_ref: `email_message:mail-${index}`, partition_key: 'workspace', ordinal: index,
    metadata: { thread_id: `thread-${Math.floor(index / 2)}`, subject: 'Contract' } }))
  const completeBatch = {
    findings: mails.map((mail) => ({ candidate_id: mail.id, finding_key: `page:${mail.id}`,
      finding_kind: 'fact', source_refs: [mail.source_ref], summary_text: mail.id })),
    source_reads: mails.map((mail) => ({ candidate_id: mail.id, candidate_key: mail.candidate_key,
      source_ref: mail.source_ref, complete: true, unavailable_reason: null, next_source_cursor: null })),
  }

  it('evaluates fifty mails while the document producer is nonterminal, retaining every citation and sibling admission', async () => {
    const expandChildren = vi.fn(async (_children: any[]) => ({ inserted_node_count: 1 }))
    const producer = { allTerminal: false, terminalCount: 0, terminalNodeKeys: [], completedNodeKeys: [], presentNodeKeys: [] }
    const researchStore = store({ listCandidates: vi.fn(async () => mails),
      areWorkPlannerNodesTerminal: vi.fn(async () => producer) })
    const evaluateEvidence = vi.fn(async (input: any) => input.findings.flatMap((finding: any) => [finding, finding, finding]))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any,
      kernel({ evaluateCandidates: vi.fn(async () => completeBatch) }) as any,
      { evaluateEvidence } as any)
    const result = await executor.execute(context('evidence_evaluation', reportInput.operation, {
      input: { ...reportInput, fanout_budget_exhausted: true, fanout_budget_disclosure: 'Existing scope cap' },
      expandChildren, checkpoint: { after_candidate_key: 'email:zzz' }, checkpointProgress: vi.fn(),
    }))
    expect(producer.allTerminal).toBe(false)
    expect(evaluateEvidence).toHaveBeenCalledTimes(1)
    expect(evaluateEvidence.mock.calls[0]?.[0].findings).toHaveLength(50)
    expect(researchStore.areWorkPlannerNodesTerminal).not.toHaveBeenCalledWith(expect.objectContaining({
      nodeKeys: [partitionNodeKey('document_retrieval', 'workspace')],
    }))
    expect(researchStore.upsertFindings).toHaveBeenCalledTimes(1)
    expect(researchStore.upsertFindings.mock.calls[0]?.[0]).toMatchObject({
      sourceReads: mails.map((mail) => ({ candidateId: mail.id, sourceRef: mail.source_ref, complete: true })),
      evaluatedCandidates: mails.map((mail) => ({ id: mail.id, source_ref: mail.source_ref })),
    })
    expect(researchStore.upsertFindings.mock.calls[0]?.[0].findings).toHaveLength(150)
    expect(result.output.evidence_refs).toEqual(mails.map((mail) => mail.source_ref))
    expect(researchStore.persistInterim).toHaveBeenCalledTimes(1)
    expect(researchStore.listCandidates).toHaveBeenCalledWith(expect.objectContaining({ pendingSourceReads: true,
      afterCandidateKey: undefined, limit: 50, evaluationShard: 0, priorityTerms: ['contract'] }))
    expect(expandChildren).toHaveBeenCalledTimes(1)
    const sibling = expandChildren.mock.calls[0]?.[0][0]
    expect(sibling).toMatchObject({ node_type: 'evidence_evaluation', execution_pool: 'model', depends_on: [],
      input: { ...reportInput, evaluation_shard: 1 }, priority: 500, timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS })
    expect(result.status).toBe('waiting_for_background')
    expect(result.continuation?.safe_state).toMatchObject({ evaluation_shard: 0 })
  })

  it.each([null, 0, 17])('fills a resumed source batch across threads, stopping only at partial index %s', async (partialIndex) => {
    const actorId = '22222222-2222-4222-8222-222222222222'
    const threadedMails = mails.map((mail, index) => ({ ...mail, metadata: { thread_id: `thread-${index}` } }))
    const pinned = threadedMails[0]!
    const listCandidates = vi.fn(async (query: any) => query.sourceCandidateKey ? [pinned] : threadedMails)
    const researchStore = store({ listCandidates })
    const messageDetail = vi.fn(async ({ messageRef, continuationToken }: any) => ({
      message: { body_preview: `Page for ${messageRef}`, body_source: 'body_text',
        thread_ref: `email_thread:thread-${threadedMails.findIndex((mail) => mail.source_ref === messageRef)}` },
      continuation_token: partialIndex !== null && messageRef === threadedMails[partialIndex]!.source_ref ? 'next-page' : null,
    }))
    const actualKernel = new KyselyEvidenceResearchExecutionKernel({} as any, { messageDetail } as any)
    const evaluateEvidence = vi.fn(async (input: any) => input.findings)
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any, actualKernel, { evaluateEvidence } as any)
    const result = await executor.execute(context('evidence_evaluation', reportInput.operation, {
      input: { ...reportInput, evaluation_shard: 1 }, requestedBy: actorId,
      checkpoint: { source_cursor: 'resume-page', source_candidate_key: pinned.candidate_key },
    }))
    expect(new Date(result.continuation!.resume_at).getTime()).toBeLessThanOrEqual(Date.now())
    const readCount = partialIndex === null ? 50 : partialIndex + 1
    expect(messageDetail).toHaveBeenCalledTimes(readCount)
    expect(messageDetail.mock.calls[0]?.[0]).toMatchObject({ messageRef: pinned.source_ref, continuationToken: 'resume-page', tenantId: 'tenant-1', userId: actorId })
    expect(messageDetail.mock.calls.slice(1).every(([call]) => !call.continuationToken)).toBe(true)
    expect(listCandidates).toHaveBeenNthCalledWith(1, expect.objectContaining({ sourceCandidateKey: pinned.candidate_key, limit: 1 }))
    expect(listCandidates).toHaveBeenNthCalledWith(2, expect.objectContaining({ sourceCandidateKey: null, sourceCandidateId: null, pendingSourceReads: true, limit: 50, evaluationShard: 1 }))
    expect(evaluateEvidence).toHaveBeenCalledTimes(1)
    expect(evaluateEvidence.mock.calls[0]?.[0].findings).toHaveLength(readCount)
    const persisted = researchStore.upsertFindings.mock.calls[0]?.[0]
    expect(persisted.sourceReads).toHaveLength(readCount)
    expect(new Set(persisted.sourceReads.map((receipt: any) => receipt.candidateId)).size).toBe(readCount)
    expect(persisted.evaluatedCandidates).toHaveLength(partialIndex === null ? 50 : partialIndex)
    if (partialIndex !== null) {
      expect(result.continuation?.safe_state).toMatchObject({ source_cursor: 'next-page', source_candidate_key: threadedMails[partialIndex]!.candidate_key })
      expect(persisted.sourceReads.at(-1)).toMatchObject({ complete: false, checkpoint: { source_cursor: 'next-page', source_candidate_key: threadedMails[partialIndex]!.candidate_key } })
    } else {
      expect(result.continuation?.safe_state.source_cursor).toBeUndefined()
      expect(persisted.sourceReads.every((receipt: any) => receipt.complete)).toBe(true)
    }
  })

  it('keeps an empty chronological half resumable until its document producer is terminal', async () => {
    const researchStore = store()
    const evaluateEvidence = vi.fn(async () => [])
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any, kernel() as any, { evaluateEvidence } as any)
    const result = await executor.execute(context('evidence_evaluation', reportInput.operation, {
      input: { ...reportInput, evaluation_shard: 1 }, checkpoint: { after_candidate_key: 'email:zzz' },
    }))
    expect(result.status).toBe('waiting_for_background')
    expect(result.output).toMatchObject({ document_retrieval_pending: true })
    expect(result.continuation?.safe_state).toMatchObject({ evaluation_shard: 1, after_candidate_key: 'email:zzz' })
    expect(researchStore.areWorkPlannerNodesTerminal).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant-1', workPlannerRunId: 'planner-run-1', nodeKeys: [partitionNodeKey('document_retrieval', 'workspace')],
    }))
    expect(researchStore.upsertFindings).not.toHaveBeenCalled()
    expect(evaluateEvidence).not.toHaveBeenCalled()
  })
  it('rechecks terminal producer receipts and evaluates late lower-key documents before completion', async () => {
    const late = { ...mails[0]!, id: 'late-document', source_kind: 'document' as const,
      candidate_key: 'attachment:000-late', source_ref: 'asset:late-document' }
    const listCandidates = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([late]).mockResolvedValue([])
    const researchStore = store({ listCandidates, areWorkPlannerNodesTerminal: vi.fn(async ({ nodeKeys }: any) => ({
      allTerminal: true, completedNodeKeys: nodeKeys, presentNodeKeys: nodeKeys,
    })) })
    const evaluateEvidence = vi.fn(async (input: any) => input.findings)
    const evaluateCandidates = vi.fn(async ({ candidates }: any) => ({
      findings: candidates.map((row: any) => ({ candidate_id: row.id, finding_key: row.id, finding_kind: 'fact', source_refs: [row.source_ref], summary_text: 'Late document' })),
      source_reads: candidates.map((row: any) => ({ candidate_id: row.id, candidate_key: row.candidate_key, source_ref: row.source_ref,
        complete: true, unavailable_reason: null, next_source_cursor: null })),
    }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any,
      kernel({ evaluateCandidates }) as any, { evaluateEvidence } as any)
    const run = context('evidence_evaluation', reportInput.operation, {
      input: { ...reportInput, evaluation_shard: 1 }, checkpoint: { after_candidate_key: 'email:zzz' },
    })
    expect((await executor.execute(run)).status).toBe('waiting_for_background')
    expect(listCandidates).toHaveBeenNthCalledWith(2, expect.objectContaining({ pendingSourceReads: true, afterCandidateKey: undefined, evaluationShard: 1 }))
    expect(evaluateCandidates).toHaveBeenCalledWith(expect.objectContaining({ candidates: [late] }))
    expect(researchStore.upsertFindings).toHaveBeenCalledWith(expect.objectContaining({
      sourceReads: [expect.objectContaining({ candidateId: late.id, complete: true })],
    }))
    expect((await executor.execute(run)).status).toBe('completed')
  })
  it('preserves a terminal document failure as an explicit coverage gap after draining', async () => {
    const researchStore = store({ areWorkPlannerNodesTerminal: vi.fn(async ({ nodeKeys }: any) => ({
      allTerminal: true, completedNodeKeys: [], presentNodeKeys: nodeKeys,
    })) })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any,
      kernel({ evaluateCandidates: vi.fn(async () => ({ findings: [], source_reads: [] })) }) as any, { evaluateEvidence: vi.fn(async () => []) } as any)
    const result = await executor.execute(context('evidence_evaluation', reportInput.operation, {
      input: { ...reportInput, evaluation_shard: 1 },
    }))
    expect(result.status).toBe('completed')
    expect(result.output).toMatchObject({ partition_complete: false, document_retrieval_incomplete: true })
    expect(result.coverage).toMatchObject({ partition_complete: false, reason: 'document_retrieval_incomplete' })
    expect(researchStore.listCandidates).toHaveBeenCalledTimes(2)
  })

  it('commits no successful read or evaluation receipts when the batch model fails', async () => {
    const researchStore = store({ listCandidates: vi.fn(async () => mails) })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any,
      kernel({ evaluateCandidates: vi.fn(async () => completeBatch) }) as any,
      { evaluateEvidence: vi.fn(async () => { throw new Error('Incomplete model response') }) } as any)
    await expect(executor.execute(context('evidence_evaluation', reportInput.operation, {
      input: { ...reportInput, evaluation_shard: 1 },
    }))).rejects.toThrow('Incomplete model response')
    expect(researchStore.upsertFindings).not.toHaveBeenCalled()
  })

  it('pins a legacy partial source, waits for its sibling, then covers late lower keys and refused expansion', async () => {
    const late = { ...mails[0]!, candidate_key: 'email:000-late' }
    const listCandidates = vi.fn(async (query: any) => query.evaluationShard === 0 ? [] : [late])
    const areWorkPlannerNodesTerminal = vi.fn(async (_input: any) => ({ allTerminal: false, completedNodeKeys: [] as string[], presentNodeKeys: [] as string[] }))
    const researchStore = store({ listCandidates, areWorkPlannerNodesTerminal: vi.fn(async (input: any) =>
      input.nodeKeys[0]?.startsWith('document_retrieval_')
        ? { allTerminal: true, completedNodeKeys: input.nodeKeys, presentNodeKeys: input.nodeKeys }
        : areWorkPlannerNodesTerminal(input)) })
    const evaluation = { findings: completeBatch.findings.slice(0, 1), source_reads: completeBatch.source_reads.slice(0, 1) }
    const evaluateCandidates = vi.fn(async () => evaluation)
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any,
      kernel({ evaluateCandidates }) as any, { evaluateEvidence: vi.fn(async () => []) } as any)
    listCandidates.mockResolvedValueOnce([late])
    await executor.execute(context('evidence_evaluation', reportInput.operation, { input: reportInput,
      checkpoint: { source_cursor: 'page-2', after_candidate_key: 'email:000-predecessor',
        evaluation_pending_mail_candidate_ids: [late.id] } }))
    expect(listCandidates).toHaveBeenNthCalledWith(1, expect.objectContaining({ sourceCandidateId: late.id,
      afterCandidateKey: undefined, pendingSourceReads: false, limit: 1 }))
    expect(evaluateCandidates).toHaveBeenLastCalledWith(expect.objectContaining({ sourceCursor: 'page-2', candidates: [late] }))
    researchStore.upsertFindings.mockClear()
    const running = context('evidence_evaluation', reportInput.operation, { input: reportInput,
      checkpoint: { evaluation_shard: 0, after_candidate_key: 'email:zzz' } })
    expect((await executor.execute(running)).output).toMatchObject({ evaluation_parallel_pending: true })
    expect(researchStore.upsertFindings).not.toHaveBeenCalled()
    areWorkPlannerNodesTerminal.mockImplementationOnce(async ({ nodeKeys }: any) => ({ allTerminal: true, completedNodeKeys: nodeKeys, presentNodeKeys: nodeKeys }))
    expect((await executor.execute(running)).status).toBe('waiting_for_background')
    expect(researchStore.upsertFindings).toHaveBeenCalledWith(expect.objectContaining({ findings: [],
      sourceReads: [expect.objectContaining({ candidateId: late.id, complete: true })] }))
    expect(listCandidates).toHaveBeenLastCalledWith(expect.objectContaining({ evaluationShard: null,
      pendingSourceReads: true, afterCandidateKey: undefined }))
    areWorkPlannerNodesTerminal.mockResolvedValueOnce({ allTerminal: true, completedNodeKeys: [], presentNodeKeys: [] })
    evaluateCandidates.mockClear()
    listCandidates.mockClear()
    const failedSibling = await executor.execute(running)
    expect(failedSibling.status).toBe('completed')
    expect(failedSibling.output).toMatchObject({ partition_complete: false, evaluation_parallel_incomplete: true })
    expect(failedSibling.coverage).toMatchObject({ partition_complete: false })
    expect(evaluateCandidates).not.toHaveBeenCalled()
    expect(listCandidates).toHaveBeenCalledTimes(2)
    const expandChildren = vi.fn(async (children: any[]) => ({ inserted_node_count: 0,
      refused_node_keys: children.map((child) => child.node_key) }))
    await executor.execute(context('evidence_evaluation', reportInput.operation, { input: reportInput, expandChildren }))
    expect(listCandidates).toHaveBeenLastCalledWith(expect.objectContaining({ evaluationShard: null }))
    expandChildren.mockClear()
    areWorkPlannerNodesTerminal.mockImplementationOnce(async ({ nodeKeys }: any) => ({
      allTerminal: false, completedNodeKeys: [], presentNodeKeys: nodeKeys }))
    const recovered = await executor.execute(context('evidence_evaluation', reportInput.operation, {
      input: { ...reportInput, finish_now: true, fanout_budget_exhausted: true }, expandChildren }))
    expect(recovered.status).toBe('waiting_for_background')
    expect(expandChildren).not.toHaveBeenCalled()
    expect(listCandidates).toHaveBeenLastCalledWith(expect.objectContaining({ evaluationShard: 0 }))
    await executor.execute(context('evidence_evaluation', reportInput.operation, {
      input: { ...reportInput, finish_now: true }, expandChildren }))
    expect(expandChildren).not.toHaveBeenCalled()
    expect(listCandidates).toHaveBeenLastCalledWith(expect.objectContaining({ evaluationShard: null }))
  })
})

describe('chronological thread intake batches', () => {
  it('enumerates fifty threads per checkpoint, preserving unfinished work and resuming without repeated completed threads', async () => {
    const pending = Array.from({ length: 60 }, (_, index) => ({ id: `thread-candidate-${index}`,
      candidate_key: `email:${index}`, source_kind: 'email_message', source_ref: `email_message:${index}`,
      metadata: { thread_id: `thread-${index}` } }))
    const checkpointProgress = vi.fn()
    const completed = new Set<string>()
    let timedOut = false
    const markSourceReadState = vi.fn(async ({ candidateIds }: any) => {
      completed.add(candidateIds[0])
      pending.splice(pending.findIndex((candidate) => candidate.id === candidateIds[0]), 1)
    })
    const researchStore = store({ listUnexpandedThreads: vi.fn(async () => pending.slice(0, 50)), markSourceReadState })
    const expandThreadCandidates = vi.fn(async ({ candidate }: any) => {
      if (candidate.id === 'thread-candidate-52' && !timedOut) {
        timedOut = true
        return { candidates: [], checkpoint_reason: 'statement_timeout' }
      }
      return { candidates: [], checkpoint_reason: null }
    })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any,
      kernel({ expandThreadCandidates }) as any)
    const input = { ...baseInput, operation: 'evidence_research.attachment_discovery',
      request: { ...baseInput.request, report_format: 'chronological_activity' },
      partition: { partition_key: 'workspace', source_account_id: null, selected_only: false } }
    const run = () => executor.execute(context('attachment_discovery', input.operation, { input, checkpointProgress }))
    expect((await run()).output).toMatchObject({ enumerated_thread_count: 50 })
    expect(researchStore.persistInterim).toHaveBeenCalledTimes(1)
    expect(checkpointProgress).toHaveBeenCalledTimes(1)
    expect((await run()).output).toMatchObject({ enumerated_thread_count: 2, checkpoint_reason: 'statement_timeout' })
    expect(completed.has('thread-candidate-52')).toBe(false)
    expect((await run()).output).toMatchObject({ enumerated_thread_count: 8 })
    expect(completed.size).toBe(60)
    expect(expandThreadCandidates).toHaveBeenCalledTimes(61)
    expect(markSourceReadState).toHaveBeenCalledTimes(60)
    expect(researchStore.listUnexpandedThreads).toHaveBeenCalledTimes(3)
    expect(researchStore.persistInterim).toHaveBeenCalledTimes(3)
    expect(researchStore.listUnexpandedThreads).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant-1', partitionKey: 'workspace', priorityTerms: ['contract'],
    }))
  })
})


describe('scheduled reviewed research reports', () => {
  const reportContext = () => context('answer_synthesis', 'evidence_research.report_snapshot', {
    input: { ...baseInput, operation: 'evidence_research.report_snapshot', report_kind: 'closing', report_revision: 2 },
  })
  it('publishes a reviewed partial report with exact source counts without finalizing research or preparing a PDF', async () => {
    const researchStore = store({ prepareChronologicalReport: vi.fn(),
      listSynthesisFindings: vi.fn(async () => [{ source_refs_json: ['email_message:message-1'] }]) })
    const synthesize = vi.fn(async () => ({ answer: 'Teilbericht mit Quellen.', evidence_refs: ['email_message:message-1'], limitations: ['Noch offen.'] }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any,
      kernel() as any, { synthesize } as any)
    const result = await executor.execute(reportContext())
    expect(result.status).toBe('completed')
    expect(result.output).toMatchObject({ report_kind: 'closing', report_revision: 2,
      status: 'partial', coverage: { background_continues: true, source_review: {
        mails: { reviewed: 7, discovered: 10, pending: 2, unavailable: 1 }, total_scope_known: false } } })
    expect(synthesize).toHaveBeenCalledWith(expect.objectContaining({ interim: expect.objectContaining({ report_task: expect.objectContaining({ kind: 'closing', background_continues: true }) }) }))
    expect(researchStore.persistReviewedChatReport).toHaveBeenCalledOnce()
    expect(researchStore.finalizeProjection).not.toHaveBeenCalled()
    expect(researchStore.prepareChronologicalReport).not.toHaveBeenCalled()
  })
  it('does not repeat a paid reviewed snapshot after recovery or mutate its timestamp', async () => {
    const report = { schema: 'sara.evidence-research.final-pack.v2', report_kind: 'closing', report_revision: 2, report_at: '2026-10-27T08:00:00Z', answer: 'Vorhandener Bericht.' }
    const researchStore = store({ loadInterim: vi.fn(async () => ({ chat_report: report })) })
    const synthesize = vi.fn()
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any, kernel() as any, { synthesize } as any)
    expect((await executor.execute(reportContext())).output).toEqual(report)
    expect(synthesize).not.toHaveBeenCalled()
    expect(researchStore.persistReviewedChatReport).not.toHaveBeenCalled()
  })
  it('retains a reviewed result while an earlier delivery is pending and resumes without another model call', async () => {
    const report = { report_revision: 2, answer: 'Geprüfter Bericht.', coverage: {} }
    const researchStore = store({ persistReviewedChatReport: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true),
      loadReviewedNodeChatReport: vi.fn(async () => report) })
    const synthesize = vi.fn(async () => ({ answer: report.answer, evidence_refs: [], limitations: [] }))
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any, kernel() as any, { synthesize } as any)
    const first = await executor.execute(reportContext())
    expect(first.status).toBe('waiting_for_background')
    expect(first.output.reviewed_chat_report).toMatchObject(report)
    const resumed = await executor.execute({ ...reportContext(), continuation: { version: 'sara.workplanner.continuation.v1', token: 'report-publication', resume_at: new Date().toISOString() } } as any)
    expect(resumed.status).toBe('completed')
    expect(synthesize).toHaveBeenCalledOnce()
  })
  it('never persists an unreviewed or cancelled report and rejects a stale scope milestone', async () => {
    const researchStore = store()
    const synthesize = vi.fn(async () => { throw new Error('review rejected') })
    const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any, kernel() as any, { synthesize } as any)
    await expect(executor.execute(reportContext())).rejects.toThrow('review rejected')
    await expect(executor.execute({ ...reportContext(), input: { ...reportContext().input, scope_revision: 1 } })).rejects.toThrow('MILESTONE_INVALID')
    await expect(executor.execute({ ...reportContext(), isCancellationRequested: async () => true })).rejects.toThrow()
    expect(researchStore.persistReviewedChatReport).not.toHaveBeenCalled()
  })
})


it('scheduled reports disclose inaccessible refs and offer the model only currently readable evidence', async () => {
  const researchStore = store({ listSynthesisFindings: vi.fn(async () => [
    { source_refs_json: ['email_message:available'] }, { source_refs_json: ['email_message:missing'] },
  ]), resolveReadableReportSources: vi.fn(async () => ({ unavailable: ['email_message:missing'],
    sources: [{ ref: 'email_message:available', source_scope: {}, backing_state: 'prepared' },
      { ref: 'email_message:missing', backing_state: 'unavailable' }] })) })
  const synthesize = vi.fn(async () => ({ answer: 'Geprüfter Teilbericht.', evidence_refs: ['email_message:available'], limitations: [] }))
  const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any, kernel() as any, { synthesize } as any)
  const result = await executor.execute(context('answer_synthesis', 'evidence_research.report_snapshot', {
    input: { ...baseInput, operation: 'evidence_research.report_snapshot', report_kind: 'closing', report_revision: 2 },
  }))
  expect(synthesize).toHaveBeenCalledWith(expect.objectContaining({ interim: expect.objectContaining({
    allowed_source_refs: ['email_message:available'], limitations: expect.arrayContaining([
      expect.stringMatching(/^Mailquelle 2 ist derzeit nicht verfügbar oder nicht mehr freigegeben\./),
    ]),
  }) }))
  expect(result.output.coverage).toMatchObject({ report_unavailable_sources: ['email_message:missing'] })
})


it('scheduled reports after an origin final remain addenda across scope changes', async () => {
  const researchStore = store({ loadInterim: vi.fn(async () => ({ origin_answer_delivered: true,
    chat_report: { report_kind: 'closing', report_scope_revision: 0, report_revision: 2 } })) })
  const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any, kernel() as any,
    { synthesize: vi.fn(async () => ({ answer: 'Nachtrag mit ausgewiesenen Lücken.', evidence_refs: [], limitations: [] })) } as any)
  const result = await executor.execute(context('answer_synthesis', 'evidence_research.report_snapshot', {
    input: { ...baseInput, scope_revision: 1, operation: 'evidence_research.report_snapshot', report_kind: 'closing', report_revision: 5 },
  }))
  expect(result.output).toMatchObject({ report_kind: 'addendum', report_revision: 5, report_scope_revision: 1 })
})


it('scheduled reports from stopped research do not promise background reading or later addenda', async () => {
  const researchStore = store()
  const synthesize = vi.fn(async () => ({ answer: 'Teilbericht mit Quellenlücken.', evidence_refs: [], limitations: [] }))
  const executor = new EvidenceResearchWorkPlannerNodeExecutor({} as any, researchStore as any, kernel() as any, { synthesize } as any)
  const result = await executor.execute(context('answer_synthesis', 'evidence_research.report_snapshot', {
    input: { ...baseInput, operation: 'evidence_research.report_snapshot', report_kind: 'closing', report_revision: 2, report_background_continues: false },
  }))
  expect(result.output.coverage).toMatchObject({ background_continues: false })
  expect(synthesize).toHaveBeenCalledWith(expect.objectContaining({ interim: expect.objectContaining({
    report_task: expect.objectContaining({ background_continues: false, instructions: expect.stringContaining('do not promise') }),
  }) }))
})
