import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const repositoryRoot = resolve(process.cwd(), '../..')

if (
  process.env.SARA_TEST_DATABASE_IDENTITY !== 'sara-local-postgres-test-v1' ||
  !process.env.TEST_DATABASE_URL
) {
  throw new Error('Object Wiki revision rehearsal requires the managed isolated test database')
}

const rehearsalDatabaseUrl = process.env.TEST_DATABASE_URL
const tenantId = '11111111-1111-4111-8111-111111111111'
const targetObjectRefId = '11111111-f111-4111-8111-111111111111'
const targetObjectId = '11111111-cccc-4111-8111-111111111111'
const editorUserId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'

function reviewedPostconditionSql(): string {
  const result = spawnSync(
    'node',
    [
      '--input-type=module',
      '--eval',
      `
        import { readFileSync } from 'node:fs'
        import { getReviewedMigration } from './scripts/db-forward-shared/reviewed-migrations.mjs'
        const manifest = JSON.parse(
          readFileSync(
            './database/forward/v2/20260801010000_object_wiki_revision_v1.json',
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
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}

describe('Object Wiki revision isolated forward rehearsal', () => {
  let pool: pg.Pool
  let client: pg.PoolClient

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: rehearsalDatabaseUrl, max: 1 })
    client = await pool.connect()
  })

  afterAll(async () => {
    if (client) client.release()
    if (pool) await pool.end()
  })

  it('installs the exact inactive forced-RLS schema and reviewed postcondition', async () => {
    const relation = await client.query<{
      owner_name: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
    }>(`
      SELECT owner_role.rolname AS owner_name,
             relation.relrowsecurity,
             relation.relforcerowsecurity
      FROM pg_class relation
      JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
      JOIN pg_roles owner_role ON owner_role.oid = relation.relowner
      WHERE namespace.nspname = 'public'
        AND relation.relname = 'object_wiki_revision'
    `)
    expect(relation.rows).toEqual([
      {
        owner_name: 'sara_migration_admin',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
    ])

    await expect(client.query(reviewedPostconditionSql())).resolves.toBeDefined()
  })

  it('persists exact lower and protected shapes and rejects drift, mixing, and source mutation', async () => {
    await client.query('BEGIN')
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId])
      await client.query(
        `
          INSERT INTO public.user_roles (user_id, tenant_id, role)
          VALUES ($1, $2, 'user')
          ON CONFLICT (user_id, tenant_id) DO NOTHING
        `,
        [editorUserId, tenantId]
      )

      const projectionId = '11111111-6000-4111-8111-111111111111'
      const unitSetHash = '61'.repeat(32)
      await client.query(
        `
          INSERT INTO public.object_projection (
            id, tenant_id, object_ref_id, projection_type, language, content_schema,
            content_json, projection_identity_hash, unit_set_hash, coverage_hash,
            source_set_hash, evidence_set_hash, coverage_json, omissions_json,
            contradictions_json, staleness_json, source_lineage_json, selection_revision,
            label_registry_version, renderer_version, sensitivity, generation_operation_id,
            writer_decision_id, writer_decision_revision
          ) VALUES (
            $1, $2, $3, 'wiki', 'en', 'object-wiki-v1',
            '{"record_type":"contact_wiki","sections":[]}'::jsonb,
            decode(repeat('60', 32), 'hex'), decode($4, 'hex'),
            decode(repeat('62', 32), 'hex'), decode(repeat('63', 32), 'hex'),
            decode(repeat('64', 32), 'hex'), '{}'::jsonb, '{}'::jsonb, '[]'::jsonb,
            '{}'::jsonb, '[]'::jsonb, 'wiki-selection-v1', 'labels-v1', 'renderer-v1',
            'internal', '11111111-6000-4111-8111-111111111112',
            '11111111-6000-4111-8111-111111111113', 'decision-v1'
          )
        `,
        [projectionId, tenantId, targetObjectRefId, unitSetHash]
      )
      const projectionHeadOperationId = '11111111-6000-4111-8111-111111111114'
      const projectionHeadDecisionId = '11111111-6000-4111-8111-111111111115'
      await client.query(
        `
          INSERT INTO public.object_projection_transition (
            tenant_id, object_ref_id, projection_type, language, head_key_hash,
            prior_projection_id, new_projection_id, prior_exposure_state, new_exposure_state,
            expected_head_version, resulting_head_version, reason_code, source_operation_id,
            writer_decision_id, writer_decision_revision, selection_revision
          ) VALUES (
            $1, $2, 'wiki', 'en', decode(repeat('65', 32), 'hex'),
            NULL, $3, NULL, 'current', 0, 1, 'wiki_schema_rehearsal', $4,
            $5, 'decision-v1', 'wiki-selection-v1'
          )
        `,
        [
          tenantId,
          targetObjectRefId,
          projectionId,
          projectionHeadOperationId,
          projectionHeadDecisionId,
        ]
      )
      await client.query(
        `
          INSERT INTO public.object_projection_head (
            tenant_id, object_ref_id, projection_type, language, head_key_hash,
            current_projection_id, exposure_state, head_version, winning_operation_id,
            writer_decision_id, writer_decision_revision, selection_revision
          ) VALUES (
            $1, $2, 'wiki', 'en', decode(repeat('65', 32), 'hex'),
            $3, 'current', 1, $4, $5, 'decision-v1', 'wiki-selection-v1'
          )
        `,
        [
          tenantId,
          targetObjectRefId,
          projectionId,
          projectionHeadOperationId,
          projectionHeadDecisionId,
        ]
      )

      const revisionId = '11111111-6001-4111-8111-111111111111'
      const sourceRefId = '11111111-6001-4111-8111-111111111112'
      await client.query(
        `
          INSERT INTO public.object_ref (
            id, tenant_id, object_type, object_id, source_kind, source_hash
          ) VALUES ($1, $2, 'object_wiki_revision', $3, 'user_created', $4)
        `,
        [sourceRefId, tenantId, revisionId, '71'.repeat(32)]
      )
      await client.query(
        `
          INSERT INTO public.object_wiki_revision (
            id, tenant_id, object_ref_id, source_object_ref_id, object_type, object_id,
            client_revision_id, base_projection_id, base_head_version, base_unit_set_hash,
            editor_user_id, operation_kind, content_sensitivity, item_key, edit_mode,
            submitted_content_json, submitted_markdown, status, error_json, source_hash
          ) VALUES (
            $1, $2, $3, $4, 'contact', $5,
            'wiki-client-lower-v1', $6, '1', $7,
            $8, 'semantic_item', 'internal', 'contact.summary', 'structured',
            '{"summary":"Synthetic lower-sensitivity revision"}'::jsonb,
            'Synthetic lower-sensitivity revision', 'interpreting', '{}'::jsonb, $9
          )
        `,
        [
          revisionId,
          tenantId,
          targetObjectRefId,
          sourceRefId,
          targetObjectId,
          projectionId,
          unitSetHash,
          editorUserId,
          '71'.repeat(32),
        ]
      )

      await client.query(
        `
          UPDATE public.object_wiki_revision
          SET status = 'applying',
              operation_id = '11111111-6001-4111-8111-111111111113',
              semantic_diff_json = '{"operation":"replace"}'::jsonb
          WHERE id = $1
        `,
        [revisionId]
      )

      await client.query('SAVEPOINT immutable_source')
      await expect(
        client.query(
          `UPDATE public.object_wiki_revision
           SET submitted_markdown = 'Changed submitted meaning'
           WHERE id = $1`,
          [revisionId]
        )
      ).rejects.toMatchObject({ code: '55000' })
      await client.query('ROLLBACK TO SAVEPOINT immutable_source')

      const protectedRevisionId = '11111111-6002-4111-8111-111111111111'
      const protectedSourceRefId = '11111111-6002-4111-8111-111111111112'
      await client.query(
        `
          INSERT INTO public.object_ref (
            id, tenant_id, object_type, object_id, source_kind, source_hash
          ) VALUES ($1, $2, 'object_wiki_revision', $3, 'user_created', $4)
        `,
        [protectedSourceRefId, tenantId, protectedRevisionId, '72'.repeat(32)]
      )
      await client.query(
        `
          INSERT INTO public.object_wiki_revision (
            id, tenant_id, object_ref_id, source_object_ref_id, object_type, object_id,
            client_revision_id, base_projection_id, base_head_version, base_unit_set_hash,
            editor_user_id, operation_kind, content_sensitivity, item_key, edit_mode,
            submitted_ciphertext, submitted_nonce, submitted_tag, submitted_key_version,
            status, error_json, source_hash
          ) VALUES (
            $1, $2, $3, $4, 'contact', $5,
            'wiki-client-protected-v1', $6, '1', $7,
            $8, 'semantic_item', 'sensitive', 'contact.private_note', 'narrative',
            decode('deadbeef', 'hex'), decode(repeat('01', 12), 'hex'),
            decode(repeat('02', 16), 'hex'), 'general-v1',
            'interpreting', '{"code":"NONE"}'::jsonb, $9
          )
        `,
        [
          protectedRevisionId,
          tenantId,
          targetObjectRefId,
          protectedSourceRefId,
          targetObjectId,
          projectionId,
          unitSetHash,
          editorUserId,
          '72'.repeat(32),
        ]
      )

      const protectedRow = await client.query<{
        submitted_content_json: unknown
        submitted_markdown: string | null
        key_version: string
      }>(
        `
          SELECT submitted_content_json, submitted_markdown,
                 submitted_key_version AS key_version
          FROM public.object_wiki_revision
          WHERE id = $1
        `,
        [protectedRevisionId]
      )
      expect(protectedRow.rows).toEqual([
        {
          submitted_content_json: null,
          submitted_markdown: null,
          key_version: 'general-v1',
        },
      ])

      const mixedRevisionId = '11111111-6003-4111-8111-111111111111'
      const mixedSourceRefId = '11111111-6003-4111-8111-111111111112'
      await client.query(
        `
          INSERT INTO public.object_ref (
            id, tenant_id, object_type, object_id, source_kind, source_hash
          ) VALUES ($1, $2, 'object_wiki_revision', $3, 'user_created', $4)
        `,
        [mixedSourceRefId, tenantId, mixedRevisionId, '73'.repeat(32)]
      )
      await client.query('SAVEPOINT mixed_payload')
      await expect(
        client.query(
          `
            INSERT INTO public.object_wiki_revision (
              id, tenant_id, object_ref_id, source_object_ref_id, object_type, object_id,
              client_revision_id, base_projection_id, base_head_version, base_unit_set_hash,
              editor_user_id, operation_kind, content_sensitivity, item_key, edit_mode,
              submitted_content_json, submitted_ciphertext, submitted_nonce, submitted_tag,
              submitted_key_version, status, error_json, source_hash
            ) VALUES (
              $1, $2, $3, $4, 'contact', $5,
              'wiki-client-mixed-v1', $6, '1', $7, $8, 'semantic_item', 'sensitive',
              'contact.private_note', 'structured', '{}'::jsonb, decode('aa', 'hex'),
              decode(repeat('01', 12), 'hex'), decode(repeat('02', 16), 'hex'),
              'general-v1', 'interpreting', '{}'::jsonb, $9
            )
          `,
          [
            mixedRevisionId,
            tenantId,
            targetObjectRefId,
            mixedSourceRefId,
            targetObjectId,
            projectionId,
            unitSetHash,
            editorUserId,
            '73'.repeat(32),
          ]
        )
      ).rejects.toMatchObject({ code: '23514' })
      await client.query('ROLLBACK TO SAVEPOINT mixed_payload')

      const staleRevisionId = '11111111-6004-4111-8111-111111111111'
      const staleSourceRefId = '11111111-6004-4111-8111-111111111112'
      await client.query(
        `
          INSERT INTO public.object_ref (
            id, tenant_id, object_type, object_id, source_kind, source_hash
          ) VALUES ($1, $2, 'object_wiki_revision', $3, 'user_created', $4)
        `,
        [staleSourceRefId, tenantId, staleRevisionId, '74'.repeat(32)]
      )
      await client.query('SAVEPOINT stale_base')
      await expect(
        client.query(
          `
            INSERT INTO public.object_wiki_revision (
              id, tenant_id, object_ref_id, source_object_ref_id, object_type, object_id,
              client_revision_id, base_projection_id, base_head_version, base_unit_set_hash,
              editor_user_id, operation_kind, content_sensitivity, item_key, edit_mode,
              submitted_content_json, status, error_json, source_hash
            ) VALUES (
              $1, $2, $3, $4, 'contact', $5,
              'wiki-client-stale-v1', $6, '2', $7,
              $8, 'semantic_item', 'internal', 'contact.summary', 'structured',
              '{"summary":"Stale base must fail"}'::jsonb,
              'interpreting', '{}'::jsonb, $9
            )
          `,
          [
            staleRevisionId,
            tenantId,
            targetObjectRefId,
            staleSourceRefId,
            targetObjectId,
            projectionId,
            unitSetHash,
            editorUserId,
            '74'.repeat(32),
          ]
        )
      ).rejects.toMatchObject({ code: '23514' })
      await client.query('ROLLBACK TO SAVEPOINT stale_base')

      const mismatchedRevisionId = '11111111-6005-4111-8111-111111111111'
      const mismatchedSourceRefId = '11111111-6005-4111-8111-111111111112'
      await client.query(
        `
          INSERT INTO public.object_ref (
            id, tenant_id, object_type, object_id, source_kind, source_hash
          ) VALUES ($1, $2, 'object_wiki_revision', $3, 'user_created', $4)
        `,
        [mismatchedSourceRefId, tenantId, mismatchedRevisionId, '75'.repeat(32)]
      )
      await client.query('SAVEPOINT mismatched_source_hash')
      await expect(
        client.query(
          `
            INSERT INTO public.object_wiki_revision (
              id, tenant_id, object_ref_id, source_object_ref_id, object_type, object_id,
              client_revision_id, base_projection_id, base_head_version, base_unit_set_hash,
              editor_user_id, operation_kind, content_sensitivity, item_key, edit_mode,
              submitted_content_json, status, error_json, source_hash
            ) VALUES (
              $1, $2, $3, $4, 'contact', $5,
              'wiki-client-hash-mismatch-v1', $6, '1', $7,
              $8, 'semantic_item', 'internal', 'contact.summary', 'structured',
              '{"summary":"Mismatched source identity must fail"}'::jsonb,
              'interpreting', '{}'::jsonb, $9
            )
          `,
          [
            mismatchedRevisionId,
            tenantId,
            targetObjectRefId,
            mismatchedSourceRefId,
            targetObjectId,
            projectionId,
            unitSetHash,
            editorUserId,
            '76'.repeat(32),
          ]
        )
      ).rejects.toMatchObject({ code: '23514' })
      await client.query('ROLLBACK TO SAVEPOINT mismatched_source_hash')
    } finally {
      await client.query('ROLLBACK')
    }
  })

  it('keeps the registered schema inaccessible to sara_app until a later activation gate', async () => {
    await client.query('BEGIN')
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId])
      await client.query('SET LOCAL ROLE sara_app')
      await expect(
        client.query('SELECT count(*) FROM public.object_wiki_revision')
      ).rejects.toMatchObject({ code: '42501' })
    } finally {
      await client.query('ROLLBACK')
    }
  })

  it('removes tenant-owned Wiki history during an explicit tenant cascade', async () => {
    const cascadeTenantId = '33333333-3333-4333-8333-333333333333'
    const cascadeUserId = editorUserId
    const cascadeTargetRefId = '33333333-f111-4333-8333-333333333333'
    const cascadeTargetId = '33333333-cccc-4333-8333-333333333333'
    const cascadeProjectionId = '33333333-6000-4333-8333-333333333333'
    const cascadeRevisionId = '33333333-6001-4333-8333-333333333333'
    const cascadeSourceRefId = '33333333-6002-4333-8333-333333333333'
    const cascadeUnitSetHash = '81'.repeat(32)

    await client.query('BEGIN')
    try {
      await client.query(
        `INSERT INTO public.tenant (id, name, status, settings)
         VALUES ($1, 'Wiki Cascade Fixture', 'active', '{}'::jsonb)`,
        [cascadeTenantId]
      )
      await client.query(
        `INSERT INTO public.user_roles (user_id, tenant_id, role)
         VALUES ($1, $2, 'user')`,
        [cascadeUserId, cascadeTenantId]
      )
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [cascadeTenantId])
      await client.query(
        `
          INSERT INTO public.object_ref (
            id, tenant_id, object_type, object_id, source_kind, source_hash
          ) VALUES
            ($1, $2, 'contact', $3, 'user_created', 'cascade-target-v1'),
            ($4, $2, 'object_wiki_revision', $5, 'user_created', $6)
        `,
        [
          cascadeTargetRefId,
          cascadeTenantId,
          cascadeTargetId,
          cascadeSourceRefId,
          cascadeRevisionId,
          '85'.repeat(32),
        ]
      )
      await client.query(
        `
          INSERT INTO public.object_projection (
            id, tenant_id, object_ref_id, projection_type, language, content_schema,
            content_json, projection_identity_hash, unit_set_hash, coverage_hash,
            source_set_hash, evidence_set_hash, coverage_json, omissions_json,
            contradictions_json, staleness_json, source_lineage_json, selection_revision,
            label_registry_version, renderer_version, sensitivity, generation_operation_id,
            writer_decision_id, writer_decision_revision
          ) VALUES (
            $1, $2, $3, 'wiki', 'en', 'object-wiki-v1',
            '{"record_type":"contact_wiki","sections":[]}'::jsonb,
            decode(repeat('80', 32), 'hex'), decode($4, 'hex'),
            decode(repeat('82', 32), 'hex'), decode(repeat('83', 32), 'hex'),
            decode(repeat('84', 32), 'hex'), '{}'::jsonb, '{}'::jsonb, '[]'::jsonb,
            '{}'::jsonb, '[]'::jsonb, 'wiki-selection-v1', 'labels-v1', 'renderer-v1',
            'internal', '33333333-6000-4333-8333-333333333334',
            '33333333-6000-4333-8333-333333333335', 'decision-v1'
          )
        `,
        [cascadeProjectionId, cascadeTenantId, cascadeTargetRefId, cascadeUnitSetHash]
      )
      const cascadeHeadOperationId = '33333333-6000-4333-8333-333333333336'
      const cascadeHeadDecisionId = '33333333-6000-4333-8333-333333333337'
      await client.query(
        `
          INSERT INTO public.object_projection_transition (
            tenant_id, object_ref_id, projection_type, language, head_key_hash,
            prior_projection_id, new_projection_id, prior_exposure_state, new_exposure_state,
            expected_head_version, resulting_head_version, reason_code, source_operation_id,
            writer_decision_id, writer_decision_revision, selection_revision
          ) VALUES (
            $1, $2, 'wiki', 'en', decode(repeat('86', 32), 'hex'),
            NULL, $3, NULL, 'current', 0, 1, 'wiki_cascade_rehearsal', $4,
            $5, 'decision-v1', 'wiki-selection-v1'
          )
        `,
        [
          cascadeTenantId,
          cascadeTargetRefId,
          cascadeProjectionId,
          cascadeHeadOperationId,
          cascadeHeadDecisionId,
        ]
      )
      await client.query(
        `
          INSERT INTO public.object_projection_head (
            tenant_id, object_ref_id, projection_type, language, head_key_hash,
            current_projection_id, exposure_state, head_version, winning_operation_id,
            writer_decision_id, writer_decision_revision, selection_revision
          ) VALUES (
            $1, $2, 'wiki', 'en', decode(repeat('86', 32), 'hex'),
            $3, 'current', 1, $4, $5, 'decision-v1', 'wiki-selection-v1'
          )
        `,
        [
          cascadeTenantId,
          cascadeTargetRefId,
          cascadeProjectionId,
          cascadeHeadOperationId,
          cascadeHeadDecisionId,
        ]
      )
      await client.query(
        `
          INSERT INTO public.object_wiki_revision (
            id, tenant_id, object_ref_id, source_object_ref_id, object_type, object_id,
            client_revision_id, base_projection_id, base_head_version, base_unit_set_hash,
            editor_user_id, operation_kind, content_sensitivity, item_key, edit_mode,
            submitted_content_json, status, error_json, source_hash
          ) VALUES (
            $1, $2, $3, $4, 'contact', $5,
            'wiki-client-cascade-v1', $6, '1', $7,
            $8, 'semantic_item', 'internal', 'contact.summary', 'structured',
            '{"summary":"Synthetic cascade revision"}'::jsonb,
            'interpreting', '{}'::jsonb, $9
          )
        `,
        [
          cascadeRevisionId,
          cascadeTenantId,
          cascadeTargetRefId,
          cascadeSourceRefId,
          cascadeTargetId,
          cascadeProjectionId,
          cascadeUnitSetHash,
          cascadeUserId,
          '85'.repeat(32),
        ]
      )

      await client.query('DELETE FROM public.tenant WHERE id = $1', [cascadeTenantId])
      const remaining = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM public.object_wiki_revision
         WHERE tenant_id = $1`,
        [cascadeTenantId]
      )
      expect(remaining.rows).toEqual([{ count: '0' }])
    } finally {
      await client.query('ROLLBACK')
    }
  })

  it('binds the reissued SQL to its immutable Database-v0 segment', () => {
    const segment = JSON.parse(
      readFileSync(
        resolve(repositoryRoot, 'database/forward/v2/20260801010000_object_wiki_revision_v1.json'),
        'utf8'
      )
    ) as {
      parent: { sha256: string }
      migration: { id: string; sha256: string }
    }
    expect(segment.parent.sha256).toBe(
      '1ea5069436303278129858d81533938dc713dd39aceaed9dceeb495f9a6f2c5f'
    )
    expect(segment.migration).toMatchObject({
      id: '20260801010000_object_wiki_revision_v1',
      sha256: '0127179a3e791e6c61ee485ce7ebc9e0edd9272732f914cac02456eb9674207f',
    })
  })

  it('keeps the migration checksum bound to the reviewed SQL artifact', () => {
    const manifest = JSON.parse(
      readFileSync(
        resolve(repositoryRoot, 'database/forward/v2/20260801010000_object_wiki_revision_v1.json'),
        'utf8'
      )
    ) as {
      migration: { id: string; sha256: string }
    }
    expect(manifest.migration).toEqual(
      expect.objectContaining({
        id: '20260801010000_object_wiki_revision_v1',
        sha256: '0127179a3e791e6c61ee485ce7ebc9e0edd9272732f914cac02456eb9674207f',
      })
    )
  })
})
