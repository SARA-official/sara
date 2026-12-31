-- =============================================================================
-- Migration train 8: Board primary entity type binding (CB-GENERIC, database delta 1).
-- =============================================================================
--
-- Version V20260925224500 is a real UTC instant (2026-09-25 22:45Z), strictly above the measured head of
-- dev (V20260925010000__plugin_grants_epoch_settings.sql). The derived artifacts (expected history,
-- its lib.test.mjs pins, the semantic inventory) are regenerated alongside it.
--
-- Adds to public.task_board:
--   * primary_entity_type_id UUID, NULLABLE, with the tenant-composite foreign key
--     (tenant_id, primary_entity_type_id) -> public.entity_type_definition (tenant_id, id);
--   * version BIGINT NOT NULL DEFAULT 1, CHECK (version > 0): the canonical Board DTO's generic,
--     server-owned revision (spec/model-and-fields.md "Add a canonical Board DTO with id,
--     tenant_id, name, primary_entity_type_id, default_view_id, version, archived_at").
-- Re-seeds the native Task entity type for every tenant that lacks it, and binds every existing
-- Board to its tenant's native Task type.
--
-- -----------------------------------------------------------------------------
-- Measured ownership (database/schema-v1/schema.sql, scripts/db-v1/owner-transition-scope.mjs).
-- -----------------------------------------------------------------------------
--   public.task_board              baseline owner postgres (schema.sql:21974), transferred to
--                                  sara_migration_admin by the Schema V1 owner transition (it is
--                                  not in VERIFY_PINNED_RELATIONS); V20260925000000 already requires
--                                  that owner in its preflight. Re-measured below.
--   public.entity_type_definition  sara_migration_admin (schema.sql:15676; B1).
--   public.entity_field_definition sara_migration_admin (B2).
--   public.tenant                  sara_migration_admin (schema.sql:22278).
--   public.board_membership        supabase_admin (schema.sql:13190). Read only, never altered.
--
-- -----------------------------------------------------------------------------
-- Decision 1: the native Task re-seed, and why there is no tenant initializer.
-- -----------------------------------------------------------------------------
-- BRD3 slice 1 (V20260921190000) seeded the native types in an anonymous DO block for the tenants
-- that existed then; slice 2 (V20260921190100) seeded their native fields and set title_field_id
-- the same way. Neither left a callable function and neither installed a tenant initializer, and
-- Core creates only custom types (EntitySchemaService.createEntityType). Every tenant created after
-- slice 1 therefore has no native Task type.
--
-- This migration replicates the Task row of both seeds exactly -- the slice 1 entity type row and
-- the six slice 2 native field rows plus title_field_id -- for every tenant that has no system
-- entity type backed by object type 'task'. It inserts only; no existing row is rewritten
-- (ON CONFLICT DO NOTHING, and fields and title only for the types created here). Only Task is
-- re-seeded: it is the one type every Board binds to. The other ten native types stay missing for
-- post-slice-1 tenants and are reported, not silently widened into this migration.
--
-- A tenant initializer (AFTER INSERT ON public.tenant) is deliberately NOT installed, although
-- public.tenant is migration-admin-owned and would permit it:
--   * there is no callable slice 1/2 seed function to hook; the initializer would be a third copy
--     of the registry in SQL;
--   * measured: BoardQueryCompiler.integration.test.ts, BoardQueryCompiler.crossTenant.integration
--     .test.ts and BoardQueryCompiler.semanticParity.integration.test.ts insert a fresh tenant and
--     then their own system 'task' entity type; an initializer turns each into a 23505 on
--     entity_type_definition_tenant_key_unique;
--   * a definer initializer would need new trigger-only owner policies on entity_type_definition
--     and entity_field_definition.
-- Consequence, stated: a tenant created after this migration has no native Task type until Core
-- (CB-GENERIC Board creation) ensures it or a later migration re-runs this seed.
--
-- -----------------------------------------------------------------------------
-- Decision 2: primary_entity_type_id stays NULLABLE in this train.
-- -----------------------------------------------------------------------------
-- The backfill is proven complete in this same transaction: a guard aborts the migration if any
-- Board is left unbound, so every Board that exists at commit is bound. NOT NULL is nevertheless
-- not declared, because it would bind inserts this migration does not control:
--   * with no tenant initializer (decision 1), a Board inserted for a post-migration tenant has no
--     Task type to bind to; measured, the three integration suites above insert task_board rows
--     before their tenant has any entity type;
--   * the running Core builds do not know the column; they get the default trigger below, which
--     cannot resolve a type for a role that may not read entity_type_definition (service_role).
-- NOT NULL becomes a one-statement follow-up once Core writes the column on every insert and the
-- tenant Task type is guaranteed. Clearing a bound value is refused by the guard trigger, so a
-- bound Board cannot become unbound.
--
-- Legacy inserts are bound by task_board_primary_entity_type_default (BEFORE INSERT, SECURITY
-- INVOKER): when the insert names no type, it resolves the tenant's system Task type -- the legacy
-- Board API is Task-only -- if the inserting role may read entity_type_definition; otherwise the
-- column stays NULL. It never fails an insert.
--
-- -----------------------------------------------------------------------------
-- Decision 3: immutability once memberships exist is enforced HERE, on task_board.
-- -----------------------------------------------------------------------------
-- The rule reads public.board_membership, which is supabase_admin-owned; no trigger is created on
-- it. task_board_primary_entity_type_guard (BEFORE UPDATE on task_board) is SECURITY INVOKER and
-- reads board_membership as the caller. That is sound only for a caller guaranteed to see every
-- membership of the Board, so the guard first requires one of:
--   * sara_app with app_can_access_tenant(tenant_id) -- exactly the predicate of board_membership's
--     only policy (sara_app_tenant_isolation), and sara_app holds SELECT on it (schema.sql:65363);
--   * a role with rolsuper or rolbypassrls.
-- Any other role changing the primary type is refused with 42501 by that visibility check rather
-- than evaluated against a membership set it may not see (fail closed). service_role is NOT caught
-- by the visibility check: it has rolbypassrls. It is refused one step later, when the guard reads
-- board_membership, with 42501 "permission denied for table board_membership", because it holds no
-- grant there (schema.sql:65362-65363 grant only postgres and sara_app). That refusal therefore
-- depends on the grant set; if board_membership ever gains a service_role SELECT, service_role is
-- evaluated normally (it sees every row), and the smoke's message match reports the change.
--
-- Rules, once a primary type is involved:
--   * bound -> NULL is always refused (23514);
--   * with at least one board_membership row (any effect), the type is immutable (23514), except
--     NULL -> the tenant's system Task type: every membership is a Task today
--     (board_membership_validate_object_ref_v1 requires object_ref.object_type = 'task'), so that
--     transition only completes a legacy binding;
--   * with no membership row, the type may change; the foreign key keeps it in the Board's tenant.
-- Race: a membership insert takes FOR KEY SHARE on its Board through board_membership's foreign key,
-- which does not conflict with the FOR NO KEY UPDATE of a plain task_board UPDATE. The guard
-- therefore locks its own row FOR UPDATE before counting memberships, which waits for in-flight
-- membership inserts; under READ COMMITTED the following count then sees them.
--
-- What immutability does NOT mean: it freezes the Board's type once memberships exist; it does not
-- prove that every member object is of that type. The database checks membership only as "a Task
-- object_ref" (board_membership_validate_object_ref_v1, supabase_admin-owned). CB-GENERIC Core must
-- enforce that each membership's object matches the Board's primary type at the service boundary.
--
-- A later migration that makes the column NOT NULL, or backfills or rebinds it, must drop or disable
-- task_board_primary_entity_type_guard (and task_board_version_stamp, unless its backfill is meant
-- to advance version) around its own backfill, as this file does with DROP TRIGGER before its
-- backfill and CREATE TRIGGER after it. Otherwise the migration role is refused by the guard's
-- visibility check (42501) on every Board it rebinds.
--
-- -----------------------------------------------------------------------------
-- Decision 4: the generic version, and no default_view_id column.
-- -----------------------------------------------------------------------------
-- version is server-owned, in the value_revision shape of V20260925002000: BEFORE INSERT stamps 1,
-- BEFORE UPDATE stamps OLD + 1 on every update, whatever the client supplied. Legacy writers that
-- do not know the column still advance it, so it is a sound expected-version token. It is
-- monotonic, not dense. Existing Boards start at 1: the stamp is installed after the backfill.
--
-- The plan's "optional default view binding" is not a column here. board_view_config already holds
-- the one shared default per Board structurally (board_view_config_shared_default_unique), keyed by
-- (tenant_id, board_id); a second copy on task_board would be two sources of truth for one fact. The
-- canonical DTO derives default_view_id from it.
--
-- -----------------------------------------------------------------------------
-- Apply notes.
-- -----------------------------------------------------------------------------
-- One transaction. public.tenant, public.entity_type_definition, public.entity_field_definition and
-- public.task_board are locked ACCESS EXCLUSIVE in ONE statement, before any read and before any
-- other lock, and held to commit. Every later statement (the NO FORCE / FORCE flips, ADD COLUMN, ADD
-- CONSTRAINT, DISABLE TRIGGER) needs at most that lock, so no lock is upgraded mid-migration. Taking
-- them one at a time, with the later ALTERs upgrading, can deadlock against Core: for example
-- EntitySchemaService.addField locks an entity_type_definition row FOR UPDATE and then reads
-- task_board. That ordering covers addField/createField only. EntitySchemaService.updateField and
-- archiveField lock the entity_field_definition row first and the entity_type_definition row
-- second, the reverse of this LOCK, so one of them running during the lock window can still
-- deadlock with this migration. PostgreSQL's detector then aborts one side (40P01) and nothing is
-- half-applied, so it heals itself: apply at a quiet moment, and on 40P01 simply retry.
-- The re-seed cannot miss a tenant created concurrently, and the backfill and the guard
-- installation see one Board set. tenant, task_board, entity_type_definition and
-- entity_field_definition are FORCE RLS with sara_app-only policies, so the migration role reads
-- and writes nothing unless FORCE is lifted: the BRD3 bracket (NO FORCE, write, prove, FORCE) is
-- reused, and the postcheck proves every flag is back. trg_task_board_updated_at is disabled for
-- the backfill UPDATE only and re-enabled before commit, so the binding does not rewrite every
-- Board's updated_at (the Board list sorts by it). The deferred board_query_epoch_bump trigger on
-- task_board still fires for the backfill; advancing each affected tenant's epoch is correct.
--
-- The foreign key is added NOT VALID before the backfill and VALIDATEd after it, per the plan's
-- staged-FK rule. Protection state (owner, RLS flags, table ACL, column ACLs, policy set) of the
-- five touched relations is captured before any change and compared after: no grant, policy or
-- flag may differ. There is no table REVOKE (a table REVOKE also deletes column grants) and no
-- GRANT; sara_app's existing table-level SELECT, INSERT, UPDATE, DELETE on task_board covers both
-- new columns.
--
-- Additive only. Every statement is idempotent: a second execution creates no type and no field,
-- binds no Board (its receipt reports 0 bound by that execution), changes no version and no
-- updated_at, and leaves every catalog object in the same shape. Only this file's own trigger
-- DROP/CREATE and the FORCE bracket run again, and they end in the same catalog state.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $board_primary_entity_type_preflight$
DECLARE
  relation_name TEXT;
  actual_owner NAME;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Board primary entity type preflight failed: executing role is %, expected sara_migration_admin',
      current_user
      USING ERRCODE = '42501';
  END IF;

  IF to_regprocedure('public.app_can_access_tenant(uuid)') IS NULL THEN
    RAISE EXCEPTION
      'Board primary entity type preflight failed: the tenant security authority is missing'
      USING ERRCODE = '42883';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_app') THEN
    RAISE EXCEPTION
      'Board primary entity type preflight failed: the restricted runtime role sara_app is absent'
      USING ERRCODE = '42704';
  END IF;

  FOREACH relation_name IN ARRAY ARRAY[
    'task_board',
    'entity_type_definition',
    'entity_field_definition',
    'tenant'
  ]
  LOOP
    IF to_regclass('public.' || relation_name) IS NULL THEN
      RAISE EXCEPTION
        'Board primary entity type preflight failed: required relation public.% is missing',
        relation_name
        USING ERRCODE = '42P01';
    END IF;

    SELECT pg_catalog.pg_get_userbyid(relation.relowner)
    INTO actual_owner
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = ('public.' || relation_name)::regclass;

    IF actual_owner IS DISTINCT FROM 'sara_migration_admin' THEN
      RAISE EXCEPTION
        'Board primary entity type preflight failed: public.% is owned by %, expected sara_migration_admin',
        relation_name, actual_owner
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  -- Read only. Its owner is recorded, not required: the guard reads it as the caller.
  IF to_regclass('public.board_membership') IS NULL THEN
    RAISE EXCEPTION
      'Board primary entity type preflight failed: required relation public.board_membership is missing'
      USING ERRCODE = '42P01';
  END IF;

  -- The foreign key's target: the slice 1 composite identity, as a constraint.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = 'public.entity_type_definition'::regclass
      AND constraint_record.conname = 'entity_type_definition_tenant_id_unique'
      AND constraint_record.contype = 'u'
      AND constraint_record.convalidated
  ) THEN
    RAISE EXCEPTION
      'Board primary entity type preflight failed: entity_type_definition (tenant_id, id) identity is missing'
      USING ERRCODE = '55000';
  END IF;

  -- At most one system type per (tenant, backing object type); the backfill relies on it.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index AS index_record
    JOIN pg_catalog.pg_class AS index_relation ON index_relation.oid = index_record.indexrelid
    WHERE index_record.indrelid = 'public.entity_type_definition'::regclass
      AND index_relation.relname = 'entity_type_definition_tenant_backing_object_type_unique'
      AND index_record.indisunique
      AND index_record.indisvalid
  ) THEN
    RAISE EXCEPTION
      'Board primary entity type preflight failed: the per-tenant native type uniqueness is missing'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index AS index_record
    JOIN pg_catalog.pg_class AS index_relation ON index_relation.oid = index_record.indexrelid
    WHERE index_record.indrelid = 'public.entity_field_definition'::regclass
      AND index_relation.relname = 'entity_field_definition_object_scope_key_unique'
      AND index_record.indisunique
      AND index_record.indisvalid
  ) THEN
    RAISE EXCEPTION
      'Board primary entity type preflight failed: the object-scope field key uniqueness is missing'
      USING ERRCODE = '55000';
  END IF;

  IF to_regclass('public.task') IS NULL THEN
    RAISE EXCEPTION
      'Board primary entity type preflight failed: the native Task backing table public.task is missing'
      USING ERRCODE = '42P01';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger AS trigger_record
    WHERE trigger_record.tgrelid = 'public.task_board'::regclass
      AND trigger_record.tgname = 'trg_task_board_updated_at'
      AND NOT trigger_record.tgisinternal
      AND trigger_record.tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION
      'Board primary entity type preflight failed: trg_task_board_updated_at is missing or not enabled'
      USING ERRCODE = '55000';
  END IF;

  -- A re-execution must meet the shape this file creates, never a different one.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = 'public.task_board'::regclass
      AND attribute.attname = 'primary_entity_type_id'
      AND NOT attribute.attisdropped
      AND (attribute.atttypid <> 'uuid'::regtype OR attribute.attnotnull)
  ) OR EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = 'public.task_board'::regclass
      AND attribute.attname = 'version'
      AND NOT attribute.attisdropped
      AND (attribute.atttypid <> 'int8'::regtype OR NOT attribute.attnotnull)
  ) THEN
    RAISE EXCEPTION
      'Board primary entity type preflight failed: an existing task_board column has an unexpected shape'
      USING ERRCODE = '42804';
  END IF;
END
$board_primary_entity_type_preflight$;

-- All four locks in one statement, first, held to commit; no later statement upgrades (Apply notes).
LOCK TABLE
  public.tenant,
  public.entity_type_definition,
  public.entity_field_definition,
  public.task_board
IN ACCESS EXCLUSIVE MODE;

-- Protection state before any change, compared by the postcheck.
SET LOCAL search_path = pg_catalog, public;

CREATE TEMP TABLE board_primary_entity_type_protection_before ON COMMIT DROP AS
SELECT
  relation.relname::TEXT AS relation_name,
  pg_catalog.pg_get_userbyid(relation.relowner)::TEXT AS owner_name,
  relation.relrowsecurity AS row_security,
  relation.relforcerowsecurity AS force_row_security,
  COALESCE(relation.relacl::TEXT, '') AS table_acl,
  COALESCE((
    SELECT pg_catalog.string_agg(
      attribute.attname || '=' || attribute.attacl::TEXT, ';' ORDER BY attribute.attname
    )
    FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = relation.oid
      AND attribute.attacl IS NOT NULL
      AND NOT attribute.attisdropped
  ), '') AS column_acl,
  COALESCE((
    SELECT pg_catalog.string_agg(
      policy.polname || '|' || policy.polcmd::TEXT || '|' || policy.polpermissive::TEXT || '|'
        || policy.polroles::TEXT || '|'
        || COALESCE(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, TRUE), '') || '|'
        || COALESCE(pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid, TRUE), ''),
      ';' ORDER BY policy.polname
    )
    FROM pg_catalog.pg_policy AS policy
    WHERE policy.polrelid = relation.oid
  ), '') AS policies
FROM pg_catalog.pg_class AS relation
WHERE relation.oid IN (
  'public.task_board'::regclass,
  'public.entity_type_definition'::regclass,
  'public.entity_field_definition'::regclass,
  'public.tenant'::regclass,
  'public.board_membership'::regclass
);

-- -----------------------------------------------------------------------------
-- Columns, constraints, index.
-- -----------------------------------------------------------------------------
ALTER TABLE public.task_board
  ADD COLUMN IF NOT EXISTS primary_entity_type_id UUID;

ALTER TABLE public.task_board
  ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1;

DO $board_primary_entity_type_constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.task_board'::regclass
      AND conname = 'task_board_version_check'
  ) THEN
    ALTER TABLE public.task_board
      ADD CONSTRAINT task_board_version_check CHECK (version > 0);
  END IF;

  -- NOT VALID now, VALIDATE after the backfill. MATCH SIMPLE: an unbound Board (NULL) is not
  -- checked; a bound one must name a type of its own tenant. NO ACTION, so a bound type cannot be
  -- deleted while tenant deletion (which cascades to both tables in one statement) still works.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.task_board'::regclass
      AND conname = 'task_board_primary_entity_type_tenant_fkey'
  ) THEN
    ALTER TABLE public.task_board
      ADD CONSTRAINT task_board_primary_entity_type_tenant_fkey
      FOREIGN KEY (tenant_id, primary_entity_type_id)
      REFERENCES public.entity_type_definition (tenant_id, id)
      NOT VALID;
  END IF;
END
$board_primary_entity_type_constraints$;

-- Supports the foreign key's referenced-side checks and tenant/type Board lookup.
CREATE INDEX IF NOT EXISTS task_board_tenant_primary_entity_type_idx
  ON public.task_board (tenant_id, primary_entity_type_id);

-- This file's own triggers are dropped before the backfill and recreated after it, so a
-- re-execution's backfill neither passes through the guard nor advances version.
DROP TRIGGER IF EXISTS task_board_primary_entity_type_default ON public.task_board;
DROP TRIGGER IF EXISTS task_board_primary_entity_type_guard ON public.task_board;
DROP TRIGGER IF EXISTS task_board_version_stamp ON public.task_board;

-- The deferred board_query_epoch_bump constraint triggers (V20260924220000) on
-- entity_type_definition, entity_field_definition and task_board would otherwise leave pending
-- trigger events behind the re-seed and the backfill, and PostgreSQL refuses ALTER TABLE on a
-- relation with pending events ("cannot ALTER TABLE ... because it has pending trigger events",
-- measured). Firing them immediately advances the same tenant epochs, only earlier in this
-- transaction; the setting ends with the transaction.
SET CONSTRAINTS public.board_query_epoch_bump IMMEDIATE;

-- -----------------------------------------------------------------------------
-- Native Task re-seed (decision 1), inside the BRD3 NO FORCE bracket.
-- -----------------------------------------------------------------------------
ALTER TABLE public.tenant NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.entity_type_definition NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.entity_field_definition NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.task_board NO FORCE ROW LEVEL SECURITY;

DO $board_primary_entity_type_task_seed$
DECLARE
  seeded_types BIGINT;
  seeded_fields BIGINT;
  untitled_types BIGINT;
  tenants_without_task BIGINT;
  tenant_count BIGINT;
BEGIN
  CREATE TEMP TABLE board_primary_entity_type_seeded (
    entity_type_id UUID PRIMARY KEY,
    tenant_id UUID NOT NULL
  ) ON COMMIT DROP;

  -- Slice 2's six Task rows, verbatim (V20260921190100 brd3_native_field_registry).
  CREATE TEMP TABLE board_primary_entity_type_task_fields (
    native_column TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    field_type TEXT NOT NULL,
    sort_order INTEGER NOT NULL
  ) ON COMMIT DROP;

  INSERT INTO board_primary_entity_type_task_fields (native_column, name, field_type, sort_order)
  VALUES
    ('title', 'Title', 'text', 0),
    ('description', 'Description', 'text', 1),
    ('status', 'Status', 'text', 2),
    ('priority', 'Priority', 'text', 3),
    ('due_date', 'Due date', 'datetime', 4),
    ('completed_at', 'Completed at', 'datetime', 5);

  -- Slice 1's Task row, verbatim (V20260921190000 brd3_native_entity_registry and its INSERT).
  WITH inserted AS (
    INSERT INTO public.entity_type_definition (
      tenant_id,
      key,
      name_singular,
      name_plural,
      description,
      entity_kind,
      backing_type,
      backing_object_type,
      backing_table,
      schema_version,
      status
    )
    SELECT
      tenant_row.id,
      'task',
      'Task',
      'Tasks',
      format('Native %s entity, projected read-only from public.%s.', 'Task', 'task'),
      'system',
      'native_table',
      'task',
      'task',
      1,
      'active'
    FROM public.tenant AS tenant_row
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.entity_type_definition AS existing
      WHERE existing.tenant_id = tenant_row.id
        AND existing.entity_kind = 'system'
        AND existing.backing_object_type = 'task'
    )
    ON CONFLICT DO NOTHING
    RETURNING id, tenant_id
  )
  INSERT INTO board_primary_entity_type_seeded (entity_type_id, tenant_id)
  SELECT id, tenant_id FROM inserted;

  GET DIAGNOSTICS seeded_types = ROW_COUNT;

  -- Slice 2's field rows, only for the types created above.
  INSERT INTO public.entity_field_definition (
    tenant_id,
    entity_type_id,
    board_id,
    key,
    name,
    description,
    field_type,
    scope,
    is_system,
    native_column,
    sort_order,
    introduced_in_schema_version
  )
  SELECT
    seeded.tenant_id,
    seeded.entity_type_id,
    NULL,
    registry.native_column,
    registry.name,
    format('Adapter-projected native field public.%s.%s.', 'task', registry.native_column),
    registry.field_type,
    'object',
    TRUE,
    registry.native_column,
    registry.sort_order,
    1
  FROM board_primary_entity_type_seeded AS seeded
  CROSS JOIN board_primary_entity_type_task_fields AS registry
  ON CONFLICT (tenant_id, entity_type_id, key) WHERE board_id IS NULL DO NOTHING;

  GET DIAGNOSTICS seeded_fields = ROW_COUNT;

  UPDATE public.entity_type_definition AS entity_type
  SET title_field_id = title_field.id,
      updated_at = NOW()
  FROM board_primary_entity_type_seeded AS seeded
  JOIN public.entity_field_definition AS title_field
    ON title_field.tenant_id = seeded.tenant_id
   AND title_field.entity_type_id = seeded.entity_type_id
   AND title_field.board_id IS NULL
   AND title_field.key = 'title'
   AND title_field.is_system
  WHERE entity_type.id = seeded.entity_type_id
    AND entity_type.tenant_id = seeded.tenant_id
    AND entity_type.title_field_id IS DISTINCT FROM title_field.id;

  SELECT count(*)
  INTO untitled_types
  FROM board_primary_entity_type_seeded AS seeded
  JOIN public.entity_type_definition AS entity_type
    ON entity_type.id = seeded.entity_type_id
  WHERE entity_type.title_field_id IS NULL
     OR (
       SELECT count(*)
       FROM public.entity_field_definition AS field
       WHERE field.tenant_id = seeded.tenant_id
         AND field.entity_type_id = seeded.entity_type_id
         AND field.board_id IS NULL
         AND field.is_system
     ) <> 6;

  IF untitled_types > 0 THEN
    RAISE EXCEPTION
      'Board primary entity type seed failed: % re-seeded Task types lack their six native fields or title',
      untitled_types
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*) INTO tenant_count FROM public.tenant;

  -- Silent-zero proof, as in slice 1: tenants exist, so an invisible table would show zero here.
  IF tenant_count > 0 AND NOT EXISTS (SELECT 1 FROM public.entity_type_definition) THEN
    RAISE EXCEPTION
      'Board primary entity type seed failed: tenants exist but no entity type is visible'
      USING ERRCODE = '55000';
  END IF;

  -- A tenant that still has no system Task type holds a custom type under the key 'task'. It is
  -- reported here; the Board guard below decides whether it blocks.
  SELECT count(*)
  INTO tenants_without_task
  FROM public.tenant AS tenant_row
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.entity_type_definition AS existing
    WHERE existing.tenant_id = tenant_row.id
      AND existing.entity_kind = 'system'
      AND existing.backing_object_type = 'task'
  );

  RAISE NOTICE
    'Board primary entity type receipt: % native Task types and % native fields re-seeded; % of % tenants still without a native Task type',
    seeded_types, seeded_fields, tenants_without_task, tenant_count;
END
$board_primary_entity_type_task_seed$;

-- -----------------------------------------------------------------------------
-- Backfill (decision 2): every existing Board binds to its tenant's native Task type.
-- -----------------------------------------------------------------------------
ALTER TABLE public.task_board DISABLE TRIGGER trg_task_board_updated_at;

CREATE TEMP TABLE board_primary_entity_type_bound (bound_boards BIGINT NOT NULL) ON COMMIT DROP;

DO $board_primary_entity_type_backfill$
DECLARE
  bound_boards BIGINT;
BEGIN
  UPDATE public.task_board AS board
  SET primary_entity_type_id = task_type.id
  FROM public.entity_type_definition AS task_type
  WHERE board.primary_entity_type_id IS NULL
    AND task_type.tenant_id = board.tenant_id
    AND task_type.entity_kind = 'system'
    AND task_type.backing_object_type = 'task';

  GET DIAGNOSTICS bound_boards = ROW_COUNT;
  INSERT INTO board_primary_entity_type_bound (bound_boards) VALUES (bound_boards);
END
$board_primary_entity_type_backfill$;

ALTER TABLE public.task_board ENABLE TRIGGER trg_task_board_updated_at;

DO $board_primary_entity_type_backfill_guard$
DECLARE
  board_count BIGINT;
  unbound_boards BIGINT;
  unbound_tenants BIGINT;
  custom_task_key_tenants BIGINT;
  mismatched_boards BIGINT;
BEGIN
  SELECT count(*) INTO board_count FROM public.task_board;

  SELECT count(*), count(DISTINCT board.tenant_id)
  INTO unbound_boards, unbound_tenants
  FROM public.task_board AS board
  WHERE board.primary_entity_type_id IS NULL;

  IF unbound_boards > 0 THEN
    SELECT count(DISTINCT board.tenant_id)
    INTO custom_task_key_tenants
    FROM public.task_board AS board
    JOIN public.entity_type_definition AS entity_type
      ON entity_type.tenant_id = board.tenant_id
     AND entity_type.key = 'task'
     AND entity_type.entity_kind = 'custom'
    WHERE board.primary_entity_type_id IS NULL;

    RAISE EXCEPTION
      'Board primary entity type backfill failed: % of % Boards across % tenants remain unbound; % of those tenants hold a custom entity type under the key task',
      unbound_boards, board_count, unbound_tenants, custom_task_key_tenants
      USING ERRCODE = '55000';
  END IF;

  -- Every Board this file bound names its own tenant's type; the foreign key proves the tenant,
  -- this proves nothing else was bound on a re-execution.
  SELECT count(*)
  INTO mismatched_boards
  FROM public.task_board AS board
  LEFT JOIN public.entity_type_definition AS entity_type
    ON entity_type.tenant_id = board.tenant_id
   AND entity_type.id = board.primary_entity_type_id
  WHERE entity_type.id IS NULL;

  IF mismatched_boards > 0 THEN
    RAISE EXCEPTION
      'Board primary entity type backfill failed: % Boards name a type outside their tenant',
      mismatched_boards
      USING ERRCODE = '23503';
  END IF;

  RAISE NOTICE
    'Board primary entity type receipt: % Boards bound by this execution; all % Boards are bound',
    (SELECT bound.bound_boards FROM board_primary_entity_type_bound AS bound), board_count;
END
$board_primary_entity_type_backfill_guard$;

ALTER TABLE public.task_board VALIDATE CONSTRAINT task_board_primary_entity_type_tenant_fkey;

ALTER TABLE public.task_board FORCE ROW LEVEL SECURITY;
ALTER TABLE public.entity_field_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE public.entity_type_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tenant FORCE ROW LEVEL SECURITY;

-- -----------------------------------------------------------------------------
-- Functions (all SECURITY INVOKER; see decisions 2 to 4).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.task_board_primary_entity_type_default_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $task_board_primary_entity_type_default$
BEGIN
  IF NEW.primary_entity_type_id IS NULL
    AND pg_catalog.has_table_privilege('public.entity_type_definition', 'SELECT')
  THEN
    SELECT task_type.id
    INTO NEW.primary_entity_type_id
    FROM public.entity_type_definition AS task_type
    WHERE task_type.tenant_id = NEW.tenant_id
      AND task_type.entity_kind = 'system'
      AND task_type.backing_object_type = 'task';
  END IF;

  RETURN NEW;
END;
$task_board_primary_entity_type_default$;

CREATE OR REPLACE FUNCTION public.task_board_primary_entity_type_guard_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $task_board_primary_entity_type_guard$
DECLARE
  sees_all_rows BOOLEAN;
  native_task_type_id UUID;
BEGIN
  IF NEW.primary_entity_type_id IS NOT DISTINCT FROM OLD.primary_entity_type_id THEN
    RETURN NEW;
  END IF;

  IF OLD.primary_entity_type_id IS NOT NULL AND NEW.primary_entity_type_id IS NULL THEN
    RAISE EXCEPTION 'Board primary entity type cannot be cleared once bound'
      USING ERRCODE = '23514';
  END IF;

  SELECT role_record.rolsuper OR role_record.rolbypassrls
  INTO sees_all_rows
  FROM pg_catalog.pg_roles AS role_record
  WHERE role_record.rolname = current_user;

  IF NOT COALESCE(sees_all_rows, FALSE)
    AND NOT (current_user = 'sara_app' AND public.app_can_access_tenant(OLD.tenant_id))
  THEN
    RAISE EXCEPTION
      'Board primary entity type change refused: the executing role cannot see every membership of the Board'
      USING ERRCODE = '42501';
  END IF;

  -- Wait for in-flight membership inserts (FOR KEY SHARE through their foreign key) before counting.
  PERFORM 1
  FROM public.task_board AS board
  WHERE board.id = OLD.id
    AND board.tenant_id = OLD.tenant_id
  FOR UPDATE;

  IF EXISTS (
    SELECT 1
    FROM public.board_membership AS membership
    WHERE membership.tenant_id = OLD.tenant_id
      AND membership.board_id = OLD.id
  ) THEN
    IF OLD.primary_entity_type_id IS NULL THEN
      SELECT task_type.id
      INTO native_task_type_id
      FROM public.entity_type_definition AS task_type
      WHERE task_type.tenant_id = OLD.tenant_id
        AND task_type.entity_kind = 'system'
        AND task_type.backing_object_type = 'task';

      IF NEW.primary_entity_type_id IS NOT DISTINCT FROM native_task_type_id THEN
        RETURN NEW;
      END IF;
    END IF;

    RAISE EXCEPTION 'Board primary entity type is immutable once the Board has memberships'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$task_board_primary_entity_type_guard$;

CREATE OR REPLACE FUNCTION public.task_board_version_stamp_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $task_board_version_stamp$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.version := 1;
  ELSIF TG_OP = 'UPDATE' THEN
    NEW.version := OLD.version + 1;
  END IF;

  RETURN NEW;
END;
$task_board_version_stamp$;

ALTER FUNCTION public.task_board_primary_entity_type_default_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.task_board_primary_entity_type_guard_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.task_board_version_stamp_v1() OWNER TO sara_migration_admin;

-- A trigger function needs no EXECUTE grant to fire and cannot be called directly.
REVOKE ALL ON FUNCTION public.task_board_primary_entity_type_default_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
REVOKE ALL ON FUNCTION public.task_board_primary_entity_type_guard_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
REVOKE ALL ON FUNCTION public.task_board_version_stamp_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- -----------------------------------------------------------------------------
-- Triggers, installed after the backfill.
-- -----------------------------------------------------------------------------
CREATE TRIGGER task_board_primary_entity_type_default
  BEFORE INSERT ON public.task_board
  FOR EACH ROW
  EXECUTE FUNCTION public.task_board_primary_entity_type_default_v1();

CREATE TRIGGER task_board_primary_entity_type_guard
  BEFORE UPDATE ON public.task_board
  FOR EACH ROW
  EXECUTE FUNCTION public.task_board_primary_entity_type_guard_v1();

CREATE TRIGGER task_board_version_stamp
  BEFORE INSERT OR UPDATE ON public.task_board
  FOR EACH ROW
  EXECUTE FUNCTION public.task_board_version_stamp_v1();

COMMENT ON COLUMN public.task_board.primary_entity_type_id IS
  'Canonical Board primary entity type, tenant-composite to entity_type_definition. Existing Boards bound to the native Task type; legacy inserts default to it when resolvable. Immutable once the Board has memberships (except completing NULL -> native Task); never cleared once bound.';
COMMENT ON COLUMN public.task_board.version IS
  'Server-owned monotonic Board revision for the canonical Board DTO: 1 on insert, OLD + 1 on every update, whatever the client supplied. Read as int8 (string in node-postgres).';

-- -----------------------------------------------------------------------------
-- Postcheck.
-- -----------------------------------------------------------------------------
DO $board_primary_entity_type_postcheck$
DECLARE
  observed INTEGER;
  differing TEXT;
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', TRUE);

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_attribute AS attribute
  LEFT JOIN pg_catalog.pg_attrdef AS default_record
    ON default_record.adrelid = attribute.attrelid
   AND default_record.adnum = attribute.attnum
  WHERE attribute.attrelid = 'public.task_board'::regclass
    AND NOT attribute.attisdropped
    AND (
      (attribute.attname = 'primary_entity_type_id'
        AND attribute.atttypid = 'uuid'::regtype
        AND NOT attribute.attnotnull
        AND default_record.adbin IS NULL)
      OR (attribute.attname = 'version'
        AND attribute.atttypid = 'int8'::regtype
        AND attribute.attnotnull
        AND pg_catalog.pg_get_expr(default_record.adbin, default_record.adrelid) = '1')
    );

  IF observed <> 2 THEN
    RAISE EXCEPTION
      'Board primary entity type postcheck failed: % of 2 task_board columns have the reviewed shape',
      observed
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = 'public.task_board'::regclass
      AND constraint_record.conname = 'task_board_primary_entity_type_tenant_fkey'
      AND constraint_record.contype = 'f'
      AND constraint_record.convalidated
      AND constraint_record.confrelid = 'public.entity_type_definition'::regclass
      AND constraint_record.confdeltype = 'a'
      AND constraint_record.confupdtype = 'a'
      AND constraint_record.confmatchtype = 's'
      AND pg_catalog.pg_get_constraintdef(constraint_record.oid) =
        'FOREIGN KEY (tenant_id, primary_entity_type_id) REFERENCES entity_type_definition(tenant_id, id)'
  ) THEN
    RAISE EXCEPTION
      'Board primary entity type postcheck failed: the tenant-composite foreign key is missing, unvalidated or differs'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = 'public.task_board'::regclass
      AND constraint_record.conname = 'task_board_version_check'
      AND constraint_record.contype = 'c'
      AND constraint_record.convalidated
      AND pg_catalog.pg_get_constraintdef(constraint_record.oid) = 'CHECK ((version > 0))'
  ) THEN
    RAISE EXCEPTION 'Board primary entity type postcheck failed: the version check differs'
      USING ERRCODE = '55000';
  END IF;

  -- Trigger mechanism, not just names. tgtype bits: 1 ROW, 2 BEFORE, 4 INSERT, 16 UPDATE.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_trigger AS trigger_record
  WHERE trigger_record.tgrelid = 'public.task_board'::regclass
    AND NOT trigger_record.tgisinternal
    AND trigger_record.tgenabled = 'O'
    AND (
      (trigger_record.tgname = 'task_board_primary_entity_type_default'
        AND trigger_record.tgfoid = 'public.task_board_primary_entity_type_default_v1()'::regprocedure
        AND trigger_record.tgtype = (1 | 2 | 4))
      OR (trigger_record.tgname = 'task_board_primary_entity_type_guard'
        AND trigger_record.tgfoid = 'public.task_board_primary_entity_type_guard_v1()'::regprocedure
        AND trigger_record.tgtype = (1 | 2 | 16))
      OR (trigger_record.tgname = 'task_board_version_stamp'
        AND trigger_record.tgfoid = 'public.task_board_version_stamp_v1()'::regprocedure
        AND trigger_record.tgtype = (1 | 2 | 4 | 16))
      OR (trigger_record.tgname = 'trg_task_board_updated_at'
        AND trigger_record.tgtype = (1 | 2 | 16))
    );

  IF observed <> 4 THEN
    RAISE EXCEPTION
      'Board primary entity type postcheck failed: % of 4 task_board triggers match the reviewed shape and are enabled',
      observed
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_proc AS routine
  WHERE routine.oid IN (
      'public.task_board_primary_entity_type_default_v1()'::regprocedure,
      'public.task_board_primary_entity_type_guard_v1()'::regprocedure,
      'public.task_board_version_stamp_v1()'::regprocedure
    )
    AND NOT routine.prosecdef
    AND pg_catalog.pg_get_userbyid(routine.proowner) = 'sara_migration_admin'
    AND routine.proconfig = ARRAY['search_path=pg_catalog, public']::TEXT[];

  IF observed <> 3 THEN
    RAISE EXCEPTION
      'Board primary entity type postcheck failed: % of 3 functions are invoker, migration-admin-owned and search_path-pinned',
      observed
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS routine
    WHERE routine.oid IN (
        'public.task_board_primary_entity_type_default_v1()'::regprocedure,
        'public.task_board_primary_entity_type_guard_v1()'::regprocedure,
        'public.task_board_version_stamp_v1()'::regprocedure
      )
      AND (
        routine.proacl IS NULL
        OR EXISTS (
          SELECT 1
          FROM pg_catalog.aclexplode(routine.proacl) AS privilege
          WHERE privilege.grantee <> routine.proowner
        )
      )
  ) THEN
    RAISE EXCEPTION
      'Board primary entity type postcheck failed: a function ACL names a role other than its owner'
      USING ERRCODE = '55000';
  END IF;

  -- Protection unchanged: owner, both RLS flags, table ACL, column ACLs and the policy set of every
  -- touched relation equal the state captured before the first change.
  SELECT pg_catalog.string_agg(before_state.relation_name, ', ' ORDER BY before_state.relation_name)
  INTO differing
  FROM board_primary_entity_type_protection_before AS before_state
  JOIN pg_catalog.pg_class AS relation
    ON relation.oid = ('public.' || before_state.relation_name)::regclass
  WHERE before_state.owner_name IS DISTINCT FROM pg_catalog.pg_get_userbyid(relation.relowner)::TEXT
     OR before_state.row_security IS DISTINCT FROM relation.relrowsecurity
     OR before_state.force_row_security IS DISTINCT FROM relation.relforcerowsecurity
     OR before_state.table_acl IS DISTINCT FROM COALESCE(relation.relacl::TEXT, '')
     OR before_state.column_acl IS DISTINCT FROM COALESCE((
          SELECT pg_catalog.string_agg(
            attribute.attname || '=' || attribute.attacl::TEXT, ';' ORDER BY attribute.attname
          )
          FROM pg_catalog.pg_attribute AS attribute
          WHERE attribute.attrelid = relation.oid
            AND attribute.attacl IS NOT NULL
            AND NOT attribute.attisdropped
        ), '')
     OR before_state.policies IS DISTINCT FROM COALESCE((
          SELECT pg_catalog.string_agg(
            policy.polname || '|' || policy.polcmd::TEXT || '|' || policy.polpermissive::TEXT || '|'
              || policy.polroles::TEXT || '|'
              || COALESCE(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, TRUE), '') || '|'
              || COALESCE(pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid, TRUE), ''),
            ';' ORDER BY policy.polname
          )
          FROM pg_catalog.pg_policy AS policy
          WHERE policy.polrelid = relation.oid
        ), '');

  IF differing IS NOT NULL THEN
    RAISE EXCEPTION
      'Board primary entity type postcheck failed: owner, RLS, ACL or policies changed on %', differing
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*) INTO observed FROM board_primary_entity_type_protection_before;
  IF observed <> 5 THEN
    RAISE EXCEPTION
      'Board primary entity type postcheck failed: protection was captured for % of 5 relations', observed
      USING ERRCODE = '55000';
  END IF;

  -- The bracket is closed: the four lifted relations are forced again (also covered above, but
  -- asserted by name so the failure says which bracket stayed open).
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_class AS relation
  WHERE relation.oid IN (
      'public.task_board'::regclass,
      'public.entity_type_definition'::regclass,
      'public.entity_field_definition'::regclass,
      'public.tenant'::regclass
    )
    AND relation.relrowsecurity
    AND relation.relforcerowsecurity
    AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin';

  IF observed <> 4 THEN
    RAISE EXCEPTION
      'Board primary entity type postcheck failed: % of 4 relations regained FORCE RLS under the migration owner',
      observed
      USING ERRCODE = '55000';
  END IF;
END
$board_primary_entity_type_postcheck$;
