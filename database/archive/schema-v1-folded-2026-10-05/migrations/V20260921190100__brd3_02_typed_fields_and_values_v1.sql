-- =============================================================================
-- BRD3 migration path (E07). Ported from PR #960 into Schema V1 with the
-- ownership/grant convention corrections documented at
-- database/forward/brd3-portierung-vorbereitung/README.md (kept for history).
-- Source: PR #960, database/forward/migrations/20260912010000_brd3_02_typed_fields_and_values_v1.sql
-- (Draft, mergeable: CONFLICTING as of 2026-09-18).
-- =============================================================================
--
-- BRD3 slice 2 of 3: typed field definitions, their option catalogue, and the two
-- value tables.
--
-- Creates public.entity_field_definition, public.entity_field_option,
-- public.entity_field_value, public.entity_field_value_option,
-- public.board_membership_field_value and
-- public.board_membership_field_value_option; closes
-- entity_type_definition.title_field_id with the composite foreign key its target
-- table only now exists for; installs the is_unique constraint trigger; seeds the
-- adapter-projected native fields; and puts forced RLS and the restricted
-- sara_app grant on all six new tables. Frozen contract:
-- docs/plans/boards/BRD3-entity-and-field-contract.md#migration-contract.
--
-- Requires 20260912000000_brd3_01_entity_registry_v1. The preflight refuses
-- rather than assuming it, because every table here is keyed into
-- entity_type_definition.
--
-- PRIVILEGE NOTE, resolved 2026-09-21. This block previously read "BLOCKED ON AN OWNER/
-- ARCHITECTURE DECISION" and described, correctly and in detail, why the composite foreign key
-- below could not be created. The finding stands; the conclusion drawn from it did not. It is
-- rewritten rather than deleted because the reasoning is the part worth keeping.
--
-- The finding. `board_membership_field_value_membership_tenant_fkey` references
-- public.board_membership, which is owned by supabase_admin -- one of the eleven relations PR
-- #1065's postgres-only ownership transfer never covered. PostgreSQL requires REFERENCES on the
-- referenced columns. Flyway runs every statement under `SET ROLE sara_migration_admin`
-- (flyway.initSql, scripts/db-v1/flyway.conf), and that role owns neither the table nor any role
-- that does, so it cannot grant itself the privilege. Re-measured 2026-09-21 from a session whose
-- session_user is sara_migration_executor -- the only role `migrate` may connect as
-- (scripts/db-v1/lib.mjs:969) -- against a PostgreSQL 17.6.1.074 cluster carrying the live ACL
-- shape: SET ROLE supabase_admin and SET ROLE postgres are both "permission denied to set role",
-- and the self-grant is "permission denied for table board_membership". No migration can do this.
--
-- The conclusion that did not stand. The old text concluded that "there is no grantee/privilege
-- combination that satisfies both this migration's FK requirement and that allowlist", and that
-- resolving it needed either a reviewed baseline cutover widening the boards ACL contract, or
-- abandoning the native foreign key for a SECURITY DEFINER validation trigger. Both conclusions
-- follow from reading the allowlist as covering privileges in general. It covers table-level
-- privileges: `$sara_schema_v1_boards_contract$` in database/schema-v1/verify.sql explodes
-- pg_class.relacl and asserts 20 entries over {supabase_admin, postgres, sara_app}. A COLUMN-level
-- grant is stored in pg_attribute.attacl and adds nothing to pg_class.relacl. Measured by running
-- that block's ACL predicate verbatim against both shapes on the reproduced cluster:
--
--     grant shape      invalid entries   total relacl entries   verify.sql
--     column-level               0                20            passes unchanged
--     table-level                1                21            'board table ... ACL differs'
--
-- So the foreign key below is created by a role holding exactly
--
--     GRANT REFERENCES (tenant_id, board_id, id) ON TABLE public.board_membership
--       TO sara_migration_admin;
--
-- and nothing else. Measured on the same cluster: with that grant the constraint is created by
-- sara_migration_admin with convalidated = t and enforces on insert, while the grantee still has
-- no SELECT, INSERT, UPDATE, DELETE, and no table-wide REFERENCES. No baseline payload moves, no
-- epoch is rebound, and the boards ACL contract is satisfied as written rather than widened.
--
-- Where the grant comes from. It is cluster convergence, in the same shape as the ownership
-- transfer that preceded it: scripts/db-v1/cli.mjs issues it on `fresh` and `adopt-v1` (which
-- connect as an administrator) and refuses before Flyway starts on `migrate` (which cannot), and
-- scripts/db-v1/schema-v1-board-reference-grant.mjs is the one-shot operator command for a
-- cluster that is already registered. The full reasoning, and the both-poled end-state assertion
-- that keeps the grant from quietly becoming something wider, live in
-- scripts/db-v1/board-reference-grant-scope.mjs.
--
-- What this migration deliberately does NOT touch:
--   * object_relationship. Relation values are edges in the singular graph, and
--     that is slice 3. No relation value is ever written to a value table: the
--     specification's referenced_object_ref_id column is dropped from the
--     contract, because keeping it would be a second source of truth for a
--     relation and exactly the second relationship framework the milestone
--     forbids. The per-type check below makes a relation value row unwritable.
--   * task_board, task, board_scope and board_membership. They are referenced,
--     never altered. board_membership already declares
--     board_membership_tenant_board_id_unique UNIQUE (tenant_id, board_id, id)
--     (20260713_brd2_02_board_membership_v1.ts:158), and task_board already
--     declares uq_task_board_id_tenant ON (id, tenant_id)
--     (20260713_board_core_v1.ts:24), so both composite references exist today
--     and this migration adds no index to a BRD1/BRD2 table.
--   * object_field_definition and the rest of the platform-owned Prepared/Object
--     Intelligence catalog.
--
-- Why the value tables carry denormalised field_type, field_scope, field_is_system
-- and field_board_id. Four rules -- right type, right scope, not an
-- adapter-projected native field, and not another Board's field -- become one
-- declarative composite foreign key plus a handful of checks, with no trigger and
-- no cross-table lookup at write time. Three consequences are intended, not
-- incidental:
--   * a field's type cannot be changed while values exist. A type change is a new
--     field; that is the contract's position, and here it is the storage's.
--   * a value row against an is_system field is unrepresentable, not merely
--     rejected: CHECK (field_is_system = FALSE) plus the key means the adapter's
--     projected native fields keep their values in the native table, where they
--     already are.
--   * "Board-local values cannot leak between Boards" is a fact about the keys
--     rather than a rule the service remembers. The same board_id appears in the
--     membership key and in the definition key on every board_membership_field_value
--     row, so a Board A value physically cannot name a Board B field or a Board B
--     membership.
--
-- The closed field_type enum and its typed-column mapping are NOT restated here.
-- They are transcribed from BOARD_ENTITY_FIELD_TYPES_V1 and
-- BOARD_ENTITY_FIELD_STORAGE_V1 in packages/contracts/src/boards/entity-schema.ts,
-- which is the single committed source and already ships with its own divergence
-- test against BOARD_MANIFEST_FIELD_TYPES_V1. The per-type check is written as
-- one equality per value column rather than as an eighteen-branch CASE, because
-- the equality form makes "exactly these columns non-null, every other one null"
-- a single readable line per column and cannot drift between branches.
--
-- value_json is created and is required to be NULL for every v1 field type. That
-- is not an oversight: the frozen storage table maps rich_text to value_text and
-- multi_select to the child mapping, so no v1 type claims it. It is recorded that
-- way in entity-schema.ts too. It exists because the frozen storage shape has it,
-- and a type that claims it later is a contract change with a check change.
--
-- Why is_unique is a constraint trigger and not an index. A per-field partial
-- unique index would require DDL at tenant-write time -- a tenant creating a field
-- would run CREATE INDEX -- which is not a shape this repository grants to the
-- runtime role. The comparison is btrim(lower(value_text)) for text, url and
-- email and exact for number, scoped to (tenant_id, field_definition_id), and it
-- is written once here; EntityValueService's pre-check pushes the same expression
-- into SQL deliberately so the two cannot drift into two dialects of one rule.
--
-- Why is_required is not a NOT NULL. A required field added to an entity type that
-- already has rows would make the additive migration rule unsatisfiable. It is a
-- service-boundary rule over the object's own entity type. is_required and
-- is_unique are both rejected outright for board_membership scope, by check:
-- BRD2 memberships materialise from derived scope origins without a user
-- interaction, so a required Board-local field would make a derived membership
-- unsatisfiable.
--
-- Why the seed lifts FORCE ROW LEVEL SECURITY on entity_type_definition. Slice 1
-- enabled and forced it. FORCE subjects the table owner to its own policies and
-- the only policy is TO sara_app, so the native field seed -- which reads the
-- seeded system types and writes back title_field_id -- would otherwise see zero
-- rows and seed nothing while reporting success. Same reasoning, same narrow
-- shape and same postcheck as slice 1 does for public.tenant: NO FORCE only,
-- never DISABLE, so sara_app stays fully policy-bound throughout. No separate
-- SHARE lock is taken: the ALTER TABLE that adds the title_field_id key already
-- holds ACCESS EXCLUSIVE on that table for the rest of the transaction.
--
-- Ownership: nothing is adopted, because nothing here needs it. The only relation this migration
-- ALTERs is public.entity_type_definition, which slice 1 creates under the same governed role and
-- therefore already owns. Everything else it names -- public.tenant, public.task_board,
-- public.board_membership, public.object_ref -- is only referenced, and a foreign key needs the
-- REFERENCES privilege rather than ownership. That is what the preflight asserts, so this
-- migration does not claim an ownership requirement it does not have and its reviewed entry
-- declares no atomicOwnerTransition.
--
-- Plain DDL, no CONCURRENTLY: one transaction per forward migration. All six
-- tables are created empty here, so every index is built over zero rows.
--
-- Idempotence: CREATE TABLE / INDEX IF NOT EXISTS, pg_constraint-guarded ALTERs,
-- CREATE OR REPLACE FUNCTION, DROP TRIGGER/POLICY IF EXISTS before CREATE, and a
-- seed keyed by (tenant_id, entity_type_id, key) with ON CONFLICT DO UPDATE.
--
-- Reversal:
-- database/forward/rollbacks/20260912010000_brd3_02_typed_fields_and_values_v1.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $brd3_02_preflight$
DECLARE
  required_relation TEXT;
  actual_owner NAME;
BEGIN
  FOREACH required_relation IN ARRAY ARRAY[
    'public.tenant',
    'public.object_ref',
    'public.task_board',
    'public.board_membership',
    'public.entity_type_definition',
    'public.custom_entity_record'
  ]
  LOOP
    IF to_regclass(required_relation) IS NULL THEN
      RAISE EXCEPTION
        'BRD3 typed fields preflight failed: required relation % is missing', required_relation
        USING ERRCODE = '42P01';
    END IF;
  END LOOP;

  IF to_regprocedure('public.app_can_access_tenant(uuid)') IS NULL THEN
    RAISE EXCEPTION
      'BRD3 typed fields preflight failed: the tenant security authority is missing'
      USING ERRCODE = '42883';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_app') THEN
    RAISE EXCEPTION
      'BRD3 typed fields preflight failed: the restricted runtime role sara_app is absent'
      USING ERRCODE = '42704';
  END IF;

  -- entity_type_definition is ALTERed and has its FORCE flag flipped here, so it
  -- must be owned. Everything else in the list is only referenced, and a foreign
  -- key needs REFERENCES, not ownership -- so that is what is asserted, rather
  -- than an ownership requirement this migration does not actually have.
  SELECT pg_catalog.pg_get_userbyid(relation.relowner)
  INTO actual_owner
  FROM pg_catalog.pg_class AS relation
  WHERE relation.oid = 'public.entity_type_definition'::regclass;

  IF NOT pg_catalog.pg_has_role(CURRENT_USER, actual_owner, 'USAGE') THEN
    RAISE EXCEPTION
      'BRD3 typed fields preflight failed: public.entity_type_definition is owned by % and the executing role % cannot alter it',
      actual_owner, CURRENT_USER
      USING ERRCODE = '42501';
  END IF;

  FOREACH required_relation IN ARRAY ARRAY[
    'public.tenant',
    'public.object_ref',
    'public.task_board',
    'public.entity_type_definition'
  ]
  LOOP
    IF NOT pg_catalog.has_table_privilege(CURRENT_USER, required_relation, 'REFERENCES') THEN
      RAISE EXCEPTION
        'BRD3 typed fields preflight failed: the executing role % lacks REFERENCES on %',
        CURRENT_USER, required_relation
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  -- public.board_membership is checked per column rather than per table, and that difference is
  -- load-bearing rather than stylistic. It is the one reference target this migration does not
  -- own: it belongs to supabase_admin, and `database/schema-v1/verify.sql`'s boards contract
  -- asserts after every migrate that its pg_class ACL holds exactly 20 entries whose grantees are
  -- only {supabase_admin, postgres, sara_app}. A table-level GRANT REFERENCES writes a 21st entry
  -- for a grantee outside that set and fails the mandatory post-migrate verify; a column-level
  -- grant writes to pg_attribute.attacl and leaves pg_class.relacl untouched. So the privilege
  -- this migration is given is column-scoped, and `has_table_privilege` — which answers FALSE for
  -- a column-level grant — is the wrong question to ask about it.
  --
  -- The grant is cluster convergence, not something a migration can perform: Flyway runs under
  -- `SET ROLE sara_migration_admin`, which owns neither this table nor a role that does, and
  -- `migrate` may only connect as sara_migration_executor, which cannot reach supabase_admin.
  -- scripts/db-v1/cli.mjs converges it automatically on `fresh` and `adopt-v1` and refuses before
  -- Flyway starts on `migrate`, so this preflight should never be the thing that reports it — it
  -- is the second, independent pole, kept because a migration that assumes its own preconditions
  -- is a migration that fails halfway.
  FOREACH required_relation IN ARRAY ARRAY['tenant_id', 'board_id', 'id']
  LOOP
    IF NOT pg_catalog.has_column_privilege(
      CURRENT_USER, 'public.board_membership', required_relation, 'REFERENCES'
    ) THEN
      RAISE EXCEPTION
        'BRD3 typed fields preflight failed: the executing role % lacks REFERENCES on public.board_membership.%; run `node scripts/db-v1/schema-v1-board-reference-grant.mjs apply --confirm` once, as an administrator, on this cluster',
        CURRENT_USER, required_relation
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  -- The three composite reference targets this migration declares keys against.
  -- Two are BRD1/BRD2 constraints and one is a BRD2 unique index; a foreign key
  -- may reference either, but not their absence.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.board_membership'::regclass
      AND conname = 'board_membership_tenant_board_id_unique'
      AND contype = 'u'
  ) THEN
    RAISE EXCEPTION
      'BRD3 typed fields preflight failed: board_membership_tenant_board_id_unique is missing'
      USING ERRCODE = '42704';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'task_board'
      AND indexname = 'uq_task_board_id_tenant'
  ) THEN
    RAISE EXCEPTION
      'BRD3 typed fields preflight failed: uq_task_board_id_tenant is missing'
      USING ERRCODE = '42704';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'object_ref'
      AND indexname = 'idx_object_ref_tenant_id_id_unique'
  ) THEN
    RAISE EXCEPTION
      'BRD3 typed fields preflight failed: idx_object_ref_tenant_id_id_unique is missing'
      USING ERRCODE = '42704';
  END IF;
END
$brd3_02_preflight$;

CREATE TABLE IF NOT EXISTS public.entity_field_definition (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  entity_type_id UUID NOT NULL,
  -- Null for object scope, required for board_membership scope.
  board_id UUID,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  field_type TEXT NOT NULL,
  scope TEXT NOT NULL,
  is_system BOOLEAN NOT NULL DEFAULT FALSE,
  native_column TEXT,
  is_required BOOLEAN NOT NULL DEFAULT FALSE,
  is_unique BOOLEAN NOT NULL DEFAULT FALSE,
  default_value JSONB,
  validation_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  sort_order INTEGER NOT NULL DEFAULT 0,
  introduced_in_schema_version INTEGER NOT NULL DEFAULT 1,
  retired_in_schema_version INTEGER,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT entity_field_definition_tenant_id_unique UNIQUE (tenant_id, id),
  -- The reference target for entity_field_value: type, scope and "is an adapter
  -- field" all travel inside one key.
  CONSTRAINT entity_field_definition_tenant_id_value_key_unique
    UNIQUE (tenant_id, id, field_type, scope, is_system),
  -- The reference target for board_membership_field_value. The frozen contract
  -- names UNIQUE (tenant_id, id, board_id) in its constraint list and then
  -- declares the Board-local key over
  -- (tenant_id, id, field_type, scope, board_id); a foreign key needs a unique
  -- constraint over exactly its referenced columns, so both are created rather
  -- than one being silently substituted for the other.
  CONSTRAINT entity_field_definition_tenant_id_board_unique UNIQUE (tenant_id, id, board_id),
  CONSTRAINT entity_field_definition_tenant_id_board_value_key_unique
    UNIQUE (tenant_id, id, field_type, scope, board_id),

  CONSTRAINT entity_field_definition_entity_type_tenant_fkey
    FOREIGN KEY (tenant_id, entity_type_id)
    REFERENCES public.entity_type_definition (tenant_id, id)
    ON DELETE CASCADE,
  -- task_board is still the single physical Board row store per BRD0, and its
  -- composite unique index is (id, tenant_id) in that order.
  CONSTRAINT entity_field_definition_board_tenant_fkey
    FOREIGN KEY (board_id, tenant_id)
    REFERENCES public.task_board (id, tenant_id)
    ON DELETE CASCADE,

  CONSTRAINT entity_field_definition_key_shape_check CHECK (
    btrim(key) <> ''
    AND key !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ),
  CONSTRAINT entity_field_definition_name_check CHECK (btrim(name) <> ''),
  -- The closed v1 enum, transcribed from BOARD_ENTITY_FIELD_TYPES_V1.
  CONSTRAINT entity_field_definition_field_type_check CHECK (
    field_type IN (
      'text',
      'rich_text',
      'url',
      'email',
      'number',
      'human_hours',
      'checkbox',
      'date',
      'datetime',
      'date_range',
      'select',
      'status',
      'multi_select',
      'user',
      'ai_employee',
      'relation',
      'formula',
      'rollup'
    )
  ),
  CONSTRAINT entity_field_definition_scope_check CHECK (scope IN ('object', 'board_membership')),
  CONSTRAINT entity_field_definition_scope_board_check CHECK (
    (scope = 'object' AND board_id IS NULL)
    OR (scope = 'board_membership' AND board_id IS NOT NULL)
  ),
  -- An adapter-projected native field is object-scoped and names the column it
  -- projects; nothing else may name one.
  CONSTRAINT entity_field_definition_system_shape_check CHECK (
    (is_system AND scope = 'object' AND native_column IS NOT NULL)
    OR (NOT is_system AND native_column IS NULL)
  ),
  -- A membership is not an object and the graph addresses objects, so a
  -- Board-local relation field would need a second relation framework.
  CONSTRAINT entity_field_definition_board_relation_check CHECK (
    scope = 'object' OR field_type <> 'relation'
  ),
  -- Derived BRD2 memberships materialise without a user interaction.
  CONSTRAINT entity_field_definition_required_scope_check CHECK (
    NOT is_required OR scope = 'object'
  ),
  -- is_unique is object-scope only and only on the four comparable types, matching
  -- BOARD_UNIQUE_CAPABLE_FIELD_TYPES_V1.
  CONSTRAINT entity_field_definition_unique_scope_check CHECK (
    NOT is_unique
    OR (scope = 'object' AND field_type IN ('text', 'url', 'email', 'number'))
  ),
  CONSTRAINT entity_field_definition_validation_json_object_check CHECK (
    jsonb_typeof(validation_json) = 'object'
  ),
  CONSTRAINT entity_field_definition_config_json_object_check CHECK (
    jsonb_typeof(config_json) = 'object'
  ),
  CONSTRAINT entity_field_definition_schema_version_check CHECK (
    introduced_in_schema_version > 0
    AND (
      retired_in_schema_version IS NULL
      OR retired_in_schema_version > introduced_in_schema_version
    )
  ),
  -- A retired field carries the version it was retired in and the moment it was
  -- retired, or neither. The effective schema at any version stays a query over
  -- this table, so no snapshot or history table is introduced.
  CONSTRAINT entity_field_definition_retirement_shape_check CHECK (
    (retired_in_schema_version IS NULL) = (archived_at IS NULL)
  )
);

-- Key uniqueness is two partial unique indexes rather than one constraint over a
-- nullable board_id: two partial indexes state the intent explicitly and do not
-- depend on NULLS NOT DISTINCT.
CREATE UNIQUE INDEX IF NOT EXISTS entity_field_definition_object_scope_key_unique
  ON public.entity_field_definition (tenant_id, entity_type_id, key)
  WHERE board_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS entity_field_definition_board_scope_key_unique
  ON public.entity_field_definition (tenant_id, entity_type_id, board_id, key)
  WHERE board_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS entity_field_definition_type_live_idx
  ON public.entity_field_definition (tenant_id, entity_type_id, sort_order)
  WHERE retired_in_schema_version IS NULL;

CREATE INDEX IF NOT EXISTS entity_field_definition_board_live_idx
  ON public.entity_field_definition (tenant_id, board_id, sort_order)
  WHERE board_id IS NOT NULL AND retired_in_schema_version IS NULL;

-- The title field is a row in the table above, which references
-- entity_type_definition; the key could not be declared in slice 1 because its
-- target table did not exist. The composite (tenant_id, title_field_id) makes a
-- cross-tenant title unrepresentable. ON DELETE SET NULL, not CASCADE: losing the
-- title field must not delete the entity type.
DO $brd3_02_title_field_key$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.entity_type_definition'::regclass
      AND conname = 'entity_type_definition_title_field_tenant_fkey'
  ) THEN
    ALTER TABLE public.entity_type_definition
      ADD CONSTRAINT entity_type_definition_title_field_tenant_fkey
      FOREIGN KEY (tenant_id, title_field_id)
      REFERENCES public.entity_field_definition (tenant_id, id)
      ON DELETE SET NULL;
  END IF;
END
$brd3_02_title_field_key$;

CREATE TABLE IF NOT EXISTS public.entity_field_option (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  field_definition_id UUID NOT NULL,
  key TEXT NOT NULL,
  label TEXT NOT NULL,
  color TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT entity_field_option_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT entity_field_option_tenant_field_key_unique
    UNIQUE (tenant_id, field_definition_id, key),
  -- The reference target that keeps a single-select value's option on the value's
  -- own field.
  CONSTRAINT entity_field_option_tenant_id_field_unique
    UNIQUE (tenant_id, id, field_definition_id),

  CONSTRAINT entity_field_option_field_tenant_fkey
    FOREIGN KEY (tenant_id, field_definition_id)
    REFERENCES public.entity_field_definition (tenant_id, id)
    ON DELETE CASCADE,

  CONSTRAINT entity_field_option_key_shape_check CHECK (
    btrim(key) <> ''
    AND key !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ),
  CONSTRAINT entity_field_option_label_check CHECK (btrim(label) <> '')
);

-- At most one default per field. Partial, so the many non-default options do not
-- collide with each other.
CREATE UNIQUE INDEX IF NOT EXISTS entity_field_option_single_default_unique
  ON public.entity_field_option (tenant_id, field_definition_id)
  WHERE is_default;

CREATE INDEX IF NOT EXISTS entity_field_option_field_live_idx
  ON public.entity_field_option (tenant_id, field_definition_id, sort_order)
  WHERE archived_at IS NULL;

CREATE TABLE IF NOT EXISTS public.entity_field_value (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL,
  field_definition_id UUID NOT NULL,
  field_type TEXT NOT NULL,
  field_scope TEXT NOT NULL DEFAULT 'object',
  field_is_system BOOLEAN NOT NULL DEFAULT FALSE,
  value_text TEXT,
  value_number NUMERIC,
  value_boolean BOOLEAN,
  value_date DATE,
  value_datetime TIMESTAMPTZ,
  value_date_end DATE,
  value_json JSONB,
  option_id UUID,
  updated_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT entity_field_value_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT entity_field_value_object_field_unique
    UNIQUE (tenant_id, object_ref_id, field_definition_id),
  -- The reference target for the multi-select child mapping; carrying field_type
  -- in the key is what makes the mapping exist for multi_select and nothing else.
  CONSTRAINT entity_field_value_tenant_id_field_type_unique UNIQUE (tenant_id, id, field_type),

  CONSTRAINT entity_field_value_object_ref_tenant_fkey
    FOREIGN KEY (tenant_id, object_ref_id)
    REFERENCES public.object_ref (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT entity_field_value_definition_tenant_fkey
    FOREIGN KEY (tenant_id, field_definition_id, field_type, field_scope, field_is_system)
    REFERENCES public.entity_field_definition (tenant_id, id, field_type, scope, is_system)
    ON DELETE CASCADE,
  -- NO ACTION, deliberately, rather than RESTRICT or CASCADE. RESTRICT fires
  -- immediately and would abort the legitimate cascade that deleting a field
  -- definition performs, where the option row and the value row that names it are
  -- removed by the same statement; NO ACTION is checked at end of statement and
  -- tolerates exactly that while still refusing to leave an orphan. CASCADE was
  -- rejected because deleting an option would then silently delete the value.
  CONSTRAINT entity_field_value_option_tenant_fkey
    FOREIGN KEY (tenant_id, option_id, field_definition_id)
    REFERENCES public.entity_field_option (tenant_id, id, field_definition_id),

  CONSTRAINT entity_field_value_scope_check CHECK (field_scope = 'object'),
  CONSTRAINT entity_field_value_native_check CHECK (field_is_system = FALSE),
  -- relation lives in object_relationship; formula and rollup are computed by BRD9
  -- and stored nowhere. All three are unrepresentable here rather than rejected
  -- by a service that could forget.
  CONSTRAINT entity_field_value_storable_type_check CHECK (
    field_type NOT IN ('relation', 'formula', 'rollup')
  ),
  -- Exactly the typed columns the type allows are non-null and every other one is
  -- null. One equality per value column; the right-hand side is the frozen
  -- BOARD_ENTITY_FIELD_STORAGE_V1 mapping, column by column.
  CONSTRAINT entity_field_value_typed_shape_check CHECK (
    (value_text IS NOT NULL)
      = (field_type IN ('text', 'rich_text', 'url', 'email', 'user', 'ai_employee'))
    AND (value_number IS NOT NULL) = (field_type IN ('number', 'human_hours'))
    AND (value_boolean IS NOT NULL) = (field_type = 'checkbox')
    AND (value_date IS NOT NULL) = (field_type IN ('date', 'date_range'))
    AND (value_datetime IS NOT NULL) = (field_type = 'datetime')
    AND (value_date_end IS NOT NULL) = (field_type = 'date_range')
    AND value_json IS NULL
    AND (option_id IS NOT NULL) = (field_type IN ('select', 'status'))
  ),
  CONSTRAINT entity_field_value_date_range_order_check CHECK (
    field_type <> 'date_range' OR value_date_end >= value_date
  )
);

CREATE INDEX IF NOT EXISTS entity_field_value_field_idx
  ON public.entity_field_value (tenant_id, field_definition_id);

CREATE INDEX IF NOT EXISTS entity_field_value_option_idx
  ON public.entity_field_value (tenant_id, option_id)
  WHERE option_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.entity_field_value_option (
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  value_id UUID NOT NULL,
  option_id UUID NOT NULL,
  field_type TEXT NOT NULL DEFAULT 'multi_select',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- The mapping has no surrogate id: the pair it maps IS its identity, which is
  -- also the uniqueness the contract states.
  CONSTRAINT entity_field_value_option_pkey PRIMARY KEY (tenant_id, value_id, option_id),
  CONSTRAINT entity_field_value_option_multi_select_check CHECK (field_type = 'multi_select'),
  CONSTRAINT entity_field_value_option_value_tenant_fkey
    FOREIGN KEY (tenant_id, value_id, field_type)
    REFERENCES public.entity_field_value (tenant_id, id, field_type)
    ON DELETE CASCADE,
  CONSTRAINT entity_field_value_option_option_tenant_fkey
    FOREIGN KEY (tenant_id, option_id)
    REFERENCES public.entity_field_option (tenant_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS entity_field_value_option_option_idx
  ON public.entity_field_value_option (tenant_id, option_id);

CREATE TABLE IF NOT EXISTS public.board_membership_field_value (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  board_id UUID NOT NULL,
  board_membership_id UUID NOT NULL,
  field_definition_id UUID NOT NULL,
  field_type TEXT NOT NULL,
  field_scope TEXT NOT NULL DEFAULT 'board_membership',
  field_board_id UUID NOT NULL,
  value_text TEXT,
  value_number NUMERIC,
  value_boolean BOOLEAN,
  value_date DATE,
  value_datetime TIMESTAMPTZ,
  value_date_end DATE,
  value_json JSONB,
  option_id UUID,
  updated_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT board_membership_field_value_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT board_membership_field_value_membership_field_unique
    UNIQUE (tenant_id, board_membership_id, field_definition_id),
  CONSTRAINT board_membership_field_value_tenant_id_field_type_unique
    UNIQUE (tenant_id, id, field_type),

  -- board_id travels in both keys below. That is the whole non-leak guarantee:
  -- the membership must be on this Board and the field must be defined on this
  -- Board, and the check under them pins field_board_id to board_id.
  CONSTRAINT board_membership_field_value_membership_tenant_fkey
    FOREIGN KEY (tenant_id, board_id, board_membership_id)
    REFERENCES public.board_membership (tenant_id, board_id, id)
    ON DELETE CASCADE,
  CONSTRAINT board_membership_field_value_definition_tenant_fkey
    FOREIGN KEY (tenant_id, field_definition_id, field_type, field_scope, field_board_id)
    REFERENCES public.entity_field_definition (tenant_id, id, field_type, scope, board_id)
    ON DELETE CASCADE,
  -- NO ACTION for the same reason as on entity_field_value above.
  CONSTRAINT board_membership_field_value_option_tenant_fkey
    FOREIGN KEY (tenant_id, option_id, field_definition_id)
    REFERENCES public.entity_field_option (tenant_id, id, field_definition_id),

  CONSTRAINT board_membership_field_value_scope_check CHECK (field_scope = 'board_membership'),
  CONSTRAINT board_membership_field_value_board_check CHECK (field_board_id = board_id),
  CONSTRAINT board_membership_field_value_storable_type_check CHECK (
    field_type NOT IN ('relation', 'formula', 'rollup')
  ),
  CONSTRAINT board_membership_field_value_typed_shape_check CHECK (
    (value_text IS NOT NULL)
      = (field_type IN ('text', 'rich_text', 'url', 'email', 'user', 'ai_employee'))
    AND (value_number IS NOT NULL) = (field_type IN ('number', 'human_hours'))
    AND (value_boolean IS NOT NULL) = (field_type = 'checkbox')
    AND (value_date IS NOT NULL) = (field_type IN ('date', 'date_range'))
    AND (value_datetime IS NOT NULL) = (field_type = 'datetime')
    AND (value_date_end IS NOT NULL) = (field_type = 'date_range')
    AND value_json IS NULL
    AND (option_id IS NOT NULL) = (field_type IN ('select', 'status'))
  ),
  CONSTRAINT board_membership_field_value_date_range_order_check CHECK (
    field_type <> 'date_range' OR value_date_end >= value_date
  )
);

CREATE INDEX IF NOT EXISTS board_membership_field_value_board_field_idx
  ON public.board_membership_field_value (tenant_id, board_id, field_definition_id);

CREATE INDEX IF NOT EXISTS board_membership_field_value_option_idx
  ON public.board_membership_field_value (tenant_id, option_id)
  WHERE option_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.board_membership_field_value_option (
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  value_id UUID NOT NULL,
  option_id UUID NOT NULL,
  field_type TEXT NOT NULL DEFAULT 'multi_select',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT board_membership_field_value_option_pkey PRIMARY KEY (tenant_id, value_id, option_id),
  CONSTRAINT board_membership_field_value_option_multi_select_check CHECK (
    field_type = 'multi_select'
  ),
  CONSTRAINT board_membership_field_value_option_value_tenant_fkey
    FOREIGN KEY (tenant_id, value_id, field_type)
    REFERENCES public.board_membership_field_value (tenant_id, id, field_type)
    ON DELETE CASCADE,
  CONSTRAINT board_membership_field_value_option_option_tenant_fkey
    FOREIGN KEY (tenant_id, option_id)
    REFERENCES public.entity_field_option (tenant_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS board_membership_field_value_option_option_idx
  ON public.board_membership_field_value_option (tenant_id, option_id);

-- is_unique enforcement.
--
-- A constraint trigger rather than an index, because a per-field partial unique
-- index would mean DDL at tenant-write time. DEFERRABLE INITIALLY IMMEDIATE, so
-- the ordinary case fails at the offending statement and a governed multi-row
-- write may defer it explicitly. SECURITY INVOKER, matching every BRD2 Board
-- trigger: the row being checked and the definition being read are both in the
-- writer's own tenant.
CREATE OR REPLACE FUNCTION public.entity_field_value_unique_guard_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $entity_field_value_unique_guard$
DECLARE
  field_is_unique BOOLEAN;
BEGIN
  SELECT definition.is_unique
  INTO field_is_unique
  FROM public.entity_field_definition AS definition
  WHERE definition.tenant_id = NEW.tenant_id
    AND definition.id = NEW.field_definition_id;

  IF field_is_unique IS NOT TRUE THEN
    RETURN NULL;
  END IF;

  -- Comparison is btrim(lower(...)) for the three text-shaped types and exact for
  -- number, scoped to (tenant_id, field_definition_id). EntityValueService pushes
  -- the identical expression into SQL for its pre-check; two dialects of one rule
  -- is how they would drift.
  IF NEW.field_type IN ('text', 'url', 'email') THEN
    IF NEW.value_text IS NOT NULL AND EXISTS (
      SELECT 1
      FROM public.entity_field_value AS other
      WHERE other.tenant_id = NEW.tenant_id
        AND other.field_definition_id = NEW.field_definition_id
        AND other.id <> NEW.id
        AND btrim(lower(other.value_text)) = btrim(lower(NEW.value_text))
    ) THEN
      RAISE EXCEPTION
        'BRD3 unique field violation: a value for this field already exists in this tenant'
        USING ERRCODE = '23505';
    END IF;
  ELSIF NEW.field_type = 'number' THEN
    IF NEW.value_number IS NOT NULL AND EXISTS (
      SELECT 1
      FROM public.entity_field_value AS other
      WHERE other.tenant_id = NEW.tenant_id
        AND other.field_definition_id = NEW.field_definition_id
        AND other.id <> NEW.id
        AND other.value_number = NEW.value_number
    ) THEN
      RAISE EXCEPTION
        'BRD3 unique field violation: a value for this field already exists in this tenant'
        USING ERRCODE = '23505';
    END IF;
  END IF;

  RETURN NULL;
END;
$entity_field_value_unique_guard$;

-- PREP NOTE: widened to match the post-#1065 function-revoke convention.
REVOKE ALL ON FUNCTION public.entity_field_value_unique_guard_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.entity_field_value_unique_guard_v1() TO sara_app;

DROP TRIGGER IF EXISTS entity_field_value_unique_guard ON public.entity_field_value;
CREATE CONSTRAINT TRIGGER entity_field_value_unique_guard
  AFTER INSERT OR UPDATE ON public.entity_field_value
  DEFERRABLE INITIALLY IMMEDIATE
  FOR EACH ROW
  EXECUTE FUNCTION public.entity_field_value_unique_guard_v1();

DROP TRIGGER IF EXISTS entity_field_definition_touch_updated_at ON public.entity_field_definition;
CREATE TRIGGER entity_field_definition_touch_updated_at
  BEFORE UPDATE ON public.entity_field_definition
  FOR EACH ROW
  EXECUTE FUNCTION public.brd3_touch_updated_at_v1();

DROP TRIGGER IF EXISTS entity_field_option_touch_updated_at ON public.entity_field_option;
CREATE TRIGGER entity_field_option_touch_updated_at
  BEFORE UPDATE ON public.entity_field_option
  FOR EACH ROW
  EXECUTE FUNCTION public.brd3_touch_updated_at_v1();

DROP TRIGGER IF EXISTS entity_field_value_touch_updated_at ON public.entity_field_value;
CREATE TRIGGER entity_field_value_touch_updated_at
  BEFORE UPDATE ON public.entity_field_value
  FOR EACH ROW
  EXECUTE FUNCTION public.brd3_touch_updated_at_v1();

DROP TRIGGER IF EXISTS board_membership_field_value_touch_updated_at
  ON public.board_membership_field_value;
CREATE TRIGGER board_membership_field_value_touch_updated_at
  BEFORE UPDATE ON public.board_membership_field_value
  FOR EACH ROW
  EXECUTE FUNCTION public.brd3_touch_updated_at_v1();

-- Native field seed.
--
-- Transcribed from the native_fields arrays of BOARD_NATIVE_ENTITY_ADAPTERS_V1
-- (apps/core/src/services/BoardNativeEntityAdapters.ts:104-281). The registry's
-- `field(native_column, name, field_type)` helper sets key = native_column, so the
-- stable key of a native field IS the column it projects. Every row is
-- is_system = TRUE, object-scoped, board_id null, and
-- introduced_in_schema_version = 1, matching the schema_version = 1 slice 1 seeded.
--
-- The values themselves are NOT copied anywhere: entity_field_value's
-- CHECK (field_is_system = FALSE) makes a value row against one of these
-- unrepresentable, so one registry answers the detail surface, the query engine
-- and the manifest while the data stays in the native table.
--
-- title_field_id is then set per type from the registry's title_column, which is
-- the field whose key equals it. Two of these are the ones a guess gets wrong:
-- initiative's title column is `name`, and email_message's is `subject`.
ALTER TABLE public.entity_type_definition NO FORCE ROW LEVEL SECURITY;

DO $brd3_02_native_field_seed$
DECLARE
  seeded_fields BIGINT;
  titled_types BIGINT;
  untitled_types BIGINT;
BEGIN
  CREATE TEMP TABLE brd3_native_field_registry (
    entity_type_key TEXT NOT NULL,
    native_column TEXT NOT NULL,
    name TEXT NOT NULL,
    field_type TEXT NOT NULL,
    sort_order INTEGER NOT NULL,
    PRIMARY KEY (entity_type_key, native_column)
  ) ON COMMIT DROP;

  CREATE TEMP TABLE brd3_native_title_registry (
    entity_type_key TEXT PRIMARY KEY,
    title_column TEXT NOT NULL
  ) ON COMMIT DROP;

  INSERT INTO brd3_native_field_registry
    (entity_type_key, native_column, name, field_type, sort_order)
  VALUES
    ('task', 'title', 'Title', 'text', 0),
    ('task', 'description', 'Description', 'text', 1),
    ('task', 'status', 'Status', 'text', 2),
    ('task', 'priority', 'Priority', 'text', 3),
    ('task', 'due_date', 'Due date', 'datetime', 4),
    ('task', 'completed_at', 'Completed at', 'datetime', 5),

    ('note', 'title', 'Title', 'text', 0),
    ('note', 'preview_text', 'Preview', 'text', 1),
    ('note', 'word_count', 'Word count', 'number', 2),
    ('note', 'pinned', 'Pinned', 'checkbox', 3),

    ('company', 'name', 'Name', 'text', 0),
    ('company', 'industry', 'Industry', 'text', 1),
    ('company', 'website', 'Website', 'url', 2),
    ('company', 'size', 'Size', 'text', 3),

    ('initiative', 'name', 'Name', 'text', 0),
    ('initiative', 'definition', 'Definition', 'text', 1),
    ('initiative', 'status', 'Status', 'text', 2),
    ('initiative', 'start_date', 'Start date', 'date', 3),
    ('initiative', 'end_date', 'End date', 'date', 4),
    ('initiative', 'target_date', 'Target date', 'date', 5),
    ('initiative', 'priority', 'Priority', 'number', 6),

    ('initiative_goal', 'title', 'Title', 'text', 0),
    ('initiative_goal', 'status', 'Status', 'text', 1),
    ('initiative_goal', 'start_date', 'Start date', 'date', 2),
    ('initiative_goal', 'end_date', 'End date', 'date', 3),
    ('initiative_goal', 'target_value', 'Target value', 'number', 4),
    ('initiative_goal', 'priority', 'Priority', 'number', 5),

    ('initiative_deliverable', 'title', 'Title', 'text', 0),
    ('initiative_deliverable', 'description', 'Description', 'text', 1),
    ('initiative_deliverable', 'status', 'Status', 'text', 2),
    ('initiative_deliverable', 'due_date', 'Due date', 'date', 3),
    ('initiative_deliverable', 'sort_order', 'Sort order', 'number', 4),

    ('ai_proposal', 'title', 'Title', 'text', 0),
    ('ai_proposal', 'summary', 'Summary', 'text', 1),
    ('ai_proposal', 'type', 'Type', 'text', 2),
    ('ai_proposal', 'status', 'Status', 'text', 3),
    ('ai_proposal', 'accepted_at', 'Accepted at', 'datetime', 4),
    ('ai_proposal', 'executed_at', 'Executed at', 'datetime', 5),

    ('calendar_event', 'title', 'Title', 'text', 0),
    ('calendar_event', 'location', 'Location', 'text', 1),
    ('calendar_event', 'start_time', 'Starts at', 'datetime', 2),
    ('calendar_event', 'end_time', 'Ends at', 'datetime', 3),
    ('calendar_event', 'is_all_day', 'All day', 'checkbox', 4),

    ('email_message', 'subject', 'Subject', 'text', 0),
    ('email_message', 'from_email_norm', 'From', 'email', 1),
    ('email_message', 'sent_at', 'Sent at', 'datetime', 2),
    ('email_message', 'received_at', 'Received at', 'datetime', 3),
    ('email_message', 'has_attachments', 'Has attachments', 'checkbox', 4),

    ('email_thread', 'subject_norm', 'Subject', 'text', 0),
    ('email_thread', 'subject_canonical', 'Canonical subject', 'text', 1),
    ('email_thread', 'last_message_at', 'Last message at', 'datetime', 2),
    ('email_thread', 'message_count', 'Message count', 'number', 3),
    ('email_thread', 'participant_count', 'Participant count', 'number', 4),

    ('asset', 'title', 'Title', 'text', 0),
    ('asset', 'description', 'Description', 'text', 1),
    ('asset', 'original_filename', 'Original filename', 'text', 2),
    ('asset', 'mime', 'MIME type', 'text', 3),
    ('asset', 'size_bytes', 'Size in bytes', 'number', 4);

  INSERT INTO brd3_native_title_registry (entity_type_key, title_column)
  VALUES
    ('task', 'title'),
    ('note', 'title'),
    ('company', 'name'),
    ('initiative', 'name'),
    ('initiative_goal', 'title'),
    ('initiative_deliverable', 'title'),
    ('ai_proposal', 'title'),
    ('calendar_event', 'title'),
    ('email_message', 'subject'),
    ('email_thread', 'subject_norm'),
    ('asset', 'title');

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
    entity_type.tenant_id,
    entity_type.id,
    NULL,
    registry.native_column,
    registry.name,
    format('Adapter-projected native field public.%s.%s.', entity_type.backing_table, registry.native_column),
    registry.field_type,
    'object',
    TRUE,
    registry.native_column,
    registry.sort_order,
    1
  FROM public.entity_type_definition AS entity_type
  JOIN brd3_native_field_registry AS registry
    ON registry.entity_type_key = entity_type.key
  WHERE entity_type.entity_kind = 'system'
  -- Inferred against the object-scope partial unique index, so a re-run converges
  -- the reviewed name and description onto the same stable (type, key) row instead
  -- of leaving a stale one behind.
  ON CONFLICT (tenant_id, entity_type_id, key) WHERE board_id IS NULL DO UPDATE
  SET name = EXCLUDED.name,
      description = EXCLUDED.description,
      field_type = EXCLUDED.field_type,
      native_column = EXCLUDED.native_column,
      sort_order = EXCLUDED.sort_order,
      updated_at = NOW()
  WHERE entity_field_definition.is_system;

  UPDATE public.entity_type_definition AS entity_type
  SET title_field_id = title_field.id,
      updated_at = NOW()
  FROM brd3_native_title_registry AS title_registry
  JOIN public.entity_field_definition AS title_field
    ON title_field.key = title_registry.title_column
  WHERE entity_type.key = title_registry.entity_type_key
    AND entity_type.entity_kind = 'system'
    AND title_field.tenant_id = entity_type.tenant_id
    AND title_field.entity_type_id = entity_type.id
    AND title_field.is_system
    AND entity_type.title_field_id IS DISTINCT FROM title_field.id;

  SELECT count(*) INTO seeded_fields
  FROM public.entity_field_definition
  WHERE is_system;

  SELECT
    count(*) FILTER (WHERE title_field_id IS NOT NULL),
    count(*) FILTER (WHERE title_field_id IS NULL)
  INTO titled_types, untitled_types
  FROM public.entity_type_definition
  WHERE entity_kind = 'system';

  -- Same silent-zero proof as slice 1. If system entity types exist and no native
  -- field was seeded, the NO FORCE above did not take effect and this migration
  -- would otherwise commit a registry with no fields, which reads exactly like a
  -- correct one.
  IF EXISTS (SELECT 1 FROM public.entity_type_definition WHERE entity_kind = 'system')
    AND seeded_fields = 0
  THEN
    RAISE EXCEPTION
      'BRD3 native field seed failed: system entity types exist but no native field was seeded'
      USING ERRCODE = '55000';
  END IF;

  -- Every seeded system type must end up with a title. A type without one is a
  -- registry transcription defect, not a tolerable gap: the detail surface and
  -- the query engine both address a row by it.
  IF untitled_types > 0 THEN
    RAISE EXCEPTION
      'BRD3 native field seed failed: % system entity types have no title field', untitled_types
      USING ERRCODE = '55000';
  END IF;

  RAISE NOTICE
    'BRD3 typed fields receipt: % native field rows, % system entity types titled',
    seeded_fields, titled_types;
END
$brd3_02_native_field_seed$;

ALTER TABLE public.entity_type_definition FORCE ROW LEVEL SECURITY;

-- PORT NOTE: ownership is static post-#1065, so every new table gets an
-- explicit owner statement matching the post-#1065 convention.
ALTER TABLE public.entity_field_definition OWNER TO sara_migration_admin;
ALTER TABLE public.entity_field_option OWNER TO sara_migration_admin;
ALTER TABLE public.entity_field_value OWNER TO sara_migration_admin;
ALTER TABLE public.entity_field_value_option OWNER TO sara_migration_admin;
ALTER TABLE public.board_membership_field_value OWNER TO sara_migration_admin;
ALTER TABLE public.board_membership_field_value_option OWNER TO sara_migration_admin;

-- Runtime access is the restricted sara_app role and nothing else, applied after
-- the administrative seed.
ALTER TABLE public.entity_field_definition ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.entity_field_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE public.entity_field_option ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.entity_field_option FORCE ROW LEVEL SECURITY;
ALTER TABLE public.entity_field_value ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.entity_field_value FORCE ROW LEVEL SECURITY;
ALTER TABLE public.entity_field_value_option ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.entity_field_value_option FORCE ROW LEVEL SECURITY;
ALTER TABLE public.board_membership_field_value ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_membership_field_value FORCE ROW LEVEL SECURITY;
ALTER TABLE public.board_membership_field_value_option ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_membership_field_value_option FORCE ROW LEVEL SECURITY;

-- PORT NOTE: widened from the original's PUBLIC-only revoke to match the
-- post-#1065 convention. The prep README (design-doc open question #2)
-- proposed also adding a `GRANT ALL ... TO service_role` per table, matching
-- every other table shipped since #1065. That is corrected here: this
-- migration's own postcheck below (frozen, unmodified content -- "no role
-- other than sara_app may reach the new tables", explicitly checking for
-- `service_role` among the disallowed grantees) already answers the open
-- question -- Boards is deliberately sara_app/CoreEngine-only, not merely
-- unreviewed. Measured by actually running this migration in an isolated
-- test-db: a `service_role` grant here fails the migration's own postcheck at
-- apply time, which is stronger evidence than the ported grant convention.
-- See V20260921190000__brd3_01_entity_registry_v1.sql for the same finding.
REVOKE ALL ON TABLE public.entity_field_definition FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.entity_field_option FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.entity_field_value FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.entity_field_value_option FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.board_membership_field_value FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.board_membership_field_value_option FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.entity_field_definition TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.entity_field_option TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.entity_field_value TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.entity_field_value_option TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.board_membership_field_value TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.board_membership_field_value_option TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.entity_field_definition;
CREATE POLICY sara_app_tenant_isolation ON public.entity_field_definition
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.entity_field_option;
CREATE POLICY sara_app_tenant_isolation ON public.entity_field_option
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.entity_field_value;
CREATE POLICY sara_app_tenant_isolation ON public.entity_field_value
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.entity_field_value_option;
CREATE POLICY sara_app_tenant_isolation ON public.entity_field_value_option
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.board_membership_field_value;
CREATE POLICY sara_app_tenant_isolation ON public.board_membership_field_value
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.board_membership_field_value_option;
CREATE POLICY sara_app_tenant_isolation ON public.board_membership_field_value_option
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

COMMENT ON TABLE public.entity_field_definition IS
  'BRD3 typed field definitions, one row per field per entity type per scope; is_system rows are adapter projections of a native column.';
COMMENT ON TABLE public.entity_field_option IS
  'BRD3 select, multi-select and status option catalogue; a child of entity_field_definition.';
COMMENT ON TABLE public.entity_field_value IS
  'BRD3 object-scoped typed values keyed to object_ref; relation, formula and rollup are unrepresentable here by check.';
COMMENT ON TABLE public.entity_field_value_option IS
  'BRD3 multi-select child mapping for object-scoped values.';
COMMENT ON TABLE public.board_membership_field_value IS
  'BRD3 Board-local typed values keyed to board_membership; board_id in both composite keys is what stops a value leaking between Boards.';
COMMENT ON TABLE public.board_membership_field_value_option IS
  'BRD3 multi-select child mapping for Board-local values.';

DO $brd3_02_postcheck$
DECLARE
  observed INTEGER;
  expected_relations TEXT[] := ARRAY[
    'entity_field_definition',
    'entity_field_option',
    'entity_field_value',
    'entity_field_value_option',
    'board_membership_field_value',
    'board_membership_field_value_option'
  ];
BEGIN
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS relation_namespace
    ON relation_namespace.oid = relation.relnamespace
  WHERE relation_namespace.nspname = 'public'
    AND relation.relname = ANY (expected_relations)
    AND relation.relkind = 'r'
    AND relation.relrowsecurity
    AND relation.relforcerowsecurity;

  IF observed <> 6 THEN
    RAISE EXCEPTION
      'BRD3 typed fields postcheck failed: % of 6 new relations are forced-RLS', observed
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_policy AS policy
  JOIN pg_catalog.pg_class AS relation ON relation.oid = policy.polrelid
  JOIN pg_catalog.pg_namespace AS relation_namespace
    ON relation_namespace.oid = relation.relnamespace
  WHERE relation_namespace.nspname = 'public'
    AND relation.relname = ANY (expected_relations)
    AND policy.polname = 'sara_app_tenant_isolation'
    AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, TRUE)
        = 'app_can_access_tenant(tenant_id)'
    AND pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid, TRUE)
        = 'app_can_access_tenant(tenant_id)';

  IF observed <> 6 THEN
    RAISE EXCEPTION
      'BRD3 typed fields postcheck failed: % of 6 tenant isolation policies match the reviewed shape', observed
      USING ERRCODE = '55000';
  END IF;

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
      AND relation.relname = ANY (expected_relations)
      AND (
        privilege.grantee = 0
        OR grantee.rolname IN ('anon', 'authenticated', 'service_role')
      )
  ) THEN
    RAISE EXCEPTION
      'BRD3 typed fields postcheck failed: a browser or platform role can reach a new BRD3 relation'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation.relnamespace
    WHERE relation_namespace.nspname = 'public'
      AND relation.relname = 'entity_type_definition'
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION
      'BRD3 typed fields postcheck failed: entity_type_definition did not regain FORCE ROW LEVEL SECURITY'
      USING ERRCODE = '55000';
  END IF;

  -- The five composite foreign keys the non-leak and typed-storage guarantees
  -- rest on, plus the title key slice 1 could not declare. All validated.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_constraint
  WHERE contype = 'f'
    AND convalidated
    AND conname IN (
      'entity_type_definition_title_field_tenant_fkey',
      'entity_field_value_definition_tenant_fkey',
      'entity_field_value_object_ref_tenant_fkey',
      'board_membership_field_value_definition_tenant_fkey',
      'board_membership_field_value_membership_tenant_fkey',
      'entity_field_definition_board_tenant_fkey'
    );

  IF observed <> 6 THEN
    RAISE EXCEPTION
      'BRD3 typed fields postcheck failed: % of 6 tenant-composite foreign keys are present and validated', observed
      USING ERRCODE = '55000';
  END IF;

  -- The is_unique enforcement is a constraint trigger, not an index. Assert the
  -- mechanism, not just its name.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger AS guard
    JOIN pg_catalog.pg_class AS relation ON relation.oid = guard.tgrelid
    JOIN pg_catalog.pg_namespace AS relation_namespace
      ON relation_namespace.oid = relation.relnamespace
    WHERE relation_namespace.nspname = 'public'
      AND relation.relname = 'entity_field_value'
      AND guard.tgname = 'entity_field_value_unique_guard'
      AND guard.tgconstraint <> 0
      AND NOT guard.tgisinternal
  ) THEN
    RAISE EXCEPTION
      'BRD3 typed fields postcheck failed: the is_unique constraint trigger is missing'
      USING ERRCODE = '55000';
  END IF;

  -- No seeded native field may be anything but object-scoped and system, and no
  -- Board-local field may be required, unique or relation-typed. The checks above
  -- make all of this unrepresentable; this asserts the checks are actually on.
  IF EXISTS (
    SELECT 1
    FROM public.entity_field_definition
    WHERE is_system
      AND (scope <> 'object' OR native_column IS NULL OR introduced_in_schema_version <> 1)
  ) THEN
    RAISE EXCEPTION
      'BRD3 typed fields postcheck failed: a seeded native field is not in the reviewed shape'
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_constraint
  WHERE conrelid = 'public.entity_field_definition'::regclass
    AND contype = 'c'
    AND convalidated
    AND conname IN (
      'entity_field_definition_required_scope_check',
      'entity_field_definition_unique_scope_check',
      'entity_field_definition_board_relation_check',
      'entity_field_definition_system_shape_check'
    );

  IF observed <> 4 THEN
    RAISE EXCEPTION
      'BRD3 typed fields postcheck failed: % of 4 Board-local scope rejections are present and validated', observed
      USING ERRCODE = '55000';
  END IF;
END
$brd3_02_postcheck$;
