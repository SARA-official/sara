/**
 * Backend emissions → the parameter names the panes read.
 *
 * The panes' view models (`panes/conversation/view-models.ts`) read a set of camelCase parameter
 * names off `message_params`. The backend emits exactly **one** of them — `runId`, from
 * `capabilityHandoffSemanticFields` and `evidenceResearchHandoffSemanticFields`. Everything else a
 * card needs travels on a different part of the row: a column (`ai_context_enabled`), the
 * attachment projection, or the canonical runtime snapshot on `runtime_trace`.
 *
 * This module is that adaptation, and it is deliberately the only place it happens: the panes keep
 * one vocabulary, and when the backend later names a field the mapping is removed here rather than
 * hunted through components.
 *
 * Three rules hold throughout:
 *
 * - **The backend wins.** A parameter the backend already sent is never overwritten by a derived
 *   one; the derivation only fills a name the row left empty.
 * - **Nothing is invented.** A count is the length of a list the backend sent, never an estimate,
 *   and a status word is translated through a closed table into the frozen status vocabulary.
 * - **Absent stays absent.** Where the backend publishes nothing, the parameter is left out and the
 *   card renders smaller. See the GAPS section of the integration report.
 */

import { isStatusKey, type ApiErrorParam } from '@sara/contracts'

import type {
  ChatControlledWriteProposal,
  ChatReadCompactionDisclosure,
} from '@/lib/chat-queries'

import type {
  ChatMessageAtomicInjection,
  ChatMessageCoverage,
  ChatMessageReadCoverage,
} from '../model/read-model'

/** Schema discriminator of a controlled write proposal, as the tool broker stamps it. */
const WRITE_PROPOSAL_SCHEMA = 'sara.chat.controlled-write-proposal.v1'

/**
 * The proposal's risk band is the closest thing the backend has to a named consequence, and it is
 * a closed vocabulary, so it can address a catalogue key. `preview.warnings` is free text and is
 * deliberately not used here — a key must never be assembled from prose.
 */
export const WRITE_CONSEQUENCE_KEY: Readonly<Record<string, string>> = {
  mutation: 'chat.write.consequence.mutation',
  destructive: 'chat.write.consequence.destructive',
  external: 'chat.write.consequence.external',
}

/** Proposal statuses that mean the reader can no longer answer. */
const DECIDED_PROPOSAL_STATUSES: readonly string[] = [
  'confirmed',
  'executing',
  'succeeded',
  'failed',
  'ambiguous',
  'cancelled',
  'expired',
  'stale',
]

const AWAITING_CONFIRMATION = 'awaiting_confirmation'

/**
 * Canonical runtime state → the frozen status vocabulary (`STATUS_KEYS`).
 *
 * The two vocabularies are backend-owned on both sides, so this is a translation between named
 * values and not an inference. A state this table does not cover produces no status word at all.
 */
export const RUNTIME_STATE_STATUS_KEY: Readonly<Record<string, string>> = {
  active: 'running',
  waiting_for_provider: 'pending',
  waiting_for_background: 'pending',
  needs_input: 'needs_input',
  partial: 'completed_with_warnings',
  cancel_requested: 'running',
  cancelled: 'cancelled',
  completed: 'completed',
  failed: 'failed',
  timed_out: 'failed',
}

/** Attachment types that point at a run the conversation can show. */
const EVIDENCE_RESEARCH_ATTACHMENT_TYPE = 'evidence_research'
/** Source marker the evidence-research handoff writes instead of a displayable citation. */
const EVIDENCE_RESEARCH_SOURCE_KIND = 'evidence_research_run'
/** Source marker the capability handoff writes instead of a displayable citation. */
const RUN_ATTACHMENT_SOURCE_KIND = 'run_attachment'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readTrimmedString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function readArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** The canonical runtime snapshot the backend hangs off `runtime_trace`, or null. */
export function readCanonicalRuntime(row: unknown): Record<string, unknown> | null {
  const record = isRecord(row) ? row : {}
  const trace = isRecord(record.runtime_trace) ? record.runtime_trace : null
  if (!trace) return null
  return isRecord(trace.canonical_runtime) ? trace.canonical_runtime : null
}

/** The validated source-body compaction disclosure, projected to its five public contract fields. */
export function readCompactionDisclosure(row: unknown): ChatReadCompactionDisclosure | null {
  const canonical = readCanonicalRuntime(row)
  if (!canonical || !isRecord(canonical.read_compaction)) return null

  const candidate = canonical.read_compaction
  const generation = candidate.generation
  const readCount = candidate.read_count
  const sourceCount = candidate.source_count
  if (
    candidate.state !== 'compacted' ||
    candidate.originals_retained !== true ||
    typeof generation !== 'number' ||
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    typeof readCount !== 'number' ||
    !Number.isSafeInteger(readCount) ||
    readCount < 0 ||
    typeof sourceCount !== 'number' ||
    !Number.isSafeInteger(sourceCount) ||
    sourceCount < 0
  ) {
    return null
  }

  return {
    state: 'compacted',
    generation,
    read_count: readCount,
    source_count: sourceCount,
    originals_retained: true,
  }
}

/**
 * The controlled write proposal attached to a turn, or null.
 *
 * A proposal is recognised by its schema stamp, never by anything it says. Only the first one is
 * taken: the conversation answers one proposal per turn, and the card has one answer to give.
 */
export function readWriteProposal(row: unknown): ChatControlledWriteProposal | null {
  const canonical = readCanonicalRuntime(row)
  if (!canonical) return null

  for (const candidate of readArray(canonical.write_proposals)) {
    if (!isRecord(candidate)) continue
    if (candidate.schema !== WRITE_PROPOSAL_SCHEMA) continue
    if (!readTrimmedString(candidate.id)) continue
    return candidate as unknown as ChatControlledWriteProposal
  }

  return null
}

/** True once the proposal can no longer be answered from the conversation. */
export function isDecidedWriteProposal(proposal: ChatControlledWriteProposal): boolean {
  if (proposal.confirmed_at || proposal.cancelled_at) return true
  return DECIDED_PROPOSAL_STATUSES.indexOf(proposal.status) >= 0
}

/**
 * The evidence-research run a turn handed off to.
 *
 * Three emitters carry it and they are read in the order of how specific they are: the attachment
 * projection, the synthetic source marker the handoff writes, and finally the one semantic
 * parameter the backend publishes.
 */
export function readEvidenceResearchRunId(row: unknown): string | null {
  const record = isRecord(row) ? row : {}

  for (const attachment of readArray(record.attachments)) {
    if (!isRecord(attachment)) continue
    if (attachment.type !== EVIDENCE_RESEARCH_ATTACHMENT_TYPE) continue
    const refId = readTrimmedString(attachment.ref_id)
    if (refId) return refId
  }

  for (const source of readArray(record.sources)) {
    if (!isRecord(source)) continue
    if (source.kind !== EVIDENCE_RESEARCH_SOURCE_KIND) continue
    const runId = readTrimmedString(source.research_run_id)
    if (runId) return runId
  }

  const params = isRecord(record.message_params) ? record.message_params : {}
  if (record.semantic_type === 'evidence_research_handoff') {
    return readTrimmedString(params.runId)
  }

  return null
}

/** The run id of any kind of handoff, used to fill `runId` where the row left it empty. */
function readRunId(row: unknown): string | null {
  const record = isRecord(row) ? row : {}

  const evidenceRunId = readEvidenceResearchRunId(record)
  if (evidenceRunId) return evidenceRunId

  for (const attachment of readArray(record.attachments)) {
    if (!isRecord(attachment)) continue
    if (attachment.type !== 'run') continue
    const refId = readTrimmedString(attachment.ref_id)
    if (refId) return refId
  }

  for (const source of readArray(record.sources)) {
    if (!isRecord(source)) continue
    if (source.kind !== RUN_ATTACHMENT_SOURCE_KIND) continue
    const runId = readTrimmedString(source.run_id)
    if (runId) return runId
  }

  return readTrimmedString(record.agent_session_run_id)
}

/**
 * A source row the rail can actually show.
 *
 * The two handoff writers put a pointer where a citation goes — `{kind: 'run_attachment', run_id}`
 * and `{kind: 'evidence_research_run', research_run_id}`. Those carry no title, no URL and no
 * entity, so rendering them would produce a numbered row with nothing in it and a citation count
 * that overstates what the turn cited. They are dropped here, and the run they point at is read
 * back through `readEvidenceResearchRunId` instead. Nothing is decided from the text of a source.
 */
export function isDisplayableSource(raw: unknown): boolean {
  if (!isRecord(raw)) return false
  return Boolean(
    readTrimmedString(raw.title) ||
    readTrimmedString(raw.url) ||
    readTrimmedString(raw.entity_id) ||
    readTrimmedString(raw.description) ||
    readTrimmedString(raw.excerpt)
  )
}

/**
 * Coverage as the backend reported it for one turn, or null when the row carries no projection.
 *
 * An absent projection is not "complete": it is no statement at all, and the rail then says nothing
 * about coverage rather than claiming everything was found.
 */
export function readMessageCoverage(row: unknown): ChatMessageCoverage | null {
  const canonical = readCanonicalRuntime(row)
  if (!canonical) return null

  const gaps = readArray(canonical.coverage_gaps).flatMap((gap) => {
    const text = readTrimmedString(gap)
    return text ? [text] : []
  })
  const read = readCanonicalReadCoverage(canonical)

  const isPartial =
    canonical.partial === true || canonical.state === 'partial' || gaps.length > 0 || read !== null
  if (!isPartial) return { status: 'complete', detail: null, gaps: [], read: null }

  return { status: 'partial', detail: readTrimmedString(canonical.detail), gaps, read }
}

/**
 * The backend's counts for a turn's incomplete reads, or null.
 *
 * Read defensively and never repaired: a row missing any of the four counts, or one whose total is
 * below what it says it delivered, makes no usable claim, and inventing the missing number here
 * would be exactly the confident guess the disclosure exists to prevent.
 *
 * `incomplete_read_count > 0` is the single threshold, the same one the backend marks the turn
 * partial by. An omission of zero is NOT a reason to drop the row: the backend already decided the
 * read was incomplete, and a row it marks partial while this returns null is a turn whose rail says
 * "partial coverage" with no sentence saying why. The renderer drops the count from the wording
 * instead of dropping the disclosure.
 */
export function readCanonicalReadCoverage(
  canonical: Record<string, unknown>
): ChatMessageReadCoverage | null {
  const source = isRecord(canonical.read_coverage) ? canonical.read_coverage : null
  if (!source) return null

  const incompleteReadCount = readCount(source.incomplete_read_count)
  const returnedCount = readCount(source.returned_count)
  const examinedCount = readCount(source.examined_count)
  const omittedCount = readCount(source.omitted_count)
  if (
    incompleteReadCount === null ||
    returnedCount === null ||
    examinedCount === null ||
    omittedCount === null
  ) {
    return null
  }
  if (incompleteReadCount < 1 || examinedCount < returnedCount) return null

  return { incompleteReadCount, returnedCount, examinedCount, omittedCount }
}

/**
 * What the verified-facts injection did on this turn, as the backend reported it (AU5 C13-a).
 *
 * Never returns null. A failed, missing or unsupported projection is a STATE, not an absence: the
 * page has to be able to say "the step did not report" without that being mistaken for "the step
 * ran and left nothing out". The three dark states are therefore named here and rendered there.
 *
 * The reader is defensive in one direction only — it drops values it cannot trust and leaves the
 * field null — and it never repairs one. `continuation_ref` is read as a boolean by the backend
 * already; an opaque cursor is not something a user can act on.
 */
export function readMessageAtomicInjection(row: unknown): ChatMessageAtomicInjection {
  const canonical = readCanonicalRuntime(row)
  if (!canonical || !('atomic_injection' in canonical)) return NOT_LOADED_INJECTION

  const source = isRecord(canonical.atomic_injection) ? canonical.atomic_injection : null
  if (!source) return { ...NOT_LOADED_INJECTION, state: 'not_recorded' }

  const cellId = readTrimmedString(source.rollout_cell_id)
  /* A row that cannot even name the cell it decided makes no usable claim about the injection. */
  if (!cellId) return { ...NOT_LOADED_INJECTION, state: 'not_recorded' }

  const enabled = source.enabled === true
  return {
    state: enabled ? 'injected' : 'disabled',
    cellId,
    stage: readTrimmedString(source.rollout_stage),
    decisionRevision: readTrimmedString(source.rollout_decision_revision),
    fallbackReason: readTrimmedString(source.fallback_reason),
    includedUnitCount: readCount(source.included_unit_count),
    omittedItemCount: readCount(source.omitted_item_count),
    omittedUnitCount: readCount(source.omitted_unit_count),
    hasContinuation: source.has_continuation === true,
    promptBudgetCapChars: readCount(source.prompt_budget_cap_chars),
  }
}

const NOT_LOADED_INJECTION: ChatMessageAtomicInjection = {
  state: 'not_loaded',
  cellId: null,
  stage: null,
  decisionRevision: null,
  fallbackReason: null,
  includedUnitCount: null,
  omittedItemCount: null,
  omittedUnitCount: null,
  hasContinuation: false,
  promptBudgetCapChars: null,
}

function readCount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.floor(value)
}

/**
 * Fills the parameter names the panes read from wherever the backend actually put them.
 *
 * Returns a new record; the input is never mutated. Every derived name is written only when the
 * backend left it empty.
 */
export function normalizeMessageParams(
  row: unknown,
  params: Record<string, ApiErrorParam>
): Record<string, ApiErrorParam> {
  const record = isRecord(row) ? row : {}
  const next: Record<string, ApiErrorParam> = { ...params }

  /* Context participation is a column on the row, not a parameter. `toMessageActionsView` treats a
     missing value as "in context", which matches the column's own default. */
  if (typeof record.ai_context_enabled === 'boolean') {
    next.aiContextEnabled = record.ai_context_enabled
  }

  if (!readTrimmedString(next.runId)) {
    const runId = readRunId(record)
    if (runId) next.runId = runId
  }

  const canonical = readCanonicalRuntime(record)

  if (canonical && !readTrimmedString(next.statusKey)) {
    const state = readTrimmedString(canonical.state)
    const statusKey = state ? RUNTIME_STATE_STATUS_KEY[state] : undefined
    if (statusKey && isStatusKey(statusKey)) next.statusKey = statusKey
  }

  if (canonical && typeof next.gapCount !== 'number') {
    /* The length of the list the backend sent — never a guess about what else might be missing. */
    next.gapCount = readArray(canonical.coverage_gaps).length
  }

  if (typeof next.sourceCount !== 'number') {
    const displayable = readArray(record.sources).filter(isDisplayableSource)
    if (displayable.length > 0) next.sourceCount = displayable.length
  }

  const proposal = readWriteProposal(record)
  if (proposal) {
    if (!readTrimmedString(next.targetType)) next.targetType = proposal.target.resource_key
    if (!readTrimmedString(next.consequenceKey)) {
      const consequenceKey = WRITE_CONSEQUENCE_KEY[proposal.risk]
      if (consequenceKey) next.consequenceKey = consequenceKey
    }
    if (next.requiresConfirmation !== true) {
      next.requiresConfirmation = proposal.status === AWAITING_CONFIRMATION
    }
    if (next.isDecided !== true) next.isDecided = isDecidedWriteProposal(proposal)
  }

  return next
}
