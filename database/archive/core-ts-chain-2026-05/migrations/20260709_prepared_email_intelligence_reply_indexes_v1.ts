/**
 * Migration: Prepared email-intelligence reply lookup indexes v1
 *
 * Adds concurrent read indexes for the M5 reply-state probes. The indexes are
 * intentionally separate from the schema migration because PostgreSQL does
 * not permit CREATE INDEX CONCURRENTLY inside its transaction.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_outbound_thread_reply_lookup
  ON public.email_message (
    tenant_id,
    thread_id,
    (COALESCE(sent_at, received_at, ingested_at, updated_at))
  )
  WHERE direction = 'outbound'
    AND deleted_at IS NULL
    AND thread_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_outbound_account_time_lookup
  ON public.email_message (
    tenant_id,
    source_account_id,
    (COALESCE(sent_at, received_at, ingested_at, updated_at))
  )
  WHERE direction = 'outbound'
    AND deleted_at IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_outbound_to_recipients_gin
  ON public.email_message USING GIN (to_emails_norm jsonb_path_ops)
  WHERE direction = 'outbound'
    AND deleted_at IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_outbound_cc_recipients_gin
  ON public.email_message USING GIN (cc_emails_norm jsonb_path_ops)
  WHERE direction = 'outbound'
    AND deleted_at IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_outbound_bcc_recipients_gin
  ON public.email_message USING GIN (bcc_emails_norm jsonb_path_ops)
  WHERE direction = 'outbound'
    AND deleted_at IS NULL;
`

export const rollbackSql = `
DROP INDEX CONCURRENTLY IF EXISTS public.idx_email_message_outbound_bcc_recipients_gin;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_email_message_outbound_cc_recipients_gin;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_email_message_outbound_to_recipients_gin;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_email_message_outbound_account_time_lookup;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_email_message_outbound_thread_reply_lookup;
`

export async function up(db: Kysely<any>): Promise<void> {
  await sql.raw(migrationSql).execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql.raw(rollbackSql).execute(db)
}
