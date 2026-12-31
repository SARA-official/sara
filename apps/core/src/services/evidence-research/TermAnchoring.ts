import { normalizeEmailAddress } from '../retrieval/EmailRetrievalGatewayService'
import type { EvidenceResearchNormalizedRequest } from '../../workplanner/EvidenceResearchPlanBuilder'
import type { EvidenceResearchTermCardinality } from '../../workplanner/EvidenceResearchExecutionKernel'
import type { EvidenceResearchChildBinding } from '../../ai-employees/canonical/subprocess/contracts'

/**
 * Decides which planned terms every result must contain.
 *
 * A retrieval plan is written without sight of the corpus, so a broad personal
 * name and a precise brand arrive weighted equally. Measured on the live
 * workspace: `Bieger` matches 68,434 messages, `ORMAVO` 366. OR-ed with no
 * anchor, the 366 were 0.5% of the candidate set, sat in 2023 behind years of
 * recent correspondence, and a newest-first budget never reached them — so the
 * run concluded that no relationship existed at all.
 *
 * Code measures cardinality, which is a mechanical fact. The model chooses the
 * anchors, which is a semantic judgement (CHAT-009, CHAT-011).
 *
 * One anchor is refused deterministically: the workspace's own account holder.
 * Anchoring on the mailbox owner selects the entire mailbox, so it cannot narrow
 * anything by construction — arithmetic rather than a judgement about relevance.
 * Such a term remains fully searchable as an optional term; it is excluded from
 * anchoring, never from retrieval. Nothing here edits, ranks or invents a term.
 */

/** Typed participant entities are selectors, not mandatory body words. Account emails
 * select owned mailboxes and deliberately never enter this participant rule. */
export function evidenceResearchParticipantSelectors(request: EvidenceResearchNormalizedRequest): {
  selectors: Array<{ address: string; role: 'sender' | 'recipient' | 'participant' }>
  complete: boolean
} {
  const participants = (request.entities ?? []).filter(entity =>
    ['person', 'email'].includes(entity.kind) && entity.role !== 'document_subject')
  const selectors = participants.flatMap(entity => {
    // An address must be the explicit entity value; never guess a name/address association.
    const address = normalizeEmailAddress(entity.value)
    return address ? [{ address,
      role: entity.role === 'sender' || entity.role === 'recipient' ? entity.role : 'participant' as const }] : []
  })
  return { selectors, complete: participants.length > 0 && selectors.length === participants.length }
}

export function isEvidenceResearchParticipantTerm(term: string, request: EvidenceResearchNormalizedRequest): boolean {
  const address = normalizeEmailAddress(term)
  return address !== null && evidenceResearchParticipantSelectors(request).selectors
    .some(selector => selector.address === address)
}

/** Both reads count and name only the acting user's own mailboxes. */
export interface TermCardinalityPort {
  countTerms(input: {
    tenantId: string
    actorUserId: string
    request: EvidenceResearchNormalizedRequest
    terms: string[]
    deadline?: unknown
    signal: AbortSignal
  }): Promise<EvidenceResearchTermCardinality[]>
  workspaceIdentity?(input: {
    tenantId: string
    actorUserId: string
    signal: AbortSignal
  }): Promise<{ emails: string[]; displayNames: string[] }>
}

export interface TermAnchorPort {
  anchorTerms?(input: {
    tenantId: string
    actorUserId: string
    childBinding?: EvidenceResearchChildBinding
    researchRunId: string
    question: string
    request: EvidenceResearchNormalizedRequest
    cardinality: AnnotatedTermCardinality[]
    corpusSize: number
    signal: AbortSignal
  }): Promise<string[]>
}

export interface AnnotatedTermCardinality extends EvidenceResearchTermCardinality {
  /**
   * The term names the workspace's own account holder rather than a subject of
   * the question.
   */
  is_workspace_identity: boolean
}

/** The model supplies the subject vocabulary. Only complete measured zeros can stop
 * its mail search; a missing count is unknown, and explicit evidence/participants
 * retain their independent access path. This proves no document/attachment absence. */
export function evidenceResearchSubjectHasNoMailMatches(
  request: EvidenceResearchNormalizedRequest,
  measured: AnnotatedTermCardinality[]
): boolean {
  if ((request.selected_message_ids?.length ?? 0) > 0 ||
      (request.selected_candidate_refs?.length ?? 0) > 0 ||
      evidenceResearchParticipantSelectors(request).selectors.length > 0) return false
  const terms = [...new Set([...(request.should_any_terms ?? []), ...(request.must_all_terms ?? []),
    ...(request.entities ?? []).filter(entity => entity.kind !== 'account_email').map(entity => entity.value)])]
  const byTerm = new Map(measured.map(row => [row.term, row]))
  if (!terms.length || terms.some(term => !byTerm.has(term))) return false
  const subject = terms.map(term => byTerm.get(term)!).filter(row => !row.is_workspace_identity)
  return subject.length > 0 && subject.every(row => row.matches === 0)
}

/**
 * Identity tokens of the workspace, from its addresses and the names it signs
 * mail under.
 *
 * `erika.muster@workspace.example.invalid` yields `erika`, `muster`, and
 * `workspace`; the display name `Mag. Erika Muster` adds `mag`. Both inputs
 * come from the tenant at runtime. Account labels can carry provider names
 * unrelated to identity.
 */
export function workspaceIdentityTokens(
  accountEmails: string[],
  displayNames: string[]
): Set<string> {
  const tokens = new Set<string>()
  // Addresses alone are not enough: an `office@` mailbox never reveals the
  // person behind it. The names the owner signs mail under do.
  for (const source of [...accountEmails, ...displayNames]) {
    for (const token of source.toLowerCase().split(/[^a-z0-9]+/i)) {
      // Two-character fragments and bare TLDs match far too much to be identity.
      if (token.length > 2 && !['com', 'net', 'org', 'www'].includes(token)) tokens.add(token)
    }
  }
  return tokens
}

/**
 * Whether every word of a term names the workspace's own account holder.
 *
 * Searching a mailbox for its owner's name returns the mailbox: `Bieger` matched
 * 62.5% of this workspace, because the owner's name is in every signature and
 * every reply chain. A model told only the count could still reasonably anchor
 * on it as "the subject of the question", which would be exactly wrong — so the
 * relationship is stated rather than left to be inferred from a large number.
 */
export function isWorkspaceIdentityTerm(term: string, identityTokens: Set<string>): boolean {
  const words = term
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .filter((word) => word.length > 2)
  if (words.length === 0) return false
  return words.every((word) => identityTokens.has(word))
}

/**
 * What anchoring actually did, recorded so an unanchored run is a stated fact
 * rather than something inferred later from a 14x candidate explosion. Every
 * fallback below used to be silent; the 2026-08-02 canary ran unanchored and
 * nothing in the run said so or why.
 */
export interface EvidenceResearchAnchoringTelemetry {
  outcome:
    | 'anchored'
    | 'caller_supplied'
    | 'model_declined'
    | 'model_choice_filtered'
    | 'no_planned_terms'
    | 'cardinality_unavailable'
    | 'cardinality_incomplete'
    | 'synthesizer_unavailable'
    | 'resolver_error'
    | 'subject_terms_zero'
  measured: AnnotatedTermCardinality[]
  corpus_size: number | null
  /** Terms whose count timed out and was reported to the model as unknown. */
  unmeasured_term_count: number
  model_chosen: string[]
  /** Model choices dropped because they were unshown or name the owner. */
  filtered_out: string[]
  error: string | null
}

export interface EvidenceResearchAnchorResolution {
  anchors: string[]
  telemetry: EvidenceResearchAnchoringTelemetry
}

function anchorResolution(
  anchors: string[],
  telemetry: Partial<EvidenceResearchAnchoringTelemetry> &
    Pick<EvidenceResearchAnchoringTelemetry, 'outcome'>
): EvidenceResearchAnchorResolution {
  return {
    anchors,
    telemetry: {
      measured: [],
      corpus_size: null,
      unmeasured_term_count: 0,
      model_chosen: [],
      filtered_out: [],
      error: null,
      ...telemetry,
    },
  }
}

/** The request arrived with its own mandatory terms; anchoring never ran. */
export function callerSuppliedAnchorResolution(
  anchors: string[]
): EvidenceResearchAnchorResolution {
  return anchorResolution([...anchors], { outcome: 'caller_supplied' })
}

export async function resolveEvidenceResearchAnchors(input: {
  kernel: TermCardinalityPort
  synthesizer: TermAnchorPort
  tenantId: string
  actorUserId: string
  researchRunId: string
  planned: EvidenceResearchNormalizedRequest
  childBinding?: EvidenceResearchChildBinding
  signal: AbortSignal
}): Promise<EvidenceResearchAnchorResolution> {
  const fallback = input.planned.must_all_terms ?? []
  if (!input.synthesizer.anchorTerms) {
    return anchorResolution(fallback, { outcome: 'synthesizer_unavailable' })
  }

  // Anchoring improves a run; it is never a precondition for one. A failure to
  // measure or to reach the model leaves research exactly as it was.
  try {
    const terms = [
      ...new Set([
        ...(input.planned.should_any_terms ?? []),
        ...(input.planned.must_all_terms ?? []),
        ...(input.planned.entities ?? []).filter(entity => entity.kind !== 'account_email').map(entity => entity.value),
      ]),
    ]
    if (terms.length === 0) return anchorResolution(fallback, { outcome: 'no_planned_terms' })
    const cardinality = await input.kernel.countTerms({
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      request: input.planned,
      terms,
      signal: input.signal,
    })
    if (cardinality.length === 0) {
      return anchorResolution(fallback, { outcome: 'cardinality_unavailable' })
    }
    // Identity comes from the acting user's own mailboxes, not the request: account identities are
    // attached to a request only during partitioning, long after planning.
    const identity = input.kernel.workspaceIdentity
      ? await input.kernel.workspaceIdentity({
          tenantId: input.tenantId,
          actorUserId: input.actorUserId,
          signal: input.signal,
        })
      : { emails: input.planned.account_emails ?? [], displayNames: [] }
    const identityTokens = workspaceIdentityTokens(identity.emails, identity.displayNames)
    const annotated: AnnotatedTermCardinality[] = cardinality.map((entry) => ({
      ...entry,
      is_workspace_identity: isWorkspaceIdentityTerm(entry.term, identityTokens),
    }))
    // Unknown measurements cannot establish that an optional expansion is safe
    // to require. Preserve caller constraints and the full optional vocabulary.
    const unknownCount = annotated.filter(entry => entry.matches < 0).length
    if (unknownCount > 0 || cardinality.length !== terms.length) {
      return anchorResolution(fallback, { outcome: 'cardinality_incomplete', measured: annotated,
        corpus_size: null, unmeasured_term_count: unknownCount })
    }
    if (evidenceResearchSubjectHasNoMailMatches(input.planned, annotated)) {
      return anchorResolution([], { outcome: 'subject_terms_zero', measured: annotated })
    }
    // Anchoring on the mailbox owner selects the entire mailbox. That is
    // arithmetic, not a judgement about relevance, so the term is removed from
    // the anchor candidates outright rather than left as a trap the model has to
    // avoid. It stays fully searchable as an optional term: excluded from
    // anchoring, never excluded from retrieval.
    const anchorable = new Set(
      annotated.filter((entry) => !entry.is_workspace_identity &&
        !isEvidenceResearchParticipantTerm(entry.term, input.planned)).map((entry) => entry.term)
    )
    // The broadest measured term is the best available floor for "how much of
    // this workspace is in scope" without a second count. The owner's own name
    // is excluded: it measures the mailbox, not the question.
    const corpusSize = annotated.reduce(
      (max, entry) => (entry.is_workspace_identity ? max : Math.max(max, entry.matches)),
      0
    )
    const chosen = await input.synthesizer.anchorTerms({
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      ...(input.childBinding ? { childBinding: input.childBinding } : {}),
      researchRunId: input.researchRunId,
      question: input.planned.question ?? '',
      request: input.planned,
      cardinality: annotated,
      corpusSize,
      signal: input.signal,
    })
    // An anchor the model was never shown, or one that names the workspace
    // itself, would empty or fail to narrow the result set - producing exactly
    // the confident false negative this feature exists to prevent. Enforced here
    // so the guarantee holds for any synthesizer.
    const anchors = chosen.filter((term) => anchorable.has(term))
    return anchorResolution(anchors, {
      outcome:
        anchors.length > 0
          ? 'anchored'
          : chosen.length > 0
            ? 'model_choice_filtered'
            : 'model_declined',
      measured: annotated,
      corpus_size: corpusSize,
      unmeasured_term_count: annotated.filter((entry) => entry.matches < 0).length,
      model_chosen: chosen,
      filtered_out: chosen.filter((term) => !anchorable.has(term)),
    })
  } catch (error) {
    return anchorResolution(fallback, {
      outcome: 'resolver_error',
      error: String(error instanceof Error ? error.message : error).slice(0, 500),
    })
  }
}
