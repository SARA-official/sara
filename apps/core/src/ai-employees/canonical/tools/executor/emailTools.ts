import { expressionBuilder, type Expression, type SqlBool } from 'kysely'
import type { Database } from '../../../../config/database'
import { readToolEmailSearchPage, readToolEmailThreadPage, readToolEmailDetail, emailThreadMessageSearchPredicate } from '../../../../db/repositories/emailMessage'
import { createHash } from 'node:crypto'

import {
  sql,
  validationError,
  notFoundError,
  formatStructuredError,
  stripHtml,
  normalizeEmailAddress,
  ContactSelector,
  ResolvedParticipantSelector,
  resolveParticipantSelectors,
  type CanonicalAgentExecutorContext,
} from './shared'
import { actingUserRefusalError, policyDeniedError } from './errors'
import { getEmailMessageSearchStatementTimeoutMs } from '../../../../config/searchTimeouts'
import { env } from '../../../../config/env'
import { ContactCommunicationReadService } from '../../../../services/contacts/communication/ContactCommunicationReadService'
import { KyselyEmailInboundGateVerdictReader, type MailLabel } from '../../../../services/atomic-units/EmailInboundGateVerdictReader'
import { workerScopeRequest } from '../../../../services/contacts/attention/WaitingAssessorService'
import {
  emailMessageAiUsablePredicate,
  mailboxReadPredicate,
  mailboxOwnerScopeFacts,
  mailboxOwnerScopeInsufficientResult,
  mailboxReadScopeLimitations,
  MailboxOwnerScopeError,
  requireMailboxOwner,
  resolveMailboxReadScope,
  type MailboxOwnerScope,
  type MailboxReadScope,
} from '../../../../services/MailIdentityService'
import { emailSearchCandidates, emailSearchCoverage, emailSearchHitCounts } from '../../../../services/EmailWorkspaceSearch'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import { verifiedProactiveOperationPrincipal } from '../../../../services/ProactivePolicy'
import { isStatementTimeoutError } from '../../../../toolbroker/errors/DriverErrorTranslation'
import { resolveCompanySetupTaskContext } from './companySetupReadContext'
import { participantNamesItsContact } from '../../../../services/MailIdentityService'

const EMAIL_MESSAGE_SEARCH_MAX_PAGE_SIZE = 100
const EMAIL_THREAD_MAX_PAGE_SIZE = 20
// Twenty UTF-8 previews stay below the thread tool's result-byte budget; an exact message tool
// remains the complete path for every truncated body.
const EMAIL_THREAD_MESSAGE_BODY_PREVIEW_CHARS = 2_000

function contactCommunicationCursorSecret(): Buffer {
  const material =
    process.env.CONTACTS_CURSOR_SECRET ||
    env.JWT_SECRET ||
    env.SUPABASE_JWT_SECRET ||
    env.SUPABASE_SERVICE_ROLE_KEY
  if (!material) throw new Error('Communication cursor signing secret is required')
  return createHash('sha256').update(material).digest()
}

function trustedCommunicationCoverage(input: { result: any; lookbackStart: string | null }): {
  quality: 'complete' | 'partial' | 'unknown'
  reasonCodes: string[]
  exactTotalAllowed: boolean
} {
  const reasons = new Set<string>()
  const coverage = input.result?.coverage
  for (const reason of coverage?.reason_codes ?? []) {
    if (typeof reason === 'string' && reason.trim()) reasons.add(reason)
  }

  const data = input.result?.data
  if (!data) {
    reasons.add('reader_source_unknown')
    return { quality: 'unknown', reasonCodes: [...reasons], exactTotalAllowed: false }
  }

  const mailCoverage = coverage?.mail
  const mailQuality = mailCoverage?.quality
  const mailSince = typeof mailCoverage?.since === 'string' ? mailCoverage.since : null
  const lookbackStart = input.lookbackStart
  const knownMailWindow =
    mailQuality === 'complete_since' && mailSince !== null && Number.isFinite(Date.parse(mailSince))
  const reachesRequestedWindow =
    knownMailWindow &&
    lookbackStart !== null &&
    Number.isFinite(Date.parse(lookbackStart)) &&
    Date.parse(mailSince!) <= Date.parse(lookbackStart)
  const sourceQuality = Array.isArray(coverage?.sources)
    ? coverage.sources.find((source: any) => source?.source === 'email_message')?.quality
    : undefined

  if (!reachesRequestedWindow) {
    reasons.add(
      lookbackStart === null
        ? 'mail_coverage_does_not_cover_all_time'
        : 'mail_coverage_does_not_reach_lookback'
    )
  }
  if (data.count?.relation !== 'exact') reasons.add('reader_count_not_exact')
  if (sourceQuality === 'unknown' || mailQuality === 'unknown') reasons.add('mail_coverage_unknown')
  if (sourceQuality === 'partial' || mailQuality === 'partial') reasons.add('mail_coverage_partial')
  const exactTotalAllowed =
    sourceQuality === 'complete' && reachesRequestedWindow && data.count?.relation === 'exact'

  if (
    sourceQuality === 'partial' ||
    mailQuality === 'partial' ||
    (knownMailWindow && !reachesRequestedWindow)
  ) {
    return { quality: 'partial', reasonCodes: [...reasons], exactTotalAllowed }
  }
  if (sourceQuality === 'complete' && reachesRequestedWindow && data.count?.relation === 'exact') {
    return { quality: 'complete', reasonCodes: [...reasons], exactTotalAllowed: true }
  }
  return { quality: 'unknown', reasonCodes: [...reasons], exactTotalAllowed: false }
}

async function executeCompanySetupEmailNextContact(
  ctx: CanonicalAgentExecutorContext
): Promise<string> {
  const binding = await resolveCompanySetupTaskContext(ctx)
  if (!binding) {
    return policyDeniedError(
      'The Company Setup next-contact reader is available only for an active Company Setup Task.'
    )
  }
  if (!ctx.input.userId || ctx.input.userId !== binding.creatorUserId) {
    return actingUserRefusalError(
      'The Company Setup email reader is limited to the user who created this Setup Task.',
      { reason: 'company_setup_creator_mismatch' }
    )
  }

  // Imported only after the exact server-side Setup Task marker and its immutable authorities are
  // verified. This is the existing progress owner; its position may initialize per-contact state.
  const { CompanySetupService } = await import('../../../../services/CompanySetupService')
  const setup = new CompanySetupService(ctx.db as any)
  const position = await setup.getTrustedSourcePosition(
    ctx.input.tenantId,
    binding.taskId,
    'email',
    binding.actorContext
  )

  if (
    position.company_id !== binding.companyId ||
    position.creator_user_id !== binding.creatorUserId
  ) {
    return policyDeniedError('The Company Setup email source position could not be verified.')
  }

  const effectiveScope = {
    mode: 'company_setup_next_contact',
    company_id: position.company_id,
    principal_binding: 'company_setup_task_creator',
    lookback_start: position.lookback_start,
    contact_id: position.email_contact_id,
    model_query_applied: false,
  }

  if (!position.email_contact_id) {
    return JSON.stringify({
      effective_scope: effectiveScope,
      source_page: {
        items: [],
        returned_count: 0,
        has_more: false,
        coverage_quality: 'unknown',
        reason_codes: ['no_current_contact_position'],
      },
      progress_recorded: false,
    })
  }

  const reader = new ContactCommunicationReadService(
    ctx.db as any,
    contactCommunicationCursorSecret()
  )
  const read = await reader.read(
    workerScopeRequest(ctx.input.tenantId, position.creator_user_id),
    position.email_contact_id,
    {
      section: 'messages',
      limit: 100,
      cursor: position.input_cursor ?? undefined,
      from: position.lookback_start ?? undefined,
    }
  )
  const items = read.data?.items ?? []
  const pageInfo = read.data?.page_info
  const hasMore = pageInfo?.has_more === true
  const nextCursor = hasMore ? (pageInfo?.next_cursor ?? null) : null
  if (hasMore && !nextCursor) {
    return policyDeniedError('The Company Setup email reader returned an invalid continuation.')
  }
  const coverage = trustedCommunicationCoverage({
    result: read,
    lookbackStart: position.lookback_start,
  })
  const count = read.data?.count
  const knownTotal =
    coverage.exactTotalAllowed && count?.relation === 'exact' && Number.isInteger(count.value)
      ? count.value
      : null
  const reasonCodes = [
    ...new Set(coverage.reasonCodes.length ? coverage.reasonCodes : ['reader_page']),
  ]

  const nextPosition = await setup.recordTrustedSourcePage(
    ctx.input.tenantId,
    binding.taskId,
    {
      source: 'email',
      input_cursor: position.input_cursor,
      page_item_count: items.length,
      known_total: knownTotal,
      next_cursor: nextCursor,
      has_more: hasMore,
      coverage_quality: coverage.quality,
      reason_codes: reasonCodes,
      observed_source_refs: items
        .map((item) => item.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
        .map((id) => ({ id })),
      email_contact_id: position.email_contact_id,
    },
    binding.actorContext
  )

  return JSON.stringify({
    effective_scope: effectiveScope,
    source_page: {
      items,
      returned_count: items.length,
      known_total: knownTotal,
      has_more: hasMore,
      coverage_quality: coverage.quality,
      reason_codes: reasonCodes,
      mail_coverage: read.coverage?.mail
        ? {
            quality: read.coverage.mail.quality,
            since: read.coverage.mail.since,
            reason_code: read.coverage.mail.reason_code,
          }
        : null,
    },
    next_contact_pending: Boolean(nextPosition.email_contact_id),
    progress_recorded: true,
  })
}

type EmailMessageOrderBy = 'newest_first' | 'oldest_first' | 'relevance'

type EmailMessageCursor = {
  ts: string
  id: string
  rank?: number
}

type EmailMessageSearchRow = {
  id: string
  thread_id: string
  direction: string | null
  from_name: string | null
  from_email_norm: string | null
  subject: string | null
  snippet: string | null
  sent_at: Date | null
  received_at: Date | null
  ingested_at: Date | null
  search_rank?: number
  search_cursor_ts?: string
  hit_kinds?: string[]
}

function serializeEmailMessageSearchRows(
  rows: EmailMessageSearchRow[],
  mailLabels: ReadonlyMap<string, MailLabel[]>
) {
  return rows.map((row) => ({
    id: row.id,
    thread_id: row.thread_id,
    direction: row.direction,
    sender: row.from_name || row.from_email_norm || 'Unknown sender',
    sender_address: row.from_email_norm || null,
    subject: row.subject || '(no subject)',
    date: row.sent_at || row.received_at,
    snippet: row.snippet || null,
    mail_labels: mailLabels.get(row.id) ?? [],
  }))
}

function coerceMessageSearchDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function messageSearchTimestamp(row: EmailMessageSearchRow): Date | null {
  return (
    coerceMessageSearchDate(row.sent_at) ||
    coerceMessageSearchDate(row.received_at) ||
    coerceMessageSearchDate(row.ingested_at)
  )
}

function encodeEmailMessageCursor(row: EmailMessageSearchRow): string | null {
  const timestamp = messageSearchTimestamp(row)
  if (!timestamp) return null
  return Buffer.from(
    JSON.stringify({
      ts: row.search_cursor_ts ?? (timestamp instanceof Date ? timestamp.toISOString() : String(timestamp)),
      id: row.id,
      ...(row.search_rank === undefined ? {} : { rank: Number(row.search_rank) }),
    })
  ).toString('base64url')
}

function decodeEmailMessageCursor(value: unknown): EmailMessageCursor | null {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as {
      ts?: unknown
      id?: unknown
      rank?: unknown
    }
    if (typeof parsed.ts !== 'string' || typeof parsed.id !== 'string') return null
    const date = new Date(parsed.ts)
    if (Number.isNaN(date.getTime())) return null
    if (parsed.rank !== undefined && (typeof parsed.rank !== 'number' || !Number.isFinite(parsed.rank))) return null
    return { ts: parsed.ts, id: parsed.id, ...(parsed.rank === undefined ? {} : { rank: parsed.rank }) }
  } catch {
    return null
  }
}

function resolveEmailMessageOrderBy(value: unknown): EmailMessageOrderBy {
  return value === 'oldest_first' || value === 'relevance' || value === 'newest_first'
    ? value
    : 'newest_first'
}

function orderDirectionForEmailMessages(orderBy: EmailMessageOrderBy): 'asc' | 'desc' {
  return orderBy === 'oldest_first' ? 'asc' : 'desc'
}

function sortEmailMessageRows(rows: EmailMessageSearchRow[], orderBy: EmailMessageOrderBy) {
  const direction = orderDirectionForEmailMessages(orderBy)
  return [...rows].sort((left, right) => {
    if (orderBy === 'relevance') {
      const rankDelta = Number(right.search_rank ?? 0) - Number(left.search_rank ?? 0)
      if (rankDelta !== 0) return rankDelta
    }
    const leftTime = messageSearchTimestamp(left)?.getTime() ?? 0
    const rightTime = messageSearchTimestamp(right)?.getTime() ?? 0
    if (leftTime !== rightTime) {
      return direction === 'asc' ? leftTime - rightTime : rightTime - leftTime
    }
    return direction === 'asc' ? left.id.localeCompare(right.id) : right.id.localeCompare(left.id)
  })
}

function serializeEmailMessageSearchPage(input: {
  pageRows: EmailMessageSearchRow[]
  mailLabels: ReadonlyMap<string, MailLabel[]>
  limit: number
  orderBy: EmailMessageOrderBy
  cursor: string | null
  timedOutFallback?: boolean
  hasMore: boolean
  mailboxScope: MailboxReadScope | null
  searchHitCoverage?: ReturnType<typeof emailSearchCoverage> | null
}) {
  const { pageRows } = input
  const nextCursor =
    input.hasMore && pageRows.length > 0
      ? encodeEmailMessageCursor(pageRows[pageRows.length - 1])
      : null
  return {
    items: serializeEmailMessageSearchRows(pageRows, input.mailLabels),
    ...(input.searchHitCoverage ? {
      search_hit_coverage: input.searchHitCoverage,
      complete_access: { tool_name: 'email_message_search', order_by: 'newest_first', return_format: 'page' },
    } : {}),
    page_info: {
      order_by: input.orderBy,
      cursor: input.cursor,
      has_more: Boolean(nextCursor),
      next_cursor: nextCursor,
      returned_count: pageRows.length,
      requested_page_size: input.limit,
      runtime_max_page_size: EMAIL_MESSAGE_SEARCH_MAX_PAGE_SIZE,
      timed_out_fallback: Boolean(input.timedOutFallback),
    },
    ...(input.mailboxScope
      ? {
          mailbox_scope: mailboxOwnerScopeFacts(input.mailboxScope),
          limitations: mailboxReadScopeLimitations(input.mailboxScope),
        }
      : {}),
  }
}

/**
 * The acting user every email tool reads for, or null when the run carries none.
 *
 * A mailbox belongs to one workspace user (`integration_account.user_id`); a run without an acting
 * user has no mailbox it may read, so the tools refuse before any statement is issued rather than
 * falling back to a tenant-wide read.
 */
function emailToolMailboxOwner(userId: unknown): string | null {
  try {
    return requireMailboxOwner(userId)
  } catch (error) {
    if (error instanceof MailboxOwnerScopeError) return null
    throw error
  }
}

async function verifiedWakeMailboxContext(ctx: CanonicalAgentExecutorContext, mailboxOwner: string) {
  const { db, input } = ctx
  const context = getDatabaseTenantContext()
  const run = context?.canonicalAgentOperation
  if (!context || context.userId || context.tenantId !== input.tenantId ||
      !run?.turnId || !run.threadId || run.tenantId !== input.tenantId ||
      emailToolMailboxOwner(run.userId) !== mailboxOwner) return null

  // The principal verifier also admits owner messages in the B thread. Select its wake branch.
  const wake = await db.selectFrom('chat_turn as turn')
    .innerJoin('chat_messages as message', join => join
      .onRef('message.id', '=', 'turn.user_message_id')
      .onRef('message.thread_id', '=', 'turn.thread_id'))
    .select('turn.id')
    .where('turn.tenant_id', '=', run.tenantId)
    .where('turn.id', '=', run.turnId)
    .where('turn.thread_id', '=', run.threadId)
    .where('message.role', '=', 'system')
    .executeTakeFirst()
  if (!wake || !await verifiedProactiveOperationPrincipal(db, run.tenantId, input.agentId, run)) return null

  return { ...context, tenantId: run.tenantId, userId: mailboxOwner, isPlatformAdmin: false }
}

/** Shared by every model-facing mail read that finds no acting user. */
export const NO_ACTING_USER_MAIL_REFUSAL =
  'No email was read: email is read only from the mailboxes of the workspace user this work is for, and this run is not acting for any user (for example a background chore, or a task no person created or is assigned to). Tell the person, and ask them to start the request themselves or to assign the task to themselves.'

function emailToolOwnerRequiredError(toolName: string): string {
  return actingUserRefusalError(NO_ACTING_USER_MAIL_REFUSAL, {
    reason: 'no_acting_user',
    tool_name: toolName,
  })
}

function emailToolMailboxScopeInsufficient(scope: MailboxOwnerScope): string {
  return JSON.stringify(mailboxOwnerScopeInsufficientResult(scope), null, 2)
}

type EmailThreadRow = {
  id: string
  subject_norm: string | null
  subject_canonical: string | null
  last_message_at: Date
  message_count: number
  participant_count: number
  waiting_on: string | null
  thread_status: string | null
}

type EmailThreadMessageRow = {
  id: string
  thread_id: string
  from_name: string | null
  from_email_norm: string | null
  subject: string | null
  body_clean_text: string | null
  body_text: string | null
  body_html: string | null
  sent_at: Date | null
  received_at: Date | null
  ingested_at: Date
}

/** Thread rows use the same mailbox-owner predicate as message rows; RLS remains a second fence. */
async function executeOwnerScopedEmailThreadRows<Row>(
  db: any,
  query: any,
  input: { tenantId: string; userId: string; searchLiteral?: string | null }
): Promise<{ rows: Row[]; scope: MailboxReadScope }> {
  return db.transaction().execute(async (trx: any) => {
    const scope = await resolveMailboxReadScope(trx, input)
    if (!scope.readable) return { rows: [] as Row[], scope }
    let scopedQuery = query
      .where(mailboxReadPredicate(scope, 'et'))
      .where(
        sql<boolean>`not exists (
        select 1 from public.object_ref source_ref
        where source_ref.tenant_id = et.tenant_id
          and source_ref.object_type = 'email_thread'
          and source_ref.object_id = et.id
          and (source_ref.no_ai_usage = true or source_ref.deleted_at is not null)
      )`
      )
    if (input.searchLiteral) {
      const candidates = await emailSearchCandidates('complete', {
        executor: trx, tenantId: scope.tenantId, userId: scope.userId,
        literal: input.searchLiteral, accounts: scope.sourceAccountIds,
      })
      // Thread titles are separately owned metadata; message content membership
      // comes exclusively from the canonical mail-search candidate owner.
      scopedQuery = scopedQuery.where(emailThreadMessageSearchPredicate(scope.tenantId, input.searchLiteral, candidates))
    }
    const result = await trx.executeQuery(scopedQuery.compile())
    return { rows: result.rows as Row[], scope }
  })
}

function emailThreadHeader(row: EmailThreadRow) {
  return {
    id: row.id,
    subject: row.subject_canonical || row.subject_norm || '(no subject)',
    last_message_at: row.last_message_at,
    message_count: row.message_count,
    participant_count: row.participant_count,
    waiting_on: row.waiting_on,
    status: row.thread_status,
  }
}

function emailThreadCursor(row: { id: string; last_message_at: Date }): string {
  return Buffer.from(
    JSON.stringify({ ts: new Date(row.last_message_at).toISOString(), id: row.id })
  ).toString('base64url')
}

async function executeEmailThreadTool(ctx: CanonicalAgentExecutorContext): Promise<string> {
  const { input, db, parsed } = ctx
  const mailboxOwner = emailToolMailboxOwner(input.userId)
  if (!mailboxOwner) return emailToolOwnerRequiredError(input.toolName)
  const payload = parsed.data as Record<string, any>
  const isOne =
    input.toolName === 'email_thread_lookup_one' || input.toolName === 'email_thread_read'
  const cursorValue = typeof payload.cursor === 'string' ? payload.cursor : null
  const cursor = cursorValue ? decodeEmailMessageCursor(cursorValue) : null
  if (cursorValue && !cursor) {
    return validationError('Invalid email thread cursor.', {
      reason: 'invalid_email_thread_cursor',
    })
  }

  if (isOne) {
    const threadId = String(payload.thread_id)
    const threadRead = await executeOwnerScopedEmailThreadRows<EmailThreadRow>(
      db,
      db
        .selectFrom('email_thread as et')
        .select([
          'et.id',
          'et.subject_norm',
          'et.subject_canonical',
          'et.last_message_at',
          'et.message_count',
          'et.participant_count',
          'et.waiting_on',
          'et.thread_status',
        ])
        .where('et.tenant_id', '=', input.tenantId)
        .where('et.id', '=', threadId)
        .where('et.deleted_at', 'is', null)
        .limit(1),
      { tenantId: input.tenantId, userId: mailboxOwner }
    )
    if (!threadRead.scope.readable) return emailToolMailboxScopeInsufficient(threadRead.scope)
    const thread = threadRead.rows[0]
    if (!thread) {
      return notFoundError(
        "Email thread not found in the acting user's own mailboxes, or it is excluded from AI use"
      )
    }
    const limit = Math.min(EMAIL_THREAD_MAX_PAGE_SIZE, Number(payload.page_size) || 10)
    const messageRead = await readToolEmailThreadPage<EmailThreadMessageRow>(
      { tenantId: input.tenantId, trx: db }, { userId: mailboxOwner, threadId, cursor, size: limit }
    )
    if (messageRead.scope && !messageRead.scope.readable) {
      return emailToolMailboxScopeInsufficient(messageRead.scope)
    }
    const rows = messageRead.rows ?? []
    const pageRows = rows.slice(0, limit)
    const mailLabels = await new KyselyEmailInboundGateVerdictReader(db).readMailLabels({
      tenantId: input.tenantId,
      authorizedMessageIds: pageRows.map((row) => row.id),
    })
    const last = pageRows[pageRows.length - 1]
    const hasMore = messageRead.next !== null
    const nextCursor =
      hasMore && last
        ? emailThreadCursor({
            id: last.id,
            last_message_at: last.sent_at || last.received_at || last.ingested_at,
          })
        : null
    return JSON.stringify({
      thread: emailThreadHeader(thread),
      messages: pageRows.map((row) => {
        const body = row.body_clean_text || row.body_text || stripHtml(row.body_html) || ''
        return {
          id: row.id,
          thread_id: row.thread_id,
          sender: row.from_name || row.from_email_norm || 'Unknown sender',
          sender_address: row.from_email_norm,
          subject: row.subject,
          date: row.sent_at || row.received_at || row.ingested_at,
          body_text: body.slice(0, EMAIL_THREAD_MESSAGE_BODY_PREVIEW_CHARS),
          body_truncated: body.length > EMAIL_THREAD_MESSAGE_BODY_PREVIEW_CHARS,
          mail_labels: mailLabels.get(row.id) ?? [],
          ...(body.length > EMAIL_THREAD_MESSAGE_BODY_PREVIEW_CHARS
            ? { full_body_tool: 'email_message_lookup_one', full_body_message_id: row.id }
            : {}),
        }
      }),
      page_info: {
        has_more: hasMore,
        next_cursor: nextCursor,
        returned_count: pageRows.length,
        requested_page_size: limit,
        message_order: 'oldest_first',
      },
      mailbox_scope: mailboxOwnerScopeFacts(threadRead.scope),
      limitations: [
        ...mailboxReadScopeLimitations(threadRead.scope),
        'Pages contain only messages currently permitted for AI use. The source thread message_count may include excluded messages; do not treat a smaller page total as proof those messages do not exist.',
      ],
    })
  }

  const limit = Math.min(EMAIL_THREAD_MAX_PAGE_SIZE, Number(payload.limit) || 10)
  let threadSearchLiteral: string | null = null
  let threadQuery = db
    .selectFrom('email_thread as et')
    .select([
      'et.id',
      'et.subject_norm',
      'et.subject_canonical',
      'et.last_message_at',
      'et.message_count',
      'et.participant_count',
      'et.waiting_on',
      'et.thread_status',
    ])
    .where('et.tenant_id', '=', input.tenantId)
    .where('et.deleted_at', 'is', null)
  if (input.toolName === 'email_thread_lookup_many') {
    if (payload.selector_type === 'thread_ids') {
      threadQuery = threadQuery.where('et.id', 'in', payload.thread_ids)
    } else if (payload.selector_type === 'contact_id') {
      threadQuery = threadQuery.where(sql<boolean>`exists (
        select 1 from public.thread_participant tp
        where tp.thread_id = et.id and tp.contact_id = ${payload.contact_id} and ${participantNamesItsContact('tp')}
      )`)
    } else {
      threadQuery = threadQuery.where(sql<boolean>`exists (
        select 1 from public.thread_participant tp
        where tp.thread_id = et.id and lower(tp.email_norm) = ${String(payload.email_address).toLowerCase()}
      )`)
    }
  } else {
    const search =
      input.toolName === 'email_thread_search_text'
        ? String(payload.text).trim()
        : String(payload.query ?? '').trim()
    if (search) threadSearchLiteral = search
    if (payload.contact_id) {
      threadQuery = threadQuery.where(sql<boolean>`exists (
        select 1 from public.thread_participant tp
        where tp.thread_id = et.id and tp.contact_id = ${payload.contact_id} and ${participantNamesItsContact('tp')}
      )`)
    }
    if (payload.email_address) {
      threadQuery = threadQuery.where(sql<boolean>`exists (
        select 1 from public.thread_participant tp
        where tp.thread_id = et.id and lower(tp.email_norm) = ${String(payload.email_address).toLowerCase()}
      )`)
    }
  }
  if (cursor) {
    const at = new Date(cursor.ts)
    threadQuery = threadQuery.where(sql<boolean>`(
      et.last_message_at < ${at} or (et.last_message_at = ${at} and et.id < ${cursor.id})
    )`)
  }
  const read = await executeOwnerScopedEmailThreadRows<EmailThreadRow>(
    db,
    threadQuery
      .orderBy('et.last_message_at', 'desc')
      .orderBy('et.id', 'desc')
      .limit(limit + 1),
    { tenantId: input.tenantId, userId: mailboxOwner, searchLiteral: threadSearchLiteral }
  )
  if (!read.scope.readable) return emailToolMailboxScopeInsufficient(read.scope)
  const rows = read.rows.slice(0, limit)
  const hasMore = read.rows.length > limit
  return JSON.stringify({
    items: rows.map(emailThreadHeader),
    page_info: {
      has_more: hasMore,
      next_cursor: hasMore && rows.length > 0 ? emailThreadCursor(rows[rows.length - 1]) : null,
      returned_count: rows.length,
      requested_page_size: limit,
      order_by: 'last_message_at_desc',
    },
    mailbox_scope: mailboxOwnerScopeFacts(read.scope),
    limitations: [
      ...mailboxReadScopeLimitations(read.scope),
      'Thread search covers only threads currently permitted for AI use; excluded threads are outside this result.',
    ],
  })
}

async function resolveEmailFilterAddresses(
  db: any,
  tenantId: string,
  selector: ContactSelector,
  label: 'Sender' | 'Recipient'
): Promise<
  | {
      ok: true
      emails: string[]
      contactIds: string[]
    }
  | {
      ok: false
      error: string
    }
> {
  const resolved = await resolveParticipantSelectors(db, tenantId, [selector])
  if (!resolved.ok) {
    return { ok: false, error: formatStructuredError(resolved.error) }
  }

  const emails = Array.from(
    new Set(
      resolved.value
        .flatMap((participant) => participant.emails)
        .map((value) => normalizeEmailAddress(value))
        .filter((value): value is string => Boolean(value))
    )
  )

  const contactIds = [...new Set(resolved.value.flatMap(participant => participant.contactId ? [participant.contactId] : []))]
  if (emails.length === 0 && contactIds.length === 0) {
    return {
      ok: false,
      error: validationError(`${label} selector has no usable email address.`),
    }
  }

  return { ok: true, emails, contactIds }
}

export async function executeCanonicalAgentEmailTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, db, parsed } = ctx

  if (
    input.toolName === 'email_thread_lookup_one' ||
    input.toolName === 'email_thread_read' ||
    input.toolName === 'email_thread_lookup_many' ||
    input.toolName === 'email_thread_search' ||
    input.toolName === 'email_thread_search_text'
  ) {
    return executeEmailThreadTool(ctx)
  }

  switch (input.toolName) {
    case 'email_message_lookup_one':
    case 'email_message_read': {
      const mailboxOwner = emailToolMailboxOwner(input.userId)
      if (!mailboxOwner) return emailToolOwnerRequiredError(input.toolName)
      const messageId =
        input.toolName === 'email_message_read'
          ? (parsed.data as { message_id: string }).message_id
          : (parsed.data as { selector_type: 'message_id'; message_id: string }).message_id

      const read = await readToolEmailDetail(
        { tenantId: input.tenantId, trx: db }, mailboxOwner, messageId
      )
      const readScope = read.scope as MailboxOwnerScope
      if (!readScope.readable) {
        return emailToolMailboxScopeInsufficient(readScope)
      }
      const message = read.rows?.[0]

      if (!message) {
        // Deliberately the same answer for a message that does not exist and one in another
        // user's mailbox: the second must not become a way to probe for the first.
        return notFoundError(
          "Email message not found in the acting user's own mailboxes, or it is excluded from AI use"
        )
      }

      const mailLabels = await new KyselyEmailInboundGateVerdictReader(db).readMailLabels({
        tenantId: input.tenantId,
        authorizedMessageIds: [message.id],
      })
      return JSON.stringify(
        {
          id: message.id,
          thread_id: message.thread_id,
          direction: message.direction,
          sender: message.from_name || message.from_email_norm || 'Unknown sender',
          sender_address: message.from_email_norm || null,
          subject: message.subject || '(no subject)',
          date: message.sent_at || message.received_at || message.ingested_at,
          to_addrs: message.to_addrs,
          cc_addrs: message.cc_addrs,
          bcc_addrs: message.bcc_addrs,
          reply_to_addrs: message.reply_to_addrs,
          body_text:
            message.body_clean_text || message.body_text || stripHtml(message.body_html) || null,
          body_raw: message.body_text || null,
          mail_labels: mailLabels.get(message.id) ?? [],
          ...((message.raw_headers as Record<string, unknown> | null)?.['x-sara-archive-body'] === 'preview-only'
            ? { body_completeness: 'preview_only' } : {}),
          mailbox_scope: mailboxOwnerScopeFacts(readScope),
        },
        null,
        2
      )
    }

    case 'email_message_lookup_many':
    case 'email_message_search':
    case 'email_message_search_text': {
      const mailboxOwner = emailToolMailboxOwner(input.userId)
      if (!mailboxOwner) return emailToolOwnerRequiredError(input.toolName)
      const rawPayload = parsed.data as Record<string, unknown>
      if (
        input.toolName === 'email_message_lookup_many' &&
        rawPayload.selector_type === 'company_setup_next_contact'
      ) {
        return executeCompanySetupEmailNextContact(ctx)
      }
      const fuzzy = input.toolName === 'email_message_search_text'
      const legacy =
        !fuzzy &&
        !('selector_type' in rawPayload) &&
        ('query' in rawPayload || 'contact_id' in rawPayload || 'email_address' in rawPayload)
      const structuredSearch =
        !legacy &&
        !fuzzy &&
        !('selector_type' in rawPayload) &&
        ('query_text' in rawPayload ||
          'must_all_terms' in rawPayload ||
          'exclude_terms' in rawPayload ||
          'filters' in rawPayload ||
          'participant_selectors_all' in rawPayload ||
          'participant_selectors_any' in rawPayload ||
          'direction' in rawPayload ||
          'order_by' in rawPayload ||
          'cursor' in rawPayload ||
          'page_size' in rawPayload ||
          'return_format' in rawPayload)
      const payload: any = legacy
        ? (parsed.data as {
            query?: string
            contact_id?: string | null
            email_address?: string | null
            direction: 'inbound' | 'outbound' | 'all'
            limit: number
          })
        : fuzzy
          ? ({
              selector_type: 'text',
              text: (
                parsed.data as {
                  text: string
                  direction: 'inbound' | 'outbound' | 'all'
                  limit: number
                }
              ).text,
              direction: (
                parsed.data as {
                  text: string
                  direction: 'inbound' | 'outbound' | 'all'
                  limit: number
                }
              ).direction,
              limit: (
                parsed.data as {
                  text: string
                  direction: 'inbound' | 'outbound' | 'all'
                  limit: number
                }
              ).limit,
            } as const)
          : (parsed.data as
              | {
                  query_text?: string
                  must_all_terms: string[]
                  exclude_terms: string[]
                  filters: {
                    sender?: ContactSelector
                    recipient?: ContactSelector
                    participant_selectors_all?: ContactSelector[]
                    participant_selectors_any?: ContactSelector[]
                    subject?: string
                    has_attachment?: boolean
                    date_range?: { from?: string; to?: string }
                    direction?: 'inbound' | 'outbound' | 'all'
                  }
                  participant_selectors_all?: ContactSelector[]
                  participant_selectors_any?: ContactSelector[]
                  direction?: 'inbound' | 'outbound' | 'all'
                  limit: number
                }
              | {
                  selector_type: 'contact_id'
                  contact_id: string
                  direction: 'inbound' | 'outbound' | 'all'
                  limit: number
                }
              | {
                  selector_type: 'email_address'
                  email_address: string
                  direction: 'inbound' | 'outbound' | 'all'
                  limit: number
                }
              | { selector_type: 'message_ids'; message_ids: string[] })
      const isExactSelector = !legacy && !fuzzy && 'selector_type' in payload

      const messagePredicates: Expression<SqlBool>[] = []
      const messageEb = expressionBuilder<Database & { em: Database['email_message'] }, 'em'>()

      const direction =
        legacy || fuzzy
          ? ((payload as any).direction ?? 'all')
          : isExactSelector
            ? payload.direction
            : ((payload.filters ?? {}).direction ?? payload.direction ?? 'all')
      if (direction !== 'all') {
        messagePredicates.push(messageEb('em.direction', '=', direction))
      }

      let orderBy = resolveEmailMessageOrderBy((payload as any).order_by)
      const orderDirection = orderDirectionForEmailMessages(orderBy)
      const cursorValue =
        typeof (payload as any).cursor === 'string' ? (payload as any).cursor : null
      const decodedCursor = cursorValue ? decodeEmailMessageCursor(cursorValue) : null
      if (cursorValue && !decodedCursor) {
        return validationError('Invalid email message search cursor.', {
          cursor: cursorValue,
          reason: 'invalid_email_message_cursor',
        })
      }
      const returnFormat = (payload as any).return_format === 'page' ? 'page' : 'array'
      const shouldReturnPage =
        returnFormat === 'page' ||
        Boolean(cursorValue) ||
        typeof (payload as any).page_size === 'number' ||
        typeof (payload as any).order_by === 'string'
      const requestedLimit = (payload as any).page_size ?? (payload as any).limit ?? 10
      const limit = Math.max(
        1,
        Math.min(Math.trunc(requestedLimit), EMAIL_MESSAGE_SEARCH_MAX_PAGE_SIZE)
      )
      let searchLiteral: string | null = null
      let requiredSearchLiterals: string[] = []
      let searchFrom: Date | null = null
      let searchToExclusive: Date | null = null
      const messageTimestampExpr = sql<Date>`coalesce(em.sent_at, em.received_at, em.ingested_at)`
      if (legacy) {
        if (payload.contact_id) {
          messagePredicates.push(((eb) =>
            eb.exists(
              eb
                .selectFrom('thread_participant as tp')
                .select((qb) => qb.val(1).as('one'))
                .whereRef('tp.thread_id', '=', 'em.thread_id')
                .where('tp.contact_id', '=', payload.contact_id)
                .where(participantNamesItsContact('tp'))
            ))(messageEb))
        }
        if (payload.email_address) {
          messagePredicates.push(((eb) =>
            eb.exists(
              eb
                .selectFrom('thread_participant as tp')
                .select((qb) => qb.val(1).as('one'))
                .whereRef('tp.thread_id', '=', 'em.thread_id')
                .where('tp.email_norm', '=', payload.email_address.trim().toLowerCase())
            ))(messageEb))
        }
        if (payload.query?.trim()) searchLiteral = payload.query.trim()
      } else if (fuzzy) {
        searchLiteral = (payload as any).text.trim()
      } else if (isExactSelector) {
        if (payload.selector_type === 'contact_id') {
          messagePredicates.push(((eb) =>
            eb.exists(
              eb
                .selectFrom('thread_participant as tp')
                .select((qb) => qb.val(1).as('one'))
                .whereRef('tp.thread_id', '=', 'em.thread_id')
                .where('tp.contact_id', '=', payload.contact_id)
                .where(participantNamesItsContact('tp'))
            ))(messageEb))
        } else if (payload.selector_type === 'email_address') {
          messagePredicates.push(((eb) =>
            eb.exists(
              eb
                .selectFrom('thread_participant as tp')
                .select((qb) => qb.val(1).as('one'))
                .whereRef('tp.thread_id', '=', 'em.thread_id')
                .where('tp.email_norm', '=', payload.email_address.trim().toLowerCase())
            ))(messageEb))
        } else {
          messagePredicates.push(messageEb('em.id', 'in', payload.message_ids))
        }
      } else if (structuredSearch) {
        const structuredPayload = payload as {
          query_text?: string
          must_all_terms: string[]
          exclude_terms: string[]
          filters: {
            sender?: ContactSelector
            recipient?: ContactSelector
            participant_selectors_all?: ContactSelector[]
            participant_selectors_any?: ContactSelector[]
            subject?: string
            has_attachment?: boolean
            date_range?: { from?: string; to?: string }
            direction?: 'inbound' | 'outbound' | 'all'
          }
          participant_selectors_all?: ContactSelector[]
          participant_selectors_any?: ContactSelector[]
          direction?: 'inbound' | 'outbound' | 'all'
          limit: number
        }
        structuredPayload.filters = {
          ...structuredPayload.filters,
          participant_selectors_all:
            structuredPayload.filters.participant_selectors_all ??
            structuredPayload.participant_selectors_all,
          participant_selectors_any:
            structuredPayload.filters.participant_selectors_any ??
            structuredPayload.participant_selectors_any,
          direction: structuredPayload.filters.direction ?? structuredPayload.direction,
        }
        const textTerms = [
          structuredPayload.query_text?.trim() || '',
          ...structuredPayload.must_all_terms.map((term) => term.trim()).filter(Boolean),
        ].filter(Boolean)
        const rankingQuery = textTerms.join(' ')
        searchLiteral = rankingQuery || null
        requiredSearchLiterals = textTerms.length > 1 ? textTerms : []

        const emailMatchList = (emails: string[]) => sql.join(emails.map((email) => sql`${email}`))
        const falseSql = sql<boolean>`false`
        const jsonEmailMatch = (column: string, emails: string[]) =>
          sql<boolean>`exists (
              select 1
              from jsonb_array_elements_text(coalesce(${sql.ref(column)}, '[]'::jsonb)) as elem(value)
              where lower(elem.value) in (${emailMatchList(emails)})
            )`
        const jsonAddrEmailMatch = (column: string, emails: string[]) =>
          sql<boolean>`exists (
              select 1
              from jsonb_array_elements(coalesce(${sql.ref(column)}, '[]'::jsonb)) as elem(value)
              where lower(coalesce(elem.value->>'email', elem.value->>'address', '')) in (${emailMatchList(emails)})
            )`
        const inDateRange = (columnSql: any) => {
          const clauses: any[] = []
          const dateFrom = structuredPayload.filters.date_range?.from
          const dateTo = structuredPayload.filters.date_range?.to
          if (dateFrom) clauses.push(sql<boolean>`${columnSql} >= ${new Date(dateFrom)}`)
          if (dateTo) clauses.push(sql<boolean>`${columnSql} <= ${new Date(dateTo)}`)
          if (clauses.length === 0) return sql<boolean>`true`
          if (clauses.length === 1) return clauses[0]
          return sql<boolean>`(${sql.join(clauses, sql` and `)})`
        }
        const buildThreadParticipantExistsClause = (
          participants: ResolvedParticipantSelector[]
        ): ReturnType<typeof sql<boolean>> => {
          const participantClauses: Array<ReturnType<typeof sql<boolean>>> = []
          const exactParticipantClauses: Array<ReturnType<typeof sql<boolean>>> = []
          const emails = [...new Set(participants.flatMap((participant) => participant.emails))]

          for (const participant of participants) {
            if (participant.contactId) {
              const contactClause = sql<boolean>`(tp.contact_id = ${participant.contactId} and ${participantNamesItsContact('tp')})`
              participantClauses.push(contactClause)
              exactParticipantClauses.push(contactClause)
            }
          }
          if (emails.length > 0) {
            participantClauses.push(sql<boolean>`lower(tp.email_norm) in (${emailMatchList(emails)})`)
            exactParticipantClauses.push(sql<boolean>`tp.email_norm in (${emailMatchList(emails)})`)
          }

          const participantMatchClause =
            participantClauses.length === 0
              ? falseSql
              : participantClauses.length === 1
                ? participantClauses[0]
                : sql<boolean>`(${sql.join(participantClauses, sql` or `)})`
          const exactParticipantMatchClause =
            exactParticipantClauses.length === 0
              ? falseSql
              : exactParticipantClauses.length === 1
                ? exactParticipantClauses[0]
                : sql<boolean>`(${sql.join(exactParticipantClauses, sql` or `)})`

          // Normalized addresses can use (thread_id, email_norm) before the parent RLS
          // check. Retain the original LOWER predicate even on this fast arm, and run
          // the original EXISTS when it misses, preserving mixed-case and contact matches.
          return sql<boolean>`CASE WHEN exists (
              select 1
              from thread_participant as tp
              where tp.thread_id = em.thread_id
                and ${exactParticipantMatchClause}
                and ${participantMatchClause}
            ) THEN TRUE ELSE exists (
              select 1
              from thread_participant as tp
              where tp.thread_id = em.thread_id
                and ${participantMatchClause}
            ) END`
        }

        if (structuredPayload.filters.sender) {
          const sender = await resolveEmailFilterAddresses(
            db,
            input.tenantId,
            structuredPayload.filters.sender,
            'Sender'
          )
          if (!sender.ok) {
            return sender.error
          }
          messagePredicates.push((eb => eb.or([
            eb('em.from_email_norm', 'in', sender.emails),
            sender.contactIds.length ? sql<boolean>`EXISTS (
              SELECT 1 FROM public.email_contact_link sender_link
              WHERE sender_link.tenant_id = em.tenant_id AND sender_link.email_message_id = em.id
                AND sender_link.contact_id = ANY(ARRAY[${sql.join(sender.contactIds.map(id => sql`${id}`))}]::uuid[])
                AND sender_link.link_role = 'from'
            )` : sql<boolean>`false`,
          ]))(messageEb))
        }

        if (structuredPayload.filters.recipient) {
          const recipient = await resolveEmailFilterAddresses(
            db,
            input.tenantId,
            structuredPayload.filters.recipient,
            'Recipient'
          )
          if (!recipient.ok) {
            return recipient.error
          }
          messagePredicates.push(((eb) =>
            eb.or([
              jsonEmailMatch('em.to_emails_norm', recipient.emails),
              jsonEmailMatch('em.cc_emails_norm', recipient.emails),
              jsonEmailMatch('em.bcc_emails_norm', recipient.emails),
              jsonAddrEmailMatch('em.to_addrs', recipient.emails),
              jsonAddrEmailMatch('em.cc_addrs', recipient.emails),
              jsonAddrEmailMatch('em.bcc_addrs', recipient.emails),
              recipient.contactIds.length ? sql<boolean>`EXISTS (
                SELECT 1 FROM public.email_contact_link recipient_link
                WHERE recipient_link.tenant_id = em.tenant_id AND recipient_link.email_message_id = em.id
                  AND recipient_link.contact_id = ANY(ARRAY[${sql.join(recipient.contactIds.map(id => sql`${id}`))}]::uuid[])
                  AND recipient_link.link_role IN ('to', 'cc', 'bcc')
              )` : sql<boolean>`false`,
            ]))(messageEb))
        }

        if (structuredPayload.filters.participant_selectors_all?.length) {
          const participants = await resolveParticipantSelectors(
            db,
            input.tenantId,
            structuredPayload.filters.participant_selectors_all
          )
          if (!participants.ok) {
            return formatStructuredError(participants.error)
          }

          const participantClauses = participants.value.map((participant) =>
            buildThreadParticipantExistsClause([participant])
          )
          if (participantClauses.length > 0) {
            messagePredicates.push(participantClauses.length === 1
                ? participantClauses[0]
                : sql<boolean>`(${sql.join(participantClauses, sql` and `)})`)
          }
        }

        if (structuredPayload.filters.participant_selectors_any?.length) {
          const participants = await resolveParticipantSelectors(
            db,
            input.tenantId,
            structuredPayload.filters.participant_selectors_any
          )
          if (!participants.ok) {
            return formatStructuredError(participants.error)
          }

          if (participants.value.length > 0) {
            messagePredicates.push(buildThreadParticipantExistsClause(participants.value))
          }
        }

        if (structuredPayload.filters.subject?.trim()) {
          const subjectTerm = structuredPayload.filters.subject.trim()
          messagePredicates.push(((eb) =>
            eb.or([
              eb('em.subject', 'ilike', `%${subjectTerm}%`),
              eb('em.subject_raw', 'ilike', `%${subjectTerm}%`),
              eb('em.subject_normalized', 'ilike', `%${subjectTerm}%`),
            ]))(messageEb))
        }

        if (typeof structuredPayload.filters.has_attachment === 'boolean') {
          messagePredicates.push(messageEb('em.has_attachments', '=', structuredPayload.filters.has_attachment))
        }

        if (textTerms.length > 0) {
          // Search windows use the same received timestamp as the human entry.
          // Sent-first timestamps remain display/order mechanics, not a second membership filter.
          const range = structuredPayload.filters.date_range
          const dateOnly = /^\d{4}-\d{2}-\d{2}$/
          searchFrom = range?.from
            ? new Date(dateOnly.test(range.from) ? `${range.from}T00:00:00` : range.from)
            : null
          if (range?.to) {
            if (dateOnly.test(range.to)) {
              searchToExclusive = new Date(`${range.to}T00:00:00`)
              searchToExclusive.setDate(searchToExclusive.getDate() + 1)
            } else {
              searchToExclusive = new Date(new Date(range.to).getTime() + 1)
            }
          }
          if (searchFrom) messagePredicates.push(messageEb('em.received_at', '>=', searchFrom))
          if (searchToExclusive) messagePredicates.push(messageEb('em.received_at', '<', searchToExclusive))
        } else {
          messagePredicates.push(inDateRange(messageTimestampExpr))
        }

        for (const term of structuredPayload.exclude_terms
          .map((value) => value.trim())
          .filter(Boolean)) {
          messagePredicates.push(sql<boolean>`NOT (em.search_vector @@ websearch_to_tsquery('simple', public.unaccent(${term})))`)
        }
      } else if ('selector_type' in payload && payload.selector_type === 'message_ids') {
        messagePredicates.push(messageEb('em.id', 'in', payload.message_ids))
      }

      if (searchLiteral && (payload as any).order_by === undefined) orderBy = 'relevance'
      if (decodedCursor && orderBy === 'relevance' && searchLiteral && decodedCursor.rank === undefined) {
        return validationError('The relevance cursor does not carry its search rank.', { reason: 'invalid_email_message_relevance_cursor' })
      }
      const statementTimeoutMs = getEmailMessageSearchStatementTimeoutMs()
      const wakeMailboxContext = input.toolName === 'email_message_search'
        ? await verifiedWakeMailboxContext(ctx, mailboxOwner)
        : null
      await input.runtime?.throwIfStopped?.()
      const readSearchPage = () => readToolEmailSearchPage<EmailMessageSearchRow>(
        { tenantId: input.tenantId, trx: db }, {
          userId: mailboxOwner, statementTimeoutMs, predicates: messagePredicates,
          orderBy, cursor: decodedCursor, size: limit,
          ...(searchLiteral ? { search: {
            literal: searchLiteral, requiredLiterals: requiredSearchLiterals, from: searchFrom, toExclusive: searchToExclusive, limit,
          } } : {}),
        }
      )
      const executed = await (wakeMailboxContext
        ? runWithDatabaseTenantContext(wakeMailboxContext, readSearchPage)
        : readSearchPage())
      if (executed.scope && !executed.scope.readable) {
        return emailToolMailboxScopeInsufficient(executed.scope)
      }
      const result = executed.rows
      const mailboxScope = executed.scope

      if (!result) {
        return validationError('Email message search timed out before returning results.', {
          timeout_ms: statementTimeoutMs,
          reason: 'email_message_search_statement_timeout',
          predicate_fidelity: { requested: 'canonical_email_search', effective: null, state: 'failed', unserved_reason: 'exact_query_timed_out' },
          fallback_attempted: false,
        })
      }

      // The database retains microsecond ordering; sorting parsed JSON dates in JS
      // could move the continuation boundary between same-millisecond messages.
      const rows = searchLiteral ? result : sortEmailMessageRows(result, orderBy)
      const pageRows = rows.slice(0, limit)
      const mailLabels = await new KyselyEmailInboundGateVerdictReader(db).readMailLabels({
        tenantId: input.tenantId,
        authorizedMessageIds: pageRows.map((row) => row.id),
      })
      return JSON.stringify(
        shouldReturnPage || Boolean(searchLiteral)
          ? serializeEmailMessageSearchPage({
              pageRows,
              mailLabels,
              limit,
              orderBy,
              cursor: cursorValue,
              mailboxScope,
              searchHitCoverage: executed.searchHitCoverage,
              hasMore: executed.next !== null,
            })
          : serializeEmailMessageSearchRows(pageRows, mailLabels),
        null,
        2
      )
    }

    default:
      return null
  }
}
