/**
 * Migration: Logging Planes v1 (Audit/Revisions + Telemetry/AI)
 * Adds trace-correlated logging tables with monthly partitioning.
 */

export const up = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS audit_activity (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  trace_id UUID NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'ai_employee', 'system')),
  actor_id UUID NOT NULL,
  source TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete', 'soft_delete', 'restore')),
  status TEXT NOT NULL DEFAULT 'success' CHECK (status IN ('success', 'conflict', 'failed')),
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  parent_entity_type TEXT,
  parent_entity_id TEXT,
  ip INET,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (created_at, id)
) PARTITION BY RANGE (created_at);

CREATE INDEX IF NOT EXISTS idx_audit_activity_tenant_created_at ON audit_activity(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_activity_tenant_trace_id ON audit_activity(tenant_id, trace_id);
CREATE INDEX IF NOT EXISTS idx_audit_activity_tenant_entity ON audit_activity(tenant_id, entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_activity_tenant_actor ON audit_activity(tenant_id, actor_type, actor_id, created_at);

CREATE TABLE IF NOT EXISTS audit_revisions (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  activity_id UUID NOT NULL,
  activity_created_at TIMESTAMPTZ NOT NULL,
  table_name TEXT NOT NULL,
  record_pk TEXT NOT NULL,
  op CHAR(1) NOT NULL CHECK (op IN ('I', 'U', 'D')),
  patch JSONB NOT NULL,
  "before" JSONB,
  "after" JSONB,
  changed_fields TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (created_at, id),
  CONSTRAINT audit_revisions_patch_is_object CHECK (jsonb_typeof(patch) = 'object'),
  CONSTRAINT audit_revisions_activity_fk
    FOREIGN KEY (activity_created_at, activity_id)
    REFERENCES audit_activity(created_at, id)
    ON DELETE CASCADE
) PARTITION BY RANGE (created_at);

CREATE INDEX IF NOT EXISTS idx_audit_revisions_tenant_created_at ON audit_revisions(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_revisions_tenant_table_pk ON audit_revisions(tenant_id, table_name, record_pk);
CREATE INDEX IF NOT EXISTS idx_audit_revisions_tenant_activity ON audit_revisions(tenant_id, activity_id);

CREATE TABLE IF NOT EXISTS interaction_session (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  channel TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_interaction_session_tenant_user_started
  ON interaction_session(tenant_id, user_id, started_at);

CREATE TABLE IF NOT EXISTS interaction_event (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES interaction_session(id) ON DELETE CASCADE,
  trace_id UUID NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'ai_employee', 'system')),
  actor_id UUID NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  metrics JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (created_at, id)
) PARTITION BY RANGE (created_at);

CREATE INDEX IF NOT EXISTS idx_interaction_event_tenant_created_at ON interaction_event(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_interaction_event_tenant_trace_id ON interaction_event(tenant_id, trace_id);
CREATE INDEX IF NOT EXISTS idx_interaction_event_tenant_session_created_at
  ON interaction_event(tenant_id, session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_interaction_event_tenant_actor_created_at
  ON interaction_event(tenant_id, actor_type, actor_id, created_at);

CREATE TABLE IF NOT EXISTS interaction_debug (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  trace_id UUID NOT NULL,
  session_id UUID NOT NULL REFERENCES interaction_session(id) ON DELETE CASCADE,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'ai_employee', 'system')),
  actor_id UUID NOT NULL,
  debug_type TEXT NOT NULL,
  debug_payload TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (created_at, id)
) PARTITION BY RANGE (created_at);

CREATE INDEX IF NOT EXISTS idx_interaction_debug_tenant_created_at ON interaction_debug(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_interaction_debug_tenant_trace_id ON interaction_debug(tenant_id, trace_id);
CREATE INDEX IF NOT EXISTS idx_interaction_debug_tenant_session_created_at
  ON interaction_debug(tenant_id, session_id, created_at);

CREATE TABLE IF NOT EXISTS telemetry_daily (
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  metric_key TEXT NOT NULL,
  metric_value NUMERIC NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, day, metric_key)
);

CREATE OR REPLACE FUNCTION create_monthly_partition(target_table TEXT, partition_month DATE)
RETURNS VOID AS $$
DECLARE
  start_ts TIMESTAMPTZ;
  end_ts TIMESTAMPTZ;
  partition_name TEXT;
BEGIN
  start_ts := date_trunc('month', partition_month)::timestamptz;
  end_ts := (date_trunc('month', partition_month) + interval '1 month')::timestamptz;
  partition_name := format('%s_y%sm%s', target_table, to_char(start_ts, 'YYYY'), to_char(start_ts, 'MM'));

  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
    partition_name,
    target_table,
    start_ts,
    end_ts
  );
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION drop_partitions_older_than(target_table TEXT, keep_days INTEGER)
RETURNS VOID AS $$
DECLARE
  part RECORD;
  year_part TEXT;
  month_part TEXT;
  partition_start DATE;
  retention_cutoff DATE;
BEGIN
  retention_cutoff := date_trunc('month', (NOW() - make_interval(days => keep_days)))::date;

  FOR part IN
    SELECT c.relname AS partition_name
    FROM pg_inherits i
    JOIN pg_class p ON p.oid = i.inhparent
    JOIN pg_class c ON c.oid = i.inhrelid
    WHERE p.relname = target_table
  LOOP
    IF part.partition_name ~ ('^' || target_table || '_y[0-9]{4}m[0-9]{2}$') THEN
      year_part := substring(part.partition_name from 'y([0-9]{4})m');
      month_part := substring(part.partition_name from 'm([0-9]{2})$');
      partition_start := make_date(year_part::int, month_part::int, 1);

      IF partition_start < retention_cutoff THEN
        EXECUTE format('DROP TABLE IF EXISTS %I', part.partition_name);
      END IF;
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  month_start DATE;
BEGIN
  FOR month_start IN
    SELECT (date_trunc('month', NOW())::date + (interval '1 month' * gs))::date
    FROM generate_series(0, 2) AS gs
  LOOP
    PERFORM create_monthly_partition('audit_activity', month_start);
    PERFORM create_monthly_partition('audit_revisions', month_start);
    PERFORM create_monthly_partition('interaction_event', month_start);
    PERFORM create_monthly_partition('interaction_debug', month_start);
  END LOOP;
END;
$$;
`

export const down = `
DROP FUNCTION IF EXISTS drop_partitions_older_than(TEXT, INTEGER);
DROP FUNCTION IF EXISTS create_monthly_partition(TEXT, DATE);

DROP TABLE IF EXISTS telemetry_daily;
DROP TABLE IF EXISTS interaction_debug CASCADE;
DROP TABLE IF EXISTS interaction_event CASCADE;
DROP TABLE IF EXISTS interaction_session CASCADE;
DROP TABLE IF EXISTS audit_revisions CASCADE;
DROP TABLE IF EXISTS audit_activity CASCADE;
`
