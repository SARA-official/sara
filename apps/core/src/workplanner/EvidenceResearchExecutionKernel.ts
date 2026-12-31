import { evidenceResearchParticipantSelectors, isEvidenceResearchParticipantTerm } from '../services/evidence-research/TermAnchoring'
import { sql, type Kysely } from 'kysely'
import { EmailRetrievalGatewayService } from '../services/retrieval/EmailRetrievalGatewayService'
import { mailAttachmentAssetAccessPredicate } from '../services/prepared-metadata/PreparedObjectReadService'
import { resolveEvidenceSources } from './EvidenceSourceResolution'
import { linkMailCopies, mailCopiesQuery, sameMessageLine, type MailCopyRow } from './evidenceMailCopies'
import { emailSparseQueryTermsArray } from '../services/retrieval/emailSearchTerms'

import { getDatabase, type Database } from '../config/database'
import {
  emailMessageAiUsablePredicate,
  loadMailSourceIdentities,
  loadResearchMailSourceIdentities,
  mailboxOwnerPredicate,
  mailboxOwnerScopeLimitations,
  mailboxOwnerSourceAccountArray,
  MailboxOwnerScopeError,
  requireMailboxOwner,
  resolveMailboxOwnerScope,
  type MailboxOwnerScope,
} from '../services/MailIdentityService'
import {
  inspectEvidenceResearchDeadline,
  type EvidenceResearchDeadlineContext,
  type EvidenceResearchDeadlineSnapshot,
  type EvidenceResearchPhase,
} from '../services/evidence-research/deadlines'
import {
  PreparedAssetReadinessService,
  type PreparedAssetReadiness,
} from '../services/prepared-work/PreparedAssetReadinessService'
import {
  evidenceResearchFallbackSearchTerms,
  evidenceResearchSearchTerms,
  evidenceResearchStrictTermAlternatives,
  type EvidenceResearchNormalizedRequest,
} from './EvidenceResearchPlanBuilder'
import {
  stableEvidenceResearchKey,
  type EvidenceResearchCandidateInput,
  type EvidenceResearchCandidateSnapshot,
  type EvidenceResearchFindingInput,
} from './EvidenceResearchStore'

export interface EvidenceResearchPartition {
  partition_key: string
  source_account_id: string | null
  selected_only: boolean
  selected_message_ids?: string[]
}

export interface EvidenceResearchCandidateCursor {
  effective_timestamp: string
  message_id: string
  candidate_offset?: number
}

export type EvidenceResearchCandidateDiscoveryMode = 'indexed_search' | 'bounded_scan'

export interface EvidenceResearchCandidatePage {
  candidates: EvidenceResearchCandidateInput[]
  next_cursor: EvidenceResearchCandidateCursor | null
  has_more: boolean
  checkpoint_reason: 'deadline_exhausted' | 'statement_timeout' | null
  resume_mode: EvidenceResearchCandidateDiscoveryMode | null
  deadline: EvidenceResearchDeadlineSnapshot
}

export interface EvidenceResearchAttachmentPage {
  candidates: EvidenceResearchCandidateInput[]
  checkpoint_reason: 'deadline_exhausted' | 'statement_timeout' | null
  deadline: EvidenceResearchDeadlineSnapshot
}

export interface EvidenceResearchSegmentCursor {
  asset_version_id: string
  segment_index: number
  segment_id: string
}

export interface EvidenceResearchDocumentPage {
  candidates: EvidenceResearchCandidateInput[]
  ready_attachment_ids: string[]
  waiting_asset_version_ids: string[]
  blocked_attachment_ids: string[]
  preparation_assets: Array<{
    asset_id: string
    asset_version_id: string
    filename: string
    preparation_requirement: 'native_text' | 'ocr'
  }>
  next_segment_cursor: EvidenceResearchSegmentCursor | null
  has_more_segments: boolean
  checkpoint_reason: 'deadline_exhausted' | 'statement_timeout' | null
  deadline: EvidenceResearchDeadlineSnapshot
}

export function selectEvidenceDocumentTextRequirement(input: {
  native: Pick<PreparedAssetReadiness, 'state' | 'quality'>
  ocr: Pick<PreparedAssetReadiness, 'state' | 'quality'> | null
}): {
  requirement: 'native_text' | 'ocr'
  readiness: Pick<PreparedAssetReadiness, 'state' | 'quality'>
} {
  const nativeUsable =
    input.native.state === 'ready_reusable' &&
    (input.native.quality === null || input.native.quality === 'usable')
  if (nativeUsable || !input.ocr) {
    return { requirement: 'native_text', readiness: input.native }
  }
  if (input.ocr.state !== 'blocked_unsupported') {
    return { requirement: 'ocr', readiness: input.ocr }
  }
  return { requirement: 'native_text', readiness: input.native }
}

export function shouldQueueEvidenceDocumentPreparation(input: {
  state: PreparedAssetReadiness['state']
  queuePreparation: boolean
}): boolean {
  return (
    input.queuePreparation &&
    ['missing', 'stale', 'failed_retryable', 'in_progress'].includes(input.state)
  )
}

export function selectEvidenceDocumentCandidateSeedTerms(input: {
  plannedTerms: readonly string[]
  mandatoryTerms: readonly string[]
}): string[] {
  // The model still owns the vocabulary and which terms are mandatory. This
  // mechanical choice only avoids seeding the expensive document-parent page
  // with optional terms when every accepted row must already match a mandatory
  // anchor. The function's strict/any/exclude predicates remain authoritative.
  return [...(input.mandatoryTerms.length > 0 ? input.mandatoryTerms : input.plannedTerms)]
}

export interface EvidenceResearchEvaluationPage {
  source_reads?: Array<{
    candidate_id: string
    candidate_key: string
    source_ref: string
    complete: boolean
    unavailable_reason: string | null
    next_source_cursor: string | null
  }>
  next_source_cursor?: string | null
  source_read_complete?: boolean
  unavailable_reason?: string | null
  findings: EvidenceResearchFindingInput[]
  checkpoint_reason: 'deadline_exhausted' | 'statement_timeout' | null
  deadline: EvidenceResearchDeadlineSnapshot
}

export interface EvidenceResearchTermCardinality {
  term: string
  matches: number
}

export interface EvidenceResearchMailboxScopedRequest {
  mailboxScope: MailboxOwnerScope
  /** The scope stated for the run's coverage: what was read, what was dropped, or why nothing. */
  limitation: string
  request: EvidenceResearchNormalizedRequest
  emptySourceAccountIds?: string[]
}

/**
 * A run reads its requesting user's own readable mailboxes and nobody else's. Requested mailboxes
 * arrive already intersected with them (`sourceAccountIds`), a foreign one dropped and disclosed;
 * without a request, the user's covered mailboxes become the partitions, and `identities` (every
 * mail identity in the tenant) contributes only the addresses of those.
 */
export function scopeEvidenceResearchRequest(
  request: EvidenceResearchNormalizedRequest,
  sourceAccountIds: string[],
  identities: Array<{ source_account_id: string; account_email: string }> | null
): EvidenceResearchNormalizedRequest {
  if (identities === null) {
    return (request.source_account_ids?.length ?? 0) > 0
      ? { ...request, source_account_ids: sourceAccountIds }
      : request
  }
  const covered = new Set(sourceAccountIds)
  const accountEmails = identities
    .filter((identity) => covered.has(identity.source_account_id.toLowerCase()))
    .map((identity) => identity.account_email)
  return {
    ...request,
    source_account_ids: sourceAccountIds,
    account_emails: [...new Set(accountEmails)],
  }
}

/**
 * Every mail read below runs for one acting user and covers only that user's own readable mailboxes
 * (`integration_account.user_id`). A missing or malformed actor fails closed with
 * `MailboxOwnerScopeError` before any statement is issued; there is no tenant-wide default.
 */
export interface EvidenceResearchExecutionKernelPort {
  /**
   * The acting user's readable mailboxes, intersected with the source accounts the run asked for,
   * and the request rewritten to cover exactly those.
   */
  scopeRequestToActorMailboxes(input: {
    tenantId: string
    actorUserId: string
    request: EvidenceResearchNormalizedRequest
  }): Promise<EvidenceResearchMailboxScopedRequest>
  workspaceIdentity(input: {
    tenantId: string
    actorUserId: string
    signal: AbortSignal
  }): Promise<{ emails: string[]; displayNames: string[] }>
  countTerms(input: {
    tenantId: string
    actorUserId: string
    request: EvidenceResearchNormalizedRequest
    terms: string[]
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
  }): Promise<EvidenceResearchTermCardinality[]>
  discoverCandidates(input: {
    tenantId: string
    actorUserId: string
    request: EvidenceResearchNormalizedRequest
    partition: EvidenceResearchPartition
    cursor: EvidenceResearchCandidateCursor | null
    discoveryMode?: EvidenceResearchCandidateDiscoveryMode
    pageSize: number
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
  }): Promise<EvidenceResearchCandidatePage>
  discoverDocumentLinkedCandidates(input: {
    tenantId: string
    actorUserId: string
    request: EvidenceResearchNormalizedRequest
    partition: EvidenceResearchPartition
    cursor: EvidenceResearchCandidateCursor | null
    pageSize: number
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
  }): Promise<EvidenceResearchCandidatePage>
  expandThreadCandidates?(input: {
    tenantId: string
    actorUserId: string
    request: EvidenceResearchNormalizedRequest
    partition: EvidenceResearchPartition
    candidate: EvidenceResearchCandidateSnapshot
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
  }): Promise<EvidenceResearchAttachmentPage>
  discoverAttachments(input: {
    tenantId: string
    actorUserId: string
    messageCandidates: EvidenceResearchCandidateSnapshot[]
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
  }): Promise<EvidenceResearchAttachmentPage>
  retrieveDocuments(input: {
    tenantId: string
    runId: string
    attachmentCandidates: EvidenceResearchCandidateSnapshot[]
    queuePreparation: boolean
    segmentCursor: EvidenceResearchSegmentCursor | null
    segmentPageSize: number
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
  }): Promise<EvidenceResearchDocumentPage>
  evaluateCandidates(input: {
    tenantId: string
    actorUserId: string
    runId: string
    request: EvidenceResearchNormalizedRequest
    candidates: EvidenceResearchCandidateSnapshot[]
    completeSources?: boolean
    sourceCursor?: string | null
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
  }): Promise<EvidenceResearchEvaluationPage>
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [
    ...new Set(
      value
        .flatMap((item) => {
          if (typeof item === 'string') return [item]
          const candidate = record(item)
          return [
            stringValue(candidate.email),
            stringValue(candidate.address),
            stringValue(candidate.name),
          ].filter((entry): entry is string => Boolean(entry))
        })
        .map((item) => item.trim())
        .filter(Boolean)
    ),
  ]
}

function safeSubject(value: unknown): string | null {
  return typeof value === 'string' && value.trim()
    ? value.replace(/\s+/g, ' ').trim().slice(0, 500)
    : null
}

function safeExcerpt(value: unknown): string | null {
  return typeof value === 'string' && value.trim()
    ? value.replace(/\s+/g, ' ').trim().slice(0, 2_000)
    : null
}

function effectiveTimestamp(row: {
  sent_at: Date | null
  received_at: Date | null
  ingested_at: Date
}): Date {
  return row.sent_at ?? row.received_at ?? row.ingested_at
}

// Search vectors are built as to_tsvector('simple', unaccent(...)), so stored
// lexemes never carry accents. Query terms must be folded the same way or every
// accented term silently matches nothing: 'Auftragsbestätigung' and 'Pölzlhuber'
// each returned zero rows against a corpus holding 683 and 391 of them.
function searchTermQuery(term: string) {
  return sql`websearch_to_tsquery('simple', public.unaccent(${term}))`
}

// search_vector covers subject, snippet, body_text, and from_addr, but not
// to_addrs or cc_addrs, so a message is unfindable by the person it was sent to.
// The ORMAVO proof message carries Emil Pölzlhuber only in its To: header and
// therefore matches no text term at all.
//
// Only address-shaped terms take this path. Containment on the normalized jsonb
// recipient arrays measured ~0.8s; building a tsvector over to_addrs/cc_addrs
// text per row measured 49.6s for a single term, which is unusable at the term
// counts a research run issues. Resolving a person's name to their address stays
// with the model and participant verification, where it already belongs.
function looksLikeEmailAddress(term: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(term.trim())
}

function recipientMatch(term: string) {
  const address = JSON.stringify([term.trim().toLowerCase()])
  return sql<boolean>`(em.to_emails_norm @> ${address}::jsonb or em.cc_emails_norm @> ${address}::jsonb)`
}

function messageMatch(term: string) {
  const text = sql<boolean>`em.search_vector @@ ${searchTermQuery(term)}`
  if (!looksLikeEmailAddress(term)) return text
  return sql<boolean>`(${text} or ${recipientMatch(term)})`
}

function anyTsVectorMatch(vector: any, terms: string[]) {
  if (terms.length === 0) return sql<boolean>`false`
  return sql<boolean>`${vector} @@ (${sql.join(
    terms.map((term) => searchTermQuery(term)),
    sql` || `
  )})`
}

function statementTimedOut(error: unknown): boolean {
  const value = error as { code?: unknown; message?: unknown }
  return (
    value?.code === '57014' ||
    (typeof value?.message === 'string' &&
      value.message.toLowerCase().includes('statement timeout'))
  )
}

/** Whose mailboxes one bounded mail statement may read. */
interface EvidenceResearchMailboxRead {
  tenantId: string
  actorUserId: string
  /** Empty: every readable mailbox of the actor. Otherwise intersected with them. */
  requestedSourceAccountIds: string[]
}

function mailboxReadFor(
  tenantId: string,
  actorUserId: string,
  sourceAccountId?: string | null
): EvidenceResearchMailboxRead {
  return {
    tenantId,
    actorUserId: requireMailboxOwner(actorUserId),
    requestedSourceAccountIds: sourceAccountId ? [sourceAccountId] : [],
  }
}

/**
 * A mail statement whose scope stopped covering any mailbox while the run was in flight — the
 * partition step already refuses a run that starts without one. Nothing was read, and an empty page
 * here would read as "no such mail", so it fails typed instead.
 */
function assertReadableMailboxScope(scope: MailboxOwnerScope | null): void {
  if (scope && !scope.readable) {
    throw new MailboxOwnerScopeError(mailboxOwnerScopeLimitations(scope).join(' '))
  }
}

async function executeBounded<Row>(
  db: Kysely<Database>,
  query: any,
  input: {
    phase: EvidenceResearchPhase
    /** Static operation identity only: never SQL, search terms, or source identifiers. */
    queryLabel:
      | 'email.term_count'
      | 'email.scan_page'
      | 'email.scan_match'
      | 'email.sparse_lookup'
      | 'email.sparse_load'
      | 'email.sparse_verify'
      | 'email.indexed_page'
      | 'document.sparse_lookup'
      | 'document.sparse_load'
      | 'document.candidate_page'
      | 'attachment.page'
      | 'email.copies'
      | 'document.canonical_text'
      | 'document.segment_page'
      | 'evidence.email_excerpt'
      | 'evidence.text_excerpt'
      | 'evidence.document_excerpt'
    configuredStatementTimeoutMs: number
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
    /**
     * Required for any statement that reads mail. The actor's mailboxes are looked up in the
     * statement's own transaction and `query` is then a builder taking that scope; a scope that
     * covers no mailbox issues no mail statement.
     */
    mailbox?: EvidenceResearchMailboxRead
  }
): Promise<{
  rows: Row[]
  checkpoint_reason: 'deadline_exhausted' | 'statement_timeout' | null
  deadline: EvidenceResearchDeadlineSnapshot
  mailbox_scope: MailboxOwnerScope | null
}> {
  if (typeof query === 'function' && !input.mailbox) {
    throw new MailboxOwnerScopeError('A mailbox-scoped statement requires the acting user.')
  }
  const deadline = inspectEvidenceResearchDeadline(
    { ...input.deadline, signal: input.signal },
    input.phase,
    input.configuredStatementTimeoutMs
  )
  input.signal.throwIfAborted()
  if (!deadline.can_schedule) {
    return { rows: [], checkpoint_reason: 'deadline_exhausted', deadline, mailbox_scope: null }
  }
  try {
    const result = await db.transaction().execute(async (transaction) => {
      await sql`select set_config('statement_timeout', ${String(deadline.statement_timeout_ms)}, true)`.execute(
        transaction
      )
      input.signal.throwIfAborted()
      const scope = input.mailbox
        ? await resolveMailboxOwnerScope(transaction, {
            tenantId: input.mailbox.tenantId,
            userId: input.mailbox.actorUserId,
            requestedSourceAccountIds: input.mailbox.requestedSourceAccountIds,
          })
        : null
      if (scope && !scope.readable) return { rows: [] as Row[], scope }
      input.signal.throwIfAborted()
      const statement = typeof query === 'function' ? query(scope) : query
      // SelectQueryBuilder already owns an executor and ignores the argument.
      // RawBuilder requires the database executor explicitly; without it Kysely
      // falls back to NoopQueryExecutor and fails before the SQL can run.
      const compiled = statement.compile(db)
      const executed = (await transaction.executeQuery(compiled)) as { rows: Row[] }
      return { rows: executed.rows, scope }
    })
    input.signal.throwIfAborted()
    return {
      rows: result.rows,
      checkpoint_reason: null,
      deadline,
      mailbox_scope: result.scope,
    }
  } catch (error) {
    input.signal.throwIfAborted()
    if (!statementTimedOut(error)) throw error
    console.warn('[evidence-research] bounded statement timed out', {
      event: 'evidence_research_statement_timeout',
      phase: input.phase,
      query_label: input.queryLabel,
      configured_statement_timeout_ms: deadline.configured_statement_timeout_ms,
      statement_timeout_ms: deadline.statement_timeout_ms,
    })
    return { rows: [], checkpoint_reason: 'statement_timeout', deadline, mailbox_scope: null }
  }
}

export class KyselyEvidenceResearchExecutionKernel implements EvidenceResearchExecutionKernelPort {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly mailReader = new EmailRetrievalGatewayService(db)
  ) {}

  async scopeRequestToActorMailboxes(input: {
    tenantId: string
    actorUserId: string
    request: EvidenceResearchNormalizedRequest
  }): Promise<EvidenceResearchMailboxScopedRequest> {
    let mailboxScope = await resolveMailboxOwnerScope(this.db, {
      tenantId: input.tenantId,
      userId: input.actorUserId,
      requestedSourceAccountIds: input.request.source_account_ids ?? [],
    })
    // Research inventories only real mail providers. Missing addresses do not
    // remove a mailbox; existing per-statement owner/access fences remain authoritative.
    const researchIdentities = await loadResearchMailSourceIdentities(input.tenantId, input.actorUserId, this.db)
    const mailIds = new Set(researchIdentities.map(identity => identity.source_account_id))
    const mailAccountIds = mailboxScope.sourceAccountIds.filter(id => mailIds.has(id))
    mailboxScope = { ...mailboxScope, sourceAccountIds: mailAccountIds,
      readable: mailboxScope.readable && mailAccountIds.length > 0,
      outcome: mailAccountIds.length ? mailboxScope.outcome : 'no_active_mailbox' }
    // Address/account entities narrow the already owned/requested account IDs before inventory.
    const requestedEmails = new Set([...(input.request.account_emails ?? []),
      ...(input.request.entities ?? []).filter(entity => entity.kind === 'account_email').map(entity => entity.value)]
      .map(email => email.trim().toLowerCase()).filter(Boolean))
    let identities: Awaited<ReturnType<typeof loadMailSourceIdentities>> | null = null
    if (mailboxScope.readable && requestedEmails.size) {
      identities = await loadMailSourceIdentities(input.tenantId, mailboxScope.userId, this.db)
      const selectedIds = new Set(identities.filter(identity => requestedEmails.has(identity.account_email.toLowerCase()))
        .map(identity => identity.source_account_id))
      const effectiveIds = mailboxScope.sourceAccountIds.filter(id => selectedIds.has(id))
      mailboxScope = { ...mailboxScope, sourceAccountIds: effectiveIds, readable: effectiveIds.length > 0,
        outcome: effectiveIds.length ? 'scoped' : 'requested_mailboxes_not_owned' }
    }
    const limitation = mailboxOwnerScopeLimitations(mailboxScope).join(' ')
    if (!mailboxScope.readable) return { mailboxScope, limitation, request: input.request }
    const selected = input.request.selected_message_ids ?? []
    if (selected.length > 0) return this.scopeSelectedMessages(input, mailboxScope, limitation)
    const hasExplicitSources = (input.request.source_account_ids?.length ?? 0) > 0
    let nonemptyAccountIds = mailboxScope.sourceAccountIds
    let presenceLimitation = ''
    try {
      const present = await this.db
        .selectFrom(sql<{ source_account_id: string }>`(SELECT unnest(${mailboxOwnerSourceAccountArray(mailboxScope)}) AS source_account_id)`
          .as('account'))
        .select('account.source_account_id')
        .where((eb) => eb.exists(
          eb.selectFrom('email_message as em').select('em.id')
            .where('em.tenant_id', '=', input.tenantId).where('em.deleted_at', 'is', null)
            .whereRef('em.source_account_id', '=', 'account.source_account_id')
            .where(mailboxOwnerPredicate(mailboxScope, 'em'))
            .where(emailMessageAiUsablePredicate('em'))
        ))
        .execute()
      const presentIds = new Set(present.map(row => row.source_account_id))
      nonemptyAccountIds = mailboxScope.sourceAccountIds.filter(id => presentIds.has(id))
    } catch {
      // Unknown is not empty: retain every readable account and state the missing check.
      presenceLimitation = 'Mailbox message presence could not be checked; all readable mailboxes remain in scope.'
    }
    const request = scopeEvidenceResearchRequest(
      input.request,
      nonemptyAccountIds,
      hasExplicitSources
        ? null
        : (identities ??
            (await loadMailSourceIdentities(input.tenantId, mailboxScope.userId, this.db)))
    )
    return { mailboxScope, limitation: [limitation, presenceLimitation].filter(Boolean).join(' '), request,
      emptySourceAccountIds: mailboxScope.sourceAccountIds.filter(id => !nonemptyAccountIds.includes(id)) }
  }

  /**
   * Selected messages outside the actor's covered mailboxes are dropped and counted, never read.
   * Every statement would filter them anyway; dropping them here is what lets the run say so. A
   * selection with none left reads nothing: it must not widen into the actor's whole mailbox.
   */
  private async scopeSelectedMessages(
    input: { tenantId: string; request: EvidenceResearchNormalizedRequest },
    mailboxScope: MailboxOwnerScope,
    limitation: string
  ): Promise<EvidenceResearchMailboxScopedRequest> {
    const selected = [...new Set(input.request.selected_message_ids ?? [])]
    const owned = (await (this.db as any)
      .selectFrom('email_message as em')
      .select('em.id')
      .where('em.tenant_id', '=', input.tenantId)
      .where('em.deleted_at', 'is', null)
      .where(mailboxOwnerPredicate(mailboxScope, 'em'))
      .where('em.id', 'in', selected)
      .execute()) as Array<{ id: string }>
    const ownedIds = new Set(owned.map((row) => String(row.id).toLowerCase()))
    const kept = selected.filter((id) => ownedIds.has(id.toLowerCase()))
    const dropped = selected.length - kept.length
    const droppedNote =
      dropped > 0
        ? `${dropped} selected message(s) are not in the acting user's own readable mailboxes and were not read.`
        : null
    if (kept.length === 0) {
      return {
        mailboxScope: {
          ...mailboxScope,
          // The selection is what was requested, and none of it is the actor's.
          outcome: 'requested_mailboxes_not_owned',
          readable: false,
          sourceAccountIds: [],
        },
        limitation: `None of the ${selected.length} selected message(s) is in the acting user's own readable mailboxes, so no mail was read. This is not evidence that no such mail exists.`,
        request: input.request,
      }
    }
    return {
      mailboxScope,
      limitation: [limitation, droppedNote].filter(Boolean).join(' '),
      request: { ...input.request, selected_message_ids: kept },
    }
  }

  /**
   * How many messages each term would match, before any of them are drained.
   *
   * A model planning "Winfred Bieger and ORMAVO" cannot know that `Bieger`
   * matches 68,434 messages while `ORMAVO` matches 366. OR-ing them without an
   * anchor buries the 366 under years of unrelated correspondence, and a
   * newest-first budget then never reaches them — which is how one canary
   * concluded no relationship existed at all.
   *
   * This measures cardinality only. It never edits, ranks, drops or selects a
   * term; the model decides what to do with the numbers (CHAT-009, CHAT-011).
   * Indexed counts can still time out. Measure the offered set in one bounded
   * statement and preserve unknown counts explicitly instead of repeating the
   * same timeout for every term.
   */
  /**
   * The display names this workspace sends mail under.
   *
   * The account address is not a reliable source for the owner's name: an
   * `office@` mailbox would yield `office`, and the person behind it would never
   * be recognised. What the owner actually signs as is recorded on their own
   * outbound mail — for this workspace `Winfred Bieger` (25,382), `Winfred
   * Bieger GF` (1,373), `Bieger Winfred` (865), and even the typo `Manfed
   * Bieger` (85), all of which a search would otherwise treat as a subject.
   *
   * Only names carrying a real share of outbound mail count. A rare alias is an
   * alias, not an identity, and excluding it would silently hide a legitimate
   * subject.
   */
  async workspaceIdentity(input: {
    tenantId: string
    actorUserId: string
    signal: AbortSignal
  }): Promise<{ emails: string[]; displayNames: string[] }> {
    input.signal.throwIfAborted()
    const actorUserId = requireMailboxOwner(input.actorUserId)
    // Scoped to the acting user's own mailboxes, never to the request.
    // Account identities are attached to a request only later, during
    // partitioning, so reading them from the request left this silently inert
    // at planning time — which is exactly when anchoring needs them.
    const { accounts, rows } = await this.db.transaction().execute(async (transaction) => {
      const accounts = (await (transaction as any)
        .selectFrom('integration_account')
        .select(['account_email'])
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', actorUserId)
        .execute()) as Array<{ account_email: string | null }>
      const scope = await resolveMailboxOwnerScope(transaction, {
        tenantId: input.tenantId,
        userId: actorUserId,
      })
      if (!scope.readable) return { accounts, rows: [] }
      const rows = (await (transaction as any)
        .selectFrom('email_message as em')
        .select(['em.from_name', sql<number>`count(*)::int`.as('sent')])
        .where('em.tenant_id', '=', input.tenantId)
        .where('em.deleted_at', 'is', null)
        .where(mailboxOwnerPredicate(scope, 'em'))
        .where('em.direction', '=', 'outbound')
        .where('em.from_name', 'is not', null)
        .groupBy('em.from_name')
        .orderBy('sent', 'desc')
        .limit(24)
        .execute()) as Array<{ from_name: string | null; sent: number }>
      return { accounts, rows }
    })
    const emails = accounts
      .map((account) => account.account_email?.trim())
      .filter((email): email is string => Boolean(email))
    const total = rows.reduce((sum, row) => sum + row.sent, 0)
    const displayNames =
      total === 0
        ? []
        : rows
            .filter((row) => row.from_name && row.sent / total >= 0.01)
            .map((row) => String(row.from_name).trim())
            .filter(Boolean)
            .slice(0, 16)
    return { emails, displayNames }
  }

  async countTerms(input: {
    tenantId: string
    actorUserId: string
    request: EvidenceResearchNormalizedRequest
    terms: string[]
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
  }): Promise<EvidenceResearchTermCardinality[]> {
    const mailbox: EvidenceResearchMailboxRead = {
      ...mailboxReadFor(input.tenantId, input.actorUserId),
      // The run's requested mailboxes, intersected with the actor's own.
      requestedSourceAccountIds: input.request.source_account_ids ?? [],
    }
    const terms = [...new Set(input.terms.map((term) => term.trim()).filter(Boolean))].slice(0, 32)
    if (terms.length === 0) return []
    // The narrowly authorized definer keeps the existing GIN predicate usable
    // behind FORCE RLS. The function rechecks tenant, actor and mailboxes;
    // the whole offered set still shares one bounded statement and timeout.
    const bounded = await executeBounded<{ term: string; matches: number }>(
      this.db,
      (scope: MailboxOwnerScope) => sql`
        SELECT term, matches
        FROM public.sara_email_term_counts(
          ${input.tenantId}::uuid,
          ${scope.userId}::uuid,
          ${mailboxOwnerSourceAccountArray(scope)},
          ARRAY[${sql.join(terms.map((term) => sql`${term}`))}]::text[]
        )
      `,
      {
        phase: 'email_discovery',
        queryLabel: 'email.term_count',
        configuredStatementTimeoutMs: 5_000,
        deadline: input.deadline,
        signal: input.signal,
        mailbox,
      }
    )
    if (bounded.mailbox_scope && !bounded.mailbox_scope.readable) return []
    const matches = new Map(bounded.rows.map((row) => [row.term, row.matches]))
    // A timeout or an unmeasured term stays explicit and unknown, never zero or
    // omitted. The model still receives every offered term and owns selection.
    return terms.map((term) => ({ term, matches: matches.get(term) ?? -1 }))
  }

  async discoverCandidates(input: {
    tenantId: string
    actorUserId: string
    request: EvidenceResearchNormalizedRequest
    partition: EvidenceResearchPartition
    cursor: EvidenceResearchCandidateCursor | null
    discoveryMode?: EvidenceResearchCandidateDiscoveryMode
    pageSize: number
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
  }): Promise<EvidenceResearchCandidatePage> {
    const mailbox = mailboxReadFor(
      input.tenantId,
      input.actorUserId,
      input.partition.source_account_id
    )
    const orderDirection = input.request.order_by === 'oldest_first' ? 'asc' : 'desc'
    const timestamp = sql<Date>`coalesce(em.sent_at, em.received_at, em.ingested_at)`
    const selectedIds =
      input.partition.selected_message_ids ?? input.request.selected_message_ids ?? []
    const selectCandidateRows = () =>
      this.db
        .selectFrom('email_message as em')
        .select([
          'em.id',
          'em.thread_id',
          'em.source_account_id',
          'em.subject',
          'em.from_email_norm',
          'em.from_name',
          'em.to_addrs',
          'em.cc_addrs',
          'em.direction',
          'em.sent_at',
          'em.received_at',
          'em.ingested_at',
          'em.has_attachments',
        ])
    const applyScope = (initial: any, mailboxScope: MailboxOwnerScope) => {
      let scoped = initial
        .where('em.tenant_id', '=', input.tenantId)
        .where('em.deleted_at', 'is', null)
        .where(mailboxOwnerPredicate(mailboxScope, 'em'))
      if (input.partition.source_account_id) {
        scoped = scoped.where('em.source_account_id', '=', input.partition.source_account_id)
      }
      if (input.partition.selected_only) scoped = scoped.where('em.id', 'in', selectedIds)
      const participants = evidenceResearchParticipantSelectors(input.request)
      if (participants.complete) {
        scoped = scoped.where(sql<boolean>`(${sql.join(participants.selectors.map(({ address, role }) => {
          const sender = sql<boolean>`em.from_email_norm = ${address}`
          const recipient = sql<boolean>`EXISTS (SELECT 1 FROM jsonb_array_elements_text(
            COALESCE(em.to_emails_norm,'[]'::jsonb) || COALESCE(em.cc_emails_norm,'[]'::jsonb)
            || COALESCE(em.bcc_emails_norm,'[]'::jsonb)) recipient(address)
            WHERE recipient.address = ${address})`
          return role === 'sender' ? sender : role === 'recipient' ? recipient : sql<boolean>`(${sender} OR ${recipient})`
        }), sql` OR `)})`)
      }
      if (input.request.direction && input.request.direction !== 'all') {
        scoped = scoped.where('em.direction', '=', input.request.direction)
      }
      if (input.request.date_range?.from) {
        scoped = scoped.where(timestamp, '>=', new Date(input.request.date_range.from))
      }
      if (input.request.date_range?.to) {
        scoped = scoped.where(timestamp, '<=', new Date(input.request.date_range.to))
      }
      if (input.cursor) {
        const cursorAt = new Date(input.cursor.effective_timestamp)
        scoped =
          orderDirection === 'asc'
            ? scoped.where(
                sql<boolean>`(${timestamp} > ${cursorAt} or (${timestamp} = ${cursorAt} and em.id > ${input.cursor.message_id}))`
              )
            : scoped.where(
                sql<boolean>`(${timestamp} < ${cursorAt} or (${timestamp} = ${cursorAt} and em.id < ${input.cursor.message_id}))`
              )
      }
      return scoped
    }
    const applyTextPredicates = (initial: any) => {
      let filtered = initial
      for (const term of input.request.must_all_terms ?? []) {
        const alternatives = evidenceResearchStrictTermAlternatives(term)
        if (alternatives.length === 0) continue
        filtered = filtered.where(
          sql<boolean>`(${sql.join(
            alternatives.map((alternative) => messageMatch(alternative)),
            sql` or `
          )})`
        )
      }
      const participantSelection = evidenceResearchParticipantSelectors(input.request)
      const safeAlternativeTerms = evidenceResearchSearchTerms({
        ...input.request,
        must_all_terms: [],
        ...(participantSelection.complete ? {
          should_any_terms: (input.request.should_any_terms ?? [])
            .filter(term => !isEvidenceResearchParticipantTerm(term, input.request)),
          entities: (input.request.entities ?? []).filter(entity =>
            !isEvidenceResearchParticipantTerm(entity.value, input.request)),
        } : {}),
      })
      const shouldTerms =
        safeAlternativeTerms.length > 0
          ? safeAlternativeTerms
          : participantSelection.complete || (input.request.must_all_terms?.length ?? 0) > 0
            ? []
            : evidenceResearchFallbackSearchTerms(input.request.question)
      if (shouldTerms.length > 0) {
        filtered = filtered.where(
          sql<boolean>`(${sql.join(
            shouldTerms.map((term) => messageMatch(term)),
            sql` or `
          )})`
        )
      }
      for (const term of input.request.exclude_terms ?? []) {
        filtered = filtered.where(sql<boolean>`not (${messageMatch(term)})`)
      }
      return filtered
    }

    if (input.discoveryMode === 'bounded_scan' && !input.partition.selected_only) {
      const scanned = await executeBounded<any>(
        this.db,
        (scope: MailboxOwnerScope) =>
          applyScope(selectCandidateRows(), scope)
            .orderBy(timestamp, orderDirection)
            .orderBy('em.id', orderDirection)
            .limit(input.pageSize + 1),
        {
          phase: 'email_discovery',
          queryLabel: 'email.scan_page',
          configuredStatementTimeoutMs: 20_000,
          deadline: input.deadline,
          signal: input.signal,
          mailbox,
        }
      )
      assertReadableMailboxScope(scanned.mailbox_scope)
      if (scanned.checkpoint_reason) {
        return {
          candidates: [],
          next_cursor: input.cursor,
          has_more: true,
          checkpoint_reason: scanned.checkpoint_reason,
          resume_mode: 'bounded_scan',
          deadline: scanned.deadline,
        }
      }
      const hasMore = scanned.rows.length > input.pageSize
      const scannedPage = scanned.rows.slice(0, input.pageSize)
      const lastScanned = scannedPage.at(-1)
      const scannedIds = scannedPage.map((row) => row.id)
      let matchedRows = scannedPage
      let deadline = scanned.deadline
      if (scannedIds.length > 0) {
        const matched = await executeBounded<{ id: string }>(
          this.db,
          (scope: MailboxOwnerScope) =>
            applyTextPredicates(
              this.db
                .selectFrom('email_message as em')
                .select('em.id')
                .where('em.tenant_id', '=', input.tenantId)
                .where(mailboxOwnerPredicate(scope, 'em'))
                .where('em.id', 'in', scannedIds)
            ),
          {
            phase: 'email_discovery',
            queryLabel: 'email.scan_match',
            configuredStatementTimeoutMs: 10_000,
            deadline: input.deadline,
            signal: input.signal,
            mailbox,
          }
        )
        assertReadableMailboxScope(matched.mailbox_scope)
        if (matched.checkpoint_reason) {
          return {
            candidates: [],
            next_cursor: input.cursor,
            has_more: true,
            checkpoint_reason: matched.checkpoint_reason,
            resume_mode: 'bounded_scan',
            deadline: matched.deadline,
          }
        }
        const matchingIds = new Set(matched.rows.map((row) => row.id))
        matchedRows = scannedPage.filter((row) => matchingIds.has(row.id))
        deadline = matched.deadline
      }
      return this.buildCandidatePage({
        rows: matchedRows,
        cursorRow: lastScanned,
        hasMore,
        partition: input.partition,
        deadline,
        resumeMode: hasMore ? 'bounded_scan' : null,
      })
    }

    if (
      !input.partition.selected_only &&
      (input.cursor === null || input.cursor.candidate_offset !== undefined)
    ) {
      const queryTerms = evidenceResearchSearchTerms(input.request)
      const candidateOffset = Math.max(0, input.cursor?.candidate_offset ?? 0)
      if (queryTerms.length > 0) {
        const queryTermsArray = emailSparseQueryTermsArray(queryTerms)
        const sparseCandidates = await executeBounded<{
          message_id: string
          sparse_score: number
        }>(
          this.db,
          // The lookup reads every account on NULL or an empty array, so it is
          // always handed the actor's covered mailboxes, never either of those.
          (scope: MailboxOwnerScope) => sql`
            SELECT message_id, sparse_score
            FROM public.sara_email_sparse_candidate_page_lookup(
              ${input.tenantId}::uuid,
              ${queryTermsArray},
              ${input.request.direction ?? 'all'},
              ${mailboxOwnerSourceAccountArray(scope)},
              ${
                input.request.date_range?.from ? new Date(input.request.date_range.from) : null
              }::timestamptz,
              ${
                input.request.date_range?.to ? new Date(input.request.date_range.to) : null
              }::timestamptz,
              false,
              ${candidateOffset},
              ${input.pageSize + 1}
            )
          `,
          {
            phase: 'email_discovery',
            queryLabel: 'email.sparse_lookup',
            configuredStatementTimeoutMs: 30_000,
            deadline: input.deadline,
            signal: input.signal,
            mailbox,
          }
        )
        assertReadableMailboxScope(sparseCandidates.mailbox_scope)
        if (sparseCandidates.checkpoint_reason) {
          return {
            candidates: [],
            next_cursor: input.cursor,
            has_more: true,
            checkpoint_reason: sparseCandidates.checkpoint_reason,
            resume_mode:
              sparseCandidates.checkpoint_reason === 'statement_timeout'
                ? 'bounded_scan'
                : 'indexed_search',
            deadline: sparseCandidates.deadline,
          }
        }

        const hasMore = sparseCandidates.rows.length > input.pageSize
        const sparsePage = sparseCandidates.rows.slice(0, input.pageSize)
        const candidateIds = sparsePage.map((candidate) => candidate.message_id)
        if (candidateIds.length === 0) {
          return {
            candidates: [],
            next_cursor: null,
            has_more: false,
            checkpoint_reason: null,
            resume_mode: null,
            deadline: sparseCandidates.deadline,
          }
        }

        const loaded = await executeBounded<any>(
          this.db,
          (scope: MailboxOwnerScope) =>
            selectCandidateRows()
              .where('em.tenant_id', '=', input.tenantId)
              .where('em.deleted_at', 'is', null)
              .where(mailboxOwnerPredicate(scope, 'em'))
              .where('em.id', 'in', candidateIds),
          {
            phase: 'email_discovery',
            queryLabel: 'email.sparse_load',
            configuredStatementTimeoutMs: 10_000,
            deadline: input.deadline,
            signal: input.signal,
            mailbox,
          }
        )
        assertReadableMailboxScope(loaded.mailbox_scope)
        if (loaded.checkpoint_reason) {
          return {
            candidates: [],
            next_cursor: input.cursor,
            has_more: true,
            checkpoint_reason: loaded.checkpoint_reason,
            resume_mode: 'indexed_search',
            deadline: loaded.deadline,
          }
        }

        const matched = await executeBounded<any>(
          this.db,
          (scope: MailboxOwnerScope) =>
            applyTextPredicates(
              selectCandidateRows()
                .where('em.tenant_id', '=', input.tenantId)
                .where('em.deleted_at', 'is', null)
                .where(mailboxOwnerPredicate(scope, 'em'))
                .where('em.id', 'in', candidateIds)
            ),
          {
            phase: 'email_discovery',
            queryLabel: 'email.sparse_verify',
            configuredStatementTimeoutMs: 10_000,
            deadline: input.deadline,
            signal: input.signal,
            mailbox,
          }
        )
        assertReadableMailboxScope(matched.mailbox_scope)
        if (matched.checkpoint_reason) {
          return {
            candidates: [],
            next_cursor: input.cursor,
            has_more: true,
            checkpoint_reason: matched.checkpoint_reason,
            resume_mode: 'indexed_search',
            deadline: matched.deadline,
          }
        }

        const rowById = new Map(matched.rows.map((row) => [row.id, row]))
        const matchedRows = candidateIds.flatMap((id) => {
          const row = rowById.get(id)
          return row ? [row] : []
        })
        const cursorRowById = new Map(loaded.rows.map((row) => [row.id, row]))
        const lastCursorRow = [...candidateIds]
          .reverse()
          .map((id) => cursorRowById.get(id))
          .find((row) => row !== undefined)

        return this.buildCandidatePage({
          rows: matchedRows,
          cursorRow: lastCursorRow,
          hasMore,
          partition: input.partition,
          deadline: matched.deadline,
          resumeMode: hasMore ? 'indexed_search' : null,
          nextCandidateOffset: candidateOffset + sparsePage.length,
        })
      }
    }

    const bounded = await executeBounded<any>(
      this.db,
      (scope: MailboxOwnerScope) => {
        let query = applyScope(selectCandidateRows(), scope)
        if (!input.partition.selected_only) query = applyTextPredicates(query)
        return query
          .orderBy(timestamp, orderDirection)
          .orderBy('em.id', orderDirection)
          .limit(input.pageSize + 1)
      },
      {
        phase: 'email_discovery',
        queryLabel: 'email.indexed_page',
        configuredStatementTimeoutMs: 30_000,
        deadline: input.deadline,
        signal: input.signal,
        mailbox,
      }
    )
    assertReadableMailboxScope(bounded.mailbox_scope)
    if (bounded.checkpoint_reason) {
      return {
        candidates: [],
        next_cursor: input.cursor,
        has_more: true,
        checkpoint_reason: bounded.checkpoint_reason,
        resume_mode:
          bounded.checkpoint_reason === 'statement_timeout' ? 'bounded_scan' : 'indexed_search',
        deadline: bounded.deadline,
      }
    }
    const rows = bounded.rows
    const hasMore = rows.length > input.pageSize
    const page = rows.slice(0, input.pageSize)
    const last = page.at(-1)
    return this.buildCandidatePage({
      rows: page,
      cursorRow: last,
      hasMore,
      partition: input.partition,
      deadline: bounded.deadline,
      resumeMode: hasMore ? 'indexed_search' : null,
    })
  }

  async discoverDocumentLinkedCandidates(input: {
    tenantId: string
    actorUserId: string
    request: EvidenceResearchNormalizedRequest
    partition: EvidenceResearchPartition
    cursor: EvidenceResearchCandidateCursor | null
    pageSize: number
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
  }): Promise<EvidenceResearchCandidatePage> {
    const mailbox = mailboxReadFor(
      input.tenantId,
      input.actorUserId,
      input.partition.source_account_id
    )
    const orderDirection = input.request.order_by === 'oldest_first' ? 'asc' : 'desc'
    const timestamp = sql<Date>`coalesce(em.sent_at, em.received_at, em.ingested_at)`
    const selectedIds =
      input.partition.selected_message_ids ?? input.request.selected_message_ids ?? []
    const terms = evidenceResearchSearchTerms(input.request)
    // Folded with unaccent to match searchTermQuery. Email search_vector is
    // stored already-unaccented; these document vectors are computed here, so
    // both sides must fold or accented terms match one corpus but not the other.
    const metadataVector = sql`to_tsvector(
      'simple',
      public.unaccent(concat_ws(
        ' ',
        asset.title,
        asset.description,
        asset.original_filename,
        version.filename,
        attachment.filename
      ))
    )`
    // Legacy extracted documents can have an empty text_search projection while
    // text_plain remains complete and indexed. Search the canonical exact text
    // so the durable pipeline does not regress behind document_find.
    const textVector = sql`to_tsvector('simple', public.unaccent(asset_text.text_plain))`
    const strictTerms = [
      ...new Set((input.request.must_all_terms ?? []).map((term) => term.trim()).filter(Boolean)),
    ]
    const candidateSeedTerms = selectEvidenceDocumentCandidateSeedTerms({
      plannedTerms: terms,
      mandatoryTerms: strictTerms,
    })
    const alternativeTerms = evidenceResearchSearchTerms({
      ...input.request,
      must_all_terms: [],
    })
    if (
      !input.partition.selected_only &&
      terms.length > 0 &&
      (input.cursor === null || input.cursor.candidate_offset !== undefined)
    ) {
      const candidateOffset = Math.max(0, input.cursor?.candidate_offset ?? 0)
      const queryTermsArray = sql`ARRAY[${sql.join(
        candidateSeedTerms.map((term) => sql`${term}`)
      )}]::text[]`
      const strictTermGroups = strictTerms.map((term) =>
        evidenceResearchStrictTermAlternatives(term)
      )
      const anyTerms =
        alternativeTerms.length > 0 ? alternativeTerms : strictTerms.length === 0 ? terms : []
      const anyTermsArray =
        anyTerms.length > 0
          ? sql`ARRAY[${sql.join(anyTerms.map((term) => sql`${term}`))}]::text[]`
          : sql`ARRAY[]::text[]`
      const excludeTerms = [
        ...new Set((input.request.exclude_terms ?? []).map((term) => term.trim()).filter(Boolean)),
      ]
      const excludeTermsArray =
        excludeTerms.length > 0
          ? sql`ARRAY[${sql.join(excludeTerms.map((term) => sql`${term}`))}]::text[]`
          : sql`ARRAY[]::text[]`
      const sparseCandidates = await executeBounded<{
        message_id: string
        sparse_score: number
      }>(
        this.db,
        // Never NULL or empty here: the lookup reads every account on either.
        (scope: MailboxOwnerScope) => sql`
          SELECT message_id, sparse_score
          FROM public.sara_asset_document_parent_candidate_page_lookup(
            ${input.tenantId}::uuid,
            ${queryTermsArray},
            ${JSON.stringify(strictTermGroups)}::jsonb,
            ${anyTermsArray},
            ${excludeTermsArray},
            ${input.request.direction ?? 'all'},
            ${mailboxOwnerSourceAccountArray(scope)},
            ${
              input.request.date_range?.from ? new Date(input.request.date_range.from) : null
            }::timestamptz,
            ${
              input.request.date_range?.to ? new Date(input.request.date_range.to) : null
            }::timestamptz,
            ${candidateOffset},
            ${input.pageSize + 1}
          )
        `,
        {
          phase: 'document_text',
          queryLabel: 'document.sparse_lookup',
          configuredStatementTimeoutMs: 30_000,
          deadline: input.deadline,
          signal: input.signal,
          mailbox,
        }
      )
      assertReadableMailboxScope(sparseCandidates.mailbox_scope)
      if (sparseCandidates.checkpoint_reason) {
        return {
          candidates: [],
          next_cursor: input.cursor,
          has_more: true,
          checkpoint_reason: sparseCandidates.checkpoint_reason,
          resume_mode: 'indexed_search',
          deadline: sparseCandidates.deadline,
        }
      }

      const hasMore = sparseCandidates.rows.length > input.pageSize
      const sparsePage = sparseCandidates.rows.slice(0, input.pageSize)
      const candidateIds = sparsePage.map((candidate) => candidate.message_id)
      if (candidateIds.length === 0) {
        return {
          candidates: [],
          next_cursor: null,
          has_more: false,
          checkpoint_reason: null,
          resume_mode: null,
          deadline: sparseCandidates.deadline,
        }
      }

      const loaded = await executeBounded<any>(
        this.db,
        (scope: MailboxOwnerScope) =>
          this.db
            .selectFrom('email_message as em')
            .select([
              'em.id',
              'em.thread_id',
              'em.source_account_id',
              'em.subject',
              'em.from_email_norm',
              'em.from_name',
              'em.to_addrs',
              'em.cc_addrs',
              'em.direction',
              'em.sent_at',
              'em.received_at',
              'em.ingested_at',
              'em.has_attachments',
              timestamp.as('effective_timestamp'),
            ])
            .where('em.tenant_id', '=', input.tenantId)
            .where('em.deleted_at', 'is', null)
            .where(mailboxOwnerPredicate(scope, 'em'))
            .where('em.id', 'in', candidateIds),
        {
          phase: 'document_text',
          queryLabel: 'document.sparse_load',
          configuredStatementTimeoutMs: 10_000,
          deadline: input.deadline,
          signal: input.signal,
          mailbox,
        }
      )
      assertReadableMailboxScope(loaded.mailbox_scope)
      if (loaded.checkpoint_reason) {
        return {
          candidates: [],
          next_cursor: input.cursor,
          has_more: true,
          checkpoint_reason: loaded.checkpoint_reason,
          resume_mode: 'indexed_search',
          deadline: loaded.deadline,
        }
      }

      const rowById = new Map(loaded.rows.map((row) => [row.id, row]))
      const orderedRows = candidateIds.flatMap((id) => {
        const row = rowById.get(id)
        return row ? [row] : []
      })
      return this.buildCandidatePage({
        rows: orderedRows,
        cursorRow: orderedRows.at(-1),
        hasMore,
        partition: input.partition,
        deadline: loaded.deadline,
        resumeMode: hasMore ? 'indexed_search' : null,
        nextCandidateOffset: candidateOffset + sparsePage.length,
      })
    }
    let query: any = this.db
      .selectFrom('email_message as em')
      .innerJoin('email_attachment as attachment', 'attachment.email_message_id', 'em.id')
      .innerJoin('assets as asset', 'asset.id', 'attachment.asset_id')
      .innerJoin('asset_versions as version', 'version.id', 'attachment.asset_version_id')
      .leftJoin('asset_text', 'asset_text.asset_version_id', 'version.id')
      .select([
        'em.id',
        'em.thread_id',
        'em.source_account_id',
        'em.subject',
        'em.from_email_norm',
        'em.from_name',
        'em.to_addrs',
        'em.cc_addrs',
        'em.direction',
        'em.sent_at',
        'em.received_at',
        'em.ingested_at',
        'em.has_attachments',
        timestamp.as('effective_timestamp'),
      ])
      .distinct()
      .where('em.tenant_id', '=', input.tenantId)
      .where('em.deleted_at', 'is', null)
      .where('attachment.tenant_id', '=', input.tenantId)
      .where('attachment.deleted_at', 'is', null)
      .where('asset.tenant_id', '=', input.tenantId)
      .where('asset.deleted_at', 'is', null)
      .where('version.deleted_at', 'is', null)
    for (const term of strictTerms) {
      const alternatives = evidenceResearchStrictTermAlternatives(term)
      if (alternatives.length === 0) continue
      query = query.where(
        sql<boolean>`(${anyTsVectorMatch(metadataVector, alternatives)} or ${anyTsVectorMatch(
          textVector,
          alternatives
        )})`
      )
    }
    if (alternativeTerms.length > 0) {
      query = query.where(
        sql<boolean>`(${anyTsVectorMatch(
          metadataVector,
          alternativeTerms
        )} or ${anyTsVectorMatch(textVector, alternativeTerms)})`
      )
    } else if (strictTerms.length === 0 && terms.length > 0) {
      query = query.where(
        sql<boolean>`(${anyTsVectorMatch(metadataVector, terms)} or ${anyTsVectorMatch(
          textVector,
          terms
        )})`
      )
    }
    if (input.partition.source_account_id) {
      query = query.where('em.source_account_id', '=', input.partition.source_account_id)
    }
    if (input.partition.selected_only) query = query.where('em.id', 'in', selectedIds)
    if (input.request.direction && input.request.direction !== 'all') {
      query = query.where('em.direction', '=', input.request.direction)
    }
    if (input.request.date_range?.from) {
      query = query.where(timestamp, '>=', new Date(input.request.date_range.from))
    }
    if (input.request.date_range?.to) {
      query = query.where(timestamp, '<=', new Date(input.request.date_range.to))
    }
    if (input.cursor) {
      const cursorAt = new Date(input.cursor.effective_timestamp)
      query =
        orderDirection === 'asc'
          ? query.where(
              sql<boolean>`(${timestamp} > ${cursorAt} or (${timestamp} = ${cursorAt} and em.id > ${input.cursor.message_id}))`
            )
          : query.where(
              sql<boolean>`(${timestamp} < ${cursorAt} or (${timestamp} = ${cursorAt} and em.id < ${input.cursor.message_id}))`
            )
    }
    for (const term of input.request.exclude_terms ?? []) {
      query = query.where(
        sql<boolean>`not (${anyTsVectorMatch(metadataVector, [term])} or ${anyTsVectorMatch(
          textVector,
          [term]
        )})`
      )
    }
    const bounded = await executeBounded<any>(
      this.db,
      (scope: MailboxOwnerScope) =>
        query
          .where(mailboxOwnerPredicate(scope, 'em'))
          .where(mailboxOwnerPredicate(scope, 'attachment'))
          .orderBy('effective_timestamp', orderDirection)
          .orderBy('em.id', orderDirection)
          .limit(input.pageSize + 1),
      {
        phase: 'document_text',
        // Legacy full-text rows are still protected by an indirect RLS policy,
        // which can prevent PostgreSQL from choosing the expression GIN index.
        queryLabel: 'document.candidate_page',
        // Keep the query bounded without cutting off the observed selective
        // tenant scan immediately before it completes.
        configuredStatementTimeoutMs: 60_000,
        deadline: input.deadline,
        signal: input.signal,
        mailbox,
      }
    )
    assertReadableMailboxScope(bounded.mailbox_scope)
    if (bounded.checkpoint_reason) {
      return {
        candidates: [],
        next_cursor: input.cursor,
        has_more: true,
        checkpoint_reason: bounded.checkpoint_reason,
        resume_mode: 'indexed_search',
        deadline: bounded.deadline,
      }
    }
    const hasMore = bounded.rows.length > input.pageSize
    const page = bounded.rows.slice(0, input.pageSize)
    return this.buildCandidatePage({
      rows: page,
      cursorRow: page.at(-1),
      hasMore,
      partition: input.partition,
      deadline: bounded.deadline,
      resumeMode: hasMore ? 'indexed_search' : null,
    })
  }

  async expandThreadCandidates(input: {
    tenantId: string
    actorUserId: string
    request: EvidenceResearchNormalizedRequest
    partition: EvidenceResearchPartition
    candidate: EvidenceResearchCandidateSnapshot
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
  }): Promise<EvidenceResearchAttachmentPage> {
    const deadline = inspectEvidenceResearchDeadline(input.deadline, 'email_discovery', 15_000)
    if (!deadline.can_schedule)
      return { candidates: [], checkpoint_reason: 'deadline_exhausted', deadline }
    const threadId = stringValue(input.candidate.metadata.thread_id)
    if (!threadId || input.partition.selected_only)
      return { candidates: [], checkpoint_reason: null, deadline }
    let conversation
    try {
      conversation = await this.mailReader.threadConversation({
        tenantId: input.tenantId,
        userId: input.actorUserId,
        threadRef: `email_thread:${threadId}`,
        signal: input.signal,
      })
    } catch (error) {
      input.signal.throwIfAborted()
      if (!statementTimedOut(error)) throw error
      return { candidates: [], checkpoint_reason: 'statement_timeout', deadline }
    }
    const ids = conversation.records
      .filter((row) => row.ref.startsWith('email_message:'))
      .map((row) => row.ref.slice('email_message:'.length))
    if (!ids.length) return { candidates: [], checkpoint_reason: null, deadline }
    const timestamp = sql<Date>`coalesce(em.sent_at, em.received_at, em.ingested_at)`
    // The canonical reader owns conversation membership/AI visibility. Retain only
    // this partition and the explicit historical scope; terms select threads,
    // never which replies in an admitted thread can be read.
    const bounded = await executeBounded<any>(
      this.db,
      (scope: MailboxOwnerScope) => {
        let query = this.db
          .selectFrom('email_message as em')
          .select([
            'em.id',
            'em.thread_id',
            'em.source_account_id',
            'em.subject',
            'em.from_email_norm',
            'em.from_name',
            'em.to_addrs',
            'em.cc_addrs',
            'em.direction',
            'em.sent_at',
            'em.received_at',
            'em.ingested_at',
            'em.has_attachments',
          ])
          .where('em.tenant_id', '=', input.tenantId)
          .where('em.deleted_at', 'is', null)
          .where(mailboxOwnerPredicate(scope, 'em'))
          .where('em.id', 'in', ids)
        if (input.partition.source_account_id)
          query = query.where('em.source_account_id', '=', input.partition.source_account_id)
        if (input.request.date_range?.from)
          query = query.where(timestamp, '>=', new Date(input.request.date_range.from))
        if (input.request.date_range?.to)
          query = query.where(timestamp, '<=', new Date(input.request.date_range.to))
        if (input.request.direction && input.request.direction !== 'all')
          query = query.where('em.direction', '=', input.request.direction)
        return query.orderBy('em.id', 'asc')
      },
      {
        phase: 'email_discovery',
        queryLabel: 'email.thread_members',
        configuredStatementTimeoutMs: 15_000,
        deadline: input.deadline,
        signal: input.signal,
        mailbox: mailboxReadFor(
          input.tenantId,
          input.actorUserId,
          input.partition.source_account_id
        ),
      }
    )
    assertReadableMailboxScope(bounded.mailbox_scope)
    const candidates = this.buildCandidatePage({
      rows: bounded.rows,
      cursorRow: undefined,
      hasMore: false,
      partition: input.partition,
      deadline: bounded.deadline,
      resumeMode: null,
    }).candidates
    return { candidates, checkpoint_reason: bounded.checkpoint_reason, deadline: bounded.deadline }
  }

  private buildCandidatePage(input: {
    rows: any[]
    cursorRow: any | undefined
    hasMore: boolean
    partition: EvidenceResearchPartition
    deadline: EvidenceResearchDeadlineSnapshot
    resumeMode: EvidenceResearchCandidateDiscoveryMode | null
    nextCandidateOffset?: number
  }): EvidenceResearchCandidatePage {
    return {
      candidates: input.rows.map((row, index) => ({
        candidate_key: `email:${row.id}`,
        source_kind: 'email_message',
        source_ref: `email_message:${row.id}`,
        partition_key: input.partition.partition_key,
        ordinal: index,
        metadata: {
          message_id: row.id,
          thread_id: row.thread_id ?? null,
          source_account_id: row.source_account_id,
          subject: safeSubject(row.subject),
          direction: row.direction,
          effective_timestamp: effectiveTimestamp(row).toISOString(),
          has_attachments: row.has_attachments === true,
          participants: [
            ...stringList(row.from_email_norm ? [row.from_email_norm] : []),
            ...stringList(row.from_name ? [row.from_name] : []),
            ...stringList(row.to_addrs),
            ...stringList(row.cc_addrs),
          ],
        },
      })),
      has_more: input.hasMore,
      checkpoint_reason: null,
      resume_mode: input.resumeMode,
      deadline: input.deadline,
      next_cursor:
        input.hasMore && input.cursorRow
          ? {
              effective_timestamp: effectiveTimestamp(input.cursorRow).toISOString(),
              message_id: input.cursorRow.id,
              ...(input.nextCandidateOffset !== undefined
                ? { candidate_offset: input.nextCandidateOffset }
                : {}),
            }
          : null,
    }
  }

  async discoverAttachments(input: {
    tenantId: string
    actorUserId: string
    messageCandidates: EvidenceResearchCandidateSnapshot[]
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
  }): Promise<EvidenceResearchAttachmentPage> {
    input.signal.throwIfAborted()
    const mailbox = mailboxReadFor(input.tenantId, input.actorUserId)
    const foundIds = input.messageCandidates
      .map((candidate) => stringValue(candidate.metadata.message_id))
      .filter((id): id is string => Boolean(id))
    const emptyDeadline = inspectEvidenceResearchDeadline(
      input.deadline,
      'attachment_discovery',
      30_000
    )
    if (foundIds.length === 0) {
      return {
        candidates: [],
        checkpoint_reason: null,
        deadline: emptyDeadline,
      }
    }
    const found = await executeBounded<MailCopyRow>(this.db, (scope: MailboxOwnerScope) => mailCopiesQuery(input.tenantId, foundIds, scope), {
      phase: 'attachment_discovery',
      queryLabel: 'email.copies',
      configuredStatementTimeoutMs: 15_000,
      deadline: input.deadline,
      signal: input.signal,
      mailbox,
    })
    assertReadableMailboxScope(found.mailbox_scope)
    if (found.checkpoint_reason) return { candidates: [], checkpoint_reason: found.checkpoint_reason, deadline: found.deadline }
    const { linked, added } = linkMailCopies(input.messageCandidates, found.rows, (row, partitionKey) => ({
      ...this.buildCandidatePage({ rows: [row], cursorRow: undefined, hasMore: false, deadline: found.deadline, resumeMode: null,
        partition: { partition_key: partitionKey ?? '', source_account_id: null, selected_only: false } }).candidates[0]!,
      partition_key: partitionKey,
    }))
    const messageById = new Map([...input.messageCandidates, ...added].map((candidate) => [stringValue(candidate.metadata?.message_id), candidate]))
    const messageIds = [...messageById.keys()].filter((id): id is string => Boolean(id))
    const query = this.db
      .selectFrom('email_attachment as attachment')
      .select([
        'attachment.id',
        'attachment.email_message_id',
        'attachment.filename',
        'attachment.mime_type',
        'attachment.size_bytes',
        'attachment.asset_id',
        'attachment.asset_version_id',
        'attachment.dam_ingest_status',
      ])
      .where('attachment.tenant_id', '=', input.tenantId)
      .where('attachment.deleted_at', 'is', null)
      .where('attachment.email_message_id', 'in', messageIds)
      .orderBy('attachment.email_message_id', 'asc')
      .orderBy('attachment.id', 'asc')
    const bounded = await executeBounded<any>(
      this.db,
      (scope: MailboxOwnerScope) => query.where(mailboxOwnerPredicate(scope, 'attachment')),
      {
        phase: 'attachment_discovery',
        queryLabel: 'attachment.page',
        configuredStatementTimeoutMs: 30_000,
        deadline: input.deadline,
        signal: input.signal,
        mailbox,
      }
    )
    assertReadableMailboxScope(bounded.mailbox_scope)
    if (bounded.checkpoint_reason) {
      return {
        candidates: [],
        checkpoint_reason: bounded.checkpoint_reason,
        deadline: bounded.deadline,
      }
    }
    const rows = bounded.rows
    input.signal.throwIfAborted()
    return {
      candidates: [...linked, ...added, ...rows.map((row): EvidenceResearchCandidateInput => ({
        candidate_key: `attachment:${row.id}`,
        source_kind: 'attachment',
        source_ref: `email_attachment:${row.id}`,
        partition_key: messageById.get(row.email_message_id)?.partition_key ?? null,
        metadata: {
          attachment_id: row.id,
          email_message_id: row.email_message_id,
          message_id: row.email_message_id,
          thread_id: messageById.get(row.email_message_id)?.metadata?.thread_id ?? null,
          effective_timestamp: messageById.get(row.email_message_id)?.metadata?.effective_timestamp ?? null,
          filename: safeSubject(row.filename),
          mime_type: safeSubject(row.mime_type),
          size_bytes: row.size_bytes,
          asset_id: row.asset_id,
          asset_version_id: row.asset_version_id,
          preparation_status: row.dam_ingest_status,
          evidence_refs: [`email_message:${row.email_message_id}`],
        },
      }))],
      checkpoint_reason: null,
      deadline: bounded.deadline,
    }
  }

  async retrieveDocuments(input: {
    tenantId: string
    runId: string
    attachmentCandidates: EvidenceResearchCandidateSnapshot[]
    queuePreparation: boolean
    segmentCursor: EvidenceResearchSegmentCursor | null
    segmentPageSize: number
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
  }): Promise<EvidenceResearchDocumentPage> {
    input.signal.throwIfAborted()
    const assets = input.attachmentCandidates.flatMap((candidate) => {
      const assetId = stringValue(candidate.metadata.asset_id)
      const versionId = stringValue(candidate.metadata.asset_version_id)
      if (!assetId || !versionId) return []
      return [
        {
          attachment: candidate,
          asset_id: assetId,
          asset_version_id: versionId,
          filename: stringValue(candidate.metadata.filename) ?? 'document',
          preparation_requirement: 'native_text' as 'native_text' | 'ocr',
        },
      ]
    })
    const attachmentCandidatesWithAssets = new Set(assets.map((asset) => asset.attachment.id))
    const missingAssetAttachmentIds = input.attachmentCandidates
      .filter((candidate) => !attachmentCandidatesWithAssets.has(candidate.id))
      .map((candidate) => candidate.id)
    if (assets.length === 0) {
      const deadline = inspectEvidenceResearchDeadline(input.deadline, 'document_text', 30_000)
      return {
        candidates: [],
        ready_attachment_ids: [],
        waiting_asset_version_ids: [],
        blocked_attachment_ids: missingAssetAttachmentIds,
        preparation_assets: [],
        next_segment_cursor: null,
        has_more_segments: false,
        checkpoint_reason: null,
        deadline,
      }
    }
    const canonicalTexts = await executeBounded<any>(
      this.db,
      this.db
        .selectFrom('asset_text as text')
        .innerJoin('asset_versions as version', 'version.id', 'text.asset_version_id')
        .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
        .select([
          'text.asset_version_id',
          'text.char_count',
          'text.coverage_status',
          'text.content_hash',
        ])
        .where('asset.tenant_id', '=', input.tenantId)
        .where(
          'text.asset_version_id',
          'in',
          assets.map((asset) => asset.asset_version_id)
        )
        .where(sql<boolean>`length(btrim(text.text_plain)) > 0`),
      {
        phase: 'document_text',
        queryLabel: 'document.canonical_text',
        configuredStatementTimeoutMs: 30_000,
        deadline: input.deadline,
        signal: input.signal,
      }
    )
    if (canonicalTexts.checkpoint_reason) {
      return {
        candidates: [],
        ready_attachment_ids: [],
        waiting_asset_version_ids: [],
        blocked_attachment_ids: missingAssetAttachmentIds,
        preparation_assets: [],
        next_segment_cursor: input.segmentCursor,
        has_more_segments: true,
        checkpoint_reason: canonicalTexts.checkpoint_reason,
        deadline: canonicalTexts.deadline,
      }
    }
    const textByVersion = new Map(
      canonicalTexts.rows.map((text) => [text.asset_version_id, text] as const)
    )
    const readyAssets: typeof assets = []
    const waiting: string[] = []
    const blocked: string[] = [...missingAssetAttachmentIds]
    const preparationAssets: typeof assets = []
    let lastDeadline = inspectEvidenceResearchDeadline(input.deadline, 'document_text', 30_000)
    for (const asset of assets) {
      input.signal.throwIfAborted()
      // Canonical extracted text is the finished preparation artifact. Reuse it
      // even when today's producer registry no longer accepts the legacy source
      // file type; research must not discard or reprocess an already-ready file.
      if (textByVersion.has(asset.asset_version_id)) {
        readyAssets.push(asset)
        continue
      }
      const inspected = inspectEvidenceResearchDeadline(input.deadline, 'document_text', 30_000)
      lastDeadline = inspected
      if (!inspected.can_schedule) {
        return {
          candidates: [],
          ready_attachment_ids: readyAssets.map((entry) => entry.attachment.id),
          waiting_asset_version_ids: [...new Set(waiting)],
          blocked_attachment_ids: [...new Set(blocked)],
          preparation_assets: preparationAssets.map((entry) => ({
            asset_id: entry.asset_id,
            asset_version_id: entry.asset_version_id,
            filename: entry.filename,
            preparation_requirement: entry.preparation_requirement,
          })),
          next_segment_cursor: input.segmentCursor,
          has_more_segments: true,
          checkpoint_reason: 'deadline_exhausted',
          deadline: inspected,
        }
      }
      let selectedReadiness: Pick<PreparedAssetReadiness, 'state' | 'quality'>
      let selectedRequirement: 'native_text' | 'ocr' = 'native_text'
      let segmentState: PreparedAssetReadiness['state'] | null = null
      try {
        const resolved = await this.db.transaction().execute(async (transaction) => {
          await sql`select set_config('statement_timeout', ${String(inspected.statement_timeout_ms)}, true)`.execute(
            transaction
          )
          const readiness = new PreparedAssetReadinessService(transaction)
          const native = await readiness.resolve({
            tenantId: input.tenantId,
            assetId: asset.asset_id,
            assetVersionId: asset.asset_version_id,
            requirement: 'native_text',
          })
          const needsOcr =
            native.state === 'blocked_unsupported' ||
            (native.state === 'ready_reusable' &&
              native.quality !== null &&
              native.quality !== 'usable')
          const ocr = needsOcr
            ? await readiness.resolve({
                tenantId: input.tenantId,
                assetId: asset.asset_id,
                assetVersionId: asset.asset_version_id,
                requirement: 'ocr',
                explicitOcr: true,
              })
            : null
          const selected = selectEvidenceDocumentTextRequirement({ native, ocr })
          const segments =
            selected.readiness.state === 'ready_reusable'
              ? await readiness.resolve({
                  tenantId: input.tenantId,
                  assetId: asset.asset_id,
                  assetVersionId: asset.asset_version_id,
                  requirement: 'segments',
                })
              : null
          return { selected, segments }
        })
        selectedReadiness = resolved.selected.readiness
        selectedRequirement = resolved.selected.requirement
        segmentState = resolved.segments?.state ?? null
      } catch (error) {
        input.signal.throwIfAborted()
        if (!statementTimedOut(error)) throw error
        return {
          candidates: [],
          ready_attachment_ids: readyAssets.map((entry) => entry.attachment.id),
          waiting_asset_version_ids: [...new Set(waiting)],
          blocked_attachment_ids: [...new Set(blocked)],
          preparation_assets: preparationAssets.map((entry) => ({
            asset_id: entry.asset_id,
            asset_version_id: entry.asset_version_id,
            filename: entry.filename,
            preparation_requirement: entry.preparation_requirement,
          })),
          next_segment_cursor: input.segmentCursor,
          has_more_segments: true,
          checkpoint_reason: 'statement_timeout',
          deadline: inspected,
        }
      }
      asset.preparation_requirement = selectedRequirement
      if (selectedReadiness.state === 'ready_reusable') {
        readyAssets.push(asset)
        continue
      }
      if (selectedReadiness.state === 'in_progress' || segmentState === 'in_progress') {
        if (
          shouldQueueEvidenceDocumentPreparation({
            state: selectedReadiness.state,
            queuePreparation: input.queuePreparation,
          })
        ) {
          preparationAssets.push(asset)
        }
        waiting.push(asset.asset_version_id)
        continue
      }
      if (
        shouldQueueEvidenceDocumentPreparation({
          state: selectedReadiness.state,
          queuePreparation: input.queuePreparation,
        })
      ) {
        preparationAssets.push(asset)
        waiting.push(asset.asset_version_id)
        continue
      }
      blocked.push(asset.attachment.id)
    }

    const readyVersionIds = readyAssets.map((asset) => asset.asset_version_id)
    let segmentQuery: any = this.db
      .selectFrom('asset_text_segment')
      .select([
        'id',
        'asset_id',
        'asset_version_id',
        'segment_index',
        'char_start',
        'char_end',
        'page_number',
        'content_hash',
        'extraction_version',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('asset_version_id', 'in', readyVersionIds)
    if (input.segmentCursor) {
      segmentQuery = segmentQuery.where(
        sql<boolean>`(
          asset_version_id > ${input.segmentCursor.asset_version_id}
          or (
            asset_version_id = ${input.segmentCursor.asset_version_id}
            and (
              segment_index > ${input.segmentCursor.segment_index}
              or (
                segment_index = ${input.segmentCursor.segment_index}
                and id > ${input.segmentCursor.segment_id}
              )
            )
          )
        )`
      )
    }
    const boundedSegments =
      readyVersionIds.length > 0
        ? await executeBounded<any>(
            this.db,
            segmentQuery
              .orderBy('asset_version_id', 'asc')
              .orderBy('segment_index', 'asc')
              .orderBy('id', 'asc')
              .limit(Math.max(1, input.segmentPageSize) + 1),
            {
              phase: 'document_text',
              queryLabel: 'document.segment_page',
              configuredStatementTimeoutMs: 30_000,
              deadline: input.deadline,
              signal: input.signal,
            }
          )
        : { rows: [], checkpoint_reason: null, deadline: lastDeadline }
    if (boundedSegments.checkpoint_reason) {
      return {
        candidates: [],
        ready_attachment_ids: readyAssets.map((asset) => asset.attachment.id),
        waiting_asset_version_ids: [...new Set(waiting)],
        blocked_attachment_ids: [...new Set(blocked)],
        preparation_assets: preparationAssets.map((asset) => ({
          asset_id: asset.asset_id,
          asset_version_id: asset.asset_version_id,
          filename: asset.filename,
          preparation_requirement: asset.preparation_requirement,
        })),
        next_segment_cursor: input.segmentCursor,
        has_more_segments: true,
        checkpoint_reason: boundedSegments.checkpoint_reason,
        deadline: boundedSegments.deadline,
      }
    }
    const hasMoreSegments = boundedSegments.rows.length > input.segmentPageSize
    const segments = boundedSegments.rows.slice(0, input.segmentPageSize)
    const finalSegment = segments.at(-1)
    const nextSegmentCursor =
      hasMoreSegments && finalSegment
        ? {
            asset_version_id: finalSegment.asset_version_id,
            segment_index: Number(finalSegment.segment_index),
            segment_id: finalSegment.id,
          }
        : null
    const partitionByVersion = new Map(
      readyAssets.map((asset) => [asset.asset_version_id, asset.attachment.partition_key])
    )
    const attachmentByVersion = new Map(
      readyAssets.map((asset) => [asset.asset_version_id, asset.attachment])
    )
    const documentCandidates: EvidenceResearchCandidateInput[] = readyAssets.map((asset) => ({
      candidate_key: `document:${asset.asset_version_id}`,
      source_kind: 'document',
      source_ref: `asset_version:${asset.asset_version_id}`,
      partition_key: asset.attachment.partition_key,
      metadata: {
        asset_id: asset.asset_id,
        asset_version_id: asset.asset_version_id,
        attachment_candidate_id: asset.attachment.id,
        message_id: asset.attachment.metadata.message_id ?? asset.attachment.metadata.email_message_id ?? null,
        thread_id: asset.attachment.metadata.thread_id ?? null,
        effective_timestamp: asset.attachment.metadata.effective_timestamp ?? null,
        filename: asset.filename,
        char_count: Number(textByVersion.get(asset.asset_version_id)?.char_count ?? 0),
        coverage_status: textByVersion.get(asset.asset_version_id)?.coverage_status ?? 'unknown',
        content_hash: textByVersion.get(asset.asset_version_id)?.content_hash ?? null,
        evidence_refs: [asset.attachment.source_ref],
      },
    }))
    const segmentCandidates: EvidenceResearchCandidateInput[] = segments.map((segment) => ({
      candidate_key: `segment:${segment.id}`,
      source_kind: 'document_segment',
      source_ref: `asset_text_segment:${segment.id}`,
      partition_key: partitionByVersion.get(segment.asset_version_id) ?? null,
      ordinal: segment.segment_index,
      metadata: {
        segment_id: segment.id,
        asset_id: segment.asset_id,
        asset_version_id: segment.asset_version_id,
        attachment_candidate_id: attachmentByVersion.get(segment.asset_version_id)?.id ?? null,
        segment_index: segment.segment_index,
        char_start: segment.char_start,
        char_end: segment.char_end,
        page_number: segment.page_number,
        content_hash: segment.content_hash,
        extraction_version: segment.extraction_version,
        evidence_refs: [`asset_version:${segment.asset_version_id}`],
      },
    }))
    input.signal.throwIfAborted()
    return {
      candidates: [...documentCandidates, ...segmentCandidates],
      ready_attachment_ids: readyAssets.map((asset) => asset.attachment.id),
      waiting_asset_version_ids: [...new Set(waiting)],
      blocked_attachment_ids: [...new Set(blocked)],
      preparation_assets: preparationAssets.map((asset) => ({
        asset_id: asset.asset_id,
        asset_version_id: asset.asset_version_id,
        filename: asset.filename,
        preparation_requirement: asset.preparation_requirement,
      })),
      next_segment_cursor: nextSegmentCursor,
      has_more_segments: hasMoreSegments,
      checkpoint_reason: null,
      deadline: boundedSegments.deadline,
    }
  }

  private async evaluateCompleteSource(input: {
    tenantId: string
    actorUserId: string
    candidates: EvidenceResearchCandidateSnapshot[]
    sourceCursor?: string | null
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
  }): Promise<EvidenceResearchEvaluationPage> {
    const deadline = inspectEvidenceResearchDeadline(input.deadline, 'email_discovery', 15_000)
    if (!deadline.can_schedule)
      return { findings: [], checkpoint_reason: 'deadline_exhausted', deadline }
    const candidate = input.candidates[0]
    if (!candidate) return { findings: [], checkpoint_reason: null, deadline }
    let text: string | null = null
    let next: string | null = null
    let bodySource: string | null = null
    let unavailable: string | null = null
    let complete = false
    let metadata: Record<string, unknown> = { ...candidate.metadata }
    try {
      if (candidate.source_kind === 'email_message') {
        const detail = await this.mailReader.messageDetail({
          tenantId: input.tenantId,
          userId: input.actorUserId,
          messageRef: candidate.source_ref,
          ...(input.sourceCursor ? { continuationToken: input.sourceCursor } : {}),
          signal: input.signal,
        })
        const message = detail.message
        text = message?.body_preview ?? null
        next = detail.continuation_token ?? null
        bodySource = message?.body_source ?? 'none'
        unavailable =
          detail.insufficient_reason ??
          (['none', 'snippet'].includes(bodySource)
            ? `Stored message body unavailable: ${bodySource}.`
            : null)
        complete = Boolean(message) && !next && !unavailable
        metadata = {
          ...metadata,
          thread_id: message?.thread_ref?.slice('email_thread:'.length) ?? metadata.thread_id,
          effective_timestamp: message?.effective_at ?? metadata.effective_timestamp,
          subject: message?.subject ?? metadata.subject,
          quoted_text_removed: message?.quoted_text_removed ?? false,
        }
      } else {
        const offset = Math.max(0, Number(input.sourceCursor ?? 0) || 0)
        const segment = candidate.source_kind === 'document_segment'
        const versionId = stringValue(candidate.metadata.asset_version_id)
        const segmentId = stringValue(candidate.metadata.segment_id)
        // Full text goes to a model, so reuse the canonical current version,
        // object-ref/no-AI/private-backing and requester mailbox authority first.
        const currentSources = await this.db.transaction().execute(async transaction => {
          await sql`select set_config('statement_timeout', ${String(deadline.statement_timeout_ms)}, true)`.execute(transaction)
          input.signal.throwIfAborted()
          return resolveEvidenceSources(transaction, { tenantId: input.tenantId,
            userId: input.actorUserId, refs: [`asset_version:${versionId ?? ''}`] })
        })
        input.signal.throwIfAborted()
        if (!currentSources[0]?.source_scope) return { findings: [], checkpoint_reason: null,
          deadline, source_read_complete: false,
          unavailable_reason: 'The document is not currently authorized or available for this requester.' }
        const bounded = await executeBounded<any>(
          this.db,
          (scope: MailboxOwnerScope) => (segment
            ? this.db
                .selectFrom('asset_text_segment as text')
                .innerJoin('asset_versions as version', 'version.id', 'text.asset_version_id')
                .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
                .select([
                  sql<string>`substring(text.text_exact from ${offset + 1} for 16000)`.as('body'),
                  sql<number>`char_length(text.text_exact)`.as('char_count'),
                ])
                .where('text.tenant_id', '=', input.tenantId)
                .where('text.id', '=', segmentId ?? '')
            : this.db
                .selectFrom('asset_text as text')
                .innerJoin('asset_versions as version', 'version.id', 'text.asset_version_id')
                .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
                .select([
                  sql<string>`substring(text.text_plain from ${offset + 1} for 16000)`.as('body'),
                  sql<number>`char_length(text.text_plain)`.as('char_count'),
                ])
                .where('text.asset_version_id', '=', versionId ?? '')
                )
            .where('asset.tenant_id', '=', input.tenantId)
            .where('asset.deleted_at', 'is', null)
            .where('asset.no_ai_usage', '=', false)
            .where('version.deleted_at', 'is', null)
            .where(mailAttachmentAssetAccessPredicate({ tenantId: 'asset.tenant_id', assetId: 'asset.id' },
              { tenantId: input.tenantId, mailboxOwnerUserId: scope.userId, hasActiveMailbox: scope.readable })),
          {
            phase: 'document_text',
            queryLabel: 'evidence.complete_text_page',
            configuredStatementTimeoutMs: 15_000,
            deadline: input.deadline,
            signal: input.signal,
            mailbox: mailboxReadFor(input.tenantId, input.actorUserId),
          }
        )
        assertReadableMailboxScope(bounded.mailbox_scope)
        if (bounded.checkpoint_reason)
          return {
            findings: [],
            checkpoint_reason: bounded.checkpoint_reason,
            deadline: bounded.deadline,
          }
        const row = bounded.rows[0]
        text = row?.body ?? null
        next = row && offset + 16_000 < Number(row.char_count) ? String(offset + 16_000) : null
        bodySource = segment ? 'asset_text_segment' : 'asset_text'
        unavailable = text
          ? ['partial', 'failed', 'not_started', 'unknown'].includes(String(candidate.metadata.coverage_status))
            ? 'The stored extraction does not cover the complete attachment; the available text was reviewed.'
            : null
          : 'No readable extracted text was returned for this exact source version.'
        complete = !next && !unavailable
      }
    } catch (error) {
      input.signal.throwIfAborted()
      if (!statementTimedOut(error)) throw error
      return { findings: [], checkpoint_reason: 'statement_timeout', deadline }
    }
    input.signal.throwIfAborted()
    return {
      findings: [
        {
          candidate_id: candidate.id,
          finding_key: stableEvidenceResearchKey(
            'source-page',
            candidate.candidate_key,
            input.sourceCursor ?? 'start'
          ),
          finding_kind: unavailable ? 'limitation' : 'fact',
          claim_status: unavailable ? 'partially_supported' : 'supported',
          summary_text: [
            metadata.effective_timestamp ? `Date: ${metadata.effective_timestamp}.` : '',
            `Source: ${candidate.source_ref}.`,
            metadata.subject ? `Subject: ${metadata.subject}.` : '',
            sameMessageLine(candidate.metadata) ?? '',
            text ?? unavailable ?? 'No stored text returned.',
          ]
            .filter(Boolean)
            .join('\n'),
          source_refs: [candidate.source_ref],
          metadata: {
            ...metadata,
            message_id: metadata.message_id ?? null,
            thread_ids: typeof metadata.thread_id === 'string' ? [metadata.thread_id] : [],
            message_ids: typeof metadata.message_id === 'string' ? [metadata.message_id] : [],
            body_source: bodySource,
            source_read_complete: complete,
            read_limitation: unavailable,
            source_page_key: input.sourceCursor ?? 'start',
          },
        },
      ],
      next_source_cursor: next,
      source_read_complete: complete,
      unavailable_reason: unavailable,
      checkpoint_reason: null,
      deadline,
    }
  }

  async evaluateCandidates(input: {
    tenantId: string
    actorUserId: string
    runId: string
    request: EvidenceResearchNormalizedRequest
    candidates: EvidenceResearchCandidateSnapshot[]
    completeSources?: boolean
    sourceCursor?: string | null
    deadline?: EvidenceResearchDeadlineContext
    signal: AbortSignal
  }): Promise<EvidenceResearchEvaluationPage> {
    input.signal.throwIfAborted()
    const mailbox = mailboxReadFor(input.tenantId, input.actorUserId)
    if (input.completeSources) {
      // The semantic evaluator already accepts a page of evidence. Fill that
      // page with complete source reads instead of spending one model turn on
      // each mail. The caller's batch size is never a total source limit.
      const findings: EvidenceResearchFindingInput[] = []
      const sourceReads: NonNullable<EvidenceResearchEvaluationPage['source_reads']> = []
      let page: EvidenceResearchEvaluationPage | undefined
      for (const candidate of input.candidates) {
        page = await this.evaluateCompleteSource({
          ...input,
          candidates: [candidate],
          sourceCursor: sourceReads.length === 0 ? input.sourceCursor : null,
        })
        if (page.checkpoint_reason) {
          if (!sourceReads.length) return page
          break
        }
        sourceReads.push({
          candidate_id: candidate.id,
          candidate_key: candidate.candidate_key,
          source_ref: candidate.source_ref,
          complete: page.source_read_complete === true,
          unavailable_reason: page.unavailable_reason ?? null,
          next_source_cursor: page.next_source_cursor ?? null,
        })
        findings.push(...page.findings)
        // A partially read source must resume before another source is opened.
        if (page.next_source_cursor) break
      }
      return {
        findings,
        source_reads: sourceReads,
        next_source_cursor: sourceReads.at(-1)?.next_source_cursor ?? null,
        checkpoint_reason: null,
        deadline: page?.deadline ?? inspectEvidenceResearchDeadline(input.deadline, 'email_discovery', 15_000),
      }
    }
    const findings: EvidenceResearchFindingInput[] = []
    const explicitTerms = evidenceResearchSearchTerms(input.request)
    const queryTerms =
      explicitTerms.length > 0
        ? explicitTerms
        : evidenceResearchFallbackSearchTerms(input.request.question)
    const query = queryTerms.join(' ').trim()
    const queryExpression =
      queryTerms.length > 0
        ? sql`(${sql.join(
            queryTerms.map((term) => searchTermQuery(term)),
            sql` || `
          )})`
        : null
    // ts_headline tokenizes the *displayed* text, which keeps its accents, so
    // highlighting needs the unfolded terms. Matching uses queryExpression;
    // only fragment selection uses this. Excerpts stay accented and readable.
    const headlineExpression =
      queryTerms.length > 0
        ? sql`(${sql.join(
            queryTerms.map((term) => sql`websearch_to_tsquery('simple', ${term})`),
            sql` || `
          )})`
        : null
    const emailCandidates = input.candidates.filter(
      (candidate) => candidate.source_kind === 'email_message'
    )
    const emailIds = emailCandidates
      .map((candidate) => stringValue(candidate.metadata.message_id))
      .filter((id): id is string => Boolean(id))
    const emailEvidenceQuery =
      emailIds.length > 0 && queryExpression
        ? (scope: MailboxOwnerScope) =>
            this.db
              .selectFrom('email_message as message')
              .select([
                'message.id',
                'message.subject',
                'message.from_email_norm',
                'message.from_name',
                'message.to_emails_norm',
                'message.cc_emails_norm',
                'message.direction',
                'message.sent_at',
                'message.received_at',
                sql<string>`ts_headline(
                'simple',
                coalesce(
                  nullif(message.body_clean_text, ''),
                  nullif(message.body_text, ''),
                  message.snippet,
                  message.subject
                ),
                ${headlineExpression},
                'MaxFragments=6, MaxWords=120, MinWords=12'
              )`.as('excerpt'),
              ])
              .where('message.tenant_id', '=', input.tenantId)
              .where(mailboxOwnerPredicate(scope, 'message'))
              .where(emailMessageAiUsablePredicate('message'))
              .where('message.id', 'in', emailIds)
              .where('message.deleted_at', 'is', null)
        : null
    const boundedEmails = emailEvidenceQuery
      ? await executeBounded<any>(this.db, emailEvidenceQuery, {
          phase: 'email_discovery',
          queryLabel: 'evidence.email_excerpt',
          configuredStatementTimeoutMs: 15_000,
          deadline: input.deadline,
          signal: input.signal,
          mailbox,
        })
      : {
          rows: [],
          checkpoint_reason: null,
          deadline: inspectEvidenceResearchDeadline(input.deadline, 'email_discovery', 15_000),
          mailbox_scope: null,
        }
    assertReadableMailboxScope(boundedEmails.mailbox_scope)
    if (boundedEmails.checkpoint_reason) {
      return {
        findings: [],
        checkpoint_reason: boundedEmails.checkpoint_reason,
        deadline: boundedEmails.deadline,
      }
    }
    const emailEvidenceById = new Map(
      boundedEmails.rows.map((row) => [String(row.id), row] as const)
    )
    const segmentCandidates = input.candidates.filter(
      (candidate) => candidate.source_kind === 'document_segment'
    )
    const documentCandidates = input.candidates.filter(
      (candidate) => candidate.source_kind === 'document'
    )
    const segmentIds = segmentCandidates
      .map((candidate) => stringValue(candidate.metadata.segment_id))
      .filter((id): id is string => Boolean(id))
    const excerptQuery =
      segmentIds.length > 0 && queryExpression
        ? this.db
            .selectFrom('asset_text_segment as segment')
            .select([
              'segment.id',
              sql<string>`ts_headline(
                'simple',
                segment.text_exact,
                ${headlineExpression},
                'MaxFragments=3, MaxWords=70, MinWords=12'
              )`.as('excerpt'),
            ])
            .where('segment.tenant_id', '=', input.tenantId)
            .where('segment.id', 'in', segmentIds)
            .where(
              sql<boolean>`to_tsvector('simple', public.unaccent(segment.text_search)) @@ ${queryExpression}`
            )
        : null
    const bounded = excerptQuery
      ? await executeBounded<any>(this.db, excerptQuery, {
          phase: 'document_text',
          queryLabel: 'evidence.text_excerpt',
          configuredStatementTimeoutMs: 30_000,
          deadline: input.deadline,
          signal: input.signal,
        })
      : {
          rows: [],
          checkpoint_reason: null,
          deadline: inspectEvidenceResearchDeadline(input.deadline, 'document_text', 30_000),
        }
    if (bounded.checkpoint_reason) {
      return {
        findings: [],
        checkpoint_reason: bounded.checkpoint_reason,
        deadline: bounded.deadline,
      }
    }
    const versionIds = documentCandidates
      .map((candidate) => stringValue(candidate.metadata.asset_version_id))
      .filter((id): id is string => Boolean(id))
    const documentExcerptQuery =
      versionIds.length > 0 && queryExpression
        ? this.db
            .selectFrom('asset_text as text')
            .select([
              'text.asset_version_id',
              sql<string>`ts_headline(
                'simple',
                text.text_plain,
                ${headlineExpression},
                'MaxFragments=5, MaxWords=90, MinWords=12'
              )`.as('excerpt'),
            ])
            .where('text.asset_version_id', 'in', versionIds)
            .where(
              sql<boolean>`to_tsvector('simple', public.unaccent(text.text_plain)) @@ ${queryExpression}`
            )
        : null
    const boundedDocuments = documentExcerptQuery
      ? await executeBounded<any>(this.db, documentExcerptQuery, {
          phase: 'document_text',
          queryLabel: 'evidence.document_excerpt',
          configuredStatementTimeoutMs: 30_000,
          deadline: input.deadline,
          signal: input.signal,
        })
      : {
          rows: [],
          checkpoint_reason: null,
          deadline: bounded.deadline,
        }
    if (boundedDocuments.checkpoint_reason) {
      return {
        findings: [],
        checkpoint_reason: boundedDocuments.checkpoint_reason,
        deadline: boundedDocuments.deadline,
      }
    }
    const excerpts = bounded.rows
    const excerptById = new Map(excerpts.map((row) => [row.id, row.excerpt]))
    const documentExcerptByVersion = new Map(
      boundedDocuments.rows.map((row) => [row.asset_version_id, row.excerpt])
    )

    for (const candidate of input.candidates) {
      input.signal.throwIfAborted()
      if (candidate.source_kind === 'email_message') {
        const subject = safeSubject(candidate.metadata.subject)
        const participants = stringList(candidate.metadata.participants)
        const messageId = stringValue(candidate.metadata.message_id)
        const evidence = messageId ? emailEvidenceById.get(messageId) : null
        if (!evidence) continue
        const sender =
          [safeSubject(evidence?.from_name), stringValue(evidence?.from_email_norm)]
            .filter((value): value is string => Boolean(value))
            .join(' <')
            .replace(/ <([^>]*)$/u, ' <$1>') || null
        const recipients = stringList(evidence?.to_emails_norm)
        const copied = stringList(evidence?.cc_emails_norm)
        const effectiveDate = evidence?.sent_at ?? evidence?.received_at
        const excerpt = safeExcerpt(evidence?.excerpt)
        const context = [
          effectiveDate ? `Date: ${new Date(effectiveDate).toISOString()}.` : null,
          sender ? `From: ${sender}.` : null,
          recipients.length > 0 ? `To: ${recipients.join(', ')}.` : null,
          copied.length > 0 ? `Cc: ${copied.join(', ')}.` : null,
          subject ? `Subject: ${subject}.` : null,
          sameMessageLine(candidate.metadata),
          excerpt ? `Matching content: ${excerpt}` : null,
        ].filter((value): value is string => Boolean(value))
        findings.push({
          candidate_id: candidate.id,
          finding_key: stableEvidenceResearchKey('message-fact', candidate.candidate_key),
          finding_kind: 'fact',
          claim_status: 'supported',
          summary_text: context.length > 0 ? context.join(' ') : 'Matching indexed email message.',
          source_refs: [candidate.source_ref],
          metadata: {
            participant_count: participants.length,
            // Carried so the citation reads "Bitte beachten Sie die Anlage ·
            // 2023-03-16" rather than "Source 3".
            subject,
            sent_at: effectiveDate ? new Date(effectiveDate).toISOString() : null,
            effective_timestamp:
              candidate.metadata.effective_timestamp ??
              (effectiveDate ? new Date(effectiveDate).toISOString() : null),
            sender,
            recipients,
            copied,
            direction: evidence?.direction ?? candidate.metadata.direction ?? null,
            content_excerpt_included: Boolean(excerpt),
          },
        })
        continue
      }
      if (candidate.source_kind === 'document') {
        const versionId = stringValue(candidate.metadata.asset_version_id)
        const excerpt = versionId ? documentExcerptByVersion.get(versionId) : null
        if (!excerpt) continue
        findings.push({
          candidate_id: candidate.id,
          finding_key: stableEvidenceResearchKey('document-fact', candidate.candidate_key, query),
          finding_kind: 'fact',
          claim_status: 'supported',
          summary_text: [
            `Document: ${stringValue(candidate.metadata.filename) ?? 'unnamed document'}.`,
            `Matching text: ${String(excerpt).replace(/\s+/g, ' ').trim().slice(0, 1_800)}`,
          ].join(' '),
          source_refs: [candidate.source_ref],
          metadata: {
            asset_version_id: versionId,
            filename: candidate.metadata.filename ?? null,
            complete_text_search: true,
          },
        })
        continue
      }
      if (candidate.source_kind !== 'document_segment') continue
      const segmentId = stringValue(candidate.metadata.segment_id)
      const excerpt = segmentId ? excerptById.get(segmentId) : null
      if (!excerpt) continue
      findings.push({
        candidate_id: candidate.id,
        finding_key: stableEvidenceResearchKey('segment-fact', candidate.candidate_key, query),
        finding_kind: 'fact',
        claim_status: 'supported',
        summary_text: safeSubject(excerpt)?.slice(0, 2_000) ?? 'Matching document segment.',
        source_refs: [candidate.source_ref],
        metadata: {
          asset_version_id: candidate.metadata.asset_version_id ?? null,
          segment_index: candidate.metadata.segment_index ?? null,
          page_number: candidate.metadata.page_number ?? null,
        },
      })
    }
    return { findings, checkpoint_reason: null, deadline: bounded.deadline }
  }
}
