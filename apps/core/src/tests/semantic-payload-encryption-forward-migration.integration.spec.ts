import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const repositoryRoot = resolve(process.cwd(), '../..')
const migrationPath =
  'database/forward/migrations/20260801000000_semantic_payload_encryption_scope_v1.sql'
const migration = readFileSync(resolve(repositoryRoot, migrationPath), 'utf8')

if (
  process.env.SARA_TEST_DATABASE_IDENTITY !== 'sara-local-postgres-test-v1' ||
  !process.env.TEST_DATABASE_URL
) {
  throw new Error('Semantic payload rehearsal requires the managed isolated test database')
}

const rehearsalDatabaseUrl = process.env.TEST_DATABASE_URL

describe('Semantic payload encryption isolated forward rehearsal', () => {
  let pool: pg.Pool
  let client: pg.PoolClient
  let fixtureTransactionStarted = false

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: rehearsalDatabaseUrl, max: 1 })
    client = await pool.connect()
  })

  afterAll(async () => {
    if (client) {
      if (fixtureTransactionStarted) await client.query('ROLLBACK')
      client.release()
    }
    if (pool) await pool.end()
  })

  it('installs exact text columns, constraints, structural metadata, and ciphertext-safe fence', async () => {
    const columns = await client.query<{ data_type: string }>(`
      SELECT format_type(attribute.atttypid, attribute.atttypmod) AS data_type
      FROM (VALUES
        ('atomic_unit_candidate', 'value_key_version'),
        ('atomic_unit_candidate', 'qualifiers_key_version'),
        ('atomic_unit_candidate_evidence', 'locator_key_version'),
        ('atomic_unit', 'value_key_version'),
        ('atomic_unit', 'qualifiers_key_version'),
        ('atomic_unit_evidence', 'locator_key_version'),
        ('object_projection', 'content_key_version')
      ) AS expected(table_name, column_name)
      JOIN pg_class relation ON relation.relname = expected.table_name
      JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
        AND namespace.nspname = 'public'
      JOIN pg_attribute attribute ON attribute.attrelid = relation.oid
        AND attribute.attname = expected.column_name
      ORDER BY expected.table_name, expected.column_name
    `)
    expect(columns.rows).toHaveLength(7)
    expect(columns.rows.every((row) => row.data_type === 'text')).toBe(true)

    const recordType = await client.query<{
      is_nullable: string
      is_generated: string
    }>(`
      SELECT is_nullable, is_generated
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'object_projection'
        AND column_name = 'record_type'
    `)
    expect(recordType.rows).toEqual([{ is_nullable: 'NO', is_generated: 'NEVER' }])

    const fence = await client.query<{ definition: string }>(`
      SELECT pg_get_functiondef(
        'public.atomic_unit_compatibility_record_fence_v2()'::regprocedure
      ) AS definition
    `)
    expect(fence.rows[0]?.definition).toContain('projection_record.record_type')
    expect(fence.rows[0]?.definition).toContain('object_projection_unit')
    expect(fence.rows[0]?.definition).not.toContain('content_json')
  })

  it('passes the exact reviewed shared-database postcondition', async () => {
    const reviewedPostcondition = spawnSync(
      'node',
      [
        '--input-type=module',
        '--eval',
        `
          import { readFileSync } from 'node:fs'
          import { getReviewedMigration } from './scripts/db-forward-shared/reviewed-migrations.mjs'
          const manifest = JSON.parse(
            readFileSync(
              './database/forward/v2/20260801000000_semantic_payload_encryption_scope_v1.json',
              'utf8'
            )
          )
          const entry = manifest.migration
          process.stdout.write(getReviewedMigration(entry).postconditionSql)
        `,
      ],
      {
        cwd: repositoryRoot,
        encoding: 'utf8',
      }
    )
    expect(reviewedPostcondition.status, reviewedPostcondition.stderr).toBe(0)
    await expect(client.query(reviewedPostcondition.stdout)).resolves.toBeDefined()
  })

  it('binds the reissued SQL to its immutable Database-v0 segment', () => {
    const segment = JSON.parse(
      readFileSync(
        resolve(
          repositoryRoot,
          'database/forward/v2/20260801000000_semantic_payload_encryption_scope_v1.json'
        ),
        'utf8'
      )
    ) as {
      parent: { sha256: string }
      migration: { id: string; sha256: string }
    }
    expect(segment.parent.sha256).toBe(
      '145a3846d4e59ada923a1a5c9884b8da77bb964396a62cd8273375a054cccbe8'
    )
    expect(segment.migration).toMatchObject({
      id: '20260801000000_semantic_payload_encryption_scope_v1',
      sha256: 'a786680216fcb8bb2017add0b1630ccfe2acfdbb6c7863b1119141db5dd09302',
    })
  })

  it('keeps old plaintext inserts compatible and fences an encrypted projection by structural lineage', async () => {
    await client.query('BEGIN')
    fixtureTransactionStarted = true
    await client.query(
      "SELECT set_config('app.tenant_id', '11111111-1111-4111-8111-111111111111', true)"
    )

    await client.query(`
      INSERT INTO public.atomic_unit_projection_writer_control (
        tenant_id, object_family, capability_id, capability_version, stage,
        decision_id, decision_revision, reason
      ) VALUES (
        '11111111-1111-4111-8111-111111111111', 'contact',
        'atomic-units.compatibility.contact', '1.0.0', 'legacy_primary',
        '11111111-f333-4111-8111-111111111111', 'decision-1', 'F1_REHEARSAL'
      )
    `)
    await client.query(`
      UPDATE public.atomic_unit_projection_writer_control
      SET stage = 'shadow',
          control_version = control_version + 1,
          reason = 'F1_REHEARSAL_SHADOW'
      WHERE tenant_id = '11111111-1111-4111-8111-111111111111'
        AND object_family = 'contact'
    `)
    await client.query(`
      UPDATE public.atomic_unit_projection_writer_control
      SET stage = 'compatibility_primary',
          control_version = control_version + 1,
          reason = 'F1_REHEARSAL_COMPATIBILITY'
      WHERE tenant_id = '11111111-1111-4111-8111-111111111111'
        AND object_family = 'contact'
    `)

    await client.query(`
      INSERT INTO public.object_projection (
        id, tenant_id, object_ref_id, projection_type, language, content_schema,
        content_json, projection_identity_hash, unit_set_hash, coverage_hash,
        source_set_hash, evidence_set_hash, coverage_json, omissions_json,
        contradictions_json, staleness_json, source_lineage_json, selection_revision,
        label_registry_version, renderer_version, sensitivity, generation_operation_id,
        writer_decision_id, writer_decision_revision
      ) VALUES (
        '11111111-f444-4111-8111-111111111111',
        '11111111-1111-4111-8111-111111111111',
        '11111111-f111-4111-8111-111111111111',
        'knowledge_compatibility', 'en', 'atomic-unit-compatibility-v1',
        '{"record_type":"contact_context","lineage":{"included_unit_ids":[]}}'::jsonb,
        decode(repeat('31', 32), 'hex'), decode(repeat('32', 32), 'hex'),
        decode(repeat('33', 32), 'hex'), decode(repeat('34', 32), 'hex'),
        decode(repeat('35', 32), 'hex'), '{}'::jsonb, '{}'::jsonb, '[]'::jsonb,
        '{}'::jsonb, '[]'::jsonb, 'selection-plain', 'labels-1', 'renderer-1',
        'internal', '11111111-f444-4111-8111-111111111112',
        '11111111-f333-4111-8111-111111111111', 'decision-1'
      )
    `)
    const derived = await client.query<{ record_type: string }>(`
      SELECT record_type
      FROM public.object_projection
      WHERE id = '11111111-f444-4111-8111-111111111111'
    `)
    expect(derived.rows).toEqual([{ record_type: 'contact_context' }])

    await client.query(`
      INSERT INTO public.object_projection (
        id, tenant_id, object_ref_id, projection_type, record_type, language,
        content_schema, content_ciphertext, content_nonce, content_tag,
        content_key_version, projection_identity_hash, unit_set_hash, coverage_hash,
        source_set_hash, evidence_set_hash, coverage_json, omissions_json,
        contradictions_json, staleness_json, source_lineage_json, selection_revision,
        label_registry_version, renderer_version, sensitivity, generation_operation_id,
        writer_decision_id, writer_decision_revision
      ) VALUES (
        '11111111-f555-4111-8111-111111111111',
        '11111111-1111-4111-8111-111111111111',
        '11111111-f111-4111-8111-111111111111',
        'knowledge_compatibility', 'contact_context', 'en',
        'atomic-unit-compatibility-v1', decode('deadbeef', 'hex'),
        decode(repeat('01', 12), 'hex'), decode(repeat('02', 16), 'hex'), 'general-v1',
        decode(repeat('41', 32), 'hex'), decode(repeat('42', 32), 'hex'),
        decode(repeat('43', 32), 'hex'), decode(repeat('44', 32), 'hex'),
        decode(repeat('45', 32), 'hex'), '{}'::jsonb, '{}'::jsonb, '[]'::jsonb,
        '{}'::jsonb, '[]'::jsonb, 'selection-encrypted', 'labels-1', 'renderer-1',
        'sensitive', '11111111-f555-4111-8111-111111111112',
        '11111111-f333-4111-8111-111111111111', 'decision-1'
      )
    `)
    await client.query(`
      INSERT INTO public.object_projection_unit (
        tenant_id, projection_id, unit_id, section_key, rank, inclusion_reason,
        semantic_fingerprint, source_set_hash, evidence_set_hash
      ) VALUES (
        '11111111-1111-4111-8111-111111111111',
        '11111111-f555-4111-8111-111111111111',
        '11111111-f222-4111-8111-111111111111',
        'fact', 0, 'rehearsal',
        decode(repeat('11', 32), 'hex'), decode(repeat('44', 32), 'hex'),
        decode(repeat('45', 32), 'hex')
      )
    `)
    await client.query(`
      INSERT INTO public.object_projection_transition (
        tenant_id, object_ref_id, projection_type, language, head_key_hash,
        new_projection_id, new_exposure_state, expected_head_version,
        resulting_head_version, reason_code, source_operation_id,
        writer_decision_id, writer_decision_revision, selection_revision
      ) VALUES (
        '11111111-1111-4111-8111-111111111111',
        '11111111-f111-4111-8111-111111111111',
        'knowledge_compatibility', 'en', decode(repeat('aa', 32), 'hex'),
        '11111111-f555-4111-8111-111111111111', 'current', 0, 1,
        'rehearsal', '11111111-f555-4111-8111-111111111113',
        '11111111-f333-4111-8111-111111111111', 'decision-1',
        'selection-encrypted'
      )
    `)
    await client.query(`
      INSERT INTO public.object_projection_head (
        tenant_id, object_ref_id, projection_type, language, head_key_hash,
        current_projection_id, exposure_state, head_version, winning_operation_id,
        writer_decision_id, writer_decision_revision, selection_revision
      ) VALUES (
        '11111111-1111-4111-8111-111111111111',
        '11111111-f111-4111-8111-111111111111',
        'knowledge_compatibility', 'en', decode(repeat('aa', 32), 'hex'),
        '11111111-f555-4111-8111-111111111111', 'current', 1,
        '11111111-f555-4111-8111-111111111113',
        '11111111-f333-4111-8111-111111111111', 'decision-1',
        'selection-encrypted'
      )
    `)

    const includedUnitId = '11111111-f222-4111-8111-111111111111'
    await client.query('SET LOCAL ROLE sara_app')
    await client.query(
      `
        INSERT INTO public.ai_knowledge_record (
          id, tenant_id, record_type, generation_mode, primary_entity_type,
          primary_entity_id, metadata_json
        ) VALUES (
          '11111111-f666-4111-8111-111111111111',
          '11111111-1111-4111-8111-111111111111',
          'contact_context', 'auto', 'contact',
          '11111111-cccc-4111-8111-111111111111',
          jsonb_build_object(
            'projection_origin', 'atomic_units',
            'object_projection_id', '11111111-f555-4111-8111-111111111111',
            'included_unit_ids', jsonb_build_array($1::text),
            'writer_decision_id', '11111111-f333-4111-8111-111111111111',
            'writer_decision_revision', 'decision-1'
          )
        )
      `,
      [includedUnitId]
    )

    await client.query('SAVEPOINT before_bad_lineage')
    await expect(
      client.query(`
        INSERT INTO public.ai_knowledge_record (
          id, tenant_id, record_type, generation_mode, primary_entity_type,
          primary_entity_id, metadata_json
        ) VALUES (
          '11111111-f666-4111-8111-111111111112',
          '11111111-1111-4111-8111-111111111111',
          'contact_context', 'auto', 'contact',
          '11111111-cccc-4111-8111-111111111111',
          jsonb_build_object(
            'projection_origin', 'atomic_units',
            'object_projection_id', '11111111-f555-4111-8111-111111111111',
            'included_unit_ids', '[]'::jsonb,
            'writer_decision_id', '11111111-f333-4111-8111-111111111111',
            'writer_decision_revision', 'decision-1'
          )
        )
      `)
    ).rejects.toMatchObject({
      code: '23514',
      message: 'Atomic compatibility record does not match selected projection units',
    })
    await client.query('ROLLBACK TO SAVEPOINT before_bad_lineage')
    await client.query('RESET ROLE')
  })

  it('refuses raw conversion when an encrypted projection exists', async () => {
    await client.query('SAVEPOINT before_refusal_rehearsal')
    await client.query(`
      DROP POLICY semantic_payload_owner_projection_select
        ON public.object_projection
    `)
    await client.query('SET LOCAL ROLE sara_migration_admin')
    await expect(client.query(migration)).rejects.toMatchObject({
      code: '55000',
      message: 'Semantic payload key-version conversion refused: encrypted projection state exists',
    })
    await client.query('ROLLBACK TO SAVEPOINT before_refusal_rehearsal')
  })
})
