import { describe, expect, it, vi } from 'vitest'

import { narrateEvidenceResearchStep, recordEvidenceResearchStep } from './ProgressNarration'

describe('evidence research step narration', () => {
  it('describes a finished search in terms a person can read', () => {
    expect(
      narrateEvidenceResearchStep({
        operation: 'evidence_research.candidate_discovery',
        nodeType: 'candidate_discovery',
        status: 'completed',
        output: {
          candidate_count: 84,
          partition_ref: 'evidence_research_partition:mailbox:95db3cea',
        },
      })?.label
    ).toBe('Searched a source: 84 candidates')
  })

  it('says plainly when expansion was stopped rather than finished', () => {
    const narration = narrateEvidenceResearchStep({
      operation: 'evidence_research.source_partition',
      nodeType: 'source_partition',
      status: 'completed',
      output: { stop_reason: 'recall_budget_exhausted', sealed_node_count: 7 },
      coverage: {
        budget_exhausted: true,
        budget_profile: 'background_exhaustive',
        limitation: 'Remaining leads were not examined.',
      },
    })

    expect(narration?.label).toBe('Stopped expanding and moved to the answer')
    expect(narration?.status).toBe('partial')
    // The reason is promoted to detail, not buried in the payload.
    expect(narration?.detail).toBe('Remaining leads were not examined.')
    expect(narration?.payload).toMatchObject({
      sealed_node_count: 7,
      budget_profile: 'background_exhaustive',
    })
  })

  it('states what the plan anchored on, in the feed itself', () => {
    // The 2026-08-02 canary ran unanchored and swept 14x the candidates of the
    // anchored baseline; nothing user-visible said so. The anchor is part of
    // what "planned" means, so it belongs in the sentence.
    const narration = narrateEvidenceResearchStep({
      operation: 'evidence_research.request_normalization',
      nodeType: 'request_normalization',
      status: 'completed',
      output: {
        anchoring: { anchors: ['Sample Firm'], outcome: 'anchored', unmeasured_term_count: 0 },
      },
    })
    expect(narration?.label).toBe(
      'Planned the research question — every result must mention Sample Firm'
    )
    expect(narration?.payload).toMatchObject({
      anchor_outcome: 'anchored',
      anchor_terms: ['Sample Firm'],
    })
  })

  it('states that a plan is unanchored, and why', () => {
    const declined = narrateEvidenceResearchStep({
      operation: 'evidence_research.request_normalization',
      nodeType: 'request_normalization',
      status: 'completed',
      output: { anchoring: { anchors: [], outcome: 'model_declined' } },
    })
    expect(declined?.label).toBe(
      'Planned the research question — searching broadly: no term singles out the subject'
    )

    const failed = narrateEvidenceResearchStep({
      operation: 'evidence_research.request_normalization',
      nodeType: 'request_normalization',
      status: 'completed',
      output: {
        anchoring: {
          anchors: [],
          outcome: 'resolver_error',
          error: 'index unavailable',
          unmeasured_term_count: 3,
        },
      },
    })
    expect(failed?.label).toBe(
      'Planned the research question — searching broadly: anchoring was unavailable'
    )
    expect(failed?.payload).toMatchObject({
      anchor_outcome: 'resolver_error',
      anchor_error: 'index unavailable',
      unmeasured_term_count: 3,
    })
  })

  it('states how many discovered leads are actually being followed', () => {
    const narration = narrateEvidenceResearchStep({
      operation: 'evidence_research.evidence_evaluation',
      nodeType: 'evidence_evaluation',
      status: 'completed',
      output: {
        finding_count: 11,
        frontier: {
          outcome: 'selected',
          offered: 10,
          pursued: ['office@sample-firm.invalid', 'erika.muster@sample-firm.invalid', '2023/266'],
          excluded_identity: ['Muster & Partner'],
        },
      },
    })
    expect(narration?.label).toBe('Evaluated evidence: 11 findings — following 3 of 10 leads')
    expect(narration?.payload).toMatchObject({
      lead_outcome: 'selected',
      leads_offered: 10,
      leads_pursued: ['office@sample-firm.invalid', 'erika.muster@sample-firm.invalid', '2023/266'],
      leads_excluded_identity: ['Muster & Partner'],
    })
  })

  it('states when no discovered lead was worth an unanchored search', () => {
    expect(
      narrateEvidenceResearchStep({
        operation: 'evidence_research.evidence_evaluation',
        nodeType: 'evidence_evaluation',
        status: 'completed',
        output: {
          finding_count: 4,
          frontier: { outcome: 'model_declined', offered: 6, pursued: [] },
        },
      })?.label
    ).toBe('Evaluated evidence: 4 findings — none of 6 leads would narrow the question')
  })

  it('narrates the frontier fan-out under its real operation name', () => {
    // The previous narration key (`evidence_frontier`) matched no operation,
    // so the fan-out that produced 95% of the 2026-08-02 canary's candidates
    // emitted no user-visible event.
    expect(
      narrateEvidenceResearchStep({
        operation: 'evidence_research.frontier_expansion',
        nodeType: 'source_partition',
        status: 'completed',
        output: { expanded_term_count: 3, total_term_count: 3 },
      })?.label
    ).toBe('Followed 3 leads found in the evidence')
  })

  it('narrates a plan without anchoring data exactly as before', () => {
    expect(
      narrateEvidenceResearchStep({
        operation: 'evidence_research.request_normalization',
        nodeType: 'request_normalization',
        status: 'completed',
        output: {},
      })?.label
    ).toBe('Planned the research question')
  })

  it('stays silent for every intermediate slice', () => {
    // workplanner_event reached 263 MB by recording every slice. Narrating only
    // finished steps is what keeps this feed readable.
    for (const status of ['waiting_for_background', 'running', 'failed', 'cancelled']) {
      expect(
        narrateEvidenceResearchStep({
          operation: 'evidence_research.candidate_discovery',
          nodeType: 'candidate_discovery',
          status,
          output: { candidate_count: 84 },
        })
      ).toBeNull()
    }
  })

  it('never leaks a raw identifier into the sentence', () => {
    const narration = narrateEvidenceResearchStep({
      operation: 'evidence_research.candidate_discovery',
      nodeType: 'candidate_discovery',
      status: 'completed',
      output: {
        candidate_count: 3,
        partition_ref:
          'evidence_research_partition:frontier:547b918ef0003766:mailbox:95db3cea-2570-4f68-9b31-664201260a23',
      },
    })

    expect(narration?.label).toBe('Searched a source: 3 candidates')
    expect(narration?.label).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/)
    // ...but the exact key remains available for the detail view.
    expect(narration?.payload.partition_ref).toContain('547b918ef0003766')
  })

  it('never propagates an event-sink failure to the step it describes', async () => {
    const throwingStore = {
      appendEvent: vi.fn(async () => {
        throw new Error('sink down')
      }),
    }
    await expect(
      recordEvidenceResearchStep(throwingStore, {
        tenantId: 'tenant-1',
        runId: 'run-1',
        nodeId: 'node-1',
        operation: 'evidence_research.answer_synthesis',
        nodeType: 'answer_synthesis',
        status: 'completed',
      })
    ).resolves.toBeUndefined()
    expect(throwingStore.appendEvent).toHaveBeenCalledTimes(1)
  })

  it('does not attempt an insert with no run to attach to', async () => {
    const store = { appendEvent: vi.fn(async () => undefined) }
    await recordEvidenceResearchStep(store, {
      tenantId: 'tenant-1',
      runId: '',
      nodeId: 'node-1',
      operation: 'evidence_research.answer_synthesis',
      nodeType: 'answer_synthesis',
      status: 'completed',
    })
    expect(store.appendEvent).not.toHaveBeenCalled()
  })

  it('forwards the stable node identity only for admitted material transitions', async () => {
    const store = { appendEvent: vi.fn(async () => undefined) }

    await recordEvidenceResearchStep(store, {
      tenantId: 'tenant-1',
      runId: 'research-run-1',
      nodeId: 'node-material-1',
      operation: 'evidence_research.document_retrieval',
      nodeType: 'document_retrieval',
      status: 'completed',
      output: { document_count: 3 },
    })
    await recordEvidenceResearchStep(store, {
      tenantId: 'tenant-1',
      runId: 'research-run-1',
      nodeId: 'node-incomplete-1',
      operation: 'evidence_research.document_retrieval',
      nodeType: 'document_retrieval',
      status: 'running',
    })
    await recordEvidenceResearchStep(store, {
      tenantId: 'tenant-1',
      runId: 'research-run-1',
      nodeId: 'node-unknown-1',
      operation: 'evidence_research.internal_checkpoint',
      nodeType: 'document_retrieval',
      status: 'completed',
    })

    expect(store.appendEvent).toHaveBeenCalledTimes(1)
    expect(store.appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: 'node-material-1',
        label: 'Read 3 documents',
        payload: expect.objectContaining({ node_id: 'node-material-1' }),
      })
    )
  })
})
