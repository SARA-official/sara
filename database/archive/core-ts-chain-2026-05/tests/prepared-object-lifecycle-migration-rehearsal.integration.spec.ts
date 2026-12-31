import { randomUUID } from 'crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260712_prepared_object_lifecycle_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient
const tenantId = randomUUID()
const objectRefId = randomUUID()
const requirementId = randomUUID()
const preparedJobId = randomUUID()
const sourceSegmentId = randomUUID()
const sourceHash = 'a'.repeat(64)
const registryHash = 'b'.repeat(64)

describe('Prepared object lifecycle migration rehearsal', () => {
  beforeAll(async () => {
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(migrationSql)
    await client.query(migrationSql)
    await client.query(`INSERT INTO public.tenant (id, name) VALUES ($1, 'm4-lifecycle')`, [
      tenantId,
    ])
    await client.query(
      `INSERT INTO public.object_ref (
         id, tenant_id, object_type, object_id, source_hash
       ) VALUES ($1, $2, 'contact', $3, $4)`,
      [objectRefId, tenantId, randomUUID(), sourceHash]
    )
    await client.query(
      `INSERT INTO public.prepared_object_requirement (
         id, tenant_id, object_ref_id, profile_key, requirement_key,
         lane_id, lane_variant, lane_version, registry_version, registry_hash,
         source_hash, dependency_fingerprint, policy_fingerprint,
         config_fingerprint, model_fingerprint, input_fingerprint,
         generation_number, state, readiness_status
       ) VALUES (
         $1, $2, $3, 'base', 'metadata', 'prepared.object_enrich', 'default',
         'prepared.object_enrich@1.0.0', 'preparation-lanes.v1', $4,
         $5, $5, $5, $5, $5, $5, 1, 'running', 'preparing'
       )`,
      [requirementId, tenantId, objectRefId, registryHash, sourceHash]
    )
    await client.query(
      `INSERT INTO public.prepared_job (
         id, tenant_id, object_ref_id, lane, lane_registry_version,
         lane_registry_hash, lane_definition_version, requirement_id,
         source_hash, job_version, idempotency_key, status,
         lease_owner, lease_until
       ) VALUES (
         $1, $2, $3, 'prepared.object_enrich', 'preparation-lanes.v1',
         $4, 'prepared.object_enrich@1.0.0', $5,
         $6, 'job@1', $7, 'running', 'worker-a', NOW() + INTERVAL '2 minutes'
       )`,
      [preparedJobId, tenantId, objectRefId, registryHash, requirementId, sourceHash, randomUUID()]
    )
    await client.query(
      `INSERT INTO public.prepared_object_metadata (
         tenant_id, object_ref_id, object_type, object_id, source_hash,
         processing_status, enrichment_level, confidence_score,
         detail_required, safe_to_answer_from_overview, full_enrichment_eligible
       ) VALUES ($1, $2, 'contact', $3, $4, 'partial', 'deterministic', 0.5, false, true, false)`,
      [tenantId, objectRefId, randomUUID(), sourceHash]
    )
    await client.query(
      `INSERT INTO public.prepared_object_projection (
         tenant_id, object_ref_id, projection_key, projection_payload, source_hash
       ) VALUES ($1, $2, 'agent_context', '{"summary":"sensitive"}'::jsonb, $3)`,
      [tenantId, objectRefId, sourceHash]
    )
    await client.query(
      `INSERT INTO public.prepared_object_signal (
         tenant_id, object_ref_id, object_type, object_id, signal_key,
         signal_version, source_hash, confidence_kind, value_json
       ) VALUES (
         $1, $2, 'contact', $3, 'test.signal', 'v1', $4,
         'deterministic', '{"value":"sensitive"}'::jsonb
       )`,
      [tenantId, objectRefId, randomUUID(), sourceHash]
    )
    await client.query(
      `INSERT INTO public.prepared_source_chain (
         tenant_id, object_ref_id, chain_version, source_hash,
         completeness, root_ref
       ) VALUES ($1, $2, 'v1', $3, 'metadata_only', $4)`,
      [tenantId, objectRefId, sourceHash, `object_ref:${objectRefId}`]
    )
    await client.query(
      `INSERT INTO public.source_text_segment (
         id, tenant_id, object_ref_id, source_text_table, source_text_id,
         segment_type, segment_index, text, text_hash
       ) VALUES ($1, $2, $3, 'fixture', $4, 'paragraph', 0, 'sensitive', $5)`,
      [sourceSegmentId, tenantId, objectRefId, randomUUID(), sourceHash]
    )
    await client.query(
      `INSERT INTO public.verified_snippet (
         tenant_id, object_ref_id, source_text_segment_id, snippet_key,
         snippet_text, verification_method, confidence, source_hash
       ) VALUES ($1, $2, $3, 'fixture', 'sensitive', 'deterministic', 'high', $4)`,
      [tenantId, objectRefId, sourceSegmentId, sourceHash]
    )
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    await pool.end()
  }, 30_000)

  it('is repeatable and installs non-public security-definer triggers', async () => {
    const functions = await client.query<{
      proname: string
      prosecdef: boolean
      public_execute: boolean
    }>(`
      SELECT
        p.proname,
        p.prosecdef,
        has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute
      FROM pg_proc p
      WHERE p.proname IN (
        'invalidate_prepared_state_on_object_ref_change_v1',
        'sync_asset_policy_to_object_ref_v1',
        'sync_source_deletion_to_object_ref_v1'
      )
      ORDER BY p.proname
    `)
    expect(functions.rows).toHaveLength(3)
    expect(functions.rows.every((row) => row.prosecdef && !row.public_execute)).toBe(true)
  })

  it('cancels active work, tombstones its generation, and purges prepared content', async () => {
    await client.query(
      `UPDATE public.object_ref SET no_ai_usage = TRUE WHERE tenant_id = $1 AND id = $2`,
      [tenantId, objectRefId]
    )

    const requirement = await client.query<{
      is_current: boolean
      state: string
      policy_status: string
      readiness_status: string
    }>(
      `SELECT is_current, state, policy_status, readiness_status
       FROM public.prepared_object_requirement WHERE id = $1`,
      [requirementId]
    )
    const job = await client.query<{
      status: string
      lease_owner: string | null
      code: string
    }>(
      `SELECT status, lease_owner, error_json->>'code' AS code
       FROM public.prepared_job WHERE id = $1`,
      [preparedJobId]
    )
    const content = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM (
         SELECT id FROM public.prepared_object_metadata WHERE object_ref_id = $1
         UNION ALL SELECT id FROM public.prepared_object_projection WHERE object_ref_id = $1
         UNION ALL SELECT id FROM public.prepared_object_signal WHERE object_ref_id = $1
         UNION ALL SELECT id FROM public.prepared_source_chain WHERE object_ref_id = $1
         UNION ALL SELECT id FROM public.source_text_segment WHERE object_ref_id = $1
         UNION ALL SELECT id FROM public.verified_snippet WHERE object_ref_id = $1
       ) AS prepared_content`,
      [objectRefId]
    )

    expect(requirement.rows).toEqual([
      {
        is_current: false,
        state: 'blocked_policy',
        policy_status: 'blocked_no_ai_usage',
        readiness_status: 'blocked',
      },
    ])
    expect(job.rows).toEqual([{ status: 'cancelled', lease_owner: null, code: 'NO_AI_USAGE' }])
    expect(content.rows).toEqual([{ count: '0' }])
  })

  it('propagates DAM policy synchronously and removes extracted asset text', async () => {
    const assetId = randomUUID()
    const versionId = randomUUID()
    const assetObjectRefId = randomUUID()
    await client.query(
      `INSERT INTO public.assets (
         id, tenant_id, owner_id, original_filename, mime,
         no_ai_usage, current_version, status
       ) VALUES ($1, $2, $3, 'fixture.txt', 'text/plain', FALSE, 1, 'ready')`,
      [assetId, tenantId, randomUUID()]
    )
    await client.query(
      `INSERT INTO public.asset_versions (
         id, asset_id, version_number, storage_bucket, storage_path,
         filename, mime, status, created_by
       ) VALUES ($1, $2, 1, 'assets', $3, 'fixture.txt', 'text/plain', 'ready', $4)`,
      [versionId, assetId, `m4-lifecycle/${versionId}/fixture.txt`, randomUUID()]
    )
    await client.query(
      `INSERT INTO public.asset_text (
         asset_version_id, text_plain, text_source
       ) VALUES ($1, 'sensitive extracted text', 'txt')`,
      [versionId]
    )
    await client.query(
      `INSERT INTO public.object_ref (
         id, tenant_id, object_type, object_id, source_hash
       ) VALUES ($1, $2, 'asset', $3, $4)`,
      [assetObjectRefId, tenantId, assetId, sourceHash]
    )

    await client.query(`UPDATE public.assets SET no_ai_usage = TRUE WHERE id = $1`, [assetId])

    const objectRef = await client.query<{ no_ai_usage: boolean; ai_enrichment_state: string }>(
      `SELECT no_ai_usage, ai_enrichment_state FROM public.object_ref WHERE id = $1`,
      [assetObjectRefId]
    )
    const text = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM public.asset_text WHERE asset_version_id = $1`,
      [versionId]
    )

    expect(objectRef.rows).toEqual([
      { no_ai_usage: true, ai_enrichment_state: 'blocked_by_policy' },
    ])
    expect(text.rows).toEqual([{ count: '0' }])
  })
})
