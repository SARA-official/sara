/**
 * Presentational view models for the conversation pane (6C.4).
 *
 * Every derivation here reads a contract field. Nothing inspects message content, a visible label,
 * or an internal agent-run structure to decide what something is: result entities arrive as backend
 * source projections, and the write proposal, run card and router notice read backend-owned
 * `message_params`. When the backend has not yet named a field the surface renders less, never a
 * guess.
 *
 * Values that come out of these models split into two kinds, and the split is deliberate:
 * a `*Key` field is a catalogue key and is translated; a bare string is stored content — a title, a
 * target identity, a quotation — and is rendered exactly as stored, in its own language (6C.5).
 */

import { CHAT_TOOL_DISPLAY_KEY_BY_NAME, DISPLAY_KEYS, isInternalChatSourceProvider, chatSourceProviderDisplayName, normalizeLegacyToolName, type ApiErrorParam, type ChatToolDisplayKey, type DisplayKey } from '@sara/contracts'

import type { EvidenceResearchRunDetail } from '@/lib/chat-queries'

import type { ChatMessageView, ChatSourceView } from '../../model/read-model'
import type { ChatToolSourceProvenance } from '../../model/runtime-event'

/* -------------------------------------------------------------------------------------------- */
/* Parameter readers                                                                              */
/* -------------------------------------------------------------------------------------------- */

function readParamText(params: Record<string, ApiErrorParam>, name: string): string | null {
  const value = params[name]
  return typeof value === 'string' && value.trim() ? value : null
}

function readParamCount(params: Record<string, ApiErrorParam>, name: string): number | null {
  const value = params[name]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function readParamFlag(params: Record<string, ApiErrorParam>, name: string): boolean {
  return params[name] === true
}

/* The ICU narrowing this file used to carry lives in `model/translation-values.ts` — one helper for
   the conversation's renderers and the state notice alike. */

/* -------------------------------------------------------------------------------------------- */
/* Work timeline                                                                                  */
/* -------------------------------------------------------------------------------------------- */

/**
 * The closed label vocabulary of a work step's detail rows. The canon fixes both the words and
 * their order (`guidelines/type-detail-rows.html`), so a run cannot invent a row label and the
 * 66px label column never has to grow.
 */
export const WORK_STEP_DETAIL_LABELS = [
  'scope',
  'terms',
  'ignored',
  'kept',
  'files',
  'dropped',
  'rule',
  'complete',
  'breaks',
] as const

export type WorkStepDetailLabel = (typeof WORK_STEP_DETAIL_LABELS)[number]

/** Catalogue key per label. The label is chrome and is translated; its value never is. */
export const WORK_STEP_DETAIL_LABEL_KEY: Readonly<Record<WorkStepDetailLabel, string>> = {
  scope: 'timeline.detail.scope',
  terms: 'timeline.detail.terms',
  ignored: 'timeline.detail.ignored',
  kept: 'timeline.detail.kept',
  files: 'timeline.detail.files',
  dropped: 'timeline.detail.dropped',
  rule: 'timeline.detail.rule',
  complete: 'timeline.detail.complete',
  breaks: 'timeline.detail.breaks',
}

export interface WorkStepDetailRow {
  label: WorkStepDetailLabel
  labelKey: string
  /** Stored run detail. Rendered verbatim — it is content, not chrome. */
  value: string
}

/**
 * Picks the detail rows a runtime event carries, in the canon's fixed order.
 *
 * Only textual parameters are taken: a numeric parameter would need locale formatting, and a run
 * detail row is verbatim content, so the two cannot be mixed. A parameter outside the vocabulary is
 * dropped rather than rendered under an invented label.
 */
export function workStepDetailRows(params: Record<string, ApiErrorParam>): WorkStepDetailRow[] {
  return WORK_STEP_DETAIL_LABELS.flatMap((label) => {
    const value = readParamText(params, label)
    if (!value) return []
    return [{ label, labelKey: WORK_STEP_DETAIL_LABEL_KEY[label], value }]
  })
}

/** Whether a runtime identifier names a key in the frozen display catalogue. */
function toDisplayKey(value: string | null): DisplayKey | null {
  if (!value) return null
  return DISPLAY_KEYS.find((key) => key === value) ?? null
}

export function chatToolDisplayKey(toolName: string | null): ChatToolDisplayKey | null {
  if (!toolName) return null
  const name = normalizeLegacyToolName(toolName)
  return Object.hasOwn(CHAT_TOOL_DISPLAY_KEY_BY_NAME, name)
    ? CHAT_TOOL_DISPLAY_KEY_BY_NAME[name as keyof typeof CHAT_TOOL_DISPLAY_KEY_BY_NAME]
    : null
}

/** A step's owner-facing activity. Provenance and machine identifiers remain debug data.
 * Native workspace sources use their readable activity or typed display key. External bound
 * providers retain their identity instead of trusting conflicting model-authored provider prose.
 * Unknown tools/progress keys use neutral activity copy, never their raw internal name.
 */
export interface WorkStepHeadline {
  /** Catalogue key for the step's name. Translated when set. */
  displayKey: DisplayKey | `chat.workspaceRead.${string}` | 'chat.timeline.working' | null
  /** Model-authored readable activity, retained in its original language. */
  identifier: string | null
  /** Verified, known public provider name; internal/provider identifiers stay in debug. */
  sourceName?: string | null
  /** Catalogue key for the frozen status word. Null when the status is outside the vocabulary. */
  statusTranslationKey: string | null
  /** Catalogue key for the failure reason, `errors.<code>`. Null unless the step errored. */
  reasonKey: string | null
  /** Backend-owned. Only meaningful beside a `reasonKey`. */
  retryable: boolean
  /** Typed material Tool Broker failure; rendered as one localized human-readable line. */
  materialToolFailure: {
    capabilityId: string
    errorClass: string
    durationMs: number | null
    recoveryAction: MaterialToolRecoveryAction
    fallbackCapabilityId: string | null
  } | null
}

type MaterialToolRecoveryAction =
  | 'fallback_succeeded'
  | 'fallback_attempted'
  | 'no_fallback_recorded'

function readMaterialToolRecoveryAction(
  params: Record<string, ApiErrorParam>
): MaterialToolRecoveryAction | null {
  const value = readParamText(params, 'recovery_action')

  switch (value) {
    case 'fallback_succeeded':
    case 'fallback_attempted':
    case 'no_fallback_recorded':
      return value
    default:
      return null
  }
}

/** The fields a headline is derived from. A structural type, so a fixture can stand in for a run. */
export interface WorkStepHeadlineInput {
  statusMessage?: string | null
  statusTranslationKey: string | null
  errorMessageKey: string | null
  retryable: boolean
  toolName: string | null
  progressKey: string | null
  params: Record<string, ApiErrorParam>
  source?: ChatToolSourceProvenance | null
}

export function workStepHeadline(event: WorkStepHeadlineInput): WorkStepHeadline {
  const toolName = event.toolName ? normalizeLegacyToolName(event.toolName) : ''
  const sourceUnbound = !event.source &&
    ['connected_system_read', 'connected_result_read'].includes(toolName)
  const requestedStatus = event.statusMessage?.trim() || null
  const identifiers = [event.toolName, event.progressKey, event.source?.provider, event.source?.capabilityId, event.source?.connectionId]
  const externalSource = Boolean(event.source && !isInternalChatSourceProvider(event.source.provider))
  const statusMessage = sourceUnbound || externalSource || !requestedStatus || isInternalChatSourceProvider(requestedStatus) ||
    normalizeLegacyToolName(requestedStatus.toLowerCase()) === toolName ||
    identifiers.some(value => value?.toLowerCase() === requestedStatus.toLowerCase()) ? null : requestedStatus
  const sourceIdentifier = externalSource && event.source
    ? chatSourceProviderDisplayName(event.source.provider) : null
  const readKey = readParamText(event.params, 'workspace_read_key')
  const activityKey = readKey && /^chat\.workspaceRead\.(?:email|document|calendar|contact|task|note|initiative|project|company|chat|knowledge|product_help|activity|board|lagebild|web|current_state|my_background_work|routine|connector)\.(?:list|detail)$/.test(readKey)
    ? readKey as `chat.workspaceRead.${string}` : null
  const preferActivityKey = toolName === 'workspace_read' && !externalSource && activityKey !== null &&
    /^chat\.workspaceRead\.(?:current_state|my_background_work|routine)\./.test(activityKey)
  const displayKey = statusMessage && !preferActivityKey ? null
    : activityKey ?? toDisplayKey(event.progressKey) ?? chatToolDisplayKey(toolName) ?? 'chat.timeline.working'
  const capabilityId = readParamText(event.params, 'capability_id')
  const errorClass = readParamText(event.params, 'error_class')
  const recoveryAction = readMaterialToolRecoveryAction(event.params)
  const materialToolFailure =
    event.params.importance === 'material' &&
    event.params.semantic_type === 'tool_failure' &&
    capabilityId &&
    errorClass &&
    recoveryAction
      ? {
          capabilityId,
          errorClass,
          durationMs: readParamCount(event.params, 'duration_ms'),
          recoveryAction,
          fallbackCapabilityId: readParamText(event.params, 'fallback_capability_id'),
        }
      : null

  return {
    displayKey,
    identifier: statusMessage,
    sourceName: sourceIdentifier,
    statusTranslationKey: event.statusTranslationKey,
    reasonKey: event.errorMessageKey,
    retryable: event.retryable,
    materialToolFailure,
  }
}

/* -------------------------------------------------------------------------------------------- */
/* Citations                                                                                      */
/* -------------------------------------------------------------------------------------------- */

/**
 * Sources in citation order. `ordinal` is assigned by the backend and renders as `#14`; the surface
 * never renumbers and never prints an inline `[S12]`-style marker into prose.
 */
/**
 * A backend coverage gap written as a stable code — `retrieval.<branch>.<code>` — rather than as a
 * sentence. The backend names branch-level retrieval gaps this way (an unreadable Atomic Unit
 * representation store, a partial sparse read) so the page can label them per locale; a sentence
 * is rendered verbatim and never reaches this helper's callers.
 */
const RETRIEVAL_GAP_CODE = /^retrieval\.[a-z_]+\.[a-z0-9_]+$/

export interface ChatCoverageGapCodeView {
  /** The full backend code, e.g. `retrieval.atomic.representation_store_unreadable`. */
  code: string
  /** The i18n key under `chat.gaps.codes`, or the same string when no label exists. */
  labelKey: string
}

export function coverageGapCodes(gaps: readonly string[] | undefined): ChatCoverageGapCodeView[] {
  const output: ChatCoverageGapCodeView[] = []
  for (const gap of gaps ?? []) {
    if (!RETRIEVAL_GAP_CODE.test(gap) || output.some((item) => item.code === gap)) continue
    output.push({ code: gap, labelKey: `gaps.codes.${gap}` })
  }
  return output
}

export function orderedCitations(sources: readonly ChatSourceView[]): ChatSourceView[] {
  return sources.filter((source) => !source.ownChat).sort((left, right) => left.ordinal - right.ordinal)
}

/* -------------------------------------------------------------------------------------------- */
/* Artefacts                                                                                      */
/* -------------------------------------------------------------------------------------------- */

/** The source purpose that marks a backend result entity rather than an evidence source. */
export const ARTEFACT_PURPOSE = 'result' as const

export interface ChatArtefactView {
  id: string
  /** The artefact's own title, in its own language. Never translated. */
  title: string
  /** Backend-owned kind, used only to pick an icon. */
  kind: string | null
  url: string | null
  ordinal: number
}

/**
 * The finished artefacts a turn hands over. They are the backend's own result projections — the UI
 * does not reconstruct an artefact from run storage (6C.4).
 */
export function toArtefactViews(sources: readonly ChatSourceView[]): ChatArtefactView[] {
  return orderedCitations(sources)
    .filter((source) => source.purpose === ARTEFACT_PURPOSE)
    .map((source) => ({
      id: source.id,
      title: source.title,
      kind: source.kind,
      url: source.url,
      ordinal: source.ordinal,
    }))
}

/* -------------------------------------------------------------------------------------------- */
/* Run card                                                                                       */
/* -------------------------------------------------------------------------------------------- */

export interface ChatRunCardView {
  runId: string
  /** Backend status vocabulary. Rendered through `status.*`, never as raw text. */
  statusKey: string | null
  /** 0–100, or null while the backend reports no measured progress. */
  progressPercent: number | null
  sourceCount: number | null
  gapCount: number | null
  coverageStatus: EvidenceResearchRunDetail['coverage_status']
  /** Exact backend counters; no client-side coverage arithmetic. */
  sourceReview?: EvidenceResearchRunDetail['source_review']
}

export type RunCardDeliveryStatus =
  | 'pending'
  | 'delivered'
  | 'not_observed'
  | 'waiting_for_chat_thread'
  | 'inbox_only_thread_unavailable'
  | 'inbox_only_requester_access_unavailable'

/**
 * Adds the backend's exact terminal-chat delivery codes to the existing delivery lifecycle.
 * Human-readable status messages remain opaque; only the closed machine values are interpreted.
 */
export function runCardDeliveryStatus(
  detail: Pick<EvidenceResearchRunDetail, 'status_message' | 'final_message_id'> | null | undefined,
  fallback: 'pending' | 'delivered' | 'not_observed'
): RunCardDeliveryStatus {
  if (!detail) return fallback

  const hasFinalMessage = Boolean(detail.final_message_id?.trim())
  switch (detail.status_message) {
    case 'waiting_for_chat_thread':
      return hasFinalMessage ? 'delivered' : 'waiting_for_chat_thread'
    case 'chat_result_delivered':
      return hasFinalMessage ? 'delivered' : 'not_observed'
    case 'chat_result_inbox_only_thread_unavailable':
      return hasFinalMessage ? 'not_observed' : 'inbox_only_thread_unavailable'
    case 'chat_result_inbox_only_requester_access_unavailable':
      return hasFinalMessage ? 'not_observed' : 'inbox_only_requester_access_unavailable'
    default:
      return fallback
  }
}

export type RunCardCoverageSummary =
  | { kind: 'pending'; sourceCount: number | null }
  | { kind: 'no_sources' }
  | { kind: 'partial'; sourceCount: number }
  | { kind: 'sources_only'; sourceCount: number }
  | { kind: 'counts'; sourceCount: number; gapCount: number }
  | null

const TERMINAL_RUN_CARD_STATUSES = new Set([
  'completed',
  'completed_with_warnings',
  'failed',
  'cancelled',
])

/**
 * Coverage copy is projected from typed status/count fields. Technical completion alone is never
 * evidence-backed completeness: zero sources cannot become “no gaps”, and a live run cannot claim
 * a zero gap count while coverage is still open.
 */
export function runCardCoverageSummary(run: ChatRunCardView): RunCardCoverageSummary {
  const isTerminal = Boolean(run.statusKey && TERMINAL_RUN_CARD_STATUSES.has(run.statusKey))
  if (!isTerminal) return { kind: 'pending', sourceCount: run.sourceCount }
  if (run.coverageStatus === 'partial' && run.sourceCount !== null) {
    return { kind: 'partial', sourceCount: run.sourceCount }
  }
  if (run.sourceCount === 0) return { kind: 'no_sources' }
  if (run.sourceCount === null) return null
  if (run.gapCount === null) return { kind: 'sources_only', sourceCount: run.sourceCount }
  return { kind: 'counts', sourceCount: run.sourceCount, gapCount: run.gapCount }
}

/**
 * The run a handoff message points at.
 *
 * The parameter names are the backend's: `runId` is the one field `capabilityHandoffSemanticFields`
 * already emits. The remaining four are read defensively and stay null until the evidence-research
 * handoff names them — a missing field renders a smaller card, never an invented number.
 */
export function toRunCardView(message: ChatMessageView): ChatRunCardView | null {
  const runId = readParamText(message.messageParams, 'runId')
  if (!runId) return null

  return {
    runId,
    statusKey: readParamText(message.messageParams, 'statusKey'),
    progressPercent: readParamCount(message.messageParams, 'progressPercent'),
    sourceCount: readParamCount(message.messageParams, 'sourceCount'),
    gapCount: readParamCount(message.messageParams, 'gapCount'),
    coverageStatus: null,
    sourceReview: null,
  }
}

/**
 * Refreshes the handoff snapshot with the canonical run endpoint's observable state.
 *
 * The message params remain the durable fallback across reloads. A matching run detail may replace
 * only fields the endpoint owns directly: status and resolved source count. Coverage/gap arithmetic
 * stays with the dossier read model rather than being reimplemented in this compact card.
 */
export function observeRunCardView(
  snapshot: ChatRunCardView,
  detail: EvidenceResearchRunDetail | null | undefined
): ChatRunCardView {
  if (!detail || detail.id !== snapshot.runId) return snapshot

  return {
    ...snapshot,
    statusKey: detail.status === 'waiting_for_user' ? 'needs_input' : detail.status,
    sourceCount: Array.isArray(detail.sources) ? detail.sources.length : snapshot.sourceCount,
    coverageStatus: detail.coverage_status ?? snapshot.coverageStatus,
    sourceReview: detail.source_review ?? null,
  }
}

/** A run has a real in-chat result panel only after the canonical endpoint publishes a result. */
export function runCardHasOpenableResult(run: ChatRunCardView): boolean {
  return run.statusKey === 'completed' || run.statusKey === 'completed_with_warnings'
}

/** Browser-local dismissal is scoped to the signed-in viewer, tenant and canonical run. */
export const RESEARCH_RUN_DISMISSED_EVENT = 'sara:research-run-dismissed'

function researchRunDismissalKey(actorId: string, tenantId: string, runId: string): string {
  return `sara:chat:research-run-dismissed:${encodeURIComponent(actorId)}:${encodeURIComponent(tenantId)}:${encodeURIComponent(runId)}`
}

export function researchRunIsDismissed(actorId: string, tenantId: string, runId: string): boolean {
  try {
    return window.localStorage.getItem(researchRunDismissalKey(actorId, tenantId, runId)) === '1'
  } catch {
    return false
  }
}

export function dismissResearchRun(actorId: string, tenantId: string, runId: string): void {
  try {
    window.localStorage.setItem(researchRunDismissalKey(actorId, tenantId, runId), '1')
  } catch {
    // A blocked storage API must not turn the local close action into an error.
  }
  window.dispatchEvent(new CustomEvent(RESEARCH_RUN_DISMISSED_EVENT, { detail: { runId } }))
}

/* -------------------------------------------------------------------------------------------- */
/* Controlled write proposal                                                                      */
/* -------------------------------------------------------------------------------------------- */

export interface ChatWriteProposalView {
  messageId: string
  /** Catalogue key for the verb — "update", "send", "delete". Chrome, so translated. */
  verbKey: string | null
  /** The target's own identity: a contact name, a file name. Never translated. */
  targetLabel: string | null
  /** Backend entity type, used only to pick an icon. */
  targetType: string | null
  /** Catalogue key naming what happens once it runs. */
  consequenceKey: string | null
  /**
   * The backend's gate. A confirmation requirement is never a client rule (6C.4), so this mirrors
   * `requiresConfirmation` and is false when the backend said nothing.
   */
  requiresConfirmation: boolean
  /** True once the proposal was answered, so the card stops offering an answer. */
  isDecided: boolean
}

export function toWriteProposalView(message: ChatMessageView): ChatWriteProposalView {
  return {
    messageId: message.id,
    verbKey: readParamText(message.messageParams, 'verbKey'),
    targetLabel: readParamText(message.messageParams, 'targetLabel'),
    targetType: readParamText(message.messageParams, 'targetType'),
    consequenceKey: readParamText(message.messageParams, 'consequenceKey'),
    requiresConfirmation: readParamFlag(message.messageParams, 'requiresConfirmation'),
    isDecided: readParamFlag(message.messageParams, 'isDecided'),
  }
}

/* -------------------------------------------------------------------------------------------- */
/* Router notice                                                                                  */
/* -------------------------------------------------------------------------------------------- */

/**
 * The "this resembles an existing conversation" notice and the one-line note it leaves behind.
 *
 * Both sentences are deterministic system copy addressed by key; the thread title travels as a
 * parameter so it stays in its own language.
 */
export interface ChatRouterNoticeView {
  id: string
  messageKey: string
  params: Record<string, ApiErrorParam>
  /** Set once the notice was answered; the surface then renders the resolved note instead. */
  resolutionKey: string | null
}

/* -------------------------------------------------------------------------------------------- */
/* Message actions                                                                                */
/* -------------------------------------------------------------------------------------------- */

/** Per-message action availability. A null callback means the action is not offered at all. */
export interface ChatMessageActionsView {
  /** False when the message carries nothing copyable. */
  canCopy: boolean
  /** Backend-owned: whether this message currently counts towards the next reply's context. */
  isInContext: boolean
  contextTarget: 'excluded' | 'included'
}

export function toMessageActionsView(message: ChatMessageView): ChatMessageActionsView {
  const isInContext = message.messageParams.aiContextEnabled !== false
  return {
    canCopy: Boolean(message.content?.trim()) || Boolean(message.messageKey),
    isInContext,
    contextTarget: isInContext ? 'excluded' : 'included',
  }
}
