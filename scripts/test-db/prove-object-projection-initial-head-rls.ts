// pnpm test-db run --mode schema-v1 --timeout 900 -- pnpm exec tsx scripts/test-db/prove-object-projection-initial-head-rls.ts
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../validation/integration-database'

async function main() {
  const environment = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const target = assertSafeIntegrationDatabase(environment)
  await verifyIntegrationDatabaseIdentity(target, environment)
  const client = new pg.Client({ connectionString: target.url })
  await client.connect()
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const otherTenantId = '22222222-2222-4222-8222-222222222222'
  const objectRefId = randomUUID()
  const projectionId = randomUUID()
  const operationId = randomUUID()
  const decisionId = randomUUID()
  const headHash = randomBytes(32)
  const migration = readFileSync(
    'database/migrations/V20261027132500__object_projection_initial_head_rls.sql', 'utf8'
  )
  const commitSql = `SELECT * FROM public.object_projection_commit_head_v1(
    $1::uuid, '00000000-0000-0000-0000-000000000000'::uuid, $2::uuid,
    'wiki', 'de', $3::bytea, $4::uuid, $5::uuid, $6::uuid, '1', '1', 0)`
  const commit = () => client.query(commitSql,
    [tenantId, objectRefId, headHash, projectionId, operationId, decisionId])
  async function denied(work: () => Promise<unknown>, message: RegExp) {
    await client.query('SAVEPOINT denied_attempt')
    try {
      await assert.rejects(work, (error: unknown) =>
        error instanceof Error && 'code' in error && error.code === '42501'
          && message.test(error.message))
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT denied_attempt')
      await client.query('RELEASE SAVEPOINT denied_attempt')
    }
  }
  try {
    await client.query('BEGIN')
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId])
    const role = await client.query(`SELECT rolbypassrls, rolsuper FROM pg_roles
      WHERE rolname = 'sara_migration_admin'`)
    assert.deepEqual(role.rows, [{ rolbypassrls: false, rolsuper: false }])
    await client.query(`INSERT INTO public.object_ref
      (id, tenant_id, object_type, object_id, source_kind, source_hash)
      VALUES ($1, $2, 'contact', $3, 'user_created', $4)`,
    [objectRefId, tenantId, randomUUID(), randomBytes(32).toString('hex')])
    await client.query(`INSERT INTO public.object_projection (
      id, tenant_id, object_ref_id, projection_type, record_type, language, content_schema,
      content_json, projection_identity_hash, unit_set_hash, coverage_hash, source_set_hash,
      evidence_set_hash, coverage_json, omissions_json, contradictions_json, staleness_json,
      source_lineage_json, selection_revision, label_registry_version, renderer_version,
      sensitivity, generation_operation_id, writer_decision_id, writer_decision_revision
    ) VALUES ($1,$2,$3,'wiki','contact_wiki','de','object-wiki-v1','{}',
      $4,$4,$4,$4,$4,'{}','{}','[]','{}','[]','1','1','1','internal',$5,$6,'1')`,
    [projectionId, tenantId, objectRefId, randomBytes(32), randomUUID(), decisionId])

    // Reproduce the reported error on the canonical function, then apply the exact migration
    // as its normal owner. All emulation, fixtures and DDL roll back at the end.
    await client.query('SET LOCAL ROLE sara_migration_admin')
    await client.query('DROP POLICY semantic_payload_owner_projection_head_insert ON public.object_projection_head')
    await client.query('RESET ROLE')
    await client.query('SET LOCAL ROLE sara_app')
    await denied(commit, /row-level security policy for table "object_projection_head"/)
    await client.query('RESET ROLE')
    await client.query('SET LOCAL ROLE sara_migration_admin')
    await client.query(migration)
    await client.query('RESET ROLE')

    await client.query('SET LOCAL ROLE sara_app')
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [otherTenantId])
    await denied(commit, /Active tenant context/)
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId])
    await client.query('RESET ROLE')
    await client.query('UPDATE public.object_ref SET no_ai_usage = true WHERE id = $1', [objectRefId])
    await client.query('SET LOCAL ROLE sara_app')
    await denied(commit, /Projection subject is not visible/)
    await client.query('RESET ROLE')
    await client.query('UPDATE public.object_ref SET no_ai_usage = false, deleted_at = now() WHERE id = $1', [objectRefId])
    await client.query('SET LOCAL ROLE sara_app')
    await denied(commit, /Projection subject is not visible/)
    await client.query('RESET ROLE')
    await client.query('UPDATE public.object_ref SET deleted_at = NULL WHERE id = $1', [objectRefId])
    await client.query('SET LOCAL ROLE sara_app')
    assert.deepEqual((await commit()).rows,
      [{ commit_status: 'committed', resulting_head_version: '1' }])
    assert.deepEqual((await commit()).rows,
      [{ commit_status: 'exact_retry', resulting_head_version: '1' }])
    const rows = await client.query(`SELECT current_projection_id, head_version::text
      FROM public.object_projection_head WHERE object_ref_id = $1`, [objectRefId])
    assert.deepEqual(rows.rows, [{ current_projection_id: projectionId, head_version: '1' }])
    console.log('PASS initial head RLS: original failure, migration, cross-tenant/no-AI/deleted denial, initial commit and exact retry')
  } finally {
    await client.query('ROLLBACK').catch(() => undefined)
    await client.end()
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
