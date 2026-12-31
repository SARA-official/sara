-- PPW-102 / Pages-Presentation Wave 1, migration train 13 (slot granted by the Dev Master, 2026-09-28T15:03Z).
-- FINAL VERSION PENDING TRAIN 11-12 REBASE per dev-master condition.
--
-- Artifact identity: one owner-private `artifact_instance` per authored thing (chart, diagram,
-- document, presentation, page) and an append-only `artifact_revision` per captured source state.
-- The owner is always an auth uid inside the tenant (public.user_roles); an absent owner context
-- fails as OWNER_CONTEXT_REQUIRED in Core — never a tenant/admin/AI fallback (spec/02:51).
--
-- Strictly additive: creates only public.artifact_instance and public.artifact_revision; no existing
-- table, column, constraint, policy, grant, index or owner is touched and no row is written. The
-- RLS and grant shape follows V20260919230900__contacts_groups_foundation.sql:8-12 exactly —
-- deny-first REVOKE (extended with the Train 4/5 revoke-from-everyone-then-grant-sara_app-only
-- convention, V20260925000000:428-430, V20260925010000:186-199), owner sara_migration_admin, FORCE
-- RLS. Owner-private sara_app policies follow V20260918040000:111-116
-- (app_can_access_tenant AND owner = app_current_user_id()); the child is authorized through the
-- parent's existence in the owner's own scope, the outbound_send_attempt shape at
-- V20260918040000:93-101. Revision rows are append-only for the runtime: SELECT + INSERT, nothing
-- else (V20260925010000:193-199).
--
-- Composite foreign-key targets are MEASURED before the DDL references them (docs/agent/database.md
-- preflight duty; shape of V20260925000000:87-123): user_roles_user_tenant_unique (schema.sql:31181),
-- agent_session_tenant_id_id_uq (schema.sql:31811), agent_session_run_tenant_session_id_id_uq
-- (schema.sql:31797), agent_session_step_tenant_run_id_id_uq (schema.sql:31804) — every target table
-- is owned by sara_migration_admin (schema.sql:8445, 8598, 8729, 8794, 24163; tenant per the baseline
-- ACL), which is also what keeps RI checks alive under FORCE RLS with sara_app-only policies.
-- Causal identity mirrors agent_subprocess_dispatch (schema.sql:43111-43151): three-part session /
-- (session, run) / (run, step) FKs, ON DELETE RESTRICT, all three groups nullable together.
--
-- public_id carries deliberately NO format CHECK: the format is an open product decision
-- (docs/plans/pages-presentation/ppw-102-v1-mapping.md §5.1). Locking it here would turn the later
-- choice into a DROP+ADD constraint change on a live table; UNIQUE (tenant_id, public_id) is the
-- only promise made.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DO $artifact_identity_preflight$
DECLARE
  actual_owner NAME;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Artifact identity preflight failed: executing role is %, expected sara_migration_admin',
      current_user
      USING ERRCODE = '42501';
  END IF;

  IF to_regprocedure('public.app_can_access_tenant(uuid)') IS NULL
    OR to_regprocedure('public.app_current_user_id()') IS NULL
  THEN
    RAISE EXCEPTION
      'Artifact identity preflight failed: the tenant/user security authority is missing'
      USING ERRCODE = '42883';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_app') THEN
    RAISE EXCEPTION
      'Artifact identity preflight failed: the restricted runtime role sara_app is absent'
      USING ERRCODE = '42704';
  END IF;

  -- Owner and provenance targets: existence, migration-admin ownership, and the exact
  -- (user_id, tenant_id) / (id) identities the composite FKs below require.
  SELECT pg_catalog.pg_get_userbyid(relation.relowner)
  INTO actual_owner
  FROM pg_catalog.pg_class AS relation
  WHERE relation.oid = 'public.user_roles'::regclass;
  IF actual_owner IS DISTINCT FROM 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Artifact identity preflight failed: public.user_roles is owned by %, expected sara_migration_admin',
      actual_owner
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = 'public.user_roles'::regclass
      AND constraint_record.conname = 'user_roles_user_tenant_unique'
      AND constraint_record.contype = 'u'
      AND constraint_record.convalidated
  ) THEN
    RAISE EXCEPTION
      'Artifact identity preflight failed: user_roles (user_id, tenant_id) membership identity is missing'
      USING ERRCODE = '55000';
  END IF;

  FOREACH actual_owner IN ARRAY ARRAY['agent_session', 'agent_session_run', 'agent_session_step']::NAME[]
  LOOP
    IF (
      SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class AS relation
      WHERE relation.oid = ('public.' || actual_owner::TEXT)::regclass
    ) IS DISTINCT FROM 'sara_migration_admin' THEN
      RAISE EXCEPTION
        'Artifact identity preflight failed: public.% is not owned by sara_migration_admin',
        actual_owner
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  -- The three causal composite keys, measured index-by-index (same catalog shape as
  -- V20260925000000:87-113). Missing or invalid means the FK would be unanchorable; abort.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index AS index_record
    JOIN pg_catalog.pg_class AS index_relation ON index_relation.oid = index_record.indexrelid
    WHERE index_record.indrelid = 'public.agent_session'::regclass
      AND index_relation.relname = 'agent_session_tenant_id_id_uq'
      AND index_record.indisunique AND index_record.indisvalid
  ) THEN
    RAISE EXCEPTION
      'Artifact identity preflight failed: agent_session (tenant_id, id) identity is missing'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index AS index_record
    JOIN pg_catalog.pg_class AS index_relation ON index_relation.oid = index_record.indexrelid
    WHERE index_record.indrelid = 'public.agent_session_run'::regclass
      AND index_relation.relname = 'agent_session_run_tenant_session_id_id_uq'
      AND index_record.indisunique AND index_record.indisvalid
  ) THEN
    RAISE EXCEPTION
      'Artifact identity preflight failed: agent_session_run (tenant_id, session_id, id) identity is missing'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index AS index_record
    JOIN pg_catalog.pg_class AS index_relation ON index_relation.oid = index_record.indexrelid
    WHERE index_record.indrelid = 'public.agent_session_step'::regclass
      AND index_relation.relname = 'agent_session_step_tenant_run_id_id_uq'
      AND index_record.indisunique AND index_record.indisvalid
  ) THEN
    RAISE EXCEPTION
      'Artifact identity preflight failed: agent_session_step (tenant_id, run_id, id) identity is missing'
      USING ERRCODE = '55000';
  END IF;

  IF to_regclass('public.artifact_instance') IS NOT NULL
    OR to_regclass('public.artifact_revision') IS NOT NULL
  THEN
    RAISE EXCEPTION
      'Artifact identity preflight failed: an artifact_* relation already exists with an unexpected shape'
      USING ERRCODE = '55000';
  END IF;
END
$artifact_identity_preflight$;

CREATE TABLE public.artifact_instance (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  -- Open-format stable external id; deliberately no regex CHECK (header). Tenant-unique.
  public_id text NOT NULL,
  -- ADR06 owner: an auth uid that currently holds a tenant membership row. Losing that membership
  -- removes the private instance (CASCADE), mirroring board_view_config_owner_tenant_fkey
  -- (V20260925000000:148-151).
  owner_user_id uuid NOT NULL,
  artifact_type text NOT NULL,
  title text NOT NULL,
  summary text,
  -- Points at the revision Core presents as current. Settable in the same transaction that creates
  -- the revision because the FK is deferred (created after artifact_revision below).
  current_revision_id uuid,
  created_by_agent_id uuid,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT artifact_instance_pkey PRIMARY KEY (id),
  CONSTRAINT artifact_instance_tenant_id_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT artifact_instance_tenant_public_id_unique UNIQUE (tenant_id, public_id),
  CONSTRAINT artifact_instance_owner_tenant_fkey
    FOREIGN KEY (owner_user_id, tenant_id)
    REFERENCES public.user_roles (user_id, tenant_id)
    ON DELETE CASCADE,
  CONSTRAINT artifact_instance_created_by_agent_fkey
    FOREIGN KEY (created_by_agent_id)
    REFERENCES public.agent(id)
    ON DELETE SET NULL,
  CONSTRAINT artifact_instance_public_id_check
    CHECK (public_id = btrim(public_id) AND length(public_id) BETWEEN 1 AND 200),
  CONSTRAINT artifact_instance_type_check
    CHECK (artifact_type IN ('chart', 'diagram', 'document', 'presentation', 'page')),
  CONSTRAINT artifact_instance_title_check
    CHECK (title = btrim(title) AND length(title) BETWEEN 1 AND 500),
  CONSTRAINT artifact_instance_summary_check
    CHECK (summary IS NULL OR length(summary) <= 2000)
);

CREATE INDEX artifact_instance_owner_recent_idx
  ON public.artifact_instance (tenant_id, owner_user_id, updated_at DESC, id)
  WHERE deleted_at IS NULL;
CREATE INDEX artifact_instance_type_recent_idx
  ON public.artifact_instance (tenant_id, artifact_type, updated_at DESC, id)
  WHERE deleted_at IS NULL;

CREATE TABLE public.artifact_revision (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  artifact_id uuid NOT NULL,
  revision_number bigint NOT NULL,
  source_schema_version integer NOT NULL,
  -- Same closed vocabulary as object_ref.source_kind (schema.sql:19105), including 'agent_created';
  -- no new source store is introduced (ppw-102 mapping row "Source identity").
  source_kind text NOT NULL,
  source_manifest jsonb NOT NULL DEFAULT '{}'::jsonb,
  source_sha256 text NOT NULL,
  profile_pin text,
  template_pin text,
  locale text,
  -- Causal provenance, three-part and jointly nullable, mirroring agent_subprocess_dispatch
  -- (schema.sql:43111-43151). RESTRICT: deleting a run or step never rewrites captured history.
  causative_session_id uuid,
  causative_run_id uuid,
  causative_step_id uuid,
  created_by_user_id uuid,
  created_by_agent_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT artifact_revision_pkey PRIMARY KEY (id),
  CONSTRAINT artifact_revision_tenant_id_id_unique UNIQUE (tenant_id, id),
  -- Membership anchor for the deferred current-revision FK: (tenant, THIS instance, revision).
  CONSTRAINT artifact_revision_membership_unique UNIQUE (tenant_id, artifact_id, id),
  CONSTRAINT artifact_revision_number_unique
    UNIQUE (tenant_id, artifact_id, revision_number),
  CONSTRAINT artifact_revision_instance_tenant_fkey
    FOREIGN KEY (tenant_id, artifact_id)
    REFERENCES public.artifact_instance (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT artifact_revision_causative_session_fkey
    FOREIGN KEY (tenant_id, causative_session_id)
    REFERENCES public.agent_session (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT artifact_revision_causative_run_fkey
    FOREIGN KEY (tenant_id, causative_session_id, causative_run_id)
    REFERENCES public.agent_session_run (tenant_id, session_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT artifact_revision_causative_step_fkey
    FOREIGN KEY (tenant_id, causative_run_id, causative_step_id)
    REFERENCES public.agent_session_step (tenant_id, run_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT artifact_revision_created_by_user_fkey
    FOREIGN KEY (created_by_user_id)
    REFERENCES public.user_profiles(id)
    ON DELETE SET NULL,
  CONSTRAINT artifact_revision_created_by_agent_fkey
    FOREIGN KEY (created_by_agent_id)
    REFERENCES public.agent(id)
    ON DELETE SET NULL,
  CONSTRAINT artifact_revision_number_positive_check CHECK (revision_number > 0),
  CONSTRAINT artifact_revision_source_schema_positive_check CHECK (source_schema_version > 0),
  CONSTRAINT artifact_revision_source_kind_check
    CHECK (source_kind IN
      ('user_created', 'provider_synced', 'system_created', 'agent_created', 'imported', 'unknown')),
  CONSTRAINT artifact_revision_source_manifest_object_check
    CHECK (jsonb_typeof(source_manifest) = 'object'),
  CONSTRAINT artifact_revision_source_sha256_check
    CHECK (source_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT artifact_revision_pin_bounds_check
    CHECK ((profile_pin IS NULL OR (profile_pin = btrim(profile_pin)
                                      AND length(profile_pin) BETWEEN 1 AND 200))
      AND (template_pin IS NULL OR (template_pin = btrim(template_pin)
                                      AND length(template_pin) BETWEEN 1 AND 200))
      AND (locale IS NULL OR (locale = btrim(locale) AND length(locale) BETWEEN 2 AND 35))),
  CONSTRAINT artifact_revision_causal_shape_check
    CHECK ((causative_session_id IS NULL AND causative_run_id IS NULL AND causative_step_id IS NULL)
      OR (causative_session_id IS NOT NULL AND causative_run_id IS NOT NULL
            AND causative_step_id IS NULL)
      OR (causative_session_id IS NOT NULL AND causative_run_id IS NOT NULL
            AND causative_step_id IS NOT NULL))
);

CREATE INDEX artifact_revision_recent_idx
  ON public.artifact_revision (tenant_id, artifact_id, revision_number DESC);

-- The pointer FK needs its target table to exist, so it is added after artifact_revision; the guard
-- keeps the statement replay-safe inside a rolled-back transaction (V20260925002000:123 idempotency
-- convention). One constraint pins tenant, instance membership and the pointer at once.
DO $artifact_identity_current_revision_fkey$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.artifact_instance'::regclass
      AND conname = 'artifact_instance_current_revision_fkey'
  ) THEN
    ALTER TABLE public.artifact_instance
      ADD CONSTRAINT artifact_instance_current_revision_fkey
      FOREIGN KEY (tenant_id, id, current_revision_id)
      REFERENCES public.artifact_revision (tenant_id, artifact_id, id)
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END
$artifact_identity_current_revision_fkey$;

ALTER TABLE public.artifact_instance OWNER TO sara_migration_admin;
ALTER TABLE public.artifact_revision OWNER TO sara_migration_admin;

COMMENT ON TABLE public.artifact_instance IS
  'PPW-102 artifact identity: owner-private, tenant-unique instance with an open-format public_id and a deferred current-revision pointer; Core enforces OWNER_CONTEXT_REQUIRED, RLS only isolates.';
COMMENT ON TABLE public.artifact_revision IS
  'PPW-102 append-only capture history: one row per immutable source state (sha256 over the source payload, causal session/run/step provenance); runtime holds SELECT+INSERT only.';
COMMENT ON COLUMN public.artifact_instance.public_id IS
  'Stable external identifier; format is an OPEN product decision (ppw-102-v1-mapping §5.1) and intentionally not constrained here.';
COMMENT ON COLUMN public.artifact_instance.current_revision_id IS
  'The revision Core renders as current; FK (tenant, instance, revision) is DEFERRABLE INITIALLY DEFERRED so instance and first revision commit together.';
COMMENT ON COLUMN public.artifact_revision.source_kind IS
  'Vocabulary mirrors object_ref.source_kind (schema.sql:19105); source identity reuses asset_sources/object_ref, no new source store.';

DO $artifact_identity_rls$
DECLARE
  relation_name text;
BEGIN
  -- Deny first, uniformly; the per-table positive grants and owner-private policies follow below.
  FOREACH relation_name IN ARRAY ARRAY['artifact_instance', 'artifact_revision'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', relation_name);
    EXECUTE format(
      'REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role, sara_app',
      relation_name
    );
  END LOOP;
END
$artifact_identity_rls$;

-- Instance: owner-private tenant scope, the outbound_draft predicate (V20260918040000:111-113).
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.artifact_instance;
CREATE POLICY sara_app_tenant_isolation ON public.artifact_instance
  FOR ALL TO sara_app
  USING (
    public.app_can_access_tenant(tenant_id)
    AND owner_user_id = public.app_current_user_id()
  )
  WITH CHECK (
    public.app_can_access_tenant(tenant_id)
    AND owner_user_id = public.app_current_user_id()
  );

-- Revision: child, authorized over the parent instance's owner row
-- (outbound_send_attempt exists-over-parent shape, V20260918040000:93-101, plus the owner pair).
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.artifact_revision;
CREATE POLICY sara_app_tenant_isolation ON public.artifact_revision
  FOR ALL TO sara_app
  USING (EXISTS (
    SELECT 1 FROM public.artifact_instance parent_instance
    WHERE parent_instance.tenant_id = artifact_revision.tenant_id
      AND parent_instance.id = artifact_revision.artifact_id
      AND public.app_can_access_tenant(parent_instance.tenant_id)
      AND parent_instance.owner_user_id = public.app_current_user_id()
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.artifact_instance parent_instance
    WHERE parent_instance.tenant_id = artifact_revision.tenant_id
      AND parent_instance.id = artifact_revision.artifact_id
      AND public.app_can_access_tenant(parent_instance.tenant_id)
      AND parent_instance.owner_user_id = public.app_current_user_id()
  ));

-- Instance: full CRUD for the owning user through Core. Revision: append-only for the runtime —
-- SELECT + INSERT only, no UPDATE, no DELETE (V20260925010000:193-199); history survives only via
-- the instance CASCADE.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.artifact_instance TO sara_app;
GRANT SELECT, INSERT ON TABLE public.artifact_revision TO sara_app;

DO $artifact_identity_postcheck$
DECLARE
  observed INTEGER;
BEGIN
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_class AS relation
  WHERE relation.oid IN ('public.artifact_instance'::regclass, 'public.artifact_revision'::regclass)
    AND relation.relrowsecurity
    AND relation.relforcerowsecurity
    AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin';
  IF observed <> 2 THEN
    RAISE EXCEPTION 'Artifact identity postcheck failed: % of 2 tables are owner-and-forced', observed
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conname = 'artifact_instance_current_revision_fkey'
      AND constraint_record.condeferrable AND constraint_record.condeferred
  ) THEN
    RAISE EXCEPTION 'Artifact identity postcheck failed: the current-revision FK is not deferred'
      USING ERRCODE = '55000';
  END IF;

  IF NOT pg_catalog.has_table_privilege('sara_app', 'public.artifact_instance', 'DELETE')
    OR NOT pg_catalog.has_table_privilege('sara_app', 'public.artifact_revision', 'INSERT')
    OR pg_catalog.has_table_privilege('sara_app', 'public.artifact_revision', 'UPDATE')
    OR pg_catalog.has_table_privilege('sara_app', 'public.artifact_revision', 'DELETE')
    OR pg_catalog.has_table_privilege('anon', 'public.artifact_instance', 'SELECT')
    OR pg_catalog.has_table_privilege('authenticated', 'public.artifact_revision', 'SELECT')
    OR pg_catalog.has_table_privilege('service_role', 'public.artifact_instance', 'SELECT')
  THEN
    RAISE EXCEPTION 'Artifact identity postcheck failed: table grants differ from the reviewed shape'
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_policy AS policy
  WHERE policy.polrelid IN ('public.artifact_instance'::regclass, 'public.artifact_revision'::regclass)
    AND policy.polname = 'sara_app_tenant_isolation';
  IF observed <> 2 THEN
    RAISE EXCEPTION 'Artifact identity postcheck failed: % isolation policies, expected 2', observed
      USING ERRCODE = '55000';
  END IF;
END
$artifact_identity_postcheck$;
