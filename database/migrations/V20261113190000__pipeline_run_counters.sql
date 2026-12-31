-- (counter table pattern), planner order 2026-11-13 P4: the process overview counted
-- all of public.pipeline_run (about 908k rows) every 240 s through row level security
-- (about 6.6 s per refresh, no index or rewrite helps because the cost is RLS per row).
-- This migration adds ONE small additive projection, public.pipeline_run_counter, one row per
-- (tenant, lane, status), maintained in the same transaction as every pipeline_run change by
-- statement/row triggers (they cover every writer: store, executors, SQL functions, scripts).
-- No existing row is changed or moved. Nothing is deleted.
--
-- Counts are HOT + ARCHIVE by construction: hot_count follows public.pipeline_run, archived_count
-- is moved only by public.pipeline_run_counter_adjust (the contract for the archive slice,
-- V20261113180000: DELETE from hot decrements hot_count through the trigger, the move statement
-- then calls pipeline_run_counter_adjust(.., 0, +n) in the same statement/transaction).
-- A row removed by anything else than an archive move therefore really leaves the numbers.
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, public;

-- The backfill needs to see every pipeline_run row as the table owner; FORCE ROW LEVEL SECURITY
-- is lifted for this transaction only (ACCESS EXCLUSIVE, so no writer can slip in between the
-- backfill and the triggers) and restored below, as V20261023021500 did for its seed.
ALTER TABLE public.pipeline_run NO FORCE ROW LEVEL SECURITY;

CREATE TABLE public.pipeline_run_counter (
  tenant_id uuid NOT NULL,
  lane text NOT NULL,
  status text NOT NULL,
  -- rows currently in public.pipeline_run
  hot_count bigint NOT NULL DEFAULT 0,
  -- rows moved to the archive (only pipeline_run_counter_adjust writes this column)
  archived_count bigint NOT NULL DEFAULT 0,
  -- latest time a run entered this status: coalesce(updated_at, last_finished_at,
  -- last_started_at, created_at) of that row. Monotone: it is not lowered when rows leave.
  last_activity_at timestamptz,
  -- error statuses only: time and message (first 280 characters of last_error_message, else
  -- last_error_code) of the latest run that entered this status
  last_error_at timestamptz,
  last_error_message text,
  PRIMARY KEY (tenant_id, lane, status)
);
ALTER TABLE public.pipeline_run_counter OWNER TO sara_migration_admin;
ALTER TABLE public.pipeline_run_counter ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pipeline_run_counter FROM PUBLIC, anon, authenticated, service_role, sara_app;
-- Runtime roles only READ the projection; writes happen only inside the definer functions below.
GRANT SELECT ON public.pipeline_run_counter TO sara_app, service_role;
CREATE POLICY pipeline_run_counter_tenant_read ON public.pipeline_run_counter
  FOR SELECT TO sara_app USING (public.app_can_access_tenant(tenant_id));
CREATE POLICY pipeline_run_counter_maintainer ON public.pipeline_run_counter
  FOR ALL TO sara_migration_admin USING (true) WITH CHECK (true);
ALTER TABLE public.pipeline_run_counter FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.pipeline_run_counter IS
  'Counter projection of pipeline_run per (tenant, lane, status): hot_count + archived_count; maintained by triggers on pipeline_run and by pipeline_run_counter_adjust (archive moves). Card 8.28.';

-- Internal: the one upsert every maintenance path uses. Not callable by runtime roles.
CREATE FUNCTION public.pipeline_run_counter_apply(
  p_tenant_id uuid, p_lane text, p_status text,
  p_hot_delta bigint, p_archived_delta bigint,
  p_activity timestamptz, p_error_at timestamptz, p_error_message text
) RETURNS void LANGUAGE sql AS $apply$
  INSERT INTO public.pipeline_run_counter AS c (
    tenant_id, lane, status, hot_count, archived_count,
    last_activity_at, last_error_at, last_error_message
  ) VALUES (
    p_tenant_id, p_lane, p_status, p_hot_delta, p_archived_delta,
    p_activity, p_error_at, p_error_message
  )
  ON CONFLICT (tenant_id, lane, status) DO UPDATE SET
    hot_count = c.hot_count + EXCLUDED.hot_count,
    archived_count = c.archived_count + EXCLUDED.archived_count,
    last_activity_at = greatest(c.last_activity_at, EXCLUDED.last_activity_at),
    last_error_message = CASE
      WHEN EXCLUDED.last_error_at IS NOT NULL
        AND (c.last_error_at IS NULL OR EXCLUDED.last_error_at >= c.last_error_at)
      THEN EXCLUDED.last_error_message ELSE c.last_error_message END,
    last_error_at = greatest(c.last_error_at, EXCLUDED.last_error_at)
$apply$;
ALTER FUNCTION public.pipeline_run_counter_apply(uuid, text, text, bigint, bigint, timestamptz, timestamptz, text)
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.pipeline_run_counter_apply(uuid, text, text, bigint, bigint, timestamptz, timestamptz, text)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- Contract for the archive slice (and any other bulk mover): call this in the same transaction as
-- the DELETE from public.pipeline_run / INSERT into the archive. The DELETE trigger already
-- lowered hot_count, so a move is adjust(tenant, lane, status, 0, +n); a restore from the archive
-- is adjust(.., 0, -n) after the INSERT trigger raised hot_count. The caller must be allowed to
-- access the tenant (same rule as pipeline_run itself).
CREATE FUNCTION public.pipeline_run_counter_adjust(
  p_tenant_id uuid, p_lane text, p_status text,
  p_hot_delta bigint, p_archived_delta bigint
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $adjust$
BEGIN
  IF NOT public.app_can_access_tenant(p_tenant_id) THEN
    RAISE EXCEPTION 'active tenant context does not authorize pipeline_run_counter_adjust'
      USING ERRCODE = '42501';
  END IF;
  PERFORM public.pipeline_run_counter_apply(
    p_tenant_id, p_lane, p_status, p_hot_delta, p_archived_delta, NULL, NULL, NULL);
END
$adjust$;
ALTER FUNCTION public.pipeline_run_counter_adjust(uuid, text, text, bigint, bigint)
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.pipeline_run_counter_adjust(uuid, text, text, bigint, bigint)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.pipeline_run_counter_adjust(uuid, text, text, bigint, bigint) TO sara_app;

-- Trigger functions. The pipeline_run write itself already passed row level security for the
-- invoking role, so the maintenance runs as the owner (policy pipeline_run_counter_maintainer).
CREATE FUNCTION public.pipeline_run_counter_after_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $ins$
DECLARE g record;
BEGIN
  FOR g IN
    SELECT n.tenant_id, n.lane, n.status, count(*) AS cnt,
      max(coalesce(n.updated_at, n.last_finished_at, n.last_started_at, n.created_at)) AS act,
      (array_agg(left(coalesce(n.last_error_message, n.last_error_code, ''), 280)
        ORDER BY coalesce(n.updated_at, n.last_finished_at, n.last_started_at, n.created_at) DESC))[1] AS err
    FROM new_rows n GROUP BY n.tenant_id, n.lane, n.status
  LOOP
    PERFORM public.pipeline_run_counter_apply(
      g.tenant_id, g.lane, g.status, g.cnt, 0, g.act,
      CASE WHEN g.status IN ('error', 'failed', 'dead_letter', 'permanent_error', 'blocked') THEN g.act END,
      CASE WHEN g.status IN ('error', 'failed', 'dead_letter', 'permanent_error', 'blocked') THEN g.err END);
  END LOOP;
  RETURN NULL;
END
$ins$;

CREATE FUNCTION public.pipeline_run_counter_after_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $del$
DECLARE g record;
BEGIN
  FOR g IN
    SELECT o.tenant_id, o.lane, o.status, count(*) AS cnt
    FROM old_rows o GROUP BY o.tenant_id, o.lane, o.status
  LOOP
    PERFORM public.pipeline_run_counter_apply(g.tenant_id, g.lane, g.status, -g.cnt, 0, NULL, NULL, NULL);
  END LOOP;
  RETURN NULL;
END
$del$;

-- Row level and only when the counter key changes, so updates that keep (tenant, lane, status)
-- (retries bookkeeping, metadata, history) pay nothing.
CREATE FUNCTION public.pipeline_run_counter_after_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $upd$
DECLARE
  act timestamptz := coalesce(NEW.updated_at, NEW.last_finished_at, NEW.last_started_at, NEW.created_at);
  is_error boolean := NEW.status IN ('error', 'failed', 'dead_letter', 'permanent_error', 'blocked');
BEGIN
  PERFORM public.pipeline_run_counter_apply(OLD.tenant_id, OLD.lane, OLD.status, -1, 0, NULL, NULL, NULL);
  PERFORM public.pipeline_run_counter_apply(
    NEW.tenant_id, NEW.lane, NEW.status, 1, 0, act,
    CASE WHEN is_error THEN act END,
    CASE WHEN is_error THEN left(coalesce(NEW.last_error_message, NEW.last_error_code, ''), 280) END);
  RETURN NULL;
END
$upd$;

CREATE FUNCTION public.pipeline_run_counter_after_truncate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $trunc$
BEGIN
  UPDATE public.pipeline_run_counter SET hot_count = 0 WHERE hot_count <> 0;
  RETURN NULL;
END
$trunc$;

ALTER FUNCTION public.pipeline_run_counter_after_insert() OWNER TO sara_migration_admin;
ALTER FUNCTION public.pipeline_run_counter_after_delete() OWNER TO sara_migration_admin;
ALTER FUNCTION public.pipeline_run_counter_after_update() OWNER TO sara_migration_admin;
ALTER FUNCTION public.pipeline_run_counter_after_truncate() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.pipeline_run_counter_after_insert() FROM PUBLIC, anon, authenticated, service_role, sara_app;
REVOKE ALL ON FUNCTION public.pipeline_run_counter_after_delete() FROM PUBLIC, anon, authenticated, service_role, sara_app;
REVOKE ALL ON FUNCTION public.pipeline_run_counter_after_update() FROM PUBLIC, anon, authenticated, service_role, sara_app;
REVOKE ALL ON FUNCTION public.pipeline_run_counter_after_truncate() FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- ---- backfill (idempotent: re-running rebuilds hot_count/activity/error from the table and
-- leaves archived_count alone). The table is locked ACCESS EXCLUSIVE since the ALTER above, so
-- nothing can change between this statement and the trigger creation.
-- BACKFILL-BEGIN
UPDATE public.pipeline_run_counter SET hot_count = 0 WHERE hot_count <> 0;
INSERT INTO public.pipeline_run_counter AS c (
  tenant_id, lane, status, hot_count, archived_count, last_activity_at, last_error_at, last_error_message
)
SELECT g.tenant_id, g.lane, g.status, g.cnt, 0, g.act,
  CASE WHEN g.is_error THEN g.act END,
  CASE WHEN g.is_error THEN g.err END
FROM (
  SELECT p.tenant_id, p.lane, p.status, count(*) AS cnt,
    max(coalesce(p.updated_at, p.last_finished_at, p.last_started_at, p.created_at)) AS act,
    p.status IN ('error', 'failed', 'dead_letter', 'permanent_error', 'blocked') AS is_error,
    (array_agg(left(coalesce(p.last_error_message, p.last_error_code, ''), 280)
      ORDER BY coalesce(p.updated_at, p.last_finished_at, p.last_started_at, p.created_at) DESC)
      FILTER (WHERE p.status IN ('error', 'failed', 'dead_letter', 'permanent_error', 'blocked')))[1] AS err
  FROM public.pipeline_run p
  GROUP BY p.tenant_id, p.lane, p.status
) g
ON CONFLICT (tenant_id, lane, status) DO UPDATE SET
  hot_count = EXCLUDED.hot_count,
  last_activity_at = EXCLUDED.last_activity_at,
  last_error_at = EXCLUDED.last_error_at,
  last_error_message = EXCLUDED.last_error_message;
-- BACKFILL-END

CREATE TRIGGER pipeline_run_counter_ai AFTER INSERT ON public.pipeline_run
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT
  EXECUTE FUNCTION public.pipeline_run_counter_after_insert();
CREATE TRIGGER pipeline_run_counter_ad AFTER DELETE ON public.pipeline_run
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT
  EXECUTE FUNCTION public.pipeline_run_counter_after_delete();
CREATE TRIGGER pipeline_run_counter_au AFTER UPDATE ON public.pipeline_run
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status
     OR OLD.lane IS DISTINCT FROM NEW.lane
     OR OLD.tenant_id IS DISTINCT FROM NEW.tenant_id)
  EXECUTE FUNCTION public.pipeline_run_counter_after_update();
CREATE TRIGGER pipeline_run_counter_at AFTER TRUNCATE ON public.pipeline_run
  FOR EACH STATEMENT EXECUTE FUNCTION public.pipeline_run_counter_after_truncate();

ALTER TABLE public.pipeline_run FORCE ROW LEVEL SECURITY;

-- Read-only reconciliation: groups where the hot counter differs from the live table. Invoker
-- rights, so it sees what the caller's tenant context sees; empty result = counters are exact.
CREATE FUNCTION public.pipeline_run_counter_drift()
RETURNS TABLE (tenant_id uuid, lane text, status text, counter_hot bigint, live_hot bigint)
LANGUAGE sql STABLE AS $drift$
  SELECT coalesce(l.tenant_id, c.tenant_id), coalesce(l.lane, c.lane), coalesce(l.status, c.status),
    coalesce(c.hot_count, 0), coalesce(l.n, 0)
  FROM (SELECT p.tenant_id, p.lane, p.status, count(*) AS n
        FROM public.pipeline_run p GROUP BY p.tenant_id, p.lane, p.status) l
  FULL JOIN (SELECT k.tenant_id, k.lane, k.status, k.hot_count FROM public.pipeline_run_counter k) c
    ON c.tenant_id = l.tenant_id AND c.lane = l.lane AND c.status = l.status
  WHERE coalesce(c.hot_count, 0) <> coalesce(l.n, 0)
$drift$;
ALTER FUNCTION public.pipeline_run_counter_drift() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.pipeline_run_counter_drift() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.pipeline_run_counter_drift() TO sara_app;
