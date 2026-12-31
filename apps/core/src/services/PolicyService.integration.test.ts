import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'

import type { Database } from '../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'
import { PolicyService } from './PolicyService'

describe('PolicyService JSONB create contract', () => {
  let db: Kysely<Database>
  let tenantId: string

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    await ensureTenant(db, tenantId)
  })

  afterEach(async () => {
    await db.deleteFrom('ai_policy').where('tenant_id', '=', tenantId).execute()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('persists the product-route tool array and JSON objects without PostgreSQL array encoding', async () => {
    const service = new PolicyService(db)
    const created = await service.create({
      tenant_id: tenantId,
      name: 'L05 exact tool policy',
      description: 'Isolated integration proof',
      allowed_tools: ['task_delegate_employee'],
      data_scope: { projects: [], companies: [], contacts: [] },
      approval_rules: { task_delegate_employee: ['owner'] },
      rate_limits: { task_delegate_employee: 1 },
    })

    const stored = await db
      .selectFrom('ai_policy')
      .select(['allowed_tools', 'data_scope', 'approval_rules', 'rate_limits'])
      .where('id', '=', created.id)
      .executeTakeFirstOrThrow()
    expect(stored.allowed_tools).toEqual(['task_delegate_employee'])
    expect(stored.data_scope).toEqual({ projects: [], companies: [], contacts: [] })
    expect(stored.approval_rules).toEqual({ task_delegate_employee: ['owner'] })
    expect(stored.rate_limits).toEqual({ task_delegate_employee: 1 })
  })
})
