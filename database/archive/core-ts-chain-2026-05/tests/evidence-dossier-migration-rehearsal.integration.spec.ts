import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260710_evidence_dossier_v1'

const tenantId = 'c830922a-2cb2-41da-ab54-719f8d09bc07'
const userId = 'f6b2fc1a-f0a9-4954-9406-77fc9dc9d7c4'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient

describe('evidence dossier migration rehearsal', () => {
  beforeAll(async () => {
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(migrationSql)
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('RESET ROLE')
      await client.query('ROLLBACK')
      client.release()
    }
    await pool.end()
  }, 30_000)

  it('enforces tenant isolation, composite ownership, and supported-claim evidence rules', async () => {
    const expectedTables = [
      'evidence_dossier',
      'evidence_dossier_chain',
      'evidence_dossier_claim',
      'evidence_dossier_false_positive',
      'evidence_dossier_file',
      'evidence_dossier_limitation',
      'evidence_dossier_person',
      'evidence_dossier_reproduction_step',
    ]
    const tables = await client.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
    }>(
      `
      SELECT relname, relrowsecurity, relforcerowsecurity
      FROM pg_class
      WHERE relname = ANY($1::text[])
      ORDER BY relname
    `,
      [expectedTables]
    )

    expect(tables.rows).toEqual(
      expectedTables.map((relname) => ({
        relname,
        relrowsecurity: true,
        relforcerowsecurity: true,
      }))
    )

    await client.query('SET ROLE sara_app')
    await client.query(
      `
        SELECT
          set_config('app.tenant_id', $1, false),
          set_config('app.user_id', $2, false),
          set_config('app.tenant_role', 'admin', false),
          set_config('app.is_platform_admin', 'false', false)
      `,
      [tenantId, userId]
    )

    const dossier = await client.query<{ id: string }>(
      `
        INSERT INTO evidence_dossier (
          tenant_id, requested_by, dossier_key, dossier_version, case_type, goal,
          status, budget_profile, coverage_json, coverage_limits_json,
          trust_json, freshness_json, contradiction_json, generation_metadata_json
        ) VALUES (
          $1::uuid, $2::uuid, 'dossier-rehearsal', 'v1', 'forensic_evidence',
          'Rehearse a generic evidence dossier', 'running', 'forensic',
          '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
        )
        RETURNING id
      `,
      [tenantId, userId]
    )
    const dossierId = dossier.rows[0].id

    await client.query('SAVEPOINT supported_without_evidence')
    await expect(
      client.query(
        `
          INSERT INTO evidence_dossier_claim (
            tenant_id, dossier_id, claim_key, claim_type, claim_text, status
          ) VALUES ($1::uuid, $2::uuid, 'unsupported-shape', 'event', 'A generic event occurred', 'supported')
        `,
        [tenantId, dossierId]
      )
    ).rejects.toMatchObject({ code: '23514' })
    await client.query('ROLLBACK TO SAVEPOINT supported_without_evidence')

    await client.query('SAVEPOINT visual_without_pages')
    await expect(
      client.query(
        `
          INSERT INTO evidence_dossier_claim (
            tenant_id, dossier_id, claim_key, claim_type, claim_text, status,
            visual_verification_status, evidence_refs_json
          ) VALUES (
            $1::uuid, $2::uuid, 'visual-without-pages', 'visual_signature',
            'A generic signature is visible', 'supported', 'verified', '["source:1"]'::jsonb
          )
        `,
        [tenantId, dossierId]
      )
    ).rejects.toMatchObject({ code: '23514' })
    await client.query('ROLLBACK TO SAVEPOINT visual_without_pages')

    await client.query(
      `
        INSERT INTO evidence_dossier_claim (
          tenant_id, dossier_id, claim_key, claim_type, claim_text, status,
          confidence_score, visual_verification_status, evidence_refs_json, visual_page_refs_json
        ) VALUES (
          $1::uuid, $2::uuid, 'visual-with-pages', 'visual_stamp',
          'A generic stamp is visible', 'supported', 0.9, 'verified',
          '["source:1"]'::jsonb, '["visual_page:1"]'::jsonb
        )
      `,
      [tenantId, dossierId]
    )
    await client.query(
      `
        INSERT INTO evidence_dossier_chain (
          tenant_id, dossier_id, chain_key, root_ref, chain_quality, source_refs_json, steps_json
        ) VALUES (
          $1::uuid, $2::uuid, 'chain-1', 'source:1', 'complete',
          '["source:1"]'::jsonb, '[{"ref":"source:1"}]'::jsonb
        )
      `,
      [tenantId, dossierId]
    )
    await client.query(
      `
        INSERT INTO evidence_dossier_file (
          tenant_id, dossier_id, file_key, source_ref, relevance, verification_status
        ) VALUES ($1::uuid, $2::uuid, 'file-1', 'source_file:1', 'primary', 'verified')
      `,
      [tenantId, dossierId]
    )
    await client.query(
      `
        INSERT INTO evidence_dossier_person (
          tenant_id, dossier_id, person_key, display_name, relevance
        ) VALUES ($1::uuid, $2::uuid, 'person-1', 'Research subject', 'primary')
      `,
      [tenantId, dossierId]
    )
    await client.query(
      `
        INSERT INTO evidence_dossier_false_positive (
          tenant_id, dossier_id, candidate_ref, candidate_label, exclusion_reason
        ) VALUES (
          $1::uuid, $2::uuid, 'candidate:1', 'Excluded candidate', 'The evidence context does not match'
        )
      `,
      [tenantId, dossierId]
    )
    await client.query(
      `
        INSERT INTO evidence_dossier_limitation (
          tenant_id, dossier_id, limitation_key, category, severity, statement
        ) VALUES (
          $1::uuid, $2::uuid, 'coverage-1', 'source_coverage', 'medium', 'One source class was unavailable'
        )
      `,
      [tenantId, dossierId]
    )
    await client.query(
      `
        INSERT INTO evidence_dossier_reproduction_step (
          tenant_id, dossier_id, step_number, operation_key, instruction
        ) VALUES ($1::uuid, $2::uuid, 1, 'trace_source', 'Resolve the stored source reference')
      `,
      [tenantId, dossierId]
    )

    const artifactCounts = await client.query<{ table_name: string; row_count: number }>(
      `
        SELECT 'claim' AS table_name, count(*)::int AS row_count
          FROM evidence_dossier_claim WHERE dossier_id = $1
        UNION ALL
        SELECT 'chain', count(*)::int FROM evidence_dossier_chain WHERE dossier_id = $1
        UNION ALL
        SELECT 'file', count(*)::int FROM evidence_dossier_file WHERE dossier_id = $1
        UNION ALL
        SELECT 'person', count(*)::int FROM evidence_dossier_person WHERE dossier_id = $1
        UNION ALL
        SELECT 'false_positive', count(*)::int FROM evidence_dossier_false_positive WHERE dossier_id = $1
        UNION ALL
        SELECT 'limitation', count(*)::int FROM evidence_dossier_limitation WHERE dossier_id = $1
        UNION ALL
        SELECT 'reproduction_step', count(*)::int
          FROM evidence_dossier_reproduction_step WHERE dossier_id = $1
        ORDER BY table_name
      `,
      [dossierId]
    )
    expect(artifactCounts.rows.every((row) => row.row_count === 1)).toBe(true)

    await client.query('SAVEPOINT missing_dossier')
    await expect(
      client.query(
        `
          INSERT INTO evidence_dossier_chain (
            tenant_id, dossier_id, chain_key, root_ref, chain_quality
          ) VALUES (
            $1::uuid, '11111111-1111-1111-1111-111111111111'::uuid,
            'wrong-dossier', 'source:missing', 'metadata_only'
          )
        `,
        [tenantId]
      )
    ).rejects.toMatchObject({ code: '23503' })
    await client.query('ROLLBACK TO SAVEPOINT missing_dossier')

    await client.query('SAVEPOINT cross_tenant_guard')
    await expect(
      client.query(`
        INSERT INTO evidence_dossier (
          tenant_id, dossier_key, dossier_version, case_type, goal
        ) VALUES (
          '11111111-1111-1111-1111-111111111111'::uuid,
          'cross-tenant', 'v1', 'forensic_evidence', 'Cross-tenant write'
        )
      `)
    ).rejects.toMatchObject({ code: '42501' })
    await client.query('ROLLBACK TO SAVEPOINT cross_tenant_guard')
  })
})
