import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const repositoryRoot = resolve(process.cwd(), '../..')
const migrationPath =
  'database/forward/migrations/20260801000000_semantic_payload_encryption_scope_v1.sql'
const migration = readFileSync(resolve(repositoryRoot, migrationPath), 'utf8')
const databaseTypes = readFileSync(
  resolve(repositoryRoot, 'apps/core/src/config/database.ts'),
  'utf8'
)

const fenceStart = migration.indexOf(
  'CREATE OR REPLACE FUNCTION public.atomic_unit_compatibility_record_fence_v2()'
)
const fence = migration.slice(fenceStart)

describe('Semantic payload encryption forward migration', () => {
  it('refuses conversion when any affected encrypted payload or key version exists', () => {
    expect(migration).toContain('DO $semantic_payload_encryption_preflight$')
    expect(migration).toContain('IN ACCESS EXCLUSIVE MODE')
    expect(migration.match(/CREATE POLICY semantic_payload_migration_\w+_preflight/g)).toHaveLength(
      5
    )
    expect(migration.match(/DROP POLICY semantic_payload_migration_\w+_preflight/g)).toHaveLength(5)
    expect(migration.match(/TO sara_migration_admin\s+USING \(TRUE\)/g)).toHaveLength(5)
    for (const field of [
      'value_ciphertext',
      'value_key_version',
      'qualifiers_ciphertext',
      'qualifiers_key_version',
      'locator_ciphertext',
      'locator_key_version',
      'content_ciphertext',
      'content_key_version',
    ]) {
      expect(migration).toContain(`${field} IS NOT NULL`)
    }
    expect(migration).toContain(
      'Semantic payload key-version conversion refused: encrypted projection state exists'
    )
  })

  it('converts the seven canonical key-version columns to exact bounded shared-keyring IDs', () => {
    expect(migration.match(/ALTER COLUMN \w+_key_version TYPE TEXT/g)).toHaveLength(7)
    expect(migration.match(/\^\[a-zA-Z0-9\]\[a-zA-Z0-9\._-\]\{0,63\}\$/g)).toHaveLength(7)
    expect(migration.match(/char_length\(\w+_key_version\) BETWEEN 1 AND 64/g)).toHaveLength(7)
    expect(migration).not.toMatch(/key_version\s*>\s*0/)
    expect(migration).not.toMatch(/general-v\d+.*::INTEGER/i)
  })

  it('keeps current plaintext projection inserts compatible while making record type structural', () => {
    expect(migration).toContain(
      "GENERATED ALWAYS AS (NULLIF(btrim(content_json->>'record_type'), '')) STORED"
    )
    expect(migration).toContain('ALTER COLUMN record_type DROP EXPRESSION')
    expect(migration).toContain('CREATE FUNCTION public.object_projection_set_record_type_v1()')
    expect(migration).toContain('BEFORE INSERT ON public.object_projection')
    expect(migration).toContain("NEW.record_type := NULLIF(btrim(NEW.record_type), '')")
    expect(migration).toContain('ALTER COLUMN record_type SET NOT NULL')
    expect(migration).toContain(
      'content_ciphertext IS NULL OR octet_length(content_ciphertext) <= 262144'
    )
  })

  it('rewrites the active fence to canonical structural lineage only', () => {
    expect(fenceStart).toBeGreaterThan(-1)
    expect(fence).toContain('projection_record.record_type = NEW.record_type')
    expect(fence).toContain('FROM public.object_projection_unit AS lineage_record')
    expect(fence).toContain(
      "selected_unit_ids IS DISTINCT FROM NEW.metadata_json->'included_unit_ids'"
    )
    expect(fence).not.toContain('content_json')
    expect(fence).not.toContain('projection_unit_ids')
  })

  it('preserves existing payload shapes and sensitivity owners', () => {
    expect(migration).not.toMatch(/DROP CONSTRAINT \w+_(?:value|qualifier|locator)_shape_check/)
    expect(migration).not.toMatch(/DROP CONSTRAINT \w+_(?:sensitive|sensitivity)/)
    expect(migration).not.toContain('DROP CONSTRAINT object_projection_content_shape_check')
    expect(migration).not.toContain('DROP CONSTRAINT object_projection_encryption_check')
    expect(migration).not.toContain('DROP CONSTRAINT object_projection_json_bounds_check')
    expect(migration).not.toMatch(/DISABLE ROW LEVEL SECURITY/i)
    expect(
      migration.replace(
        /DROP POLICY semantic_payload_migration_\w+_preflight\s+ON public\.\w+;/g,
        ''
      )
    ).not.toMatch(/DROP POLICY/i)
  })

  it('keeps the locked definer under exact non-bypass tenant-context RLS', () => {
    expect(fence).toContain('LANGUAGE plpgsql SECURITY DEFINER')
    expect(migration.match(/CREATE POLICY semantic_payload_owner_/g)).toHaveLength(21)
    expect(migration).toContain(
      'CREATE POLICY semantic_payload_owner_candidate_key_registry_insert'
    )
    expect(migration).toContain('ON public.atomic_unit_candidate_key_registry')
    expect(migration).toContain('FOR INSERT')
    expect(migration).toContain(
      'CREATE POLICY semantic_payload_owner_candidate_key_registry_select'
    )
    expect(migration).toContain('CREATE POLICY semantic_payload_owner_candidate_select')
    expect(migration).toContain('CREATE POLICY semantic_payload_owner_candidate_update')
    expect(migration).toContain('CREATE POLICY semantic_payload_owner_unit_select')
    expect(migration).toContain('CREATE POLICY semantic_payload_owner_fingerprint_key_update')
    expect(migration).toContain('CREATE POLICY semantic_payload_owner_writer_control_lock')
    expect(migration).toContain('CREATE POLICY semantic_payload_owner_projection_head_lock')
    expect(migration).toContain('CREATE POLICY semantic_payload_owner_projection_transition_select')
    expect(migration).toContain('CREATE POLICY semantic_payload_owner_projection_transition_insert')
    expect(migration.match(/FOR UPDATE/g)).toHaveLength(4)
    expect(migration).not.toContain('BYPASSRLS')
    expect(migration).not.toMatch(/DISABLE ROW LEVEL SECURITY/i)
  })

  it('aligns all six Kysely AU key-version fields with exact string identities', () => {
    expect(databaseTypes.match(/_key_version: AtomicUnitImmutableNullable<string>/g)).toHaveLength(
      6
    )
    expect(databaseTypes).not.toMatch(
      /(?:value|qualifiers|locator)_key_version: AtomicUnitImmutableNullable<number>/
    )
  })
})
