-- Provision the same UTF-8 secret as SARA_TENANT_CONTEXT_PROOF_KEY
-- in every Core/worker process before inserting the singleton (secret) row.
-- On upgrades the owner runs the marked owner block first (see below).
SET LOCAL search_path = public, pg_catalog;

-- RFC 2104: normalize the key and precompute the two SHA-256 pads on write.
CREATE FUNCTION public.tenant_context_pad(secret text, mask integer) RETURNS bytea
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $pad$
DECLARE
  k bytea := convert_to(secret, 'UTF8');
BEGIN
  IF length(k) > 64 THEN k := sha256(k); END IF;
  k := k || decode(repeat('00', 64 - length(k)), 'hex');
  FOR i IN 0..63 LOOP
    k := set_byte(k, i, get_byte(k, i) # mask);
  END LOOP;
  RETURN k;
END
$pad$;
REVOKE ALL ON FUNCTION public.tenant_context_pad(text, integer)
  FROM PUBLIC, sara_app, authenticated, anon, service_role;

CREATE TABLE public.tenant_context_proof_key (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  secret text NOT NULL CHECK (secret <> ''),
  ipad bytea GENERATED ALWAYS AS (public.tenant_context_pad(secret, 54)) STORED,
  opad bytea GENERATED ALWAYS AS (public.tenant_context_pad(secret, 92)) STORED
);
REVOKE ALL ON TABLE public.tenant_context_proof_key FROM PUBLIC, sara_app, authenticated, anon, service_role;
ALTER TABLE public.tenant_context_proof_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_context_proof_key FORCE ROW LEVEL SECURITY;
CREATE POLICY key_owner ON public.tenant_context_proof_key TO sara_migration_admin USING (true) WITH CHECK (true);

-- Only trigger definers and the verifier can compute a proof. NULL means
-- provisioning has not happened yet, including on fresh V1 installations.
CREATE FUNCTION public.issue_tenant_context_proof(
  bucket text DEFAULT floor(extract(epoch FROM statement_timestamp()) / 600)::bigint::text
) RETURNS text LANGUAGE sql STABLE PARALLEL SAFE SET search_path = pg_catalog AS $issue$
  SELECT bucket || '.' || encode(sha256(opad || sha256(ipad || convert_to(
    'v1|' || bucket || '|' || coalesce(current_setting('app.tenant_id', true), '') ||
    '|' || coalesce(current_setting('app.user_id', true), '') ||
    '|' || coalesce(current_setting('app.tenant_role', true), ''), 'UTF8'))), 'hex')
  FROM public.tenant_context_proof_key
$issue$;
REVOKE ALL ON FUNCTION public.issue_tenant_context_proof(text)
  FROM PUBLIC, sara_app, authenticated, anon, service_role;

CREATE OR REPLACE FUNCTION public.app_current_tenant_id() RETURNS uuid
LANGUAGE plpgsql STABLE PARALLEL SAFE SECURITY DEFINER SET search_path = pg_catalog AS $verify$
DECLARE
  tenant text := nullif(current_setting('app.tenant_id', true), '');
  proof text := current_setting('app.tenant_proof', true);
  bucket text := coalesce(split_part(proof, '.', 1), '');
  current_bucket bigint := floor(extract(epoch FROM statement_timestamp()) / 600);
  expected text;
BEGIN
  IF tenant IS NULL THEN RETURN NULL; END IF;
  expected := public.issue_tenant_context_proof(bucket);
  IF expected IS NULL THEN RETURN tenant::uuid; END IF;
  -- Same clock tolerance as the measured S6 protocol. Never parse caller input as a number.
  IF bucket IN (current_bucket::text, (current_bucket - 1)::text, (current_bucket + 1)::text)
     AND proof = expected THEN RETURN tenant::uuid; END IF;
  RETURN NULL;
END
$verify$;

-- BEGIN OWNER BLOCK. On an existing cluster run just this DO as supabase_admin
-- in a transaction before Flyway. On fresh V1 the session already has that role.
-- The two postgres-owned lookups and promotion-link policies cannot be replaced
-- by the migration executor. No ownership changes or grants are needed.
DO $scope$
DECLARE
  f record;
  p record;
  expr text;
  rewritten text;
  ddl text;
  col integer;
  can_switch boolean := (SELECT rolsuper FROM pg_roles WHERE rolname = session_user);
  owner_only boolean := current_user = 'supabase_admin';
  raw constant text := $s$NULLIF(current_setting('app.tenant_id', true), '')::UUID$s$;
BEGIN
  SET LOCAL search_path = public, pg_catalog;
  FOR f IN
    SELECT oid, proowner::regrole::text AS owner_name, pg_get_functiondef(oid) AS body
    FROM pg_proc WHERE pronamespace = 'public'::regnamespace
      AND proname IN ('sara_email_sparse_candidate_lookup', 'sara_email_sparse_candidate_page_lookup',
                      'sara_email_sparse_candidate_page_tsquery', 'sara_asset_document_parent_candidate_page_lookup')
  LOOP
    IF owner_only AND f.owner_name <> 'postgres' THEN CONTINUE; END IF;
    IF strpos(f.body, raw) = 0 THEN
      IF strpos(f.body, 'v_context_tenant := public.app_current_tenant_id();') = 0 THEN
        RAISE EXCEPTION 'Unexpected tenant guard in %', f.oid::regprocedure;
      END IF;
      CONTINUE;
    END IF;
    IF f.owner_name = 'postgres' AND NOT can_switch THEN
      RAISE EXCEPTION 'Run the 21.71 S13 owner block before Flyway';
    END IF;
    IF f.owner_name = 'postgres' AND NOT owner_only THEN
      SET LOCAL ROLE supabase_admin;
    ELSIF f.owner_name = 'sara_rls_definer' THEN
      SET LOCAL ROLE sara_rls_definer;
    END IF;
    EXECUTE replace(f.body, raw, 'public.app_current_tenant_id()');
    IF NOT owner_only THEN SET LOCAL ROLE sara_migration_admin; END IF;
  END LOOP;

  -- Reparse only the two predicate shapes measured in S6. ALTER POLICY retains
  -- command, permissiveness, roles and omitted clauses. Unique subquery aliases
  -- distinguish our InitPlans from earlier ones for a lossless rollback.
  FOR p IN
    SELECT tablename, policyname, qual, with_check, tableowner
    FROM pg_policies JOIN pg_tables USING (schemaname, tablename)
    WHERE schemaname = 'public' AND roles && ARRAY['sara_app','public']::name[]
      AND (NOT owner_only OR tableowner = 'supabase_admin')
    ORDER BY tablename, policyname
  LOOP
    ddl := '';
    FOR col IN 1..2 LOOP
      expr := CASE col WHEN 1 THEN p.qual ELSE p.with_check END;
      IF expr IS NULL THEN CONTINUE; END IF;
      rewritten := replace(expr, '( SELECT app_current_tenant_id() AS app_current_tenant_id)', '@existing@');
      rewritten := replace(rewritten, 'app_current_tenant_id()', '(SELECT public.app_current_tenant_id() AS proof_tenant)');
      -- Inline app_can_access_tenant(target) verbatim, keeping the NULL guard
      -- and platform branch outside the uncorrelated tenant lookup.
      rewritten := replace(rewritten, 'app_can_access_tenant(tenant_id)',
        '(tenant_id IS NOT NULL AND (public.app_is_platform_admin() OR (SELECT public.app_current_tenant_id() AS proof_access) = tenant_id))');
      rewritten := replace(rewritten, '@existing@', '( SELECT app_current_tenant_id() AS app_current_tenant_id)');
      IF rewritten <> expr AND strpos(expr, ' AS proof_') = 0 THEN
        ddl := ddl || CASE col WHEN 1 THEN ' USING (' ELSE ' WITH CHECK (' END || rewritten || ')';
      END IF;
    END LOOP;
    IF ddl = '' THEN CONTINUE; END IF;
    IF p.tableowner = 'supabase_admin' AND NOT owner_only THEN
      IF NOT can_switch THEN RAISE EXCEPTION 'Run the 21.71 S13 owner block before Flyway'; END IF;
      SET LOCAL ROLE supabase_admin;
    END IF;
    EXECUTE format('ALTER POLICY %I ON public.%I%s', p.policyname, p.tablename, ddl);
    IF p.tableowner = 'supabase_admin' AND NOT owner_only THEN SET LOCAL ROLE sara_migration_admin; END IF;
  END LOOP;
END
$scope$;
-- END OWNER BLOCK

-- Pair each trigger's existing tenant save/restore with its proof. On an
-- exception PostgreSQL rolls back both local settings with the failed statement.
DO $triggers$
DECLARE
  f record;
  body text;
BEGIN
  FOR f IN SELECT oid, pg_get_functiondef(oid) AS original FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND proname IN (
      'atomic_unit_blocked_use_ref_blocked_v1', 'atomic_unit_quote_lifecycle_clear_v1',
      'test_object_marker_dirty_v1')
  LOOP
    body := replace(f.original, 'DECLARE', $s$DECLARE
  previous_proof text := current_setting('app.tenant_proof', true);$s$);
    body := replace(body, $s$PERFORM set_config('app.tenant_id', COALESCE(previous_tenant, ''), true);$s$,
      $s$PERFORM set_config('app.tenant_id', COALESCE(previous_tenant, ''), true);
  PERFORM set_config('app.tenant_proof', coalesce(previous_proof, ''), true);$s$);
    body := replace(body, $s$PERFORM set_config('app.tenant_id',coalesce(previous_tenant,''),true);$s$,
      $s$PERFORM set_config('app.tenant_id',coalesce(previous_tenant,''),true);
  PERFORM set_config('app.tenant_proof', coalesce(previous_proof, ''), true);$s$);
    body := replace(body, $s$PERFORM set_config('app.tenant_id', NEW.tenant_id::text, true);$s$,
      $s$PERFORM set_config('app.tenant_id', NEW.tenant_id::text, true);
  PERFORM set_config('app.tenant_proof', coalesce(public.issue_tenant_context_proof(), ''), true);$s$);
    body := replace(body, $s$PERFORM set_config('app.tenant_id',target_tenant::text,true);$s$,
      $s$PERFORM set_config('app.tenant_id',target_tenant::text,true);
    PERFORM set_config('app.tenant_proof', coalesce(public.issue_tenant_context_proof(), ''), true);$s$);
    IF strpos(body, 'issue_tenant_context_proof()') = 0 OR strpos(body, 'coalesce(previous_proof,') = 0 THEN
      RAISE EXCEPTION 'Missing trigger signing site in %', f.oid::regprocedure;
    END IF;
    EXECUTE body;
  END LOOP;
END
$triggers$;

-- contact_overview_projection_user_profile_change_v1 MUST stay SECURITY
-- INVOKER: its membership cursor is filtered by the caller's user_roles RLS.
-- Sign inside the existing trigger-only definer it calls, after the cursor
-- selected the membership and switched tenant. Never return the proof.
DO $profile$
DECLARE
  original text := pg_get_functiondef('public.contact_overview_projection_invalidate_v1(uuid,uuid,uuid,boolean)'::regprocedure);
  body text;
BEGIN
  body := replace(original, '  guard_name text;', $s$  previous_proof text := current_setting('app.tenant_proof', true);
  guard_name text;$s$);
  body := replace(body, '  IF p_tenant_id IS NULL', $s$  IF pg_trigger_depth() > 0 AND p_principal_id IS NOT NULL AND p_contact_id IS NULL
     AND p_tenant_id::text = current_setting('app.tenant_id', true)
     AND public.app_current_tenant_id() IS DISTINCT FROM p_tenant_id THEN
    PERFORM set_config('app.tenant_proof', coalesce(public.issue_tenant_context_proof(), ''), true);
  END IF;
  IF p_tenant_id IS NULL$s$);
  body := replace(body, 'THEN RETURN 0; END IF;', $s$THEN
    PERFORM set_config('app.tenant_proof', coalesce(previous_proof, ''), true);
    RETURN 0;
  END IF;$s$);
  body := replace(body, '  RETURN changed;', $s$  PERFORM set_config('app.tenant_proof', coalesce(previous_proof, ''), true);
  RETURN changed;$s$);
  EXECUTE body;
END
$profile$;
