-- Migration version assigned by the maintainer: V20261006010000.
-- M11 current installation binding for the canonical Board manifest importer.
--
-- Rollback: this relation is additive and owns the current source-to-Board authority. Before any
-- row is written, the migration can be reverted by a separately reviewed transaction that drops
-- only this table. After an Apply succeeds, do not drop the table: preserve/export its binding
-- rows and use a later reviewed migration if rollback is required.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $board_manifest_install_preflight$
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'board manifest install migration must run as sara_migration_admin, observed %',
      current_user
      USING ERRCODE = '42501';
  END IF;

  IF to_regclass('public.task_board') IS NULL
    OR to_regclass('public.uq_task_board_id_tenant') IS NULL
    OR to_regprocedure('public.app_current_tenant_id()') IS NULL
    OR to_regclass('public.board_manifest_install') IS NOT NULL
  THEN
    RAISE EXCEPTION
      'board manifest install migration requires Schema V1 Board authority and an unused table name'
      USING ERRCODE = '42P01';
  END IF;
END
$board_manifest_install_preflight$;

CREATE TABLE public.board_manifest_install (
  tenant_id uuid NOT NULL,
  source text NOT NULL,
  source_sha256 text NOT NULL,
  portable_board_key text NOT NULL,
  board_id uuid NOT NULL,
  manifest_contract text NOT NULL,
  hash_input_version text NOT NULL,
  source_revision text,
  normalized_hash text NOT NULL,
  managed_snapshot jsonb NOT NULL,
  binding_revision bigint NOT NULL DEFAULT 1,
  applied_by text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT board_manifest_install_pkey
    PRIMARY KEY (tenant_id, source_sha256, portable_board_key),
  CONSTRAINT board_manifest_install_tenant_board_key
    UNIQUE (tenant_id, board_id),
  CONSTRAINT board_manifest_install_task_board_fkey
    FOREIGN KEY (board_id, tenant_id)
    REFERENCES public.task_board (id, tenant_id)
    ON DELETE RESTRICT,
  CONSTRAINT board_manifest_install_source_check
    CHECK (source <> '' AND source = btrim(source)),
  CONSTRAINT board_manifest_install_source_digest_check
    CHECK (source_sha256 = pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(source, 'UTF8')),
      'hex'
    )),
  CONSTRAINT board_manifest_install_source_key_check
    CHECK (portable_board_key = btrim(portable_board_key) AND char_length(portable_board_key) BETWEEN 1 AND 100),
  CONSTRAINT board_manifest_install_contract_check
    CHECK (manifest_contract = 'board-manifest.v1'),
  CONSTRAINT board_manifest_install_hash_input_version_check
    CHECK (hash_input_version = 'board-manifest.v1.hash-input.1'),
  CONSTRAINT board_manifest_install_revision_check
    CHECK (source_revision IS NULL OR char_length(source_revision) BETWEEN 1 AND 10000),
  CONSTRAINT board_manifest_install_normalized_hash_check
    CHECK (normalized_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT board_manifest_install_snapshot_check
    CHECK (jsonb_typeof(managed_snapshot) = 'object'),
  CONSTRAINT board_manifest_install_binding_revision_check
    CHECK (binding_revision > 0),
  CONSTRAINT board_manifest_install_applied_by_check
    CHECK (char_length(applied_by) BETWEEN 1 AND 200)
);

COMMENT ON TABLE public.board_manifest_install IS
  'Current tenant-scoped manifest source and portable Board key binding; managed_snapshot stores canonical managed resource identities and fingerprints, not imported record values or credentials.';
COMMENT ON COLUMN public.board_manifest_install.source_sha256 IS
  'Stored bounded uniqueness key verified against the exact UTF-8 source by a table check. Core also compares source text exactly; a digest collision is a refusal, never a binding match.';
COMMENT ON COLUMN public.board_manifest_install.managed_snapshot IS
  'Canonical managed resource identity snapshot used to detect drift before repeat Apply; excludes record values and credential material.';

ALTER TABLE public.board_manifest_install OWNER TO sara_migration_admin;
ALTER TABLE public.board_manifest_install ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_manifest_install FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.board_manifest_install
FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;
GRANT SELECT, INSERT ON TABLE public.board_manifest_install TO sara_app;
GRANT UPDATE (source_revision, normalized_hash, managed_snapshot, binding_revision, applied_by, applied_at)
  ON TABLE public.board_manifest_install TO sara_app;

CREATE POLICY board_manifest_install_tenant_select_v1
  ON public.board_manifest_install
  FOR SELECT TO sara_app
  USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY board_manifest_install_tenant_insert_v1
  ON public.board_manifest_install
  FOR INSERT TO sara_app
  WITH CHECK (tenant_id = public.app_current_tenant_id());
CREATE POLICY board_manifest_install_tenant_update_v1
  ON public.board_manifest_install
  FOR UPDATE TO sara_app
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());

DO $board_manifest_install_postflight$
DECLARE
  table_state record;
  tenant_policy_count integer;
BEGIN
  SELECT
    pg_catalog.pg_get_userbyid(c.relowner) AS owner_name,
    c.relrowsecurity AS rls_enabled,
    c.relforcerowsecurity AS rls_forced
  INTO table_state
  FROM pg_catalog.pg_class AS c
  WHERE c.oid = 'public.board_manifest_install'::regclass;

  SELECT pg_catalog.count(*)::integer
  INTO tenant_policy_count
  FROM pg_catalog.pg_policy AS policy_row
  WHERE policy_row.polrelid = 'public.board_manifest_install'::regclass
    AND policy_row.polname = ANY (ARRAY[
      'board_manifest_install_tenant_select_v1',
      'board_manifest_install_tenant_insert_v1',
      'board_manifest_install_tenant_update_v1'
    ]::name[])
    AND ('sara_app'::regrole)::oid = ANY (policy_row.polroles);

  IF table_state.owner_name IS DISTINCT FROM 'sara_migration_admin'
    OR table_state.rls_enabled IS DISTINCT FROM true
    OR table_state.rls_forced IS DISTINCT FROM true
    OR tenant_policy_count <> 3
    OR NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_constraint AS constraint_row
      WHERE constraint_row.conrelid = 'public.board_manifest_install'::regclass
        AND constraint_row.conname = 'board_manifest_install_task_board_fkey'
        AND constraint_row.confrelid = 'public.task_board'::regclass
    )
  THEN
    RAISE EXCEPTION 'board manifest install postflight failed: owner, forced RLS or Board FK differs'
      USING ERRCODE = '55000';
  END IF;
END
$board_manifest_install_postflight$;
