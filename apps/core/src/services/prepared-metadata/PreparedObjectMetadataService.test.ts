import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { upsertObjectRef } from '../../db/repositories/objectRef'

// Compiles the registration upsert without a database and checks the unchanged-value guard.
function compiledUpsert() {
  const compiled: { sql: string }[] = []
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: (event) => { compiled.push({ sql: event.query.sql }) },
  })
  return { db, compiled }
}

describe('registerObjectRef upsert writes only when something changed', () => {
  it('guards the conflict update with IS DISTINCT FROM on every registered column', async () => {
    const { db, compiled } = compiledUpsert()
    await upsertObjectRef(db, {
      tenantId: '00000000-0000-4000-8000-000000000001', objectType: 'task', objectId: '00000000-0000-4000-8000-000000000002',
    } as never, 'h', false)
    const sql = compiled.at(-1)!.sql
    expect(sql).toMatch(/do update set .* where \(/is)
    for (const col of ['workspace_id', 'source_kind', 'source_provider', 'source_external_id', 'source_account_id',
      'owner_user_id', 'creator_user_id', 'active_hat_id', 'source_hash', 'visibility_scope', 'privacy_flags', 'no_ai_usage']) {
      expect(sql).toContain(`object_ref.${col} IS DISTINCT FROM EXCLUDED.${col}`)
    }
    expect(sql).toContain('object_ref.enrichment_error IS NOT NULL')
    expect(sql).toContain("EXCLUDED.no_ai_usage AND object_ref.ai_enrichment_state IS DISTINCT FROM 'blocked_by_policy'")
  })
})
