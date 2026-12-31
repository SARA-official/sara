import { Kysely, sql } from 'kysely'

const upStatements = [
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_tenant_search_recent
     ON public.email_message (tenant_id, (COALESCE(sent_at, received_at, ingested_at)) DESC)
     WHERE deleted_at IS NULL`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_tenant_attachment_recent
     ON public.email_message (tenant_id, has_attachments, (COALESCE(sent_at, received_at, ingested_at)) DESC)
     WHERE deleted_at IS NULL`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_attachment_tenant_message_created
     ON public.email_attachment (tenant_id, email_message_id, created_at)
     WHERE deleted_at IS NULL`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_attachment_tenant_asset_version
     ON public.email_attachment (tenant_id, asset_version_id)
     WHERE deleted_at IS NULL AND asset_version_id IS NOT NULL`,
]

const downStatements = [
  'DROP INDEX CONCURRENTLY IF EXISTS public.idx_email_attachment_tenant_asset_version',
  'DROP INDEX CONCURRENTLY IF EXISTS public.idx_email_attachment_tenant_message_created',
  'DROP INDEX CONCURRENTLY IF EXISTS public.idx_email_message_tenant_attachment_recent',
  'DROP INDEX CONCURRENTLY IF EXISTS public.idx_email_message_tenant_search_recent',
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
