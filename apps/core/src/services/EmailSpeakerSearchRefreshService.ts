import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
import { EMAIL_SEGMENTS_VERSION } from './EmailThreadSegmenter'
import {
  admittedSpeakerSource,
  emailSpeakerSourceHashSql,
  type EmailSpeakerScope,
} from './EmailMessageSpeakerViewService'

export interface EmailSpeakerSearchRefreshBatchOptions {
  after?: string | null
  batchSize?: number
  signal?: AbortSignal
  includeRevoked?: boolean
}
type Candidate = { id: string; view_id: string; source_hash: string; view_hash: string }
export interface EmailSpeakerSearchRefreshBatchResult {
  mode: 'measure' | 'apply'
  status: 'complete' | 'blocked'
  selected_sources: number
  completed_sources: number
  persisted_sources: 0
  unchanged_sources: 0
  refreshed_vectors: number
  next_cursor: string | null
  has_more: boolean
  blocking_code: string | null
  writes_performed: number
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
class RefreshBlocked extends Error {}

/** Latest exact-current generation first: a corrupt latest view must not select an older one. */
const currentView = () => sql`SELECT stored.id,stored.source_hash,stored.view_hash,stored.view_text
  FROM public.email_message_speaker_view stored
  WHERE stored.tenant_id=em.tenant_id AND stored.email_message_id=em.id AND stored.user_id=em.user_id
    AND stored.source_account_id=em.source_account_id AND stored.source_hash=${emailSpeakerSourceHashSql('em')}
    AND stored.segments_version=${EMAIL_SEGMENTS_VERSION}
  ORDER BY stored.observed_at DESC,stored.id DESC LIMIT 1`
const validView = () =>
  sql`current_view.view_hash=encode(sha256(convert_to(current_view.view_text,'UTF8')),'hex')`

/** Explicit owner batch only. The migration's invoker trigger owns vector calculation. */
export class EmailSpeakerSearchRefreshService {
  constructor(private readonly db: Kysely<Database>) {}

  async measureBatch(
    scope: EmailSpeakerScope,
    options: EmailSpeakerSearchRefreshBatchOptions = {}
  ): Promise<EmailSpeakerSearchRefreshBatchResult> {
    this.assertScope(scope, options)
    return this.execute(scope, options, 'measure')
  }

  async applyBatch(
    scope: EmailSpeakerScope,
    options: EmailSpeakerSearchRefreshBatchOptions = {}
  ): Promise<EmailSpeakerSearchRefreshBatchResult> {
    this.assertScope(scope, options)
    if (this.db.isTransaction)
      throw new Error('EMAIL_SPEAKER_SEARCH_REFRESH_REQUIRES_OWN_TRANSACTION')
    return this.execute(scope, options, 'apply')
  }

  private assertScope(scope: EmailSpeakerScope, options: EmailSpeakerSearchRefreshBatchOptions) {
    const size = options.batchSize ?? 500,
      actor = getDatabaseTenantContext()
    if (
      ![scope.tenantId, scope.userId, scope.sourceAccountId].every((id) => UUID.test(id)) ||
      (options.after && !UUID.test(options.after)) ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > 5000
    )
      throw new Error('EMAIL_SPEAKER_SEARCH_REFRESH_SCOPE_OR_CURSOR_INVALID')
    if (
      (actor?.tenantId && actor.tenantId !== scope.tenantId) ||
      (actor?.userId && actor.userId !== scope.userId)
    )
      throw new Error('EMAIL_SPEAKER_SEARCH_REFRESH_SCOPE_DENIED')
  }

  private async execute(
    scope: EmailSpeakerScope,
    options: EmailSpeakerSearchRefreshBatchOptions,
    mode: 'measure' | 'apply'
  ) {
    const batchSize = options.batchSize ?? 500
    let selected = 0
    const result = (
      blocking: string | null,
      rows: readonly Candidate[] = [],
      more = false
    ): EmailSpeakerSearchRefreshBatchResult => ({
      mode,
      status: blocking ? 'blocked' : 'complete',
      selected_sources: selected,
      completed_sources: blocking ? 0 : rows.length,
      persisted_sources: 0,
      unchanged_sources: 0,
      refreshed_vectors: !blocking && mode === 'apply' ? rows.length : 0,
      next_cursor: blocking ? (options.after ?? null) : (rows.at(-1)?.id ?? options.after ?? null),
      has_more: Boolean(blocking || more),
      blocking_code: blocking,
      writes_performed: !blocking && mode === 'apply' ? rows.length : 0,
    })
    const interrupted = () => {
      if (options.signal?.aborted)
        throw new RefreshBlocked('EMAIL_SPEAKER_SEARCH_REFRESH_INTERRUPTED')
    }
    const run = async (db: Kysely<Database>) => {
      interrupted()
      if (mode === 'apply') {
        const marker = await sql<{
          available: boolean
        }>`SELECT to_regprocedure('public.email_message_refresh_search_vector_for_speaker_view_v1()') IS NOT NULL AS available`.execute(
          db
        )
        if (marker.rows[0]?.available !== true)
          throw new RefreshBlocked('EMAIL_SPEAKER_SEARCH_REFRESH_MIGRATION_REQUIRED')
      }
      const page = (
        await sql<Candidate>`SELECT em.id,current_view.id AS view_id,current_view.source_hash,current_view.view_hash
        FROM public.email_message em CROSS JOIN LATERAL (${currentView()}) current_view
        WHERE em.tenant_id=${scope.tenantId}::uuid AND em.user_id=${scope.userId}::uuid
          AND em.source_account_id=${scope.sourceAccountId}::uuid AND ${admittedSpeakerSource('em', scope.userId, 'processing', options.includeRevoked)}
          AND ${validView()} ${options.after ? sql`AND em.id>${options.after}::uuid` : sql``}
        ORDER BY em.id ASC LIMIT ${batchSize + 1}`.execute(db)
      ).rows
      const rows = page.slice(0, batchSize)
      selected = rows.length
      interrupted()
      if (mode === 'apply' && rows.length) {
        const updated = await sql<{
          id: string
        }>`UPDATE public.email_message em SET search_vector=em.search_vector
          FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) selected(id uuid,view_id uuid,source_hash text,view_hash text)
          WHERE em.id=selected.id AND em.tenant_id=${scope.tenantId}::uuid AND em.user_id=${scope.userId}::uuid
            AND em.source_account_id=${scope.sourceAccountId}::uuid AND ${admittedSpeakerSource('em', scope.userId, 'processing', options.includeRevoked)}
            AND ${emailSpeakerSourceHashSql('em')}=selected.source_hash
            AND EXISTS (SELECT 1 FROM (${currentView()}) current_view WHERE current_view.id=selected.view_id
              AND current_view.view_hash=selected.view_hash AND ${validView()})
          RETURNING em.id`.execute(db)
        if (updated.rows.length !== rows.length)
          throw new RefreshBlocked('EMAIL_SPEAKER_SEARCH_REFRESH_SOURCE_CHANGED')
        interrupted()
      }
      return result(null, rows, page.length > batchSize)
    }
    try {
      if (this.db.isTransaction) return await run(this.db)
      // Apply rechecks pins and admission on the UPDATE statement's fresh snapshot.
      const transaction = this.db
        .transaction()
        .setIsolationLevel(mode === 'measure' ? 'repeatable read' : 'read committed')
      return await (
        mode === 'measure' ? transaction.setAccessMode('read only') : transaction
      ).execute(run)
    } catch (error) {
      return result(
        error instanceof RefreshBlocked
          ? error.message
          : 'EMAIL_SPEAKER_SEARCH_REFRESH_SOURCE_FAILED'
      )
    }
  }
}
