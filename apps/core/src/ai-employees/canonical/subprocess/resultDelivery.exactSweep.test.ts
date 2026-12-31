import { randomUUID } from 'node:crypto'

import type { Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../../../config/database'
import { processDueSubprocessResultDeliveries } from './resultDelivery'

describe('exact subprocess result delivery', () => {
  it('scans only the child result within its tenant, without widening the normal sweep', async () => {
    const tenantId = randomUUID()
    const resultId = randomUUID()
    const where = vi.fn()
    const query: Record<string, unknown> = { execute: vi.fn(async () => []) }
    query.select = vi.fn(() => query)
    query.where = where.mockImplementation(() => query)
    query.orderBy = vi.fn(() => query)
    query.limit = vi.fn(() => query)
    const db = { selectFrom: vi.fn(() => query) } as unknown as Kysely<Database>

    const outcome = await processDueSubprocessResultDeliveries(db, {
      tenantId,
      resultId,
      limit: 1,
      now: new Date('2026-09-30T12:00:00.000Z'),
    })

    expect(outcome).toMatchObject({ scanned: 0, delivered: 0, errors: 0 })
    expect(db.selectFrom).toHaveBeenCalledWith('agent_subprocess_result')
    expect(where).toHaveBeenCalledWith('tenant_id', '=', tenantId)
    expect(where).toHaveBeenCalledWith('id', '=', resultId)
  })
})
