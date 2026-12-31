-- =============================================================================
-- Migration train 4 (2026-09-25): BRD5 saved Board views.
-- =============================================================================
--
-- MVP identity decision (Dev Master, 2026-09-24 22:21Z): public.board_view_config is the
-- canonical saved-view store, keyed by (tenant_id, board_id, key). This deliberately creates a
-- second identity beside the BRD2 system-only public.board_view table because that table and its
-- ACL are owned and pinned by supabase_admin. This migration neither reads nor references
-- public.board_view. BRD2 guarantees exactly one legacy-kanban view per task_board; the isolated
-- verification suite compares that legacy identity with this migration's one-row-per-task_board
-- backfill. Core resolves legacy manual positions at read time by joining both stores on
-- (tenant_id, board_id, key). Custom saved views are query-sorted in V1; manual positions remain
-- legacy-only until the separately reviewed identity convergence.
--
-- The table carries the strict configuration JSON independently from its physical CAS revision.
-- config_json.schema_version and config_json.config_version version the wire format;
-- config_revision serializes saved-state writes; public.board_view.version remains the unrelated
-- legacy manual-position revision.
--
-- Runtime authority remains in Core. RLS supplies tenant isolation but does not decide whether an
-- actor may publish a shared view or change a default. sara_app receives CRUD, while browser and
-- platform roles receive no table access. Private rows name a tenant-qualified active membership
-- identity from public.user_roles; shared rows are unowned. Legacy users without that membership
-- cannot own private views. One active shared default and one active private default per user are
-- enforced structurally.
--
-- The legacy row is derived from public.task_board, which is migration-admin-owned and
-- triggerable. A deferred trigger creates the same row for future Boards. The table reuses Train
-- 1's deferred, transaction-idempotent board_query_epoch trigger; no second epoch framework is
-- introduced.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- Avoid upgrading a weaker lock after the preflight while concurrent Board writes are active.
LOCK TABLE public.task_board IN ACCESS EXCLUSIVE MODE;

DO $board_view_config_preflight$
DECLARE
  actual_owner NAME;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Board view config preflight failed: executing role is %, expected sara_migration_admin',
      current_user
      USING ERRCODE = '42501';
  END IF;

  IF to_regprocedure('public.app_can_access_tenant(uuid)') IS NULL THEN
    RAISE EXCEPTION
      'Board view config preflight failed: the tenant security authority is missing'
      USING ERRCODE = '42883';
  END IF;

  IF to_regprocedure('public.board_query_epoch_bump_trigger_v1()') IS NULL THEN
    RAISE EXCEPTION
      'Board view config preflight failed: migration train 1 epoch trigger is missing'
      USING ERRCODE = '42883';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_app') THEN
    RAISE EXCEPTION
      'Board view config preflight failed: the restricted runtime role sara_app is absent'
      USING ERRCODE = '42704';
  END IF;

  FOREACH actual_owner IN ARRAY ARRAY['task_board', 'user_roles']::NAME[]
  LOOP
    IF to_regclass('public.' || actual_owner::TEXT) IS NULL THEN
      RAISE EXCEPTION
        'Board view config preflight failed: required relation public.% is missing', actual_owner
        USING ERRCODE = '42P01';
    END IF;

    IF (
      SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class AS relation
      WHERE relation.oid = ('public.' || actual_owner::TEXT)::regclass
    ) IS DISTINCT FROM 'sara_migration_admin' THEN
      RAISE EXCEPTION
        'Board view config preflight failed: public.% is not owned by sara_migration_admin',
        actual_owner
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index AS index_record
    JOIN pg_catalog.pg_class AS index_relation ON index_relation.oid = index_record.indexrelid
    WHERE index_record.indrelid = 'public.task_board'::regclass
      AND index_relation.relname = 'uq_task_board_id_tenant'
      AND index_record.indisunique
      AND index_record.indisvalid
  ) THEN
    RAISE EXCEPTION
      'Board view config preflight failed: task_board (id, tenant_id) identity is missing'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index AS index_record
    JOIN pg_catalog.pg_class AS index_relation ON index_relation.oid = index_record.indexrelid
    WHERE index_record.indrelid = 'public.user_roles'::regclass
      AND index_relation.relname = 'user_roles_user_tenant_unique'
      AND index_record.indisunique
      AND index_record.indisvalid
  ) THEN
    RAISE EXCEPTION
      'Board view config preflight failed: tenant membership identity is missing'
      USING ERRCODE = '55000';
  END IF;

  IF to_regclass('public.board_view_config') IS NOT NULL AND (
    SELECT pg_catalog.pg_get_userbyid(relation.relowner)
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = to_regclass('public.board_view_config')
  ) IS DISTINCT FROM 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Board view config preflight failed: existing table has an unexpected owner'
      USING ERRCODE = '42501';
  END IF;
END
$board_view_config_preflight$;

CREATE TABLE IF NOT EXISTS public.board_view_config (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  board_id UUID NOT NULL,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  view_type TEXT NOT NULL,
  config_json JSONB NOT NULL,
  config_revision BIGINT NOT NULL DEFAULT 1,
  visibility TEXT NOT NULL DEFAULT 'shared',
  owner_user_id UUID,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT board_view_config_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT board_view_config_identity_unique UNIQUE (tenant_id, board_id, key),
  CONSTRAINT board_view_config_board_tenant_fkey
    FOREIGN KEY (board_id, tenant_id)
    REFERENCES public.task_board (id, tenant_id)
    ON DELETE CASCADE,
  CONSTRAINT board_view_config_owner_tenant_fkey
    FOREIGN KEY (owner_user_id, tenant_id)
    REFERENCES public.user_roles (user_id, tenant_id)
    ON DELETE CASCADE,
  CONSTRAINT board_view_config_key_check CHECK (
    key = btrim(key)
    AND length(key) BETWEEN 1 AND 200
    AND key !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  ),
  CONSTRAINT board_view_config_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT board_view_config_type_check CHECK (view_type IN ('kanban', 'table', 'list')),
  CONSTRAINT board_view_config_json_object_check CHECK (jsonb_typeof(config_json) = 'object'),
  CONSTRAINT board_view_config_json_version_check CHECK (
    jsonb_typeof(config_json -> 'schema_version') = 'number'
    AND (config_json ->> 'schema_version') ~ '^[1-9][0-9]*$'
    AND jsonb_typeof(config_json -> 'config_version') = 'number'
    AND (config_json ->> 'config_version') ~ '^[1-9][0-9]*$'
  ),
  CONSTRAINT board_view_config_json_type_check CHECK (
    config_json ? 'view_type' AND config_json ->> 'view_type' = view_type
  ),
  CONSTRAINT board_view_config_board_scope_check CHECK (
    config_json #>> '{query,scope,board_id}' = board_id::TEXT
  ),
  CONSTRAINT board_view_config_revision_positive_check CHECK (config_revision > 0),
  CONSTRAINT board_view_config_visibility_check CHECK (visibility IN ('private', 'shared')),
  CONSTRAINT board_view_config_owner_check CHECK (
    (visibility = 'private' AND owner_user_id IS NOT NULL)
    OR (visibility = 'shared' AND owner_user_id IS NULL)
  ),
  CONSTRAINT board_view_config_archived_default_check CHECK (
    archived_at IS NULL OR NOT is_default
  ),
  CONSTRAINT board_view_config_order_mode_check CHECK (
    (key = 'legacy-kanban' AND config_json ->> 'order_mode' = 'manual')
    OR (key <> 'legacy-kanban' AND config_json ->> 'order_mode' = 'sorted')
  ),
  CONSTRAINT board_view_config_legacy_shape_check CHECK (
    key <> 'legacy-kanban'
    OR (
      view_type = 'kanban'
      AND visibility = 'shared'
      AND owner_user_id IS NULL
      AND archived_at IS NULL
    )
  )
);

ALTER TABLE public.board_view_config OWNER TO sara_migration_admin;

CREATE UNIQUE INDEX IF NOT EXISTS board_view_config_shared_default_unique
  ON public.board_view_config (tenant_id, board_id)
  WHERE visibility = 'shared' AND is_default AND archived_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS board_view_config_private_default_unique
  ON public.board_view_config (tenant_id, board_id, owner_user_id)
  WHERE visibility = 'private' AND is_default AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS board_view_config_board_lookup_idx
  ON public.board_view_config (
    tenant_id,
    board_id,
    visibility,
    archived_at,
    updated_at DESC,
    id
  );

CREATE INDEX IF NOT EXISTS board_view_config_private_owner_lookup_idx
  ON public.board_view_config (
    tenant_id,
    owner_user_id,
    archived_at,
    updated_at DESC,
    id
  )
  WHERE visibility = 'private';

CREATE OR REPLACE FUNCTION public.board_view_config_before_update_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $board_view_config_before_update$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.board_id IS DISTINCT FROM OLD.board_id
    OR NEW.key IS DISTINCT FROM OLD.key
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'Board view config identity is immutable'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.config_revision IS DISTINCT FROM OLD.config_revision + 1 THEN
    RAISE EXCEPTION 'Board view config revision must advance by exactly one'
      USING ERRCODE = '40001';
  END IF;

  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$board_view_config_before_update$;

CREATE OR REPLACE FUNCTION public.board_view_config_before_delete_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $board_view_config_before_delete$
BEGIN
  IF OLD.key = 'legacy-kanban' AND pg_trigger_depth() <= 1 THEN
    RAISE EXCEPTION 'The legacy Board view config can only be removed with its Board'
      USING ERRCODE = '23514';
  END IF;

  RETURN OLD;
END;
$board_view_config_before_delete$;

CREATE OR REPLACE FUNCTION public.board_view_config_ensure_legacy_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $board_view_config_ensure_legacy$
BEGIN
  INSERT INTO public.board_view_config (
    tenant_id,
    board_id,
    key,
    name,
    view_type,
    config_json,
    config_revision,
    visibility,
    owner_user_id,
    is_default,
    archived_at
  ) VALUES (
    NEW.tenant_id,
    NEW.id,
    'legacy-kanban',
    'Kanban',
    'kanban',
    pg_catalog.jsonb_build_object(
      'view_type', 'kanban',
      'schema_version', 1,
      'config_version', 1,
      'query', pg_catalog.jsonb_build_object(
        'scope', pg_catalog.jsonb_build_object(
          'entity_type_key', 'task',
          'board_id', NEW.id
        ),
        'filter', NULL,
        'sort', '[]'::JSONB
      ),
      'order_mode', 'manual',
      'grouping', NULL,
      'visible_fields', '[]'::JSONB,
      'card_fields', '[]'::JSONB,
      'column_layout', '[]'::JSONB,
      'density', 'comfortable',
      'metrics', '[]'::JSONB,
      'hidden_group_keys', '[]'::JSONB,
      'show_empty_groups', FALSE
    ),
    1,
    'shared',
    NULL,
    TRUE,
    NULL
  )
  ON CONFLICT (tenant_id, board_id, key) DO NOTHING;

  RETURN NULL;
END;
$board_view_config_ensure_legacy$;

ALTER FUNCTION public.board_view_config_before_update_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.board_view_config_before_delete_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.board_view_config_ensure_legacy_v1() OWNER TO sara_migration_admin;

REVOKE ALL ON FUNCTION public.board_view_config_before_update_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
REVOKE ALL ON FUNCTION public.board_view_config_before_delete_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
REVOKE ALL ON FUNCTION public.board_view_config_ensure_legacy_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- The migration role owns both tables but FORCE RLS would otherwise hide source rows or reject a
-- replay backfill. Lift FORCE only inside this transaction, populate the config table, prove one
-- row per Board, then restore it on both tables.
ALTER TABLE public.task_board NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.board_view_config NO FORCE ROW LEVEL SECURITY;

INSERT INTO public.board_view_config (
  tenant_id,
  board_id,
  key,
  name,
  view_type,
  config_json,
  config_revision,
  visibility,
  owner_user_id,
  is_default,
  archived_at
)
SELECT
  board_record.tenant_id,
  board_record.id,
  'legacy-kanban',
  'Kanban',
  'kanban',
  pg_catalog.jsonb_build_object(
    'view_type', 'kanban',
    'schema_version', 1,
    'config_version', 1,
    'query', pg_catalog.jsonb_build_object(
      'scope', pg_catalog.jsonb_build_object(
        'entity_type_key', 'task',
        'board_id', board_record.id
      ),
      'filter', NULL,
      'sort', '[]'::JSONB
    ),
    'order_mode', 'manual',
    'grouping', NULL,
    'visible_fields', '[]'::JSONB,
    'card_fields', '[]'::JSONB,
    'column_layout', '[]'::JSONB,
    'density', 'comfortable',
    'metrics', '[]'::JSONB,
    'hidden_group_keys', '[]'::JSONB,
    'show_empty_groups', FALSE
  ),
  1,
  'shared',
  NULL,
  TRUE,
  NULL
FROM public.task_board AS board_record
ON CONFLICT (tenant_id, board_id, key) DO NOTHING;

DO $board_view_config_backfill_postcheck$
DECLARE
  board_count BIGINT;
  legacy_count BIGINT;
  missing_count BIGINT;
BEGIN
  SELECT count(*) INTO board_count FROM public.task_board;
  SELECT count(*)
  INTO legacy_count
  FROM public.board_view_config
  WHERE key = 'legacy-kanban';
  SELECT count(*)
  INTO missing_count
  FROM public.task_board AS board_record
  LEFT JOIN public.board_view_config AS view_config
    ON view_config.tenant_id = board_record.tenant_id
   AND view_config.board_id = board_record.id
   AND view_config.key = 'legacy-kanban'
  WHERE view_config.id IS NULL;

  IF legacy_count <> board_count OR missing_count <> 0 THEN
    RAISE EXCEPTION
      'Board view config backfill failed: % Boards, % legacy configs, % missing',
      board_count, legacy_count, missing_count
      USING ERRCODE = '55000';
  END IF;
END
$board_view_config_backfill_postcheck$;

ALTER TABLE public.task_board FORCE ROW LEVEL SECURITY;

ALTER TABLE public.board_view_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_view_config FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.board_view_config
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.board_view_config TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.board_view_config;
CREATE POLICY sara_app_tenant_isolation ON public.board_view_config
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP TRIGGER IF EXISTS board_view_config_before_update ON public.board_view_config;
CREATE TRIGGER board_view_config_before_update
  BEFORE UPDATE ON public.board_view_config
  FOR EACH ROW
  EXECUTE FUNCTION public.board_view_config_before_update_v1();

DROP TRIGGER IF EXISTS board_view_config_before_delete ON public.board_view_config;
CREATE TRIGGER board_view_config_before_delete
  BEFORE DELETE ON public.board_view_config
  FOR EACH ROW
  EXECUTE FUNCTION public.board_view_config_before_delete_v1();

DROP TRIGGER IF EXISTS board_view_config_ensure_legacy ON public.task_board;
CREATE CONSTRAINT TRIGGER board_view_config_ensure_legacy
  AFTER INSERT ON public.task_board
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.board_view_config_ensure_legacy_v1();

DROP TRIGGER IF EXISTS board_query_epoch_bump ON public.board_view_config;
CREATE CONSTRAINT TRIGGER board_query_epoch_bump
  AFTER INSERT OR UPDATE OR DELETE ON public.board_view_config
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.board_query_epoch_bump_trigger_v1();

COMMENT ON TABLE public.board_view_config IS
  'BRD5 MVP saved-view identity and versioned configuration; custom rows are query-sorted, while legacy-kanban resolves manual positions through board_view by tenant, Board and key.';
COMMENT ON COLUMN public.board_view_config.config_json IS
  'Strict Board view contract payload; schema_version and config_version are format versions, separate from config_revision.';
COMMENT ON COLUMN public.board_view_config.config_revision IS
  'Positive physical CAS revision; every update must advance it by exactly one.';
COMMENT ON COLUMN public.board_view_config.visibility IS
  'Core-authorized sharing scope: private rows are owned, shared rows are unowned; tenant RLS does not replace that authorization.';

DO $board_view_config_postcheck$
DECLARE
  observed INTEGER;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = 'public.board_view_config'::regclass
      AND relation.relkind = 'r'
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
      AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'Board view config postcheck failed: table owner or forced RLS differs'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = 'public.task_board'::regclass
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'Board view config postcheck failed: task_board did not regain FORCE RLS'
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_policy AS policy
  WHERE policy.polrelid = 'public.board_view_config'::regclass
    AND policy.polname = 'sara_app_tenant_isolation'
    AND policy.polcmd = '*'
    AND policy.polpermissive
    AND policy.polroles = ARRAY[(SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'sara_app')]::OID[]
    AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, TRUE) =
        'app_can_access_tenant(tenant_id)'
    AND pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid, TRUE) =
        'app_can_access_tenant(tenant_id)';

  IF observed <> 1 OR (
    SELECT count(*)
    FROM pg_catalog.pg_policy AS policy
    WHERE policy.polrelid = 'public.board_view_config'::regclass
  ) <> 1 THEN
    RAISE EXCEPTION 'Board view config postcheck failed: tenant policy differs'
      USING ERRCODE = '55000';
  END IF;

  IF NOT pg_catalog.has_table_privilege('sara_app', 'public.board_view_config', 'SELECT')
    OR NOT pg_catalog.has_table_privilege('sara_app', 'public.board_view_config', 'INSERT')
    OR NOT pg_catalog.has_table_privilege('sara_app', 'public.board_view_config', 'UPDATE')
    OR NOT pg_catalog.has_table_privilege('sara_app', 'public.board_view_config', 'DELETE')
    OR pg_catalog.has_table_privilege('sara_app', 'public.board_view_config', 'TRUNCATE')
    OR pg_catalog.has_table_privilege('service_role', 'public.board_view_config', 'SELECT')
    OR pg_catalog.has_table_privilege('anon', 'public.board_view_config', 'SELECT')
    OR pg_catalog.has_table_privilege('authenticated', 'public.board_view_config', 'SELECT')
  THEN
    RAISE EXCEPTION 'Board view config postcheck failed: table grants differ'
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_proc AS routine
  WHERE routine.oid IN (
      'public.board_view_config_before_update_v1()'::regprocedure,
      'public.board_view_config_before_delete_v1()'::regprocedure,
      'public.board_view_config_ensure_legacy_v1()'::regprocedure
    )
    AND pg_catalog.pg_get_userbyid(routine.proowner) = 'sara_migration_admin'
    AND NOT routine.prosecdef
    AND routine.proconfig = ARRAY['search_path=pg_catalog, public']::TEXT[];

  IF observed <> 3 THEN
    RAISE EXCEPTION 'Board view config postcheck failed: function authority differs'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger AS trigger_record
    WHERE trigger_record.tgrelid = 'public.board_view_config'::regclass
      AND trigger_record.tgname = 'board_view_config_before_delete'
      AND trigger_record.tgfoid = 'public.board_view_config_before_delete_v1()'::regprocedure
      AND NOT trigger_record.tgisinternal
      AND NOT trigger_record.tgdeferrable
      AND trigger_record.tgenabled = 'O'
      AND (trigger_record.tgtype & 11) = 11
  ) THEN
    RAISE EXCEPTION 'Board view config postcheck failed: legacy delete guard is missing'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger AS trigger_record
    WHERE trigger_record.tgrelid = 'public.task_board'::regclass
      AND trigger_record.tgname = 'board_view_config_ensure_legacy'
      AND trigger_record.tgfoid = 'public.board_view_config_ensure_legacy_v1()'::regprocedure
      AND trigger_record.tgconstraint <> 0
      AND trigger_record.tgdeferrable
      AND trigger_record.tginitdeferred
      AND trigger_record.tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'Board view config postcheck failed: future-Board trigger is missing'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger AS trigger_record
    WHERE trigger_record.tgrelid = 'public.board_view_config'::regclass
      AND trigger_record.tgname = 'board_query_epoch_bump'
      AND trigger_record.tgfoid = 'public.board_query_epoch_bump_trigger_v1()'::regprocedure
      AND trigger_record.tgconstraint <> 0
      AND trigger_record.tgdeferrable
      AND trigger_record.tginitdeferred
      AND trigger_record.tgenabled = 'O'
      AND (trigger_record.tgtype & 29) = 29
  ) THEN
    RAISE EXCEPTION 'Board view config postcheck failed: query epoch trigger is missing'
      USING ERRCODE = '55000';
  END IF;
END
$board_view_config_postcheck$;
