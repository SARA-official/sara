-- Migration version assigned by the Dev Master: V20260925010000 (migration train 7).
--
-- PLAT-106 M2 + M3: plugin permission grants with a per-installation permission epoch, the
-- activation approval of a release's declared permission set (PLAT-105), and versioned plugin
-- settings. Design: docs/progress/plugin-system/plat-106-grants-epoch-settings-design-2026-09-25.md.
--
-- Mirrors W1-B (V20260924230000__plugin_platform_w1b_control_plane.sql): fixed-plane public.plugin_*
-- relations owned by sara_migration_admin, ENABLE + FORCE RLS, direct tenant predicates without any
-- platform-admin or app_can_access_tenant bypass, deny-first ACLs followed by explicit sara_app
-- grants, ON DELETE RESTRICT foreign keys, and the existing public.plugin_audit as the only audit
-- sink. Secrets are not stored here (M4).
--
-- Additive only: three new tables, one new column public.plugin_installation.permission_epoch
-- (bigint NOT NULL DEFAULT 1, no backfill beyond that default), one CHECK on that new column, and
-- triggers/functions. No existing column, constraint, grant or policy is changed.
--
-- Server-owned invariants enforced here, independent of the writer:
--   * permission_epoch is stamped 1 on INSERT and advanced by exactly one on EVERY update of an
--     installation row, whatever value the writer supplied. It therefore cannot go backwards on any
--     path, including the table owner's. sara_app has no UPDATE privilege on the column at all.
--     Every grant insert or revocation touches its installation row in the same transaction, so a
--     grant change always advances the epoch. The contract is MONOTONIC, not dense.
--   * An allow grant must reference an approval of a release of the same installation, and its
--     scope must be one the release manifest declares. The approval's scope set is stamped from the
--     immutable manifest, never taken from the client.
--   * Revocation is the only permitted grant update and it is terminal. Approvals and settings
--     are append-only. Every grant, revocation, approval and settings revision appends a
--     plugin_audit row in the same statement; settings values are never copied into audit.
-- Left to Core (documented in the design): JSON-Schema validation of settings, activation gating
-- on an approval of the permission diff, the tenant-admin decision itself, and denied-attempt audit.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $plugin_grants_preflight$
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'plugin grants migration must run as sara_migration_admin, observed %',
      current_user
      USING ERRCODE = '42501';
  END IF;

  IF to_regclass('public.tenant') IS NULL
    OR to_regprocedure('public.app_current_tenant_id()') IS NULL
    OR to_regprocedure('public.app_current_tenant_role()') IS NULL
    OR to_regprocedure('public.app_current_user_id()') IS NULL
    OR to_regprocedure('public.app_is_platform_admin()') IS NULL
  THEN
    RAISE EXCEPTION
      'plugin grants migration requires the Schema V1 tenant authority contract'
      USING ERRCODE = '42P01';
  END IF;

  IF to_regclass('public.plugin_installation') IS NULL
    OR to_regclass('public.plugin_release') IS NULL
    OR to_regclass('public.plugin_version') IS NULL
    OR to_regclass('public.plugin_publication') IS NULL
    OR to_regclass('public.plugin_audit') IS NULL
  THEN
    RAISE EXCEPTION
      'plugin grants migration requires the W1-B plugin control plane'
      USING ERRCODE = '42P01';
  END IF;
END
$plugin_grants_preflight$;

-- Epoch holder: a column, not a table. A column gets a value for every existing and future
-- installation from its DEFAULT alone (no lazy row creation, no backfill), shares the row lock that
-- already serializes installation lifecycle writes, and needs no new column grant: the trigger
-- below owns the value, so sara_app keeps exactly the W1-B UPDATE column list.
ALTER TABLE public.plugin_installation
  ADD COLUMN permission_epoch bigint NOT NULL DEFAULT 1;
ALTER TABLE public.plugin_installation
  ADD CONSTRAINT plugin_installation_permission_epoch_check CHECK (permission_epoch >= 1);

CREATE TABLE public.plugin_permission_approval (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  release_id uuid NOT NULL,
  declared_scopes text[] NOT NULL DEFAULT ARRAY[]::text[],
  approved_by_actor_id text NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plugin_permission_approval_installation_fkey
    FOREIGN KEY (tenant_id, installation_id)
    REFERENCES public.plugin_installation(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT plugin_permission_approval_release_fkey
    FOREIGN KEY (tenant_id, installation_id, release_id)
    REFERENCES public.plugin_release(tenant_id, installation_id, id) ON DELETE RESTRICT,
  CONSTRAINT plugin_permission_approval_release_key
    UNIQUE (tenant_id, installation_id, release_id),
  CONSTRAINT plugin_permission_approval_scope_key UNIQUE (tenant_id, installation_id, id),
  CONSTRAINT plugin_permission_approval_declared_scopes_check
    CHECK (cardinality(declared_scopes) <= 200),
  CONSTRAINT plugin_permission_approval_actor_check
    CHECK (char_length(approved_by_actor_id) BETWEEN 1 AND 200)
);

CREATE TABLE public.plugin_permission_grant (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  approval_id uuid,
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  scope text NOT NULL,
  effect text NOT NULL,
  created_by_actor_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by_actor_id text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plugin_permission_grant_installation_fkey
    FOREIGN KEY (tenant_id, installation_id)
    REFERENCES public.plugin_installation(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT plugin_permission_grant_approval_fkey
    FOREIGN KEY (tenant_id, installation_id, approval_id)
    REFERENCES public.plugin_permission_approval(tenant_id, installation_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT plugin_permission_grant_scope_check
    CHECK (char_length(scope) <= 160 AND scope ~ '^[a-z][a-z0-9]*(\.[a-z0-9_-]+)+$'),
  CONSTRAINT plugin_permission_grant_effect_check CHECK (effect IN ('allow', 'deny')),
  CONSTRAINT plugin_permission_grant_subject_type_check
    CHECK (subject_type IN ('installation', 'user')),
  CONSTRAINT plugin_permission_grant_subject_check CHECK (
    (subject_type = 'installation' AND subject_id = installation_id::text)
    OR (subject_type = 'user' AND char_length(subject_id) BETWEEN 1 AND 200)
  ),
  -- MVP: a user subject can only narrow the installation's grants, never widen them.
  CONSTRAINT plugin_permission_grant_user_deny_only_check
    CHECK (subject_type = 'installation' OR effect = 'deny'),
  -- Every allow descends from an explicit approval; a deny never needs one.
  CONSTRAINT plugin_permission_grant_approval_check CHECK (
    (effect = 'allow' AND approval_id IS NOT NULL)
    OR (effect = 'deny' AND approval_id IS NULL)
  ),
  CONSTRAINT plugin_permission_grant_revocation_check
    CHECK ((revoked_at IS NULL) = (revoked_by_actor_id IS NULL)),
  CONSTRAINT plugin_permission_grant_actor_check
    CHECK (char_length(created_by_actor_id) BETWEEN 1 AND 200)
);

CREATE TABLE public.plugin_setting (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  revision bigint NOT NULL,
  release_id uuid NOT NULL,
  values_json jsonb NOT NULL,
  created_by_actor_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plugin_setting_installation_fkey
    FOREIGN KEY (tenant_id, installation_id)
    REFERENCES public.plugin_installation(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT plugin_setting_release_fkey
    FOREIGN KEY (tenant_id, installation_id, release_id)
    REFERENCES public.plugin_release(tenant_id, installation_id, id) ON DELETE RESTRICT,
  -- Optimistic concurrency: two writers of the same next revision collide here (23505).
  CONSTRAINT plugin_setting_revision_key UNIQUE (tenant_id, installation_id, revision),
  CONSTRAINT plugin_setting_revision_check CHECK (revision >= 1),
  CONSTRAINT plugin_setting_values_object_check CHECK (jsonb_typeof(values_json) = 'object'),
  CONSTRAINT plugin_setting_values_size_check CHECK (octet_length(values_json::text) <= 65536),
  CONSTRAINT plugin_setting_actor_check
    CHECK (char_length(created_by_actor_id) BETWEEN 1 AND 200)
);

ALTER TABLE public.plugin_permission_approval OWNER TO sara_migration_admin;
ALTER TABLE public.plugin_permission_grant OWNER TO sara_migration_admin;
ALTER TABLE public.plugin_setting OWNER TO sara_migration_admin;

CREATE UNIQUE INDEX plugin_permission_grant_active_key
  ON public.plugin_permission_grant
    (tenant_id, installation_id, subject_type, subject_id, scope, effect)
  WHERE revoked_at IS NULL;
CREATE INDEX plugin_permission_grant_approval_idx
  ON public.plugin_permission_grant (tenant_id, installation_id, approval_id);

ALTER TABLE public.plugin_permission_approval ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_permission_approval FORCE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_permission_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_permission_grant FORCE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_setting FORCE ROW LEVEL SECURITY;

-- Deny first. Table-level revokes remove column grants too, so every positive grant follows them.
REVOKE ALL ON TABLE
  public.plugin_permission_approval,
  public.plugin_permission_grant,
  public.plugin_setting
FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;

-- Approvals and settings revisions are append-only. A grant is revoked, never deleted, and its
-- identity (tenant, installation, approval, subject, scope, effect, creator) never changes.
GRANT SELECT, INSERT ON TABLE public.plugin_permission_approval TO sara_app;
GRANT SELECT, INSERT ON TABLE public.plugin_permission_grant TO sara_app;
GRANT UPDATE (revoked_at, revoked_by_actor_id, updated_at)
  ON TABLE public.plugin_permission_grant TO sara_app;
GRANT SELECT, INSERT ON TABLE public.plugin_setting TO sara_app;

-- Reads: any member of the owning tenant. Writes: the owning tenant's admin role only. Neither
-- side admits a platform admin of another tenant.
CREATE POLICY sara_app_plugin_permission_approval_select ON public.plugin_permission_approval
  FOR SELECT TO sara_app
  USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY sara_app_plugin_permission_approval_insert ON public.plugin_permission_approval
  FOR INSERT TO sara_app
  WITH CHECK (
    tenant_id = public.app_current_tenant_id()
    AND public.app_current_tenant_role() = 'admin'
  );

CREATE POLICY sara_app_plugin_permission_grant_select ON public.plugin_permission_grant
  FOR SELECT TO sara_app
  USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY sara_app_plugin_permission_grant_insert ON public.plugin_permission_grant
  FOR INSERT TO sara_app
  WITH CHECK (
    tenant_id = public.app_current_tenant_id()
    AND public.app_current_tenant_role() = 'admin'
  );
CREATE POLICY sara_app_plugin_permission_grant_update ON public.plugin_permission_grant
  FOR UPDATE TO sara_app
  USING (
    tenant_id = public.app_current_tenant_id()
    AND public.app_current_tenant_role() = 'admin'
  )
  WITH CHECK (
    tenant_id = public.app_current_tenant_id()
    AND public.app_current_tenant_role() = 'admin'
  );

CREATE POLICY sara_app_plugin_setting_select ON public.plugin_setting
  FOR SELECT TO sara_app
  USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY sara_app_plugin_setting_insert ON public.plugin_setting
  FOR INSERT TO sara_app
  WITH CHECK (
    tenant_id = public.app_current_tenant_id()
    AND public.app_current_tenant_role() = 'admin'
  );

-- All trigger functions below are SECURITY INVOKER on purpose. Every table they touch is FORCE RLS
-- with policies for sara_app only, so a definer running as the owner would see no rows; running as
-- the caller keeps each side effect inside the caller's own tenant policies and column grants.

CREATE FUNCTION public.plugin_installation_advance_permission_epoch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $plugin_installation_advance_permission_epoch$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.permission_epoch := 1;
  ELSE
    NEW.permission_epoch := OLD.permission_epoch + 1;
  END IF;
  RETURN NEW;
END
$plugin_installation_advance_permission_epoch$;

CREATE FUNCTION public.plugin_reject_record_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $plugin_reject_record_mutation$
BEGIN
  RAISE EXCEPTION '% records are append-only', TG_TABLE_NAME
    USING ERRCODE = '55000';
END
$plugin_reject_record_mutation$;

CREATE FUNCTION public.plugin_permission_approval_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $plugin_permission_approval_guard$
DECLARE
  manifest jsonb;
  manifest_scopes text[];
  supplied_scopes text[];
BEGIN
  SELECT version.manifest_json
    INTO manifest
    FROM public.plugin_release AS release
    JOIN public.plugin_version AS version
      ON version.id = release.plugin_version_id
     AND version.plugin_id = release.plugin_id
   WHERE release.tenant_id = NEW.tenant_id
     AND release.installation_id = NEW.installation_id
     AND release.id = NEW.release_id
     AND release.status IN ('staged', 'eligible')
     AND version.release_status = 'released';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'plugin permission approval requires a visible, released, approvable release'
      USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(array_agg(DISTINCT permission.value ->> 'key'
                            ORDER BY permission.value ->> 'key'), ARRAY[]::text[])
    INTO manifest_scopes
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(manifest -> 'permissions') = 'array'
           THEN manifest -> 'permissions' ELSE '[]'::jsonb END
    ) AS permission(value)
   WHERE permission.value ->> 'key' IS NOT NULL;

  SELECT COALESCE(array_agg(DISTINCT scope ORDER BY scope), ARRAY[]::text[])
    INTO supplied_scopes
    FROM unnest(NEW.declared_scopes) AS supplied(scope);

  -- The approved set is the manifest's, stamped by the server. A client that shows the admin a
  -- different set than the release declares is refused rather than silently corrected.
  IF cardinality(supplied_scopes) > 0 AND supplied_scopes IS DISTINCT FROM manifest_scopes THEN
    RAISE EXCEPTION 'plugin permission approval does not match the release manifest'
      USING ERRCODE = '22023';
  END IF;
  NEW.declared_scopes := manifest_scopes;
  RETURN NEW;
END
$plugin_permission_approval_guard$;

CREATE FUNCTION public.plugin_permission_approval_record()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $plugin_permission_approval_record$
DECLARE
  installation_plugin_id uuid;
  release_version_id uuid;
BEGIN
  SELECT release.plugin_id, release.plugin_version_id
    INTO installation_plugin_id, release_version_id
    FROM public.plugin_release AS release
   WHERE release.tenant_id = NEW.tenant_id
     AND release.installation_id = NEW.installation_id
     AND release.id = NEW.release_id;

  INSERT INTO public.plugin_audit
    (tenant_id, installation_id, plugin_id, plugin_version_id, operation, result, actor_type,
     actor_id, subject_type, subject_id, correlation_id, request_id, after_json)
  VALUES
    (NEW.tenant_id, NEW.installation_id, installation_plugin_id, release_version_id,
     'permission.approve', 'succeeded', 'user', NEW.approved_by_actor_id,
     'plugin_permission_approval', NEW.id::text,
     COALESCE(NULLIF(current_setting('app.correlation_id', true), '')::uuid, gen_random_uuid()),
     NULLIF(current_setting('app.request_id', true), ''),
     jsonb_build_object('release_id', NEW.release_id, 'declared_scopes', NEW.declared_scopes));
  RETURN NULL;
END
$plugin_permission_approval_record$;

CREATE FUNCTION public.plugin_permission_grant_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $plugin_permission_grant_guard$
DECLARE
  approved_scopes text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL OR NEW.revoked_by_actor_id IS NOT NULL THEN
      RAISE EXCEPTION 'a plugin permission grant cannot be inserted revoked'
        USING ERRCODE = '22023';
    END IF;
    IF NEW.effect = 'allow' THEN
      SELECT approval.declared_scopes
        INTO approved_scopes
        FROM public.plugin_permission_approval AS approval
       WHERE approval.tenant_id = NEW.tenant_id
         AND approval.installation_id = NEW.installation_id
         AND approval.id = NEW.approval_id;
      IF NOT FOUND OR NOT (NEW.scope = ANY (approved_scopes)) THEN
        RAISE EXCEPTION 'plugin permission scope % is not declared by the approved release',
          NEW.scope
          USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'a revoked plugin permission grant is terminal'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.revoked_at IS NULL OR NEW.revoked_by_actor_id IS NULL THEN
    RAISE EXCEPTION 'the only permitted plugin permission grant update is its revocation'
      USING ERRCODE = '55000';
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.installation_id, NEW.approval_id, NEW.subject_type,
      NEW.subject_id, NEW.scope, NEW.effect, NEW.created_by_actor_id, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.installation_id, OLD.approval_id, OLD.subject_type,
      OLD.subject_id, OLD.scope, OLD.effect, OLD.created_by_actor_id, OLD.created_at)
  THEN
    RAISE EXCEPTION 'plugin permission grant identity is immutable'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$plugin_permission_grant_guard$;

CREATE FUNCTION public.plugin_permission_grant_record()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $plugin_permission_grant_record$
DECLARE
  installation_plugin_id uuid;
  advanced_epoch bigint;
BEGIN
  -- Touching the installation row advances permission_epoch (see the installation trigger) in
  -- this transaction, and its row lock serializes concurrent grant changes of one installation.
  UPDATE public.plugin_installation AS installation
     SET updated_at = now()
   WHERE installation.tenant_id = NEW.tenant_id
     AND installation.id = NEW.installation_id
  RETURNING installation.plugin_id, installation.permission_epoch
       INTO installation_plugin_id, advanced_epoch;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'plugin permission epoch could not advance for installation %',
      NEW.installation_id
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.plugin_audit
    (tenant_id, installation_id, plugin_id, operation, result, actor_type, actor_id,
     subject_type, subject_id, correlation_id, request_id, before_json, after_json, metadata_json)
  VALUES
    (NEW.tenant_id, NEW.installation_id, installation_plugin_id,
     CASE
       WHEN TG_OP = 'UPDATE' THEN 'permission.revoke'
       WHEN NEW.effect = 'allow' THEN 'permission.grant'
       ELSE 'permission.deny'
     END,
     'succeeded', 'user',
     CASE WHEN TG_OP = 'UPDATE' THEN NEW.revoked_by_actor_id ELSE NEW.created_by_actor_id END,
     'plugin_permission_grant', NEW.id::text,
     COALESCE(NULLIF(current_setting('app.correlation_id', true), '')::uuid, gen_random_uuid()),
     NULLIF(current_setting('app.request_id', true), ''),
     CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END,
     to_jsonb(NEW),
     jsonb_build_object('permission_epoch', advanced_epoch));
  RETURN NULL;
END
$plugin_permission_grant_record$;

CREATE FUNCTION public.plugin_setting_record()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $plugin_setting_record$
DECLARE
  installation_plugin_id uuid;
BEGIN
  SELECT installation.plugin_id
    INTO installation_plugin_id
    FROM public.plugin_installation AS installation
   WHERE installation.tenant_id = NEW.tenant_id
     AND installation.id = NEW.installation_id;

  -- Audit names the revision and the keys that were set, never the values.
  INSERT INTO public.plugin_audit
    (tenant_id, installation_id, plugin_id, operation, result, actor_type, actor_id,
     subject_type, subject_id, correlation_id, request_id, after_json)
  VALUES
    (NEW.tenant_id, NEW.installation_id, installation_plugin_id, 'setting.update', 'succeeded',
     'user', NEW.created_by_actor_id, 'plugin_setting', NEW.id::text,
     COALESCE(NULLIF(current_setting('app.correlation_id', true), '')::uuid, gen_random_uuid()),
     NULLIF(current_setting('app.request_id', true), ''),
     jsonb_build_object(
       'revision', NEW.revision,
       'release_id', NEW.release_id,
       'keys', (SELECT COALESCE(jsonb_agg(setting_key ORDER BY setting_key), '[]'::jsonb)
                  FROM jsonb_object_keys(NEW.values_json) AS setting(setting_key))
     ));
  RETURN NULL;
END
$plugin_setting_record$;

-- The single definition of "effective". Declared by the active release's manifest, allowed for the
-- installation, and not denied for the installation or for the requesting user: deny wins. The
-- epoch comes from the same row in the same statement snapshot, so scopes and epoch are consistent.
-- A missing publication, an ineligible release, an unreleased or revoked version, or an installation
-- outside active/testing all yield an empty scope set; an installation outside the caller's tenant
-- yields no row.
CREATE FUNCTION public.plugin_effective_grants(
  p_installation_id uuid,
  p_actor_id text DEFAULT NULL
)
RETURNS TABLE (
  tenant_id uuid,
  installation_id uuid,
  installation_state text,
  active_release_id uuid,
  permission_epoch bigint,
  granted_scopes text[]
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $plugin_effective_grants$
  SELECT installation.tenant_id,
         installation.id,
         installation.state,
         publication.active_release_id,
         installation.permission_epoch,
         CASE
           WHEN installation.state NOT IN ('active', 'testing') THEN ARRAY[]::text[]
           ELSE COALESCE((
             SELECT array_agg(declared.scope ORDER BY declared.scope)
               FROM (
                 SELECT DISTINCT permission.value ->> 'key' AS scope
                   FROM jsonb_array_elements(
                     CASE WHEN jsonb_typeof(version.manifest_json -> 'permissions') = 'array'
                          THEN version.manifest_json -> 'permissions' ELSE '[]'::jsonb END
                   ) AS permission(value)
               ) AS declared
              WHERE declared.scope IS NOT NULL
                AND EXISTS (
                  SELECT 1
                    FROM public.plugin_permission_grant AS allow_grant
                   WHERE allow_grant.tenant_id = installation.tenant_id
                     AND allow_grant.installation_id = installation.id
                     AND allow_grant.subject_type = 'installation'
                     AND allow_grant.subject_id = installation.id::text
                     AND allow_grant.scope = declared.scope
                     AND allow_grant.effect = 'allow'
                     AND allow_grant.revoked_at IS NULL
                )
                AND NOT EXISTS (
                  SELECT 1
                    FROM public.plugin_permission_grant AS deny_grant
                   WHERE deny_grant.tenant_id = installation.tenant_id
                     AND deny_grant.installation_id = installation.id
                     AND deny_grant.scope = declared.scope
                     AND deny_grant.effect = 'deny'
                     AND deny_grant.revoked_at IS NULL
                     AND (
                       (deny_grant.subject_type = 'installation'
                        AND deny_grant.subject_id = installation.id::text)
                       OR (deny_grant.subject_type = 'user'
                           AND deny_grant.subject_id IN (
                             p_actor_id,
                             public.app_current_user_id()::text
                           ))
                     )
                )
           ), ARRAY[]::text[])
         END
    FROM public.plugin_installation AS installation
    LEFT JOIN public.plugin_publication AS publication
      ON publication.tenant_id = installation.tenant_id
     AND publication.installation_id = installation.id
    LEFT JOIN public.plugin_release AS release
      ON release.tenant_id = publication.tenant_id
     AND release.installation_id = publication.installation_id
     AND release.id = publication.active_release_id
     AND release.status = 'eligible'
    LEFT JOIN public.plugin_version AS version
      ON version.id = release.plugin_version_id
     AND version.plugin_id = release.plugin_id
     AND version.release_status = 'released'
   WHERE installation.id = p_installation_id
     AND installation.tenant_id = public.app_current_tenant_id()
$plugin_effective_grants$;

ALTER FUNCTION public.plugin_installation_advance_permission_epoch() OWNER TO sara_migration_admin;
ALTER FUNCTION public.plugin_reject_record_mutation() OWNER TO sara_migration_admin;
ALTER FUNCTION public.plugin_permission_approval_guard() OWNER TO sara_migration_admin;
ALTER FUNCTION public.plugin_permission_approval_record() OWNER TO sara_migration_admin;
ALTER FUNCTION public.plugin_permission_grant_guard() OWNER TO sara_migration_admin;
ALTER FUNCTION public.plugin_permission_grant_record() OWNER TO sara_migration_admin;
ALTER FUNCTION public.plugin_setting_record() OWNER TO sara_migration_admin;
ALTER FUNCTION public.plugin_effective_grants(uuid, text) OWNER TO sara_migration_admin;

REVOKE ALL ON FUNCTION
  public.plugin_installation_advance_permission_epoch(),
  public.plugin_reject_record_mutation(),
  public.plugin_permission_approval_guard(),
  public.plugin_permission_approval_record(),
  public.plugin_permission_grant_guard(),
  public.plugin_permission_grant_record(),
  public.plugin_setting_record(),
  public.plugin_effective_grants(uuid, text)
FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;
GRANT EXECUTE ON FUNCTION public.plugin_effective_grants(uuid, text) TO sara_app;

CREATE TRIGGER plugin_installation_permission_epoch
  BEFORE INSERT OR UPDATE ON public.plugin_installation
  FOR EACH ROW EXECUTE FUNCTION public.plugin_installation_advance_permission_epoch();

CREATE TRIGGER plugin_permission_approval_guard
  BEFORE INSERT ON public.plugin_permission_approval
  FOR EACH ROW EXECUTE FUNCTION public.plugin_permission_approval_guard();
CREATE TRIGGER plugin_permission_approval_record
  AFTER INSERT ON public.plugin_permission_approval
  FOR EACH ROW EXECUTE FUNCTION public.plugin_permission_approval_record();
CREATE TRIGGER plugin_permission_approval_append_only
  BEFORE UPDATE OR DELETE ON public.plugin_permission_approval
  FOR EACH ROW EXECUTE FUNCTION public.plugin_reject_record_mutation();

CREATE TRIGGER plugin_permission_grant_guard
  BEFORE INSERT OR UPDATE ON public.plugin_permission_grant
  FOR EACH ROW EXECUTE FUNCTION public.plugin_permission_grant_guard();
CREATE TRIGGER plugin_permission_grant_record
  AFTER INSERT OR UPDATE ON public.plugin_permission_grant
  FOR EACH ROW EXECUTE FUNCTION public.plugin_permission_grant_record();
CREATE TRIGGER plugin_permission_grant_no_delete
  BEFORE DELETE ON public.plugin_permission_grant
  FOR EACH ROW EXECUTE FUNCTION public.plugin_reject_record_mutation();

CREATE TRIGGER plugin_setting_record
  AFTER INSERT ON public.plugin_setting
  FOR EACH ROW EXECUTE FUNCTION public.plugin_setting_record();
CREATE TRIGGER plugin_setting_append_only
  BEFORE UPDATE OR DELETE ON public.plugin_setting
  FOR EACH ROW EXECUTE FUNCTION public.plugin_reject_record_mutation();
