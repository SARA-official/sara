/**
 * Migration: Heartbeat Runtime - Prepared Projections
 *
 * Creates prepared data projection tables for chat/tools consumption.
 * These are stable, DB-backed read models that heartbeat maintains.
 *
 * Spec: docs/heartbeat-dev-v1/02-schema-and-leasing.md
 */

export const up = `
-- ============================================
-- Prepared Email Brief Table
-- ============================================

CREATE TABLE IF NOT EXISTS prepared_email_brief (
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  email_message_id UUID NOT NULL REFERENCES email_message(id) ON DELETE CASCADE,
  thread_id UUID,
  subject_display TEXT NOT NULL,
  snippet TEXT,
  received_at TIMESTAMPTZ NOT NULL,
  priority_score INTEGER NOT NULL DEFAULT 0,
  priority_reasons JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_provider TEXT NOT NULL,
  source_account_id UUID NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, user_id, email_message_id)
);

-- Index for time-ordered brief retrieval (latest first)
CREATE INDEX IF NOT EXISTS idx_prepared_email_brief_received
  ON prepared_email_brief (tenant_id, user_id, received_at DESC)
  WHERE received_at IS NOT NULL;

-- Index for thread-based queries
CREATE INDEX IF NOT EXISTS idx_prepared_email_brief_thread
  ON prepared_email_brief (tenant_id, user_id, thread_id, received_at DESC)
  WHERE thread_id IS NOT NULL;

-- Index for priority-based queries
CREATE INDEX IF NOT EXISTS idx_prepared_email_brief_priority
  ON prepared_email_brief (tenant_id, user_id, priority_score DESC, received_at DESC)
  WHERE priority_score > 0;

-- Updated at trigger
CREATE OR REPLACE FUNCTION prepared_email_brief_touch_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS prepared_email_brief_set_updated_at ON prepared_email_brief;
CREATE TRIGGER prepared_email_brief_set_updated_at
  BEFORE UPDATE ON prepared_email_brief
  FOR EACH ROW
  EXECUTE FUNCTION prepared_email_brief_touch_updated_at();

-- Upsert function for prepared_email_brief
CREATE OR REPLACE FUNCTION heartbeat_upsert_email_brief(
  p_tenant_id UUID,
  p_user_id UUID,
  p_email_message_id UUID,
  p_thread_id UUID,
  p_subject_display TEXT,
  p_snippet TEXT,
  p_received_at TIMESTAMPTZ,
  p_priority_score INTEGER,
  p_priority_reasons JSONB,
  p_source_provider TEXT,
  p_source_account_id UUID
) RETURNS BOOLEAN AS $$
BEGIN
  INSERT INTO prepared_email_brief (
    tenant_id,
    user_id,
    email_message_id,
    thread_id,
    subject_display,
    snippet,
    received_at,
    priority_score,
    priority_reasons,
    source_provider,
    source_account_id
  ) VALUES (
    p_tenant_id,
    p_user_id,
    p_email_message_id,
    p_thread_id,
    p_subject_display,
    p_snippet,
    p_received_at,
    p_priority_score,
    p_priority_reasons,
    p_source_provider,
    p_source_account_id
  )
  ON CONFLICT (tenant_id, user_id, email_message_id)
  DO UPDATE SET
    thread_id = EXCLUDED.thread_id,
    subject_display = EXCLUDED.subject_display,
    snippet = EXCLUDED.snippet,
    received_at = EXCLUDED.received_at,
    priority_score = EXCLUDED.priority_score,
    priority_reasons = EXCLUDED.priority_reasons,
    source_provider = EXCLUDED.source_provider,
    source_account_id = EXCLUDED.source_account_id,
    updated_at = NOW();

  RETURN TRUE;
END;
$$ LANGUAGE plpgsql;

-- ============================================
-- Prepared Schedule Brief Table
-- ============================================

CREATE TABLE IF NOT EXISTS prepared_schedule_brief (
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  calendar_event_id UUID NOT NULL REFERENCES calendar_event(id) ON DELETE CASCADE,
  title_display TEXT NOT NULL,
  start_at TIMESTAMPTZ NOT NULL,
  end_at TIMESTAMPTZ,
  is_all_day BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL,
  priority_score INTEGER NOT NULL DEFAULT 0,
  priority_reasons JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_provider TEXT NOT NULL,
  source_account_id UUID NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, user_id, calendar_event_id)
);

-- Index for time-ordered brief retrieval (upcoming first)
CREATE INDEX IF NOT EXISTS idx_prepared_schedule_brief_start
  ON prepared_schedule_brief (tenant_id, user_id, start_at ASC);

-- Index for date range queries
CREATE INDEX IF NOT EXISTS idx_prepared_schedule_brief_range
  ON prepared_schedule_brief (tenant_id, user_id, start_at, end_at);

-- Index for priority-based queries
CREATE INDEX IF NOT EXISTS idx_prepared_schedule_brief_priority
  ON prepared_schedule_brief (tenant_id, user_id, priority_score DESC, start_at ASC)
  WHERE priority_score > 0;

-- Updated at trigger
CREATE OR REPLACE FUNCTION prepared_schedule_brief_touch_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS prepared_schedule_brief_set_updated_at ON prepared_schedule_brief;
CREATE TRIGGER prepared_schedule_brief_set_updated_at
  BEFORE UPDATE ON prepared_schedule_brief
  FOR EACH ROW
  EXECUTE FUNCTION prepared_schedule_brief_touch_updated_at();

-- Upsert function for prepared_schedule_brief
CREATE OR REPLACE FUNCTION heartbeat_upsert_schedule_brief(
  p_tenant_id UUID,
  p_user_id UUID,
  p_calendar_event_id UUID,
  p_title_display TEXT,
  p_start_at TIMESTAMPTZ,
  p_end_at TIMESTAMPTZ,
  p_is_all_day BOOLEAN,
  p_status TEXT,
  p_priority_score INTEGER,
  p_priority_reasons JSONB,
  p_source_provider TEXT,
  p_source_account_id UUID
) RETURNS BOOLEAN AS $$
BEGIN
  INSERT INTO prepared_schedule_brief (
    tenant_id,
    user_id,
    calendar_event_id,
    title_display,
    start_at,
    end_at,
    is_all_day,
    status,
    priority_score,
    priority_reasons,
    source_provider,
    source_account_id
  ) VALUES (
    p_tenant_id,
    p_user_id,
    p_calendar_event_id,
    p_title_display,
    p_start_at,
    p_end_at,
    p_is_all_day,
    p_status,
    p_priority_score,
    p_priority_reasons,
    p_source_provider,
    p_source_account_id
  )
  ON CONFLICT (tenant_id, user_id, calendar_event_id)
  DO UPDATE SET
    title_display = EXCLUDED.title_display,
    start_at = EXCLUDED.start_at,
    end_at = EXCLUDED.end_at,
    is_all_day = EXCLUDED.is_all_day,
    status = EXCLUDED.status,
    priority_score = EXCLUDED.priority_score,
    priority_reasons = EXCLUDED.priority_reasons,
    source_provider = EXCLUDED.source_provider,
    source_account_id = EXCLUDED.source_account_id,
    updated_at = NOW();

  RETURN TRUE;
END;
$$ LANGUAGE plpgsql;

-- ============================================
-- Purge Functions (for cleanup/testing)
-- ============================================

CREATE OR REPLACE FUNCTION heartbeat_purge_email_brief(
  p_tenant_id UUID DEFAULT NULL,
  p_user_id UUID DEFAULT NULL,
  p_older_than TIMESTAMPTZ DEFAULT NULL
) RETURNS BIGINT AS $$
DECLARE
  v_deleted BIGINT;
BEGIN
  DELETE FROM prepared_email_brief
  WHERE
    (p_tenant_id IS NULL OR tenant_id = p_tenant_id)
    AND (p_user_id IS NULL OR user_id = p_user_id)
    AND (p_older_than IS NULL OR updated_at < p_older_than);

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION heartbeat_purge_schedule_brief(
  p_tenant_id UUID DEFAULT NULL,
  p_user_id UUID DEFAULT NULL,
  p_older_than TIMESTAMPTZ DEFAULT NULL
) RETURNS BIGINT AS $$
DECLARE
  v_deleted BIGINT;
BEGIN
  DELETE FROM prepared_schedule_brief
  WHERE
    (p_tenant_id IS NULL OR tenant_id = p_tenant_id)
    AND (p_user_id IS NULL OR user_id = p_user_id)
    AND (p_older_than IS NULL OR (start_at < p_older_than OR updated_at < p_older_than));

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$ LANGUAGE plpgsql;
`

export const down = `
DROP FUNCTION IF EXISTS heartbeat_purge_schedule_brief;
DROP FUNCTION IF EXISTS heartbeat_purge_email_brief;
DROP FUNCTION IF EXISTS heartbeat_upsert_schedule_brief;
DROP FUNCTION IF EXISTS heartbeat_claim_feed_lease;

DROP TRIGGER IF EXISTS prepared_schedule_brief_set_updated_at ON prepared_schedule_brief;
DROP FUNCTION IF EXISTS prepared_schedule_brief_touch_updated_at;

DROP INDEX IF EXISTS idx_prepared_schedule_brief_priority;
DROP INDEX IF EXISTS idx_prepared_schedule_brief_range;
DROP INDEX IF EXISTS idx_prepared_schedule_brief_start;

DROP TABLE IF EXISTS prepared_schedule_brief;

DROP TRIGGER IF EXISTS prepared_email_brief_set_updated_at ON prepared_email_brief;
DROP FUNCTION IF EXISTS prepared_email_brief_touch_updated_at;

DROP INDEX IF EXISTS idx_prepared_email_brief_priority;
DROP INDEX IF EXISTS idx_prepared_email_brief_thread;
DROP INDEX IF EXISTS idx_prepared_email_brief_received;

DROP TABLE IF EXISTS prepared_email_brief;
`
