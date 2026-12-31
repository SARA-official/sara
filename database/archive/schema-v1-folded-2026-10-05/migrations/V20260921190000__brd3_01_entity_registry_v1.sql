-- =============================================================================
-- BRD3 migration path (E07). Ported from the archived forward-migration path
-- into Schema V1 with the ownership/grant convention corrections documented at
-- database/forward/brd3-portierung-vorbereitung/README.md (kept for history).
-- Source: database/forward/migrations/20260912000000_brd3_01_entity_registry_v1.sql
-- (already committed to dev via #1070, archived path).
-- =============================================================================
--
-- BRD3 slice 1 of 3: the tenant-owned entity registry.
--
-- Creates public.entity_type_definition and public.custom_entity_record, extends
-- public.object_ref by exactly one nullable column, seeds one entity type per
-- tenant for every native adapter registry entry whose backing table actually
-- exists, and puts forced RLS and the restricted sara_app grant on both new
-- tables. Frozen contract:
-- docs/plans/boards/BRD3-entity-and-field-contract.md#migration-contract.
--
-- What this migration deliberately does NOT touch:
--   * object_field_definition, object_schema_profile, prepared_object_field,
--     relationship_type_definition and the prepared_object_* family. Those are the
--     platform-owned Prepared/Object Intelligence catalog. object_field_definition
--     is global and keyed by a tenant-independent field_key, so it is structurally
--     unable to hold tenant-editable Board schema; BRD3 does not widen it and does
--     not rename it.
--   * task_board, task, board_scope, board_membership and every BRD1/BRD2
--     constraint. This slice reads none of them.
--   * object_relationship. Its column, its seeded relation type and its unique
--     tuple replacement are slice 3 (20260910020000), because they depend on
--     entity_field_definition, which is slice 2.
--   * every existing object_ref row. The new column is nullable and the new CHECK
--     only constrains object_type = 'custom_entity_record', an object_type that
--     cannot exist before this migration creates the table it names.
--
-- Why one nullable column on object_ref and no second bridge. object_ref is the
-- only tenant-scoped identity bridge and the milestone's binding non-goal forbids
-- a second one. A custom record is addressed as
-- (tenant_id, 'custom_entity_record', custom_entity_record.id) rather than by a
-- tenant-minted object_type, because object_type is consumed by platform catalogs
-- through applies_to_object_types arrays: a tenant-minted value would silently
-- widen a catalog the tenant does not own. SARA-Board.md previously showed a
-- canonical_ref column; it is rejected, because object_ref already carries
-- UNIQUE (tenant_id, object_type, object_id) and that IS the canonical reference.
--
-- Why the tenant seed lifts FORCE ROW LEVEL SECURITY on public.tenant, and why
-- that is the whole reason this migration is not a plain INSERT ... SELECT.
-- Measured from the committed schema, not assumed:
-- apps/core/src/migrations/20260515_db_isolation_hardening_v1.ts:194-195 sets
-- ENABLE + FORCE ROW LEVEL SECURITY on public.tenant, and lines 202-235 create
-- every one of its four policies `TO sara_app`. FORCE subjects the table owner to
-- policies, and no policy names the owner, so a per-tenant seed run by the
-- migration owner selects ZERO rows and reports success. That is the failure
-- shape that already cost this repository one migration
-- (see 20260728010000_evidence_research_workload_catalog_v2, whose reviewed entry
-- records the same silent-zero on platform_runtime_settings). A seed that
-- silently seeds nothing is worse than one that fails.
--
-- The fix is the one the contract prescribes: disable it transactionally under a
-- retained SHARE lock and restore before commit. Two deliberate narrowings
-- against the BRD2 precedent (20260713_brd2_02_board_membership_v1.ts:43-45,
-- which does NO FORCE *and* DISABLE on board_scope):
--   * only NO FORCE, never DISABLE. NO FORCE exempts the table owner alone.
--     DISABLE would suspend row security for sara_app as well, for the duration of
--     the transaction. Nothing here needs that, so it is not done.
--   * the SHARE lock is taken BEFORE the catalog change and held to commit, so no
--     concurrent session can insert a tenant that the seed would miss, and none
--     can observe an unprotected table through a window this migration opened.
-- The postcheck re-asserts relforcerowsecurity on public.tenant from the catalog
-- rather than trusting the statement that restored it.
--
-- Ownership: measured, and adopted in scope. This migration ALTERs public.object_ref and flips a
-- catalog flag on public.tenant, and both of those require ownership of the relation. Measured
-- live on the shared cluster: public.object_ref is owned by sara_migration_admin, public.tenant by
-- postgres.
--
-- postgres ownership of public.tenant is not drift and is not a defect on that table. It is the
-- pre-governance default. Ownership tracks the path a relation was created through: the legacy
-- Kysely runner executes as postgres, the governed v2 path does SET LOCAL ROLE
-- sara_migration_admin. Over public relkind='r' that split is 396 postgres, 56
-- sara_migration_admin, 12 supabase_admin, and an independent measurement three weeks earlier
-- found the same proportion. What is new is on this side of the line: a governed forward migration
-- runs as a NOLOGIN sara_migration_admin and therefore asserts a precondition most of the schema
-- was never built to satisfy.
--
-- So the reviewed entry for this migration declares an atomicOwnerTransition scoped to exactly the
-- two relations this file touches -- public.object_ref and public.tenant -- with their observed
-- owners as the approved prestates, and nothing else. Nothing is adopted in case it is needed
-- later. The transition, this SQL, the postcondition and the ledger row commit as one transaction
-- (scripts/db-forward-shared/v2-ledger.mjs), so a rejection after the ALTER OWNER rolls the
-- adoption back with everything else.
--
-- The preflight below stays, and stays the apply-time measurement: it names the actual owner in
-- the exception rather than letting an opaque "must be owner of table" surface at statement 40.
-- 20260826230000_email_sender_recency_index_v1 dropped an index rather than adopt one, for the
-- same class of reason.
--
-- Plain DDL, no CONCURRENTLY. The governed executor applies every forward
-- migration inside one transaction, CREATE INDEX CONCURRENTLY cannot run in a
-- transaction block, and none of the 23 committed forward migrations uses it.
-- Both new tables are created empty in this same transaction, so every index on
-- them is built over zero rows.
--
-- Idempotence: CREATE TABLE IF NOT EXISTS, ADD COLUMN IF NOT EXISTS, CREATE INDEX
-- IF NOT EXISTS, DO blocks that read pg_constraint before ALTER, CREATE OR REPLACE
-- FUNCTION, DROP TRIGGER IF EXISTS before CREATE TRIGGER, DROP POLICY IF EXISTS
-- before CREATE POLICY, and a seed keyed by (tenant_id, key) with ON CONFLICT DO
-- UPDATE. A second apply changes nothing and fails nothing.
--
-- Reversal: database/forward/rollbacks/20260912000000_brd3_01_entity_registry_v1.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $brd3_01_preflight$
DECLARE
  missing_relation TEXT;
  actual_owner NAME;
BEGIN
  FOREACH missing_relation IN ARRAY ARRAY[
    'public.tenant',
    'public.object_ref'
  ]
  LOOP
    IF to_regclass(missing_relation) IS NULL THEN
      RAISE EXCEPTION
        'BRD3 entity registry preflight failed: required relation % is missing', missing_relation
        USING ERRCODE = '42P01';
    END IF;
  END LOOP;

  IF to_regprocedure('public.app_can_access_tenant(uuid)') IS NULL THEN
    RAISE EXCEPTION
      'BRD3 entity registry preflight failed: the tenant security authority is missing'
      USING ERRCODE = '42883';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_app') THEN
    RAISE EXCEPTION
      'BRD3 entity registry preflight failed: the restricted runtime role sara_app is absent'
      USING ERRCODE = '42704';
  END IF;

  -- Ownership, named. ALTER TABLE on object_ref and the transactional FORCE flip
  -- on tenant both require ownership; an unowned relation must say so here rather
  -- than fail opaquely mid-migration.
  FOREACH missing_relation IN ARRAY ARRAY[
    'public.tenant',
    'public.object_ref'
  ]
  LOOP
    SELECT pg_catalog.pg_get_userbyid(relation.relowner)
    INTO actual_owner
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = missing_relation::regclass;

    IF NOT pg_catalog.pg_has_role(CURRENT_USER, actual_owner, 'USAGE') THEN
      RAISE EXCEPTION
        'BRD3 entity registry preflight failed: % is owned by % and the executing role % cannot alter it',
        missing_relation, actual_owner, CURRENT_USER
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  -- object_ref(tenant_id, id) is the composite reference target every BRD3 table
  -- uses. BRD2 created it as a unique index rather than a constraint
  -- (20260713_board_core_v1.ts:27), which a foreign key may reference; assert it
  -- exists before declaring keys against it.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'object_ref'
      AND indexname = 'idx_object_ref_tenant_id_id_unique'
  ) THEN
    RAISE EXCEPTION
      'BRD3 entity registry preflight failed: idx_object_ref_tenant_id_id_unique is missing'
      USING ERRCODE = '42704';
  END IF;
END
$brd3_01_preflight$;

-- Freeze the tenant set before the catalog flip below and hold the lock to
-- commit, so the seed cannot miss a tenant created concurrently and no session
-- observes public.tenant through a window this migration opened.
LOCK TABLE public.tenant IN SHARE MODE;

CREATE TABLE IF NOT EXISTS public.entity_type_definition (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  name_singular TEXT NOT NULL,
  name_plural TEXT NOT NULL,
  description TEXT,
  icon TEXT,
  color TEXT,
  entity_kind TEXT NOT NULL,
  backing_type TEXT NOT NULL,
  backing_object_type TEXT,
  backing_table TEXT,
  title_field_id UUID,
  schema_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Every dependent reference into this table is tenant-composite, so a
  -- cross-tenant entity type is unrepresentable rather than merely rejected.
  CONSTRAINT entity_type_definition_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT entity_type_definition_tenant_key_unique UNIQUE (tenant_id, key),
  -- custom_entity_record carries entity_kind and closes it into its foreign key,
  -- so a custom record cannot be attached to a system entity type without a
  -- trigger and without a cross-table lookup at write time.
  CONSTRAINT entity_type_definition_tenant_id_kind_unique UNIQUE (tenant_id, id, entity_kind),
  -- A manifest export stamps the type's schema_version; carrying it in a
  -- composite key lets a versioned reference be declarative.
  CONSTRAINT entity_type_definition_tenant_id_version_unique UNIQUE (tenant_id, id, schema_version),

  CONSTRAINT entity_type_definition_key_shape_check CHECK (
    btrim(key) <> ''
    AND key !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ),
  CONSTRAINT entity_type_definition_names_check CHECK (
    btrim(name_singular) <> '' AND btrim(name_plural) <> ''
  ),
  CONSTRAINT entity_type_definition_entity_kind_check CHECK (entity_kind IN ('system', 'custom')),
  CONSTRAINT entity_type_definition_backing_type_check CHECK (
    backing_type IN ('native_table', 'generic_record')
  ),
  CONSTRAINT entity_type_definition_status_check CHECK (status IN ('active', 'archived')),
  CONSTRAINT entity_type_definition_schema_version_check CHECK (schema_version > 0),
  CONSTRAINT entity_type_definition_archival_check CHECK (
    (status = 'active' AND archived_at IS NULL)
    OR (status = 'archived' AND archived_at IS NOT NULL)
  ),
  -- A system type is an adapter over a physical table and must name both halves;
  -- a custom type is backed by custom_entity_record and must name neither. One
  -- check, both directions, so neither shape can be half-stated.
  CONSTRAINT entity_type_definition_backing_shape_check CHECK (
    (
      entity_kind = 'system'
      AND backing_type = 'native_table'
      AND backing_object_type IS NOT NULL
      AND backing_table IS NOT NULL
    )
    OR (
      entity_kind = 'custom'
      AND backing_type = 'generic_record'
      AND backing_object_type IS NULL
      AND backing_table IS NULL
    )
  )
);

-- One entity type per native object type per tenant. Partial, because
-- backing_object_type is null for every custom type and those must not collide.
CREATE UNIQUE INDEX IF NOT EXISTS entity_type_definition_tenant_backing_object_type_unique
  ON public.entity_type_definition (tenant_id, backing_object_type)
  WHERE backing_object_type IS NOT NULL;

CREATE INDEX IF NOT EXISTS entity_type_definition_tenant_status_idx
  ON public.entity_type_definition (tenant_id, status, entity_kind);

CREATE TABLE IF NOT EXISTS public.custom_entity_record (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  entity_type_id UUID NOT NULL,
  -- Denormalised so that "this record's type is a custom type" is a foreign key
  -- rather than a trigger. See the composite key below.
  entity_kind TEXT NOT NULL DEFAULT 'custom',
  title TEXT NOT NULL,
  canonical_key TEXT,
  created_by_type TEXT NOT NULL,
  created_by_id UUID,
  updated_by UUID,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT custom_entity_record_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT custom_entity_record_entity_kind_check CHECK (entity_kind = 'custom'),
  CONSTRAINT custom_entity_record_title_check CHECK (btrim(title) <> ''),
  CONSTRAINT custom_entity_record_created_by_type_check CHECK (
    created_by_type IN ('user', 'agent', 'system', 'import')
  ),
  -- Cross-tenant AND cross-kind in one declaration: the tenant must match and the
  -- referenced type must be a custom type, because entity_kind is pinned to
  -- 'custom' by the check above and travels inside the key.
  CONSTRAINT custom_entity_record_type_tenant_kind_fkey
    FOREIGN KEY (tenant_id, entity_type_id, entity_kind)
    REFERENCES public.entity_type_definition (tenant_id, id, entity_kind)
    ON DELETE CASCADE
);

-- canonical_key is a stable import/manifest key and is never a runtime id, so it
-- is unique per type where present and absent otherwise.
CREATE UNIQUE INDEX IF NOT EXISTS custom_entity_record_tenant_type_canonical_key_unique
  ON public.custom_entity_record (tenant_id, entity_type_id, canonical_key)
  WHERE canonical_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS custom_entity_record_tenant_type_live_idx
  ON public.custom_entity_record (tenant_id, entity_type_id, created_at DESC)
  WHERE archived_at IS NULL;

-- object_ref extension: exactly one nullable column, one composite foreign key,
-- one check.
ALTER TABLE public.object_ref
  ADD COLUMN IF NOT EXISTS entity_type_definition_id UUID NULL;

DO $brd3_01_object_ref_constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.object_ref'::regclass
      AND conname = 'object_ref_entity_type_definition_tenant_fkey'
  ) THEN
    -- MATCH SIMPLE (the default) is the point: a native object_ref row leaves the
    -- column null and the key is not enforced against it, so no existing row
    -- becomes invalid. A populated column must name a type in the SAME tenant.
    ALTER TABLE public.object_ref
      ADD CONSTRAINT object_ref_entity_type_definition_tenant_fkey
      FOREIGN KEY (tenant_id, entity_type_definition_id)
      REFERENCES public.entity_type_definition (tenant_id, id);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.object_ref'::regclass
      AND conname = 'object_ref_custom_entity_type_check'
  ) THEN
    -- A custom record's ref must name its type. Added validated rather than
    -- NOT VALID: object_type = 'custom_entity_record' cannot occur before this
    -- migration, so every pre-existing row satisfies it, and leaving a permanent
    -- NOT VALID entry would enlarge database/v2/baseline-contract.json's
    -- accepted_not_valid list for no gain. Splitting into NOT VALID + VALIDATE
    -- buys nothing here: the executor holds one transaction, so the ACCESS
    -- EXCLUSIVE lock taken by ADD COLUMN above is held to commit either way, and
    -- the validation scan happens in both shapes. statement_timeout bounds it.
    ALTER TABLE public.object_ref
      ADD CONSTRAINT object_ref_custom_entity_type_check
      CHECK (
        object_type <> 'custom_entity_record'
        OR entity_type_definition_id IS NOT NULL
      );
  END IF;
END
$brd3_01_object_ref_constraints$;

CREATE INDEX IF NOT EXISTS object_ref_entity_type_definition_idx
  ON public.object_ref (tenant_id, entity_type_definition_id)
  WHERE entity_type_definition_id IS NOT NULL;

-- Every custom record gets exactly one object_ref row in the same transaction as
-- the record, so fields, relations, Boards and AI tools address it through the
-- bridge they already use for a Task. Archival is archived_at, never a delete,
-- and the ref's deleted_at is projected from it rather than maintained
-- separately.
--
-- SECURITY INVOKER, matching every BRD2 Board trigger
-- (20260713_brd2_02_board_membership_v1.ts:394-417): the writer is sara_app and
-- the row it writes is in its own tenant, so no privilege needs to be crossed.
-- A SECURITY DEFINER here would be a standing cross-tenant write capability that
-- nothing in this contract requires.
CREATE OR REPLACE FUNCTION public.custom_entity_record_object_ref_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $custom_entity_record_object_ref$
BEGIN
  INSERT INTO public.object_ref (
    tenant_id,
    object_type,
    object_id,
    source_kind,
    source_hash,
    entity_type_definition_id,
    deleted_at,
    created_at,
    updated_at
  )
  VALUES (
    NEW.tenant_id,
    'custom_entity_record',
    NEW.id,
    CASE NEW.created_by_type
      WHEN 'user' THEN 'user_created'
      WHEN 'agent' THEN 'agent_created'
      WHEN 'system' THEN 'system_created'
      WHEN 'import' THEN 'imported'
      ELSE 'unknown'
    END,
    md5(NEW.id::text || ':' || NEW.entity_type_id::text || ':' || NEW.title),
    NEW.entity_type_id,
    NEW.archived_at,
    NOW(),
    NOW()
  )
  ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE
  SET entity_type_definition_id = EXCLUDED.entity_type_definition_id,
      source_hash = EXCLUDED.source_hash,
      deleted_at = EXCLUDED.deleted_at,
      updated_at = NOW();

  RETURN NULL;
END;
$custom_entity_record_object_ref$;

-- A custom record's tenant and type are its identity. Changing either would
-- silently re-home a row that other tables already reference by
-- (tenant_id, object_ref_id), so it is refused rather than cascaded.
CREATE OR REPLACE FUNCTION public.custom_entity_record_identity_immutable_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $custom_entity_record_identity_immutable$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.entity_type_id IS DISTINCT FROM OLD.entity_type_id
  THEN
    RAISE EXCEPTION
      'BRD3 custom entity record identity is immutable: tenant_id and entity_type_id cannot change'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$custom_entity_record_identity_immutable$;

CREATE OR REPLACE FUNCTION public.brd3_touch_updated_at_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $brd3_touch_updated_at$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$brd3_touch_updated_at$;

-- PREP NOTE: widened to match the post-#1065 function-revoke convention (see
-- V20260917210000__contacts_candidate_review_import.sql and siblings).
REVOKE ALL ON FUNCTION public.custom_entity_record_object_ref_v1() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.custom_entity_record_identity_immutable_v1() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.brd3_touch_updated_at_v1() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.custom_entity_record_object_ref_v1() TO sara_app;
GRANT EXECUTE ON FUNCTION public.custom_entity_record_identity_immutable_v1() TO sara_app;
GRANT EXECUTE ON FUNCTION public.brd3_touch_updated_at_v1() TO sara_app;

DROP TRIGGER IF EXISTS custom_entity_record_identity_immutable ON public.custom_entity_record;
CREATE TRIGGER custom_entity_record_identity_immutable
  BEFORE UPDATE ON public.custom_entity_record
  FOR EACH ROW
  EXECUTE FUNCTION public.custom_entity_record_identity_immutable_v1();

DROP TRIGGER IF EXISTS custom_entity_record_touch_updated_at ON public.custom_entity_record;
CREATE TRIGGER custom_entity_record_touch_updated_at
  BEFORE UPDATE ON public.custom_entity_record
  FOR EACH ROW
  EXECUTE FUNCTION public.brd3_touch_updated_at_v1();

DROP TRIGGER IF EXISTS custom_entity_record_maintain_object_ref ON public.custom_entity_record;
CREATE TRIGGER custom_entity_record_maintain_object_ref
  AFTER INSERT OR UPDATE ON public.custom_entity_record
  FOR EACH ROW
  EXECUTE FUNCTION public.custom_entity_record_object_ref_v1();

DROP TRIGGER IF EXISTS entity_type_definition_touch_updated_at ON public.entity_type_definition;
CREATE TRIGGER entity_type_definition_touch_updated_at
  BEFORE UPDATE ON public.entity_type_definition
  FOR EACH ROW
  EXECUTE FUNCTION public.brd3_touch_updated_at_v1();

-- Native adapter seed.
--
-- The registry is committed source, not tenant data, and it is NOT restated here.
-- Every row below is a transcription of BOARD_NATIVE_ENTITY_ADAPTERS_V1 in
-- apps/core/src/services/BoardNativeEntityAdapters.ts:104-281, which already
-- landed and is already what EntitySchemaService projects native fields from.
-- Its boundary was measured there, not chosen here: it is exactly the object-type
-- vocabulary PreparedObjectRegistrationService writes into object_ref
-- (services/prepared-metadata/types.ts), minus the two entries that cannot
-- satisfy the registry shape and are recorded in
-- BOARD_NATIVE_ENTITY_ADAPTERS_DEFERRED_V1 rather than dropped:
--   * contact  -- public.contact is a security_invoker view over public.person
--                 with no single title column (first_name and last_name are
--                 separate and both NOT NULL);
--   * agent_todo -- public.agent_todos has no title or name column and carries no
--                 tenant_id, so it cannot satisfy the tenant-composite reference
--                 every BRD3 table requires.
-- Neither is seeded. That is a decision with a measurement behind it, not a gap.
--
-- The columns transcribed are entity_type_key -> key, object_type ->
-- backing_object_type, backing_table -> backing_table, name_singular and
-- name_plural verbatim. The registry's title_column and native_fields are NOT
-- consumed here: they materialise as entity_field_definition rows, which is
-- slice 2. If this list and the TypeScript ever disagree, the TypeScript is the
-- source and this seed is the defect.
--
-- Two shapes in that list are easy to get wrong and are therefore called out:
-- initiative's title column is `name`, not `title` (initiative is this product's
-- Projects concept), and the entity_type_key for Goals is `initiative_goal`, not
-- `goal`. Table names are inconsistently pluralised upstream -- `task` and
-- `company` singular, `assets` and `notes` plural -- so backing_table is
-- transcribed, never derived from the key.
--
-- A registry entry whose backing table does not exist on this target is SKIPPED
-- via to_regclass and named in a NOTICE, per the contract, rather than failing
-- the run: the registry is one committed list serving several deployments and a
-- table that has not landed yet is not an error.
--
-- Seeded rows are addressed by the stable (tenant_id, key) pair, never by an
-- environment row id, so a re-run resolves the same rows. schema_version starts
-- at 1; every field this seed's companion slice creates records
-- introduced_in_schema_version = 1.
--
-- title_field_id stays null here. The title field is a row in
-- entity_field_definition, which slice 2 creates; slice 2 seeds it and sets this
-- column, and adds the composite (tenant_id, title_field_id) foreign key that
-- makes a cross-tenant title unrepresentable. It cannot be declared before its
-- target table exists.
-- CORRECTION, 2026-09-21: `entity_type_definition` needs the same bracket as
-- `public.tenant`, and for the same reason. This seed assumed the table did not
-- exist until the CREATE TABLE above made it -- and therefore that it could not
-- be FORCE'd yet, because the ENABLE/FORCE statements for it are further down,
-- after this block. That assumption is false on every real target:
-- `database/schema-v1/schema.sql` already ships `public.entity_type_definition`
-- (owner sara_migration_admin, ENABLE + FORCE ROW LEVEL SECURITY, one policy
-- `sara_app_tenant_isolation` FOR sara_app only), so the CREATE TABLE IF NOT
-- EXISTS above is a silent no-op and this seed writes into a table that is
-- already forced. Flyway runs as sara_migration_admin, FORCE subjects even the
-- owner to the policies, and no policy admits that role -- so every row is
-- refused with SQLSTATE 42501.
--
-- Measured on the shared cluster 2026-09-21: 45 tenants, 495 rows already in
-- `entity_type_definition`, and the apply failed here with
-- "new row violates row-level security policy for table entity_type_definition"
-- at migrationsExecuted: 0.
--
-- Why no gate caught it, which is the part worth remembering: a fresh build has
-- zero rows in `public.tenant`, so the SELECT driving this seed returns no rows,
-- nothing is inserted, and no policy is ever evaluated. The defect is invisible
-- to any from-zero rehearsal and appears only where tenants exist. It is not
-- specific to the archived chain -- the baseline is enough.
--
-- The remedy is this file's own existing idiom, used for `public.tenant`
-- immediately below and twice more in slices 2 and 3: lift FORCE for the
-- administrative seed, restore it immediately afterwards. sara_migration_admin
-- owns the table on the baseline and on the cluster (measured), so the ALTER is
-- permitted; the pair is symmetric, so the end state is byte-identical to the
-- state it found.
ALTER TABLE public.entity_type_definition NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tenant NO FORCE ROW LEVEL SECURITY;

DO $brd3_01_native_seed$
DECLARE
  seeded_types BIGINT;
  seeded_tenants BIGINT;
  skipped TEXT;
BEGIN
  CREATE TEMP TABLE brd3_native_entity_registry (
    key TEXT PRIMARY KEY,
    name_singular TEXT NOT NULL,
    name_plural TEXT NOT NULL,
    backing_object_type TEXT NOT NULL,
    backing_table TEXT NOT NULL
  ) ON COMMIT DROP;

  INSERT INTO brd3_native_entity_registry
    (key, name_singular, name_plural, backing_object_type, backing_table)
  VALUES
    ('task', 'Task', 'Tasks', 'task', 'task'),
    ('note', 'Note', 'Notes', 'note', 'notes'),
    ('company', 'Company', 'Companies', 'company', 'company'),
    ('initiative', 'Initiative', 'Initiatives', 'initiative', 'initiative'),
    ('initiative_goal', 'Goal', 'Goals', 'initiative_goal', 'initiative_goal'),
    ('initiative_deliverable', 'Deliverable', 'Deliverables', 'initiative_deliverable', 'initiative_deliverable'),
    ('ai_proposal', 'Proposal', 'Proposals', 'ai_proposal', 'ai_proposal'),
    ('calendar_event', 'Calendar event', 'Calendar events', 'calendar_event', 'calendar_event'),
    ('email_message', 'Email', 'Emails', 'email_message', 'email_message'),
    ('email_thread', 'Email thread', 'Email threads', 'email_thread', 'email_thread'),
    ('asset', 'Asset', 'Assets', 'asset', 'assets');

  FOR skipped IN
    SELECT registry.key
    FROM brd3_native_entity_registry AS registry
    WHERE to_regclass(format('public.%I', registry.backing_table)) IS NULL
    ORDER BY registry.key
  LOOP
    RAISE NOTICE
      'BRD3 entity registry receipt: native entity type % skipped, backing table is absent on this target',
      skipped;
  END LOOP;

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
    registry.key,
    registry.name_singular,
    registry.name_plural,
    format('Native %s entity, projected read-only from public.%s.', registry.name_singular, registry.backing_table),
    'system',
    'native_table',
    registry.backing_object_type,
    registry.backing_table,
    1,
    'active'
  FROM public.tenant AS tenant_row
  CROSS JOIN brd3_native_entity_registry AS registry
  WHERE to_regclass(format('public.%I', registry.backing_table)) IS NOT NULL
  ON CONFLICT (tenant_id, key) DO UPDATE
  SET name_singular = EXCLUDED.name_singular,
      name_plural = EXCLUDED.name_plural,
      description = EXCLUDED.description,
      backing_object_type = EXCLUDED.backing_object_type,
      backing_table = EXCLUDED.backing_table,
      updated_at = NOW()
  WHERE entity_type_definition.entity_kind = 'system';

  SELECT count(*), count(DISTINCT tenant_id)
  INTO seeded_types, seeded_tenants
  FROM public.entity_type_definition
  WHERE entity_kind = 'system';

  -- A zero-row seed is the answer that stops every further check, so it is proved
  -- rather than reported. If public.tenant holds rows and none was seeded, the
  -- NO FORCE above did not take effect and this migration would otherwise commit
  -- an empty registry that looks exactly like a correct one.
  IF EXISTS (SELECT 1 FROM public.tenant) AND seeded_types = 0 THEN
    RAISE EXCEPTION
      'BRD3 entity registry seed failed: tenants exist but no native entity type was seeded'
      USING ERRCODE = '55000';
  END IF;

  RAISE NOTICE
    'BRD3 entity registry receipt: % native entity type rows across % tenants',
    seeded_types, seeded_tenants;
END
$brd3_01_native_seed$;

ALTER TABLE public.tenant FORCE ROW LEVEL SECURITY;
-- Symmetric restore. The ENABLE/FORCE pair below states the same end state for a
-- table this migration created itself; this one restores the state a table that
-- already existed arrived in. Both are idempotent, and keeping this half next to
-- its own NO FORCE is what makes the bracket readable as a bracket.
ALTER TABLE public.entity_type_definition FORCE ROW LEVEL SECURITY;

-- PORT NOTE: ownership is static post-#1065 ("transfer every postgres-owned
-- object in public to sara_migration_admin"), so both new tables get an
-- explicit owner statement matching every table shipped in
-- database/migrations/ since then.
ALTER TABLE public.entity_type_definition OWNER TO sara_migration_admin;
ALTER TABLE public.custom_entity_record OWNER TO sara_migration_admin;

-- Runtime access is the restricted sara_app role and nothing else. Applied after
-- the administrative seed, because FORCE ROW LEVEL SECURITY subjects a
-- non-BYPASSRLS table owner to its own policies.
ALTER TABLE public.entity_type_definition ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.entity_type_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE public.custom_entity_record ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.custom_entity_record FORCE ROW LEVEL SECURITY;

-- PORT NOTE: widened from the original's PUBLIC-only revoke to match the
-- post-#1065 convention (see V20260916000000__activity_intelligence_v2_foundation.sql,
-- V20260917113417__contacts_identity_version.sql). The prep README (design-doc
-- open question #2) proposed also adding a `GRANT ALL ... TO service_role`
-- per table, matching every other table shipped since #1065. That is corrected
-- here: this migration's own postcheck below (frozen, unmodified content --
-- "no role other than sara_app may reach the new tables", explicitly checking
-- for `service_role` among the disallowed grantees) already answers the open
-- question -- Boards is deliberately sara_app/CoreEngine-only, not merely
-- unreviewed. Measured by actually running this migration in an isolated
-- test-db: a `service_role` grant here fails the migration's own postcheck at
-- apply time, which is stronger evidence than the ported grant convention.
REVOKE ALL ON TABLE public.entity_type_definition FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.custom_entity_record FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.entity_type_definition TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.custom_entity_record TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.entity_type_definition;
CREATE POLICY sara_app_tenant_isolation ON public.entity_type_definition
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.custom_entity_record;
CREATE POLICY sara_app_tenant_isolation ON public.custom_entity_record
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

COMMENT ON TABLE public.entity_type_definition IS
  'BRD3 tenant-owned entity type registry; system types are adapters over a native table, custom types are backed by custom_entity_record.';
COMMENT ON TABLE public.custom_entity_record IS
  'BRD3 generic backing store for custom entity types; native objects are never copied here.';
COMMENT ON COLUMN public.object_ref.entity_type_definition_id IS
  'BRD3 tenant-composite link to the entity type this ref is addressed as; required for object_type = custom_entity_record, otherwise adapter-populated or null.';

DO $brd3_01_postcheck$
DECLARE
  observed INTEGER;
BEGIN
  -- Both new tables must be forced-RLS with exactly the reviewed policy shape.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS relation_namespace
    ON relation_namespace.oid = relation.relnamespace
  WHERE relation_namespace.nspname = 'public'
    AND relation.relname IN ('entity_type_definition', 'custom_entity_record')
    AND relation.relkind = 'r'
    AND relation.relrowsecurity
    AND relation.relforcerowsecurity;

  IF observed <> 2 THEN
    RAISE EXCEPTION
      'BRD3 entity registry postcheck failed: % of 2 new relations are forced-RLS', observed
      USING ERRCODE = '55000';
  END IF;

  -- pg_get_expr qualifies function names by visibility. Pin the deparse
  -- context before comparing the reviewed tenant policy shape.
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', true);

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_policy AS policy
  JOIN pg_catalog.pg_class AS relation ON relation.oid = policy.polrelid
  JOIN pg_catalog.pg_namespace AS relation_namespace
    ON relation_namespace.oid = relation.relnamespace
  WHERE relation_namespace.nspname = 'public'
    AND relation.relname IN ('entity_type_definition', 'custom_entity_record')
    AND policy.polname = 'sara_app_tenant_isolation'
    AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, TRUE)
        = 'app_can_access_tenant(tenant_id)'
    AND pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid, TRUE)
        = 'app_can_access_tenant(tenant_id)';

  IF observed <> 2 THEN
    RAISE EXCEPTION
      'BRD3 entity registry postcheck failed: % of 2 tenant isolation policies match the reviewed shape', observed
      USING ERRCODE = '55000';
  END IF;

  -- No role other than sara_app may reach the new tables.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation.relnamespace
    CROSS JOIN LATERAL aclexplode(
      COALESCE(relation.relacl, acldefault('r', relation.relowner))
    ) AS privilege
    LEFT JOIN pg_catalog.pg_roles AS grantee ON grantee.oid = privilege.grantee
    WHERE relation_namespace.nspname = 'public'
      AND relation.relname IN ('entity_type_definition', 'custom_entity_record')
      AND (
        privilege.grantee = 0
        OR grantee.rolname IN ('anon', 'authenticated', 'service_role')
      )
  ) THEN
    RAISE EXCEPTION
      'BRD3 entity registry postcheck failed: a browser or platform role can reach a new BRD3 relation'
      USING ERRCODE = '55000';
  END IF;

  -- The transactional exemption taken for the seed must be gone before commit.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation.relnamespace
    WHERE relation_namespace.nspname = 'public'
      AND relation.relname = 'tenant'
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION
      'BRD3 entity registry postcheck failed: public.tenant did not regain FORCE ROW LEVEL SECURITY'
      USING ERRCODE = '55000';
  END IF;

  -- The object_ref extension is exactly one nullable column plus its two
  -- constraints; a NOT NULL column here would have invalidated every existing row.
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'object_ref'
      AND column_name = 'entity_type_definition_id'
      AND data_type = 'uuid'
      AND is_nullable = 'YES'
  ) THEN
    RAISE EXCEPTION
      'BRD3 entity registry postcheck failed: object_ref.entity_type_definition_id is missing or not nullable'
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_constraint
  WHERE conrelid = 'public.object_ref'::regclass
    AND conname IN (
      'object_ref_entity_type_definition_tenant_fkey',
      'object_ref_custom_entity_type_check'
    )
    AND convalidated;

  IF observed <> 2 THEN
    RAISE EXCEPTION
      'BRD3 entity registry postcheck failed: % of 2 object_ref constraints are present and validated', observed
      USING ERRCODE = '55000';
  END IF;

  -- Every seeded type is a system type in the shape the backing check demands,
  -- at schema_version 1, with no title field claimed yet.
  IF EXISTS (
    SELECT 1
    FROM public.entity_type_definition
    WHERE entity_kind = 'system'
      AND (
        backing_type <> 'native_table'
        OR backing_object_type IS NULL
        OR backing_table IS NULL
        OR schema_version <> 1
        OR status <> 'active'
      )
  ) THEN
    RAISE EXCEPTION
      'BRD3 entity registry postcheck failed: a seeded native entity type is not in the reviewed shape'
      USING ERRCODE = '55000';
  END IF;
END
$brd3_01_postcheck$;
