/**
 * Transport rows to feature read model.
 *
 * This module maps only. It performs no I/O: fetching stays in `@/lib/chat-queries`, which the
 * milestone preserves as-is. Nothing here inspects content to decide what a row is.
 */

import { toChatMessageReadModel } from '@/lib/api/chat-read-model'
import { preparedApprovalSchema, CHAT_OWNER_FEEDBACK_MESSAGE_KEY, ChatOwnerFeedbackStateSchema, ChatSourceOmissionsSchema, readableSourceTitle, sourceReferenceKind, WorkCaptureRoutineCadenceSchema } from '@sara/contracts'

import {
  applySupersedeChain,
  type ChatMessageFileView,
  type ChatMessageView,
  type ChatRoutineApprovalEntryState,
  type ChatUserApprovalView,
  type MailComposePreviewView,
  type ChatSourcePurpose,
  type ChatSourceView,
  type ChatThreadView,
  type ChatWebCaptureView,
} from '../model/read-model'
import { orderRuntimeEvents, toRuntimeEventView } from '../model/runtime-event'
import type { ChatRuntimeEventView } from '../model/runtime-event'
import {
  isDisplayableSource,
  normalizeMessageParams,
  readCompactionDisclosure,
  readEvidenceResearchRunId,
  readMessageAtomicInjection,
  readMessageCoverage,
} from './message-params'

const SOURCE_PURPOSES: readonly ChatSourcePurpose[] = [
  'source',
  'result',
  'exclusion',
  'limitation',
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readTrimmedString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function isApprovalState(value: unknown): value is ChatRoutineApprovalEntryState {
  return value === 'pending' || value === 'accepted' || value === 'declined' || value === 'withdrawn'
}

export function readChatUserApproval(value: unknown): ChatUserApprovalView | null {
  if (
    !isRecord(value) || typeof value.id !== 'string' || value.kind !== 'routine_delete' ||
    !Array.isArray(value.effects) || value.effects.length === 0 || !isApprovalState(value.state) ||
    !isRecord(value.restoration) || typeof value.restoration.reversible !== 'boolean'
  ) return null

  const windowDays = value.restoration.restore_window_days
  if (windowDays !== null && (typeof windowDays !== 'number' || !Number.isSafeInteger(windowDays) || windowDays < 0)) return null

  const effects: ChatUserApprovalView['effects'] = []
  for (const effect of value.effects) {
    if (
      !isRecord(effect) || typeof effect.routine_id !== 'string' ||
      typeof effect.request_id !== 'string' || typeof effect.name !== 'string' ||
      typeof effect.reason !== 'string'
    ) return null
    const cadence = WorkCaptureRoutineCadenceSchema.safeParse(effect.cadence)
    const state = effect.state
    if (!cadence.success || !isApprovalState(state)) return null
    effects.push({
      routineId: effect.routine_id,
      requestId: effect.request_id,
      name: effect.name,
      reason: effect.reason,
      cadence: cadence.data,
      state,
    })
  }
  return {
    id: value.id,
    kind: value.kind,
    state: value.state,
    effects,
    restoration: { reversible: value.restoration.reversible, windowDays },
  }
}

function readChatUserApprovals(value: unknown): ChatMessageView['userApprovals'] {
  if (!Array.isArray(value)) return undefined
  const approvals: NonNullable<ChatMessageView['userApprovals']> = []
  for (const entry of value) {
    const approval = isRecord(entry) && entry.kind === 'prepared'
      ? preparedApprovalSchema.safeParse(entry).data
      : readChatUserApproval(entry)
    if (!approval) return undefined
    approvals.push(approval)
  }
  return approvals
}

function readAddressList(value: unknown): MailComposePreviewView['to_addrs'] | null {
  if (!Array.isArray(value)) return null
  const addresses: MailComposePreviewView['to_addrs'] = []
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.email !== 'string' || !raw.email.trim()) return null
    if (raw.name !== undefined && raw.name !== null && typeof raw.name !== 'string') return null
    addresses.push({ email: raw.email, ...(typeof raw.name === 'string' ? { name: raw.name } : {}) })
  }
  return addresses
}

function readMailReferenceWarnings(value: unknown): MailComposePreviewView['composition']['reference_warnings'] | null {
  if (!Array.isArray(value)) return null
  const warnings: NonNullable<MailComposePreviewView['composition']['reference_warnings']> = []
  for (const item of value) {
    if (item !== 'link' && item !== 'attachment' && item !== 'rewrite_invalid_output') return null
    warnings.push(item)
  }
  return warnings
}

function readIntentCorrections(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const corrections: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) return null
    corrections.push(item)
  }
  return corrections
}

function readMailComposePreviews(value: unknown): MailComposePreviewView[] | undefined {
  if (typeof value !== 'string') return undefined
  let decoded: unknown
  try { decoded = JSON.parse(value) } catch { return undefined }
  if (!Array.isArray(decoded)) return undefined

  const previews: MailComposePreviewView[] = []
  for (const raw of decoded) {
    if (!isRecord(raw) || !isRecord(raw.composition)) return undefined
    const toAddrs = readAddressList(raw.to_addrs)
    const ccAddrs = readAddressList(raw.cc_addrs)
    const composition = raw.composition
    const referenceWarnings = composition.reference_warnings === undefined
      ? undefined
      : readMailReferenceWarnings(composition.reference_warnings)
    const intentCorrections = composition.intent_corrections === undefined
      ? undefined
      : readIntentCorrections(composition.intent_corrections)
    if (referenceWarnings === null || intentCorrections === null) return undefined
    const hasDraftBinding = raw.draft_id != null || raw.draft_version != null
    if (hasDraftBinding && (
      typeof raw.draft_id !== 'string' || !raw.draft_id.trim() ||
      typeof raw.draft_version !== 'number' || !Number.isSafeInteger(raw.draft_version) || raw.draft_version < 1
    )) return undefined
    if (
      raw.schema !== 'sara.mail-compose-preview.v1' ||
      typeof raw.request_id !== 'string' || !raw.request_id.trim() ||
      typeof raw.subject !== 'string' || typeof raw.body_text !== 'string' ||
      !toAddrs || toAddrs.length === 0 || !ccAddrs ||
      ![raw.reply_message_id, raw.thread_id, raw.source_account_id].every(item => item === null || typeof item === 'string') ||
      composition.workload !== 'mail.compose' ||
      typeof composition.model !== 'string' || typeof composition.provider !== 'string' ||
      typeof composition.prompt_id !== 'string' || typeof composition.trace_id !== 'string' ||
      typeof composition.formality_source !== 'string'
    ) return undefined

    previews.push({
      schema: 'sara.mail-compose-preview.v1',
      request_id: raw.request_id,
      ...(hasDraftBinding ? { draft_id: raw.draft_id as string, draft_version: raw.draft_version as number } : {}),
      ...(typeof raw.send_available === 'boolean' ? { send_available: raw.send_available } : {}),
      ...(typeof raw.send_unavailable_reason === 'string' && raw.send_unavailable_reason.trim()
        ? { send_unavailable_reason: raw.send_unavailable_reason } : {}),
      subject: raw.subject,
      body_text: raw.body_text,
      to_addrs: toAddrs,
      cc_addrs: ccAddrs,
      reply_message_id: raw.reply_message_id as string | null,
      thread_id: raw.thread_id as string | null,
      source_account_id: raw.source_account_id as string | null,
      composition: {
        workload: 'mail.compose',
        model: composition.model,
        provider: composition.provider,
        prompt_id: composition.prompt_id,
        trace_id: composition.trace_id,
        formality_source: composition.formality_source,
        ...(referenceWarnings !== undefined ? { reference_warnings: referenceWarnings } : {}),
        ...(intentCorrections !== undefined ? { intent_corrections: intentCorrections } : {}),
      },
    })
  }
  return previews.length ? previews : undefined
}

function readPurpose(value: unknown): ChatSourcePurpose {
  return SOURCE_PURPOSES.includes(value as ChatSourcePurpose)
    ? (value as ChatSourcePurpose)
    : 'source'
}

/**
 * Maps one attached source. Source-literal titles and excerpts retain their language. An internal
 * reference is identity, not a display title; its neutral fallback never substitutes that identity.
 */
export function toChatSourceView(raw: unknown, index: number): ChatSourceView {
  const record = isRecord(raw) ? raw : {}
  const entityId = readTrimmedString(record.entity_id)
  const url = readTrimmedString(record.url)
  const answeredAt = record.entity_type === 'chat_message' && url?.startsWith('/chat?conversation=')
    ? readTrimmedString(record.as_of) : null

  return {
    ...(answeredAt ? { answeredAt } : {}),
    id: readTrimmedString(record.id) ?? entityId ?? `source-${index + 1}`,
    ordinal: index + 1,
    title: readableSourceTitle(record.title, sourceReferenceKind(record)),
    url,
    kind: readTrimmedString(record.kind),
    purpose: readPurpose(record.purpose),
    entityType: readTrimmedString(record.entity_type),
    entityId,
    excerpt: readTrimmedString(record.description) ?? readTrimmedString(record.excerpt),
  }
}

/**
 * Maps the sources a turn can actually show.
 *
 * The two handoff writers put a run pointer in the same array — a row with no title, no URL and no
 * entity. Those are dropped before the ordinals are assigned, so `#1` is the turn's first real
 * citation and the citation count matches what the reader can open. The run they pointed at is not
 * lost: `readEvidenceResearchRunId` reads it back off the same row.
 */
export function toChatSourceViews(raw: unknown, serverNumbered = false): ChatSourceView[] {
  if (!Array.isArray(raw)) return []
  const rows = raw.filter(isDisplayableSource)
  const views = rows.map(toChatSourceView)
  if (!serverNumbered) return views

  // Core stores the number an assistant reply's evidence was selected under. A colliding
  // set would show one number twice, so that turn keeps the positional numbering.
  const ordinals = views.map((view, index) => {
    const row = rows[index]
    const number = isRecord(row) ? row.citation_number : null
    return typeof number === 'number' && Number.isSafeInteger(number) && number > 0 ? number : null
  })
  const cited = views.map((view, index) => (ordinals[index] === null ? view : { ...view, citationNumber: ordinals[index]! }))
  const shown = cited.map((view, index) => ordinals[index] ?? view.ordinal)
  if (new Set(shown).size !== shown.length) return cited
  return cited.map((view, index) => ({ ...view, ordinal: shown[index]! }))
}

/**
 * Maps Core's request-derived trace onto the assistant message that owns it.
 *
 * Trace rows are already normalized runtime payloads, so the same adapter used for live SSE events
 * remains the single presentation boundary. Malformed entries stay diagnostic through that adapter;
 * a malformed trace envelope or an empty log produces no timeline at all.
 */
export function readMessageRuntimeEvents(
  row: unknown,
  role: ChatMessageView['role'],
  fallbackOccurredAt: string | null
): ChatRuntimeEventView[] {
  if (role !== 'assistant') return []
  const record = isRecord(row) ? row : {}
  const trace = isRecord(record.runtime_trace) ? record.runtime_trace : null
  if (!trace || !Array.isArray(trace.log)) return []

  const fallback = fallbackOccurredAt ?? new Date(0).toISOString()
  return orderRuntimeEvents(
    trace.log
      .filter(isRecord)
      .map((event, index) => toRuntimeEventView('working_state', event, index + 1, fallback))
  )
}

const WEB_CAPTURE_ASSET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function readHttpUrl(value: unknown): string | null {
  const candidate = readTrimmedString(value)
  if (!candidate) return null
  try {
    const parsed = new URL(candidate)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null
  } catch {
    return null
  }
}

/**
 * Maps the `web_browse` captures Core derived for an assistant reply.
 *
 * An entry without a well-formed asset id or with an unknown kind is dropped: the id becomes part
 * of an asset request and a Files link, so it is validated here rather than trusted downstream.
 */
export function readMessageWebCaptures(
  row: unknown,
  role: ChatMessageView['role']
): ChatWebCaptureView[] {
  if (role !== 'assistant') return []
  const record = isRecord(row) ? row : {}
  if (!Array.isArray(record.web_captures)) return []

  const captures: ChatWebCaptureView[] = []
  for (const entry of record.web_captures) {
    if (!isRecord(entry)) continue
    const kind = entry.kind === 'screenshot' || entry.kind === 'pdf' ? entry.kind : null
    const assetId = readTrimmedString(entry.asset_id)
    if (!kind || !assetId || !WEB_CAPTURE_ASSET_ID.test(assetId)) continue
    if (captures.some((capture) => capture.assetId === assetId)) continue
    const fetchedAt = readTrimmedString(entry.fetched_at)
    captures.push({
      kind,
      assetId,
      title: readTrimmedString(entry.title),
      finalUrl: readHttpUrl(entry.final_url),
      fetchedAt: fetchedAt && Number.isFinite(Date.parse(fetchedAt)) ? fetchedAt : null,
    })
  }
  return captures
}

/**
 * Maps the files attached to a turn. Only `asset` attachments with a well-formed id are files; the
 * run and research attachments have their own projections.
 */
export function readMessageFiles(row: unknown): ChatMessageFileView[] {
  const record = isRecord(row) ? row : {}
  if (!Array.isArray(record.attachments)) return []

  const files: ChatMessageFileView[] = []
  for (const entry of record.attachments) {
    if (!isRecord(entry) || entry.type !== 'asset') continue
    const assetId = readTrimmedString(entry.asset_id) ?? readTrimmedString(entry.ref_id)
    if (!assetId || !WEB_CAPTURE_ASSET_ID.test(assetId)) continue
    if (files.some((file) => file.assetId === assetId)) continue
    const width = Number(entry.thumbnail_width)
    const height = Number(entry.thumbnail_height)
    files.push({
      attachmentId: readTrimmedString(entry.id),
      messageId: readTrimmedString(record.id),
      threadId: readTrimmedString(record.thread_id),
      readiness: readTrimmedString(entry.readiness),
      assetId,
      filename: readTrimmedString(entry.filename) ?? assetId,
      mime: readTrimmedString(entry.mime),
      sizeBytes:
        typeof entry.size_bytes === 'number' && Number.isFinite(entry.size_bytes)
          ? entry.size_bytes
          : null,
      ...(width > 0 && height > 0 ? { thumbnail: { width, height } } : {}),
    })
  }
  return files
}

/** Marks the sources that are the conversation itself, the whole of it or one of its messages. */
export function markOwnChat(sources: ChatSourceView[], threadId: string): ChatSourceView[] {
  const here = `conversation=${threadId}`
  return sources.map((source) =>
    (source.entityType === 'chat_thread' && source.entityId === threadId) ||
    (source.entityType === 'chat_message' && source.url?.split(/[?&]/u).includes(here))
      ? { ...source, ownChat: true } : source)
}

/** Names the sources that are answers of a chat in the words of the reader. Other messages stay the same object. */
export function nameChatAnswers(message: ChatMessageView, name: (chat: string, at: string) => string): ChatMessageView {
  if (!message.sources.some((source) => source.answeredAt)) return message
  return { ...message, sources: message.sources.map((source) =>
    source.answeredAt ? { ...source, title: name(source.title, source.answeredAt) } : source) }
}

/** Maps one transport message row onto the view the conversation renders. */
export function toChatMessageView(row: unknown, actorId?: string | null): ChatMessageView {
  const contract = toChatMessageReadModel(row)
  const record = isRecord(row) ? row : {}
  const createdAt = readTrimmedString(record.created_at)
  const mailComposeValue = contract.message_params.mail_compose
  const mailComposePreviews = readMailComposePreviews(mailComposeValue)
  const feedback = contract.role === 'assistant' && actorId && record.owner_feedback_actor_id === actorId
    ? ChatOwnerFeedbackStateSchema.safeParse(record.owner_feedback) : null
  const sourceOmissions = contract.role === 'assistant'
    ? ChatSourceOmissionsSchema.safeParse(record.source_omissions) : null
  const userApprovals = contract.role === 'assistant' ? readChatUserApprovals(record.chat_user_approvals) : undefined

  return {
    id: contract.id,
    threadId: contract.thread_id,
    chatTurnId: readTrimmedString(record.chat_turn_id),
    chatTurnUserMessageId: readTrimmedString(record.chat_turn_user_message_id),
    agentSessionRunId: readTrimmedString(record.agent_session_run_id),
    ...(readTrimmedString(record.proactive_wake_run_id) ? { proactiveWakeRunId: readTrimmedString(record.proactive_wake_run_id) } : {}),
    role: contract.role,
    content: contract.content,
    ...(sourceOmissions?.success ? { sourceOmissions: sourceOmissions.data } : {}),
    semanticType: contract.semantic_type,
    messageKey: contract.message_key,
    /* Adapts the backend's real emissions onto the names the panes read. See `message-params.ts`. */
    messageParams: normalizeMessageParams(record, contract.message_params),
    ...(mailComposePreviews ? { mailComposePreviews } : {}),
    ...(userApprovals?.length ? { userApprovals } : {}),
    ...(feedback?.success ? { ownerFeedback: feedback.data } : {}),
    ...(typeof mailComposeValue === 'string' && !mailComposePreviews ? { mailComposePreviewMalformed: true } : {}),
    ...(contract.details ? { details: contract.details } : {}),
    ...(contract.reasoning_content ? { reasoningContent: contract.reasoning_content } : {}),
    ...(contract.response_choices ? { responseChoices: contract.response_choices } : {}),
    supersededByMessageId: contract.superseded_by_message_id,
    isSuperseded: false,
    createdAt,
    // Only assistant rows are written by Core; a user message can carry client-supplied sources.
    sources: markOwnChat(toChatSourceViews(record.sources, contract.role === 'assistant'), contract.thread_id),
    runtimeEvents: readMessageRuntimeEvents(record, contract.role, createdAt),
    webCaptures: readMessageWebCaptures(record, contract.role),
    files: readMessageFiles(record),
    coverage: readMessageCoverage(record),
    atomicInjection: readMessageAtomicInjection(record),
    readCompaction: readCompactionDisclosure(record),
    evidenceResearchRunId: readEvidenceResearchRunId(record),
  }
}

/**
 * Maps a thread's messages and resolves the supersede chain in one pass, so a caller cannot forget
 * the second step and render a superseded message as live state.
 */
export function toChatMessageViews(rows: readonly unknown[], actorId?: string | null): ChatMessageView[] {
  const mapped = (Array.isArray(rows) ? rows : []).map(row => toChatMessageView(row, actorId))
  let pageLabel: string | null = null
  let contextCuts: string | null = null
  const visible: ChatMessageView[] = []
  for (const [index, message] of mapped.entries()) {
    if (message.messageKey === CHAT_OWNER_FEEDBACK_MESSAGE_KEY) continue
    if (message.role === 'system' && message.messageKey === 'chat.runtime.todayContext') continue
    if (message.role === 'system' && message.messageKey === 'chat.runtime.companionContext') {
      // The scalar message contract intentionally drops nested runtime metadata. Read this
      // server carrier's structured page fields at the transport boundary only.
      const raw = rows[index]
      const row = isRecord(raw) ? raw : {}
      const params = isRecord(row.message_params) ? row.message_params : {}
      const context = params.companion_context
      if (isRecord(context)) {
        pageLabel = [context.area_label, context.page_title]
          .filter((part): part is string => typeof part === 'string' && Boolean(part.trim()))
          .join(' › ')
        // What the server cut from the open object's content (facts only; the (i) details print them).
        const cuts = Array.isArray(context.context_cuts)
          ? context.context_cuts.filter((cut): cut is Record<string, unknown> => isRecord(cut) &&
              typeof cut.kind === 'string' && typeof cut.shown === 'number' && typeof cut.total === 'number' && typeof cut.setting === 'string')
              .map(({ kind, shown, total, setting }) => ({ kind, shown, total, setting }))
          : []
        contextCuts = cuts.length ? JSON.stringify(cuts) : null
      }
      continue
    }
    if (message.role === 'user' && pageLabel) {
      visible.push({ ...message, messageParams: { ...message.messageParams, companion_page_label: pageLabel,
        ...(contextCuts ? { companion_context_cuts: contextCuts } : {}) } })
    } else visible.push(message)
  }
  return applySupersedeChain(visible)
}

export function toChatThreadView(row: unknown): ChatThreadView {
  const record = isRecord(row) ? row : {}

  return {
    id: readTrimmedString(record.id) ?? '',
    title: readTrimmedString(record.title),
    isArchived: record.is_archived === true,
    updatedAt: readTrimmedString(record.updated_at) ?? readTrimmedString(record.created_at),
    messageCount: typeof record.message_count === 'number' ? record.message_count : 0,
  }
}

export function toChatThreadViews(rows: readonly unknown[]): ChatThreadView[] {
  return (Array.isArray(rows) ? rows : []).map(toChatThreadView)
}
