-- =============================================================================
-- BRD3 migration path (E07). Ported from PR #960 into Schema V1 with the
-- ownership/grant convention corrections documented at
-- database/forward/brd3-portierung-vorbereitung/README.md (kept for history).
-- Source: PR #960, database/forward/migrations/20260912020000_brd3_03_relation_field_graph_v1.sql
-- (Draft, mergeable: CONFLICTING as of 2026-09-18). This slice creates no new
-- tables/functions requiring an ownership fix beyond the one function REVOKE
-- widened below — see README.md.
-- =============================================================================
--
-- BRD3 slice 3 of 3: relation field values as edges in the singular graph.
--
-- Qualifies public.object_relationship by the relation field an edge was entered
-- through, seeds the one platform-owned relationship_type_definition row Board
-- relation edges carry, replaces the graph's unique tuple with two mutually
-- exclusive partial unique indexes, adds the tenant-composite foreign keys the
-- graph has never had, and installs the deferred single-cardinality guard.
-- Frozen contract:
-- docs/plans/boards/BRD3-entity-and-field-contract.md#object_relationship-extension.
--
-- Requires 20260912010000_brd3_02_typed_fields_and_values_v1, which requires
-- 20260912000000_brd3_01_entity_registry_v1. The preflight refuses rather than
-- assuming either.
--
-- Slice 2 documents a blocking finding this slice inherits transitively: BRD3's contract requires a
-- native FK from board_membership_field_value onto public.board_membership, but the grant that FK
-- needs (REFERENCES for sara_migration_admin) collides with the Schema V1 boards contract's frozen
-- ACL allowlist in database/schema-v1/verify.sql, which `pnpm db:migrate` always runs after Flyway
-- applies cleanly. Measured, not assumed: an isolated test-db rehearsal with the grant applied ran
-- all migrations including this one to `success: true`, then failed at that verify step. This slice
-- is never reached until that conflict is resolved by an owner/architecture decision -- see the
-- BLOCKED ON AN OWNER/ARCHITECTURE DECISION note in
-- V20260921190100__brd3_02_typed_fields_and_values_v1.sql for the full finding and the two ways out.
--
-- What this migration deliberately does NOT touch:
--   * every value table. No relation value is ever written to one; both already
--     carry CHECK (field_type NOT IN ('relation','formula','rollup')), so a
--     relation value row is unrepresentable rather than merely discouraged. The
--     specification's referenced_object_ref_id column is rejected for the same
--     reason: it would be a second source of truth for a relation, which is the
--     second relationship framework the milestone's non_goals forbid.
--   * the relationship_type_definition catalogue beyond ONE seeded row. That
--     catalogue is global and platform-admin writable per BRD0; a tenant never
--     writes it, which is exactly why a Board relation field cannot mint its own
--     type and instead reuses board_field_relation, qualified per field by the new
--     column.
--   * object_relationship's row-level security. It has none today -- no committed
--     migration enables or forces RLS on it -- and turning it on here would be a
--     behaviour change to a populated platform table that this contract does not
--     authorise and no BRD3 rehearsal covers. What this migration DOES do about
--     cross-tenant reachability is the tenant-composite foreign keys below, which
--     is the part the contract asks for. The absence of RLS on the graph is
--     therefore a stated, unchanged pre-existing condition, not an oversight and
--     not something this migration quietly fixed.
--   * the existing indexes object_relationship_source_idx,
--     object_relationship_target_idx and object_relationship_type_idx.
--
-- Why the unique tuple is replaced, and why that replacement is not a relaxation.
-- The graph carries
--   UNIQUE (tenant_id, source_object_ref_id, target_object_ref_id, relationship_type)
-- (20260507_object_intelligence_graph_v1.ts:339). That tuple cannot express two
-- different relation fields pointing from the same source to the same target --
-- "Blocked by" and "Related to" from one Task to one Task -- which is an ordinary
-- Board shape. It is replaced by two partial unique indexes over disjoint
-- populations:
--   * the original four columns WHERE entity_field_definition_id IS NULL. Every
--     row that exists before this migration has NULL there, because the column is
--     created by this migration. That predicate therefore covers exactly the
--     pre-existing population and preserves its semantics byte for byte;
--   * the four columns plus entity_field_definition_id WHERE it IS NOT NULL, for
--     Board-qualified edges only.
-- No row that exists today becomes legal under a weaker rule, and no row that is
-- illegal today becomes legal. This is the one place BRD3 modifies an existing
-- constraint, and it is reversible.
--
-- The constraint is dropped by catalogue lookup, never by name. PostgreSQL
-- generated its name from the column list and truncated it to 63 characters, so
-- the name in any given database is an artefact rather than a fact; the DO block
-- below finds the unique constraint whose column set is exactly those four and
-- drops that one. A name match would work on one cluster and silently no-op on
-- another.
--
-- Why the tenant-composite foreign keys are added NOT VALID and then validated.
-- object_relationship references object_ref(id) without tenant qualification
-- (20260507_object_intelligence_graph_v1.ts:323-324), so a cross-tenant edge is
-- structurally possible today. Adding (tenant_id, source_object_ref_id) and
-- (tenant_id, target_object_ref_id) closes that. They are added NOT VALID and
-- validated in a later step, after a preflight that NAMES the offending rows: a
-- bare VALIDATE on pre-existing bad data fails with a row count and no identity,
-- and "which rows" is the whole question an operator will have.
--
-- That preflight has to see every tenant. If public.object_ref is
-- relforcerowsecurity, the migration owner is subject to its own policies and the
-- scan would report zero cross-tenant rows -- the same silent-zero that slices 1
-- and 2 defuse for public.tenant and entity_type_definition. So the exemption is
-- taken conditionally, only if the flag is actually set, only as NO FORCE (never
-- DISABLE, so sara_app stays policy-bound), under a SHARE lock taken first and
-- held to commit, and restored inside the same DO block -- which is also where the
-- restoration is asserted from the catalogue, because only that block knows what
-- the observed prior state was.
--
-- Independently: referential integrity checks bypass row security in PostgreSQL,
-- so the VALIDATE step would have caught a cross-tenant row either way. The
-- exemption exists so the failure names the rows, not so the failure happens.
--
-- Why single cardinality is a deferred constraint trigger. A relation field's
-- cardinality lives in config_json under the key `cardinality`
-- (BOARD_RELATION_CARDINALITY_CONFIG_KEY, packages/contracts/src/boards/entity-schema.ts:519);
-- absent or unreadable means `multi`, because the storage is a graph and a graph's
-- natural cardinality is many. There is deliberately no second storage shape for a
-- single relation. The trigger is INITIALLY DEFERRED because the governed replace
-- path deactivates the outgoing edge and activates the new one inside one
-- transaction, and an immediate count would see both.
--
-- Ownership: measured, and adopted in scope. This migration ALTERs public.object_relationship and
-- flips the FORCE flag on public.object_ref for the preflight scan; both require ownership.
-- Measured live on the shared cluster: public.object_relationship is owned by postgres,
-- public.object_ref by sara_migration_admin.
--
-- postgres ownership of the graph is the pre-governance default rather than a defect: ownership
-- tracks the path a relation was created through, and public.object_relationship was created by
-- the legacy Kysely runner (20260507_object_intelligence_graph_v1.ts), which executes as postgres.
-- The precondition is what is new, not the owner. The reviewed entry therefore declares an
-- atomicOwnerTransition over exactly public.object_ref and public.object_relationship -- the two
-- relations this file alters -- and over nothing else; slice 2 declares none, because it alters
-- only a relation the governed role already owns.
--
-- Plain DDL, no CONCURRENTLY: one transaction per forward migration.
--
-- Idempotence: ADD COLUMN IF NOT EXISTS, CREATE INDEX IF NOT EXISTS,
-- pg_constraint-guarded ALTERs including the VALIDATE step, a catalogue-driven
-- drop that finds nothing on a second run, CREATE OR REPLACE FUNCTION, DROP
-- TRIGGER IF EXISTS before CREATE, and a seed with ON CONFLICT DO UPDATE.
--
-- Reversal:
-- database/forward/rollbacks/20260912020000_brd3_03_relation_field_graph_v1.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $brd3_03_preflight$
DECLARE
  required_relation TEXT;
  actual_owner NAME;
  object_ref_was_forced BOOLEAN;
  offending_edges TEXT;
BEGIN
  FOREACH required_relation IN ARRAY ARRAY[
    'public.object_ref',
    'public.object_relationship',
    'public.relationship_type_definition',
    'public.entity_field_definition'
  ]
  LOOP
    IF to_regclass(required_relation) IS NULL THEN
      RAISE EXCEPTION
        'BRD3 relation graph preflight failed: required relation % is missing', required_relation
        USING ERRCODE = '42P01';
    END IF;
  END LOOP;

  -- object_relationship is altered, and object_ref has its FORCE flag flipped for
  -- the scan below; both require ownership. relationship_type_definition is only
  -- inserted into.
  FOREACH required_relation IN ARRAY ARRAY[
    'public.object_relationship',
    'public.object_ref'
  ]
  LOOP
    SELECT pg_catalog.pg_get_userbyid(relation.relowner)
    INTO actual_owner
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = required_relation::regclass;

    IF NOT pg_catalog.pg_has_role(CURRENT_USER, actual_owner, 'USAGE') THEN
      RAISE EXCEPTION
        'BRD3 relation graph preflight failed: % is owned by % and the executing role % cannot alter it',
        required_relation, actual_owner, CURRENT_USER
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  IF NOT pg_catalog.has_table_privilege(
    CURRENT_USER, 'public.relationship_type_definition', 'INSERT, UPDATE'
  ) THEN
    RAISE EXCEPTION
      'BRD3 relation graph preflight failed: the executing role % cannot seed relationship_type_definition',
      CURRENT_USER
      USING ERRCODE = '42501';
  END IF;

  IF NOT pg_catalog.has_table_privilege(
    CURRENT_USER, 'public.entity_field_definition', 'REFERENCES'
  ) THEN
    RAISE EXCEPTION
      'BRD3 relation graph preflight failed: the executing role % lacks REFERENCES on entity_field_definition',
      CURRENT_USER
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.entity_field_definition'::regclass
      AND conname = 'entity_field_definition_tenant_id_unique'
      AND contype = 'u'
  ) THEN
    RAISE EXCEPTION
      'BRD3 relation graph preflight failed: entity_field_definition_tenant_id_unique is missing'
      USING ERRCODE = '42704';
  END IF;

  -- Freeze both sides before the catalogue flip and hold to commit.
  LOCK TABLE public.object_ref IN SHARE MODE;
  LOCK TABLE public.object_relationship IN SHARE MODE;

  SELECT relation.relforcerowsecurity
  INTO object_ref_was_forced
  FROM pg_catalog.pg_class AS relation
  WHERE relation.oid = 'public.object_ref'::regclass;

  IF object_ref_was_forced THEN
    EXECUTE 'ALTER TABLE public.object_ref NO FORCE ROW LEVEL SECURITY';
  END IF;

  -- Name the rows, do not merely count them. Bounded, because an operator needs a
  -- handle rather than a dump.
  SELECT string_agg(candidate.id::text, ', ' ORDER BY candidate.id)
  INTO offending_edges
  FROM (
    SELECT edge.id
    FROM public.object_relationship AS edge
    LEFT JOIN public.object_ref AS source_ref
      ON source_ref.id = edge.source_object_ref_id
    LEFT JOIN public.object_ref AS target_ref
      ON target_ref.id = edge.target_object_ref_id
    WHERE source_ref.id IS NULL
       OR target_ref.id IS NULL
       OR source_ref.tenant_id IS DISTINCT FROM edge.tenant_id
       OR target_ref.tenant_id IS DISTINCT FROM edge.tenant_id
    ORDER BY edge.id
    LIMIT 50
  ) AS candidate;

  IF object_ref_was_forced THEN
    EXECUTE 'ALTER TABLE public.object_ref FORCE ROW LEVEL SECURITY';
  END IF;

  -- Restored to exactly the state observed above, asserted here rather than in the
  -- postcheck: only this block knows what that state was.
  IF (
    SELECT relation.relforcerowsecurity
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = 'public.object_ref'::regclass
  ) IS DISTINCT FROM object_ref_was_forced THEN
    RAISE EXCEPTION
      'BRD3 relation graph preflight failed: public.object_ref did not regain its observed FORCE ROW LEVEL SECURITY state'
      USING ERRCODE = '55000';
  END IF;

  IF offending_edges IS NOT NULL THEN
    RAISE EXCEPTION
      'BRD3 relation graph preflight failed: object_relationship rows reference an object_ref in another tenant or none at all: %',
      offending_edges
      USING ERRCODE = '23503';
  END IF;
END
$brd3_03_preflight$;

ALTER TABLE public.object_relationship
  ADD COLUMN IF NOT EXISTS entity_field_definition_id UUID NULL;

-- One platform-seeded catalogue row. Tenants never write this table, which keeps
-- BRD0's "global catalogs remain platform-admin writable" intact while still
-- giving every Board relation value a registered type. Addressed by its stable
-- relationship_type key, never by an environment row id.
--
-- auto_confirm_policy is 'never' on purpose: a Board relation value is entered
-- through a governed intent by a person, and nothing in BRD3 promotes a scored
-- candidate into one. allowed_source_types and allowed_target_types stay empty --
-- unrestricted at the catalogue level -- because the restriction that matters is
-- per field, in config_json, not per type.
--
-- FIX, measured 2026-09-18 by actually running this migration: relationship_type_definition is
-- owned by sara_migration_admin and carries ENABLE + FORCE ROW LEVEL SECURITY with policies granted
-- only `TO sara_app` (no policy names sara_migration_admin), so this INSERT failed with
-- "new row violates row-level security policy for table relationship_type_definition" the first
-- time this migration was actually applied. FORCE subjects the table owner to its own policies,
-- exactly the class of failure slice 1 and slice 2 already defuse for public.tenant and
-- entity_type_definition (see their own NO FORCE / FORCE comments) -- this seed needed the identical
-- treatment and did not have it. NO FORCE only, never DISABLE, so sara_app stays fully policy-bound
-- throughout.
--
-- Restoring FORCE is deferred to the very end of this file, after the postcheck, rather than
-- immediately after this INSERT -- also measured, not assumed. This migration's own postcheck reads
-- this same row back to prove the seed actually landed (rather than trusting the INSERT's apparent
-- success), and that read runs as sara_migration_admin too: restoring FORCE here would make the
-- postcheck's own SELECT see zero rows under the identical policy gap and fail with "the
-- board_field_relation catalogue row is absent," even though the INSERT committed correctly. Exactly
-- the silent-zero shape slice 1 and slice 2 defuse for their own seeds, one guarded read too early.
ALTER TABLE public.relationship_type_definition NO FORCE ROW LEVEL SECURITY;

INSERT INTO public.relationship_type_definition (
  relationship_type,
  label,
  inverse_relationship_type,
  allowed_source_types,
  allowed_target_types,
  description,
  auto_confirm_policy,
  is_active
) VALUES (
  'board_field_relation',
  'Board field relation',
  NULL,
  ARRAY[]::TEXT[],
  ARRAY[]::TEXT[],
  'Confirmed value of a BRD3 relation field; the field it was entered through is named by object_relationship.entity_field_definition_id.',
  'never',
  TRUE
)
ON CONFLICT (relationship_type) DO UPDATE
SET label = EXCLUDED.label,
    inverse_relationship_type = EXCLUDED.inverse_relationship_type,
    allowed_source_types = EXCLUDED.allowed_source_types,
    allowed_target_types = EXCLUDED.allowed_target_types,
    description = EXCLUDED.description,
    auto_confirm_policy = EXCLUDED.auto_confirm_policy,
    is_active = EXCLUDED.is_active,
    updated_at = NOW();

DO $brd3_03_graph_constraints$
DECLARE
  legacy_unique_constraint NAME;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.object_relationship'::regclass
      AND conname = 'object_relationship_entity_field_definition_tenant_fkey'
  ) THEN
    -- MATCH SIMPLE: a pre-BRD3 edge leaves the column null and is not checked
    -- against this key, so no existing row becomes invalid. No ON DELETE action,
    -- so the default NO ACTION applies: a field definition is archived and never
    -- deleted under this contract, and silently deleting confirmed relation edges
    -- because a definition row went away is not a behaviour anyone asked for.
    ALTER TABLE public.object_relationship
      ADD CONSTRAINT object_relationship_entity_field_definition_tenant_fkey
      FOREIGN KEY (tenant_id, entity_field_definition_id)
      REFERENCES public.entity_field_definition (tenant_id, id);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.object_relationship'::regclass
      AND conname = 'object_relationship_board_field_type_check'
  ) THEN
    -- A field-qualified edge is a Board relation value and carries the one seeded
    -- type; an unqualified edge is anything the graph already held.
    ALTER TABLE public.object_relationship
      ADD CONSTRAINT object_relationship_board_field_type_check
      CHECK (
        entity_field_definition_id IS NULL
        OR relationship_type = 'board_field_relation'
      );
  END IF;

  -- Create the replacement indexes BEFORE dropping the constraint they replace, so
  -- there is never an instant in this transaction in which the pre-existing
  -- population is unprotected.
  CREATE UNIQUE INDEX IF NOT EXISTS object_relationship_tenant_pair_type_unique
    ON public.object_relationship (
      tenant_id,
      source_object_ref_id,
      target_object_ref_id,
      relationship_type
    )
    WHERE entity_field_definition_id IS NULL;

  CREATE UNIQUE INDEX IF NOT EXISTS object_relationship_tenant_pair_type_field_unique
    ON public.object_relationship (
      tenant_id,
      source_object_ref_id,
      target_object_ref_id,
      relationship_type,
      entity_field_definition_id
    )
    WHERE entity_field_definition_id IS NOT NULL;

  -- Found by column set, not by name: PostgreSQL generated and truncated the name
  -- of the original UNIQUE, so it is an artefact of this cluster rather than a
  -- fact about the schema.
  SELECT constraint_record.conname
  INTO legacy_unique_constraint
  FROM pg_catalog.pg_constraint AS constraint_record
  WHERE constraint_record.conrelid = 'public.object_relationship'::regclass
    AND constraint_record.contype = 'u'
    AND (
      SELECT array_agg(attribute.attname::text ORDER BY attribute.attname)
      FROM unnest(constraint_record.conkey) AS key(attnum)
      JOIN pg_catalog.pg_attribute AS attribute
        ON attribute.attrelid = constraint_record.conrelid
       AND attribute.attnum = key.attnum
    ) = ARRAY[
      'relationship_type',
      'source_object_ref_id',
      'target_object_ref_id',
      'tenant_id'
    ];

  IF legacy_unique_constraint IS NOT NULL THEN
    EXECUTE format(
      'ALTER TABLE public.object_relationship DROP CONSTRAINT %I',
      legacy_unique_constraint
    );
    RAISE NOTICE
      'BRD3 relation graph receipt: replaced unique constraint % with two partial unique indexes',
      legacy_unique_constraint;
  END IF;

  -- The tenant-composite keys the graph has never had. NOT VALID first: the
  -- preflight above already proved and named the exception set, and this split
  -- keeps the two failure modes distinguishable in the migration log.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.object_relationship'::regclass
      AND conname = 'object_relationship_source_object_ref_tenant_fkey'
  ) THEN
    ALTER TABLE public.object_relationship
      ADD CONSTRAINT object_relationship_source_object_ref_tenant_fkey
      FOREIGN KEY (tenant_id, source_object_ref_id)
      REFERENCES public.object_ref (tenant_id, id)
      ON DELETE CASCADE
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.object_relationship'::regclass
      AND conname = 'object_relationship_target_object_ref_tenant_fkey'
  ) THEN
    ALTER TABLE public.object_relationship
      ADD CONSTRAINT object_relationship_target_object_ref_tenant_fkey
      FOREIGN KEY (tenant_id, target_object_ref_id)
      REFERENCES public.object_ref (tenant_id, id)
      ON DELETE CASCADE
      NOT VALID;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.object_relationship'::regclass
      AND conname = 'object_relationship_source_object_ref_tenant_fkey'
      AND NOT convalidated
  ) THEN
    ALTER TABLE public.object_relationship
      VALIDATE CONSTRAINT object_relationship_source_object_ref_tenant_fkey;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.object_relationship'::regclass
      AND conname = 'object_relationship_target_object_ref_tenant_fkey'
      AND NOT convalidated
  ) THEN
    ALTER TABLE public.object_relationship
      VALIDATE CONSTRAINT object_relationship_target_object_ref_tenant_fkey;
  END IF;
END
$brd3_03_graph_constraints$;

CREATE INDEX IF NOT EXISTS object_relationship_entity_field_definition_idx
  ON public.object_relationship (tenant_id, entity_field_definition_id, source_object_ref_id)
  WHERE entity_field_definition_id IS NOT NULL AND is_active;

-- Single-cardinality guard.
--
-- SECURITY INVOKER, like every other BRD3 and BRD2 Board trigger: the edge and the
-- definition are in the writer's own tenant. Absent or unreadable cardinality
-- means `multi`, matching boardRelationCardinalityFromConfig, so a field that
-- never declared one is not silently narrowed to single.
CREATE OR REPLACE FUNCTION public.object_relationship_single_cardinality_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $object_relationship_single_cardinality$
DECLARE
  declared_cardinality TEXT;
  active_edges BIGINT;
BEGIN
  IF NEW.entity_field_definition_id IS NULL OR NOT NEW.is_active THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(definition.config_json ->> 'cardinality', 'multi')
  INTO declared_cardinality
  FROM public.entity_field_definition AS definition
  WHERE definition.tenant_id = NEW.tenant_id
    AND definition.id = NEW.entity_field_definition_id;

  IF declared_cardinality IS DISTINCT FROM 'single' THEN
    RETURN NULL;
  END IF;

  SELECT count(*)
  INTO active_edges
  FROM public.object_relationship AS edge
  WHERE edge.tenant_id = NEW.tenant_id
    AND edge.source_object_ref_id = NEW.source_object_ref_id
    AND edge.entity_field_definition_id = NEW.entity_field_definition_id
    AND edge.is_active;

  IF active_edges > 1 THEN
    RAISE EXCEPTION
      'BRD3 relation cardinality violation: a single-cardinality relation field holds % active edges from this source',
      active_edges
      USING ERRCODE = '23505';
  END IF;

  RETURN NULL;
END;
$object_relationship_single_cardinality$;

-- PREP NOTE: widened to match the post-#1065 function-revoke convention.
REVOKE ALL ON FUNCTION public.object_relationship_single_cardinality_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.object_relationship_single_cardinality_v1() TO sara_app;

DROP TRIGGER IF EXISTS object_relationship_single_cardinality ON public.object_relationship;
CREATE CONSTRAINT TRIGGER object_relationship_single_cardinality
  AFTER INSERT OR UPDATE ON public.object_relationship
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.object_relationship_single_cardinality_v1();

COMMENT ON COLUMN public.object_relationship.entity_field_definition_id IS
  'BRD3 relation field this edge is the confirmed value of; NULL for every edge the graph held before BRD3, and only ever set together with relationship_type = board_field_relation.';

DO $brd3_03_postcheck$
DECLARE
  observed INTEGER;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'object_relationship'
      AND column_name = 'entity_field_definition_id'
      AND data_type = 'uuid'
      AND is_nullable = 'YES'
  ) THEN
    RAISE EXCEPTION
      'BRD3 relation graph postcheck failed: object_relationship.entity_field_definition_id is missing or not nullable'
      USING ERRCODE = '55000';
  END IF;

  -- The one seeded catalogue row, in the reviewed shape.
  IF NOT EXISTS (
    SELECT 1
    FROM public.relationship_type_definition
    WHERE relationship_type = 'board_field_relation'
      AND is_active
      AND auto_confirm_policy = 'never'
  ) THEN
    RAISE EXCEPTION
      'BRD3 relation graph postcheck failed: the board_field_relation catalogue row is absent or not in the reviewed shape'
      USING ERRCODE = '55000';
  END IF;

  -- The three foreign keys and the qualifying check, all present and all
  -- validated. A NOT VALID survivor here would be a tenant boundary that is only
  -- enforced for new rows.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_constraint
  WHERE conrelid = 'public.object_relationship'::regclass
    AND convalidated
    AND conname IN (
      'object_relationship_entity_field_definition_tenant_fkey',
      'object_relationship_source_object_ref_tenant_fkey',
      'object_relationship_target_object_ref_tenant_fkey',
      'object_relationship_board_field_type_check'
    );

  IF observed <> 4 THEN
    RAISE EXCEPTION
      'BRD3 relation graph postcheck failed: % of 4 graph constraints are present and validated', observed
      USING ERRCODE = '55000';
  END IF;

  -- Exactly one uniqueness rule per population: the two partial indexes exist and
  -- the four-column UNIQUE constraint they replace is gone. Both halves are
  -- asserted, because keeping the old constraint alongside the new indexes would
  -- silently forbid the two-fields-same-pair case this slice exists to allow.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_indexes
  WHERE schemaname = 'public'
    AND tablename = 'object_relationship'
    AND indexname IN (
      'object_relationship_tenant_pair_type_unique',
      'object_relationship_tenant_pair_type_field_unique'
    );

  IF observed <> 2 THEN
    RAISE EXCEPTION
      'BRD3 relation graph postcheck failed: % of 2 partial unique indexes are present', observed
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = 'public.object_relationship'::regclass
      AND constraint_record.contype = 'u'
      AND (
        SELECT array_agg(attribute.attname::text ORDER BY attribute.attname)
        FROM unnest(constraint_record.conkey) AS key(attnum)
        JOIN pg_catalog.pg_attribute AS attribute
          ON attribute.attrelid = constraint_record.conrelid
         AND attribute.attnum = key.attnum
      ) = ARRAY[
        'relationship_type',
        'source_object_ref_id',
        'target_object_ref_id',
        'tenant_id'
      ]
  ) THEN
    RAISE EXCEPTION
      'BRD3 relation graph postcheck failed: the pre-BRD3 unique tuple is still present alongside its replacement'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger AS guard
    JOIN pg_catalog.pg_class AS relation ON relation.oid = guard.tgrelid
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation.relnamespace
    WHERE relation_namespace.nspname = 'public'
      AND relation.relname = 'object_relationship'
      AND guard.tgname = 'object_relationship_single_cardinality'
      AND guard.tgconstraint <> 0
      AND guard.tgdeferrable
      AND guard.tginitdeferred
      AND NOT guard.tgisinternal
  ) THEN
    RAISE EXCEPTION
      'BRD3 relation graph postcheck failed: the deferred single-cardinality constraint trigger is missing'
      USING ERRCODE = '55000';
  END IF;
END
$brd3_03_postcheck$;

-- Restores the transactional exemption taken above so sara_migration_admin stays fully policy-bound
-- once this migration is done reading and writing the catalogue seed row. Deferred to here, after
-- the postcheck above has independently re-read that row, rather than run immediately after the
-- INSERT -- see the FIX comment above the INSERT for why running it earlier makes the postcheck
-- blind to the very row it exists to verify.
ALTER TABLE public.relationship_type_definition FORCE ROW LEVEL SECURITY;
