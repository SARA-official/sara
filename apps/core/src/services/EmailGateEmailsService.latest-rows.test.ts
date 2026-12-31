import { describe, expect, it } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { getLatestRowsForEmails } from './EmailGateEmailsService'

describe('latest email lane rows across statement-sized batches', () => {
  it('reads every ID with the tenant fence and preserves latest-row selection and global order', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const ids = Array.from({ length: 2000 }, (_, i) =>
      `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    const { db, queries } = createRecordingKysely(index =>
      ids.slice(index * 999, (index + 1) * 999).reverse().flatMap(email_id => {
        const ordinal = ids.indexOf(email_id)
        return [2, 1].map(version => ({
          email_id, version,
          processed_at: new Date((ordinal * 2 + version) * 1000),
          created_at: new Date((ordinal * 2 + version) * 1000),
        }))
      }))

    const rows = await getLatestRowsForEmails(db, 'email_qualification', tenantId, [...ids, ids[0]!])

    expect(rows.map(row => row.email_id)).toEqual([...ids].reverse())
    expect(rows.every(row => row.version === 2)).toBe(true)
    expect(queries.map(query => query.parameters.length)).toEqual([1000, 1000, 3])
    expect(queries.every(query => query.parameters[0] === tenantId &&
      query.sql.includes('where "tenant_id" = $1 and "email_id" in'))).toBe(true)
    expect(queries.flatMap(query => query.parameters.slice(1))).toEqual(ids)
  })

  it('keeps NULL processed times first and uses created time as the tie breaker across batches', async () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `email-${i}`)
    const at = (second: number) => new Date(second * 1000)
    const { db } = createRecordingKysely(index => index === 0
      ? [{ email_id: ids[0], processed_at: null, created_at: at(1) },
        { email_id: ids[1], processed_at: at(3), created_at: at(4) }]
      : [{ email_id: ids[999], processed_at: null, created_at: at(2) }])
    const rows = await getLatestRowsForEmails(db, 'email_semantic', 'tenant-1', ids)
    expect(rows.map(row => row.email_id)).toEqual([ids[999], ids[0], ids[1]])
  })
})
