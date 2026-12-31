-- Migration version assigned by the Dev Master: V20260928140000 (migration train 12)
--
-- PLAT-101..104 S2 / M9: the per-installation plugin migration ledger. Design:
-- docs/progress/plugin-system/plat-101-104-installation-storage-design-2026-09-28.md, decision D-B
-- ("fixed plane M9, not inside plugin_i_*"): the ledger lives in the fixed control plane where only
-- the installation service (as sara_app) and migration authority reach it, never in the dynamic
-- installation schema that a plugin's own SQL can affect.
--
-- One row records that one declared plugin migration (manifest storage.migrations[] entry: key,
-- sha256, destructive) was applied to one installation, under which release and plugin version.
-- The installation planner (packages/plugin-contracts/src/installation-plan.ts) reads these rows as
-- its AppliedMigration input: a key applied with a different digest, or applied but no longer
-- declared, refuses the plan. That only holds if a recorded row can never be rewritten, so:
--
--   * sara_app gets SELECT and INSERT only. There is no UPDATE or DELETE grant, and a BEFORE UPDATE
--     OR DELETE trigger (the existing public.plugin_reject_record_mutation) refuses both for every
--     role that is subject to triggers, including the table owner.
--   * UNIQUE (installation_id, migration_key) and UNIQUE (installation_id, ordinal): a key is
--     applied at most once per installation, and the apply order has no duplicate position.
--   * The recorded plugin_version_id must be the version of the recorded release. plugin_release
--     exposes no key that includes plugin_version_id, and adding one would alter an existing
--     relation, so a BEFORE INSERT guard checks it instead of a composite foreign key.
--
-- Mirrors W1-B (V20260924230000__plugin_platform_w1b_control_plane.sql) and PLAT-106
-- (V20260925010000__plugin_grants_epoch_settings.sql): a public.plugin_* relation owned by
-- sara_migration_admin, ENABLE + FORCE RLS, direct tenant predicates without a platform-admin or
-- app_can_access_tenant bypass, deny-first ACLs followed by explicit sara_app grants, and
-- ON DELETE RESTRICT foreign keys. applied_by_actor_id is text, like every W1-B actor column
-- (created_by_actor_id, activated_by_actor_id), so the writer records the same actor identity it
-- records on the release.
--
-- Additive only: one new table, its indexes, one new guard function, and two triggers on the new
-- table. No existing relation, column, constraint, grant, policy or function is changed.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $plugin_installation_migration_preflight$
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'plugin installation migration ledger must run as sara_migration_admin, observed %',
      current_user
      USING ERRCODE = '42501';
  END IF;

  IF to_regclass('public.plugin_installation') IS NULL
    OR to_regclass('public.plugin_release') IS NULL
    OR to_regclass('public.plugin_version') IS NULL
    OR to_regprocedure('public.app_current_tenant_id()') IS NULL
    OR to_regprocedure('public.plugin_reject_record_mutation()') IS NULL
  THEN
    RAISE EXCEPTION
      'plugin installation migration ledger requires the W1-B control plane and PLAT-106'
      USING ERRCODE = '42P01';
  END IF;
END
$plugin_installation_migration_preflight$;

CREATE TABLE public.plugin_installation_migration (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  release_id uuid NOT NULL,
  plugin_version_id uuid NOT NULL,
  migration_key text NOT NULL,
  ordinal integer NOT NULL,
  sha256 text NOT NULL,
  destructive boolean NOT NULL DEFAULT false,
  applied_by_actor_id text,
  applied_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plugin_installation_migration_installation_fkey
    FOREIGN KEY (tenant_id, installation_id)
    REFERENCES public.plugin_installation(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT plugin_installation_migration_release_fkey
    FOREIGN KEY (tenant_id, installation_id, release_id)
    REFERENCES public.plugin_release(tenant_id, installation_id, id) ON DELETE RESTRICT,
  CONSTRAINT plugin_installation_migration_version_fkey
    FOREIGN KEY (plugin_version_id)
    REFERENCES public.plugin_version(id) ON DELETE RESTRICT,
  CONSTRAINT plugin_installation_migration_key_key UNIQUE (installation_id, migration_key),
  CONSTRAINT plugin_installation_migration_ordinal_key UNIQUE (installation_id, ordinal),
  CONSTRAINT plugin_installation_migration_key_check
    CHECK (migration_key ~ '^[a-z0-9_-]+$' AND char_length(migration_key) <= 160),
  CONSTRAINT plugin_installation_migration_ordinal_check CHECK (ordinal >= 1),
  CONSTRAINT plugin_installation_migration_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT plugin_installation_migration_actor_check
    CHECK (applied_by_actor_id IS NULL OR char_length(applied_by_actor_id) BETWEEN 1 AND 200)
);

ALTER TABLE public.plugin_installation_migration OWNER TO sara_migration_admin;

CREATE INDEX plugin_installation_migration_release_idx
  ON public.plugin_installation_migration (tenant_id, installation_id, release_id);
CREATE INDEX plugin_installation_migration_version_idx
  ON public.plugin_installation_migration (plugin_version_id);

ALTER TABLE public.plugin_installation_migration ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_installation_migration FORCE ROW LEVEL SECURITY;

-- Deny first. Table-level revokes remove column grants too, so every positive grant follows them.
REVOKE ALL ON TABLE public.plugin_installation_migration
FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;

-- Append-only ledger: deliberately no UPDATE or DELETE privilege.
GRANT SELECT, INSERT ON TABLE public.plugin_installation_migration TO sara_app;

CREATE POLICY sara_app_plugin_installation_migration_select
  ON public.plugin_installation_migration
  FOR SELECT TO sara_app
  USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY sara_app_plugin_installation_migration_insert
  ON public.plugin_installation_migration
  FOR INSERT TO sara_app
  WITH CHECK (tenant_id = public.app_current_tenant_id());

-- SECURITY INVOKER on purpose, like every PLAT-106 guard: plugin_release is FORCE RLS with policies
-- for sara_app only, so the lookup runs inside the caller's own tenant policy.
CREATE FUNCTION public.plugin_installation_migration_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $plugin_installation_migration_guard$
DECLARE
  release_version_id uuid;
BEGIN
  SELECT release.plugin_version_id
    INTO release_version_id
    FROM public.plugin_release AS release
   WHERE release.tenant_id = NEW.tenant_id
     AND release.installation_id = NEW.installation_id
     AND release.id = NEW.release_id;
  IF NOT FOUND OR release_version_id IS DISTINCT FROM NEW.plugin_version_id THEN
    RAISE EXCEPTION 'plugin migration ledger version % is not the version of release %',
      NEW.plugin_version_id, NEW.release_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$plugin_installation_migration_guard$;

ALTER FUNCTION public.plugin_installation_migration_guard() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.plugin_installation_migration_guard()
FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;

CREATE TRIGGER plugin_installation_migration_guard
  BEFORE INSERT ON public.plugin_installation_migration
  FOR EACH ROW EXECUTE FUNCTION public.plugin_installation_migration_guard();
CREATE TRIGGER plugin_installation_migration_append_only
  BEFORE UPDATE OR DELETE ON public.plugin_installation_migration
  FOR EACH ROW EXECUTE FUNCTION public.plugin_reject_record_mutation();
