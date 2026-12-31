import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { expect, it } from 'vitest'
import { executeReadOnlyDatabaseTransaction } from '../config/database-query-access'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { createTenantContextTestDb } from '../tests/heartbeat/test-fixtures'
import { loadRuntimeConfigurationRevision } from './RuntimeConfigurationRevision'

it('reads the configuration epoch in concurrent worker prewarm contexts for both tenants', async () => {
  const db = createTenantContextTestDb()
  try {
    // Fresh tenant scopes have no writers yet. Each must still see the global counter.
    await Promise.all([randomUUID(), randomUUID()].map(tenantId =>
      runWithDatabaseTenantContext({ tenantId, userId: randomUUID(), tenantRole: 'worker', isPlatformAdmin: false },
        () => executeReadOnlyDatabaseTransaction(db, async trx => {
          const { rows } = await sql<{
            role: string; path: string; tenant: string; allowed: boolean
          }>`SELECT current_user AS role, current_setting('search_path') AS path,
              public.app_current_tenant_id() AS tenant,
              has_table_privilege('public.runtime_configuration_epoch', 'SELECT') AS allowed`.execute(trx)
          expect(rows[0]).toMatchObject({ role: 'sara_app', path: expect.any(String), tenant: tenantId, allowed: true })
          await expect(loadRuntimeConfigurationRevision(trx, tenantId, 'model')).resolves.toMatch(/^\d+:0:/)
        }, 'repeatable read'))
    ))
  } finally {
    await db.destroy()
  }
})
