/**
 * Turns one finished Evidence Research step into a line a person can read.
 *
 * Runs of this kind previously exposed a single static sentence for their whole
 * life, so a 27-minute operation was indistinguishable from a hung one. The
 * opposite failure is just as bad: `workplanner_event` reached 263 MB by
 * recording every dispatch, lease and checkpoint slice, which is noise nobody
 * reads. Narration is therefore emitted only when a step actually *finishes* —
 * tens of events per run, not tens of thousands.
 *
 * The label stays semantic; identifiers, counts and raw keys go in the payload
 * for the expandable detail view. Nothing here decides what to search or what
 * evidence means.
 */

export interface EvidenceResearchStepNarration {
  eventType: string
  progressKey: string
  label: string
  status: string
  detail: string | null
  payload: Record<string, unknown>
}

function count(value: unknown): number | null {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/**
 * Renders a partition key as something a reader can place, without leaking a
 * bare UUID into the label. The full key stays in the payload.
 */
function describePartition(partitionKey: string | null): string | null {
  if (!partitionKey) return null
  if (partitionKey.startsWith('frontier:')) {
    const mailbox = partitionKey.includes(':mailbox:') ? ' in a mailbox' : ''
    return `a follow-up lead${mailbox}`
  }
  if (partitionKey.startsWith('mailbox:')) return 'a mailbox'
  return null
}

/**
 * States whether the plan anchored and on what, in the step feed itself. The
 * 2026-08-02 canary ran unanchored, swept 14x the candidates of the anchored
 * baseline, and nothing user-visible said so; the regression was inferred days
 * later from the candidate count. Terms are shown because they are the user's
 * own workspace vocabulary rendered into the user's own conversation.
 */
function describeAnchoring(output: Record<string, unknown>): string {
  const anchoring = output.anchoring as Record<string, unknown> | undefined
  if (!anchoring || typeof anchoring !== 'object') return ''
  const anchors = Array.isArray(anchoring.anchors)
    ? anchoring.anchors.filter((term): term is string => typeof term === 'string')
    : []
  if (anchors.length > 0) {
    return ` — every result must mention ${anchors.slice(0, 4).join(', ')}`
  }
  const outcome = text(anchoring.outcome)
  if (outcome === 'model_declined') return ' — searching broadly: no term singles out the subject'
  if (
    outcome === 'model_choice_filtered' ||
    outcome === 'cardinality_unavailable' ||
    outcome === 'resolver_error'
  ) {
    return ' — searching broadly: anchoring was unavailable'
  }
  return ''
}

/**
 * States what happened to discovered leads, in the step feed itself. Each
 * pursued lead becomes its own unanchored search, so "10 leads discovered,
 * 3 pursued" is the difference between following the evidence and re-reading
 * the workspace — the 2026-08-02 canary pursued all 10 and 95% of its
 * candidates came from that fan-out, invisibly.
 */
function describeLeadSelection(output: Record<string, unknown>): string {
  const frontier = output.frontier as Record<string, unknown> | undefined
  if (!frontier || typeof frontier !== 'object') return ''
  const offered = count(frontier.offered)
  if (offered === null || offered === 0) return ''
  const pursued = Array.isArray(frontier.pursued) ? frontier.pursued.length : 0
  if (pursued > 0) return ` — following ${pursued} of ${offered} leads`
  const outcome = text(frontier.outcome)
  if (outcome === 'model_declined') return ` — none of ${offered} leads would narrow the question`
  if (outcome === 'all_leads_excluded') {
    return ` — all ${offered} leads named this workspace itself`
  }
  return ` — following none of ${offered} leads`
}

/** The full lead-selection facts for the expandable detail view. */
function leadSelectionPayload(output: Record<string, unknown>): Record<string, unknown> {
  const frontier = output.frontier as Record<string, unknown> | undefined
  if (!frontier || typeof frontier !== 'object') return {}
  const offered = count(frontier.offered)
  if (offered === null || offered === 0) return {}
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  const pursued = strings(frontier.pursued)
  const excluded = strings(frontier.excluded_identity)
  const outcome = text(frontier.outcome)
  return {
    ...(outcome ? { lead_outcome: outcome } : {}),
    leads_offered: offered,
    ...(pursued.length > 0 ? { leads_pursued: pursued } : {}),
    ...(excluded.length > 0 ? { leads_excluded_identity: excluded } : {}),
    ...(text(frontier.error) ? { lead_error: text(frontier.error) } : {}),
  }
}

/** The full anchoring facts for the expandable detail view. */
function anchoringPayload(output: Record<string, unknown>): Record<string, unknown> {
  const anchoring = output.anchoring as Record<string, unknown> | undefined
  if (!anchoring || typeof anchoring !== 'object') return {}
  const anchors = Array.isArray(anchoring.anchors)
    ? anchoring.anchors.filter((term): term is string => typeof term === 'string')
    : []
  const outcome = text(anchoring.outcome)
  const unmeasured = count(anchoring.unmeasured_term_count)
  return {
    ...(outcome ? { anchor_outcome: outcome } : {}),
    ...(anchors.length > 0 ? { anchor_terms: anchors } : {}),
    ...(unmeasured !== null && unmeasured > 0 ? { unmeasured_term_count: unmeasured } : {}),
    ...(text(anchoring.error) ? { anchor_error: text(anchoring.error) } : {}),
  }
}

const OPERATION_NARRATION: Record<
  string,
  (output: Record<string, unknown>, coverage: Record<string, unknown>) => string
> = {
  request_normalization: (output) => `Planned the research question${describeAnchoring(output)}`,
  source_partition: (output) => {
    const sources = count(output.partition_count)
    return text(output.stop_reason) === 'recall_budget_exhausted'
      ? 'Stopped expanding and moved to the answer'
      : `Completed coverage across ${sources ?? 0} sources`
  },
  candidate_discovery: (output) => {
    const found = count(output.candidate_count)
    const where = describePartition(text(output.partition_ref))
    return `Searched ${where ?? 'a source'}: ${found ?? 0} candidates`
  },
  document_candidate_discovery: (output) =>
    `Searched documents: ${count(output.candidate_count) ?? 0} candidates`,
  participant_verification: (output) =>
    `Verified ${count(output.participant_count) ?? 0} participants`,
  attachment_discovery: (output) => `Checked ${count(output.attachment_count) ?? 0} attachments`,
  document_retrieval: (output) => `Read ${count(output.document_count) ?? 0} documents`,
  evidence_evaluation: (output) =>
    `Evaluated evidence: ${count(output.finding_count) ?? 0} findings${describeLeadSelection(output)}`,
  // The operation is `evidence_research.frontier_expansion`; the previous key
  // (`evidence_frontier`) matched nothing, so the fan-out that can dominate a
  // run's candidate volume produced no user-visible event at all.
  frontier_expansion: (output) =>
    `Followed ${count(output.total_term_count) ?? 0} leads found in the evidence`,
  dossier_reduction: () => 'Reduced the evidence into claims',
  answer_synthesis: () => 'Composed the answer',
  final_pack: (_output, coverage) =>
    coverage.budget_exhausted === true
      ? 'Assembled the dossier from the evidence gathered so far'
      : 'Assembled the dossier',
  chat_delivery: () => 'Delivered the result to the conversation',
}

/**
 * Narrates a finished step and records it, never propagating a failure.
 *
 * Narration describes work that already succeeded. A broken or absent event
 * sink must cost the user the record, not the result — including a synchronous
 * throw, which a promise `.catch` would miss.
 */
export async function recordEvidenceResearchStep(
  store: { appendEvent(input: Record<string, unknown>): Promise<void> },
  input: {
    tenantId: string
    runId: string
    nodeId: string
    operation: string
    nodeType: string
    status: string
    output?: Record<string, unknown> | null
    coverage?: Record<string, unknown> | null
  }
): Promise<void> {
  // Without a run to attach to there is nothing to narrate, and attempting the
  // insert would fail on every node and be silently swallowed below.
  if (!input.tenantId.trim() || !input.runId.trim()) return
  try {
    const narration = narrateEvidenceResearchStep(input)
    if (!narration) return
    await store.appendEvent({
      tenantId: input.tenantId,
      runId: input.runId,
      nodeId: input.nodeId,
      ...narration,
    })
  } catch {
    // Intentionally swallowed.
  }
}

export function narrateEvidenceResearchStep(input: {
  nodeId?: string
  operation: string
  nodeType: string
  status: string
  output?: Record<string, unknown> | null
  coverage?: Record<string, unknown> | null
}): EvidenceResearchStepNarration | null {
  // Only finished steps. Every intermediate slice would reproduce the event
  // volume that made the WorkPlanner event log unreadable.
  if (input.status !== 'completed') return null

  const operation = input.operation.replace(/^evidence_research\./, '')
  const output = input.output ?? {}
  const coverage = input.coverage ?? {}
  const render = OPERATION_NARRATION[operation]
  if (!render) return null

  const stopReason = text(output.stop_reason)
  const limitation = text(coverage.limitation)

  return {
    eventType: `evidence_research.${operation}`,
    progressKey: operation,
    label: render(output, coverage).slice(0, 200),
    status: stopReason ? 'partial' : 'completed',
    // The reason a step stopped short is the part a reader most needs; it is
    // surfaced rather than buried in the payload.
    detail: limitation ? limitation.slice(0, 500) : null,
    payload: {
      node_type: input.nodeType,
      ...(text(input.nodeId) ? { node_id: text(input.nodeId) } : {}),
      ...anchoringPayload(output),
      ...leadSelectionPayload(output),
      ...(stopReason ? { stop_reason: stopReason } : {}),
      ...(text(output.partition_ref) ? { partition_ref: text(output.partition_ref) } : {}),
      ...(count(output.candidate_count) !== null
        ? { candidate_count: count(output.candidate_count) }
        : {}),
      ...(count(output.finding_count) !== null
        ? { finding_count: count(output.finding_count) }
        : {}),
      ...(count(output.sealed_node_count) !== null
        ? { sealed_node_count: count(output.sealed_node_count) }
        : {}),
      ...(count(output.run_candidate_count) !== null
        ? { run_candidate_count: count(output.run_candidate_count) }
        : {}),
      ...(text(coverage.budget_profile) ? { budget_profile: text(coverage.budget_profile) } : {}),
    },
  }
}
