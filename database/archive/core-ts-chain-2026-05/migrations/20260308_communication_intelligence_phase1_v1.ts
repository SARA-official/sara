import { Kysely, sql } from 'kysely'

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE email_message
      ADD COLUMN IF NOT EXISTS provider_message_id TEXT,
      ADD COLUMN IF NOT EXISTS provider_thread_id TEXT,
      ADD COLUMN IF NOT EXISTS provider_conversation_id TEXT,
      ADD COLUMN IF NOT EXISTS internet_message_id TEXT,
      ADD COLUMN IF NOT EXISTS subject_raw TEXT,
      ADD COLUMN IF NOT EXISTS subject_normalized TEXT,
      ADD COLUMN IF NOT EXISTS from_email_norm TEXT,
      ADD COLUMN IF NOT EXISTS from_name TEXT,
      ADD COLUMN IF NOT EXISTS to_emails_norm JSONB NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS cc_emails_norm JSONB NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS bcc_emails_norm JSONB NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS body_clean_text TEXT,
      ADD COLUMN IF NOT EXISTS body_hash TEXT,
      ADD COLUMN IF NOT EXISTS has_attachments BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS importance TEXT,
      ADD COLUMN IF NOT EXISTS is_auto_generated BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS signature_removed BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS quoted_text_removed BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS language TEXT;
  `.execute(db)

  await sql`
    UPDATE email_message
    SET
      provider_message_id = COALESCE(provider_message_id, source_object_id),
      internet_message_id = COALESCE(internet_message_id, message_id_header),
      subject_raw = COALESCE(subject_raw, subject),
      subject_normalized = COALESCE(
        subject_normalized,
        NULLIF(
          LOWER(TRIM(REGEXP_REPLACE(COALESCE(subject, ''), '^\s*(re|fw|fwd):\s*', '', 'i'))),
          ''
        )
      ),
      from_email_norm = COALESCE(
        from_email_norm,
        LOWER(NULLIF(COALESCE(from_addr->>'email', from_addr->>'address', ''), ''))
      ),
      from_name = COALESCE(from_name, NULLIF(COALESCE(from_addr->>'name', ''), '')),
      provider_thread_id = COALESCE(provider_thread_id, thread_id::text),
      has_attachments = COALESCE(has_attachments, false),
      to_emails_norm = CASE
        WHEN jsonb_typeof(to_emails_norm) = 'array' THEN to_emails_norm
        ELSE COALESCE(
          (
            SELECT jsonb_agg(LOWER(value))
            FROM (
              SELECT DISTINCT NULLIF(COALESCE(item->>'email', item->>'address', ''), '') AS value
              FROM jsonb_array_elements(COALESCE(to_addrs, '[]'::jsonb)) AS item
            ) dedup
            WHERE value IS NOT NULL
          ),
          '[]'::jsonb
        )
      END,
      cc_emails_norm = CASE
        WHEN jsonb_typeof(cc_emails_norm) = 'array' THEN cc_emails_norm
        ELSE COALESCE(
          (
            SELECT jsonb_agg(LOWER(value))
            FROM (
              SELECT DISTINCT NULLIF(COALESCE(item->>'email', item->>'address', ''), '') AS value
              FROM jsonb_array_elements(COALESCE(cc_addrs, '[]'::jsonb)) AS item
            ) dedup
            WHERE value IS NOT NULL
          ),
          '[]'::jsonb
        )
      END,
      bcc_emails_norm = CASE
        WHEN jsonb_typeof(bcc_emails_norm) = 'array' THEN bcc_emails_norm
        ELSE COALESCE(
          (
            SELECT jsonb_agg(LOWER(value))
            FROM (
              SELECT DISTINCT NULLIF(COALESCE(item->>'email', item->>'address', ''), '') AS value
              FROM jsonb_array_elements(COALESCE(bcc_addrs, '[]'::jsonb)) AS item
            ) dedup
            WHERE value IS NOT NULL
          ),
          '[]'::jsonb
        )
      END;
  `.execute(db)

  await sql`
    ALTER TABLE email_thread
      ADD COLUMN IF NOT EXISTS provider_thread_id TEXT,
      ADD COLUMN IF NOT EXISTS provider_thread_source TEXT,
      ADD COLUMN IF NOT EXISTS subject_canonical TEXT,
      ADD COLUMN IF NOT EXISTS first_message_id UUID REFERENCES email_message(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS last_message_id UUID REFERENCES email_message(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS first_message_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS inbound_count INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS outbound_count INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS external_domains JSONB NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS primary_counterparty_domain TEXT,
      ADD COLUMN IF NOT EXISTS participant_count INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS thread_confidence TEXT NOT NULL DEFAULT 'medium',
      ADD COLUMN IF NOT EXISTS thread_status TEXT NOT NULL DEFAULT 'active',
      ADD COLUMN IF NOT EXISTS response_latency_avg_seconds NUMERIC(12,2),
      ADD COLUMN IF NOT EXISTS response_latency_last_seconds NUMERIC(12,2),
      ADD COLUMN IF NOT EXISTS outbound_ratio NUMERIC(8,4),
      ADD COLUMN IF NOT EXISTS thread_duration_days INTEGER,
      ADD COLUMN IF NOT EXISTS thread_reasoning_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS last_sender TEXT,
      ADD COLUMN IF NOT EXISTS last_direction TEXT,
      ADD COLUMN IF NOT EXISTS last_external_sender TEXT,
      ADD COLUMN IF NOT EXISTS last_meaningful_message_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS waiting_on TEXT NOT NULL DEFAULT 'none',
      ADD COLUMN IF NOT EXISTS thread_end_reason TEXT,
      ADD COLUMN IF NOT EXISTS thread_state TEXT NOT NULL DEFAULT 'active';
  `.execute(db)

  await sql`
    UPDATE email_thread
    SET
      provider_thread_id = COALESCE(provider_thread_id, source_object_id),
      provider_thread_source = COALESCE(provider_thread_source, 'provider_object'),
      subject_canonical = COALESCE(subject_canonical, subject_norm);
  `.execute(db)

  await sql`
    CREATE TABLE IF NOT EXISTS thread_participant (
      id UUID PRIMARY KEY,
      thread_id UUID NOT NULL REFERENCES email_thread(id) ON DELETE CASCADE,
      contact_id UUID NULL REFERENCES person(id) ON DELETE SET NULL,
      email_norm TEXT NOT NULL,
      role TEXT NOT NULL,
      first_seen_message_id UUID NULL REFERENCES email_message(id) ON DELETE SET NULL,
      last_seen_message_id UUID NULL REFERENCES email_message(id) ON DELETE SET NULL,
      message_count INTEGER NOT NULL DEFAULT 0,
      direct_message_count INTEGER NOT NULL DEFAULT 0,
      cc_count INTEGER NOT NULL DEFAULT 0,
      join_type TEXT NOT NULL DEFAULT 'direct',
      leave_type TEXT NOT NULL DEFAULT 'unknown',
      is_primary BOOLEAN NOT NULL DEFAULT false,
      confidence NUMERIC(8,2) NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `.execute(db)

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_participant_thread_email_role
      ON thread_participant (thread_id, email_norm, role);
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS idx_thread_participant_contact
      ON thread_participant (contact_id);
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS idx_email_message_provider_thread_id
      ON email_message (provider_thread_id);
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS idx_email_message_internet_message_id
      ON email_message (internet_message_id);
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS idx_email_thread_provider_thread_id
      ON email_thread (provider_thread_id);
  `.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS idx_email_thread_provider_thread_id;`.execute(db)
  await sql`DROP INDEX IF EXISTS idx_email_message_internet_message_id;`.execute(db)
  await sql`DROP INDEX IF EXISTS idx_email_message_provider_thread_id;`.execute(db)
  await sql`DROP INDEX IF EXISTS idx_thread_participant_contact;`.execute(db)
  await sql`DROP INDEX IF EXISTS idx_thread_participant_thread_email_role;`.execute(db)
  await sql`DROP TABLE IF EXISTS thread_participant;`.execute(db)

  await sql`
    ALTER TABLE email_thread
      DROP COLUMN IF EXISTS provider_thread_id,
      DROP COLUMN IF EXISTS provider_thread_source,
      DROP COLUMN IF EXISTS subject_canonical,
      DROP COLUMN IF EXISTS first_message_id,
      DROP COLUMN IF EXISTS last_message_id,
      DROP COLUMN IF EXISTS first_message_at,
      DROP COLUMN IF EXISTS inbound_count,
      DROP COLUMN IF EXISTS outbound_count,
      DROP COLUMN IF EXISTS external_domains,
      DROP COLUMN IF EXISTS primary_counterparty_domain,
      DROP COLUMN IF EXISTS participant_count,
      DROP COLUMN IF EXISTS thread_confidence,
      DROP COLUMN IF EXISTS thread_status,
      DROP COLUMN IF EXISTS response_latency_avg_seconds,
      DROP COLUMN IF EXISTS response_latency_last_seconds,
      DROP COLUMN IF EXISTS outbound_ratio,
      DROP COLUMN IF EXISTS thread_duration_days,
      DROP COLUMN IF EXISTS thread_reasoning_json,
      DROP COLUMN IF EXISTS last_sender,
      DROP COLUMN IF EXISTS last_direction,
      DROP COLUMN IF EXISTS last_external_sender,
      DROP COLUMN IF EXISTS last_meaningful_message_at,
      DROP COLUMN IF EXISTS waiting_on,
      DROP COLUMN IF EXISTS thread_end_reason,
      DROP COLUMN IF EXISTS thread_state;
  `.execute(db)

  await sql`
    ALTER TABLE email_message
      DROP COLUMN IF EXISTS provider_message_id,
      DROP COLUMN IF EXISTS provider_thread_id,
      DROP COLUMN IF EXISTS provider_conversation_id,
      DROP COLUMN IF EXISTS internet_message_id,
      DROP COLUMN IF EXISTS subject_raw,
      DROP COLUMN IF EXISTS subject_normalized,
      DROP COLUMN IF EXISTS from_email_norm,
      DROP COLUMN IF EXISTS from_name,
      DROP COLUMN IF EXISTS to_emails_norm,
      DROP COLUMN IF EXISTS cc_emails_norm,
      DROP COLUMN IF EXISTS bcc_emails_norm,
      DROP COLUMN IF EXISTS body_clean_text,
      DROP COLUMN IF EXISTS body_hash,
      DROP COLUMN IF EXISTS has_attachments,
      DROP COLUMN IF EXISTS importance,
      DROP COLUMN IF EXISTS is_auto_generated,
      DROP COLUMN IF EXISTS signature_removed,
      DROP COLUMN IF EXISTS quoted_text_removed,
      DROP COLUMN IF EXISTS language;
  `.execute(db)
}
