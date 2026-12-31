import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationSql } from '../migrations/20260710_memory_firewall_tenant_integrity_v1'

const pool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

let client: pg.PoolClient
const tenantA = randomUUID()
const tenantB = randomUUID()
const objectA = randomUUID()
const objectB = randomUUID()

describe('M11 tenant-integrity migration rehearsal', () => {
  beforeAll(async () => {
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(migrationSql)
    await client.query(
      `INSERT INTO tenant (id, name) VALUES ($1::uuid, 'M11 tenant A'), ($2::uuid, 'M11 tenant B')`,
      [tenantA, tenantB]
    )
    await client.query(
      `INSERT INTO object_ref (
         id, tenant_id, object_type, object_id, source_kind, source_hash,
         source_version, privacy_flags, no_ai_usage, ai_enrichment_state
       ) VALUES
         ($1::uuid, $2::uuid, 'contact', $3::uuid, 'provider_synced', 'hash-a', 1, '{}'::jsonb, false, 'completed'),
         ($4::uuid, $5::uuid, 'contact', $6::uuid, 'provider_synced', 'hash-b', 1, '{}'::jsonb, false, 'completed')`,
      [objectA, tenantA, randomUUID(), objectB, tenantB, randomUUID()]
    )
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    await pool.end()
  }, 30_000)

  it('rejects a cross-tenant relation candidate even for an admin connection', async () => {
    await client.query('SAVEPOINT cross_tenant_relation')
    await expect(
      client.query(
        `INSERT INTO prepared_object_relation_candidate (
           tenant_id, source_object_ref_id, target_object_ref_id, target_object_type,
           target_object_id, relation_type, relation_label, candidate_status,
           candidate_source, evidence, schema_version, resolution_tier, source_hash,
           idempotency_key, policy_state
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'contact', $4::uuid, 'works_for', 'Cross tenant',
           'candidate', 'tool_lookup', $5::jsonb, 'sara.identity-candidate.v1',
           'contextual_link', 'source-hash', $6, 'review_required'
         )`,
        [
          tenantA,
          objectA,
          objectB,
          randomUUID(),
          JSON.stringify({ evidence_refs: [`object_ref:${objectA}`] }),
          randomUUID(),
        ]
      )
    ).rejects.toMatchObject({ code: '23514' })
    await client.query('ROLLBACK TO SAVEPOINT cross_tenant_relation')
  })

  it('rejects cross-tenant JSON evidence and memory source references', async () => {
    await client.query('SAVEPOINT cross_tenant_memory')
    await expect(
      client.query(
        `INSERT INTO prepared_memory_candidate (
           tenant_id, object_ref_id, memory_type, memory_text, candidate_status,
           candidate_source, evidence, schema_version, source_hash, idempotency_key,
           policy_state, contradiction_refs, source_refs
         ) VALUES (
           $1::uuid, $2::uuid, 'fixture', 'Cross tenant memory', 'pending', 'tool_lookup',
           $3::jsonb, 'sara.memory-candidate.v1', 'source-hash', $4,
           'review_required', '[]'::jsonb, $5::jsonb
         )`,
        [
          tenantA,
          objectA,
          JSON.stringify({ evidence_refs: [`object_ref:${objectB}`] }),
          randomUUID(),
          JSON.stringify([`object_ref:${objectB}`]),
        ]
      )
    ).rejects.toMatchObject({ code: '23514' })
    await client.query('ROLLBACK TO SAVEPOINT cross_tenant_memory')
  })
})
