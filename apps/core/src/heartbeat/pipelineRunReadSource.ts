/**
 * Hot + archive read source for pipeline_run (B / P2 / P3).
 *
 * Finished and dead-tenant rows are moved to `pipeline_run_archive` by an operator script
 * (nothing is deleted). Readers that must still see old rows (per-object history, latest-N
 * lists, "previously screened" checks) read this union instead of the hot table, so history
 * never silently disappears (project rule 1). The archive has the same RLS as the hot table
 * (SELECT only), so tenant isolation is unchanged.
 *
 * Readers that only need recent / open rows keep reading `pipeline_run` directly:
 * - processes/earlySignals.ts (60 minute window)
 * - LeadIntakeService daily quota, MailInquiryDataChange, MailInquiryDetailRead
 *   (`lead_from_inquiry` rows are never archived)
 * - EmailSummaryOnDemandService receipts (`human.summary` rows are never archived)
 * - EmailGateProductionService lane-E retry predicates (`email_gate_lane_e_retry.v1` rows are never archived)
 */
import { sql, type RawBuilder } from 'kysely'
import type { PipelineRunTable } from '../config/database'

/** Columns of `pipeline_run`, in table order. The archive adds archived_at / archive_reason after these. */
export const PIPELINE_RUN_COLUMNS = [
  'id',
  'tenant_id',
  'idempotency_key',
  'lane',
  'object_type',
  'object_id',
  'step_name',
  'step_version',
  'status',
  'worker_id',
  'created_at',
  'last_started_at',
  'last_finished_at',
  'updated_at',
  'retries',
  'duration_ms',
  'last_error_code',
  'last_error_message',
  'last_error_json',
  'metadata',
  'attempt',
  'tool_schema_hash',
  'history',
] as const

function unionSql<T>(): RawBuilder<T> {
  const cols = sql.raw(PIPELINE_RUN_COLUMNS.join(', '))
  return sql<T>`(SELECT ${cols} FROM public.pipeline_run UNION ALL SELECT ${cols} FROM public.pipeline_run_archive)`
}

/** Raw SQL fragment `(SELECT cols FROM pipeline_run UNION ALL SELECT cols FROM pipeline_run_archive)`; alias it at the call site. */
export function pipelineRunHotAndArchiveSql(): RawBuilder<unknown> {
  return unionSql<unknown>()
}

/** Kysely table expression: `db.selectFrom(pipelineRunAllTable())` behaves like `selectFrom('pipeline_run')`. */
export function pipelineRunAllTable(alias = 'pipeline_run') {
  return unionSql<PipelineRunTable>().as(alias)
}
