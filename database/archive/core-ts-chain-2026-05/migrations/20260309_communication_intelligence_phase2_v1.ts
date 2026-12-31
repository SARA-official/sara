import { Kysely, sql } from 'kysely'

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS communication_cohort (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
      cohort_key TEXT NOT NULL,
      cohort_type TEXT NOT NULL CHECK (cohort_type IN ('person','company','mixed','domain')),
      primary_company_id UUID NULL REFERENCES company(id) ON DELETE SET NULL,
      contact_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      thread_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      first_seen_at TIMESTAMPTZ NOT NULL,
      last_seen_at TIMESTAMPTZ NOT NULL,
      thread_count INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0,
      outbound_ratio NUMERIC(8,4) NULL,
      avg_response_latency NUMERIC(12,2) NULL,
      relationship_strength NUMERIC(8,2) NULL,
      dominant_topics JSONB NOT NULL DEFAULT '[]'::jsonb,
      dominant_hat UUID NULL REFERENCES hats(id) ON DELETE SET NULL,
      dominant_business_stage TEXT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (tenant_id, cohort_key)
    );
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS idx_communication_cohort_tenant_last_seen
      ON communication_cohort (tenant_id, last_seen_at DESC);
  `.execute(db)

  await sql`
    CREATE TABLE IF NOT EXISTS communication_workstream (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
      workstream_key TEXT NOT NULL,
      title TEXT NULL,
      primary_company_id UUID NULL REFERENCES company(id) ON DELETE SET NULL,
      participant_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      thread_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      cohort_id UUID NULL REFERENCES communication_cohort(id) ON DELETE SET NULL,
      purpose_label TEXT NULL,
      business_stage TEXT NULL,
      stage_confidence NUMERIC(8,2) NULL,
      first_thread_at TIMESTAMPTZ NULL,
      last_thread_at TIMESTAMPTZ NULL,
      thread_count INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0,
      active_state TEXT NOT NULL DEFAULT 'active' CHECK (active_state IN ('active','paused','completed','dormant')),
      last_activity_at TIMESTAMPTZ NULL,
      last_sender_contact_id UUID NULL REFERENCES person(id) ON DELETE SET NULL,
      last_direction TEXT NULL CHECK (last_direction IN ('inbound','outbound')),
      waiting_on TEXT NOT NULL DEFAULT 'none' CHECK (waiting_on IN ('us','them','none')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (tenant_id, workstream_key)
    );
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS idx_communication_workstream_tenant_last_activity
      ON communication_workstream (tenant_id, last_activity_at DESC);
  `.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS idx_communication_workstream_tenant_last_activity;`.execute(db)
  await sql`DROP TABLE IF EXISTS communication_workstream;`.execute(db)
  await sql`DROP INDEX IF EXISTS idx_communication_cohort_tenant_last_seen;`.execute(db)
  await sql`DROP TABLE IF EXISTS communication_cohort;`.execute(db)
}
