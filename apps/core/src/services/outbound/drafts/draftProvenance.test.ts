import { describe, expect, it } from 'vitest'
import { createRecordingKysely } from '../../../tests/recording-kysely'
import { readDraftProvenance, snapshotAuthor, snapshotReason } from './draftProvenance'

describe('TEST 8.39 receipt-backed draft provenance', () => {
  it('attributes only durable server creator/operation/revision markers to SARA', () => {
    expect(snapshotAuthor(null)).toBe('unknown')
    expect(snapshotAuthor({ subject: 'TEST human draft' })).toBe('user')
    expect(snapshotAuthor({ sara_created_by: { schema: 'sara.draft-operation.v1' } })).toBe('sara')
    expect(snapshotAuthor({ composer_revision: { schema: 'sara.mail-compose-revision.v1' } })).toBe('sara')
  })
  it('preserves the complete explicit revision reason', () => {
    const reason = 'TEST owner instruction ' + 'x'.repeat(5000)
    expect(snapshotReason({ composer_revision: { reason } })).toBe(reason)
    expect(snapshotReason({ revision_reason: 'TEST source facts' })).toBe('TEST source facts')
    expect(snapshotReason(null)).toBeNull()
  })
  it('separates the latest author from the original creator under tenant/user scope', async () => {
    const actor = { tenantId: '00000000-0000-4000-8000-000000000001', userId: '00000000-0000-4000-8000-000000000002' }
    const id = '00000000-0000-4000-8000-000000000003'
    const f = createRecordingKysely(() => [{ id, version: 3, authored_version: 2, authored_at: new Date('2026-11-11T22:00:00Z'),
      snapshot: { subject: 'TEST human edit' }, creator: { sara_created_by: { schema: 'sara.draft-operation.v1' } } }])
    try {
      const map = await readDraftProvenance(f.db, actor, [id])
      expect(map.get(id)).toMatchObject({ author: 'user', created_by: 'sara', version: 3, authored_version: 2 })
      expect(f.queries[0]!.parameters).toContain(actor.tenantId)
      expect(f.queries[0]!.parameters).toContain(actor.userId)
      expect(f.queries[0]!.sql).toContain("operation IN ('create','patch')")
    } finally { await f.db.destroy() }
  })
})
