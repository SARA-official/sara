-- PLAT-101 / W1-B fixed plugin control plane.
--
-- The MVP keeps fixed control-plane relations in public with an explicit plugin_ prefix. This
-- avoids a privileged pre-Flyway schema prerequisite while leaving W1-C installation schemas and
-- NOLOGIN roles outside this migration. The migration creates no role, grants no schema-wide
-- authority, and relies only on the existing sara_migration_admin contract.
--
-- Core enforces that only released versions become tenant-reachable; the foreign keys here bind
-- content identity but do not replace that lifecycle check. W1-B does not represent tenant-scoped
-- audit rows for pre-installation denials. Audit append-only enforcement covers UPDATE and DELETE;
-- the table owner necessarily retains TRUNCATE authority. Tenant and audit foreign keys deliberately
-- use ON DELETE RESTRICT, accepting retention for this control-plane history.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $plugin_control_plane_preflight$
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'plugin control-plane migration must run as sara_migration_admin, observed %',
      current_user
      USING ERRCODE = '42501';
  END IF;

  IF to_regclass('public.tenant') IS NULL
    OR to_regprocedure('public.app_current_tenant_id()') IS NULL
    OR to_regprocedure('public.app_is_platform_admin()') IS NULL
  THEN
    RAISE EXCEPTION
      'plugin control-plane migration requires the Schema V1 tenant authority contract'
      USING ERRCODE = '42P01';
  END IF;
END
$plugin_control_plane_preflight$;

CREATE TABLE public.plugin_catalog (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL,
  name text NOT NULL,
  description text,
  publisher text NOT NULL,
  trust_level text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plugin_catalog_slug_key UNIQUE (slug),
  CONSTRAINT plugin_catalog_slug_check
    CHECK (slug ~ '^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$'),
  CONSTRAINT plugin_catalog_name_check CHECK (char_length(name) BETWEEN 1 AND 160),
  CONSTRAINT plugin_catalog_trust_level_check
    CHECK (trust_level IN ('internal', 'verified')),
  CONSTRAINT plugin_catalog_status_check
    CHECK (status IN ('active', 'deprecated', 'blocked'))
);

CREATE TABLE public.plugin_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plugin_id uuid NOT NULL,
  version text NOT NULL,
  api_version text NOT NULL,
  manifest_json jsonb NOT NULL,
  bundle_ref text NOT NULL,
  bundle_sha256 text NOT NULL,
  ui_content_sha256 text NOT NULL,
  bundle_size_bytes bigint NOT NULL,
  signature bytea NOT NULL,
  signing_key_id text NOT NULL,
  validation_status text NOT NULL DEFAULT 'uploaded',
  release_status text NOT NULL DEFAULT 'unreleased',
  validation_report_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  released_at timestamptz,
  revoked_at timestamptz,
  revocation_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plugin_version_plugin_fkey
    FOREIGN KEY (plugin_id) REFERENCES public.plugin_catalog(id) ON DELETE RESTRICT,
  CONSTRAINT plugin_version_identity_key UNIQUE (plugin_id, version),
  CONSTRAINT plugin_version_bundle_key UNIQUE (plugin_id, bundle_sha256),
  CONSTRAINT plugin_version_release_identity_key
    UNIQUE (plugin_id, id, bundle_sha256, ui_content_sha256),
  CONSTRAINT plugin_version_bundle_sha256_check
    CHECK (bundle_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT plugin_version_ui_content_sha256_check
    CHECK (ui_content_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT plugin_version_bundle_size_check CHECK (bundle_size_bytes >= 0),
  CONSTRAINT plugin_version_validation_status_check
    CHECK (validation_status IN ('uploaded', 'validated', 'rejected')),
  CONSTRAINT plugin_version_release_status_check
    CHECK (release_status IN ('unreleased', 'released', 'revoked')),
  CONSTRAINT plugin_version_release_state_check CHECK (
    (release_status = 'unreleased' AND released_at IS NULL AND revoked_at IS NULL)
    OR (release_status = 'released' AND validation_status = 'validated'
        AND released_at IS NOT NULL AND revoked_at IS NULL)
    OR (release_status = 'revoked' AND validation_status = 'validated'
        AND released_at IS NOT NULL AND revoked_at IS NOT NULL
        AND revocation_reason IS NOT NULL)
  )
);

CREATE TABLE public.plugin_installation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  plugin_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'draft',
  storage_schema text NOT NULL,
  storage_role text NOT NULL,
  created_by_actor_id text NOT NULL,
  disabled_reason text,
  disabled_at timestamptz,
  uninstall_requested_at timestamptz,
  uninstalled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plugin_installation_tenant_fkey
    FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE RESTRICT,
  CONSTRAINT plugin_installation_plugin_fkey
    FOREIGN KEY (plugin_id) REFERENCES public.plugin_catalog(id) ON DELETE RESTRICT,
  CONSTRAINT plugin_installation_tenant_plugin_key UNIQUE (tenant_id, plugin_id),
  CONSTRAINT plugin_installation_storage_schema_key UNIQUE (storage_schema),
  CONSTRAINT plugin_installation_storage_role_key UNIQUE (storage_role),
  CONSTRAINT plugin_installation_scope_key UNIQUE (tenant_id, id),
  CONSTRAINT plugin_installation_release_scope_key UNIQUE (tenant_id, id, plugin_id),
  CONSTRAINT plugin_installation_storage_schema_check
    CHECK (storage_schema ~ '^plugin_i_[0-9a-f]{20}$'),
  CONSTRAINT plugin_installation_storage_role_check
    CHECK (storage_role ~ '^plugin_r_[0-9a-f]{20}$'),
  CONSTRAINT plugin_installation_state_check
    CHECK (state IN ('draft', 'testing', 'active', 'disabled',
                     'uninstall_pending', 'uninstalled', 'failed')),
  CONSTRAINT plugin_installation_disabled_state_check CHECK (
    state <> 'disabled' OR (disabled_at IS NOT NULL AND disabled_reason IS NOT NULL)
  ),
  CONSTRAINT plugin_installation_uninstalled_state_check CHECK (
    state <> 'uninstalled' OR uninstalled_at IS NOT NULL
  )
);

CREATE TABLE public.plugin_release (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  plugin_id uuid NOT NULL,
  plugin_version_id uuid NOT NULL,
  bundle_sha256 text NOT NULL,
  ui_content_sha256 text NOT NULL,
  status text NOT NULL DEFAULT 'staged',
  previous_release_id uuid,
  failure_json jsonb,
  created_by_actor_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plugin_release_installation_fkey
    FOREIGN KEY (tenant_id, installation_id, plugin_id)
    REFERENCES public.plugin_installation(tenant_id, id, plugin_id)
    ON DELETE RESTRICT,
  CONSTRAINT plugin_release_version_fkey
    FOREIGN KEY (plugin_id, plugin_version_id, bundle_sha256, ui_content_sha256)
    REFERENCES public.plugin_version(plugin_id, id, bundle_sha256, ui_content_sha256)
    ON DELETE RESTRICT,
  CONSTRAINT plugin_release_previous_fkey
    FOREIGN KEY (tenant_id, installation_id, previous_release_id)
    REFERENCES public.plugin_release(tenant_id, installation_id, id) ON DELETE RESTRICT,
  CONSTRAINT plugin_release_lineage_scope_key
    UNIQUE (tenant_id, installation_id, id),
  CONSTRAINT plugin_release_publication_scope_key
    UNIQUE (tenant_id, installation_id, id, ui_content_sha256),
  CONSTRAINT plugin_release_status_check
    CHECK (status IN ('staged', 'eligible', 'retired', 'failed', 'revoked')),
  CONSTRAINT plugin_release_failure_check
    CHECK ((status = 'failed' AND failure_json IS NOT NULL) OR status <> 'failed')
);

CREATE TABLE public.plugin_publication (
  installation_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  active_release_id uuid NOT NULL,
  ui_content_sha256 text NOT NULL,
  generation bigint NOT NULL DEFAULT 1,
  activated_by_actor_id text NOT NULL,
  activated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plugin_publication_installation_fkey
    FOREIGN KEY (tenant_id, installation_id)
    REFERENCES public.plugin_installation(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT plugin_publication_release_fkey
    FOREIGN KEY (tenant_id, installation_id, active_release_id, ui_content_sha256)
    REFERENCES public.plugin_release(tenant_id, installation_id, id, ui_content_sha256)
    ON DELETE RESTRICT,
  CONSTRAINT plugin_publication_generation_check CHECK (generation > 0),
  CONSTRAINT plugin_publication_content_sha256_check
    CHECK (ui_content_sha256 ~ '^[0-9a-f]{64}$')
);

CREATE TABLE public.plugin_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid,
  installation_id uuid,
  plugin_id uuid,
  plugin_version_id uuid,
  operation text NOT NULL,
  result text NOT NULL,
  actor_type text NOT NULL,
  actor_id text NOT NULL,
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  correlation_id uuid NOT NULL,
  causation_id uuid,
  request_id text,
  reason text,
  before_json jsonb,
  after_json jsonb,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  correction_of_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plugin_audit_tenant_fkey
    FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE RESTRICT,
  CONSTRAINT plugin_audit_installation_fkey
    FOREIGN KEY (tenant_id, installation_id)
    REFERENCES public.plugin_installation(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT plugin_audit_plugin_fkey
    FOREIGN KEY (plugin_id) REFERENCES public.plugin_catalog(id) ON DELETE RESTRICT,
  CONSTRAINT plugin_audit_plugin_version_fkey
    FOREIGN KEY (plugin_version_id)
    REFERENCES public.plugin_version(id) ON DELETE RESTRICT,
  CONSTRAINT plugin_audit_correction_fkey
    FOREIGN KEY (correction_of_id)
    REFERENCES public.plugin_audit(id) ON DELETE RESTRICT,
  CONSTRAINT plugin_audit_result_check CHECK (result IN ('succeeded', 'denied', 'failed')),
  CONSTRAINT plugin_audit_installation_scope_check CHECK (
    (tenant_id IS NULL AND installation_id IS NULL)
    OR (tenant_id IS NOT NULL AND installation_id IS NOT NULL)
  )
);

ALTER TABLE public.plugin_catalog OWNER TO sara_migration_admin;
ALTER TABLE public.plugin_version OWNER TO sara_migration_admin;
ALTER TABLE public.plugin_installation OWNER TO sara_migration_admin;
ALTER TABLE public.plugin_release OWNER TO sara_migration_admin;
ALTER TABLE public.plugin_publication OWNER TO sara_migration_admin;
ALTER TABLE public.plugin_audit OWNER TO sara_migration_admin;

CREATE INDEX plugin_catalog_status_idx
  ON public.plugin_catalog (status, slug);
CREATE INDEX plugin_version_status_idx
  ON public.plugin_version (plugin_id, release_status, created_at DESC);
CREATE INDEX plugin_installation_tenant_state_idx
  ON public.plugin_installation (tenant_id, state, updated_at DESC);
CREATE INDEX plugin_release_installation_status_idx
  ON public.plugin_release (installation_id, status, created_at DESC);
CREATE INDEX plugin_audit_tenant_time_idx
  ON public.plugin_audit (tenant_id, created_at DESC);
CREATE INDEX plugin_audit_installation_time_idx
  ON public.plugin_audit (installation_id, created_at DESC);
CREATE INDEX plugin_audit_correlation_idx
  ON public.plugin_audit (correlation_id, created_at);

ALTER TABLE public.plugin_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_catalog FORCE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_version ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_version FORCE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_installation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_installation FORCE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_release ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_release FORCE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_publication ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_publication FORCE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_audit FORCE ROW LEVEL SECURITY;

-- Deny first. Table-level revokes remove column grants too, so every positive grant follows them.
REVOKE ALL ON TABLE
  public.plugin_catalog,
  public.plugin_version,
  public.plugin_installation,
  public.plugin_release,
  public.plugin_publication,
  public.plugin_audit
FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;

-- Global catalog rows are tenant-authenticated readable. RLS restricts writes to Platform Admin,
-- while column grants keep immutable identities and signed content out of every update path.
GRANT SELECT, INSERT ON TABLE public.plugin_catalog TO sara_app;
GRANT UPDATE (name, description, publisher, trust_level, status, updated_at)
  ON TABLE public.plugin_catalog TO sara_app;
GRANT SELECT, INSERT ON TABLE public.plugin_version TO sara_app;
GRANT UPDATE (
  validation_status,
  release_status,
  validation_report_json,
  released_at,
  revoked_at,
  revocation_reason,
  updated_at
) ON TABLE public.plugin_version TO sara_app;

-- Tenant control-plane deletion is represented by lifecycle states, never physical DELETE.
-- Installation, release, and publication identities remain immutable after insertion.
GRANT SELECT, INSERT ON TABLE public.plugin_installation TO sara_app;
GRANT UPDATE (
  state,
  disabled_reason,
  disabled_at,
  uninstall_requested_at,
  uninstalled_at,
  updated_at
) ON TABLE public.plugin_installation TO sara_app;
GRANT SELECT, INSERT ON TABLE public.plugin_release TO sara_app;
GRANT UPDATE (status, failure_json, updated_at)
  ON TABLE public.plugin_release TO sara_app;
GRANT SELECT, INSERT ON TABLE public.plugin_publication TO sara_app;
GRANT UPDATE (
  active_release_id,
  ui_content_sha256,
  generation,
  activated_by_actor_id,
  activated_at
) ON TABLE public.plugin_publication TO sara_app;

-- Application audit is append-only: deliberately no UPDATE or DELETE privilege.
GRANT SELECT, INSERT ON TABLE public.plugin_audit TO sara_app;

CREATE POLICY sara_app_plugin_catalog_select ON public.plugin_catalog
  FOR SELECT TO sara_app
  USING (
    public.app_is_platform_admin()
    OR (public.app_current_tenant_id() IS NOT NULL AND status <> 'blocked')
  );
CREATE POLICY sara_app_plugin_catalog_insert ON public.plugin_catalog
  FOR INSERT TO sara_app
  WITH CHECK (public.app_is_platform_admin());
CREATE POLICY sara_app_plugin_catalog_update ON public.plugin_catalog
  FOR UPDATE TO sara_app
  USING (public.app_is_platform_admin())
  WITH CHECK (public.app_is_platform_admin());

CREATE POLICY sara_app_plugin_version_select ON public.plugin_version
  FOR SELECT TO sara_app
  USING (
    public.app_is_platform_admin()
    OR (public.app_current_tenant_id() IS NOT NULL AND release_status = 'released')
  );
CREATE POLICY sara_app_plugin_version_insert ON public.plugin_version
  FOR INSERT TO sara_app
  WITH CHECK (public.app_is_platform_admin());
CREATE POLICY sara_app_plugin_version_update ON public.plugin_version
  FOR UPDATE TO sara_app
  USING (public.app_is_platform_admin())
  WITH CHECK (public.app_is_platform_admin());

CREATE POLICY sara_app_plugin_installation_tenant ON public.plugin_installation
  FOR ALL TO sara_app
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());
CREATE POLICY sara_app_plugin_release_tenant ON public.plugin_release
  FOR ALL TO sara_app
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());
CREATE POLICY sara_app_plugin_publication_tenant ON public.plugin_publication
  FOR ALL TO sara_app
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());

CREATE POLICY sara_app_plugin_audit_select ON public.plugin_audit
  FOR SELECT TO sara_app
  USING (
    (tenant_id IS NOT NULL AND tenant_id = public.app_current_tenant_id())
    OR (tenant_id IS NULL AND public.app_is_platform_admin())
  );
CREATE POLICY sara_app_plugin_audit_insert ON public.plugin_audit
  FOR INSERT TO sara_app
  WITH CHECK (
    (tenant_id IS NOT NULL AND tenant_id = public.app_current_tenant_id())
    OR (tenant_id IS NULL AND public.app_is_platform_admin())
  );

CREATE FUNCTION public.plugin_audit_reject_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $plugin_audit_reject_mutation$
BEGIN
  RAISE EXCEPTION 'plugin audit records are append-only'
    USING ERRCODE = '55000';
END
$plugin_audit_reject_mutation$;

ALTER FUNCTION public.plugin_audit_reject_mutation()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.plugin_audit_reject_mutation()
  FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;

CREATE TRIGGER plugin_audit_append_only
  BEFORE UPDATE OR DELETE ON public.plugin_audit
  FOR EACH ROW EXECUTE FUNCTION public.plugin_audit_reject_mutation();
