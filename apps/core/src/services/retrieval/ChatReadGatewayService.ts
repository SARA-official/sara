import { collectingSourceDeleted, markedAnswer, noteSourceDeleted } from '../../ai-employees/canonical/start/previousMarks'
import { chatPassage, chatTopicReading } from './chatTopicPage'
import { deliveredMailKey, resumedMailNotes, type DeliveredMail } from '../read-adapters/EmailReadCursor'
import { chatReadPages, type ChatTopicOrder, type ChatRecencyOrder, type ChatRankedMessage } from './ChatReadPages'
import { getChatTurnSnapshotScope } from '../chat/ChatTurnSnapshot'
import { originalClosed } from '../../db/operations/copiedMessages'
import { readChatKnowledgeDispositionsPage } from '../../db/repositories/atomicUnitChatDispositions'
import { ordinaryChatThreadVisibility, ownerChatTopicSourcePredicate, projectedProactiveBindings, uncategorizedChatThread, withheldChatSource } from '../ProactivePrivacy'
import { createHash } from 'node:crypto'
import { resolveConfiguredSaraChatLink } from '../../utils/saraChatLinks'
import { cutText } from '../../utils/textCut'
import { sql, type Kysely, type Transaction, type RawBuilder } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { readInDatabaseTransaction } from '../../config/database-query-access'
import { getChatReadStatementTimeoutMs } from '../../config/searchTimeouts'
import { withIndependentDatabaseConnectionScope } from '../../config/database-connection-scope'
import { timeStepAwait, withStepTimings } from '../../ai-employees/canonical/runtime/stepTimings'
import { metadataMap } from '../../ai-employees/canonical/tools/metadata'
import { readRecordedChatMemoryPass } from '../chat/memory-pass/ChatMemoryPassReceipt'
import { chatMessageSenderAt, chatMessageSenderRole, isGuestMessage, readChatSenderCutoff } from '../chat/ChatMessageSender'
import { KNOWLEDGE_BROKER_ENVELOPE_BYTES } from '../read-adapters/KnowledgeReadAdapter'

import { PreparedRetrievalBranchProvider } from './RetrievalGatewayService'
import { isStatementTimeoutError } from '../../toolbroker/errors/DriverErrorTranslation'
import {
  decodeReadCursor, openReadCursor, sealReadCursor,
  openServerReadCheckpoint, serverReadCheckpoint, validateReadCursorPosition, type ServerReadPage, type ServerReadCheckpoint,
  decodeReadOffsetCursor,
  encodeReadCursor,
  encodeReadOffsetCursor,
  readCursorBinding,
  ReadCursorStaleError,
  readCursorStaleError,
} from '../read-adapters/ReadAdapter'

export const CHAT_READ_GATEWAY_VERSION = 'sara.read-gateway.chat.v1'
export const TEST_MATERIAL_NOTE = "Test material written by an agent on the owner's behalf; not the owner's statement and never a fact about the owner's work."
const TEST_MATERIAL_LIMITATION = "Records with test_material=true are test material written by an agent on the owner's behalf; never attribute them to the owner or treat their values, corrections or withdrawals as the owner's current knowledge."
const TEST_MATERIAL_FIELDS = { test_material: true, test_material_note: TEST_MATERIAL_NOTE } as const
const CHAT_SPEAKER_LIMITATION = "speaker names who wrote each message. Only speaker=owner is the owner's own statement; owner_delegate messages were not said by the owner: speaker_note names a guest, otherwise it is a test message an agent sent under the owner's login."

export interface ChatMemoryReceiptReadInput {
  tenantId: string
  userId: string
  threadId: string
  jobId: string
  continuationToken?: string
}

export interface ChatMemoryReceiptReadResult {
  records: Array<Record<string, unknown>>
  total: number
  nextToken: string | null
}

export type ChatReadShape = 'chat.thread_recency' | 'chat.transcript' | 'chat.transcript_count' | 'chat.topic_search'

/** Historical diagnostic value; recency no longer imposes a scan ceiling. */
const MAX_CHAT_THREAD_SCAN = 500
/** Threads returned by one recency read; mirrors the count cap of the typed schema. */
const MAX_CHAT_THREAD_READ_COUNT = 100
const DEFAULT_CHAT_THREAD_READ_COUNT = 10

/**
 * Conversation messages a thread needs before it is offered as a conversation.
 *
 * Measured: 304 of 456 threads (67 %) hold two or fewer messages, and the most recent ones are
 * agent test probes (doc 49 §3). Padding "was haben wir gestern besprochen?" with those is not a
 * list of conversations, it is noise wearing one. The threshold is a default with the skipped count
 * disclosed, never a silent drop — and it applies to the recency scan only, so a conversation just
 * started is still readable by its own reference.
 */
const MIN_CONVERSATION_MESSAGES = 2

/**
 * Messages carried by one transcript page.
 *
 * Load-bearing, not decoration: the longest single message measured on the owner tenant is 93,890
 * characters, and two 75-KB read results took a whole turn down with a provider HTTP 400 on
 * 2026-08-26 (doc 40, ledger). 30 x 300 characters is ~9 KB worst case, and what the
 * page does not carry is reachable through the continuation token rather than lost.
 */
const MAX_TRANSCRIPT_MESSAGES = 30
const MAX_MESSAGE_EXCERPT_CHARS = 300
const NAMED_LINE_EXCERPT_CHARS = 100
// What is added around a page before it is handed over: the envelope of the read and the readable times of its passages,
// and per conversation in one line its source reference (twice) and readable times.
const NAMED_ENVELOPE_BYTES = 16_384, NAMED_LINE_EXTRA_BYTES = 320
/**
 * Characters of original text on one page: one message by its exact path, or a short conversation.
 * Same page size as sara.asset.text.read. Measured 2026-12-24: 16,277 of 16,318 messages fit, and
 * 12,000 characters plus the ~10-KB receipt stay below the 64-KB workspace_read budget.
 * Longer originals keep their continuation token.
 */
const MAX_MESSAGE_CHUNK_CHARS = 12_000
/** What the broker adds around a page and the local times its delivery adds. Measured 2026-12-30: at most 7.5 KB. */
const TRANSCRIPT_ENVELOPE_BYTES = 16_384
const MAX_THREAD_TITLE_CHARS = 160
/** Appended inside the text itself, so a reader who never looks at the flags still sees the cut. */
const TRUNCATION_MARK = ' […]'

/**
 * The only visibility a chat read serves, as an allow-list.
 *
 * All 674 threads across all tenants are `private` (measured 2026-08-28, doc 49 §3), so there is no
 * shared-thread case to design for. Written as an allow-list rather than as `visibility <> 'tenant'`
 * on purpose: if a new value ever appears, this shape must fail closed and stop serving it, not
 * discover it by serving it.
 */
const SERVED_THREAD_VISIBILITY = 'private'

/**
 * Message rows that are conversation, as an allow-list over three independent axes.
 *
 * - `role IN ('user','assistant')` — 86 `system` rows are prompt scaffolding, never conversation.
 * - `superseded_by_message_id IS NULL` — 67 of 2,147 messages are superseded edits.
 * - `semantic_type = 'plain'` — the other 113 rows are runtime chrome (`background_handoff` 69,
 *   `error_notice` 26, `evidence_research_handoff` 15, `runtime_status` 3).
 *
 * All three counts are measured (doc 49 §3) and all three exclusions are disclosed per read, so a
 * short transcript is never mistaken for a short conversation.
 */
const CONVERSATION_ROLES = ['user', 'assistant'] as const

export interface ChatThreadContext {
  type: string
  id: string | null
}

/**
 * The bounded preview of one conversation.
 *
 * An allow-list, and `agent_status` is deliberately not on it: whether the runtime is idle,
 * processing or yielding is a fact about the machine, not about what was discussed, and a read
 * surface that reports it invites the model to narrate its own plumbing back to the user.
 * `reasoning_content` is not on it either, at any depth — see `transcriptMessage`.
 */
export interface ChatThreadPreview extends Partial<typeof TEST_MATERIAL_FIELDS> {
  ref: string
  title: string | null
  created_at: string | null
  updated_at: string | null
  current_mode: string | null
  is_archived: boolean
  /** Conversation messages only: system rows, superseded edits and runtime chrome are not counted. */
  message_count: number
  /** Null when the thread carries no context, which is 447 of 456 threads on the owner tenant. */
  context: ChatThreadContext | null
}

export interface ChatTranscriptMessage extends Partial<typeof TEST_MATERIAL_FIELDS> {
  source_deleted?: true
  details?: string
  ref: string
  role: 'user' | 'assistant'
  speaker: 'owner' | 'owner_delegate' | 'agent' | 'sara' | 'tool' | 'machine'
  speaker_note?: string
  content: string
  created_at: string | null
  /** Present only when the excerpt was cut, and then the full length is stated next to it. */
  truncated?: true
  /** Exact source length in JavaScript UTF-16 code units. */
  content_chars?: number
  /** Use this with the same transcript record_ref as continuation_token to read exact content. */
  content_token?: string
  /** Exact half-open UTF-16 code-unit positions in the source message. */
  chunk_start?: number
  chunk_end?: number
  complete?: boolean
}

export interface ChatTranscriptRecord extends Omit<ChatThreadPreview, 'message_count'> {
  /** A point lookup does not enumerate the surrounding conversation. */
  message_count: number | null
  /** Current memory disposition of statements learned from these historical source messages. */
  knowledge_disposition?: Array<{
    source_message_ref: string; unit_ref: string; state: string;
    replacement_unit_ref: string | null; subject_ref: string;
    origin?: 'test'; origin_note?: string;
  }>
  messages: ChatTranscriptMessage[]
  messages_returned: number
  /** Content-free identity of the exact transcript read under the locked source revision. */
  source_page: {
    schema: 'sara.chat.transcript-page.v1'
    ref: string
    source_revision: string
  }
  /** Present for exact-content reads; completion then describes this message only. */
  read_scope?: 'message'
}

export interface ChatReadCoverage {
  shown_before?: number
  omitted_count?: number
  /** A selected-message read measures one message, not the conversation. */
  scope?: 'message'
  returned_count: number
  requested_count: number
  /** Rows matched the predicate beyond the returned window. */
  has_more: boolean
  /**
   * The scan reached the end of its own predicate rather than the scan ceiling, so the matched set
   * IS the filtered population. An empty result under an exhausted predicate is an honest negative.
   */
  predicate_exhausted: boolean
  negative_claims_allowed: boolean
  /** What the scan looked at, which is not what it returned. */
  examined_count: number
}

/**
 * Wall-clock of a chat read's stages, in milliseconds.
 *
 * Named for what this domain does rather than copied from another: both shapes are a thread
 * statement followed by a message statement, and those two ride different indexes
 * (`idx_chat_threads_tenant_owner_updated` and `idx_chat_messages_thread_id`). A single number
 * would hide which of the two moved.
 *
 * A type alias rather than an interface, deliberately: the broker carries stage timings as the open
 * `ReadAdapterStageTimings` record, and only an alias gets the implicit index signature assignment
 * needs. Zero means "this stage did not run", never "unknown".
 */
export type ChatReadStageTimings = {
  /** Opening the transaction until its callback runs: connection acquisition plus BEGIN. */
  pool_wait_ms: number
  /** Authorized thread census (or transcript head), including source validation. */
  thread_scan_ms: number
  /** The selected previews and message counts, or the transcript page and its census. */
  message_scan_ms: number
}

export interface ChatActivityMessageWindow {
  /** Exclusive lower and inclusive upper bounds on message creation time. */
  from: string
  through: string
}

export interface ChatThreadRecencyInput {
  tenantId: string
  /** The requesting user. Never optional, never widened to the tenant — see `ownerGate`. */
  ownerUserId: string
  /** Server-only, from the adapter when the whole conversation is already in the model input. */
  inContext?: string
  /** Server-only: conversations the broker already delivered in this list or search. */
  deliveredChats?: DeliveredMail
  title?: string
  count?: number
  continuationToken?: string
  /** Inclusive lower bound on `updated_at`. */
  since?: string
  /** Exclusive upper bound on `updated_at`. */
  until?: string
  activityMessageWindow?: ChatActivityMessageWindow
  includeArchived?: boolean
  signal?: AbortSignal
}

const CURRENT_CHAT_OMITTED = 'The current chat is not listed because it is already in front of you.'
const outsideContext = (input: ChatThreadRecencyInput) =>
  input.inContext ? sql`AND t.id <> ${input.inContext}::uuid` : sql``

// Literal title matching precedes both population counts and paging. Wildcards are ordinary characters.
const withTitle = (input: ChatThreadRecencyInput) =>
  input.title ? sql`AND strpos(lower(t.title), lower(${input.title})) > 0` : sql``

/** Read the issued revision for comparison. The position decoder authenticates it before use. */
function offsetTokenRevision(token: string): string | null {
  try {
    const revision = JSON.parse(Buffer.from(token.trim().split('.')[1] ?? '', 'base64url').toString('utf8')).r
    return typeof revision === 'string' ? revision : null
  } catch { return null }
}

export interface ChatTopicSearchInput extends ChatThreadRecencyInput {
  question: string
  topicTerms?: string[]
}

export interface ChatTopicSearchResult {
  threads: Array<ChatThreadPreview & Record<string, unknown>>
  executed_shape: 'chat.topic_search'
  coverage: ChatReadCoverage
  limitations: string[]
  continuation_token: string | null
  stage_timings: Record<string, number>
}

export interface ChatThreadRecencyResult {
  server_checkpoint?: ServerReadCheckpoint | null
  continuation_token: string | null
  schema: 'sara.read-gateway.chat.thread-recency.v1'
  executed_shape: 'chat.thread_recency'
  status: 'success'
  retrieval: {
    scan_ceiling: number
    min_conversation_messages: number
    include_archived: boolean
    since: string | null
    until: string | null
  }
  threads: ChatThreadPreview[]
  /** Threads inside the scan that hold fewer than `MIN_CONVERSATION_MESSAGES` exchanged messages. */
  skipped_short_thread_count: number
  coverage: ChatReadCoverage
  limitations: string[]
  stage_timings: ChatReadStageTimings
}

export interface ChatTranscriptContinuation {
  createdAt: string
  messageId: string
}

type ChatTranscriptReference =
  | { threadId: string; messageId?: string; anchorMessageId?: never }
  | { anchorMessageId: string; threadId?: never; messageId?: never }

export type ChatTranscriptInput = ChatTranscriptReference & {
  tenantId: string
  ownerUserId: string
  /** Read only the exact whole-conversation count; never infer it from the transcript page. */
  aggregateOnly?: boolean
  /** Opaque continuation from a prior page; verified after the current thread authorization gate. */
  continuationToken?: string | null
  activityMessageWindow?: ChatActivityMessageWindow
  signal?: AbortSignal
}

export interface ChatTranscriptResult {
  server_checkpoint?: ServerReadCheckpoint | null
  schema: 'sara.read-gateway.chat.transcript.v1'
  executed_shape: 'chat.transcript' | 'chat.transcript_count'
  status: 'success' | 'not_found'
  retrieval: { thread_ref: string; page_size: number; excerpt_chars: number; chunk_chars?: number }
  threads: ChatTranscriptRecord[]
  /** What the conversation allow-list left out of this thread, by reason. */
  excluded: { system: number; superseded: number; runtime_chrome: number } | null
  conversation_message_count: number | null
  continuation_token: string | null
  coverage: ChatReadCoverage
  limitations: string[]
  stage_timings: ChatReadStageTimings
}

type ChatThreadRow = {
  id: string
  title: string | null
  created_at: unknown
  updated_at: unknown
  current_mode: string | null
  is_archived: boolean | null
  context_type: string | null
  context_id: string | null
  has_delegate_message: boolean
  /** Exact PostgreSQL bigint decimal string. */
  transcript_revision: string
}

export type ChatRecencyDetail = ChatThreadRow & { activity_at?: string; message_count: number; position: number }

export type ChatTopicDetail = ChatThreadRow & {
  role: string; content: string; message_params: unknown; message_count: number
}

type ChatTranscriptRow = {
  source_deleted?: boolean
  review_answer?: boolean
  original_version?: string
  reply_details?: string | null
  id: string
  role: string
  content: string | null
  created_at: Date | string
  message_params: unknown
  /** Exact keyset timestamp, including PostgreSQL sub-millisecond precision. */
  cursor_at?: string
}

type ChatMessageCensusRow = {
  conversation_count: string | number
  system_count: string | number
  superseded_count: string | number
  runtime_chrome_count: string | number
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

/**
 * The thread id behind a chat record reference.
 *
 * `chat_thread:<uuid>` is the form every chat read emits, so it is the form this domain accepts; a
 * bare uuid is accepted rather than rejected on a technicality. Anything else fails loudly, because
 * a ref that silently resolves to nothing is how a transcript read comes back empty and gets read
 * as "we never discussed that".
 */
export function parseChatThreadRecordRef(value: string): string {
  const trimmed = value.trim()
  const withoutPrefix = trimmed.replace(/^chat_thread:/iu, '')
  if (UUID_PATTERN.test(withoutPrefix)) return withoutPrefix.toLowerCase()
  try {
    const link = resolveConfiguredSaraChatLink(new URL(trimmed))
    if (link?.conversationId && UUID_PATTERN.test(link.conversationId)) return link.conversationId.toLowerCase()
  } catch {
    // Invalid URLs remain invalid references; never fall back to a public fetch.
  }
  throw new Error('record_ref must be chat_thread:<uuid>, a bare uuid, or a configured SARA /chat?conversation=<uuid> link.')
}

export function parseChatTranscriptRecordRef(value: string): ChatTranscriptReference {
  const trimmed = value.trim()
  if (trimmed.startsWith('chat_message:')) {
    const id = trimmed.slice('chat_message:'.length)
    if (!UUID_PATTERN.test(id)) throw new Error('record_ref must use chat_message:<uuid> to read around a message.')
    return { anchorMessageId: id.toLowerCase() }
  }
  const [thread, message, ...extra] = trimmed.split(/\s*\/\s*/)
  if (!extra.length && thread?.startsWith('chat_thread:') && message?.startsWith('chat_message:')) {
    const messageId = message.slice('chat_message:'.length)
    if (UUID_PATTERN.test(messageId)) {
      return { threadId: parseChatThreadRecordRef(thread), messageId: messageId.toLowerCase() }
    }
  }
  const threadId = parseChatThreadRecordRef(value)
  // Only an already validated, configured conversation URL can have a query.
  // Never widen an ambiguous message selection to the entire conversation.
  if (trimmed.includes('?')) {
    const messages = new URL(trimmed).searchParams.getAll('message')
    if (messages.length === 1 && UUID_PATTERN.test(messages[0]!))
      return { threadId, messageId: messages[0]!.toLowerCase() }
    if (messages.length) throw new Error('record_ref must name exactly one message UUID in the SARA link.')
  }
  return { threadId }
}

type SelectedChatMessageContinuation = {
  messageId: string
  contentHash: string
  offset: number
}

function contentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function transcriptSourcePage(input: {
  threadId: string
  sourceRevision: string
  rows: readonly ChatTranscriptRow[]
  chunk?: { start: number; end: number }
  readScope?: 'page' | 'count'
}): ChatTranscriptRecord['source_page'] {
  const source = JSON.stringify({
    schema: 'sara.chat.transcript-page.v1',
    thread_id: input.threadId.toLowerCase(),
    source_revision: input.sourceRevision,
    read_scope: input.chunk ? 'message' : (input.readScope ?? 'page'),
    messages: input.rows.map((row) => ({
      id: row.id.toLowerCase(),
      content_sha256: contentHash(typeof row.content === 'string' ? row.content : ''),
      ...(input.chunk ? { chunk_start: input.chunk.start, chunk_end: input.chunk.end } : {}),
    })),
  })
  return {
    schema: 'sara.chat.transcript-page.v1',
    ref: `chat_transcript_page:${contentHash(source)}`,
    source_revision: input.sourceRevision,
  }
}

export interface ChatTranscriptCursorContext {
  tenantId: string
  actorId: string
  threadId: string
  anchorMessageId?: string
  /** Exact opaque revision from the current authorized thread row. */
  revision: string
}

function chatTranscriptCursorClaims(context: ChatTranscriptCursorContext) {
  return {
    scope: { tenantId: context.tenantId, actorId: context.actorId },
    adapter: 'chat' as const,
    shape: 'chat.transcript',
    revision: context.revision,
    binding: readCursorBinding({
      threadId: context.threadId.toLowerCase(),
      ...(context.anchorMessageId ? { anchorMessageId: context.anchorMessageId } : {}),
      visibility: SERVED_THREAD_VISIBILITY,
      roles: CONVERSATION_ROLES,
      supersededByMessageId: null,
      semanticType: 'plain',
      orderBy: ['created_at', 'id'],
      direction: 'asc',
    }),
  }
}

function chatMessageCursorClaims(
  context: ChatTranscriptCursorContext,
  message: { messageId: string; contentHash: string }
) {
  return {
    scope: { tenantId: context.tenantId, actorId: context.actorId },
    adapter: 'chat' as const,
    shape: 'chat.transcript.message-content',
    revision: context.revision,
    binding: readCursorBinding({
      kind: 'message-content',
      threadId: context.threadId.toLowerCase(),
      // The broker follows excerpt continuations under the same record_ref as their page.
      ...(context.anchorMessageId ? { anchorMessageId: context.anchorMessageId } : {}),
      messageId: message.messageId.toLowerCase(),
      contentHash: message.contentHash,
    }),
  }
}

/** Marks the token of a page that was ranked by words alone. */
const WORDS_ONLY_PAGE = 1

const LEGACY_CHAT_TRANSCRIPT_RESTART_MESSAGE =
  'workspace_read continuation_token is an older unauthenticated chat transcript token and cannot be resumed safely; omit continuation_token and re-read the conversation from the beginning.'

/**
 * A transcript continuation token, authenticated to the tenant and actor, and bound to this thread
 * and the exact fixed transcript query.
 *
 * The shared read-cursor codec keeps tenant and actor in the MAC rather than the body. The gateway
 * first authorizes the current thread. The signed revision lets the reader disclose a change
 * without losing the keyset. A selected message must still match its signed content hash.
 */
export function encodeChatTranscriptContinuation(input: {
  tenantId: string
  actorId: string
  threadId: string
  anchorMessageId?: string
  revision: string
  createdAt: string
  messageId: string
}): string {
  return encodeReadCursor({
    ...chatTranscriptCursorClaims(input),
    position: { at: input.createdAt, id: input.messageId },
  })
}

export function encodeChatMessageContinuation(input: ChatTranscriptCursorContext & {
  messageId: string
  hash: string
  offset: number
}): string {
  const claims = chatMessageCursorClaims(input, { messageId: input.messageId, contentHash: input.hash })
  const signedOffset = encodeReadOffsetCursor({
    ...claims,
    // The sole source item is the message; `character` is its UTF-16 content offset.
    position: { offset: 0, character: input.offset },
  })
  return `m1.${input.messageId.toLowerCase()}.${input.hash}.${signedOffset}`
}

export function decodeChatTranscriptContinuation(
  token: string,
  context: ChatTranscriptCursorContext
): {
  threadId: string
  changedSince?: string
} & (
  | { after: ChatTranscriptContinuation }
  | { message: { messageId: string; contentHash: string; offset: number } }
) {
  const trimmed = token.trim()
  const issued = offsetTokenRevision(trimmed.startsWith('m1.') ? trimmed.split('.').slice(3).join('.') : trimmed)
  const original = { ...context, revision: issued ?? context.revision }
  const thread = { threadId: context.threadId.toLowerCase(),
    ...(issued !== null && issued !== context.revision ? { changedSince: issued } : {}) }

  if (trimmed.startsWith('m1.')) {
    const parts = trimmed.split('.')
    const messageId = parts[1]
    const contentHash = parts[2]
    const innerToken = parts.slice(3).join('.')
    if (
      parts.length !== 6 ||
      !messageId ||
      !UUID_PATTERN.test(messageId) ||
      !contentHash ||
      !/^[0-9a-f]{64}$/u.test(contentHash)
    ) {
      throw readCursorStaleError('continuation_token', 'malformed')
    }

    const position = decodeReadOffsetCursor({
      ...chatMessageCursorClaims(original, {
        messageId: messageId.toLowerCase(),
        contentHash,
      }),
      token: innerToken,
      field: 'continuation_token',
      messages: { legacy: LEGACY_CHAT_TRANSCRIPT_RESTART_MESSAGE },
    })
    if (position.offset !== 0) {
      throw readCursorStaleError('continuation_token', 'malformed')
    }
    return {
      ...thread,
      message: {
        messageId: messageId.toLowerCase(),
        contentHash,
        offset: position.character,
      },
    }
  }

  // All other inputs go through the authenticated keyset decoder. Old unsigned JSON cursors are
  // recognized there as typed legacy restarts, but only after the gateway has authorized the thread.
  const position = decodeReadCursor({
    ...chatTranscriptCursorClaims(original),
    token: trimmed,
    field: 'continuation_token',
    messages: { legacy: LEGACY_CHAT_TRANSCRIPT_RESTART_MESSAGE },
  })
  return {
    ...thread,
    after: { createdAt: position.at, messageId: position.id },
  }
}

/** Whole milliseconds since `startedAt`. Never negative, so a clock step cannot produce a lie. */
function elapsedMs(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt)
}

function newStageTimings(): ChatReadStageTimings {
  return { pool_wait_ms: 0, thread_scan_ms: 0, message_scan_ms: 0 }
}

function safeIso(value: unknown): string | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null
  if (typeof value === 'string') {
    const parsed = new Date(value)
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null
  }
  return null
}

function asCount(value: string | number | null | undefined): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? '0'), 10)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Bounds a chat recency read to the same window the typed schema advertises.
 * An out-of-range count is clamped rather than rejected; the executed value is reported back.
 */
function chatThreadReadCount(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_CHAT_THREAD_READ_COUNT
  return Math.min(Math.max(Math.trunc(value as number), 1), MAX_CHAT_THREAD_READ_COUNT)
}

function boundedTitle(value: string | null): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  return trimmed.length > MAX_THREAD_TITLE_CHARS
    ? `${cutText(trimmed, 0, MAX_THREAD_TITLE_CHARS)}${TRUNCATION_MARK}`
    : trimmed
}

/**
 * The context block, or null.
 *
 * `none` and NULL are the same fact — no context — and 447 of 456 threads carry one of them. Two
 * keys of noise per record, thirty records deep, is a measurable share of a page that exists to
 * carry conversation.
 */
function threadContext(row: ChatThreadRow): ChatThreadContext | null {
  const type = row.context_type
  if (typeof type !== 'string' || type.length === 0 || type === 'none') return null
  return { type, id: row.context_id }
}

export function isTestThreadTitle(title: string | null): boolean {
  return /^TEST(?:\s|$)/u.test(title ?? '')
}

export type ChatNewsRow = { ref: string; title: string | null; created_at: string | null; updated_at: string | null; fresh: boolean; test: boolean }

function isTestMessage(row: Pick<ChatTranscriptRow, 'role' | 'message_params'>, testThread: boolean): boolean {
  return testThread || (chatMessageSenderAt(row, null) === 'owner_delegate' && !isGuestMessage(row))
}

function chatSpeaker(
  row: Pick<ChatTranscriptRow, 'role' | 'created_at' | 'message_params'>,
  cutoff: Date | null,
): Pick<ChatTranscriptMessage, 'speaker' | 'speaker_note'> {
  switch (chatMessageSenderAt(row, cutoff)) {
    case 'owner':
    case 'owner_attributed':
      return { speaker: 'owner' }
    case 'owner_delegate':
      return {
        speaker: 'owner_delegate',
        speaker_note: isGuestMessage(row)
          ? `Message from the guest ${chatMessageSenderRole(row)}; not said by the owner.`
          : "Test message an agent sent on the owner's behalf under the owner's login; not said by the owner.",
      }
    case 'agent': {
      const role = chatMessageSenderRole(row)
      return { speaker: 'agent', speaker_note: role ? `Message from an agent (${role})` : 'Message from an agent' }
    }
    case 'self':
      return { speaker: 'sara' }
    case 'tool':
      return { speaker: 'tool' }
    case 'machine':
      return { speaker: 'machine', speaker_note: 'System message; not said by the owner.' }
  }
}

function threadPreview(row: ChatThreadRow, messageCount: number): ChatThreadPreview {
  return {
    ref: `chat_thread:${row.id}`,
    title: boundedTitle(row.title),
    created_at: safeIso(row.created_at),
    updated_at: safeIso(row.updated_at),
    current_mode: row.current_mode,
    is_archived: row.is_archived === true,
    message_count: messageCount,
    context: threadContext(row),
    ...(isTestThreadTitle(row.title) || row.has_delegate_message ? TEST_MATERIAL_FIELDS : {}),
  }
}

/**
 * One conversation message, projected.
 *
 * `content` only. `reasoning_content` is the model's scratchpad rather than something anyone said,
 * and `used_snippets`/`sources` are tool bookkeeping; none of the three is selected by any statement
 * in this file, so no projection here can leak them by omission.
 */
function transcriptMessage(
  row: ChatTranscriptRow,
  context: ChatTranscriptCursorContext,
  testThread: boolean,
  senderCutoff: Date | null,
  complete: boolean,
  createdAt = safeIso(row.created_at),
): ChatTranscriptMessage {
  const content = typeof row.content === 'string' ? row.content : ''
  const message: Omit<ChatTranscriptMessage, 'content'> = {
    ...(row.source_deleted && { source_deleted: true as const }),
    ref: `chat_message:${row.id}`,
    role: row.role === 'assistant' ? 'assistant' : 'user',
    ...chatSpeaker(row, senderCutoff),
    created_at: createdAt,
    ...(isTestMessage(row, testThread) ? TEST_MATERIAL_FIELDS : {}),
  }
  if (complete || content.length <= MAX_MESSAGE_EXCERPT_CHARS) {
    return { ...message, content: row.source_deleted ? markedAnswer(content, true) : content, ...(complete && row.reply_details ? { details: row.reply_details } : {}) }
  }
  const excerpt = `${cutText(content, 0, MAX_MESSAGE_EXCERPT_CHARS)}${TRUNCATION_MARK}`
  return {
    ...message,
    content: row.source_deleted ? markedAnswer(excerpt, true) : excerpt,
    truncated: true,
    content_chars: content.length,
    content_token: encodeChatMessageContinuation({
      ...context,
      messageId: row.id,
      hash: contentHash(content),
      offset: 0,
    }),
  }
}

function roleArray() {
  return sql`ARRAY[${sql.join(CONVERSATION_ROLES.map((role) => sql`${role}`))}]::text[]`
}

const conversationMessage = sql`m.role = ANY(${roleArray()}) AND m.deleted_at IS NULL
  AND m.superseded_by_message_id IS NULL AND m.semantic_type = 'plain'`

// A message gate authorizes the carrier only. Re-open cited originals under
// the same snapshot before returning text, hashes, excerpts or continuations.
// Keep source cards out of message projections. Only the receipt reader
// distinguishes unbound text from an answer derived from broker evidence.
const needsReview = sql`(m.role='assistant')`
async function withheldAnswers(trx: Kysely<Database>, tenant: string, owner: string, ids: string[], marks?: Set<string>) {
  if (!ids.length) return new Set<string>()
  const { withheldHistoryAnswers } = await import('../../ai-employees/canonical/start/previousEvidence')
  const { value, sourceDeleted } = await collectingSourceDeleted(() =>
    withheldHistoryAnswers(trx as Transaction<Database>, tenant, owner, ids))
  noteSourceDeleted(sourceDeleted)
  sourceDeleted.forEach(id => marks?.add(id))
  return new Set(value.keys())
}

function aiVisibleChatMessage(tenantId: string, owner: string) {
  return sql`m.ai_context_enabled = true AND NOT EXISTS (
    SELECT 1 FROM public.object_ref withheld
    WHERE withheld.tenant_id = ${tenantId}::uuid AND ${withheldChatSource(owner)}
      AND ((withheld.object_type = 'chat_message' AND withheld.object_id = m.id)
        OR (withheld.object_type = 'chat_thread' AND withheld.object_id = m.thread_id))
  ) AND NOT (m.role = 'user' AND m.message_params ? 'copied_from' AND ${originalClosed(sql`m`, sql`${tenantId}::uuid`)})`
}

function activityChatMessage(tenantId: string, owner: string, window: ChatActivityMessageWindow) {
  return sql`${aiVisibleChatMessage(tenantId, owner)} AND length(m.content) > 0
    AND m.created_at > ${window.from}::timestamptz AND m.created_at <= ${window.through}::timestamptz`
}

const chatReadMessageParams = sql`jsonb_build_object('sender', m.message_params->'sender', 'origin', m.message_params->'origin') AS message_params`

const hasDelegateMessage = sql`EXISTS (
  SELECT 1 FROM public.chat_messages delegate
  WHERE delegate.thread_id = t.id
    AND delegate.role = ANY(${roleArray()}) AND delegate.semantic_type = 'plain'
    AND delegate.deleted_at IS NULL AND delegate.superseded_by_message_id IS NULL
    AND delegate.ai_context_enabled = true
    AND ((delegate.message_params->'sender'->>'class' = 'owner_delegate'
        AND delegate.message_params->'sender'->>'guest' IS NULL)
      OR (delegate.role = 'user' AND delegate.message_params->'sender' IS NULL
        AND delegate.message_params->>'origin' IN ('acceptance','lane_test')))
    AND NOT EXISTS (
      SELECT 1 FROM public.object_ref withheld
      WHERE withheld.tenant_id = t.tenant_id
        AND ${withheldChatSource(sql`t.owner_user_id`)}
        AND ((withheld.object_type = 'chat_message' AND withheld.object_id = delegate.id)
          OR (withheld.object_type = 'chat_thread' AND withheld.object_id = t.id))
    )
) AS has_delegate_message`

/**
 * The canonical chat-history reader for `workspace_read`.
 *
 * Two reviewed shapes over the user's own conversations, each in its own bounded transaction with
 * the plan-cache setting the other read gateways needed: a generic plan over a small
 * tenant-partitioned table is the pathology that took email reads from 5.6 ms to seconds
 * (#0701/#0702, merged as 7f9421b44), and nothing about these two tables makes them immune.
 *
 * **The actor gate is the whole design.** `chat_messages` has no `tenant_id`; every read is joined
 * through its tenant-scoped thread and excludes soft-deleted messages. It has no
 * owner column; the tenant AND the requesting user both live on `chat_threads`. Three distinct
 * owners share the measured tenant, so a tenant-only filter reads another person's private
 * conversations. Every statement in this file therefore either carries
 * `tenant_id = $tenant AND owner_user_id = $owner AND visibility = 'private'`, or runs inside the
 * same transaction as a statement that already established that gate for the exact `thread_id` it
 * keys on. There is no third case, and adding one is how this domain becomes a data leak.
 */
export class ChatReadGatewayService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async memoryReceipt(input: ChatMemoryReceiptReadInput): Promise<ChatMemoryReceiptReadResult | null> {
    const outcomes = await readRecordedChatMemoryPass(this.db, input)
    if (!outcomes) return null
    const claims = {
      scope: { tenantId: input.tenantId, actorId: input.userId },
      adapter: 'chat' as const,
      shape: 'chat.memory_receipt',
      binding: readCursorBinding({ jobId: input.jobId, threadId: input.threadId }),
      revision: contentHash(JSON.stringify(outcomes)),
    }
    let { offset, character } = input.continuationToken
      ? decodeReadOffsetCursor({ ...claims, token: input.continuationToken, field: 'continuation_token' })
      : { offset: 0, character: 0 }
    const records: Array<Record<string, unknown>> = []
    const fits = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8') + KNOWLEDGE_BROKER_ENVELOPE_BYTES
      <= metadataMap.workspace_read.max_result_bytes
    while (offset < outcomes.length) {
      const item = outcomes[offset]!
      const record = { entry: offset + 1, ...item, instruction_authority: false }
      if (character === 0 && fits([...records, record])) {
        records.push(record)
        offset++
        continue
      }
      if (records.length) break
      const points = Array.from(item.value ?? '')
      const end = Math.min(points.length, character + MAX_MESSAGE_CHUNK_CHARS)
      records.push({ ...record, value: points.slice(character, end).join(''), value_fragment: true,
        character_offset: character, value_complete: end === points.length })
      if (end === points.length) {
        offset++
        character = 0
      } else {
        character = end
      }
      break
    }
    return { records, total: outcomes.length, nextToken: offset < outcomes.length
      ? encodeReadOffsetCursor({ ...claims, position: { offset, character } }) : null }
  }

  /** Same admitted retirement metadata for transcript and current source-disclosure proofs. */
  private async readKnowledgeDispositions(trx: Transaction<Database>, input: {
    tenantId: string; ownerUserId: string; messageIds: string[]
  }) {
    if (!input.messageIds.length) return []
    const result = await collectRepositoryPages(after => readChatKnowledgeDispositionsPage(trx, input, after))
    return result.rows
  }

  private sourceMessageIds(input: { userId: string; recordRefs: string[] }) {
    if (!input.userId) throw new Error('Chat source titles require an owner')
    const ids = [...new Set(input.recordRefs)].map(ref => {
      const id = ref.replace(/^chat_message:/iu, '')
      if (!UUID_PATTERN.test(id)) throw new Error('Expected chat_message:<uuid>')
      return id.toLowerCase()
    })
    return ids
  }

  private readableSourceMessages(input: { tenantId: string; userId: string }, ids: string[]) {
    return sql`
        FROM public.chat_messages m JOIN public.chat_threads t ON t.id=m.thread_id
        WHERE t.tenant_id=${input.tenantId}::uuid AND t.owner_user_id=${input.userId}::uuid
          AND t.visibility=${SERVED_THREAD_VISIBILITY} AND m.id=ANY(${sql`ARRAY[${sql.join(ids.map(id => sql`${id}::uuid`))}]::uuid[]`})
          AND m.role=ANY(${roleArray()}) AND m.semantic_type='plain'
          AND m.deleted_at IS NULL
          AND m.superseded_by_message_id IS NULL AND m.ai_context_enabled=true
          AND (m.role='assistant' OR length(m.content)>0)
          AND NOT EXISTS(SELECT 1 FROM public.object_ref withheld
            WHERE withheld.tenant_id=t.tenant_id AND (
              (withheld.object_type='chat_message' AND withheld.object_id=m.id)
              OR (withheld.object_type='chat_thread' AND withheld.object_id=t.id))
              AND ${withheldChatSource(sql`t.owner_user_id`)})
    `
  }

  /** The references the reader may not see now, all named by one check. Reuses the writer's exact authority and
   * transaction when rechecking stored program evidence. */
  async refusedSourceRefs(input: {
    tenantId: string; userId: string; recordRefs: string[]; signal?: AbortSignal
  }): Promise<string[]> {
    input.signal?.throwIfAborted()
    const ids = this.sourceMessageIds(input)
    if (!ids.length) return []
    const check = async (trx: Transaction<Database>) => {
      const { rows } = await sql<{ id: string; review: boolean }>`
        SELECT m.id, ${needsReview} AS review
        ${this.readableSourceMessages(input, ids)}
      `.execute(trx)
      input.signal?.throwIfAborted()
      const hidden = await withheldAnswers(trx, input.tenantId, input.userId, rows.filter(row => row.review).map(row => row.id))
      const readable = new Set(rows.flatMap(row => hidden.has(row.id) ? [] : [row.id]))
      return [...new Set(input.recordRefs)].filter(ref => !readable.has(ref.replace(/^chat_message:/iu, '').toLowerCase()))
    }
    if (this.db.isTransaction) return check(this.db as Transaction<Database>)
    return this.db.transaction().setAccessMode('read only').execute(async trx => {
      await this.applyChatReadTransactionSettings(trx)
      return check(trx)
    })
  }

  /** Exact body-free source titles; conversation eligibility is identical to transcript reads. */
  async readSourceTitleMetadata(input: {
    tenantId: string; userId: string; recordRefs: string[]; signal?: AbortSignal
    /** Internal disclosure proof; no source body is returned by this projection. */
    includeContentHash?: boolean
    includeThreadId?: boolean
  }): Promise<Array<Record<string, unknown>>> {
    const ids = this.sourceMessageIds(input)
    if (!ids.length) return []
    return readInDatabaseTransaction(this.db, async (trx, owned) => {
      if (owned) await this.applyChatReadTransactionSettings(trx)
      input.signal?.throwIfAborted()
      const rows = await sql<{ id: string; thread_title: string | null; role: string; review_answer: boolean; created_at: unknown; content?: string; thread_id?: string }>`
        SELECT m.id, t.title AS thread_title, m.role, m.created_at, ${needsReview} AS review_answer
          ${input.includeThreadId ? sql`, t.id AS thread_id` : sql``}
          ${input.includeContentHash ? sql`, m.content` : sql``}
        ${this.readableSourceMessages(input, ids)}
        ORDER BY m.created_at,m.id
      `.execute(trx)
      input.signal?.throwIfAborted()
      const marks = new Set<string>()
      const hidden = await withheldAnswers(trx, input.tenantId, input.userId,
        rows.rows.filter(row => row.review_answer).map(row => row.id), marks)
      const visible = rows.rows.filter(row => !hidden.has(row.id))
      const dispositions = input.includeContentHash ? await this.readKnowledgeDispositions(trx, {
        tenantId: input.tenantId, ownerUserId: input.userId, messageIds: visible.map(row => row.id),
      }) : []
      return visible.map(row => ({ ref: `chat_message:${row.id}`, thread_title: row.thread_title,
        role: row.role, created_at: safeIso(row.created_at),
        ...(marks.has(row.id) && { source_deleted: true }),
        ...(input.includeThreadId ? { thread_id: row.thread_id } : {}),
        ...(input.includeContentHash ? {
          content_hash: createHash('sha256').update(row.content ?? '').digest('hex'),
          disposition_hash: createHash('sha256').update(JSON.stringify(dispositions.filter(item =>
            item.source_message_ref === `chat_message:${row.id}`))).digest('hex'),
        } : {}) }))
    }, 'read committed')
  }

  // V1 advances the thread revision for every message write, including moves
  // and deletes. The visible thread set also covers changes to private
  // bindings, categories and ownership. Withholding changes without a message
  // write, so compare those versions separately. A recency list keeps its order
  // for the further pages of one turn while this key is unchanged.
  // Never publish or persist this transaction-local invalidation key.
  private sourceVersionQuery(input: ChatThreadRecencyInput) {
    return sql<{ chat_scope: string }>`
      WITH versions AS (
        SELECT 't' AS kind, t.id, t.xmin AS version
        FROM public.chat_threads t
        WHERE t.tenant_id = ${input.tenantId}::uuid AND t.owner_user_id = ${input.ownerUserId}::uuid
          AND t.visibility = ${SERVED_THREAD_VISIBILITY} AND ${ordinaryChatThreadVisibility('t', 'projected')}
          AND ${uncategorizedChatThread('t')}
          ${outsideContext(input)}
        UNION ALL
        SELECT 'p', withheld.id, withheld.xmin FROM public.object_ref withheld
        WHERE withheld.tenant_id = ${input.tenantId}::uuid AND withheld.object_type IN ('chat_message','chat_thread')
          AND ${withheldChatSource(input.ownerUserId)}
      )
      SELECT encode(sha256(convert_to(coalesce(string_agg(kind || id::text || version::text, ',' ORDER BY kind,id),''),'UTF8')),'hex') as chat_scope
      FROM versions`
  }

  private async sourceVersion(trx: Kysely<Database>, input: ChatThreadRecencyInput) {
    const { rows } = await sql<{ chat_scope: string }>`WITH ${projectedProactiveBindings(this.db, input.tenantId)}
      SELECT chat_scope FROM (${this.sourceVersionQuery(input)}) source_version`.execute(trx)
    return rows[0]!.chat_scope
  }

  /** Which of these conversations are test material, by the rule that marks them. Looks only at the given ones. */
  private async testThreads(trx: Kysely<Database>, input: { tenantId: string; ownerUserId: string }, ids: string[]) {
    if (!ids.length) return new Set<string>()
    const { rows } = await sql<{ id: string; title: string | null; has_delegate_message: boolean }>`
      SELECT t.id, t.title, ${hasDelegateMessage} FROM public.chat_threads t
      WHERE t.tenant_id=${input.tenantId}::uuid AND t.owner_user_id=${input.ownerUserId}::uuid
        AND t.id=ANY(${ids}::uuid[])`.execute(trx)
    return new Set(rows.filter(row => isTestThreadTitle(row.title) || row.has_delegate_message).map(row => row.id))
  }

  /** Search the actor's own current visible conversation text, without a short-chat threshold.
   * Archived chats participate by default. Results only discover sources; transcript remains
   * the single complete-content read path. Every matching thread remains reachable by cursor.
   */
  async topicSearch(input: ChatTopicSearchInput): Promise<ChatTopicSearchResult> {
    input.signal?.throwIfAborted()
    if (!input.question.trim()) throw new Error('Chat topic search requires question.')
    const count = chatThreadReadCount(input.count)
    const includeArchived = input.includeArchived !== false
    const since = input.since ?? null, until = input.until ?? null
    const turn = getChatTurnSnapshotScope()
    const originTurnId = turn?.tenantId === input.tenantId && turn.threadId !== input.inContext ? turn.turnId : null
    // The question being answered matches itself best and says nothing the reader does not have in front of it.
    // Without full history (for example a proactive wake), earlier messages remain searchable.
    const beforeThisTurn = originTurnId ? sql`WHERE NOT EXISTS (SELECT 1 FROM public.chat_turn turn
        JOIN public.chat_messages asked ON asked.id=turn.user_message_id
        WHERE turn.tenant_id=${input.tenantId}::uuid AND turn.id=${originTurnId}::uuid
          AND ranked.id=turn.thread_id AND ranked.message_created_at>=asked.created_at)` : sql``
    const claims = { scope: { tenantId: input.tenantId, actorId: input.ownerUserId },
      adapter: 'chat' as const, shape: 'chat.topic_search', binding: readCursorBinding({
        question: input.question, topicTerms: input.topicTerms ?? [], since, until, includeArchived,
        ...(input.title ? { title: input.title } : {}),
      }) }
    // Every page ranks the current content in its own snapshot, so new and withdrawn content is seen without a second
    // check. The token carries what protects a further page: who asked what, the ranking it belongs to and its place.
    // None of that gets older, so it does not expire.
    const token = input.continuationToken, issued = token ? offsetTokenRevision(token) : null
    const signed = token ? decodeReadOffsetCursor({ ...claims, revision: issued, token, field: 'continuation_token' })
      : { offset: 0, character: 0 }
    if (signed.character > WORDS_ONLY_PAGE) throw readCursorStaleError('continuation_token', 'malformed')
    // A continuation stays in the ranking that issued it.
    const continuesWords = signed.character === WORDS_ONLY_PAGE
    const provider = new PreparedRetrievalBranchProvider(this.db)
    const preparationStartedAt = Date.now()
    const wordPreparation = provider.prepareChatQuestionRanking({
      tenantId: input.tenantId, userId: input.ownerUserId, question: input.question,
      topicTerms: input.topicTerms, signal: input.signal, semantic: false,
    })
    let semanticTimedOut = false
    let semanticUsed = false
    let semanticMs = 0, wordMs = 0, embeddingMs = 0
    const embeddingTimings: Record<string, number> = {}
    const budgetMs = getChatReadStatementTimeoutMs()
    const semanticStop = new AbortController()
    const semanticSignal = AbortSignal.any([
      semanticStop.signal, ...(input.signal ? [input.signal] : []),
    ])
    // Runtime lookup and provider accounting borrow a separate lease from the word read.
    // Observe rejection immediately even if the word stage fails or consumes the budget.
    const semanticPreparation = continuesWords
      ? Promise.resolve({ value: null, error: null }) : withStepTimings(embeddingTimings, () => timeStepAwait('chat_topic_embedding_ms', () =>
        withIndependentDatabaseConnectionScope(() => provider.prepareChatQuestionRanking({
          tenantId: input.tenantId, userId: input.ownerUserId, question: input.question,
          topicTerms: input.topicTerms, signal: semanticSignal, originTurnId,
        }))
      )).then(value => { embeddingMs = value.embeddingMs; return { value, error: null } },
        (error: unknown) => { embeddingMs = Date.now() - preparationStartedAt; return { value: null, error } })
    const wordsOnly = await wordPreparation.catch(error => { semanticStop.abort(error); throw error })
    // Start the semantic budget after the word read, as before parallel preparation.
    const queryStartedAt = Date.now()
    const budget = AbortSignal.timeout(budgetMs)
    budget.addEventListener('abort', () => semanticStop.abort(budget.reason), { once: true })
    let ranking = wordsOnly
    const limitations = [...wordsOnly.limitations]
    if (input.inContext) limitations.push(CURRENT_CHAT_OMITTED)
    // Keep the authorization and source contents in the ranking snapshot. Thread
    // metadata is needed only for threads that actually have a ranked message.
    // A word query can match thousands of messages while the planner
    // estimates a handful. Look up their threads by key to avoid replaying
    // all matching messages for every thread. For direct vector additions
    // retain the unrestricted join order, including the full-archive case.
    const eligible = (candidatePredicate: RawBuilder<unknown>, score?: RawBuilder<unknown>) => sql`SELECT
        t.id, t.transcript_revision::text AS transcript_revision,
        m.id AS message_id, m.created_at AS message_created_at
        ${score ? sql`, ${score} AS word_score` : sql``}
        FROM public.chat_messages m
        ${score ? sql`JOIN LATERAL (
          SELECT id, tenant_id, owner_user_id, visibility, assigned_agent_id, category,
                 transcript_revision, is_archived, updated_at, title
          FROM public.chat_threads WHERE id=m.thread_id OFFSET 0
        ) t ON true` : sql`JOIN public.chat_threads t ON t.id=m.thread_id`}
        WHERE ${ownerChatTopicSourcePredicate({ tenantId: input.tenantId, userId: input.ownerUserId,
          threadAlias: 't', messageAlias: 'm', bindingSource: 'projected' })}
          ${outsideContext(input)}
          ${withTitle(input)}
          ${includeArchived ? sql`` : sql`AND NOT t.is_archived`}
          ${since ? sql`AND t.updated_at>=${since}::timestamptz` : sql``}
          ${until ? sql`AND t.updated_at<${until}::timestamptz` : sql``}
          AND ${candidatePredicate}`
    type RankedRow = ChatRankedMessage
    // Rank without loading contents: every write to a message moves its thread's
    // transcript_revision, which is the identity of the ranked population.
    const run = async (trx: Kysely<Database>, semantic: boolean) => (await sql<RankedRow>`
      WITH ${projectedProactiveBindings(this.db, input.tenantId)}
      SELECT ranked.id,ranked.transcript_revision,ranked.message_id,ranked.message_created_at,
        ranked.word_score,ranked.semantic_score,ranked.generation,ranked.ranking_score,ranked.matching_chunk,
        EXISTS (SELECT FROM public.chat_messages m WHERE m.id=ranked.message_id AND ${needsReview}) AS review_answer
      FROM (${(semantic ? ranking : wordsOnly).query(eligible, { semantic })}) ranked ${beforeThisTurn}
      ORDER BY ranked.ranking_score DESC,ranked.message_created_at DESC,ranked.message_id`.execute(trx)).rows
    // Load the original and the thread facts only for the conversations of this page.
    // The delegate flag includes empty messages, while the message count does
    // not. Compute both once per thread. The ranking already checked the
    // thread NoAI gate in this same snapshot, including archived visibility.
    const load = async (trx: Kysely<Database>, page: RankedRow[]) => page.length
      ? (await sql<ChatTopicDetail>`
      WITH per_thread AS MATERIALIZED (
        SELECT cm.thread_id, count(*) FILTER (WHERE octet_length(cm.content)>0)::int AS message_count,
          bool_or((cm.message_params->'sender'->>'class' = 'owner_delegate'
              AND cm.message_params->'sender'->>'guest' IS NULL)
            OR (cm.role='user' AND cm.message_params->'sender' IS NULL
              AND cm.message_params->>'origin' IN ('acceptance','lane_test'))) IS TRUE AS has_delegate_message
        FROM public.chat_messages cm
        WHERE cm.thread_id=ANY(${page.map(row => row.id)}::uuid[]) AND cm.role=ANY(${roleArray()}) AND cm.semantic_type='plain'
          AND cm.deleted_at IS NULL AND cm.superseded_by_message_id IS NULL AND cm.ai_context_enabled
          AND NOT EXISTS(SELECT 1 FROM public.object_ref withheld
            WHERE withheld.tenant_id=${input.tenantId}::uuid AND withheld.object_type='chat_message'
              AND withheld.object_id=cm.id AND ${withheldChatSource(input.ownerUserId)})
        GROUP BY cm.thread_id
      )
      SELECT t.id,m.content,t.title,t.created_at,t.updated_at,t.current_mode,t.is_archived,t.context_type,t.context_id,
        m.role, ${chatReadMessageParams}, per_thread.message_count,per_thread.has_delegate_message
      FROM public.chat_messages m JOIN public.chat_threads t ON t.id=m.thread_id
        AND t.tenant_id=${input.tenantId}::uuid AND t.owner_user_id=${input.ownerUserId}::uuid
      JOIN per_thread ON per_thread.thread_id=t.id
      WHERE m.id=ANY(${page.map(row => row.message_id)}::uuid[])
      ORDER BY m.id`.execute(trx)).rows : []
    const orderFor = async (trx: Transaction<Database>, semantic: boolean): Promise<ChatTopicOrder> => {
      const rankingIdentity = semantic ? ranking.rankingIdentity : wordsOnly.rankingIdentity
      const found = await run(trx, semantic)
      // What is left of the meaning search's budget is for the ranking. Everything after it has the time of every chat read.
      await this.applyChatReadTransactionSettings(trx, 'auto')
      const testThreads = await this.testThreads(trx, input, [...new Set(found.map(row => row.id))])
      const ranked = [...found.filter(row => !testThreads.has(row.id)), ...found.filter(row => testThreads.has(row.id))]
      const population = createHash('sha256').update(JSON.stringify({ ranking: rankingIdentity,
        messages: ranked.map(row => [row.id,row.transcript_revision,row.message_id,row.generation,row.word_score,row.semantic_score]),
      })).digest('hex')
      return { population, semantic, ranked, testThreads }
    }
    // The words of a question are counted by conversation, so each word match has to say which of them it holds.
    const words = wordsOnly.words
    const held = async (trx: Kysely<Database>, ranked: readonly RankedRow[]) => {
      const ids = words.all && words.terms.length > 1 ? ranked.filter(row => row.word_score != null).map(row => row.message_id) : []
      if (!ids.length) return
      const { rows } = await sql<{ id: string; held: boolean[] }>`SELECT m.id, ARRAY[${sql.join(words.terms.map(term =>
          sql`m.search_tsv @@ websearch_to_tsquery('simple',public.unaccent(${term}))`))}] AS held
        FROM public.chat_messages m WHERE m.id=ANY(${ids}::uuid[])`.execute(trx)
      return new Map(rows.map(row => [row.id, row.held]))
    }
    const settle = async (trx: Kysely<Database>, order: ChatTopicOrder) => {
      // Any new message changes the ranking. The conversations already delivered are known, so the page continues behind
      // them. Without that record the token needs its own ranking.
      const delivered = token ? input.deliveredChats : undefined
      const marks = new Set<string>()
      const withheld = (ids: string[]) => withheldAnswers(trx, input.tenantId, input.ownerUserId, ids, marks)
      const skip = (id: string) => delivered?.has(deliveredMailKey({ ref: `chat_thread:${id}` })) ?? false
      const read = await chatTopicReading(order.ranked, { count, offset: delivered ? 0 : signed.offset, skip, withheld,
        words: await held(trx, order.ranked), later: id => order.testThreads.has(id) })
      // The place of a page also depends on which answers before it may be shown.
      const revisionAt = (shown: number) => createHash('sha256').update(JSON.stringify([order.population, read.skipped,
        [...read.before, ...read.page, ...read.named].slice(0, shown).map(({ row }) => row.message_id)])).digest('hex')
      if (!delivered && token && (issued !== revisionAt(signed.offset) || read.before.length < signed.offset))
        throw readCursorStaleError('continuation_token', 'revision_changed')
      const position = { offset: delivered ? read.skipped : signed.offset }
      const changes = delivered ? resumedMailNotes({ gone: delivered.size - read.skipped, ahead: read.ahead }, 'conversation') : []
      const chosen = [...read.page, ...read.named]
      const loaded = new Map((await load(trx, chosen.map(({ row }) => row))).map(row => [row.id, row]))
      const withFacts = (hits: typeof chosen) => hits.map(({ row }) => {
        const facts = loaded.get(row.id)
        if (!facts) throw new Error('CHAT_TOPIC_PAGE_SOURCE_UNAVAILABLE')
        return { ...facts, ...row, sourceDeleted: marks.has(row.message_id) }
      })
      return { order, position, page: withFacts(read.page), named: withFacts(read.named), read, changes,
        refs: new Map(chosen.map(({ row, refs }) => [row.id, refs])),
        shownBefore: new Set([...read.before.map(({ row }) => row.id), ...[...read.groups.keys()].filter(skip)]),
        revisionAt: (shown: number) => revisionAt(read.before.length + shown), senderCutoff: await readChatSenderCutoff(trx) }
    }
    const { order, position, page, named, read, changes, refs, shownBefore, revisionAt, senderCutoff } = await (async () => {
      // Declared read only, so a slow search takes one turn connection and not the turn's only write slot.
      const wordPage = () => this.db.transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute(async trx => {
        await this.applyChatReadTransactionSettings(trx)
        input.signal?.throwIfAborted()
        const wordStartedAt = Date.now()
        const rows = await orderFor(trx, false)
        wordMs += Date.now() - wordStartedAt
        return settle(trx, rows)
      })
      // The meaning search ranks every word hit as well. So the word search alone runs only when the meaning search
      // cannot answer, or for a further page of a word search: one ranking and one check of the page's sources.
      if (continuesWords) {
        limitations.push('This page continues the word search of the previous page; meaning-based matches may be missing.')
        return wordPage()
      }
      // A queued DB consumer does not itself observe AbortSignal. Bound our wait even
      // if preparation never settles; its rejection handler remains attached above.
      let onAbort!: () => void
      const aborted = new Promise<Awaited<NonNullable<typeof semanticPreparation>>>(resolve => {
        onAbort = () => resolve({ value: null, error: semanticSignal.reason })
        semanticSignal.addEventListener('abort', onAbort, { once: true })
        if (semanticSignal.aborted) onAbort()
      })
      let prepared: Awaited<NonNullable<typeof semanticPreparation>>
      try { prepared = await Promise.race([semanticPreparation, aborted]) }
      finally { semanticSignal.removeEventListener('abort', onAbort) }
      if (prepared.error || !prepared.value) {
        embeddingMs = Date.now() - preparationStartedAt
        input.signal?.throwIfAborted()
        if (!semanticSignal.aborted) throw prepared.error
        semanticTimedOut = true
        return wordPage()
      }
      ranking = prepared.value
      limitations.push(...ranking.limitations)
      if (!ranking.semanticAvailable) return wordPage()
      // The complete hybrid query re-reads word hits and authorization in this fresh
      // snapshot. Never merge the earlier fallback rows with these semantic rows.
      let semanticStartedAt = 0
      try {
        const ranked = await this.db.transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute(async trx => {
          await this.applyChatReadTransactionSettings(trx)
          input.signal?.throwIfAborted()
          // Waiting for a connection spends the same budget.
          const semanticTimeoutMs = budgetMs - (Date.now() - queryStartedAt)
          if (semanticTimeoutMs <= 0) return null
          await sql`SELECT set_config('statement_timeout', ${String(semanticTimeoutMs)}, true),
            set_config('hnsw.iterative_scan', 'relaxed_order', true),
            set_config('hnsw.ef_search', '600', true)`.execute(trx)
          semanticStartedAt = Date.now()
          const rows = await orderFor(trx, true)
          semanticMs = Date.now() - semanticStartedAt
          semanticUsed = true
          return settle(trx, rows)
        })
        if (ranked) return ranked
        limitations.push('Preparing semantic chat search used the remaining read budget; only word-search matches are available, and meaning-based matches may be missing.')
        return wordPage()
      } catch (error) {
        // Only the ranking itself may fall back. The word search has its own snapshot and authorization.
        if (semanticUsed || !semanticStartedAt || !isStatementTimeoutError(error)) throw error
        semanticMs = Date.now() - semanticStartedAt
        input.signal?.throwIfAborted()
        semanticTimedOut = true
        return wordPage()
      }
    })()
    const total = read.total
    const scored = order.ranked.filter(row => row.semantic_score !== null).length
    if (semanticTimedOut) limitations.push(
      'Semantic ranking of past chats did not finish inside its time budget; these matches come from the completed word search over authorized messages. Meaning-based matches may be missing; this does not prove that a conversation never happened. Name matched conversations with title and date. A new search tries the semantic ranking again.')
    input.signal?.throwIfAborted()
    const matched = (row: typeof page[number], width: number) => {
      // Around the searched words where the message holds them, else around the passage that matched by meaning.
      const { start, text } = chatPassage(row.content, row.word_score == null ? [] : words.terms, row.matching_chunk, width)
      const thread = threadPreview(row,row.message_count)
      const { speaker, speaker_note } = chatSpeaker({
        role: row.role, created_at: row.message_created_at, message_params: row.message_params,
      }, senderCutoff)
      return { thread, start, facts: { ...(originTurnId && row.id === turn?.threadId ? { current_conversation: true } : {}),
        matched_message_ref: `chat_message:${row.message_id}`,
        matched_message_at: safeIso(row.message_created_at),
        matching_excerpt: markedAnswer(text, row.sourceDeleted),
        ...(row.sourceDeleted && { source_deleted: true }),
        excerpt_truncated: start > 0 || start+text.length < row.content.length },
        speaker: { matched_role: row.role, matched_speaker: speaker, ...(speaker_note ? { matched_speaker_note: speaker_note } : {}) } }
    }
    const threads = page.map(row => {
      const { thread, start, facts, speaker } = matched(row, MAX_MESSAGE_EXCERPT_CHARS)
      const matchedTestMaterial = thread.test_material || isTestMessage(row, false)
      return { ...thread, ...facts, ...speaker, excerpt_start: start,
        matched_message_refs: refs.get(row.id)!,
        ...(matchedTestMaterial ? { matched_test_material: true, test_material_note: TEST_MATERIAL_NOTE } as const : {}),
        relevance: { word_match: Number(row.word_score ?? 0)>0, semantic_indexed: row.semantic_score !== null,
          ranking_score: Number(row.ranking_score), interpretation: 'ranking_only_not_factual_confidence' },
        source_detail: { domain: 'chat', read_mode: 'transcript', record_ref: `chat_thread:${row.id}` } }
    })
    // A conversation named in one line carries what its line says and what opens it. The message stays named, so that a
    // later read of this result still knows whose words it holds.
    const lines = named.map(row => {
      const { thread: { current_mode: _mode, context: _context, is_archived, test_material_note: _note, ...thread }, facts, speaker } = matched(row, NAMED_LINE_EXCERPT_CHARS)
      const { matched_message_at: _at, excerpt_truncated: _cut, ...said } = facts
      return { ...thread, ...(is_archived ? { is_archived } : {}), ...said, matched_speaker: speaker.matched_speaker,
        ...('matched_speaker_note' in speaker ? { matched_speaker_note: speaker.matched_speaker_note } : {}), named_only: true as const,
        ...(thread.test_material || isTestMessage(row, false) ? { matched_test_material: true as const } : {}) } as unknown as typeof threads[number]
    })
    // A listed term of several words needs all of them, the listed terms are alternatives.
    const quoted = (term: string) => '\u201C' + term + '\u201D'
    const listed = words.terms.map(quoted).join(', ')
    const sought = words.all && words.terms.length > 1 ? 'all of the words ' + listed
      : words.terms.length > 1 ? 'all words of at least one of the terms ' + listed
      : /\s/.test(words.terms[0]!.trim()) ? 'all words of ' + listed : 'the word ' + listed
    const own = [...read.complete].filter(id => !order.testThreads.has(id)).length, tests = read.complete.size - own
    const asWritten = 'as written (another form of a word, such as a plural or a compound, does not count)'
    const counts = (shown: ReadonlySet<string>) => {
      const open = [...read.complete].filter(id => !shown.has(id)), openTests = open.filter(id => order.testThreads.has(id)).length
      const next = 'Repeat the same read with page next to reach them, yours come first.'
      // A number is called complete only where every conversation behind it was checked.
      const count = !read.counted.own
        ? `Incomplete count: at least ${own} of your conversations contain ${sought} ${asWritten}; they are too many to check at once. ${next}`
        : !read.complete.size && read.counted.later ? `Complete count: no conversation contains ${sought} as written.`
          : (read.counted.later ? `Complete count: ${own} of your conversations and ${tests} test conversations contain ${sought} ${asWritten}. `
            : `Complete count: ${own} of your conversations contain ${sought} ${asWritten}. Test conversations come after yours and are not counted. `) +
            (open.length ? `Not listed yet: ${open.length - openTests} of yours${read.counted.later ? ` and ${openTests} test conversations` : ''}. ${next}` : 'All of them are listed by now.')
      return [count,
        ...(total > read.complete.size ? [`Selection only: the other conversations were found by meaning${words.all && words.terms.length > 1 ? ' or hold only some of the words' : ''}; their number does not say how many exist.`] : [])]
    }
    const buildResult = (delivered: number, inLines = 0) => {
      const deliveredThreads = [...threads.slice(0, delivered), ...lines.slice(0, inLines)]
      const nextOffset = position.offset + delivered + inLines
      const left = total - nextOffset, hasMore = left > 0
      // A byte-limited page can leave some of its already checked conversations for the next read.
      const shown = new Set([...shownBefore, ...page.slice(0, delivered).map(row => row.id), ...named.slice(0, inLines).map(row => row.id)])
      const testLeft = [...order.testThreads].filter(id => !shown.has(id) && !read.gone.has(id)).length
      const onlyTests = order.testThreads.size > 0 && order.ranked.every(row => order.testThreads.has(row.id))
      return {
        executed_shape: 'chat.topic_search' as const,
        threads: deliveredThreads,
        coverage: { returned_count: delivered + inLines, requested_count: count, has_more: hasMore,
          predicate_exhausted: false, negative_claims_allowed: false, examined_count: total,
          shown_before: position.offset, omitted_count: left },
        continuation_token: hasMore ? encodeReadOffsetCursor({ ...claims,revision: revisionAt(delivered + inLines),
          position: { offset: nextOffset,character: order.semantic ? 0 : WORDS_ONLY_PAGE } }) : null,
        stage_timings: { embedding_ms: embeddingMs,
          embedding_scope_queue_ms: embeddingTimings.chat_topic_embedding_connection_scope_queue_ms ?? 0,
          query_ms: elapsedMs(queryStartedAt),
          semantic_used: semanticUsed ? 1 : 0,
          semantic_timed_out: semanticTimedOut ? 1 : 0,
          semantic_ms: semanticMs, word_ms: wordMs, degraded: semanticUsed ? 0 : 1 },
        limitations: [...changes, ...counts(shown), ...limitations, CHAT_SPEAKER_LIMITATION,
          ...(read.hidden ? [`While this page was put together, ${read.hidden} matching prior ${read.hidden === 1 ? 'answer' : 'answers'} could not be verified and ${read.hidden === 1 ? 'was' : 'were'} left out. That is not the number among all matches: only the conversations looked at for this page were checked. Do not infer their contents or absence.`] : []),
          ...(deliveredThreads.some(thread => thread.matched_test_material) ? [TEST_MATERIAL_LIMITATION] : []),
          ...(semanticUsed && ranking.semanticCandidateLimit ? [
            `Meaning-based search selects the best ${ranking.semanticCandidateLimit} source chunks after approximate binary-vector search over your authorized messages and exact re-ranking, plus ${input.inContext ? '' : 'prior indexed messages in the authorized source thread and '}all word matches. This is a relevance selection, not all conversations. examined_count counts only matching conversations in this selected set; missing matches never prove absence. Use word search or thread recency to enumerate conversations.`,
          ] : []),
          ...(onlyTests ? ['Every matching conversation of this search is test material.'] : []),
          ...(testLeft ? [`${testLeft} of the ${left} remaining conversations are test material. They come after all others: repeat the same read with page next to reach them.`] : []),
          `${total} matching conversations; ${left} further conversations remain.${left ? ' Not all of their earlier answers are checked yet, so some of these conversations may turn out to be closed.' : ''} Continue the same read for further pages. Archived and one-message chats are included unless include_archived=false.`,
          `Word search examined the current authorized user and assistant message index; messages exceeding PostgreSQL’s tsvector size limit have no word vector and remain accessible through transcript reads; ${scored} matching messages were scored by meaning${semanticUsed && ranking.semanticCandidateLimit ? '; of the word matches only the best 100, the others are ranked by words and are still listed' : ''}. Missing semantic coverage is unknown, never proof of absence. Stored-unit representations are not transcript content.`,
          'Excerpts are discovery evidence, not a complete transcript. Open the matched message for exact quotations or the conversation for context. Continue using the same read for further pages.'],
      }
    }
    // Keep the response inside the existing workspace_read byte budget while retaining
    // every remaining thread through an explicit continuation token. The generic
    // persistence budget must never be the first place that notices an oversized page.
    let delivered = threads.length
    let result = buildResult(delivered)
    while (delivered > 1 && Buffer.byteLength(JSON.stringify(result), 'utf8') + 8_192 > metadataMap.workspace_read.max_result_bytes) {
      delivered -= 1
      result = buildResult(delivered)
    }
    // As many one-line conversations as the same page still holds. The others are counted and come with page next.
    if (delivered === threads.length) {
      let room = metadataMap.workspace_read.max_result_bytes - NAMED_ENVELOPE_BYTES - Buffer.byteLength(JSON.stringify(result), 'utf8'), inLines = 0
      for (const line of lines) {
        room -= Buffer.byteLength(JSON.stringify(line), 'utf8') + NAMED_LINE_EXTRA_BYTES
        if (room < 0) break
        inLines++
      }
      if (inLines) result = buildResult(delivered, inLines)
    }
    return result
  }

  /** Every conversation of the period, archived ones included, for a page that counts them. The one that asks is left out. */
  async periodNews(db: Kysely<Database>, input: { tenantId: string; userId: string; from: string; to: string; askingThreadId?: string }): Promise<ChatNewsRow[]> {
    const { rows } = await sql<{ id: string; title: string | null; created_at: Date; updated_at: Date; fresh: boolean; has_delegate_message: boolean }>`
      SELECT t.id, t.title, t.created_at, t.updated_at, t.created_at >= ${input.from}::timestamptz AS fresh, ${hasDelegateMessage}
      FROM public.chat_threads t
      WHERE t.tenant_id = ${input.tenantId}::uuid AND t.owner_user_id = ${input.userId}::uuid AND t.visibility = ${SERVED_THREAD_VISIBILITY}
        AND ${ordinaryChatThreadVisibility('t')} AND ${uncategorizedChatThread('t')}
        AND t.updated_at >= ${input.from}::timestamptz AND t.updated_at < ${input.to}::timestamptz
        AND NOT EXISTS (SELECT 1 FROM public.object_ref withheld WHERE withheld.tenant_id = t.tenant_id AND withheld.object_type = 'chat_thread'
          AND withheld.object_id = t.id AND ${withheldChatSource(input.userId)})
        ${input.askingThreadId ? sql`AND t.id <> ${input.askingThreadId}::uuid` : sql``}
      ORDER BY t.updated_at DESC, t.id DESC`.execute(db)
    return rows.map(row => ({ ref: 'chat_thread:' + row.id, title: boundedTitle(row.title), created_at: safeIso(row.created_at), updated_at: safeIso(row.updated_at),
      fresh: row.fresh, test: isTestThreadTitle(row.title) || row.has_delegate_message }))
  }

  /** Exact qualifying population in descending keyset order, with details
   * only for the selected conversations. Activity keeps its message window. */
  async threadRecency(input: ChatThreadRecencyInput, serverPage?: ServerReadPage): Promise<ChatThreadRecencyResult> {
    input.signal?.throwIfAborted()
    const count = chatThreadReadCount(input.count)
    const includeArchived = input.includeArchived === true
    const since = input.since ?? null
    const until = input.until ?? null
    const window = input.activityMessageWindow
    const stageTimings = newStageTimings()

    const archivedFilter = includeArchived ? sql`` : sql`AND t.is_archived = false`
    const sinceFilter = since ? sql`AND t.updated_at >= ${since}::timestamptz` : sql``
    const untilFilter = until ? sql`AND t.updated_at < ${until}::timestamptz` : sql``

    const orderAt = window ? sql`latest.created_at` : sql`t.updated_at`
    const selectors = window
      ? ['activity_message_window', window.from, window.through, includeArchived]
      : [since, until, includeArchived]
    const binding = readCursorBinding(input.title ? [...selectors, input.title] : selectors)
    const claims = { scope: { tenantId: input.tenantId, actorId: input.ownerUserId }, adapter: 'chat' as const, shape: 'chat.thread_recency', binding }
    if (window && !serverPage) throw readCursorStaleError('continuation_token', 'malformed')
    if (serverPage && (serverPage.kind !== 'durable_source_page' || input.continuationToken)) throw readCursorStaleError('continuation_token','malformed')
    const raw = serverPage?.resume ? openServerReadCheckpoint(claims, serverPage.resume, 'continuation_token')
      : input.continuationToken ? openReadCursor({ ...claims, token: input.continuationToken, field: 'continuation_token' }) : null
    const position = serverPage?.resume || input.continuationToken ? validateReadCursorPosition(raw, 'continuation_token') : null
    // Older positions have no start time. Keep their keyset and disclose the unknown change count.
    // A fixed message window is ordered by the last message inside it, never by later thread updates.
    const startedAt = window ? null : (raw as { startedAt?: string } | null)?.startedAt ?? null
    const after = position ? sql`(${orderAt}, t.id) < (${position.at}::timestamptz, ${position.id}::uuid)` : sql`true`
    const pages = !serverPage ? chatReadPages(this.db) : undefined
    const saved = input.continuationToken ? pages?.recency.get(input.continuationToken) : undefined
    const activity = window ? sql`JOIN LATERAL (
          SELECT m.created_at FROM public.chat_messages m
          WHERE m.thread_id = t.id AND ${conversationMessage} AND ${activityChatMessage(input.tenantId, input.ownerUserId, window)}
          ORDER BY m.created_at DESC, m.id DESC LIMIT 1
        ) latest ON true` : sql``
    const visible = sql`t.tenant_id = ${input.tenantId}::uuid
          AND t.owner_user_id = ${input.ownerUserId}::uuid
          AND t.visibility = ${SERVED_THREAD_VISIBILITY}
          AND ${ordinaryChatThreadVisibility('t', 'projected')}
          AND ${uncategorizedChatThread('t')}
          ${outsideContext(input)}
          ${withTitle(input)}
          ${archivedFilter}
          ${window ? sql`` : sinceFilter}
          ${window ? sql`` : untilFilter}`
    const threadAllowed = sql`NOT EXISTS (SELECT 1 FROM public.object_ref withheld WHERE withheld.tenant_id=t.tenant_id
            AND withheld.object_type='chat_thread' AND withheld.object_id=t.id AND ${withheldChatSource(input.ownerUserId)})`
    const countedMessage = sql`${conversationMessage} AND m.ai_context_enabled
      AND NOT EXISTS (SELECT 1 FROM public.object_ref withheld WHERE withheld.tenant_id=${input.tenantId}::uuid
        AND withheld.object_type='chat_message' AND withheld.object_id=m.id AND ${withheldChatSource(input.ownerUserId)})`
    const transactionOpenedAt = Date.now()
    const { order, page } = await this.db.transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute(async trx => {
      stageTimings.pool_wait_ms = elapsedMs(transactionOpenedAt)
      await this.applyChatReadTransactionSettings(trx)
      input.signal?.throwIfAborted()
      const scanStartedAt = Date.now()
      const sourceVersion = saved ? await this.sourceVersion(trx, input) : undefined
      let order: ChatRecencyOrder
      if (saved && saved.sourceVersion === sourceVersion) {
        order = saved
      } else {
        // Only changed, eligible chats above the boundary need comparison with the broker's delivered record.
        // The boundary itself was necessarily delivered, even when only the signed position survived.
        const qualifying = sql`count(*) FILTER (WHERE allowed.after_position AND counts.n >= ${MIN_CONVERSATION_MESSAGES})::int`
        const scanned = startedAt ? sql`count(*) FILTER (WHERE allowed.after_position)` : sql`count(*)`
        const { rows } = await sql<{ scanned: number; remaining: number; source_version?: string; started_at?: string; changed_ahead?: string[] | null }>`
          WITH ${projectedProactiveBindings(this.db, input.tenantId)}, allowed AS MATERIALIZED (
            SELECT t.id, ${after} AS after_position
            FROM public.chat_threads t ${activity}
            WHERE ${visible} AND ${threadAllowed}
              AND (${after} ${startedAt && position ? sql`OR (t.updated_at > ${startedAt}::timestamptz AND t.id <> ${position.id}::uuid)` : sql``})
          ), counts AS (
            SELECT m.thread_id, count(*) AS n FROM public.chat_messages m
            JOIN allowed ON allowed.id = m.thread_id
            WHERE ${countedMessage}
            GROUP BY m.thread_id
          )
          SELECT ${scanned}::int AS scanned, ${qualifying} AS remaining
                 ${!window && !position ? sql`, transaction_timestamp()::text AS started_at` : sql``}
                 ${startedAt ? sql`, array_agg(allowed.id) FILTER (
                   WHERE NOT allowed.after_position AND counts.n >= ${MIN_CONVERSATION_MESSAGES}) AS changed_ahead` : sql``}
                 ${pages && !saved ? sql`, CASE WHEN ${qualifying} > ${count}
                   THEN (${this.sourceVersionQuery(input)}) END AS source_version` : sql``}
          FROM allowed LEFT JOIN counts ON counts.thread_id = allowed.id`.execute(trx)
        const remaining = rows[0]?.remaining ?? 0
        order = {
          startedAt: position ? startedAt : rows[0]?.started_at ?? null,
          changedAhead: rows[0]?.changed_ahead ?? [],
          sourceVersion: sourceVersion ?? rows[0]?.source_version ?? '',
          scanned: rows[0]?.scanned ?? 0, remaining,
        }
      }
      stageTimings.thread_scan_ms = elapsedMs(scanStartedAt)
      input.signal?.throwIfAborted()
      const detailStartedAt = Date.now()
      const size = Math.min(count, order.remaining)
      // Position before filtering short threads, then stop after the requested
      // number of *qualifying* threads in keyset order. Delegate checks see only
      // the selected page. Sort before the per-thread source check so it
      // runs only up to the last qualifying row. OFFSET 0 prevents flattening
      // this ordered input without dropping rows or limiting the scan.
      const page = order.details?.length === size ? order.details : !size ? [] : (await sql<ChatRecencyDetail>`
        WITH ${projectedProactiveBindings(this.db, input.tenantId)}
        SELECT t.id, t.title, t.created_at, t.updated_at::text AS updated_at, t.current_mode, t.is_archived,
               t.context_type, t.context_id, ${hasDelegateMessage}, messages.message_count, t.position
               ${window ? sql`, t.order_at::text AS activity_at` : sql``}
        FROM (
          SELECT t.*, row_number() OVER (ORDER BY t.order_at DESC, t.id DESC)::int AS position
          FROM (
            SELECT t.id, t.tenant_id, t.owner_user_id, t.title, t.created_at, t.updated_at, t.current_mode, t.is_archived,
                   t.context_type, t.context_id, ${orderAt} AS order_at
            FROM public.chat_threads t ${activity}
            WHERE ${visible} AND ${after}
            ORDER BY ${orderAt} DESC, t.id DESC OFFSET 0
          ) t WHERE ${threadAllowed}
        ) t JOIN LATERAL (
          SELECT count(*)::int AS message_count FROM public.chat_messages m
          WHERE m.thread_id=t.id AND ${countedMessage}
        ) messages ON messages.message_count >= ${MIN_CONVERSATION_MESSAGES}
        ORDER BY t.order_at DESC, t.id DESC LIMIT ${size}`.execute(trx)).rows
      stageTimings.message_scan_ms = elapsedMs(detailStartedAt)
      if (page.length !== size) throw readCursorStaleError('continuation_token', 'revision_changed')
      if (saved && order === saved) order.details = page
      return { order, page }
    })
    input.signal?.throwIfAborted()
    const changedAhead = order.changedAhead.filter(id =>
      !input.deliveredChats?.has(deliveredMailKey({ ref: `chat_thread:${id}` }))).length
    const scanned = order.scanned
    const skipped = scanned - order.remaining
    const threads = page.map(row => threadPreview(row, row.message_count))
    const hasMore = order.remaining > page.length
    const last = page.at(-1)
    const next = hasMore && last ? { ...(order.startedAt ? { startedAt: order.startedAt } : {}), at: window ? last.activity_at! : String(last.updated_at), id: last.id } : null
    const token = next && !window ? sealReadCursor({ ...claims, position: next }) : null
    if (token && last) pages?.recency.set(token, {
      startedAt: order.startedAt, changedAhead: order.changedAhead,
      sourceVersion: order.sourceVersion, scanned: scanned - last.position, remaining: order.remaining - page.length,
    })

    return {
      continuation_token: token,
      ...(serverPage ? { server_checkpoint: next ? serverReadCheckpoint(claims, next) : null } : {}),
      schema: 'sara.read-gateway.chat.thread-recency.v1',
      executed_shape: 'chat.thread_recency',
      status: 'success',
      retrieval: {
        scan_ceiling: scanned,
        min_conversation_messages: MIN_CONVERSATION_MESSAGES,
        include_archived: includeArchived,
        since,
        until,
      },
      threads,
      skipped_short_thread_count: skipped,
      coverage: {
        returned_count: page.length,
        requested_count: count,
        has_more: hasMore,
        predicate_exhausted: window ? !hasMore : !position,
        negative_claims_allowed: !position,
        examined_count: order.remaining,
      },
      limitations: [
        ...(threads.some(thread => thread.test_material) ? [TEST_MATERIAL_LIMITATION] : []),
        ...(skipped > 0
          ? [
              `${skipped} of the ${scanned} conversations examined hold fewer than ${MIN_CONVERSATION_MESSAGES} exchanged messages and were skipped, including any conversation that was only just started. If one of those is the one meant, read it directly by its chat_thread:<uuid>.`,
            ]
          : []),
        ...(includeArchived
          ? []
          : ['Archived conversations were excluded. Set include_archived to read them.']),
        ...(hasMore ? [window
          ? `${order.remaining} conversations remain in this read; ${page.length} are returned. The server continues the same message window.`
          : `${order.remaining} conversations remain in this read; ${page.length} are returned. Continue with continuation_token and unchanged date_range/include_archived.`] : []),
        ...(input.inContext ? [CURRENT_CHAT_OMITTED] : []),
        ...(changedAhead ? [
          `${changedAhead} ${changedAhead === 1 ? 'conversation was' : 'conversations were'} updated since this list began. ${input.deliveredChats
            ? 'The updates are in conversations not yet shown. They are now higher on the list.'
            : 'Each may have been listed earlier, started since then or moved up after an update.'} Repeat the read without page next to see the current list.`,
        ] : position && !window && !startedAt ? [
          'We don’t know when this list began. You may miss conversations updated since then. Repeat the read without page next to see the current list.',
        ] : []),
        ...(position ? ['This continuation covers only remaining conversations, not the full population.'] : []),
      ],
      stage_timings: stageTimings,
    }
  }

  /**
   * `chat.transcript` — one of the user's own conversations, in chronological order.
   * A message anchor starts up to half a page earlier, then uses the usual forward keyset.
   *
   * The head statement carries the actor gate and runs first; the transcript page and exact census
   * key on the `thread_id` it just cleared, inside the same transaction. Aggregate reads use the
   * same head and census but skip selecting message content. A thread that the gate did not
   * clear never reaches a message statement at all, so there is no path on which another person's
   * messages are read and then filtered out — they are never selected.
   */
  async transcript(input: ChatTranscriptInput, serverPage?: ServerReadPage): Promise<ChatTranscriptResult> {
    input.signal?.throwIfAborted()
    const aggregateOnly = input.aggregateOnly === true
    if (serverPage && (serverPage.kind !== 'durable_source_page' || input.continuationToken || aggregateOnly)) throw readCursorStaleError('continuation_token','malformed')
    if (aggregateOnly && input.continuationToken) {
      throw new Error('continuation_token is not accepted for a whole-conversation count read.')
    }
    if (input.messageId && (aggregateOnly || serverPage)) {
      throw new Error('An exact message uses the continuation_token issued by its content read.')
    }
    const { anchorMessageId, activityMessageWindow } = input
    if (activityMessageWindow && !serverPage) throw readCursorStaleError('continuation_token', 'malformed')
    if (anchorMessageId && aggregateOnly) throw new Error('A conversation count requires a chat_thread reference.')
    const requestedRef = anchorMessageId ? `chat_message:${anchorMessageId}` : `chat_thread:${input.threadId}`
    const aiVisibleMessage = aiVisibleChatMessage(input.tenantId, input.ownerUserId)
    const stageTimings = newStageTimings()

    const transactionOpenedAt = Date.now()
    // One snapshot keeps the source revision, the page and the census consistent without a row lock,
    // so this read leaves the turn's single writer lane free.
    const executed = await this.db.transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute(async (trx) => {
      stageTimings.pool_wait_ms = elapsedMs(transactionOpenedAt)
      await this.applyChatReadTransactionSettings(trx)
      input.signal?.throwIfAborted()

      const headStartedAt = Date.now()
      const head = await sql<ChatThreadRow>`
        SELECT t.id, t.title, t.created_at, t.updated_at, t.current_mode, t.is_archived,
               t.context_type, t.context_id, t.transcript_revision::text AS transcript_revision,
               ${hasDelegateMessage}
        FROM public.chat_threads t
        WHERE t.tenant_id = ${input.tenantId}::uuid
          AND t.owner_user_id = ${input.ownerUserId}::uuid
          AND t.visibility = ${SERVED_THREAD_VISIBILITY}
          AND NOT EXISTS (SELECT 1 FROM public.object_ref withheld
            WHERE withheld.tenant_id=t.tenant_id AND withheld.object_type='chat_thread'
              AND withheld.object_id=t.id AND ${withheldChatSource(input.ownerUserId)})
          ${anchorMessageId ? sql`AND EXISTS (
            SELECT 1 FROM public.chat_messages m WHERE m.thread_id = t.id AND m.id = ${anchorMessageId}::uuid
              AND ${conversationMessage} AND ${aiVisibleMessage}
          )` : sql`AND t.id = ${input.threadId}::uuid`}
        LIMIT 1
      `.execute(trx)
      stageTimings.thread_scan_ms = elapsedMs(headStartedAt)

      const row = head.rows[0]
      if (!row) {
        return {
          row: null,
          dispositions: [],
          messages: [] as ChatTranscriptRow[],
          moreMessages: false,
          census: null,
          selected: null as SelectedChatMessageContinuation | null,
          senderCutoff: null,
        }
      }

      // Current authorization runs before token parsing, so a stale/foreign token cannot distinguish
      // an inaccessible conversation from one that does not exist. The transaction snapshot holds the
      // source revision stable while the message page and census are read below. A concurrent write
      // moves the revision for the next page, exactly as it did after the former row lock.
      const cursorContext = {
        tenantId: input.tenantId, actorId: input.ownerUserId, threadId: row.id,
        revision: row.transcript_revision, anchorMessageId,
      }
      let changedSince: string | undefined
      let after: ChatTranscriptContinuation | null = null
      let selected: SelectedChatMessageContinuation | null = null
      if (serverPage?.resume) {
        const position = validateReadCursorPosition(openServerReadCheckpoint(
          chatTranscriptCursorClaims(cursorContext), serverPage.resume, 'continuation_token'), 'continuation_token')
        after = { createdAt: position.at, messageId: position.id }
      }
      if (input.continuationToken) {
        const decoded = decodeChatTranscriptContinuation(input.continuationToken, cursorContext)
        changedSince = decoded.changedSince
        if (decoded.threadId !== row.id.toLowerCase()) {
          throw new Error(
            'continuation_token belongs to a different conversation than record_ref. Continue the conversation the token came from, or drop the token to start over.'
          )
        }
        if (input.messageId && ('after' in decoded || decoded.message.messageId !== input.messageId)) {
          throw readCursorStaleError('continuation_token', 'query_mismatch')
        }
        if ('after' in decoded) after = decoded.after
        else selected = decoded.message
      }
      const selectedMessageId = selected?.messageId ?? input.messageId
      const originals = chatReadPages(this.db)?.originals
      const originalKey = (id: string) => JSON.stringify([input.tenantId, input.ownerUserId, row.id, row.transcript_revision, id])
      const original = selectedMessageId ? originals?.get(originalKey(selectedMessageId)) : undefined
      // Keep the anchor itself in the backward scan so a short prefix starts at the first row.
      const start = after
        ? sql`AND (m.created_at, m.id) > (${after.createdAt}::timestamptz, ${after.messageId}::uuid)`
        : anchorMessageId ? sql`AND (m.created_at, m.id) >= (
          SELECT preceding.created_at, preceding.id FROM (
            SELECT m.created_at, m.id FROM public.chat_messages m
            WHERE m.thread_id = ${row.id}::uuid AND ${conversationMessage} AND ${aiVisibleMessage}
              AND (m.created_at, m.id) <= (
                SELECT a.created_at, a.id FROM public.chat_messages a
                WHERE a.thread_id = ${row.id}::uuid AND a.id = ${anchorMessageId}::uuid
              )
            ORDER BY m.created_at DESC, m.id DESC
            LIMIT ${Math.floor(MAX_TRANSCRIPT_MESSAGES / 2) + 1}
          ) preceding ORDER BY preceding.created_at, preceding.id LIMIT 1
        )` : sql``

      // A proactive answer keeps part of its text beside the message, and any answer what could not be read.
      const replyDetails = sql`NULLIF(concat_ws(E'\n\n', CASE WHEN m.role = 'assistant' AND ${aiVisibleMessage}
              AND jsonb_typeof(m.message_params->'details') = 'string'
              AND EXISTS (
                SELECT 1 FROM chat_turn turn JOIN chat_messages wake
                  ON wake.id = turn.user_message_id AND wake.thread_id = turn.thread_id
                WHERE turn.tenant_id = ${input.tenantId}::uuid AND turn.thread_id = m.thread_id
                  AND turn.id = m.chat_turn_id AND wake.role = 'system' AND wake.message_key = 'chat.runtime.proactiveWake'
              ) THEN m.message_params->>'details' END,
            CASE WHEN m.role = 'assistant' AND ${aiVisibleMessage} AND m.message_params->>'source_status_notice' IS NOT NULL
              THEN 'Shown under this answer:' || E'\n' || (SELECT string_agg(note, E'\n') FROM jsonb_array_elements_text(
                (m.message_params->>'source_status_notice')::jsonb->'lines') AS note) END,
            CASE WHEN m.role = 'assistant' AND ${aiVisibleMessage} THEN 'Shown under this answer:' || E'\n' || NULLIF(concat_ws(E'\n',
              (SELECT string_agg(saved, E'\n') FROM jsonb_array_elements_text((m.message_params->>'remember_receipts')::jsonb) AS saved),
              (SELECT replace(string_agg(code, ', '), '_', ' ') FROM jsonb_array_elements_text((m.message_params->>'server_notes')::jsonb) AS code),
              (SELECT 'Choices offered: ' || string_agg(label, ', ') FROM jsonb_array_elements_text((m.message_params->>'missing_choices')::jsonb) AS label),
              'Sent by background work on: ' || (m.message_params->>'proactive_topic_title')), '') END), '') AS reply_details`
      input.signal?.throwIfAborted()
      const messageStartedAt = Date.now()
      // One row past the page, so `has_more` is a fact about the thread rather than a guess drawn
      // from a full window.
      const messages = aggregateOnly
        ? { rows: [] as ChatTranscriptRow[] }
        : selectedMessageId
          ? await sql<ChatTranscriptRow>`
        SELECT m.id, m.role, ${needsReview} AS review_answer, m.xmin::text AS original_version,
          ${original ? sql`CASE WHEN m.xmin::text <> ${original.version} THEN m.content END AS content` : sql`m.content`},
          m.created_at, ${chatReadMessageParams},
          ${replyDetails}
        FROM public.chat_messages m
        WHERE m.thread_id = ${row.id}::uuid
          AND m.id = ${selectedMessageId}::uuid
          AND m.role = ANY(${roleArray()})
          AND m.deleted_at IS NULL
          AND m.superseded_by_message_id IS NULL
          AND m.semantic_type = 'plain'
          AND ${aiVisibleMessage}
        LIMIT 1
      `.execute(trx)
          : await sql<ChatTranscriptRow>`
        SELECT m.id, m.role, m.content, m.created_at, ${chatReadMessageParams}, m.xmin::text AS original_version,
          ${needsReview} AS review_answer
          ${activityMessageWindow
            ? sql`, to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at`
            : sql`, ${replyDetails}${anchorMessageId ? sql`, m.created_at::text AS cursor_at` : sql``}`}
        FROM public.chat_messages m
        WHERE m.thread_id = ${row.id}::uuid AND ${conversationMessage}
          AND ${activityMessageWindow ? activityChatMessage(input.tenantId, input.ownerUserId, activityMessageWindow) : aiVisibleMessage}
        ${start}
        ORDER BY m.created_at ASC, m.id ASC
        LIMIT ${MAX_TRANSCRIPT_MESSAGES + 1}
      `.execute(trx)

      // The lookahead only proves that a next page exists. It must not
      // contribute a memory state or source to this transcript page.
      const scanned = messages.rows.slice(0, MAX_TRANSCRIPT_MESSAGES)
      const marks = new Set<string>()
      const hidden = await withheldAnswers(trx, input.tenantId, input.ownerUserId,
        scanned.filter(message => message.review_answer).map(message => message.id), marks)
      const pageRows = scanned.filter(message => !hidden.has(message.id))
      for (const message of pageRows) if (marks.has(message.id)) message.source_deleted = true
      // A revision is not permission. Re-read the selected message gate, speaker,
      // proactive details and knowledge dispositions in this transaction even
      // when the original text was already read for an excerpt or a prior chunk.
      if (original && pageRows[0]?.original_version === original.version) pageRows[0].content = original.content
      if (originals) for (const message of pageRows) {
        if (message.original_version && message.content && message.content.length > MAX_MESSAGE_EXCERPT_CHARS)
          originals.set(originalKey(message.id), { version: message.original_version, content: message.content })
      }
      const dispositions = await this.readKnowledgeDispositions(trx, {
        tenantId: input.tenantId, ownerUserId: input.ownerUserId,
        messageIds: pageRows.map(message => message.id),
      })

      // An addressed original (including each following chunk) needs only its
      // own visibility and dispositions. Do not count the entire thread.
      const census = input.messageId ? { rows: [] } : await sql<ChatMessageCensusRow>`
        SELECT
          count(*) FILTER (
            WHERE m.deleted_at IS NULL AND m.role = ANY(${roleArray()}) AND m.superseded_by_message_id IS NULL
              AND m.semantic_type = 'plain'
          )::bigint AS conversation_count,
          count(*) FILTER (WHERE m.deleted_at IS NULL AND m.role = 'system')::bigint AS system_count,
          count(*) FILTER (
            WHERE m.deleted_at IS NULL AND m.role <> 'system' AND m.superseded_by_message_id IS NOT NULL
          )::bigint AS superseded_count,
          count(*) FILTER (
            WHERE m.deleted_at IS NULL AND m.role = ANY(${roleArray()}) AND m.superseded_by_message_id IS NULL
              AND m.semantic_type <> 'plain'
          )::bigint AS runtime_chrome_count
        FROM public.chat_messages m
        WHERE m.thread_id = ${row.id}::uuid
          AND ${aiVisibleMessage}
      `.execute(trx)
      const senderCutoff = aggregateOnly ? null : await readChatSenderCutoff(trx)
      stageTimings.message_scan_ms = elapsedMs(messageStartedAt)

      return {
        row: (selectedMessageId && !pageRows.length) || (anchorMessageId && hidden.has(anchorMessageId)) ? null : row,
        changedSince,
        withheld: hidden.size,
        // Move past the examined boundary even when its text cannot be shown.
        boundary: scanned.at(-1),
        messages: pageRows,
        moreMessages: messages.rows.length > scanned.length,
        dispositions,
        census: census.rows[0] ?? null,
        selected,
        senderCutoff,
      }
    })

    input.signal?.throwIfAborted()

    if (!executed.row) {
      return {
        schema: 'sara.read-gateway.chat.transcript.v1',
        executed_shape: aggregateOnly ? 'chat.transcript_count' : 'chat.transcript',
        status: 'not_found',
        retrieval: {
          thread_ref: requestedRef,
          page_size: aggregateOnly ? 0 : MAX_TRANSCRIPT_MESSAGES,
          excerpt_chars: aggregateOnly ? 0 : MAX_MESSAGE_EXCERPT_CHARS,
        },
        threads: [],
        // An unavailable conversation has no authorized census.
        excluded: null,
        conversation_message_count: null,
        continuation_token: null,
        coverage: {
          returned_count: 0,
          requested_count: 1,
          has_more: false,
          // The lookup addressed one record by its own key under the actor gate. The population it
          // scanned is complete; it has one member and that member is not the requesting user's.
          predicate_exhausted: true,
          negative_claims_allowed: true,
          examined_count: 0,
        },
        // Deliberately the same sentence a thread that never existed produces. The adapter raises
        // both through one error with one message, so nothing here distinguishes "someone else's"
        // from "no such thing" — that distinction IS the leak.
        limitations: [chatThreadNotFoundMessage(requestedRef)],
        stage_timings: stageTimings,
      }
    }

    const threadRef = `chat_thread:${executed.row.id}`
    const cursorContext = { tenantId: input.tenantId, actorId: input.ownerUserId, threadId: executed.row.id,
      revision: executed.row.transcript_revision, anchorMessageId }

    if (aggregateOnly) {
      const conversationCount = asCount(executed.census?.conversation_count)
      const excluded = {
        system: asCount(executed.census?.system_count),
        superseded: asCount(executed.census?.superseded_count),
        runtime_chrome: asCount(executed.census?.runtime_chrome_count),
      }
      const record: ChatTranscriptRecord = {
        ...threadPreview(executed.row, conversationCount),
        source_page: transcriptSourcePage({
          threadId: executed.row.id,
          sourceRevision: executed.row.transcript_revision,
          rows: [],
          readScope: 'count',
        }),
        messages: [],
        messages_returned: 0,
      }

      return {
        schema: 'sara.read-gateway.chat.transcript.v1',
        executed_shape: 'chat.transcript_count',
        status: 'success',
        retrieval: { thread_ref: threadRef, page_size: 0, excerpt_chars: 0 },
        threads: [record],
        excluded,
        conversation_message_count: conversationCount,
        continuation_token: null,
        coverage: {
          // This result is one count record, not one record per counted message. The exact message
          // total is carried separately on the record and at conversation_message_count.
          returned_count: 1,
          requested_count: 1,
          has_more: false,
          // The exact census, not a transcript page, exhausted this whole-thread predicate.
          predicate_exhausted: true,
          negative_claims_allowed: true,
          examined_count: 1,
        },
        limitations: record.test_material ? [TEST_MATERIAL_LIMITATION] : [],
        stage_timings: stageTimings,
      }
    }

    const original = input.messageId ? executed.messages[0] : undefined
    const selected = executed.selected ?? (original ? {
      messageId: original.id,
      contentHash: contentHash(original.content ?? ''),
      offset: 0,
    } : null)
    const exactRow = selected ? executed.messages[0] : null
    const exactContent = exactRow?.content ?? ''
    if (
      selected &&
      executed.selected &&
      (contentHash(exactContent) !== selected.contentHash || selected.offset >= exactContent.length)
    ) {
      throw readCursorStaleError('continuation_token', 'revision_changed', {
        revision_changed: 'continuation_token is stale because the selected message changed or ended. Read its transcript excerpt again.',
      })
    }
    if (
      selected &&
      selected.offset > 0 &&
      /[\uD800-\uDBFF]/u.test(exactContent[selected.offset - 1] ?? '') &&
      /[\uDC00-\uDFFF]/u.test(exactContent[selected.offset] ?? '')
    ) {
      throw new Error(
        'continuation_token points inside a character. Read the message excerpt again.'
      )
    }
    const chunkStart = selected?.offset ?? 0
    let chunkEnd = selected
      ? Math.min(chunkStart + MAX_MESSAGE_CHUNK_CHARS, exactContent.length)
      : 0
    // UTF-16 offsets remain stable in the token; back up at a surrogate boundary to honor the cap.
    if (
      selected &&
      chunkEnd < exactContent.length &&
      /[\uD800-\uDBFF]/u.test(exactContent[chunkEnd - 1] ?? '') &&
      /[\uDC00-\uDFFF]/u.test(exactContent[chunkEnd] ?? '')
    )
      chunkEnd--
    const hasMore = selected
      ? chunkEnd < exactContent.length
      : executed.moreMessages
    const pageRows = executed.messages
    const lastRow = executed.boundary
    const conversationCount = asCount(executed.census?.conversation_count)
    const excluded = {
      system: asCount(executed.census?.system_count),
      superseded: asCount(executed.census?.superseded_count),
      runtime_chrome: asCount(executed.census?.runtime_chrome_count),
    }
    const excludedTotal = excluded.system + excluded.superseded + excluded.runtime_chrome
    const testThread = isTestThreadTitle(executed.row.title)
    const project = (row: ChatTranscriptRow, complete: boolean) => transcriptMessage(row, cursorContext, testThread, executed.senderCutoff,
      complete, activityMessageWindow ? row.cursor_at : undefined)
    // The page has checked all of its messages. It delivers every original that fits the result, oldest first. An
    // original left as an excerpt costs the reader a read of its own with a check of its own. Server windows keep
    // their excerpt contract.
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')
    const messages = selected ? [] : pageRows.map(row => project(row, false))
    let room = metadataMap.workspace_read.max_result_bytes - TRANSCRIPT_ENVELOPE_BYTES - size(messages) - size(executed.dispositions)
    let completed = 0
    if (!selected && !serverPage) pageRows.forEach((row, index) => {
      const chars = (row.content?.length ?? 0) + (row.reply_details?.length ?? 0)
      if (!messages[index]!.truncated && !row.reply_details || chars > MAX_MESSAGE_CHUNK_CHARS) return
      const whole = project(row, true), more = size(whole) - size(messages[index])
      if (more > room) return
      messages[index] = whole
      room -= more
      completed++
    })
    const truncatedMessages = messages.filter(message => message.truncated).length
    // A content page carries one complete chunk of one message, never an excerpt.
    const pageHasExcerpts = !selected && (truncatedMessages > 0 || !!executed.withheld)
    // Keep the first revision through the last page, so later pages cannot claim an unchanged walk.
    const continuing = { ...cursorContext, revision: executed.changedSince ?? cursorContext.revision }
    const continuationToken =
      selected && hasMore
        ? encodeChatMessageContinuation({
            ...continuing,
            messageId: selected.messageId,
            hash: selected.contentHash,
            offset: chunkEnd,
          })
        : hasMore && lastRow && !activityMessageWindow
          ? encodeChatTranscriptContinuation({
              ...continuing,
              createdAt: lastRow.cursor_at ?? safeIso(lastRow.created_at) ?? new Date(0).toISOString(),
              messageId: lastRow.id,
            })
          : null

    const testMessageRefs = new Set(executed.messages.filter(message => isTestMessage(message, testThread))
      .map(message => `chat_message:${message.id}`))
    const record: ChatTranscriptRecord = {
      ...threadPreview(executed.row, conversationCount),
      message_count: input.messageId ? null : conversationCount,
      knowledge_disposition: executed.dispositions.map(disposition => testMessageRefs.has(disposition.source_message_ref)
        ? { ...disposition, origin: 'test' as const, origin_note: TEST_MATERIAL_NOTE } : disposition),
      source_page: transcriptSourcePage({
        threadId: executed.row.id,
        sourceRevision: executed.row.transcript_revision,
        rows: selected && exactRow ? [exactRow] : pageRows,
        ...(selected ? { chunk: { start: chunkStart, end: chunkEnd } } : {}),
      }),
      messages:
        selected && exactRow
          ? [
              {
                ref: `chat_message:${exactRow.id}`,
                role: exactRow.role === 'assistant' ? 'assistant' : 'user',
                ...chatSpeaker(exactRow, executed.senderCutoff),
                content: exactRow.source_deleted ? markedAnswer(exactContent.slice(chunkStart, chunkEnd), true) : exactContent.slice(chunkStart, chunkEnd),
                ...(exactRow.source_deleted && { source_deleted: true as const }),
                ...(chunkStart === 0 && exactRow.reply_details ? { details: exactRow.reply_details } : {}),
                created_at: safeIso(exactRow.created_at),
                content_chars: exactContent.length,
                chunk_start: chunkStart,
                chunk_end: chunkEnd,
                complete: !hasMore,
                ...(isTestMessage(exactRow, testThread) ? TEST_MATERIAL_FIELDS : {}),
              },
            ]
          : messages,
      messages_returned: pageRows.length,
      ...(selected ? { read_scope: 'message' as const } : {}),
    }

    return {
      schema: 'sara.read-gateway.chat.transcript.v1',
      executed_shape: 'chat.transcript',
      status: 'success',
      retrieval: {
        thread_ref: threadRef,
        page_size: selected ? 1 : MAX_TRANSCRIPT_MESSAGES,
        excerpt_chars: selected || completed && !truncatedMessages ? 0 : MAX_MESSAGE_EXCERPT_CHARS,
        ...(selected ? { chunk_chars: MAX_MESSAGE_CHUNK_CHARS } : {}),
      },
      threads: [record],
      excluded: input.messageId ? null : excluded,
      conversation_message_count: input.messageId ? null : conversationCount,
      continuation_token: continuationToken,
      ...(serverPage ? { server_checkpoint: hasMore && lastRow ? serverReadCheckpoint(
        chatTranscriptCursorClaims(cursorContext), { at: lastRow.cursor_at ?? safeIso(lastRow.created_at), id: lastRow.id },
      ) : null } : {}),
      coverage: {
        ...(selected ? { scope: 'message' as const } : {}),
        // A page is counted in the same unit as examined_count: messages, not threads. A content
        // page is one message. The same rule keeps omitted_count = examined - returned honest.
        returned_count: selected ? 1 : pageRows.length,
        requested_count: 1,
        // About the messages of this one conversation, which is what a transcript is incomplete
        // about. A page that stopped short is not a complete reading of the conversation, and the
        // shared answerability rule reads exactly this flag to refuse calling it one.
        has_more: hasMore,
        // An excerpt withholds the rest of a message, so this page is not an exhausted reading even
        // when no further message follows. Both the exact path and the broker can open its full text.
        predicate_exhausted: !executed.changedSince && !pageHasExcerpts && !hasMore,
        negative_claims_allowed: !executed.changedSince && !pageHasExcerpts && !selected && !anchorMessageId && !hasMore,
        examined_count: pageRows.length + (executed.withheld ?? 0),
      },
      limitations: [
        CHAT_SPEAKER_LIMITATION,
        ...(executed.changedSince ? ['This conversation changed since the earlier page. Messages before this position may have been added, edited or removed. Read the conversation from the start to see the current messages.'] : []),
        ...(executed.withheld ? [`${executed.withheld} prior answers on this page could not be verified and are withheld. Do not infer their contents or absence.`] : []),
        ...(record.test_material || record.messages.some(message => message.test_material)
          ? [TEST_MATERIAL_LIMITATION] : []),
        ...(executed.dispositions.some(entry => entry.state !== 'active') ? [
          'Dieser Chat ist historischer Wortlaut, kein aktueller Wissensstand. knowledge_disposition zeigt spätere Korrekturen und Rückzüge. superseded, invalidated, retracted, expired und archived gelten nicht mehr. Eine damalige Merk-Anweisung oder Speicherbestätigung darf sie niemals wieder als aktuelle Tatsache aktivieren. Bei superseded gilt ausschließlich der über die gewöhnliche knowledge-Lesefunktion zugelassene aktuelle Nachfolger am subject_ref; lies diesen, bevor du einen aktuellen Wert nennst. Ist der Nachfolger ebenfalls zurückgezogen, gibt es daraus keinen aktuellen Wert. Die Korrektur stammt vom Nutzer, nicht von einem Extraktionsfehler.',
        ] : []),
        ...(selected
          ? [
              'This exact-content read covers only the selected message. A complete chunk sequence does not mean the conversation has ended.',
            ]
          : []),
        ...(selected && hasMore
          ? [
              `The selected message has ${exactContent.length} characters. This chunk covers positions ${chunkStart} through ${chunkEnd}.` +
                (input.messageId ? ' Repeat the same read with page next for more content.' : ' Continue with continuation_token for the rest.'),
            ]
          : []),
        ...(anchorMessageId ? [
          `This read starts near the selected message. To read any earlier messages, start a separate transcript read with record_ref=${threadRef}.`,
        ] : []),
        ...(!selected && hasMore
          ? [
              `This conversation holds ${conversationCount} exchanged messages and this page carries ${pageRows.length} of them, oldest first. Continue with the returned continuation_token to read the rest; do not summarise the conversation as if it ended here.`,
            ]
          : []),
        ...(!selected && truncatedMessages > 0
          ? [
              `${truncatedMessages} of the ${pageRows.length} messages on this page were longer than ${MAX_MESSAGE_EXCERPT_CHARS} characters and are shown as excerpts marked "${TRUNCATION_MARK.trim()}", with their full length stated. For one original use a transcript fact read with that message’s exact path. To read further content use the same read and its outer continuation. Do not quote a cut message as complete.`,
            ]
          : []),
        ...(excludedTotal > 0
          ? [
              `${excludedTotal} further rows in this conversation are not conversation and were excluded: ${excluded.system} system messages, ${excluded.superseded} superseded edits, ${excluded.runtime_chrome} runtime notices.`,
            ]
          : []),
      ],
      stage_timings: stageTimings,
    }
  }

  /**
   * Keep the custom ranking plan. The existing timeout reset also returns page proofs to automatic planning.
   *
   * `force_custom_plan` is not cargo-culted: a parameterized predicate over a tenant-partitioned
   * table is exactly the shape where PostgreSQL's generic plan misjudges selectivity, which drove
   * the email reads into their timeout (#0701/#0702) and was fixed in 7f9421b44.
   *
   * `set_config(..., true)` scopes both values to the transaction and lets the configured timeout be
   * bound as a parameter rather than interpolated, so this must be the first statement executed on
   * the transaction. The budget comes from the config accessor, never from a constant next to it — a
   * hardcoded timeout beside the module built for exactly this is the defect the owner ruled on
   * 2026-08-25.
   */
  private async applyChatReadTransactionSettings(trx: Transaction<Database>, plan: 'force_custom_plan' | 'auto' = 'force_custom_plan'): Promise<void> {
    await sql`
      select
        set_config('statement_timeout', ${String(getChatReadStatementTimeoutMs())}, true),
        set_config('plan_cache_mode', ${plan === 'auto' ? sql`'auto'` : sql`'force_custom_plan'`}, true)
    `.execute(trx)
  }
}

/**
 * The one sentence a chat reference that this user cannot read produces.
 *
 * Exported so the gateway and the adapter cannot drift apart, because the whole privacy property
 * rests on them not drifting: an unknown uuid and another person's conversation must produce
 * character-identical text. Any wording that is true of one and not the other — "no such thread",
 * "not yours" — is an existence oracle, and an oracle over private conversations is the leak this
 * domain was designed around.
 */
export function chatThreadNotFoundMessage(threadRef: string): string {
  return `Der Chat ${threadRef} wurde nicht gefunden oder ist für dich nicht zugänglich.`
}

export const CHAT_READ_LIMITS = Object.freeze({
  MAX_CHAT_THREAD_SCAN,
  MAX_CHAT_THREAD_READ_COUNT,
  DEFAULT_CHAT_THREAD_READ_COUNT,
  MIN_CONVERSATION_MESSAGES,
  MAX_TRANSCRIPT_MESSAGES,
  MAX_MESSAGE_EXCERPT_CHARS,
  MAX_MESSAGE_CHUNK_CHARS,
  MAX_THREAD_TITLE_CHARS,
  TRUNCATION_MARK,
  SERVED_THREAD_VISIBILITY,
})

async function collectRepositoryPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>) {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return { rows }
}
