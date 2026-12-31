-- The blocked-unit set reads a synchronously maintained table of blocked-reference uses.
--
-- Measured on Demo 2026-12-10 20:20 Vienna (internal notes):
-- every knowledge candidate statement evaluates atomic_unit_blocked_unit_set_v1() once per row policy
-- (six times), and each evaluation probes the uses of all 834 blocked references in five reference
-- columns again (4,331 blocks, 153 to 179 ms per statement in total).
--
-- New: atomic_unit_blocked_use_v1 holds every use of a blocked reference (deleted_at IS NOT NULL OR
-- no_ai_usage) by atomic_unit (subject, scope, value), atomic_unit_derivation_source and
-- atomic_unit_evidence. It is maintained in the writing transaction:
--   * statement triggers on the three use tables delete the rows of old uses by (use_kind, use_id) and
--     insert each new use whose reference, read after the trigger's lock, is blocked;
--   * a row trigger on object_ref inserts every use of a reference that changes from free to blocked.
--     A change back to free deletes nothing: the function reads the blocked state live.
-- Ordering between a use writer and a blocking writer of the same reference: the use triggers take a
-- shared transaction advisory lock on each affected reference, the object_ref trigger takes the
-- exclusive one before it reads the uses, so whichever commits second reads the other's committed
-- rows (READ COMMITTED takes a new snapshot per trigger statement). The card names
-- SELECT ... FOR UPDATE / FOR KEY SHARE for this; under the existing FORCE ROW LEVEL SECURITY the
-- definer owner sara_migration_admin has no UPDATE policy on object_ref or the use tables, so a row
-- lock would match no row. The advisory lock gives the same ordering without a policy or grant change.
-- A trigger running outside READ COMMITTED cannot see concurrent commits; it also writes one
-- use_kind 'recheck' row per affected reference, and the function computes those references with
-- the previous body (V20261206233252) live. A recheck row carries a fresh use_id (the card names the
-- reference id): two writers outside READ COMMITTED recording the same reference would otherwise
-- collide on the key, and that collision is a serialization failure for the second writer.
--
-- atomic_unit_blocked_unit_set_v1() keeps its signature, STABLE SECURITY DEFINER, search_path,
-- ROWS 100, owner and EXECUTE grants; it only gains SET enable_indexscan = on, as does
-- atomic_unit_blocked_object_ref_set_v1() (index-only read of the blocked references). No RLS policy,
-- no grant of an existing table and no NoAI rule changes. The new table has RLS enabled, no policy
-- and no privilege for any application role.
--
-- Rollback: a follow-up migration restores the body of V20261206233252 without SET, resets
-- enable_indexscan on atomic_unit_blocked_object_ref_set_v1(), then drops the triggers, the trigger
-- functions and the table.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE TABLE public.atomic_unit_blocked_use_v1 (
  tenant_id uuid NOT NULL,
  object_ref_id uuid NOT NULL,
  workspace_key uuid,
  unit_id uuid,
  use_kind text NOT NULL,
  use_id uuid NOT NULL,
  CONSTRAINT atomic_unit_blocked_use_v1_pkey PRIMARY KEY (use_kind, use_id, object_ref_id),
  CONSTRAINT atomic_unit_blocked_use_v1_kind_check
    CHECK (use_kind IN ('subject', 'scope', 'value', 'derivation', 'evidence', 'recheck')),
  CONSTRAINT atomic_unit_blocked_use_v1_unit_check CHECK (CASE WHEN use_kind = 'recheck'
    THEN workspace_key IS NULL AND unit_id IS NULL
    ELSE workspace_key IS NOT NULL AND unit_id IS NOT NULL END)
);
CREATE INDEX idx_atomic_unit_blocked_use_v1_ref
  ON public.atomic_unit_blocked_use_v1 (tenant_id, object_ref_id) INCLUDE (workspace_key, unit_id);
ALTER TABLE public.atomic_unit_blocked_use_v1 OWNER TO sara_migration_admin;
ALTER TABLE public.atomic_unit_blocked_use_v1 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.atomic_unit_blocked_use_v1
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- Applies one statement's old and new uses. Called only by the three use-table triggers below.
CREATE FUNCTION public.atomic_unit_blocked_use_apply_v1(
  p_old public.atomic_unit_blocked_use_v1[],
  p_new public.atomic_unit_blocked_use_v1[]
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $apply$
BEGIN
  -- Fixed order; shared, so use writers never wait for each other.
  PERFORM pg_advisory_xact_lock_shared(1103, lock_key)
  FROM (
    SELECT DISTINCT hashtext(used.object_ref_id::text) AS lock_key
    FROM (SELECT object_ref_id FROM unnest(p_old) UNION ALL SELECT object_ref_id FROM unnest(p_new)) used
    ORDER BY 1
  ) keys;

  DELETE FROM public.atomic_unit_blocked_use_v1 stored
  USING (SELECT DISTINCT old_use.use_kind, old_use.use_id FROM unnest(p_old) old_use) gone
  WHERE stored.use_kind = gone.use_kind AND stored.use_id = gone.use_id;

  -- A new statement, so READ COMMITTED reads references as committed after the lock above.
  -- Inside a trigger the definer reads object_ref through memory_firewall_definer_object_ref_select.
  INSERT INTO public.atomic_unit_blocked_use_v1 (tenant_id, object_ref_id, workspace_key, unit_id, use_kind, use_id)
  SELECT new_use.tenant_id, new_use.object_ref_id, new_use.workspace_key, new_use.unit_id, new_use.use_kind, new_use.use_id
  FROM unnest(p_new) new_use
  JOIN public.object_ref ref ON ref.tenant_id = new_use.tenant_id AND ref.id = new_use.object_ref_id
  WHERE ref.deleted_at IS NOT NULL OR ref.no_ai_usage
  ON CONFLICT DO NOTHING;

  IF current_setting('transaction_isolation') <> 'read committed' THEN
    -- A fresh use_id: a key conflict with an invisible concurrent recheck row would be a
    -- serialization failure for this writer.
    INSERT INTO public.atomic_unit_blocked_use_v1 (tenant_id, object_ref_id, workspace_key, unit_id, use_kind, use_id)
    SELECT used.tenant_id, used.object_ref_id, NULL::uuid, NULL::uuid, 'recheck', gen_random_uuid()
    FROM (SELECT tenant_id, object_ref_id FROM unnest(p_old) UNION SELECT tenant_id, object_ref_id FROM unnest(p_new)) used;
  END IF;
END;
$apply$;
ALTER FUNCTION public.atomic_unit_blocked_use_apply_v1(public.atomic_unit_blocked_use_v1[], public.atomic_unit_blocked_use_v1[])
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_blocked_use_apply_v1(public.atomic_unit_blocked_use_v1[], public.atomic_unit_blocked_use_v1[])
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.atomic_unit_blocked_use_unit_sync_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $sync$
DECLARE
  old_uses public.atomic_unit_blocked_use_v1[] := ARRAY[]::public.atomic_unit_blocked_use_v1[];
  new_uses public.atomic_unit_blocked_use_v1[] := ARRAY[]::public.atomic_unit_blocked_use_v1[];
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    SELECT coalesce(array_agg(ROW(u.tenant_id, used.ref, u.workspace_key, u.id, used.kind, u.id)::public.atomic_unit_blocked_use_v1), old_uses)
    INTO old_uses
    FROM old_rows u CROSS JOIN LATERAL (VALUES ('subject', u.subject_object_ref_id),
      ('scope', u.primary_scope_object_ref_id), ('value', u.value_object_ref_id)) used(kind, ref)
    WHERE used.ref IS NOT NULL;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT coalesce(array_agg(ROW(u.tenant_id, used.ref, u.workspace_key, u.id, used.kind, u.id)::public.atomic_unit_blocked_use_v1), new_uses)
    INTO new_uses
    FROM new_rows u CROSS JOIN LATERAL (VALUES ('subject', u.subject_object_ref_id),
      ('scope', u.primary_scope_object_ref_id), ('value', u.value_object_ref_id)) used(kind, ref)
    WHERE used.ref IS NOT NULL;
  END IF;
  PERFORM public.atomic_unit_blocked_use_apply_v1(old_uses, new_uses);
  RETURN NULL;
END;
$sync$;

CREATE FUNCTION public.atomic_unit_blocked_use_derivation_sync_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $sync$
DECLARE
  old_uses public.atomic_unit_blocked_use_v1[] := ARRAY[]::public.atomic_unit_blocked_use_v1[];
  new_uses public.atomic_unit_blocked_use_v1[] := ARRAY[]::public.atomic_unit_blocked_use_v1[];
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    SELECT coalesce(array_agg(ROW(s.tenant_id, s.source_object_ref_id, s.workspace_key, s.unit_id, 'derivation', s.id)::public.atomic_unit_blocked_use_v1), old_uses)
    INTO old_uses FROM old_rows s;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT coalesce(array_agg(ROW(s.tenant_id, s.source_object_ref_id, s.workspace_key, s.unit_id, 'derivation', s.id)::public.atomic_unit_blocked_use_v1), new_uses)
    INTO new_uses FROM new_rows s;
  END IF;
  PERFORM public.atomic_unit_blocked_use_apply_v1(old_uses, new_uses);
  RETURN NULL;
END;
$sync$;

CREATE FUNCTION public.atomic_unit_blocked_use_evidence_sync_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $sync$
DECLARE
  old_uses public.atomic_unit_blocked_use_v1[] := ARRAY[]::public.atomic_unit_blocked_use_v1[];
  new_uses public.atomic_unit_blocked_use_v1[] := ARRAY[]::public.atomic_unit_blocked_use_v1[];
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    SELECT coalesce(array_agg(ROW(e.tenant_id, e.evidence_object_ref_id, e.workspace_key, e.unit_id, 'evidence', e.id)::public.atomic_unit_blocked_use_v1), old_uses)
    INTO old_uses FROM old_rows e;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT coalesce(array_agg(ROW(e.tenant_id, e.evidence_object_ref_id, e.workspace_key, e.unit_id, 'evidence', e.id)::public.atomic_unit_blocked_use_v1), new_uses)
    INTO new_uses FROM new_rows e;
  END IF;
  PERFORM public.atomic_unit_blocked_use_apply_v1(old_uses, new_uses);
  RETURN NULL;
END;
$sync$;

-- A reference changes from free to blocked: record all its current uses.
CREATE FUNCTION public.atomic_unit_blocked_use_ref_blocked_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $blocked$
DECLARE
  previous_tenant text;
BEGIN
  -- Exclusive against the shared lock of the use triggers: wait for running use writers of this
  -- reference, then read their committed uses in the statements below.
  PERFORM pg_advisory_xact_lock(1103, hashtext(NEW.id::text));
  -- The trigger row owns tenant scope (the definer's own select policies are tenant policies);
  -- restore the caller's setting afterwards, as atomic_unit_quote_lifecycle_clear_v1 does.
  previous_tenant := current_setting('app.tenant_id', true);
  PERFORM set_config('app.tenant_id', NEW.tenant_id::text, true);
  INSERT INTO public.atomic_unit_blocked_use_v1 (tenant_id, object_ref_id, workspace_key, unit_id, use_kind, use_id)
  SELECT u.tenant_id, NEW.id, u.workspace_key, u.id, 'subject', u.id FROM public.atomic_unit u
    WHERE u.tenant_id = NEW.tenant_id AND u.subject_object_ref_id = NEW.id
  UNION ALL
  SELECT u.tenant_id, NEW.id, u.workspace_key, u.id, 'scope', u.id FROM public.atomic_unit u
    WHERE u.tenant_id = NEW.tenant_id AND u.primary_scope_object_ref_id = NEW.id
  UNION ALL
  SELECT u.tenant_id, NEW.id, u.workspace_key, u.id, 'value', u.id FROM public.atomic_unit u
    WHERE u.tenant_id = NEW.tenant_id AND u.value_object_ref_id = NEW.id
  UNION ALL
  SELECT s.tenant_id, NEW.id, s.workspace_key, s.unit_id, 'derivation', s.id FROM public.atomic_unit_derivation_source s
    WHERE s.tenant_id = NEW.tenant_id AND s.source_object_ref_id = NEW.id
  UNION ALL
  SELECT e.tenant_id, NEW.id, e.workspace_key, e.unit_id, 'evidence', e.id FROM public.atomic_unit_evidence e
    WHERE e.tenant_id = NEW.tenant_id AND e.evidence_object_ref_id = NEW.id
  ON CONFLICT DO NOTHING;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    INSERT INTO public.atomic_unit_blocked_use_v1 (tenant_id, object_ref_id, workspace_key, unit_id, use_kind, use_id)
    VALUES (NEW.tenant_id, NEW.id, NULL, NULL, 'recheck', gen_random_uuid());
  END IF;
  PERFORM set_config('app.tenant_id', COALESCE(previous_tenant, ''), true);
  RETURN NULL;
END;
$blocked$;

ALTER FUNCTION public.atomic_unit_blocked_use_unit_sync_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.atomic_unit_blocked_use_derivation_sync_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.atomic_unit_blocked_use_evidence_sync_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.atomic_unit_blocked_use_ref_blocked_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_blocked_use_unit_sync_v1(), public.atomic_unit_blocked_use_derivation_sync_v1(),
  public.atomic_unit_blocked_use_evidence_sync_v1(), public.atomic_unit_blocked_use_ref_blocked_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- Triggers first, then the backfill, in one transaction: no use or block can slip between them.
CREATE TRIGGER atomic_unit_blocked_use_insert_v1 AFTER INSERT ON public.atomic_unit
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_blocked_use_unit_sync_v1();
CREATE TRIGGER atomic_unit_blocked_use_update_v1 AFTER UPDATE ON public.atomic_unit
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_blocked_use_unit_sync_v1();
CREATE TRIGGER atomic_unit_blocked_use_delete_v1 AFTER DELETE ON public.atomic_unit
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_blocked_use_unit_sync_v1();
CREATE TRIGGER atomic_unit_blocked_use_insert_v1 AFTER INSERT ON public.atomic_unit_derivation_source
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_blocked_use_derivation_sync_v1();
CREATE TRIGGER atomic_unit_blocked_use_update_v1 AFTER UPDATE ON public.atomic_unit_derivation_source
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_blocked_use_derivation_sync_v1();
CREATE TRIGGER atomic_unit_blocked_use_delete_v1 AFTER DELETE ON public.atomic_unit_derivation_source
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_blocked_use_derivation_sync_v1();
CREATE TRIGGER atomic_unit_blocked_use_insert_v1 AFTER INSERT ON public.atomic_unit_evidence
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_blocked_use_evidence_sync_v1();
CREATE TRIGGER atomic_unit_blocked_use_update_v1 AFTER UPDATE ON public.atomic_unit_evidence
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_blocked_use_evidence_sync_v1();
CREATE TRIGGER atomic_unit_blocked_use_delete_v1 AFTER DELETE ON public.atomic_unit_evidence
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.atomic_unit_blocked_use_evidence_sync_v1();
CREATE TRIGGER atomic_unit_blocked_use_ref_blocked_v1 AFTER UPDATE OF deleted_at, no_ai_usage ON public.object_ref
  FOR EACH ROW
  WHEN (OLD.deleted_at IS NULL AND NOT OLD.no_ai_usage AND (NEW.deleted_at IS NOT NULL OR NEW.no_ai_usage))
  EXECUTE FUNCTION public.atomic_unit_blocked_use_ref_blocked_v1();

-- Backfill all tenants with the existing BYPASSRLS definer role. The column and insert privileges are
-- revoked again in this transaction (pattern of V20261208090000). sara_rls_definer already holds
-- SELECT on object_ref (tenant_id, deleted_at, no_ai_usage); only id is added and removed here.
GRANT SELECT (id) ON public.object_ref TO sara_rls_definer;
GRANT SELECT (tenant_id, workspace_key, id, subject_object_ref_id, primary_scope_object_ref_id, value_object_ref_id)
  ON public.atomic_unit TO sara_rls_definer;
GRANT SELECT (tenant_id, workspace_key, id, unit_id, source_object_ref_id) ON public.atomic_unit_derivation_source TO sara_rls_definer;
GRANT SELECT (tenant_id, workspace_key, id, unit_id, evidence_object_ref_id) ON public.atomic_unit_evidence TO sara_rls_definer;
GRANT INSERT ON public.atomic_unit_blocked_use_v1 TO sara_rls_definer;
SET LOCAL ROLE sara_rls_definer;

INSERT INTO public.atomic_unit_blocked_use_v1 (tenant_id, object_ref_id, workspace_key, unit_id, use_kind, use_id)
WITH blocked AS MATERIALIZED (
  SELECT r.tenant_id, r.id FROM public.object_ref r WHERE r.deleted_at IS NOT NULL OR r.no_ai_usage
)
SELECT u.tenant_id, b.id, u.workspace_key, u.id, 'subject', u.id
  FROM blocked b JOIN public.atomic_unit u ON u.tenant_id = b.tenant_id AND u.subject_object_ref_id = b.id
UNION ALL
SELECT u.tenant_id, b.id, u.workspace_key, u.id, 'scope', u.id
  FROM blocked b JOIN public.atomic_unit u ON u.tenant_id = b.tenant_id AND u.primary_scope_object_ref_id = b.id
UNION ALL
SELECT u.tenant_id, b.id, u.workspace_key, u.id, 'value', u.id
  FROM blocked b JOIN public.atomic_unit u ON u.tenant_id = b.tenant_id AND u.value_object_ref_id = b.id
UNION ALL
SELECT s.tenant_id, b.id, s.workspace_key, s.unit_id, 'derivation', s.id
  FROM blocked b JOIN public.atomic_unit_derivation_source s ON s.tenant_id = b.tenant_id AND s.source_object_ref_id = b.id
UNION ALL
SELECT e.tenant_id, b.id, e.workspace_key, e.unit_id, 'evidence', e.id
  FROM blocked b JOIN public.atomic_unit_evidence e ON e.tenant_id = b.tenant_id AND e.evidence_object_ref_id = b.id
ON CONFLICT DO NOTHING;

SET LOCAL ROLE sara_migration_admin;
REVOKE INSERT ON public.atomic_unit_blocked_use_v1 FROM sara_rls_definer;
REVOKE SELECT (tenant_id, workspace_key, id, unit_id, evidence_object_ref_id) ON public.atomic_unit_evidence FROM sara_rls_definer;
REVOKE SELECT (tenant_id, workspace_key, id, unit_id, source_object_ref_id) ON public.atomic_unit_derivation_source FROM sara_rls_definer;
REVOKE SELECT (tenant_id, workspace_key, id, subject_object_ref_id, primary_scope_object_ref_id, value_object_ref_id)
  ON public.atomic_unit FROM sara_rls_definer;
REVOKE SELECT (id) ON public.object_ref FROM sara_rls_definer;
ANALYZE public.atomic_unit_blocked_use_v1;

-- Same signature, volatility, security, search_path, ROWS, owner and EXECUTE; new body and one SET.
CREATE OR REPLACE FUNCTION public.atomic_unit_blocked_unit_set_v1()
 RETURNS TABLE (tenant_id uuid, workspace_key uuid, unit_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
 SET enable_indexscan TO 'on'
 ROWS 100
AS $atomic_unit_blocked_unit_set_v1$
  WITH blocked_refs AS MATERIALIZED (
    SELECT r.id
    FROM public.object_ref r
    WHERE r.tenant_id = public.app_current_tenant_id()
      AND (r.deleted_at IS NOT NULL OR r.no_ai_usage)
  ), recheck_refs AS MATERIALIZED (
    SELECT b.id
    FROM blocked_refs b
    WHERE b.id IN (
      SELECT x.object_ref_id FROM public.atomic_unit_blocked_use_v1 x
      WHERE x.tenant_id = public.app_current_tenant_id() AND x.use_kind = 'recheck'
    )
  )
  SELECT x.tenant_id, x.workspace_key, x.unit_id
  FROM public.atomic_unit_blocked_use_v1 x
  WHERE x.tenant_id = public.app_current_tenant_id()
    AND x.use_kind <> 'recheck'
    AND x.object_ref_id = ANY(ARRAY(SELECT id FROM blocked_refs EXCEPT SELECT id FROM recheck_refs))
  UNION
  -- The body of V20261206233252, only for blocked references written outside READ COMMITTED.
  SELECT u.tenant_id, u.workspace_key, u.id
  FROM public.atomic_unit u
  WHERE EXISTS (SELECT 1 FROM recheck_refs)
    AND u.tenant_id = public.app_current_tenant_id()
    AND (
      u.subject_object_ref_id = ANY(ARRAY(SELECT id FROM recheck_refs))
      OR u.primary_scope_object_ref_id = ANY(ARRAY(SELECT id FROM recheck_refs))
      OR u.value_object_ref_id = ANY(ARRAY(SELECT id FROM recheck_refs))
    )
  UNION
  SELECT s.tenant_id, s.workspace_key, s.unit_id
  FROM public.atomic_unit_derivation_source s
  WHERE EXISTS (SELECT 1 FROM recheck_refs)
    AND s.tenant_id = public.app_current_tenant_id()
    AND s.source_object_ref_id = ANY(ARRAY(SELECT id FROM recheck_refs))
  UNION
  SELECT e.tenant_id, e.workspace_key, e.unit_id
  FROM public.atomic_unit_evidence e
  WHERE EXISTS (SELECT 1 FROM recheck_refs)
    AND e.tenant_id = public.app_current_tenant_id()
    AND e.evidence_object_ref_id = ANY(ARRAY(SELECT id FROM recheck_refs))
$atomic_unit_blocked_unit_set_v1$;

ALTER FUNCTION public.atomic_unit_blocked_object_ref_set_v1() SET enable_indexscan TO 'on';
