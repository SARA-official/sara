import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { describe, expect, it, vi } from 'vitest'

import { createRecordingKysely } from '../../tests/recording-kysely'
import { withPreparedSourceStatementTimeout } from './PreparedSourceVisibility'

const tenantId = '10000000-0000-4000-8000-000000000001'
const objectRefId = '10000000-0000-4000-8000-000000000003'
const input = { tenantId, objectRefId, check: 'source_current' as const }

describe('1.76-D source checks', () => {
  it('returns a successful read once under the local deadline', async () => {
    const fixture = createRecordingKysely(() => [{ id: objectRefId }])
    const work = vi.fn(
      async (scoped: Kysely<Database>) =>
        (await sql<{ id: string }>`SELECT id FROM visibility_probe`.execute(scoped)).rows[0]
    )
    expect(await withPreparedSourceStatementTimeout(fixture.db, input, work)).toEqual({
      id: objectRefId,
    })
    expect(work).toHaveBeenCalledOnce()
    expect(fixture.queries[0].sql).toBe("SET LOCAL statement_timeout = '5s'")
  })

  it('treats cancellation as unreadable, logs its stable code and never retries the read', async () => {
    const cancelled = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    })
    let reads = 0
    const fixture = createRecordingKysely((index) => {
      if (index === 1) {
        reads += 1
        throw cancelled
      }
      return []
    })
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(
        await withPreparedSourceStatementTimeout(fixture.db, input, (scoped) =>
          sql`SELECT id FROM visibility_probe`.execute(scoped)
        )
      ).toBeNull()
      expect(reads).toBe(1)
      expect(log).toHaveBeenCalledOnce()
      expect(log).toHaveBeenCalledWith('[prepared-work] Source visibility check denied', {
        code: 'PREPARED_SOURCE_VISIBILITY_TIMEOUT',
        database_code: '57014',
        tenant_id: tenantId,
        object_ref_id: objectRefId,
        check: 'source_current',
      })
    } finally {
      log.mockRestore()
    }
  })

  it('preserves non-timeout errors instead of reporting an unavailable source as a successful read', async () => {
    const failure = Object.assign(new Error('source table unavailable'), { code: '42P01' })
    const fixture = createRecordingKysely((index) => {
      if (index === 1) throw failure
      return []
    })
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await expect(
        withPreparedSourceStatementTimeout(fixture.db, input, (scoped) =>
          sql`SELECT id FROM visibility_probe`.execute(scoped)
        )
      ).rejects.toBe(failure)
      expect(log).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
    }
  })
})
