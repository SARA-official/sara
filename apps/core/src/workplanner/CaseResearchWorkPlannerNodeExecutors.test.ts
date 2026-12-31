import { describe, expect, it, vi } from 'vitest'

import {
  EvidenceDossierWorkPlannerNodeExecutor,
  EvidenceSynthesisWorkPlannerNodeExecutor,
  PreparedSourceChainWorkPlannerNodeExecutor,
} from './CaseResearchWorkPlannerNodeExecutors'
import type { WorkPlannerNodeExecutionContext } from './EmailRetrievalWorkPlannerNodeExecutor'

const sourceRef = 'email_message:11111111-1111-4111-8111-111111111111'
const snapshot = { source_ref: sourceRef, source_hash: 'hash-1', source_version: 'version-1' }
const attachmentRef = 'email_attachment:33333333-3333-4333-8333-333333333333'
const attachmentSnapshot = {
  source_ref: attachmentRef,
  source_hash: 'hash-2',
  source_version: 'version-1',
}
const trace = {
  schema: 'sara.prepared-source-chain.v1' as const,
  start_ref: sourceRef,
  root_ref: sourceRef,
  status: 'active' as const,
  completeness: 'complete' as const,
  policy: {
    raw_source_inspected: false,
    raw_headers_exposed: false as const,
    binary_accessed: false as const,
    no_ai_usage_respected: true as const,
  },
  materialization: { status: 'current' as const, schema_ready: true },
  source_snapshots: [snapshot],
  edges: [],
  visual_pages: [],
  coverage: {},
  limitations: [],
}

const requester = '99999999-9999-4999-8999-999999999999'

function context(
  nodeType: WorkPlannerNodeExecutionContext['nodeType'],
  input: Record<string, unknown>,
  dependencyOutputs: WorkPlannerNodeExecutionContext['dependencyOutputs'] = {}
): WorkPlannerNodeExecutionContext {
  return {
    tenantId: 'tenant-1',
    requestedBy: requester,
    runId: 'planner-run-1',
    nodeId: 'node-1',
    nodeKey: 'node-key',
    nodeType,
    input,
    dependencyOutputs,
    continuation: null,
    signal: new AbortController().signal,
    isCancellationRequested: vi.fn(async () => false),
  }
}

describe('case-research WorkPlanner executors', () => {
  it('claims only the exact case-research operations', () => {
    const sourceChain = new PreparedSourceChainWorkPlannerNodeExecutor({ trace: vi.fn() } as any)
    const synthesis = new EvidenceSynthesisWorkPlannerNodeExecutor()
    const dossier = new EvidenceDossierWorkPlannerNodeExecutor(
      {} as any,
      { create: vi.fn() } as any
    )

    expect(sourceChain.supports('prepared_lookup', { operation: 'source_chain_trace' })).toBe(true)
    expect(sourceChain.supports('prepared_lookup', { operation: 'another_prepared_lookup' })).toBe(
      false
    )
    expect(
      synthesis.supports('evidence_synthesize', { operation: 'evidence_claim_synthesis' })
    ).toBe(true)
    expect(dossier.supports('final_pack', { operation: 'evidence_dossier_persist' })).toBe(true)
    expect(dossier.supports('final_pack', { operation: 'toolbroker_brief_final_pack' })).toBe(false)
  })

  it('projects prepared source chains into a bounded, snapshot-backed node result', async () => {
    const service = { trace: vi.fn(async () => trace) }
    const executor = new PreparedSourceChainWorkPlannerNodeExecutor(service as any)

    const result = await executor.execute(
      context('prepared_lookup', {
        operation: 'source_chain_trace',
        start_ref: sourceRef,
        include: ['message'],
      })
    )

    expect(result.output).toMatchObject({
      trace: { start_ref: sourceRef, root_ref: sourceRef },
      source_snapshots: [snapshot],
      evidence_refs: [sourceRef],
    })
    expect(JSON.stringify(result.output)).not.toContain('raw_headers')
    // The run's requester is the acting user every traced email must belong to.
    expect(service.trace).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      userId: requester,
      startRef: sourceRef,
      include: ['message'],
    })
  })

  it('traces for no one when the run has no requester, so no email is read', async () => {
    const service = { trace: vi.fn(async () => trace) }
    const executor = new PreparedSourceChainWorkPlannerNodeExecutor(service as any)

    await executor.execute({
      ...context('prepared_lookup', { operation: 'source_chain_trace', start_ref: sourceRef }),
      requestedBy: null,
    })

    expect(service.trace).toHaveBeenCalledWith(expect.objectContaining({ userId: null }))
  })

  it('synthesizes claims only from declared trace dependencies', async () => {
    const executor = new EvidenceSynthesisWorkPlannerNodeExecutor()
    const result = await executor.execute(
      context(
        'evidence_synthesize',
        {
          operation: 'evidence_claim_synthesis',
          claims: [
            {
              claim_key: 'document_exists',
              claim_type: 'document_state',
              predicate: 'exists',
              statement: 'The document exists.',
              evidence_refs: [sourceRef],
            },
          ],
        },
        {
          trace_01: {
            trace: {
              start_ref: sourceRef,
              root_ref: sourceRef,
              status: 'active',
              completeness: 'complete',
              edges: [],
              visual_pages: [],
              limitations: [],
            },
            source_snapshots: [snapshot],
          },
        }
      )
    )

    expect((result.output.synthesis as any).claims[0]).toMatchObject({ status: 'supported' })
  })

  it('persists a snapshot-backed dossier as the final pack', async () => {
    const create = vi.fn(async () => ({
      id: 'dossier-1',
      dossier_ref: 'evidence_dossier:22222222-2222-4222-8222-222222222222',
      status: 'completed',
      created: true,
    }))
    const executor = new EvidenceDossierWorkPlannerNodeExecutor({} as any, { create } as any)
    const result = await executor.execute(
      context(
        'final_pack',
        {
          operation: 'evidence_dossier_persist',
          goal: 'Verify the document.',
          case_type: 'forensic_evidence',
          files: [
            {
              file_key: 'primary_attachment',
              source_ref: attachmentRef,
              display_name: 'Primary attachment',
              relevance: 'primary',
              evidence_refs: [attachmentRef],
            },
          ],
          people: [
            {
              person_key: 'subject',
              source_ref: sourceRef,
              display_name: 'Research subject',
              relevance: 'primary',
              evidence_refs: [sourceRef],
            },
          ],
          false_positives: [
            {
              candidate_ref: attachmentRef,
              reason_code: 'wrong_context',
              explanation: 'The candidate is related but does not support the claim.',
              evidence_refs: [attachmentRef],
            },
          ],
        },
        {
          trace_01: {
            trace: {
              start_ref: sourceRef,
              root_ref: sourceRef,
              status: 'active',
              completeness: 'complete',
              edges: [
                {
                  from_ref: sourceRef,
                  to_ref: attachmentRef,
                  edge_type: 'email_message_to_attachment',
                  resolution_method: 'canonical_foreign_key',
                  confidence_kind: 'deterministic',
                  status: 'active',
                },
              ],
              visual_pages: [],
              limitations: [],
            },
            source_snapshots: [snapshot, attachmentSnapshot],
          },
          synthesize_claims: {
            synthesis: {
              schema: 'sara.evidence-synthesis.v1',
              claims: [
                {
                  claim_key: 'document_exists',
                  claim_type: 'document_state',
                  predicate: 'exists',
                  statement: 'The document exists.',
                  status: 'supported',
                  evidence_refs: [sourceRef],
                  contradiction_refs: [],
                  independent_confirmation_refs: [],
                  visual_page_refs: [],
                  coverage: {
                    requested_evidence_count: 1,
                    resolved_evidence_count: 1,
                    source_chain_completeness: ['complete'],
                  },
                  limitations: [],
                },
              ],
              coverage: {
                trace_count: 1,
                complete_trace_count: 1,
                partial_trace_count: 0,
                available_visual_page_count: 0,
              },
              limitations: [],
            },
          },
        }
      )
    )

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: 'tenant-1',
        requested_by: requester,
        source_snapshots: [snapshot, attachmentSnapshot],
        status: 'completed',
        files: expect.arrayContaining([
          expect.objectContaining({
            file_key: 'primary_attachment',
            source_ref: attachmentRef,
            relevance: 'primary',
          }),
        ]),
        people: [
          expect.objectContaining({
            person_key: 'subject',
            source_ref: sourceRef,
          }),
        ],
        false_positives: [
          expect.objectContaining({
            candidate_ref: attachmentRef,
            exclusion_reason: 'The candidate is related but does not support the claim.',
          }),
        ],
        chains: [
          expect.objectContaining({
            steps: [
              {
                operation: 'email_message_to_attachment',
                source_ref: attachmentRef,
              },
            ],
          }),
        ],
      })
    )
    expect(result.output).toMatchObject({
      dossier_ref: 'evidence_dossier:22222222-2222-4222-8222-222222222222',
    })
  })
})
