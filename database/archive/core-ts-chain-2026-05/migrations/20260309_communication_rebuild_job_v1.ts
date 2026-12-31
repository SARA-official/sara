import { Kysely, sql } from 'kysely'

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS communication_rebuild_job (
      id UUID PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
      user_id UUID NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      limit_requested INTEGER NOT NULL DEFAULT 300,
      total_threads INTEGER NOT NULL DEFAULT 0,
      processed_threads INTEGER NOT NULL DEFAULT 0,
      progress_percentage INTEGER NOT NULL DEFAULT 0,
      current_thread_id UUID NULL,
      current_stage TEXT NULL,
      error_message TEXT NULL,
      metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      started_at TIMESTAMPTZ NULL,
      finished_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
      CHECK (limit_requested >= 1),
      CHECK (progress_percentage >= 0 AND progress_percentage <= 100)
    );
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS idx_communication_rebuild_job_lookup
      ON communication_rebuild_job (tenant_id, user_id, status, created_at DESC);
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS idx_communication_rebuild_job_created
      ON communication_rebuild_job (created_at DESC);
  `.execute(db)

  await sql`
    DROP TRIGGER IF EXISTS communication_rebuild_job_set_updated_at ON communication_rebuild_job;
  `.execute(db)

  await sql`
    CREATE TRIGGER communication_rebuild_job_set_updated_at
      BEFORE UPDATE ON communication_rebuild_job
      FOR EACH ROW
      EXECUTE FUNCTION set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TRIGGER IF EXISTS communication_rebuild_job_set_updated_at ON communication_rebuild_job;`.execute(
    db
  )
  await sql`DROP INDEX IF EXISTS idx_communication_rebuild_job_created;`.execute(db)
  await sql`DROP INDEX IF EXISTS idx_communication_rebuild_job_lookup;`.execute(db)
  await sql`DROP TABLE IF EXISTS communication_rebuild_job;`.execute(db)
}
