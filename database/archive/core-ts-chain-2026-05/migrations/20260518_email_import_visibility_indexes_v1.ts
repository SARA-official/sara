import { Kysely, sql } from 'kysely'

const upStatements = [
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_integration_account_tenant_user_status
     ON public.integration_account (tenant_id, user_id, status, provider, account_email)`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sync_run_tenant_user_started
     ON public.sync_run (tenant_id, user_id, started_at DESC)`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sync_run_tenant_user_account_product_started
     ON public.sync_run (tenant_id, user_id, integration_account_id, product, started_at DESC)`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_external_contact_account_visible
     ON public.external_contact (tenant_id, user_id, source_account_id)
     WHERE deleted_at IS NULL`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_calendar_event_account_visible
     ON public.calendar_event (tenant_id, user_id, source_account_id)
     WHERE deleted_at IS NULL`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_thread_account_visible
     ON public.email_thread (tenant_id, user_id, source_account_id)
     WHERE deleted_at IS NULL`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_account_visible
     ON public.email_message (tenant_id, user_id, source_account_id)
     WHERE deleted_at IS NULL`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_recent_visible
     ON public.email_message (tenant_id, user_id, (COALESCE(received_at, sent_at, ingested_at)) DESC)
     WHERE deleted_at IS NULL`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_attachment_account_visible
     ON public.email_attachment (tenant_id, user_id, source_account_id, dam_ingest_status)
     WHERE deleted_at IS NULL`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_attachment_recent_visible
     ON public.email_attachment (tenant_id, user_id, created_at DESC)
     WHERE deleted_at IS NULL`,
]

const downStatements = [
  'DROP INDEX CONCURRENTLY IF EXISTS public.idx_email_attachment_recent_visible',
  'DROP INDEX CONCURRENTLY IF EXISTS public.idx_email_attachment_account_visible',
  'DROP INDEX CONCURRENTLY IF EXISTS public.idx_email_message_recent_visible',
  'DROP INDEX CONCURRENTLY IF EXISTS public.idx_email_message_account_visible',
  'DROP INDEX CONCURRENTLY IF EXISTS public.idx_email_thread_account_visible',
  'DROP INDEX CONCURRENTLY IF EXISTS public.idx_calendar_event_account_visible',
  'DROP INDEX CONCURRENTLY IF EXISTS public.idx_external_contact_account_visible',
  'DROP INDEX CONCURRENTLY IF EXISTS public.idx_sync_run_tenant_user_account_product_started',
  'DROP INDEX CONCURRENTLY IF EXISTS public.idx_sync_run_tenant_user_started',
  'DROP INDEX CONCURRENTLY IF EXISTS public.idx_integration_account_tenant_user_status',
]

async function executeStatements(db: Kysely<any>, statements: string[]): Promise<void> {
  for (const statement of statements) {
    await sql.raw(statement).execute(db)
  }
}

export async function up(db: Kysely<any>): Promise<void> {
  await executeStatements(db, upStatements)
}

export async function down(db: Kysely<any>): Promise<void> {
  await executeStatements(db, downStatements)
}
