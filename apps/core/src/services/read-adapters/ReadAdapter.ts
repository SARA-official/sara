import { KnowledgeReadDemand } from './knowledgeReadDemand'
import type { ReadIndexLag } from './indexLag'
import { createDbStatementCounterScope } from '../../config/db-statement-counter'
import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto'

import type { KnowledgeCitationIndex } from '@sara/contracts'

import {
  computeAnswerability,
  computeReadCoverageStatus,
  type ReadCoverageStatus,
  type AnswerabilityVerdict,
  type AnswerContract,
} from './answerability'
import { TOOL_BROKER_RUN_RESULT_MAX_BYTES } from '../../toolbroker/ToolBrokerPersistenceBudget'
import type { WorkspaceReadDomain } from './domains'

/**
 * The semantic dimensions that describe one email question independently of its query shape.
 *
 * This is diagnostic contract data, not another email input schema. In particular, callers must
 * record an omitted participant role as `any`: omission is an unspecified role and never silently
 * means `sender`. Evidence classes stay as the caller's complete ordered list; this contract does
 * not truncate, cap or deduplicate them.
 */
export interface EmailQueryDimensionsV1 {
  readonly version: 'EmailQueryDimensionsV1'
  readonly subject: 'mailbox' | 'participant' | 'message' | 'thread'
  readonly participant_role: 'sender' | 'recipient' | 'any' | 'not_applicable'
  readonly direction: 'received' | 'sent' | 'either' | 'not_applicable'
  readonly temporal_scope: {
    readonly kind: string
    readonly from: string | null
    readonly to: string | null
    readonly order_by: 'newest_first' | 'oldest_first' | 'relevance' | null
  }
  readonly claim_evidence_intent: {
    readonly answer_contract: AnswerContract
    readonly required_evidence_classes: readonly string[]
  }
}

export const EMAIL_QUERY_DIMENSION_KEYS = [
  'subject',
  'participant_role',
  'direction',
  'temporal_scope',
  'claim_evidence_intent',
] as const

export type EmailQueryDimensionName = (typeof EMAIL_QUERY_DIMENSION_KEYS)[number]

/** The complete AC-P08 substitution vocabulary. Adjacent changes are deliberately not added. */
export type EmailQuerySubstitutionClass =
  | 'recipient_to_sender'
  | 'received_to_sent'
  | 'mailbox_to_participant'
  | 'any_to_sender'

export interface EmailQueryDimensionsComparisonV1 {
  readonly classification: 'same_question' | 'different_question' | 'unclassified_change'
  readonly substitutions: readonly EmailQuerySubstitutionClass[]
  readonly changed_dimensions: readonly EmailQueryDimensionName[]
  readonly requested: Readonly<EmailQueryDimensionsV1>
  readonly candidate: Readonly<EmailQueryDimensionsV1>
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function emailQueryDimensionMatches(
  dimension: EmailQueryDimensionName,
  requested: Readonly<EmailQueryDimensionsV1>,
  candidate: Readonly<EmailQueryDimensionsV1>
): boolean {
  if (dimension === 'temporal_scope') {
    return (
      requested.temporal_scope.kind === candidate.temporal_scope.kind &&
      requested.temporal_scope.from === candidate.temporal_scope.from &&
      requested.temporal_scope.to === candidate.temporal_scope.to &&
      requested.temporal_scope.order_by === candidate.temporal_scope.order_by
    )
  }
  if (dimension === 'claim_evidence_intent') {
    return (
      requested.claim_evidence_intent.answer_contract ===
        candidate.claim_evidence_intent.answer_contract &&
      sameStringArray(
        requested.claim_evidence_intent.required_evidence_classes,
        candidate.claim_evidence_intent.required_evidence_classes
      )
    )
  }
  return requested[dimension] === candidate[dimension]
}

function substitutionForDimension(
  dimension: EmailQueryDimensionName,
  requested: Readonly<EmailQueryDimensionsV1>,
  candidate: Readonly<EmailQueryDimensionsV1>
): EmailQuerySubstitutionClass | null {
  if (
    dimension === 'participant_role' &&
    requested.participant_role === 'recipient' &&
    candidate.participant_role === 'sender'
  ) {
    return 'recipient_to_sender'
  }
  if (
    dimension === 'direction' &&
    requested.direction === 'received' &&
    candidate.direction === 'sent'
  ) {
    return 'received_to_sent'
  }
  if (
    dimension === 'subject' &&
    requested.subject === 'mailbox' &&
    candidate.subject === 'participant'
  ) {
    return 'mailbox_to_participant'
  }
  if (
    dimension === 'participant_role' &&
    requested.participant_role === 'any' &&
    candidate.participant_role === 'sender'
  ) {
    return 'any_to_sender'
  }
  return null
}

/**
 * Compare two complete email-question descriptions without deciding what should execute next.
 *
 * Only the four owner-accepted substitutions classify as `different_question`, and only when
 * every changed dimension is one of those substitutions. Any adjacent change remains explicit as
 * `unclassified_change`; equality is the only route to `same_question`.
 */
export function compareEmailQueryDimensions(
  requested: Readonly<EmailQueryDimensionsV1>,
  candidate: Readonly<EmailQueryDimensionsV1>
): EmailQueryDimensionsComparisonV1 {
  const changedDimensions: EmailQueryDimensionName[] = []
  const substitutions: EmailQuerySubstitutionClass[] = []

  for (const dimension of EMAIL_QUERY_DIMENSION_KEYS) {
    if (emailQueryDimensionMatches(dimension, requested, candidate)) continue
    changedDimensions.push(dimension)
    const substitution = substitutionForDimension(dimension, requested, candidate)
    if (substitution) substitutions.push(substitution)
  }

  return {
    classification:
      changedDimensions.length === 0
        ? 'same_question'
        : substitutions.length === changedDimensions.length
          ? 'different_question'
          : 'unclassified_change',
    substitutions,
    changed_dimensions: changedDimensions,
    requested,
    candidate,
  }
}

/**
 * The ceiling on the "how many actually match?" count every bounded workspace read runs.
 *
 * The count exists because the `count + 1` probe row is not a remainder and must never be reported
 * as one. Measured 2026-08-30 (doc 51 §3): a task read returned 5 rows, examined 6, and declared
 * `omitted_count: 1` while 48 overdue open tasks existed. Off by 42, and the model has no way to
 * tell that verdict apart from the honest one contact and company already produce.
 *
 * Bounded rather than unbounded so a pathological predicate cannot turn a bounded read into a full
 * table scan. It is a floor when it saturates, and the read says so in its limitations rather than
 * quietly reporting the cap as a total. 10,000 is far above every population this surface reads at
 * MVP scale (121 open tasks, 17 notes, 1,220 documents, 18,998 emails across all senders).
 */
export const COVERAGE_MATCH_COUNT_CEILING = 10_000

/** The limitation a saturated count owes the caller: the number is a floor, not a total. */
export function saturatedMatchCountLimitation(noun: string): string {
  return `More than ${COVERAGE_MATCH_COUNT_CEILING} ${noun} match this read's filters. The examined and omitted counts are capped at that ceiling and are a floor, not a total; narrow the filters for an exact figure.`
}

/**
 * The one continuation-token encoding every paged shape on this surface issues.
 *
 * Three rules, each learned the hard way and each enforced by the decoder rather than by convention.
 *
 * OPAQUE. `email` and `task` used to hand back `JSON.stringify({...})`, which reads as an editable
 * object and invites a hand-written one. A token whose internals are legible is a token somebody
 * will construct, and a constructed keyset cursor pages a predicate nobody checked.
 *
 * AUTHENTICATED. Opaque is not enough: a base64url body is still editable by anyone who decodes it,
 * and the first version of this codec accepted a hand-moved position as long as the question
 * fingerprint was left alone. The token is now `v1.<body>.<mac>`, an HMAC-SHA256 over the body and
 * over the tenant and actor the page was served to. Those two travel in the MAC, not in the body, so
 * the token names no identity and still cannot be replayed by a different tenant or user.
 *
 * BOUND. The body carries the adapter, the shape (the view the position is a place in), a
 * fingerprint of the question, the source revision where the read has one, and an expiry. The read
 * that presents it recomputes every one of those from its own arguments. Without the bind, a cursor
 * minted on "mail from Nora, newest first" silently continues "mail from Martin, oldest first" from
 * a row position that means nothing there — the rows come back, they are wrong, and nothing in the
 * envelope says so.
 *
 * What the token never is: authority. It names a position, and nothing else. Every page runs the
 * same tenant-scoped, actor-scoped read the first page ran, so access withdrawn between two pages is
 * withdrawn for the second one; a valid token for a read the actor can no longer perform buys
 * nothing.
 */
const READ_CURSOR_FORMAT = 'v1'

/**
 * The HKDF `info` label the cursor key is derived under.
 *
 * The runtime's signing secret is also the JWT secret. A MAC made with it directly would be the
 * same primitive under the same key as a token signature, so the cursor gets its own key, derived
 * for this one purpose; nothing this codec emits can be confused with, or used to forge, anything
 * signed with the secret itself.
 */
const READ_CURSOR_KEY_LABEL = 'sara.read-cursor.v1'

/**
 * Key material for the vitest runner ONLY, when the process has no signing secret configured.
 *
 * Deliberately not a secret, and published as such: CI's unit job runs without a JWT secret, and
 * every paging test on this surface mints tokens. It is selected only while `VITEST` is set and
 * `NODE_ENV` is `test`, which no runtime entry point sets; a runtime without a secret refuses to mint instead.
 */
export const READ_CURSOR_TEST_KEY_MATERIAL = 'sara-read-cursor-unit-test-material-not-a-secret'

/**
 * How long a continuation token stays valid after its page was served.
 *
 * Long enough for "show me more" a few turns later in the same conversation; short enough that a
 * token found in an old transcript is refused as expired rather than paging a read nobody is
 * following any more. An expired token is a typed restart, never an empty last page.
 */
export const READ_CURSOR_TTL_MS = 60 * 60_000

/** A transport guard on a small token, not a limit on what the read can page. */
export const READ_CURSOR_MAX_LENGTH = 4096

const READ_CURSOR_PART = /^[A-Za-z0-9_-]+$/

/**
 * Id-shaped, deliberately looser than RFC 4122.
 *
 * The check exists to reject a token that is not one of ours, not to audit how a row id was
 * generated. `CanonicalTaskReadGateway.parseRef` accepts the same permissive form, and a decoder
 * stricter than the ids it is handed would refuse a token this very read had just minted — which is
 * the broken promise this whole change closes, arriving from the inside.
 */
const READ_CURSOR_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

let readCursorKeyCache: { material: string; key: Buffer } | null = null

/**
 * The purpose-bound cursor key, derived from the runtime's existing signing-secret chain.
 *
 * Same chain, same order, same 32-character floor as every other authenticated cursor in Core
 * (`EmailRetrievalGatewayService`, `WorkspaceDocumentReadGateway`, `WebPageReadService`). Read from
 * `process.env` rather than the validated `env` module so that importing this file never validates
 * the process environment; `config/env` has populated `process.env` long before a read runs.
 */
function readCursorKey(): Buffer {
  const material =
    process.env.JWT_SECRET ||
    process.env.SUPABASE_JWT_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    (process.env.VITEST && process.env.NODE_ENV === 'test' ? READ_CURSOR_TEST_KEY_MATERIAL : '')
  if (material.length < 32) {
    throw new Error('Read cursor signing secret is not configured.')
  }
  if (readCursorKeyCache?.material !== material) {
    readCursorKeyCache = {
      material,
      key: Buffer.from(hkdfSync('sha256', material, Buffer.alloc(0), READ_CURSOR_KEY_LABEL, 32)),
    }
  }
  return readCursorKeyCache.key
}

/** Who a page was served to. Bound into the MAC; never written into the token body. */
export interface ReadCursorScope {
  tenantId: string
  /** The acting principal the read ran as: the authenticated workspace user. */
  actorId: string
}

/** Everything a continuation is bound to besides its position. */
export interface ReadCursorBindingClaims {
  scope: ReadCursorScope
  /** The adapter that issued the token; a token never crosses domains. */
  adapter: WorkspaceReadDomain
  /** The executed shape, which is the view the position is a place in. */
  shape: string
  /** {@link readCursorBinding} over the question's selectors. */
  binding: string
  /**
   * The source revision the page was served from, where the read can state one. A token minted on
   * one revision refuses to continue another rather than mixing the two.
   */
  revision?: string | null
}

/** A server-persisted read position, never a bearer grant or a public selector. */
export interface ServerReadCheckpoint extends ReadCursorBindingClaims {
  schema: 'sara.read-server-checkpoint.v1'
  position: unknown
}
/** Separate invocation argument: HTTP/model selector objects cannot populate this channel. */
export interface ServerReadPage {
  kind: 'durable_source_page'
  resume?: ServerReadCheckpoint
}
export function serverReadCheckpoint(claims: ReadCursorBindingClaims, position: unknown): ServerReadCheckpoint {
  return JSON.parse(JSON.stringify({ ...claims, revision: claims.revision ?? null,
    schema: 'sara.read-server-checkpoint.v1', position }))
}
export function openServerReadCheckpoint(
  claims: ReadCursorBindingClaims, checkpoint: ServerReadCheckpoint, field: string
): unknown {
  if (checkpoint?.schema !== 'sara.read-server-checkpoint.v1' || !checkpoint.scope)
    throw readCursorStaleError(field, 'malformed')
  if (checkpoint.scope.tenantId !== claims.scope.tenantId || checkpoint.scope.actorId !== claims.scope.actorId ||
      checkpoint.adapter !== claims.adapter || checkpoint.shape !== claims.shape || checkpoint.binding !== claims.binding)
    throw readCursorStaleError(field, 'query_mismatch')
  if ((checkpoint.revision ?? null) !== (claims.revision ?? null))
    throw readCursorStaleError(field, 'revision_changed')
  return checkpoint.position
}

/** The keyset position a continuation resumes from: the ordering value, then the row id. */
export interface ReadCursorPosition {
  /** The leading ORDER BY value at the last returned row, ISO-8601. */
  at: string
  /** The trailing ORDER BY key at the last returned row, which is always the row id. */
  id: string
}

/** The offset position of a rendered, ordered view: the next item, and a code point inside it. */
export interface ReadOffsetCursorPosition {
  offset: number
  character: number
}

/** Why a continuation token was refused. Every reason is a restart: omit the token and read again. */
export type ReadCursorRefusalReason =
  | 'malformed'
  | 'legacy'
  | 'unverified'
  | 'expired'
  | 'view_mismatch'
  | 'query_mismatch'
  | 'revision_changed'
  | 'source_unavailable'

export type ReadCursorRefusalMessages = Partial<Record<ReadCursorRefusalReason, string>>

interface ReadCursorBody {
  a: string
  s: string
  b: string
  r: string | null
  p: unknown
  e: number
}

/**
 * A stable fingerprint over everything that must not change between two pages of one read.
 *
 * Hashed rather than carried verbatim because a participant list or a filter bag would put the
 * question back into a token that exists to be opaque, and because the fingerprint only ever needs
 * to be compared, never read. It is NOT authentication: the MAC is.
 */
export function readCursorBinding(parts: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(parts ?? null, (_key, value: unknown) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    }), 'utf8')
    .digest('hex')
    .slice(0, 16)
}

function readCursorMac(body: string, scope: ReadCursorScope): Buffer {
  return createHmac('sha256', readCursorKey())
    .update(`${READ_CURSOR_FORMAT}.${body}`, 'utf8')
    .update('\u0000', 'utf8')
    .update(JSON.stringify([scope.tenantId, scope.actorId]), 'utf8')
    .digest()
}

/** Seal a typed domain keyset with the same authenticated envelope as timestamp/id cursors. */
export function sealReadCursor(
  claims: ReadCursorBindingClaims & { position: unknown; now?: number }
): string {
  const payload: ReadCursorBody = {
    a: claims.adapter,
    s: claims.shape,
    b: claims.binding,
    r: claims.revision ?? null,
    p: claims.position,
    e: (claims.now ?? Date.now()) + READ_CURSOR_TTL_MS,
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `${READ_CURSOR_FORMAT}.${body}.${readCursorMac(body, claims.scope).toString('base64url')}`
}

function defaultRefusalMessage(field: string, reason: ReadCursorRefusalReason): string {
  switch (reason) {
    case 'legacy':
      return `workspace_read ${field} is not a continuation token this read issued: it predates authenticated continuation tokens and cannot be resumed; omit it to start over.`
    case 'expired':
      return `workspace_read ${field} has expired: a continuation token is valid for ${READ_CURSOR_TTL_MS / 60_000} minutes after its page was served. Omit it to start the read over.`
    case 'query_mismatch':
      if (field === 'email_cursor') {
        return 'workspace_read email_cursor was issued for a different question. If question or selectors change, restart without email_cursor. Only an unchanged read may repeat its original question and email_cursor.'
      }
      return `workspace_read ${field} was issued for a different question. A continuation token resumes the exact read that produced it, so every selector of that read must be repeated unchanged; change one and start a new read without the token.`
    case 'revision_changed':
      return `workspace_read ${field} was issued against an earlier revision of this source, which has changed since. Continuing would mix two revisions; omit the token to start the read over.`
    case 'source_unavailable':
      return `workspace_read ${field} continues a read whose source this read can no longer reach: the subject no longer resolves for this workspace user, or access to it was withdrawn. The walk cannot be resumed and the earlier pages are not a complete answer; omit the token to start over.`
    case 'malformed':
    case 'unverified':
    case 'view_mismatch':
      return `workspace_read ${field} is not a continuation token this read issued. Present the token from the previous page verbatim, or omit it to start over.`
  }
}

/** A pre-v1 token was bare base64url JSON with a numeric `v`. Recognised only to name it. */
function isLegacyReadCursor(token: string): boolean {
  if (!READ_CURSOR_PART.test(token)) return false
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as unknown
    return (
      !!parsed && typeof parsed === 'object' && typeof (parsed as { v?: unknown }).v === 'number'
    )
  } catch {
    return false
  }
}

function verifiedCursorBody(
  input: { token: string; scope: ReadCursorScope },
  refuse: (reason: ReadCursorRefusalReason) => never,
  allowOversizedStoredToken = false,
): ReadCursorBody {
  const token = input.token.trim()
  if (token.length === 0 || (!allowOversizedStoredToken && token.length > READ_CURSOR_MAX_LENGTH)) return refuse('malformed')
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== READ_CURSOR_FORMAT) {
    return refuse(isLegacyReadCursor(token) ? 'legacy' : 'malformed')
  }
  const [, body, signature] = parts as [string, string, string]
  if (!READ_CURSOR_PART.test(body) || !READ_CURSOR_PART.test(signature)) return refuse('malformed')
  const supplied = Buffer.from(signature, 'base64url')
  // A non-canonical encoding of the right bytes is still not the token this read issued.
  if (supplied.toString('base64url') !== signature) return refuse('malformed')
  const expected = readCursorMac(body, input.scope)
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return refuse('unverified')
  }
  let candidate: Partial<ReadCursorBody> | null
  try {
    candidate = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8')
    ) as Partial<ReadCursorBody>
  } catch {
    return refuse('malformed')
  }
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    typeof candidate.a !== 'string' ||
    typeof candidate.s !== 'string' ||
    typeof candidate.b !== 'string' ||
    !(candidate.r === null || typeof candidate.r === 'string') ||
    !Number.isSafeInteger(candidate.e)
  ) {
    return refuse('malformed')
  }
  return candidate as ReadCursorBody
}

// These positions remain useful across turns. Access, selectors and any content pins are checked on each read.
// Keep the signed v1 field for compatibility, but never advertise an expiry the reader does not enforce.
function cursorHasExpiry({ a, s }: ReadCursorBody): boolean {
  if (a === 'email' && s.startsWith('email.')) return false
  return !(a === 'chat' && (
    s === 'chat.thread_recency' || s === 'chat.topic_search' || s === 'chat.transcript' || s === 'chat.transcript.message-content'
  ))
}

function cursorExpiresAt(value: string, scope: ReadCursorScope, retainedByServer: boolean): string | null {
  // Some adapters prefix a sealed cursor with their own record or part reference.
  const start = value.indexOf(`${READ_CURSOR_FORMAT}.`)
  if (start < 0) return null
  try {
    const body = verifiedCursorBody({ token: value.slice(start), scope }, reason => {
      throw readCursorStaleError('cursor', reason)
    }, retainedByServer)
    return cursorHasExpiry(body) ? new Date(body.e).toISOString() : null
  } catch (error) {
    if (error instanceof ReadCursorStaleError) return null
    throw error
  }
}

/** Display only the signed issuance + READ_CURSOR_TTL_MS, never the position or token. */
export function readCursorExpiresAt(value: string, scope: ReadCursorScope): string | null {
  return cursorExpiresAt(value, scope, false)
}

/** Expiry for a cursor already loaded from a bound server paging receipt. */
export function readStoredCursorExpiresAt(value: string, scope: ReadCursorScope): string | null {
  return cursorExpiresAt(value, scope, true)
}

type OpenReadCursorInput = ReadCursorBindingClaims & {
  token: string
  field: string
  now?: number
  messages?: ReadCursorRefusalMessages
}

/** One verification path for public cursors and cursors fetched from a bound server receipt. */
function openReadCursorBody(input: OpenReadCursorInput, retainedByServer: boolean): unknown {
  const refuse = (reason: ReadCursorRefusalReason): never => {
    throw readCursorStaleError(input.field, reason, input.messages)
  }
  const candidate = verifiedCursorBody(input, refuse, retainedByServer)
  if (cursorHasExpiry(candidate) && candidate.e <= (input.now ?? Date.now())) return refuse('expired')
  if (candidate.a !== input.adapter || candidate.s !== input.shape) return refuse('view_mismatch')
  if (candidate.b !== input.binding) return refuse('query_mismatch')
  if (candidate.r !== (input.revision ?? null)) return refuse('revision_changed')
  return candidate.p
}

/** Verify the shared envelope; the domain must validate its exact sort-position fields. */
export function openReadCursor(input: OpenReadCursorInput): unknown {
  return openReadCursorBody(input, false)
}

/** Open a signed cursor fetched from a tenant-bound Tool Broker receipt, preserving every other check. */
export function openStoredReadCursor(input: OpenReadCursorInput): unknown {
  return openReadCursorBody(input, true)
}

/**
 * The typed refusal for a continuation the codec verified but the source can no longer serve.
 *
 * For the reader that learns it only after re-running the read: an irreparable source is reported
 * as such, never as an empty last page that reads like the end of the walk.
 */
export function readCursorStaleError(
  field: string,
  reason: ReadCursorRefusalReason,
  messages?: ReadCursorRefusalMessages
): ReadCursorStaleError {
  return new ReadCursorStaleError(
    field,
    reason,
    messages?.[reason] ?? defaultRefusalMessage(field, reason)
  )
}

export function encodeReadCursor(
  input: ReadCursorBindingClaims & { position: ReadCursorPosition; now?: number }
): string {
  return sealReadCursor({
    ...input,
    position: { at: input.position.at, id: input.position.id },
  })
}

/**
 * Verify a keyset token this surface issued, for this adapter, shape, question, revision, tenant
 * and actor — or refuse it with a typed {@link ReadCursorStaleError}.
 *
 * The refusals are deliberately different sentences. "Not a token this read issued" is a malformed,
 * foreign or altered string; "issued for a different question" is a real token pointed at changed
 * arguments; "expired" and "earlier revision" say the walk itself is over. Every one of them is a
 * restart, and none of them is ever an empty last page.
 */
export function decodeReadCursor(
  input: ReadCursorBindingClaims & {
    token: string
    /** The model-facing field the token arrived in, so the refusal names something the caller can fix. */
    field: string
    now?: number
    messages?: ReadCursorRefusalMessages
  }
): ReadCursorPosition {
  return validateReadCursorPosition(openReadCursor(input), input.field, input.messages)
}
export function validateReadCursorPosition(value: unknown, field: string, messages?: ReadCursorRefusalMessages): ReadCursorPosition {
  const position = value as Partial<ReadCursorPosition> | null
  if (
    !position ||
    typeof position !== 'object' ||
    typeof position.at !== 'string' ||
    typeof position.id !== 'string' ||
    !READ_CURSOR_UUID.test(position.id) ||
    !Number.isFinite(new Date(position.at).getTime())
  ) {
    throw readCursorStaleError(field, 'malformed', messages)
  }
  return { at: position.at, id: position.id.toLowerCase() }
}

export function encodeReadOffsetCursor(
  input: ReadCursorBindingClaims & { position: ReadOffsetCursorPosition; now?: number }
): string {
  return sealReadCursor({
    ...input,
    position: { o: input.position.offset, c: input.position.character },
  })
}

/** The offset counterpart of {@link decodeReadCursor}: same envelope, same key, same refusals. */
export function decodeReadOffsetCursor(
  input: ReadCursorBindingClaims & {
    token: string
    field: string
    now?: number
    messages?: ReadCursorRefusalMessages
  }
): ReadOffsetCursorPosition {
  const position = openReadCursor(input) as Partial<{ o: number; c: number }> | null
  if (
    !position ||
    typeof position !== 'object' ||
    !Number.isSafeInteger(position.o) ||
    (position.o as number) < 0 ||
    !Number.isSafeInteger(position.c) ||
    (position.c as number) < 0
  ) {
    throw readCursorStaleError(input.field, 'malformed', input.messages)
  }
  return { offset: position.o as number, character: position.c as number }
}

export interface ReadAdapterCoverage {
  /** Exact urgent/high/total task counts in the requested scope, before pagination (task open enumeration). */
  urgent_count?: number
  high_count?: number
  total_count?: number
  /** All urgent plus a labelled leading high selection; not full-population exhaustion. */
  priority_overview_complete?: boolean
  high_returned_count?: number
  /** Source scope measurement, distinct from contract-relative complete_for_request. */
  status?: ReadCoverageStatus
  complete_for_request: boolean
  has_more: boolean
  /**
   * How large the matching population is, bounded by {@link COVERAGE_MATCH_COUNT_CEILING}.
   *
   * NOT the number of rows the paging statement fetched. That number is `returned_count + 1`
   * whenever anything remains, and reporting it here made `examined - returned` — which is what the
   * Broker publishes as `omitted_count` — read as "one more record exists" over a backlog of 48.
   */
  examined_count: number
  returned_count: number
  /** Matching entries that earlier pages of this list already delivered and that still match. */
  shown_before?: number
  /** `examined_count` also counts entries that were not checked against the filter yet, or the count stopped early. */
  upper_bound?: true
  lower_bound?: true
  /** Exact remainder after this page, excluding positions shown on earlier reads. */
  omitted_count?: number
  negative_claims_allowed: boolean
  /**
   * The scan reached the end of its own predicate, so the returned set IS the filtered population.
   * Distinct from `!has_more`, which only says the window was not full: a rank pool can return
   * every row it pooled and still have exhausted nothing.
   */
  predicate_exhausted: boolean
}

export interface ReadAdapterAuthority {
  entity: string
  source_of_truth: string
  tenant_scoped: true
  /** Access remains tenant-scoped; this separately identifies who owns the returned content. */
  content_scope?: 'tenant' | 'platform'
  read_path: 'prepared_overview' | 'canonical_domain_service' | 'static_catalogue'
}

/**
 * Identity evidence, when the read resolved one.
 *
 * The minimum every domain must state. A domain resolution carries more than this and passes
 * through structurally; no index signature, because a resolution shaped like anything is a
 * resolution nobody can read.
 */
export interface ReadAdapterResolution {
  input_kind: string
  method: string
  outcome: 'unambiguous' | 'ambiguous' | 'unresolved'
  /** Canonical ref actually chosen by an unambiguous producer; never a candidate. */
  resolved_ref?: string
  matched_person_count: number
  address_count: number
  alternatives_count: number
}

/**
 * What the read established, next to what was asked for.
 *
 * It rides on the envelope rather than in the records, because it is a statement about the records
 * rather than one of them. `executed_shape` is written by the code that ran the query: the trace
 * that reported `order_by: newest_first` while rank ordering actually executed is structurally
 * impossible when the shape is copied out of the result instead of out of the request.
 */
export interface ReadAdapterAnswerability {
  answer_contract: AnswerContract
  executed_shape: string
  answerability: AnswerabilityVerdict['answerability']
  reason_code: string
  /** Present only under INSUFFICIENT, and then it is the first line of the tool result. */
  directive: string | null
  resolution: ReadAdapterResolution | null
}

/**
 * Per-stage wall-clock from inside one domain read, in milliseconds, named by that domain.
 *
 * Deliberately open: the stages a read has are the read's own business, and a fixed vocabulary
 * here would either be wrong for the next domain or force every domain to report zeros for stages
 * it does not have. The broker records whatever arrives on the run row, so the names have to be
 * chosen to read well there.
 */
export type ReadAdapterStageTimings = Record<string, number>

/** Facts supplied by the canonical query owner, never reconstructed from the user's prose. */
export interface ReadAdapterPredicateFacts {
  readonly requested: Readonly<Record<string, unknown>>
  readonly executed: Readonly<Record<string, unknown>> | null
  readonly unserved_fields: readonly string[]
}

/** Owner-scoped mailbox facts for one executed read. Counts never include message pagination. */
export interface MailboxReadStatus {
  active: number
  inactive: number
  sync_unavailable: number
  no_recorded_sync: number
  unsynced?: string[]
  /** Switched on and synced before, but not any more. */
  stalled?: Array<{ name: string; last_success_vienna: string }>
  /** Without a connection: the stored mail is read, no new mail arrives. */
  not_connected?: Array<{ name: string; last_success_vienna: string | null; last_mail_vienna?: string }>
  /** Connected and importing for the first time. */
  setting_up?: string[]
  /** Mails this read covered for which search by meaning is not ready. */
  waiting?: number
  waiting_since?: string | null
}

export interface ReadAdapterMeta {
  mailbox_status?: MailboxReadStatus
  knowledge_view?: { area: 'development' | 'knowledge'; view: 'current' | 'search' | 'changes'; coverage: 'complete' | 'partial'
    /** Of a look-up by name: what the page of each name holds. */ named?: import('../../db/operations/knowledgeNames').NamePage[] }
  /** The days and numbers of a development overview, beside its listed records. */
  change_overview?: import('../../ai-employees/canonical/runtime/changeOverview').ChangeOverview
  test_data?: { group: string; collapsed_count: number; recovery: string }
  /** Issued only through the separate internal server page argument. */
  server_checkpoint?: ServerReadCheckpoint | null
  /** The next record would exceed the response. The caller stops here and keeps the position. */
  response_full?: true
  /** A deadline is not evidence that the underlying SQL/provider work actually stopped. */
  read_outcome?: {
    status: 'deadline' | 'timed_out' | 'index_lag'
    retryable: boolean
    timeout_ms?: number
    elapsed_ms?: number
    state?: 'still_running' | 'restarted'
    waited_ms?: number
    cursor_consumed?: false
    records_delivered_this_page?: 0
    repeat_count?: number
    restart_required?: true
    directive?: string
    cancellation?: 'requested_not_confirmed'
    required_next_domain?: string
  }
  /** Measured preparation progress for authorized sources; absent is unknown, not current. */
  index_lag?: ReadIndexLag & { direct_read_performed: boolean }
  predicate_facts?: ReadAdapterPredicateFacts
  source_refs: string[]
  coverage: ReadAdapterCoverage
  limitations: string[]
  authority: ReadAdapterAuthority
  query_shape: string
  continuation: {
    supported: boolean
    token: string | null
  }
  answerability: ReadAdapterAnswerability
  /** Present only when an email read can state the requested and executed semantic dimensions. */
  email_query_dimension_comparison?: EmailQueryDimensionsComparisonV1
  /**
   * Present only on a knowledge object read: the subject, and the citation tables its records
   * index into. It rides on the envelope for the same reason coverage does — it is a statement
   * about the whole record set, and repeating it inside every record is what made the complete
   * page too large to return.
   */
  knowledge_citations?: KnowledgeCitationIndex
  /** Absent when the domain read reports no stages. Never fabricated as zeros. */
  stage_timings?: ReadAdapterStageTimings
  /**
   * Present only on a page whose rows name a tool: each tool's directory text once for the page,
   * keyed by the row `tool`. Repeating it inside every row is what made the action page large
   * while adding no per-row information (evidence planer-denken-7tage-tools-20261211 F14).
   */
  tool_descriptions?: Record<string, string>
}

export interface ReadAdapterResult<TRecord> {
  records: TRecord[]
  meta: ReadAdapterMeta
}

export interface ReadAdapterDeadlineRead<TRecord> {
  demand?: KnowledgeReadDemand
  startedAt: number
  /** Statements the read has sent. A growing number shows that the previous ones finished. */
  statements?: () => number
  result: Promise<ReadAdapterResult<TRecord>>
}

export interface ReadAdapterDeadlineContinuation<TRecord> {
  token: string
  pending?: ReadAdapterDeadlineRead<TRecord>
  restarting?: boolean
  retain: (read: ReadAdapterDeadlineRead<TRecord>) => void
}

// Only explicitly published, fully authorized envelopes are eligible. Building an intermediate
// envelope alone is not a checkpoint: it may still need privacy, revision or byte-fit checks.
const readDeadlineCheckpoints = new WeakMap<AbortSignal, (result: ReadAdapterResult<unknown>) => void>()
const readDeadlineTimes = new WeakMap<AbortSignal, number>()
/** Adapters that took the deadline as a source bound cannot continue the same work past it. */
const readDeadlineBound = new WeakSet<AbortSignal>()

/** Monotonic deadline for the current adapter call, if it has one. */
export function readAdapterDeadline(signal?: AbortSignal): number | undefined {
  if (!signal) return undefined
  const deadline = readDeadlineTimes.get(signal)
  if (deadline !== undefined) readDeadlineBound.add(signal)
  return deadline
}

export function publishReadAdapterPartial<TRecord>(
  signal: AbortSignal | undefined,
  result: ReadAdapterResult<TRecord>
): void {
  if (signal && !signal.aborted) readDeadlineCheckpoints.get(signal)?.(result)
}

/**
 * Bound one adapter call while keeping a read deadline separate from broker/user cancellation.
 * The local signal stops cooperative stages; the returned envelope never claims an in-flight
 * database or provider operation was cancelled. Late completion/rejection stays observed.
 */
export async function runReadAdapterWithDeadline<TRecord>(input: {
  timeoutMs: number
  signal?: AbortSignal
  emptyResult: ReadAdapterResult<TRecord>
  read: (signal: AbortSignal) => Promise<ReadAdapterResult<TRecord>>
  continuation?: ReadAdapterDeadlineContinuation<TRecord>
  /** Keep waiting past timeoutMs for a first record, until no database statement of the read moved for this long. */
  waitWhileProgressMs?: number
}): Promise<ReadAdapterResult<TRecord>> {
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0 || input.timeoutMs > 2_147_483_647) {
    throw new RangeError('Read adapter deadline must fit a positive timer interval in milliseconds.')
  }
  input.signal?.throwIfAborted()
  const continuation = input.continuation
  const controller = continuation?.pending?.demand?.controller ?? new AbortController()
  const demand = continuation?.pending ? continuation.pending.demand :
    continuation && input.emptyResult.meta.query_shape === 'knowledge.deadline_unserved'
      ? new KnowledgeReadDemand(controller) : undefined
  const waitStartedAt = performance.now()
  const counter = createDbStatementCounterScope()
  const activeRead = continuation?.pending ?? {
    ...(demand ? { demand } : {}),
    startedAt: waitStartedAt,
    statements: counter.wireQueries,
    result: Promise.resolve().then(() => {
      controller.signal.throwIfAborted()
      return counter.run(() => input.read(controller.signal))
    }),
  }
  let progress = { at: waitStartedAt, statements: activeRead.statements?.() ?? 0 }
  /** How long this call may still wait for a first record. Slow work continues, a hang ends. */
  const waitLeft = () => {
    if (input.waitWhileProgressMs === undefined) return 0
    const statements = activeRead.statements?.() ?? 0
    if (statements !== progress.statements) progress = { at: performance.now(), statements }
    return progress.at + input.waitWhileProgressMs - performance.now()
  }
  let checkpoint = input.emptyResult
  let checkpointAvailable = input.emptyResult.records.length > 0 || input.emptyResult.meta.coverage.complete_for_request
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      input.signal?.removeEventListener('abort', cancel)
      readDeadlineCheckpoints.delete(controller.signal)
      readDeadlineTimes.delete(controller.signal)
    }
    const cancel = () => {
      if (settled) return
      settled = true
      cleanup()
      controller.abort(input.signal?.reason)
      reject(input.signal?.reason)
    }
    const expire = () => {
      if (settled) return
      if (input.signal?.aborted) return cancel()
      // An empty page only makes the caller ask again for the read that is already running.
      // A reader that bounds its transaction by this deadline has ended and cannot be waited for.
      if (input.waitWhileProgressMs !== undefined && !checkpoint.records.length && !readDeadlineBound.has(controller.signal)) {
        const left = waitLeft()
        if (left > 0) return openWindow(left)
        if (continuation) {
          settled = true
          cleanup()
          const error = new ReadAdapterRequestError('unavailable', `This read made no progress for ${
            Math.round(input.waitWhileProgressMs / 1000)} s and was stopped after ${
            Math.round((performance.now() - activeRead.startedAt) / 1000)} s. No record was delivered. This establishes neither absence nor coverage. Use narrower selectors or answer without this read and name the gap.`)
          controller.abort(error)
          return reject(error)
        }
      }
      settled = true
      cleanup()
      // A signed source position takes precedence over an in-process read.
      // Keep it unchanged even when no record fitted before the deadline.
      const sourcePosition = checkpoint.meta.continuation.token
      if (continuation && !sourcePosition) {
        // Decided 01.12.2026 19:42: an adapter that took this deadline as a
        // source bound ends its transaction at it, so the same in-flight read cannot serve a later
        // page. Do not retain it: the next page next restarts the same selectors in a new
        // transaction with its own deadline. Every other resumable read keeps its retained work.
        if (readDeadlineBound.has(controller.signal)) {
          continuation.restarting = true
          controller.abort(new DOMException(
            'Read deadline exceeded; the next page next restarts this read in a new transaction.',
            'TimeoutError'))
        } else {
          demand?.pause()
          continuation.retain(activeRead)
        }
        const now = performance.now()
        const elapsedMs = Math.round(now - activeRead.startedAt)
        const state = continuation.pending ? 'still_running' : continuation.restarting ? 'restarted' : undefined
        const next = 'Call the same read with page next, or tell the user in their language that they can say "continue" to resume it. Coverage remains unknown.'
        const directive = demand && !continuation.restarting
          ? `No new records were delivered. The selectors and cursor are unchanged. Further judgments wait for continuation. ${next}`
          : state === 'still_running'
          ? `This page contains no new records because the read is still running. The selectors and cursor are unchanged. ${next}`
          : state === 'restarted'
            ? `This page contains no new records. The earlier read is unavailable and required a restart. The server restarted it with the same selectors and retained a new continuation. ${next}`
            : `Elapsed read time is ${elapsedMs / 1000} s. The read continues on the server. Call the same read with page next to receive its result; until then coverage is unknown and nothing is established as absent.`
        resolve({
          ...input.emptyResult,
          meta: {
            ...input.emptyResult.meta,
            coverage: { ...input.emptyResult.meta.coverage, status: 'unknown', has_more: true,
              complete_for_request: false, negative_claims_allowed: false, predicate_exhausted: false },
            continuation: { supported: true, token: continuation.token },
            answerability: { ...input.emptyResult.meta.answerability, answerability: 'INSUFFICIENT',
              reason_code: 'read_deadline_exceeded', directive },
            limitations: [directive,
              'If you reply with this read still open, tell the user in their language that they can say “continue” to resume this read. Name the read and what remains unchecked.',
              ...input.emptyResult.meta.limitations],
            read_outcome: {
              status: 'deadline', retryable: true, timeout_ms: input.timeoutMs, elapsed_ms: elapsedMs,
              ...(state ? { state, waited_ms: Math.round(now - waitStartedAt), cursor_consumed: false,
                records_delivered_this_page: 0, directive } : {}),
              ...(state === 'restarted' ? { restart_required: true } : {}),
            },
          },
        })
        return
      }
      const checkedCount = checkpointAvailable ? Math.max(checkpoint.records.length, checkpoint.meta.coverage.examined_count) : null
      const recordedTotal = checkpoint.meta.coverage.total_count
      const totalCount = checkpointAvailable && typeof recordedTotal === 'number' &&
        Number.isSafeInteger(recordedTotal) && recordedTotal >= checkpoint.records.length
        ? recordedTotal : null
      const progress = checkedCount === null
        ? 'No authorized checkpoint completed; examined progress and total count are unknown.'
        : `At least ${checkedCount} records examined out of ${totalCount ?? 'an unknown total'}; only the returned content is established.`
      const waitedMs = input.waitWhileProgressMs === undefined ? input.timeoutMs : Math.round((performance.now() - waitStartedAt) / 1000) * 1000
      const directive = `Search stopped after ${waitedMs / 1000} s (deadline). ${progress} Explicitly disclose that the search stopped; never say "nothing found". This deadline establishes neither absence nor complete coverage.`
      const recovery = sourcePosition
        ? 'Continue with the exact returned cursor and unchanged selectors; earlier pages are not repeated.'
        : 'No continuation cursor completed. Do not invent a cursor or treat this as an empty completed search. At most one unchanged retry is allowed in this turn; after two unsuccessful identical searches do not execute a third. Disclose the deadline and the unknown coverage, or choose genuinely different explicit selectors.'
      controller.abort(new DOMException(directive, 'TimeoutError'))
      resolve({
        ...checkpoint,
        meta: {
          ...checkpoint.meta,
          coverage: {
            ...checkpoint.meta.coverage,
            status: checkedCount !== null && checkedCount > 0 ? 'partial' : 'unknown',
            complete_for_request: false,
            negative_claims_allowed: false,
            predicate_exhausted: false,
          },
          answerability: {
            ...checkpoint.meta.answerability,
            answerability: checkpoint.meta.answerability.answerability === 'INSUFFICIENT' || !checkpoint.records.length
              ? 'INSUFFICIENT' : 'USEFUL_PARTIAL',
            reason_code: 'read_deadline_exceeded',
            directive,
          },
          limitations: [...new Set([directive, recovery,
            'Cooperative cancellation was requested. In-flight source work may still finish; its cancellation is not confirmed.',
            ...checkpoint.meta.limitations])],
          read_outcome: { status: 'deadline', retryable: true, timeout_ms: waitedMs,
            cancellation: 'requested_not_confirmed' },
        },
      })
    }
    let expiresAt = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    // A new window rechecks the rights of a paused reader before it sends anything else.
    // A caller that keeps waiting never paused: its demand stays open until this call ends the read,
    // so a longer wait does not discard requests that are already prepared.
    function openWindow(windowMs: number) {
      const ms = Math.ceil(Math.min(windowMs, input.timeoutMs))
      const waits = input.waitWhileProgressMs !== undefined
      if (!waits || !expiresAt) demand?.open(waits ? Infinity : performance.now() + ms)
      expiresAt = performance.now() + ms
      clearTimeout(timer)
      timer = setTimeout(expire, ms)
      readDeadlineTimes.set(controller.signal, expiresAt)
    }
    openWindow(input.timeoutMs)
    // The deadline reaches every read, paged or not. Delivery stays bounded by the
    // timer; a paged adapter may now bound its transaction to the same deadline instead of running
    // one transaction across the whole read (decided 01.12.2026 19:42).
    readDeadlineCheckpoints.set(controller.signal, result => {
      checkpoint = result as ReadAdapterResult<TRecord>
      checkpointAvailable = true
      // A synchronous shaping loop cannot yield to the timer; its explicit checkpoints can.
      if (performance.now() >= expiresAt) expire()
    })
    input.signal?.addEventListener('abort', cancel, { once: true })
    activeRead.result.then(result => {
      if (settled) return
      input.signal?.throwIfAborted()
      if (performance.now() >= expiresAt && input.waitWhileProgressMs === undefined) {
        // A late final envelope must not erase the committed position with
        // a null token and send a completed order down the restart branch.
        if (checkpoint.meta.query_shape !== 'knowledge.atomic_search' ||
            !checkpoint.meta.continuation.token || result.meta.continuation.token) {
          checkpoint = result
          checkpointAvailable = true
        }
        return expire()
      }
      settled = true
      cleanup()
      resolve(result)
    }, error => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }).catch(error => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    })
  })
}

/**
 * What every domain read carries regardless of domain.
 *
 * `question` is recorded and never parsed. Adapters that read it would turn "takes a question AND
 * filters" into "the question is enough", which is the shape that produced a confident wrong date.
 */
export interface WorkspaceReadInputBase {
  domain: WorkspaceReadDomain
  tenantId: string
  userId: string
  answerContract: AnswerContract
  question?: string
  count: number
  signal?: AbortSignal
}

export interface ReadAdapter<TInput, TRecord> {
  readonly entity: string
  read(input: TInput, serverPage?: ServerReadPage): Promise<ReadAdapterResult<TRecord>>
}

export class ReadAdapterRequestError extends Error {
  constructor(
    readonly code: 'invalid_request' | 'not_found' | 'stale_cursor' | 'unavailable',
    message: string,
    readonly email_query_dimension_comparison?: EmailQueryDimensionsComparisonV1
  ) {
    super(message)
    this.name = 'ReadAdapterRequestError'
  }
}

/**
 * A continuation token this read will not resume, and the one recovery that exists: restart.
 *
 * Typed rather than a sentence inside `invalid_request`, because the caller's next move is always
 * the same — drop the token and read again — whether the token was altered, foreign, expired, or
 * minted on a revision that no longer exists. `field` names the token's field so that move can be
 * stated exactly; `reason` says which of those it was without echoing anything the token carried.
 */
export class ReadCursorStaleError extends ReadAdapterRequestError {
  constructor(
    readonly field: string,
    readonly reason: ReadCursorRefusalReason,
    message: string
  ) {
    super('stale_cursor', message)
    this.name = 'ReadCursorStaleError'
  }
}

/**
 * Assemble one read envelope and let the shared rule decide what it can carry.
 *
 * Adapters supply what they ran and what they covered; the verdict is computed in exactly one
 * place. Two sites that both decide a tri-state is how the word AUTHORITATIVE stops meaning
 * anything — they drift, and both keep returning a verdict.
 */
/** Keep an exact read lossless when its JSON record is larger than one broker reply. */
export function pageExactReadRecord(input: {
  record: Record<string, unknown>
  fragmentIdentity: Record<string, unknown>
  claims: ReadCursorBindingClaims
  cursor?: string
  cursorField: string
  signal?: AbortSignal
  build: (record: Record<string, unknown>, token: string | null, fragment: boolean) => ReadAdapterResult<Record<string, unknown>>
}): ReadAdapterResult<Record<string, unknown>> {
  const { record, fragmentIdentity, claims, cursor, cursorField, signal, build } = input
  const start = cursor ? decodeReadOffsetCursor({ ...claims, token: cursor, field: cursorField }).character : 0
  // Count both the broker envelope and the JSON encoding used when it replays the result.
  const fits = (read: ReadAdapterResult<Record<string, unknown>>) => {
    const serialized = JSON.stringify({ result: { records: read.records, read_adapter_meta: read.meta,
      warnings: read.meta.limitations.map(message => ({ code: 'PARTIAL_RESULT', message })),
      provenance: { source_refs: read.meta.source_refs },
    } }, null, 2)
    return Buffer.byteLength(JSON.stringify(serialized), 'utf8') + 4096 <= TOOL_BROKER_RUN_RESULT_MAX_BYTES
  }
  if (!start) {
    const result = build(record, null, false)
    if (fits(result)) return result
  }
  const text = Array.from(JSON.stringify(record))
  let low = start + 1
  let high = text.length
  let best: ReadAdapterResult<Record<string, unknown>> | undefined
  while (low <= high) {
    signal?.throwIfAborted()
    const end = Math.floor((low + high) / 2)
    const token = end < text.length
      ? encodeReadOffsetCursor({ ...claims, position: { offset: 0, character: end } }) : null
    const candidate = build({ ...fragmentIdentity, content_fragment: { encoding: 'json',
      offset_unit: 'unicode_code_point', offset: start, end, total: text.length, text: text.slice(start, end).join(''),
    } }, token, true)
    if (fits(candidate)) { best = candidate; low = end + 1 } else high = end - 1
  }
  if (!best) throw new ReadAdapterRequestError('invalid_request', 'Could not serve this continuation. Restart with the exact source reference.')
  return best
}

export function buildReadAdapterResult<TRecord>(input: {
  records: TRecord[]
  sourceRefs: string[]
  examinedCount: number
  hasMore: boolean
  predicateExhausted: boolean
  negativeClaimsAllowed: boolean
  /**
   * Set ONLY by a read that serves a derived view — a projection, a rendering, a cache — and then it
   * says whether that view is in sync with the rows it derives from. Left unset by every read that
   * touches its own tables, which is what keeps this additive: absent means the question does not
   * apply, and the verdict is decided exactly as it was before the field existed.
   */
  derivedViewCurrent?: boolean
  limitations?: string[]
  authority: ReadAdapterAuthority
  queryShape: string
  answerContract: AnswerContract
  resolution?: ReadAdapterResolution | null
  continuation?: ReadAdapterMeta['continuation']
  emailQueryDimensionComparison?: EmailQueryDimensionsComparisonV1
  predicateFacts?: ReadAdapterPredicateFacts
  knowledgeCitations?: KnowledgeCitationIndex
  stageTimings?: ReadAdapterStageTimings
}): ReadAdapterResult<TRecord> {
  const continuation = input.continuation ?? { supported: false, token: null }
  const shapeVerdict = computeAnswerability({
    answerContract: input.answerContract,
    executedShape: input.queryShape,
    coverage: {
      has_more: input.hasMore,
      predicate_exhausted: input.predicateExhausted,
      negative_claims_allowed: input.negativeClaimsAllowed,
      returned_count: input.records.length,
      // The directive may only offer the door this shape actually has. One envelope owns both
      // facts, so the sentence and the token cannot disagree.
      continuation_supported: continuation.supported,
      // Spread rather than assigned, so a read that is not a derived view leaves the key absent
      // rather than declaring `undefined` — the two are the same to the rule and not the same to a
      // reader of this object.
      ...(input.derivedViewCurrent === undefined
        ? {}
        : { derived_view_current: input.derivedViewCurrent }),
    },
    resolution: input.resolution
      ? {
          outcome: input.resolution.outcome,
          alternatives_count: input.resolution.alternatives_count,
        }
      : undefined,
  })
  /*
   * The shape verdict answers whether the executed query can carry its own contract. An accepted
   * P08 `different_question` classification is stricter: the records may still be useful, but the
   * executed semantic dimensions cannot establish the ORIGINAL question. Reuse the canonical
   * dimension-mismatch verdict verbatim; this changes no query, data, or raw coverage fact.
   */
  const verdict: AnswerabilityVerdict =
    shapeVerdict.answerability !== 'INSUFFICIENT' &&
    input.predicateFacts &&
    (input.predicateFacts.executed === null || input.predicateFacts.unserved_fields.length > 0)
      ? {
          answerability: 'INSUFFICIENT',
          reason_code: 'requested_predicate_unserved',
          directive:
            'The requested predicate was not fully executed. The returned evidence cannot establish the requested answer.',
        }
      : input.emailQueryDimensionComparison?.classification === 'different_question'
        ? {
            answerability: 'INSUFFICIENT',
            reason_code: 'dimension_mismatch',
            directive: 'This read cannot establish the requested answer.',
          }
        : shapeVerdict
  const limitations = input.limitations ?? []

  return {
    records: input.records,
    meta: {
      source_refs: input.sourceRefs,
      coverage: {
        status:
          input.predicateFacts?.executed === null
            ? 'unknown'
            : input.predicateFacts?.unserved_fields.length
              ? 'partial'
              : computeReadCoverageStatus({
                  answerContract: input.answerContract,
                  executedShape: input.queryShape,
                  coverage: {
                    has_more: input.hasMore,
                    predicate_exhausted: input.predicateExhausted,
                    negative_claims_allowed: input.negativeClaimsAllowed,
                    returned_count: input.records.length,
                    derived_view_current: input.derivedViewCurrent,
                  },
                  resolution: input.resolution ?? undefined,
                }),
        // Complete FOR THE REQUEST, which is a different claim from "complete": an ordered scan
        // that settled an extremum is complete for a fact and not for a list of everything.
        complete_for_request: verdict.answerability === 'AUTHORITATIVE',
        has_more: input.hasMore,
        examined_count: input.examinedCount,
        returned_count: input.records.length,
        negative_claims_allowed:
          input.negativeClaimsAllowed && verdict.answerability !== 'INSUFFICIENT',
        predicate_exhausted: input.predicateExhausted,
      },
      // The directive goes first, never appended. The weak fast model is the test condition, and a
      // caveat printed below the data is a caveat that gets skipped.
      limitations: [...new Set(verdict.directive ? [verdict.directive, ...limitations] : limitations)],
      authority: input.authority,
      query_shape: input.queryShape,
      continuation,
      answerability: {
        answer_contract: input.answerContract,
        executed_shape: input.queryShape,
        answerability: verdict.answerability,
        reason_code: verdict.reason_code,
        directive: verdict.directive,
        resolution: input.resolution ?? null,
      },
      ...(input.predicateFacts ? { predicate_facts: input.predicateFacts } : {}),
      ...(input.emailQueryDimensionComparison
        ? { email_query_dimension_comparison: input.emailQueryDimensionComparison }
        : {}),
      ...(input.knowledgeCitations ? { knowledge_citations: input.knowledgeCitations } : {}),
      ...(input.stageTimings ? { stage_timings: input.stageTimings } : {}),
    },
  }
}
