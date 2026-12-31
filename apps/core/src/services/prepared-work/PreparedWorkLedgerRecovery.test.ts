import { describe, expect, it } from 'vitest'

import { createRecordingKysely } from '../../tests/recording-kysely'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'

describe('PreparedWorkLedgerService Demo recovery cutoff', () => {
  it('recovers only jobs with a post-cutoff source or checkpoint window', async () => {
    const cutoff = new Date('2026-09-29T08:20:00Z')
    const { db, queries } = createRecordingKysely(() => [])
    const ledger = new PreparedWorkLedgerService(db)

    await ledger.recoverExpired({
      tenantId: '00000000-0000-4000-8000-000000000001',
      limit: 10,
      sourceCutoffAt: cutoff,
    })

    const query = queries[0]!
    expect(query.sql).toContain('source_ref.created_at >')
    expect(query.sql).toContain('checkpoint.scan_floor_at >=')
    expect(query.parameters.filter((parameter) => parameter === cutoff)).toHaveLength(2)
    expect(query.sql).toContain('job.tenant_id =')
  })
})
