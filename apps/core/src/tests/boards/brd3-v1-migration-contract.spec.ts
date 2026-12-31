import { describe, expect, it } from 'vitest'

import {
  BRD3_CONTRACT_TABLES,
  BRD3_MIGRATION_CONTRACT_CHECKS,
  BRD3_MIGRATION_IDS,
  loadBrd3MigrationSources,
  type Brd3MigrationSources,
} from './brd3-v1-migration-contract'

/**
 * The static half of the BRD3 gate evidence, positive pole, retargeted at the three Schema V1
 * migrations (see `brd3-v1-migration-contract.ts` for what that port dropped and why).
 *
 * Every assertion is about the committed text of the three BRD3 migrations. Nothing here connects
 * to a database: whether a double apply really is a no-op and whether forced RLS really refuses a
 * cross-tenant read are facts about a running PostgreSQL, not about the text, and this port does
 * not attempt them.
 *
 * The negative pole is `brd3-v1-migration-detector.spec.ts`, which proves each of these
 * checks can fail.
 */

let sources: Brd3MigrationSources

describe('BRD3 forward migrations honour the frozen entity and field contract', () => {
  sources = loadBrd3MigrationSources()

  it('reads all three committed migration files', () => {
    expect(Object.keys(sources.files)).toHaveLength(BRD3_MIGRATION_IDS.length)
    for (const file of Object.values(sources.files)) {
      expect(file.raw.length).toBeGreaterThan(0)
    }
  })

  it('creates exactly the eight tables the contract names', () => {
    expect(BRD3_CONTRACT_TABLES).toHaveLength(8)
  })

  for (const contractCheck of BRD3_MIGRATION_CONTRACT_CHECKS) {
    it(`${contractCheck.id}: ${contractCheck.title}`, () => {
      expect(() => {
        contractCheck.run(sources)
      }).not.toThrow()
    })
  }

  it('runs a frozen set of checks, so a silently removed assertion is a visible diff', () => {
    expect(BRD3_MIGRATION_CONTRACT_CHECKS.map((entry) => entry.id)).toEqual([
      'additive.no-destructive-statement-outside-the-rollbacks',
      'additive.every-added-column-is-nullable',
      'additive.only-the-graph-unique-tuple-is-replaced',
      'idempotent.create-table-if-not-exists',
      'idempotent.create-index-if-not-exists',
      'idempotent.add-column-if-not-exists',
      'idempotent.add-constraint-is-catalogue-guarded',
      'idempotent.validate-constraint-is-catalogue-guarded',
      'idempotent.create-policy-preceded-by-drop',
      'idempotent.create-trigger-preceded-by-drop',
      'idempotent.functions-are-create-or-replace',
      'idempotent.seeds-are-upserts',
      'rls.every-new-table-is-enabled-and-forced',
      'rls.every-new-table-revokes-public-and-grants-only-sara-app',
      'rls.every-new-table-carries-the-reviewed-tenant-isolation-policy',
      'rls.postcheck-reasserts-forced-rls-from-the-catalogue',
      'noforce.no-file-ever-disables-row-level-security',
      'noforce.every-exemption-on-a-surviving-table-is-restored',
      'noforce.forward-migrations-assert-the-restored-flag',
      'seed.a-zero-row-seed-is-proved-rather-than-reported',
      'tenant.every-new-table-is-anchored-to-the-tenant',
      'tenant.every-foreign-key-is-tenant-composite',
      'tenant.every-brd3-reference-target-declares-a-matching-unique',
      'tenant.external-reference-targets-are-preflighted',
      'tenant.board-local-values-cannot-leak-between-boards',
      'tenant.the-relation-graph-gains-its-tenant-composite-keys',
      'stable.no-environment-row-id-is-written-anywhere',
      'stable.every-seed-resolves-by-its-natural-key',
      'versioned.the-seed-starts-at-schema-version-one',
      'versioned.the-entity-type-version-is-declarable-and-monotonic',
      'parity.the-field-type-enum-is-the-committed-closed-enum',
      'parity.the-typed-column-mapping-is-the-committed-storage-table',
      'parity.is-unique-is-restricted-to-the-committed-capable-types',
      'parity.the-native-entity-seed-is-the-committed-adapter-registry',
      'parity.the-native-field-seed-is-the-committed-adapter-registry',
      'contract.the-created-tables-are-exactly-the-eight-named-tables',
      'contract.no-relation-value-is-storable-in-a-value-table',
      'contract.a-value-row-cannot-name-an-adapter-projected-native-field',
      'contract.board-local-scope-rejects-required-unique-and-relation',
      'contract.the-bridge-is-extended-by-exactly-one-nullable-column',
      'contract.no-second-reference-or-relationship-framework-is-introduced',
      'contract.every-file-opens-with-timeouts-and-a-preflight-and-closes-with-a-postcheck',
      'contract.the-uniqueness-and-cardinality-guards-are-the-reviewed-mechanism',
    ])
  })
})
