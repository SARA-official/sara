/**
 * Chat feature read model.
 *
 * Pure types and pure functions. Nothing here fetches, and nothing here inspects message content to
 * decide state — every state signal comes from a contract field.
 */

import type { PreparedApproval, ApiErrorParam, ChatOwnerFeedbackState, ChatResponseChoice, ChatSourceOmissions, WorkCaptureChatRoutineDraft } from '@sara/contracts'

import type { ChatMessageReadModel } from '@/lib/api/chat-read-model'
import type { ChatReadCompactionDisclosure } from '@/lib/chat-queries'

import type { ChatRuntimeEventView } from './runtime-event'

export type ChatMessageRole = ChatMessageReadModel['role']

/**
 * The visible author kind is a typed projection of the backend-owned message role. It deliberately
 * has no content or position fallback: if a SARA-generated row arrives as `user`, the UI exposes
 * that contract error instead of guessing that the sentence sounds like SARA.
 */
export type ChatMessageAuthorKind = 'human-user' | 'sara-assistant' | 'system'

export function chatMessageAuthorKind(role: ChatMessageRole): ChatMessageAuthorKind {
  switch (role) {
    case 'user':
      return 'human-user'
    case 'assistant':
      return 'sara-assistant'
    case 'system':
      return 'system'
  }
}

/** Why a source was attached to a turn. Backend-owned; never inferred from the source text. */
export type ChatSourcePurpose = 'source' | 'result' | 'exclusion' | 'limitation'

export interface ChatSourceView {
  /** Stable key for list rendering. Falls back to the ordinal when the backend sends no id. */
  id: string
  /** Display number shown as `#14`. One-based, assigned in backend order. */
  ordinal: number
  /** The number SARA cites this source by in her text, where Core stored one. */
  citationNumber?: number
  /** Out of the conversation it is cited in: neither numbered nor listed there (decided 2026-12-30). */
  ownChat?: boolean
  /** Set for an answer of a chat. Its title is the name of that chat, this is when the answer was written. */
  answeredAt?: string
  /** Source title, in the source language. Never translated (6C.4). */
  title: string
  url: string | null
  kind: string | null
  purpose: ChatSourcePurpose
  entityType: string | null
  entityId: string | null
  /** Quotation or excerpt, in the source language. Never translated (6C.4). */
  excerpt: string | null
}

/**
 * One screenshot or PDF the reply's run captured with `web_browse`, as Core projects it.
 *
 * Only identity and provenance travel here. The picture itself is read through the ordinary
 * authorized asset route when the card is shown, so a reader without access to the asset sees the
 * card's unavailable state rather than someone else's bytes.
 */
export interface ChatWebCaptureView {
  kind: 'screenshot' | 'pdf'
  assetId: string
  /** Page title as the browser reported it. Third-party content; never translated. */
  title: string | null
  /** The URL the browser ended on, http(s) only. */
  finalUrl: string | null
  /** ISO 8601. Format only through `@/i18n/formats`. */
  fetchedAt: string | null
}

/**
 * What the backend published about a turn's evidence coverage.
 *
 * Coverage is reported, never inferred: `status` mirrors the backend's own partial flag and the
 * gaps are the sentences the backend named. A turn whose row carries no coverage projection has no
 * coverage at all here — an absent projection is not "complete".
 */
export interface ChatMessageCoverage {
  status: 'complete' | 'partial'
  /** The backend's own sentence about the partial state, verbatim, or null. */
  detail: string | null
  /** Backend-named gaps, verbatim. Never translated. */
  gaps: string[]
  /**
   * The counts behind an incomplete read, or null when the backend reported none.
   *
   * Separate from `gaps` because it is not prose: the backend measured these four numbers off its
   * own run rows, so the turn can state what it read without waiting for anyone to write a
   * sentence about it. The copy that renders them is a catalogue key like any other UI string.
   */
  read: ChatMessageReadCoverage | null
}

/** What a turn's incomplete reads covered, as the backend counted it. Never derived here. */
export interface ChatMessageReadCoverage {
  /**
   * How many incomplete reads the turn made, counted per corpus rather than per page. At least 1.
   * Above 1 the other three numbers span more than one corpus, so they are not one sentence.
   */
  incompleteReadCount: number
  /** Records those reads delivered. */
  returnedCount: number
  /** Records those reads matched. */
  examinedCount: number
  /**
   * Records those reads matched and did not deliver. Zero means the backend knows the read was
   * incomplete but not by how much, which is disclosed without a number rather than not at all.
   */
  omittedCount: number
}

/**
 * What the canonical agent's verified-facts injection did on this turn (AU5 C13-a).
 *
 * `state` is the one thing a reader must never have to guess at, so it is explicit rather than
 * derived from a null:
 *
 * - `not_loaded`   — the row carries no runtime projection, or a backend that predates C13-a. The
 *                    page knows nothing and says so; it never reads this as "nothing was omitted".
 * - `not_recorded` — the turn has a projection but no injection run. The step did not report.
 * - `disabled`     — the injection did not run, and `fallbackReason`/`stage` say why.
 * - `injected`     — the bundle reached the prompt, and the counts say what it carried and left.
 *
 * Every count is the backend's own; nothing here is derived, repaired, or estimated.
 */
export interface ChatMessageAtomicInjection {
  state: 'not_loaded' | 'not_recorded' | 'disabled' | 'injected'
  /** The exact rollout cell, e.g. `au5.c11.canonical-agent-context.v1`. Null when not reported. */
  cellId: string | null
  /** The rollout stage in effect: `disabled`, `canary_read`, `default`, `unavailable`, … */
  stage: string | null
  /** The governed decision revision behind the stage, or null when no decision exists. */
  decisionRevision: string | null
  /** The backend's reason CODE for a non-run, labelled by the renderer. Never prose. */
  fallbackReason: string | null
  includedUnitCount: number | null
  omittedItemCount: number | null
  omittedUnitCount: number | null
  /** More verified facts exist beyond this turn's budget. The cursor itself never reaches the UI. */
  hasContinuation: boolean
  /** The character cap the bundle was actually held to. */
  promptBudgetCapChars: number | null
}

/**
 * One message, ready to render. `semanticType` is intentionally a `string`: an unrecognised type
 * from a newer backend reaches the renderer registry so the plain fallback can report it.
 */
/** One file the author attached to a turn (Core's `attachments` projection, `type: 'asset'`). */
export interface ChatMessageFileView {
  attachmentId?: string | null
  messageId?: string | null
  threadId?: string | null
  readiness?: string | null
  /** The file in the DAM. Validated as a UUID before it becomes part of a link or a request. */
  assetId: string
  /** The name as it was uploaded. User content — never translated. */
  filename: string
  mime: string | null
  sizeBytes: number | null
  /** The ready thumbnail of an image: its size gives the picture's shape before any byte is loaded. */
  thumbnail?: { width: number; height: number } | null
}

export type ChatRoutineApprovalEntryState = 'pending' | 'accepted' | 'declined' | 'withdrawn'

export type ChatRoutineApprovalEntryView = {
  routineId: string
  requestId: string
  name: string
  cadence: WorkCaptureChatRoutineDraft['cadence']
  reason: string
  state: ChatRoutineApprovalEntryState
}

/** The immutable effects and current decision returned by Core. */
export interface ChatUserApprovalView {
  id: string
  kind: 'routine_delete'
  state: ChatRoutineApprovalEntryState
  effects: ChatRoutineApprovalEntryView[]
  restoration: { reversible: boolean; windowDays: number | null }
}

export type ChatUserApprovalDecision =
  | { decision: 'accept'; routineIds: string[] }
  | { decision: 'decline' }

export interface ChatMessageView {
  id: string
  threadId: string
  /** Persisted causal association for a reply and its artifact cards; absent on older rows. */
  chatTurnId?: string | null
  /** Exact persisted user-message owner supplied by the server projection. */
  chatTurnUserMessageId?: string | null
  /** Historical run identity used to load persisted run details on demand. */
  agentSessionRunId?: string | null
  /** Run associated with a system-authored Proactive wake, including failed runs without a reply. */
  proactiveWakeRunId?: string | null
  role: ChatMessageRole
  /** Stored content, byte-identical across locales. Never rewritten, never translated. */
  content: string | null
  sourceOmissions?: ChatSourceOmissions | null
  /** Supplementary model-authored disclosure; shown only in collapsed Details. */
  details?: string | null
  /** Persisted model reasoning for this reply, rendered as a collapsed disclosure above the body. */
  reasoningContent?: string | null
  ownerFeedback?: ChatOwnerFeedbackState
  semanticType: string
  messageKey: string | null
  messageParams: Record<string, ApiErrorParam>
  /** Authoritative mail-compose previews persisted by Core as JSON in `message_params.mail_compose`. */
  mailComposePreviews?: MailComposePreviewView[]
  /** Present when Core attached a mail-compose value that this build could not decode. */
  mailComposePreviewMalformed?: boolean
  /** Core projects approvals only onto their saved final assistant message. */
  userApprovals?: (ChatUserApprovalView | PreparedApproval)[]
  /** Typed, validated choice metadata decoded from the reserved scalar message param. */
  responseChoices?: ChatResponseChoice[]
  supersededByMessageId: string | null
  /** True when another message in the same thread supersedes this one and is present. */
  isSuperseded: boolean
  /** ISO 8601. Format only through `@/i18n/formats`. */
  createdAt: string | null
  sources: ChatSourceView[]

  /** Core-derived runtime events owned by this assistant message. Omitted or empty otherwise. */
  runtimeEvents?: ChatRuntimeEventView[]

  /** `web_browse` screenshots and PDFs of this reply's run. Omitted or empty when it took none. */
  webCaptures?: ChatWebCaptureView[]

  /** Files attached to this turn. Omitted or empty when it has none. */
  files?: ChatMessageFileView[]

  /* ---- Additive. Optional so every fixture built against the Wave-0 shape still type-checks. --- */

  /**
   * Coverage the backend published for this turn's run, or null when it published none. Drives the
   * rail's `partial_coverage` state and the sentence that names what is missing.
   */
  coverage?: ChatMessageCoverage | null
  /**
   * What the verified-facts injection did on this turn. Always present on a mapped message —
   * `state: 'not_loaded'` is the honest answer when the row carries nothing, and it is a different
   * sentence from every other state.
   */
  atomicInjection?: ChatMessageAtomicInjection | null
  /** Validated canonical-runtime source-body compaction disclosure, or null when absent/invalid. */
  readCompaction?: ChatReadCompactionDisclosure | null
  /**
   * The evidence-research run this turn handed off to, read from the backend's attachment
   * projection. Null on every turn that started no run.
   */
  evidenceResearchRunId?: string | null
}

export interface MailComposePreviewView {
  schema: 'sara.mail-compose-preview.v1'
  request_id: string
  /** Exact persisted revision represented by these visible fields; absent on historical previews. */
  draft_id?: string
  draft_version?: number
  /** Current writer previews allow an explicit send click; historical previews stay save-only. */
  send_available?: boolean
  send_unavailable_reason?: string
  subject: string
  body_text: string
  to_addrs: Array<{ email: string; name?: string }>
  cc_addrs: Array<{ email: string; name?: string }>
  reply_message_id: string | null
  thread_id: string | null
  source_account_id: string | null
  composition: {
    workload: 'mail.compose'
    model: string
    provider: string
    prompt_id: string
    trace_id: string
    formality_source: string
    /** Backend-authored reference checks; absent on historical previews. */
    reference_warnings?: Array<'link' | 'attachment' | 'rewrite_invalid_output'>
    /** Backend-authored corrections to the requested intent; absent on historical previews. */
    intent_corrections?: string[]
  }
}

export interface ChatThreadView {
  id: string
  title: string | null
  isArchived: boolean
  /** ISO 8601. Format only through `@/i18n/formats`. */
  updatedAt: string | null
  messageCount: number
}

/** Longest supersede chain the resolver will walk before treating the data as cyclic. */
const MAX_SUPERSEDE_DEPTH = 32

/**
 * Marks every message that a later message supersedes (`superseded_by_message_id`), so the
 * conversation renders the superseder and not both as live state.
 *
 * A message whose superseder is not in the list stays live: the rule is "render the superseding
 * message", never "hide a message we cannot resolve".
 */
export function applySupersedeChain(messages: readonly ChatMessageView[]): ChatMessageView[] {
  const byId = new Map(messages.map((message) => [message.id, message]))

  return messages.map((message) => {
    let cursor = message
    let depth = 0
    let superseded = false

    while (cursor.supersededByMessageId && depth < MAX_SUPERSEDE_DEPTH) {
      const next = byId.get(cursor.supersededByMessageId)
      if (!next || next.id === cursor.id) break
      superseded = true
      cursor = next
      depth += 1
    }

    return superseded === message.isSuperseded ? message : { ...message, isSuperseded: superseded }
  })
}

/** The messages that carry live state after canonical reply and supersession reconciliation.
 * The server's "still working in the background" notice is never shown (Nachtrag 3):
 * the stream reconnects silently and the progress line stays until the answer is stored. */
export function liveMessages(messages: readonly ChatMessageView[]): ChatMessageView[] {
  return messages.filter((message) => !message.isSuperseded && message.semanticType !== 'background_handoff')
}

/** Keep asynchronously delivered research replies beside their durable handoff, even after a new
 * question. Only a same-thread backend run reference establishes ownership; no prose is inspected.
 * Without the originating card in this page, retain every row at its server position. */
export function placeResearchResultsAtOrigin(messages: readonly ChatMessageView[]): ChatMessageView[] {
  const runKey = (message: ChatMessageView) => {
    const runId = message.evidenceResearchRunId ??
      (message.semanticType === 'evidence_research_handoff' && typeof message.messageParams.runId === 'string'
        ? message.messageParams.runId : null)
    return runId ? JSON.stringify([message.threadId, runId]) : null
  }
  const handoffs = new Map<string, ChatMessageView>()
  for (const message of messages) {
    const key = runKey(message)
    if (key && message.semanticType === 'evidence_research_handoff') handoffs.set(key, message)
  }
  const results = new Map<string, ChatMessageView[]>()
  const moved = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant' || message.semanticType === 'evidence_research_handoff') continue
    const key = runKey(message)
    const origin = key ? handoffs.get(key) : null
    if (!origin) continue
    const rows = results.get(origin.id) ?? []
    rows.push(message)
    results.set(origin.id, rows)
    moved.add(message.id)
  }
  return messages.flatMap((message) =>
    moved.has(message.id) ? [] : [message, ...(results.get(message.id) ?? [])]
  )
}

/** Resolves the message that finally supersedes `messageId`, or the message itself. */
export function resolveSuperseder(
  messages: readonly ChatMessageView[],
  messageId: string
): ChatMessageView | null {
  const byId = new Map(messages.map((message) => [message.id, message]))
  let cursor = byId.get(messageId) ?? null
  let depth = 0

  while (cursor?.supersededByMessageId && depth < MAX_SUPERSEDE_DEPTH) {
    const next = byId.get(cursor.supersededByMessageId)
    if (!next || next.id === cursor.id) break
    cursor = next
    depth += 1
  }

  return cursor
}
