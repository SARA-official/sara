-- Tenant-owned artifact templates (stage 1: presentation templates as data).
--
-- One row is one immutable VERSION of one template. An edit inserts the next version and moves
-- `is_active`; the content columns of an existing version are never rewritten, because
-- `artifact_revision.template_pin` (`<template_key>@<version>`) must keep re-rendering an old deck
-- exactly as it was created. The runtime role therefore gets UPDATE only on the lifecycle columns.
--
-- The built-in templates (`business`, `minutes`, `pitch`) are code-defined defaults that the
-- resolver returns for every tenant; this table holds only tenant overrides and tenant additions,
-- so the migration seeds nothing.
--
-- Deletion lifecycle (docs/product/deletion-lifecycle-2026-10-08.md): soft delete with
-- `deleted_at`, `deleted_by`, `purge_at`; all versions of a template are trashed and restored
-- together. Nothing purges inline, so the runtime role gets no DELETE.

SET LOCAL lock_timeout = '2s';

CREATE TABLE public.artifact_template (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  artifact_type text NOT NULL,
  template_key text NOT NULL,
  version integer NOT NULL,
  kind text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  spec jsonb NOT NULL,
  is_active boolean NOT NULL DEFAULT false,
  created_by_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  deleted_by uuid,
  purge_at timestamptz,
  CONSTRAINT artifact_template_artifact_type_check
    CHECK (artifact_type IN ('presentation')),
  CONSTRAINT artifact_template_key_check
    CHECK (template_key ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  CONSTRAINT artifact_template_version_positive_check
    CHECK (version >= 1),
  CONSTRAINT artifact_template_kind_check
    CHECK (kind IN ('data', 'master')),
  CONSTRAINT artifact_template_name_check
    CHECK (name = btrim(name) AND length(name) BETWEEN 1 AND 120),
  CONSTRAINT artifact_template_spec_object_check
    CHECK (jsonb_typeof(spec) = 'object'),
  CONSTRAINT artifact_template_deleted_shape_check
    CHECK ((deleted_at IS NULL) = (purge_at IS NULL)),
  CONSTRAINT artifact_template_version_unique
    UNIQUE (tenant_id, artifact_type, template_key, version),
  CONSTRAINT artifact_template_tenant_id_fkey
    FOREIGN KEY (tenant_id)
    REFERENCES public.tenant (id),
  CONSTRAINT artifact_template_created_by_user_tenant_fkey
    FOREIGN KEY (tenant_id, created_by_user_id)
    REFERENCES public.user_profiles (tenant_id, id)
    ON DELETE SET NULL (created_by_user_id),
  CONSTRAINT artifact_template_deleted_by_user_tenant_fkey
    FOREIGN KEY (tenant_id, deleted_by)
    REFERENCES public.user_profiles (tenant_id, id)
    ON DELETE SET NULL (deleted_by)
);

ALTER TABLE public.artifact_template OWNER TO sara_migration_admin;
ALTER TABLE public.artifact_template ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.artifact_template FORCE ROW LEVEL SECURITY;

-- Exactly one active version per template; also serves the active list of a tenant.
CREATE UNIQUE INDEX ux_artifact_template_active_version
  ON public.artifact_template (tenant_id, artifact_type, template_key)
  WHERE is_active;

CREATE POLICY sara_app_tenant_isolation
  ON public.artifact_template
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

GRANT SELECT, INSERT ON TABLE public.artifact_template TO sara_app;
GRANT UPDATE (is_active, deleted_at, deleted_by, purge_at)
  ON TABLE public.artifact_template TO sara_app;

COMMENT ON TABLE public.artifact_template IS
  'Tenant artifact templates as immutable versions; built-in templates are code-defined and not stored here.';

COMMENT ON COLUMN public.artifact_template.spec IS
  'Validated template values (colours, fonts, logo asset id, footer, slide size, layout hints, outline instruction).';

COMMENT ON COLUMN public.artifact_template.is_active IS
  'The version new artifacts use; older versions stay for artifact_revision.template_pin.';
