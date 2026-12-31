/**
 * The negative pole of the BRD3 static evidence contract.
 *
 * Every mutation below is a deliberate, minimal break of the committed migration text, paired with
 * the contract checks that must speak when it is applied and the sentence each of them must say.
 * `brd3-v1-migration-detector.spec.ts` applies each one to an in-memory copy of the sources,
 * runs the whole check registry against the result, and fails if the named check stayed silent.
 *
 * This exists because a suite that only ever passes proves nothing: a repaired migration and a
 * broken detector are indistinguishable from a green run alone. The spec additionally asserts that
 * every check in the registry is exercised by at least one mutation, so a check added without a
 * matching break is itself a failure.
 *
 * Nothing here is applied to a file on disk. The mutations live in memory for the length of one
 * assertion.
 *
 * Ported from the archived `database/forward/` version of this suite (2026-09-22) onto the three
 * Schema V1 migrations that actually landed. 14 mutations were dropped in the port and its
 * follow-up review: ten broke a `database/forward/rollbacks/*.sql` file that has no Schema V1
 * counterpart (migrations are Flyway-applied and forward-only), three broke
 * `database/forward/manifest.json` or `scripts/db-forward-shared/reviewed-migrations.mjs`,
 * structures Schema V1 does not have or consult, and one
 * (`the-owner-exemption-is-taken-without-a-lock`) exercised
 * `noforce.every-exemption-is-taken-under-a-retained-lock`, a check removed during review for
 * asserting something false about the committed migration -- see the comment on that check's
 * former location in `brd3-v1-migration-contract.ts`. One surviving mutation
 * (`the-global-catalogue-gains-a-second-tenant-facing-row`) lost only its second `expect` entry,
 * which named one of the dropped checks.
 */

import type { Brd3FileId } from './brd3-v1-migration-contract'

export interface Brd3MutationExpectation {
  /** The contract check that must fail. */
  readonly check: string
  /** A fragment of the sentence that check must report. */
  readonly message: string
}

export interface Brd3Mutation {
  readonly id: string
  /** What the mutation makes the migration claim, in the reviewer's words. */
  readonly describe: string
  /** The migration file to break. */
  readonly target: Brd3FileId
  readonly find: string
  readonly replace: string
  /** When true the mutation replaces every occurrence rather than requiring exactly one. */
  readonly all?: boolean
  readonly expect: readonly Brd3MutationExpectation[]
}

export const BRD3_MIGRATION_MUTATIONS: readonly Brd3Mutation[] = Object.freeze([
  {
    id: 'a-forward-migration-deletes-rows',
    describe: 'a forward migration deletes rows from an existing table',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: 'REVOKE ALL ON TABLE public.entity_field_definition FROM PUBLIC, anon, authenticated;',
    replace:
      'DELETE FROM public.task_board;\nREVOKE ALL ON TABLE public.entity_field_definition FROM PUBLIC, anon, authenticated;',
    expect: [
      {
        check: 'additive.no-destructive-statement-outside-the-rollbacks',
        message: 'contains a destructive statement',
      },
    ],
  },
  {
    id: 'an-added-column-is-not-null',
    describe: 'the relation graph gains a NOT NULL column, invalidating every existing edge',
    target: 'forward:V20260921190200__brd3_03_relation_field_graph_v1',
    find: 'ADD COLUMN IF NOT EXISTS entity_field_definition_id UUID NULL;',
    replace: 'ADD COLUMN IF NOT EXISTS entity_field_definition_id UUID NOT NULL;',
    expect: [
      {
        check: 'additive.every-added-column-is-nullable',
        message: 'is added NOT NULL',
      },
    ],
  },
  {
    id: 'the-legacy-unique-is-dropped-by-name',
    describe: 'the replaced constraint is dropped by a generated name rather than by column set',
    target: 'forward:V20260921190200__brd3_03_relation_field_graph_v1',
    find: "      'ALTER TABLE public.object_relationship DROP CONSTRAINT %I',",
    replace:
      "      'ALTER TABLE public.object_relationship DROP CONSTRAINT object_relationship_tenant_id_source_object_ref_id_target_key',",
    expect: [
      {
        check: 'additive.only-the-graph-unique-tuple-is-replaced',
        message: 'by literal name',
      },
    ],
  },
  {
    id: 'a-table-is-created-without-if-not-exists',
    describe: 'a second apply fails on the generic backing store',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: 'CREATE TABLE IF NOT EXISTS public.custom_entity_record (',
    replace: 'CREATE TABLE public.custom_entity_record (',
    expect: [
      {
        check: 'idempotent.create-table-if-not-exists',
        message: 'is not IF NOT EXISTS',
      },
    ],
  },
  {
    id: 'an-index-is-created-without-if-not-exists',
    describe: 'a second apply fails on a value index',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: 'CREATE INDEX IF NOT EXISTS entity_field_value_field_idx',
    replace: 'CREATE INDEX entity_field_value_field_idx',
    expect: [
      {
        check: 'idempotent.create-index-if-not-exists',
        message: 'is not IF NOT EXISTS',
      },
    ],
  },
  {
    id: 'a-column-is-added-without-if-not-exists',
    describe: 'a second apply fails on the object_ref extension',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: 'ADD COLUMN IF NOT EXISTS entity_type_definition_id UUID NULL;',
    replace: 'ADD COLUMN entity_type_definition_id UUID NULL;',
    expect: [
      {
        check: 'idempotent.add-column-if-not-exists',
        message: 'is not IF NOT EXISTS',
      },
    ],
  },
  {
    id: 'an-add-constraint-guard-names-the-wrong-constraint',
    describe: 'the pg_constraint guard tests for a constraint that is not the one being added',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: "      AND conname = 'object_ref_custom_entity_type_check'",
    replace: "      AND conname = 'object_ref_custom_entity_check'",
    expect: [
      {
        check: 'idempotent.add-constraint-is-catalogue-guarded',
        message: 'does not test for that constraint name',
      },
    ],
  },
  {
    id: 'a-validate-constraint-loses-its-guard',
    describe: 'a VALIDATE runs unconditionally, so a second apply revalidates a validated key',
    target: 'forward:V20260921190200__brd3_03_relation_field_graph_v1',
    find: "      AND conname = 'object_relationship_source_object_ref_tenant_fkey'\n      AND NOT convalidated",
    replace: "      AND conname = 'object_relationship_source_object_ref_tenant_fkey'",
    expect: [
      {
        check: 'idempotent.validate-constraint-is-catalogue-guarded',
        message: 'not guarded by a NOT convalidated test',
      },
    ],
  },
  {
    id: 'a-policy-is-created-without-dropping-it-first',
    describe: 'a second apply fails with "policy already exists"',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: 'DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.entity_field_value;\nCREATE POLICY sara_app_tenant_isolation ON public.entity_field_value\n  FOR ALL',
    replace: 'CREATE POLICY sara_app_tenant_isolation ON public.entity_field_value\n  FOR ALL',
    expect: [
      {
        check: 'idempotent.create-policy-preceded-by-drop',
        message: 'has no preceding DROP POLICY IF EXISTS',
      },
    ],
  },
  {
    id: 'a-trigger-is-created-without-dropping-it-first',
    describe: 'a second apply fails with "trigger already exists"',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: 'DROP TRIGGER IF EXISTS custom_entity_record_touch_updated_at ON public.custom_entity_record;\n',
    replace: '',
    expect: [
      {
        check: 'idempotent.create-trigger-preceded-by-drop',
        message: 'has no preceding DROP TRIGGER IF EXISTS',
      },
    ],
  },
  {
    id: 'a-function-is-created-without-or-replace',
    describe: 'a second apply fails on the is_unique guard routine',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: 'CREATE OR REPLACE FUNCTION public.entity_field_value_unique_guard_v1()',
    replace: 'CREATE FUNCTION public.entity_field_value_unique_guard_v1()',
    expect: [
      {
        check: 'idempotent.functions-are-create-or-replace',
        message: 'is not CREATE OR REPLACE',
      },
    ],
  },
  {
    id: 'a-guard-routine-becomes-security-definer',
    describe: 'a Board guard gains a standing cross-tenant capability nothing asked for',
    target: 'forward:V20260921190200__brd3_03_relation_field_graph_v1',
    find: 'RETURNS TRIGGER\nLANGUAGE plpgsql\nSET search_path = public, pg_temp\nAS $object_relationship_single_cardinality$',
    replace:
      'RETURNS TRIGGER\nLANGUAGE plpgsql\nSECURITY DEFINER\nSET search_path = public, pg_temp\nAS $object_relationship_single_cardinality$',
    expect: [
      {
        check: 'idempotent.functions-are-create-or-replace',
        message: 'is SECURITY DEFINER',
      },
    ],
  },
  {
    id: 'a-seed-is-not-an-upsert',
    describe: 'a second apply fails on the seeded catalogue row',
    target: 'forward:V20260921190200__brd3_03_relation_field_graph_v1',
    find: 'ON CONFLICT (relationship_type) DO UPDATE\nSET label',
    replace: 'RETURNING relationship_type, label',
    expect: [
      {
        check: 'idempotent.seeds-are-upserts',
        message: 'has no ON CONFLICT clause',
      },
      {
        check: 'stable.every-seed-resolves-by-its-natural-key',
        message: 'rather than the stable',
      },
    ],
  },
  {
    id: 'a-table-gets-rls-but-not-force',
    describe: 'a new table enables row level security without forcing it, exempting its owner',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: 'ALTER TABLE public.entity_field_value FORCE ROW LEVEL SECURITY;\n',
    replace: '',
    expect: [
      {
        check: 'rls.every-new-table-is-enabled-and-forced',
        message: 'never FORCE ROW LEVEL SECURITY',
      },
    ],
  },
  {
    id: 'a-browser-role-can-reach-a-new-table',
    describe: 'a new table is granted to a role other than sara_app',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.custom_entity_record TO sara_app;',
    replace:
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.custom_entity_record TO sara_app;\nGRANT SELECT ON TABLE public.custom_entity_record TO authenticated;',
    expect: [
      {
        check: 'rls.every-new-table-revokes-public-and-grants-only-sara-app',
        message: 'the runtime role is sara_app and nothing else',
      },
    ],
  },
  {
    id: 'a-tenant-policy-loses-its-with-check',
    describe: 'a tenant may read only its own rows but write outside itself',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: '  USING (public.app_can_access_tenant(tenant_id))\n  WITH CHECK (public.app_can_access_tenant(tenant_id));\n\nDROP POLICY IF EXISTS sara_app_tenant_isolation ON public.custom_entity_record;',
    replace:
      '  USING (public.app_can_access_tenant(tenant_id));\n\nDROP POLICY IF EXISTS sara_app_tenant_isolation ON public.custom_entity_record;',
    expect: [
      {
        check: 'rls.every-new-table-carries-the-reviewed-tenant-isolation-policy',
        message: 'a missing WITH CHECK lets a tenant write outside itself',
      },
    ],
  },
  {
    id: 'the-postcheck-is-removed',
    describe: 'the migration stops re-asserting the invariants it claimed',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: 'brd3_01_postcheck',
    replace: 'brd3_01_closing',
    all: true,
    expect: [
      {
        check: 'rls.postcheck-reasserts-forced-rls-from-the-catalogue',
        message: 'has no postcheck DO block',
      },
      {
        check:
          'contract.every-file-opens-with-timeouts-and-a-preflight-and-closes-with-a-postcheck',
        message: 'has no postcheck block',
      },
    ],
  },
  {
    id: 'forced-rls-is-never-re-read-from-the-catalogue',
    describe: 'the migration trusts the statement that restored FORCE rather than the catalogue',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: 'relforcerowsecurity',
    replace: 'relrowsecurity',
    all: true,
    expect: [
      {
        check: 'rls.postcheck-reasserts-forced-rls-from-the-catalogue',
        message: 'does not re-read relforcerowsecurity',
      },
      {
        check: 'noforce.forward-migrations-assert-the-restored-flag',
        message: 'never re-read from pg_class',
      },
    ],
  },
  {
    id: 'the-owner-exemption-becomes-a-disable',
    describe: 'the seed suspends row security for sara_app as well as for the owner',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: 'ALTER TABLE public.tenant NO FORCE ROW LEVEL SECURITY;',
    replace: 'ALTER TABLE public.tenant DISABLE ROW LEVEL SECURITY;',
    expect: [
      {
        check: 'noforce.no-file-ever-disables-row-level-security',
        message: 'DISABLE suspends row security for sara_app too',
      },
    ],
  },
  {
    id: 'the-owner-exemption-is-never-restored',
    describe: 'the transaction commits with public.tenant still off FORCE',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: '\nALTER TABLE public.tenant FORCE ROW LEVEL SECURITY;\n',
    replace: '\n',
    expect: [
      {
        check: 'noforce.every-exemption-on-a-surviving-table-is-restored',
        message: 'never put back',
      },
    ],
  },
  {
    id: 'the-nothing-was-seeded-refusal-is-removed',
    describe: 'the seed commits an empty registry that reads exactly like a correct one',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: "  IF EXISTS (SELECT 1 FROM public.tenant) AND seeded_types = 0 THEN\n    RAISE EXCEPTION\n      'BRD3 entity registry seed failed: tenants exist but no native entity type was seeded'\n      USING ERRCODE = '55000';\n  END IF;\n",
    replace: '',
    expect: [
      {
        check: 'seed.a-zero-row-seed-is-proved-rather-than-reported',
        message: 'does not refuse when its source relation holds rows and nothing was seeded',
      },
    ],
  },
  {
    id: 'a-new-table-loses-its-tenant-anchor',
    describe: 'a new table carries a tenant_id that references nothing',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: '  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,\n  field_definition_id UUID NOT NULL,\n  key TEXT NOT NULL,',
    replace:
      '  tenant_id UUID NOT NULL,\n  field_definition_id UUID NOT NULL,\n  key TEXT NOT NULL,',
    expect: [
      {
        check: 'tenant.every-new-table-is-anchored-to-the-tenant',
        message: 'not the contract',
      },
    ],
  },
  {
    id: 'a-composite-foreign-key-drops-tenant-id',
    describe: 'the Board-local value key stops carrying the tenant',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: '    FOREIGN KEY (tenant_id, board_id, board_membership_id)\n    REFERENCES public.board_membership (tenant_id, board_id, id)',
    replace:
      '    FOREIGN KEY (board_id, board_membership_id)\n    REFERENCES public.board_membership (board_id, id)',
    expect: [
      {
        check: 'tenant.every-foreign-key-is-tenant-composite',
        message: 'without tenant_id, so a cross-tenant reference is representable',
      },
    ],
  },
  {
    id: 'a-reference-target-loses-its-unique-constraint',
    describe: 'the value key references a column set nothing declares unique',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: '  CONSTRAINT entity_field_definition_tenant_id_value_key_unique\n    UNIQUE (tenant_id, id, field_type, scope, is_system),\n',
    replace: '',
    expect: [
      {
        check: 'tenant.every-brd3-reference-target-declares-a-matching-unique',
        message: 'declares no unique constraint over exactly those columns',
      },
    ],
  },
  {
    id: 'a-referenced-relation-is-not-preflighted',
    describe: 'the migration references task_board without proving it exists',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: "    'public.task_board',",
    replace: "    'public.entity_type_definition',",
    all: true,
    expect: [
      {
        check: 'tenant.external-reference-targets-are-preflighted',
        message: 'without proving it exists in the preflight',
      },
    ],
  },
  {
    id: 'a-composite-foreign-key-drops-board-id',
    describe: 'a Board A value may name a Board B field, making non-leaking conventional',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: '    FOREIGN KEY (tenant_id, field_definition_id, field_type, field_scope, field_board_id)\n    REFERENCES public.entity_field_definition (tenant_id, id, field_type, scope, board_id)',
    replace:
      '    FOREIGN KEY (tenant_id, field_definition_id, field_type, field_scope)\n    REFERENCES public.entity_field_definition (tenant_id, id, field_type, scope)',
    expect: [
      {
        check: 'tenant.board-local-values-cannot-leak-between-boards',
        message: 'which is what makes non-leaking conventional rather than declarative',
      },
    ],
  },
  {
    id: 'the-board-local-value-is-not-pinned-to-its-board',
    describe: 'the two Board-local composite keys may name two different Boards',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: 'CONSTRAINT board_membership_field_value_board_check CHECK (field_board_id = board_id),',
    replace:
      'CONSTRAINT board_membership_field_value_board_check CHECK (field_board_id IS NOT NULL),',
    expect: [
      {
        check: 'tenant.board-local-values-cannot-leak-between-boards',
        message: 'does not pin field_board_id to board_id',
      },
    ],
  },
  {
    id: 'the-graph-keys-are-added-validated',
    describe: 'a cross-tenant edge fails with a count and no identity',
    target: 'forward:V20260921190200__brd3_03_relation_field_graph_v1',
    find: '      ON DELETE CASCADE\n      NOT VALID;',
    replace: '      ON DELETE CASCADE;',
    all: true,
    expect: [
      {
        check: 'tenant.the-relation-graph-gains-its-tenant-composite-keys',
        message: 'is added without NOT VALID',
      },
    ],
  },
  {
    id: 'a-seed-carries-an-environment-row-id',
    describe: 'a seeded row is addressed by a row id that does not exist on another target',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: "    ('task', 'Task', 'Tasks', 'task', 'task'),",
    replace: "    ('00000000-0000-0000-0000-000000000001', 'Task', 'Tasks', 'task', 'task'),",
    expect: [
      {
        check: 'stable.no-environment-row-id-is-written-anywhere',
        message: 'contains the row id literal',
      },
      {
        check: 'parity.the-native-entity-seed-is-the-committed-adapter-registry',
        message: 'disagrees with the registry entry',
      },
    ],
  },
  {
    id: 'a-seed-upserts-on-a-surrogate-key',
    describe: 'a re-run inserts a second copy instead of resolving the same row',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: '  ON CONFLICT (tenant_id, key) DO UPDATE',
    replace: '  ON CONFLICT (id) DO UPDATE',
    expect: [
      {
        check: 'stable.every-seed-resolves-by-its-natural-key',
        message: 'rather than the stable',
      },
    ],
  },
  {
    id: 'the-native-field-seed-starts-at-the-wrong-version',
    describe: 'seeded fields claim a version the seeded types never reached',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: '    registry.sort_order,\n    1\n  FROM public.entity_type_definition AS entity_type',
    replace: '    registry.sort_order,\n    2\n  FROM public.entity_type_definition AS entity_type',
    expect: [
      {
        check: 'versioned.the-seed-starts-at-schema-version-one',
        message: 'does not set introduced_in_schema_version = 1',
      },
    ],
  },
  {
    id: 'the-entity-type-version-loses-its-constraint',
    describe: 'an entity type may carry a non-positive schema version',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: '  CONSTRAINT entity_type_definition_schema_version_check CHECK (schema_version > 0),\n',
    replace: '',
    expect: [
      {
        check: 'versioned.the-entity-type-version-is-declarable-and-monotonic',
        message: 'does not constrain schema_version > 0',
      },
    ],
  },
  {
    id: 'the-field-type-enum-drifts-from-the-contracts-package',
    describe: 'the migration closes the enum over a different set than the committed one',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: "      'human_hours',\n",
    replace: '',
    expect: [
      {
        check: 'parity.the-field-type-enum-is-the-committed-closed-enum',
        message: 'but BOARD_ENTITY_FIELD_TYPES_V1 is',
      },
    ],
  },
  {
    id: 'the-typed-column-mapping-drifts-from-the-contracts-package',
    describe: 'a field type loses the typed column the frozen storage table assigns it',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: "    AND (value_number IS NOT NULL) = (field_type IN ('number', 'human_hours'))",
    replace: "    AND (value_number IS NOT NULL) = (field_type = 'number')",
    all: true,
    expect: [
      {
        check: 'parity.the-typed-column-mapping-is-the-committed-storage-table',
        message: 'BOARD_ENTITY_FIELD_STORAGE_V1 assigns it to',
      },
    ],
  },
  {
    id: 'the-unique-capable-types-drift-from-the-contracts-package',
    describe: 'is_unique becomes unavailable on a type the contract permits it on',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: "    OR (scope = 'object' AND field_type IN ('text', 'url', 'email', 'number'))",
    replace: "    OR (scope = 'object' AND field_type IN ('text', 'url', 'email'))",
    expect: [
      {
        check: 'parity.is-unique-is-restricted-to-the-committed-capable-types',
        message: 'but BOARD_UNIQUE_CAPABLE_FIELD_TYPES_V1 is',
      },
    ],
  },
  {
    id: 'the-native-entity-seed-drifts-from-the-adapter-registry',
    describe: 'a seeded entity type names a backing table the registry does not',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: "    ('note', 'Note', 'Notes', 'note', 'notes'),",
    replace: "    ('note', 'Note', 'Notes', 'note', 'note'),",
    expect: [
      {
        check: 'parity.the-native-entity-seed-is-the-committed-adapter-registry',
        message: 'the TypeScript is the source and the seed is the defect',
      },
    ],
  },
  {
    id: 'the-native-field-seed-drifts-from-the-adapter-registry',
    describe: 'a seeded native field projects a column the registry does not name',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: "    ('initiative', 'name', 'Name', 'text', 0),",
    replace: "    ('initiative', 'title', 'Title', 'text', 0),",
    expect: [
      {
        check: 'parity.the-native-field-seed-is-the-committed-adapter-registry',
        message: 'disagrees with the registry',
      },
    ],
  },
  {
    id: 'a-ninth-table-appears',
    describe: 'the migrations create a table the frozen contract does not name',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: 'CREATE TABLE IF NOT EXISTS public.entity_field_value_option (',
    replace: 'CREATE TABLE IF NOT EXISTS public.entity_field_value_multi (',
    expect: [
      {
        check: 'contract.the-created-tables-are-exactly-the-eight-named-tables',
        message: 'the frozen contract names',
      },
    ],
  },
  {
    id: 'a-relation-value-becomes-storable-in-a-value-row',
    describe: 'the value tables gain a second source of truth for a relation',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: "    field_type NOT IN ('relation', 'formula', 'rollup')",
    replace: "    field_type NOT IN ('formula', 'rollup')",
    all: true,
    expect: [
      {
        check: 'contract.no-relation-value-is-storable-in-a-value-table',
        message: 'rather than relation, formula and rollup',
      },
    ],
  },
  {
    id: 'a-native-field-gains-a-second-copy-of-its-value',
    describe: 'the object value table stops refusing adapter-projected fields',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: 'CONSTRAINT entity_field_value_native_check CHECK (field_is_system = FALSE),',
    replace: 'CONSTRAINT entity_field_value_native_check CHECK (field_is_system IS NOT NULL),',
    expect: [
      {
        check: 'contract.a-value-row-cannot-name-an-adapter-projected-native-field',
        message: 'does not pin field_is_system to FALSE',
      },
    ],
  },
  {
    id: 'a-board-local-field-may-be-required',
    describe: 'a derived BRD2 membership becomes unsatisfiable',
    target: 'forward:V20260921190100__brd3_02_typed_fields_and_values_v1',
    find: "    NOT is_required OR scope = 'object'",
    replace: '    is_required IS NOT NULL',
    expect: [
      {
        check: 'contract.board-local-scope-rejects-required-unique-and-relation',
        message: 'is not rejected for board_membership scope',
      },
    ],
  },
  {
    id: 'the-bridge-gains-a-second-identity-column',
    describe: 'object_ref regains the canonical_ref column the contract rejected',
    target: 'forward:V20260921190000__brd3_01_entity_registry_v1',
    find: 'ALTER TABLE public.object_ref\n  ADD COLUMN IF NOT EXISTS entity_type_definition_id UUID NULL;',
    replace:
      'ALTER TABLE public.object_ref\n  ADD COLUMN IF NOT EXISTS entity_type_definition_id UUID NULL;\n\nALTER TABLE public.object_ref\n  ADD COLUMN IF NOT EXISTS canonical_ref TEXT NULL;',
    expect: [
      {
        check: 'contract.the-bridge-is-extended-by-exactly-one-nullable-column',
        message: 'the contract names exactly object_ref.entity_type_definition_id',
      },
    ],
  },
  {
    id: 'the-global-catalogue-gains-a-second-tenant-facing-row',
    describe: 'BRD3 widens a platform catalogue it does not own',
    target: 'forward:V20260921190200__brd3_03_relation_field_graph_v1',
    find: "  'never',\n  TRUE\n)\nON CONFLICT",
    replace:
      "  'never',\n  TRUE\n), (\n  'board_field_relation_secondary',\n  'Second Board field relation',\n  NULL,\n  ARRAY[]::TEXT[],\n  ARRAY[]::TEXT[],\n  'A second Board relation type.',\n  'never',\n  TRUE\n)\nON CONFLICT",
    expect: [
      {
        check: 'contract.no-second-reference-or-relationship-framework-is-introduced',
        message: 'BRD3 seeds exactly one row',
      },
    ],
  },
  {
    id: 'the-cardinality-guard-becomes-immediate',
    describe: 'the governed replace path trips its own guard mid-transaction',
    target: 'forward:V20260921190200__brd3_03_relation_field_graph_v1',
    find: '  DEFERRABLE INITIALLY DEFERRED\n',
    replace: '  DEFERRABLE INITIALLY IMMEDIATE\n',
    expect: [
      {
        check: 'contract.the-uniqueness-and-cardinality-guards-are-the-reviewed-mechanism',
        message: 'DEFERRABLE INITIALLY DEFERRED constraint trigger',
      },
    ],
  },
])
