import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { emailMessageKindSql } from './MailIdentityService'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
import { auditLogService } from './logging/AuditLogService'
import { OperationError } from '../utils/errors'
import { logMaintenanceJob } from '../jobs/logMaintenanceJob'

interface Actor { tenantId: string; actorId: string }
export interface MailKindBackfillBatchInput extends Actor {
  requestId: string
  reason: string
  mode: 'metadata' | 'direction'
  batchSize?: number
  afterId?: string | null
  messageIds?: string[]
}
export interface MailKindBackfillBatchResult {
  request_id: string
  mode: 'metadata' | 'direction'
  changed: number
  changed_ids: string[]
  unchanged_requested_ids: string[]
  pending_metadata_count: number | null
  count_status: 'read_plan_for_counts'
  remaining_direction_correction_count: number | null
  has_more: boolean | null
  next_after_id: string | null
  cursor_wrapped: boolean
  write_duration_ms_before_audit: number
  model_calls_started_by_this_operation: 0
  downstream_jobs: 'not_measured_by_this_operation'
}
const SOURCE = 'admin:mail-kind-backfill'

function assertActor(input: Actor) {
  const context = getDatabaseTenantContext()
  if (context?.isPlatformAdmin !== true || context.tenantId !== input.tenantId || context.userId !== input.actorId)
    throw new OperationError('Dieser Abgleich braucht die ausdrücklich gewählte Mandantenverwaltung.', 'FORBIDDEN', 403)
}
function directionCandidate() {
  return sql<boolean>`message.direction='inbound' AND ${emailMessageKindSql('message')} IN ('draft','sara_draft')`
}

export class EmailMessageKindBackfillService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private async requireTarget(tenantId: string) {
    const tenant = await this.db.selectFrom('tenant').select('id').where('id', '=', tenantId).executeTakeFirst()
    if (!tenant) throw new OperationError('Der gewählte Mandant ist nicht verfügbar.', 'NOT_FOUND', 404)
  }

  async plan(input: Actor & { limit?: number; afterId?: string | null }) {
    assertActor(input)
    await this.requireTarget(input.tenantId)
    const limit = input.limit ?? 100
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw new OperationError('Die Seitengröße muss zwischen 1 und 1.000 liegen.', 'VALIDATION_ERROR', 400)
    return this.db.transaction().setAccessMode('read only').execute(async tx => {
      await sql`SET LOCAL statement_timeout='10s'`.execute(tx)
      const { countMailKindBackfill } = await import('../db/repositories/emailMessage')
      const measured = await countMailKindBackfill({ tenantId: input.tenantId, trx: tx })
      const page = await sql<{ id: string; user_id: string; source_provider: string; source_account_id: string }>`
        SELECT message.id,message.user_id,message.source_provider,message.source_account_id
        FROM public.email_message message WHERE message.tenant_id=${input.tenantId}::uuid
          AND ${directionCandidate()}
          ${input.afterId ? sql`AND message.id>${input.afterId}::uuid` : sql``}
        ORDER BY message.id LIMIT ${limit + 1}`.execute(tx)
      const rows = page.rows.slice(0, limit)
      const hasMore = page.rows.length > limit
      return { tenant_id: input.tenantId, pending_metadata_count: measured.pending_metadata,
        direction_correction_count: measured.direction_corrections,
        direction_correction_rows: rows, has_more: hasMore,
        next_after_id: hasMore ? rows[rows.length - 1].id : null,
        metadata_default_batch_size: 100, maximum_batch_size: 1000,
        direction_is_separate: true, writes_performed: 0 }
    })
  }

  async batch(input: MailKindBackfillBatchInput): Promise<MailKindBackfillBatchResult> {
    assertActor(input)
    await this.requireTarget(input.tenantId)
    const batchSize = input.batchSize ?? 100
    const messageIds = [...new Set(input.messageIds ?? [])].sort()
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000 ||
      (input.mode === 'direction' && (messageIds.length < 1 || messageIds.length > 1000 || input.afterId)) ||
      (input.mode === 'metadata' && messageIds.length))
      throw new OperationError('Die Metadaten werden seitenweise, Richtungen nur mit einer gemessenen Kennungsliste nachgezogen.', 'VALIDATION_ERROR', 400)
    const signature = createHash('sha256').update(JSON.stringify({ tenantId: input.tenantId,
      actorId: input.actorId, mode: input.mode, batchSize, afterId: input.afterId ?? null,
      messageIds, reason: input.reason })).digest('hex')
    // Warm the canonical audit partition cache before acquiring any batch row locks.
    await logMaintenanceJob.ensureCurrentPartitions(['audit_activity', 'audit_revisions'])
    const startedAt = Date.now()
    return this.db.transaction().execute(async tx => {
      await sql`SET LOCAL lock_timeout='2s'`.execute(tx)
      await sql`SET LOCAL statement_timeout='3s'`.execute(tx)
      const lock = await sql<{ locked: boolean }>`SELECT pg_try_advisory_xact_lock(
        hashtextextended(${`${SOURCE}:${input.tenantId}:${input.requestId}`},0)) AS locked`.execute(tx)
      if (!lock.rows[0]?.locked) throw new OperationError('Dieser Abgleich wird bereits ausgeführt.', 'CONFLICT', 409)
      const replay = await tx.selectFrom('audit_activity as activity')
        .innerJoin('audit_revisions as revision', (join) => join.onRef('revision.activity_id','=','activity.id')
          .onRef('revision.tenant_id','=','activity.tenant_id').onRef('revision.activity_created_at','=','activity.created_at'))
        .select(['revision.after']).where('activity.tenant_id','=',input.tenantId)
        .where('activity.trace_id','=',input.requestId).where('activity.source','=',SOURCE)
        .orderBy('revision.created_at','desc').limit(1).executeTakeFirst()
      if (replay) {
        const receipt = replay.after as { request_signature?: string; result?: MailKindBackfillBatchResult } | null
        if (receipt?.request_signature !== signature || !receipt.result)
          throw new OperationError('Diese Anfrage wurde bereits mit anderen Angaben ausgeführt.', 'CONFLICT', 409)
        return receipt.result
      }
      await sql`SELECT set_config('sara.mail_kind_backfill_mode',${input.mode},true)`.execute(tx)
      const { updateMailKindBackfill, pendingMailKindBackfill } = await import('../db/repositories/emailMessage')
      const changedIds = await updateMailKindBackfill({ tenantId: input.tenantId, trx: tx }, input, batchSize, messageIds)
      const pending = await pendingMailKindBackfill({ tenantId: input.tenantId, trx: tx })
      const hasMore = input.mode === 'metadata' ? pending.pending_metadata
        : pending.known_direction_corrections ? true : pending.pending_metadata ? null : false
      // NULL rows below a skipped/locked cursor remain pending: a wrap never claims completeness.
      const nextAfterId = input.mode === 'metadata' && hasMore && changedIds.length
        ? changedIds[changedIds.length - 1] : null
      const result: MailKindBackfillBatchResult = {
        request_id: input.requestId, mode: input.mode, changed: changedIds.length, changed_ids: changedIds,
        unchanged_requested_ids: input.mode === 'direction' ? messageIds.filter(id => !changedIds.includes(id)) : [],
        pending_metadata_count: null, count_status: 'read_plan_for_counts',
        remaining_direction_correction_count: null,
        has_more: hasMore, next_after_id: nextAfterId,
        cursor_wrapped: input.mode === 'metadata' && Boolean(input.afterId) && hasMore === true && changedIds.length === 0,
        write_duration_ms_before_audit: Date.now() - startedAt, model_calls_started_by_this_operation: 0,
        downstream_jobs: 'not_measured_by_this_operation',
      }
      await auditLogService.logMutation(tx, { tenantId: input.tenantId, traceId: input.requestId,
        actorType: 'user', actorId: input.actorId, source: SOURCE }, {
        action: 'update', entityType: 'tenant', entityId: input.tenantId,
        revisions: [{ tableName: 'email_message', recordPk: `mail-kind-batch:${input.requestId}`, op: 'U',
          before: { cursor: input.afterId ?? null }, after: { request_signature: signature, reason: input.reason, result } }],
      })
      return result
    })
  }
}
