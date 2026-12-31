import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { migrationSql, rollbackSql } from './20260714_atomic_unit_au7_governance_v1'

const databaseUrl = process.env.SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL
const rehearsal = databaseUrl ? describe.sequential : describe.skip
const tables = [
  'atomic_unit_au7_governance_decision',
  'atomic_unit_memory_lineage',
  'atomic_unit_relation_candidate',
  'atomic_unit_governed_action',
  'atomic_unit_governed_action_transition',
  'atomic_unit_legacy_retirement_transition',
] as const
const tenantA = randomUUID()
const tenantB = randomUUID()
let pool: pg.Pool | null = null
let client: pg.PoolClient | null = null

rehearsal('AU7 governance persistence migration rehearsal', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 1 })
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(migrationSql)
    await client.query(migrationSql)
    await client.query(
      'INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)',
      [tenantA, `AU7 A ${tenantA}`, tenantB, `AU7 B ${tenantB}`]
    )
    await insertRetirement(tenantA)
    await insertRetirement(tenantB)
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    await pool?.end()
  }, 30_000)

  it('creates all stores with forced RLS and append-only runtime grants', async () => {
    const result = await client!.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
      can_update: boolean
      can_delete: boolean
    }>(
      `
      SELECT relname, relrowsecurity, relforcerowsecurity,
        has_table_privilege('sara_app', oid, 'UPDATE') AS can_update,
        has_table_privilege('sara_app', oid, 'DELETE') AS can_delete
      FROM pg_class WHERE relname = ANY($1::text[]) ORDER BY relname
    `,
      [tables]
    )
    expect(result.rows).toHaveLength(tables.length)
    expect(result.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity)).toBe(true)
    expect(result.rows.every((row) => !row.can_update && !row.can_delete)).toBe(true)
  })

  it('isolates tenants under sara_app and rejects cross-tenant append', async () => {
    await client!.query('SET LOCAL ROLE sara_app')
    await client!.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA])
    const visible = await client!.query<{ tenant_id: string }>(
      'SELECT tenant_id FROM public.atomic_unit_legacy_retirement_transition'
    )
    expect(visible.rows).toEqual([{ tenant_id: tenantA }])

    await client!.query('SAVEPOINT cross_tenant')
    let failure: unknown = null
    try {
      await insertRetirement(tenantB)
    } catch (error) {
      failure = error
    }
    await client!.query('ROLLBACK TO SAVEPOINT cross_tenant')
    expect(failure).toMatchObject({ code: '42501' })
    await client!.query('RESET ROLE')
  })

  it('rejects missing, malformed, and cross-tenant JSON tenant bindings', async () => {
    for (const [name, scope] of [
      ['missing', {}],
      ['malformed', { tenantId: 'not-a-uuid' }],
      ['cross-tenant', scopeJson(tenantB)],
    ] as const) {
      await client!.query(`SAVEPOINT json_${name.replace('-', '_')}`)
      let failure: unknown = null
      try {
        await insertRetirement(tenantA, scope)
      } catch (error) {
        failure = error
      }
      await client!.query(`ROLLBACK TO SAVEPOINT json_${name.replace('-', '_')}`)
      expect(failure, name).toMatchObject({ code: '23514' })
    }
  })

  it('rehearses additive rollback without deleting immutable AU7 history', async () => {
    await client!.query('SAVEPOINT rollback_rehearsal')
    await insertEnabledDecision(tenantA)
    const historyBefore = await client!.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM public.atomic_unit_legacy_retirement_transition'
    )
    await client!.query(rollbackSql)
    const retained = await client!.query<{ present: string | null }>(
      "SELECT to_regclass('public.atomic_unit_governed_action')::text AS present"
    )
    expect(retained.rows[0]?.present).toBe('atomic_unit_governed_action')
    const historyAfter = await client!.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM public.atomic_unit_legacy_retirement_transition'
    )
    expect(historyAfter.rows[0]?.count).toBe(historyBefore.rows[0]?.count)
    const latest = await client!.query<{ stage: string; enabled: boolean }>(
      `SELECT stage, enabled FROM public.atomic_unit_au7_governance_decision
       WHERE tenant_id = $1::uuid ORDER BY decision_sequence DESC LIMIT 1`,
      [tenantA]
    )
    expect(latest.rows[0]).toEqual({ stage: 'disabled', enabled: false })
    await client!.query('ROLLBACK TO SAVEPOINT rollback_rehearsal')
  })
})

async function insertRetirement(
  tenantId: string,
  scope: Readonly<Record<string, unknown>> = scopeJson(tenantId)
): Promise<void> {
  const inventory = Array.from({ length: 7 }, (_, index) => ({ index }))
  await client!.query(
    `
      INSERT INTO public.atomic_unit_legacy_retirement_transition (
        id, tenant_id, scope_hash, revision, operation_id, action, state,
        inventory_hash, inventory_json, scope_json, reason_code, actor_id, retired_at
      ) VALUES (
        $1::uuid, $2::uuid, $3, 1, $4::uuid, 'retire', 'logically_retired',
        $5, $6::jsonb, $7::jsonb, 'ZERO_READER_VERIFIED', 'rehearsal', NOW()
      )
    `,
    [
      randomUUID(),
      tenantId,
      'a'.repeat(64),
      randomUUID(),
      'b'.repeat(64),
      JSON.stringify(inventory),
      JSON.stringify(scope),
    ]
  )
}

function scopeJson(tenantId: string) {
  return {
    tenantId,
    consumerId: 'rehearsal',
    objectFamily: 'contact',
    profileId: 'default',
    labelKey: 'contact.role',
    sourceClass: 'canonical_source',
    capabilityId: 'atomic-units.legacy-retirement',
    capabilityVersion: '1.0.0',
  }
}

async function insertEnabledDecision(tenantId: string): Promise<void> {
  await client!.query(
    `INSERT INTO public.atomic_unit_au7_governance_decision (
       tenant_id, consumer_id, object_family, profile_id, label_key, source_class,
       capability_id, capability_version, stage, enabled, decision_revision,
       evidence_hash, allowed_operations, decided_by
     ) VALUES ($1::uuid, 'rehearsal', 'contact', 'default', 'contact.role',
       'canonical_source', 'atomic-units.legacy-retirement', '1.0.0', 'default', TRUE,
       $2, $3, ARRAY['logical_retirement']::text[], 'operator')`,
    [tenantId, `enabled-${randomUUID()}`, 'c'.repeat(64)]
  )
}
