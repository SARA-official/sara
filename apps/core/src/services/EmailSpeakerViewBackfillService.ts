import { performance } from 'node:perf_hooks'
import { Buffer } from 'node:buffer'
import { type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
import { segmentEmail } from './EmailThreadSegmenter'
import { validateEmailSpeakerView } from './EmailMessageSpeakerView'
import {
  admittedSpeakerSource,
  emailSpeakerSourceHashSql,
  EmailMessageSpeakerViewService,
  type EmailSpeakerOriginalTarget,
  type EmailSpeakerScope,
  type EmailSpeakerView,
} from './EmailMessageSpeakerViewService'

export interface EmailSpeakerBackfillBatchOptions {
  after?: string | null
  batchSize?: number
  signal?: AbortSignal
  includeRevoked?: boolean
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const VIEW_ID_PLACEHOLDER = '00000000-0000-4000-8000-000000000000'

/** Logical insert payload only: segment text lives once in the parent, not in each child DTO. */
export function estimateEmailSpeakerPersistencePayload(
  scope: EmailSpeakerScope,
  emailId: string,
  sourceHash: string,
  view: EmailSpeakerView
) {
  const parent = {
    tenant_id: scope.tenantId, email_message_id: emailId, user_id: scope.userId,
    source_account_id: scope.sourceAccountId, source_hash: sourceHash,
    segments_version: view.segments_version, segments_hash: view.segments_hash,
    source_kind: view.source_kind, view_text: view.view_text, view_hash: view.view_hash,
  }
  const segments = view.segments.map((segment) => ({
    tenant_id: scope.tenantId, view_id: VIEW_ID_PLACEHOLDER, index: segment.index, kind: segment.kind,
    start_char: segment.start_char, end_char: segment.end_char, text_hash: segment.text_hash,
    author_email: segment.author.email, author_name: segment.author.name, author_role: segment.author.role,
    contact_ref: segment.author.contact_ref, sent_at: segment.sent_at, via: segment.via,
    confidence: segment.confidence, orig_message_id: segment.orig_message_id,
    source_start: segment.source_start, source_end: segment.source_end, quoted: segment.quoted,
    links: segment.links, reply_to_segment: segment.reply_to_segment, edit: segment.edit,
  }))
  return { bytes: Buffer.byteLength(JSON.stringify({ parent, segments }), 'utf8'),
    parentRows: 1, segmentRows: segments.length }
}

export class EmailSpeakerViewBackfillService {
  constructor(private readonly db: Kysely<Database>) {}

  /** No speaker tables are read or written: this works before the new migration/backfill. */
  async measureBatch(scope: EmailSpeakerScope, options: EmailSpeakerBackfillBatchOptions = {}) {
    if (this.db.isTransaction) return this.runBatch(this.db, scope, options, 'measure')
    return this.db.transaction().setIsolationLevel('repeatable read').setAccessMode('read only')
      .execute((trx) => this.runBatch(trx, scope, options, 'measure'))
  }

  /** Each canonical writer statement commits one complete source; no transaction spans the page. */
  async applyBatch(scope: EmailSpeakerScope, options: EmailSpeakerBackfillBatchOptions = {}) {
    if (this.db.isTransaction) throw new Error('EMAIL_SPEAKER_BACKFILL_REQUIRES_PER_SOURCE_COMMITS')
    return this.runBatch(this.db, scope, options, 'apply')
  }

  private async runBatch(
    db: Kysely<Database>, scope: EmailSpeakerScope, options: EmailSpeakerBackfillBatchOptions,
    mode: 'measure' | 'apply'
  ) {
    const actor = getDatabaseTenantContext()
    const batchSize = options.batchSize ?? 500
    if (![scope.tenantId, scope.userId, scope.sourceAccountId].every((id) => UUID.test(id)) ||
      (options.after && !UUID.test(options.after)) || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 5000)
      throw new Error('EMAIL_SPEAKER_BACKFILL_SCOPE_OR_CURSOR_INVALID')
    if ((actor?.tenantId && actor.tenantId !== scope.tenantId) || (actor?.userId && actor.userId !== scope.userId))
      throw new Error('EMAIL_SPEAKER_BACKFILL_SCOPE_DENIED')
    const started = performance.now()
    const before = process.memoryUsage()
    let peakHeap = before.heapUsed
    const sourceStarted = performance.now()
    const page = await db.selectFrom('email_message as message')
      .select(['message.id', 'message.source_provider', 'message.source_object_id', 'message.thread_id',
        'message.body_html', 'message.body_text', 'message.from_email_norm', 'message.from_name',
        'message.sent_at', 'message.received_at', 'message.ingested_at', 'message.in_reply_to', 'message.references'])
      .select(emailSpeakerSourceHashSql('message').as('speaker_source_hash'))
      .where('message.tenant_id', '=', scope.tenantId).where('message.user_id', '=', scope.userId)
      .where('message.source_account_id', '=', scope.sourceAccountId)
      .where('message.deleted_at', 'is', null).where(admittedSpeakerSource('message', scope.userId, 'processing', options.includeRevoked))
      .$if(Boolean(options.after), (query) => query.where('message.id', '>', options.after!))
      .orderBy('message.id', 'asc').limit(batchSize + 1).execute()
    const sourceReadMs = performance.now() - sourceStarted
    const sources = page.slice(0, batchSize)
    const service = new EmailMessageSpeakerViewService({ db, use: 'processing', includeRevoked: options.includeRevoked })
    let completed = 0, persisted = 0, unchanged = 0, payloadBytes = 0, segmentRows = 0, chars = 0
    let originalsMs = 0, projectMs = 0, persistMs = 0
    let cursor = options.after ?? null
    let blockingCode: string | null = null
    const parserTimes: number[] = []
    let pageOriginals: Awaited<ReturnType<EmailMessageSpeakerViewService['loadOriginalsBatch']>> | undefined
    for (const [position, source] of sources.entries()) {
      if (options.signal?.aborted) { blockingCode = 'EMAIL_SPEAKER_BACKFILL_INTERRUPTED'; break }
      try {
        if (!pageOriginals) {
          const originalStarted = performance.now()
          pageOriginals = await service.loadOriginalsBatch(scope, sources.map((row): EmailSpeakerOriginalTarget => ({
            provider: row.source_provider, sourceObjectId: row.source_object_id, threadId: row.thread_id,
            inReplyTo: row.in_reply_to, references: row.references ?? [],
            sentAt: row.sent_at, receivedAt: row.received_at, ingestedAt: row.ingested_at,
          })))
          originalsMs = performance.now() - originalStarted
        }
        const { addressRoles, originalsByTarget } = pageOriginals
        const originals = originalsByTarget[position]
        const parserStarted = performance.now()
        const segmented = segmentEmail({ bodyHtml: source.body_html, bodyText: source.body_text,
          from: { email: source.from_email_norm, name: source.from_name },
          sentAt: (source.sent_at ?? source.received_at)?.toISOString() ?? null, originals })
        parserTimes.push(performance.now() - parserStarted)
        const projectStarted = performance.now()
        const view = await service.project(scope.tenantId, segmented, addressRoles)
        projectMs += performance.now() - projectStarted
        if (!validateEmailSpeakerView(view)) { blockingCode = 'EMAIL_SPEAKER_BACKFILL_VIEW_INVALID'; break }
        if (options.signal?.aborted) { blockingCode = 'EMAIL_SPEAKER_BACKFILL_INTERRUPTED'; break }
        if (mode === 'apply') {
          const persistStarted = performance.now()
          const current = await service.readCurrent({ ...scope, emailId: source.id, segmentsVersion: view.segments_version })
          if (current && validateEmailSpeakerView(current) && current.source_hash === source.speaker_source_hash &&
            current.segments_hash === view.segments_hash) unchanged++
          else {
            const saved = await service.persistCurrentSource({ ...scope, emailId: source.id,
              sourceHash: source.speaker_source_hash, view, originalIds: originals.map((original) => original.id) })
            if (!saved) { blockingCode = 'EMAIL_SPEAKER_BACKFILL_SOURCE_CHANGED'; break }
            persisted++
          }
          persistMs += performance.now() - persistStarted
        }
        const payload = estimateEmailSpeakerPersistencePayload(scope, source.id, source.speaker_source_hash, view)
        payloadBytes += payload.bytes
        segmentRows += payload.segmentRows
        chars += view.view_text.length
        completed++
        cursor = source.id
        peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed)
      } catch {
        // Do not leak SQL parameters, mail contents, URLs or credentials from error prose.
        blockingCode = 'EMAIL_SPEAKER_BACKFILL_SOURCE_FAILED'
        break
      }
    }
    const elapsed = performance.now() - started
    const after = process.memoryUsage()
    const sorted = [...parserTimes].sort((a, b) => a - b)
    return {
      mode, status: blockingCode ? 'blocked' as const : 'complete' as const,
      selected_sources: sources.length, completed_sources: completed,
      persisted_sources: persisted, unchanged_sources: unchanged,
      next_cursor: cursor, has_more: Boolean(blockingCode || page.length > batchSize), blocking_code: blockingCode,
      timings_ms: { source_query: sourceReadMs, originals_query: originalsMs, parser_total: parserTimes.reduce((a, b) => a + b, 0),
        parser_p95: sorted.length ? sorted[Math.ceil(sorted.length * 0.95) - 1] : null,
        parser_samples: sorted.length, project: projectMs, persistence: persistMs, total: elapsed },
      mails_per_second: elapsed > 0 ? completed * 1000 / elapsed : null,
      visible_source_utf16_chars: chars,
      persistence_estimate: { uncompressed_insert_payload_bytes: payloadBytes, parent_rows: completed,
        segment_rows: segmentRows, physical_toast_index_bytes: null,
        basis: 'JSON of insert columns; child text is not duplicated; generated defaults/TOAST/indexes excluded' },
      memory: { heap_before_bytes: before.heapUsed, heap_after_bytes: after.heapUsed,
        sampled_peak_heap_bytes: peakHeap, rss_before_bytes: before.rss, rss_after_bytes: after.rss },
      writes_performed: mode === 'apply' ? persisted : 0,
    }
  }
}
