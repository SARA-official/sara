import { randomUUID } from 'crypto'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { emailMessageCorrespondencePredicate, emailMessageDirectionSql } from './MailIdentityService'
import { communicationCohortService } from './CommunicationCohortService'
import { communicationSummaryService } from './CommunicationSummaryService'
import { participantGraphService } from './ParticipantGraphService'
import { threadParticipantService } from './ThreadParticipantService'
import { workstreamDetectionService } from './WorkstreamDetectionService'

function toJson(value: unknown): any {
  return JSON.stringify(value)
}

function normalizeEmail(value: string | null | undefined): string | null {
  if (!value) return null
  const trimmed = value.trim().toLowerCase()
  return trimmed.length > 0 ? trimmed : null
}

function extractDomain(email: string | null): string | null {
  if (!email || !email.includes('@')) return null
  return email.split('@')[1] || null
}

export class EmailThreadingService {
  private db = getDatabase()

  /** Refresh in stable ID order; IDs are preserved, so existing references remain valid.
   * Mixed-account legacy threads need an alias-aware reader before they can be split.
   * Their IDs are returned explicitly and are never counted as rebuilt.
   */
  async rebuildTenantThreads(input: {
    tenantId: string
    limit: number
    afterThreadId?: string | null
  }): Promise<{
    processed: number
    threading_version: 2
    has_more: boolean
    next_cursor: string | null
    pending_mixed_account_thread_ids: string[]
  }> {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1) {
      throw new Error('Thread rebuild requires a positive integer page size')
    }
    const pageSize = Math.min(input.limit, 2000)
    let query = this.db
      .selectFrom('email_thread')
      .select(['id', 'source_account_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('deleted_at', 'is', null)
      .orderBy('id', 'asc')
      .limit(pageSize + 1)
    if (input.afterThreadId) query = query.where('id', '>', input.afterThreadId)
    const rows = await query.execute()
    const page = rows.slice(0, pageSize)
    const pendingMixed: string[] = []
    let processed = 0
    for (const row of page) {
      const { findThreadMessageFromDifferentAccount } = await import('../db/repositories/emailMessage')
      const mixed = await findThreadMessageFromDifferentAccount({
        tenantId: input.tenantId, threadId: row.id, sourceAccountId: row.source_account_id,
      })
      if (mixed) {
        pendingMixed.push(row.id)
        continue
      }
      await this.refreshThreadState({ tenantId: input.tenantId, threadId: row.id })
      processed += 1
    }
    const hasMore = rows.length > pageSize
    return { processed, threading_version: 2, has_more: hasMore,
      next_cursor: hasMore ? page[page.length - 1].id : null,
      pending_mixed_account_thread_ids: pendingMixed }
  }

  async resolveThread(input: {
    tenantId: string
    userId: string
    provider: 'google' | 'microsoft' | 'imap' | 'sara' | 'mail_import'
    sourceAccountId: string
    legacySourceObjectId: string
    providerThreadId: string | null
    internetMessageId: string | null
    inReplyTo: string | null
    references: string[]
    subjectNormalized: string | null
    participantEmails: string[]
    lastMessageAt: Date
  }): Promise<{ id: string; providerThreadSource: string; threadConfidence: string }> {
    if (input.providerThreadId) {
      const providerThread = await this.db
        .selectFrom('email_thread')
        .select(['id'])
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where('source_provider', '=', input.provider)
        .where('source_account_id', '=', input.sourceAccountId)
        .where('provider_thread_id', '=', input.providerThreadId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()

      if (providerThread) {
        return {
          id: providerThread.id,
          providerThreadSource: 'provider_thread_id',
          threadConfidence: 'provider',
        }
      }
    }

    const headerCandidates = [input.internetMessageId, input.inReplyTo, ...input.references].filter(
      (value): value is string => Boolean(value)
    )

    if (headerCandidates.length > 0) {
      const { findThreadByMessageHeaders } = await import('../db/repositories/emailMessage')
      const headerThread = await findThreadByMessageHeaders({
        tenantId: input.tenantId, userId: input.userId, sourceAccountId: input.sourceAccountId,
        provider: input.provider, headerCandidates,
      })

      if (headerThread?.thread_id) {
        return {
          id: headerThread.thread_id,
          providerThreadSource: 'header_threading',
          threadConfidence: 'header',
        }
      }
    }

    const participantSet = Array.from(
      new Set(input.participantEmails.map((value) => normalizeEmail(value)).filter(Boolean))
    ).sort()

    if (input.subjectNormalized && participantSet.length > 0) {
      const fallbackThread = await this.db
        .selectFrom('email_thread')
        .select(['id'])
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where('source_account_id', '=', input.sourceAccountId)
        .where('source_provider', '=', input.provider)
        .where('deleted_at', 'is', null)
        .where('subject_canonical', '=', input.subjectNormalized)
        .where(
          sql<boolean>`COALESCE(email_thread.last_message_at, email_thread.created_at) >= ${new Date(input.lastMessageAt.getTime() - 1000 * 60 * 60 * 24 * 14)}`
        )
        .where(
          sql<boolean>`COALESCE(email_thread.first_message_at, email_thread.created_at) <= ${new Date(input.lastMessageAt.getTime() + 1000 * 60 * 60 * 24 * 14)}`
        )
        .orderBy('last_message_at', 'desc')
        .executeTakeFirst()

      if (fallbackThread) {
        return {
          id: fallbackThread.id,
          providerThreadSource: 'heuristic_subject_participants',
          threadConfidence: 'heuristic',
        }
      }
    }

    const created = await this.db
      .insertInto('email_thread')
      .values({
        id: randomUUID(),
        tenant_id: input.tenantId,
        user_id: input.userId,
        source_provider: input.provider,
        source_account_id: input.sourceAccountId,
        source_object_id: input.legacySourceObjectId,
        provider_thread_id: input.providerThreadId,
        provider_thread_source: input.providerThreadId
          ? 'provider_thread_id'
          : 'heuristic_subject_participants',
        subject_norm: input.subjectNormalized,
        subject_canonical: input.subjectNormalized,
        last_message_at: input.lastMessageAt,
        thread_kind: 'single_message',
        message_count: 0,
        inbound_count: 0,
        outbound_count: 0,
        external_domains: toJson([]),
        participant_count: participantSet.length,
        thread_confidence: input.providerThreadId ? 'provider' : 'heuristic',
        thread_status: 'active',
        sync_state: 'active' as any,
        waiting_on: 'none',
        thread_state: 'active',
        thread_reasoning_json: toJson({
          threading_version: 2,
          source: input.providerThreadId ? 'provider_thread_id' : 'heuristic_subject_participants',
          internet_message_id: input.internetMessageId,
        }),
        ingested_at: new Date(),
        updated_at: new Date(),
      })
      .onConflict((oc) =>
        oc
          .columns([
            'tenant_id',
            'user_id',
            'source_provider',
            'source_account_id',
            'source_object_id',
          ])
          .doUpdateSet({
            provider_thread_id: input.providerThreadId,
            last_message_at: input.lastMessageAt,
            updated_at: new Date(),
          })
      )
      .returning('id')
      .executeTakeFirstOrThrow()

    return {
      id: created.id,
      providerThreadSource: input.providerThreadId
        ? 'provider_thread_id'
        : 'heuristic_subject_participants',
      threadConfidence: input.providerThreadId ? 'provider' : 'heuristic',
    }
  }

  async refreshThreadState(input: { tenantId: string; threadId: string }): Promise<void> {
    const threadMeta = await this.db
      .selectFrom('email_thread')
      .select(['user_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.threadId)
      .executeTakeFirst()
    if (!threadMeta) return

    const rows = await this.db
      .selectFrom('email_message')
      .select([
        'id',
        'from_email_norm',
        'to_emails_norm',
        'cc_emails_norm',
        'bcc_emails_norm',
        'sent_at',
        'received_at',
        'subject_normalized',
        'body_clean_text',
      ])
      .select(emailMessageDirectionSql('email_message').as('direction'))
      .where('tenant_id', '=', input.tenantId)
      .where('thread_id', '=', input.threadId)
      .where(emailMessageCorrespondencePredicate('email_message'))
      .orderBy('sent_at', 'asc')
      .orderBy('received_at', 'asc')
      .execute()

    if (rows.length === 0) {
      await this.db.updateTable('email_thread').set({message_count:0,inbound_count:0,outbound_count:0,
        waiting_on:'none',last_direction:null,thread_reasoning_json:toJson({threading_version:2,
          source:'message_aggregate_refresh',reply_assessment:'no_current_correspondence'}),updated_at:new Date()})
        .where('tenant_id','=',input.tenantId).where('id','=',input.threadId).execute()
      const {cohortId}=await communicationCohortService.refreshForThread(input)
      await workstreamDetectionService.refreshForThread({...input,cohortId})
      return
    }

    const first = rows[0]
    const last = rows[rows.length - 1]
    const inboundCount = rows.filter((row) => row.direction === 'inbound').length
    const outboundCount = rows.filter((row) => row.direction === 'outbound').length
    const participantEmails = new Set<string>()
    const externalDomains = new Map<string, number>()

    for (const row of rows) {
      const addresses = [
        row.from_email_norm,
        ...(Array.isArray(row.to_emails_norm) ? row.to_emails_norm : []),
        ...(Array.isArray(row.cc_emails_norm) ? row.cc_emails_norm : []),
        ...(Array.isArray(row.bcc_emails_norm) ? row.bcc_emails_norm : []),
      ]
      for (const value of addresses) {
        const email = normalizeEmail(String(value || ''))
        if (!email) continue
        participantEmails.add(email)
        const domain = extractDomain(email)
        if (!domain) continue
        externalDomains.set(domain, (externalDomains.get(domain) || 0) + 1)
      }
    }

    const sortedDomains = [...externalDomains.entries()].sort((a, b) => b[1] - a[1])
    const lastTimestamp =
      last.sent_at || last.received_at || first.sent_at || first.received_at || new Date()
    const firstTimestamp =
      first.sent_at || first.received_at || last.sent_at || last.received_at || new Date()
    const boundary = last.received_at ?? last.sent_at
    const { getThreadReplyEvidence } = await import('../db/repositories/emailMessage')
    const evidenceRows = await getThreadReplyEvidence({ tenantId: input.tenantId }, threadMeta.user_id, last.id, boundary)
    const replyEvidence = evidenceRows?.rows[0]?.evidence??null
    // A message arriving after a sent reply is evaluated independently. Missing assessment is
    // neither "open" nor "waiting on us"; only an explicit current obligation can create that.
    const waitingOn = last.direction==='outbound'&&evidenceRows.rows[0]?.own_sender?'them':replyEvidence?.state==='no_evidence'
      && replyEvidence.judgment_state==='required'?'us':'none'
    const millis = lastTimestamp.getTime() - firstTimestamp.getTime()
    const ageDays = Math.max(0, Math.round(millis / (1000 * 60 * 60 * 24)))
    const threadState =
      waitingOn === 'none'
        ? 'active'
        : ageDays >= 45
          ? 'dead'
          : ageDays >= 14
            ? 'dormant'
            : waitingOn === 'us'
              ? 'waiting_on_us'
              : 'waiting_on_them'

    await this.db
      .updateTable('email_thread')
      .set({
        first_message_id: first.id,
        last_message_id: last.id,
        first_message_at: firstTimestamp,
        last_message_at: lastTimestamp,
        thread_kind: rows.length > 1 ? 'multi_message' : 'single_message',
        message_count: rows.length,
        inbound_count: inboundCount,
        outbound_count: outboundCount,
        external_domains: toJson(sortedDomains.map(([domain]) => domain)),
        primary_counterparty_domain: sortedDomains[0]?.[0] || null,
        participant_count: participantEmails.size,
        outbound_ratio: rows.length > 0 ? Number((outboundCount / rows.length).toFixed(4)) : null,
        thread_duration_days: ageDays,
        subject_canonical: first.subject_normalized || last.subject_normalized || null,
        last_sender: last.from_email_norm || null,
        last_direction: last.direction || null,
        last_external_sender: last.from_email_norm || null,
        last_meaningful_message_at: lastTimestamp,
        waiting_on: waitingOn,
        thread_state: threadState as any,
        thread_status:
          threadState === 'dead' || threadState === 'closed_explicit'
            ? 'closed'
            : threadState === 'dormant'
              ? 'dormant'
              : 'active',
        thread_reasoning_json: toJson({
          threading_version: 2,
          source: 'message_aggregate_refresh',
          reply_evidence:replyEvidence,
          reply_assessment:replyEvidence?.state??'not_assessed',
          participant_count: participantEmails.size,
          external_domains: sortedDomains.slice(0, 5).map(([domain, count]) => ({ domain, count })),
        }),
        updated_at: new Date(),
      })
      .where('id', '=', input.threadId)
      .execute()

    await threadParticipantService.refreshThreadParticipants(input)
    await communicationSummaryService.refreshThreadSummary(input)
    await participantGraphService.refreshForThread({
      tenantId: input.tenantId,
      threadId: input.threadId,
      userId: threadMeta.user_id,
      firstInteractionAt: firstTimestamp,
      lastInteractionAt: lastTimestamp,
      messageCount: rows.length,
      outboundRatio: rows.length > 0 ? Number((outboundCount / rows.length).toFixed(4)) : null,
      avgResponseTime: null,
      topicRef: first.subject_normalized || last.subject_normalized || null,
    })
    const { cohortId } = await communicationCohortService.refreshForThread(input)
    await workstreamDetectionService.refreshForThread({ ...input, cohortId })
  }
}

export const emailThreadingService = new EmailThreadingService()
