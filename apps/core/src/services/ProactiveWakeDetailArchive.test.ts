import { describe, expect, it } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { archiveProactiveWakeDetails } from './ProactiveWakeDetailArchive'
import { prepareProactiveWakeDetail, readProactiveWakeDetail } from './ProactiveWakeDetail'
import { pinnedProactiveWakeText } from './ProactiveWakeText'

const tenantId = '11111111-1111-4111-8111-111111111111'
const wakeId = '22222222-2222-4222-8222-222222222222'
const sessionId = '33333333-3333-4333-8333-333333333333'
const now = new Date('2026-11-15T17:00:00Z')
const cutoff = new Date('2026-11-08T17:00:00Z')
const createdAt = new Date('2026-11-01T10:00:00Z')
const calendar = [{ source_ref: 'calendar_event:test', meaningful_state: 'test-state' }]
const payload = {
  trigger: 'heartbeat', message_id: 'original-message', outcome: 'completed',
  proactive_format_version: 1, proactive_instruction_text: 'TEST exact original wake\n  bytes\n',
  chat_notebook: { notes: [{ body: 'TEST legacy notebook', source_ref: 'mail:old' }] },
  delivered_documents: [{ ref: 'document:old' }], source_proofs: [{ ref: 'mail:old' }],
  information: { calendar },
  future_evidence_field: { preserved: true },
}

describe('completed proactive wake detail archival', () => {
  it('atomically stores the complete historical detail before replacing only the payload', async () => {
    const stored = prepareProactiveWakeDetail(payload)
    const restored = { ...stored.payload, ...stored.detail, proactive_instruction_text: stored.wakeText }
    const f = createRecordingKysely(index => {
      if (index === 0) return [{ remaining_inline: '1', envelope_only: '0' }]
      if (index === 1) return [{ id: wakeId, session_id: sessionId, event_payload: payload, created_at: createdAt }]
      if (index === 4) return [{ remaining_inline: '17', envelope_only: '12' }]
      if (index === 5) return [{ payload: restored }]
      return []
    })
    try {
      expect(await archiveProactiveWakeDetails(f.db, tenantId, now))
        .toEqual({ archived: 1, remaining_inline: 17, envelope_only: 12, original_unavailable: 0 })
      const [initial, selection, insert, update, remaining] = f.queries
      expect(initial.sql).toEqual(remaining.sql)
      expect(initial.parameters).toEqual(remaining.parameters)
      expect(selection.sql).toContain('"tenant_id" = $1')
      expect(selection.sql).toContain('"event_type" = $2')
      expect(selection.sql).toContain('"processed_at" < $3')
      expect(selection.sql).toContain("NOT (event_payload ? 'wake_detail_ref')")
      expect(selection.sql).toContain("event_payload ?| array['proactive_instruction_text', 'message_id']")
      expect(selection.sql).toContain('for update skip locked')
      expect(selection.parameters).toEqual([tenantId, 'proactive.wakeup', cutoff, 10])
      expect(selection.sql).not.toContain('"session_id" =') // Previous B sessions are included.
      expect(insert.sql).toContain('insert into "proactive_wake_detail"')
      expect(insert.sql).toContain('"calendar"')
      expect(insert.parameters).toEqual([wakeId, tenantId, stored.detail,
        JSON.stringify(calendar), stored.wakeText, stored.sha256, createdAt])
      expect(update.sql).toContain('update "agent_session_pending_event" set "event_payload" = $1')
      expect(update.parameters).toEqual([stored.payload, tenantId, wakeId])
      expect(update.sql).not.toContain('"processed_at" =')
      expect(remaining.sql).toContain('count(*)')
      expect(remaining.parameters).toEqual([tenantId, 'proactive.wakeup', cutoff])
      const read = await readProactiveWakeDetail(f.db, tenantId, { id: wakeId, event_payload: stored.payload })
      const { wake_detail_ref: _ref, ...original } = read
      expect(original).toEqual(payload)
      expect(pinnedProactiveWakeText(read)).toBe(pinnedProactiveWakeText(payload))
      expect(f.queries[5].sql).toContain('public.read_proactive_wake_detail(')
      expect(f.queries.every(query => !/delete from/i.test(query.sql))).toBe(true)
    } finally { await f.db.destroy() }
  })

  it('keeps pre-pin wakes unversioned and copies only their original bound system-message bytes', async () => {
    const legacy = { trigger: 'heartbeat', message_id: 'original-message',
      proactive_instruction: { unchanged: 'TEST original legacy instruction' },
      legacy_source: { ref: 'mail:old', body: 'TEST source evidence' } }
    const originalText = 'TEST original system message\n  exact bytes\n'
    const stored = prepareProactiveWakeDetail({ ...legacy, proactive_instruction_text: originalText })
    const restored = { ...stored.payload, ...stored.detail, proactive_instruction_text: stored.wakeText }
    const f = createRecordingKysely(index => {
      if (index === 0) return [{ remaining_inline: '1', envelope_only: '0' }]
      if (index === 1) return [{ id: wakeId, session_id: sessionId, event_payload: legacy, created_at: createdAt }]
      if (index === 2) return [{ content: originalText }]
      if (index === 5) return [{ remaining_inline: '0', envelope_only: '0' }]
      if (index === 6) return [{ payload: restored }]
      return []
    })
    try {
      expect(await archiveProactiveWakeDetails(f.db, tenantId, now)).toEqual({ archived: 1, remaining_inline: 0, envelope_only: 0, original_unavailable: 0 })
      const source = f.queries[2]
      expect(source.sql).toContain('"session"."tenant_id" = $1')
      expect(source.sql).toContain('"thread"."tenant_id" = $2')
      expect(source.sql).toContain('"session"."source_entity_id" = "thread"."id"')
      expect(source.sql).toContain('"message"."deleted_at" is null')
      expect(source.parameters).toEqual([tenantId, tenantId, sessionId, 'chat_thread', 'original-message', 'system'])
      expect(f.queries[3].parameters).toContain(originalText)
      expect(f.queries[3].sql).toContain('"calendar"')
      expect(f.queries[3].parameters).toContain('[]')
      const read = await readProactiveWakeDetail(f.db, tenantId, { id: wakeId, event_payload: stored.payload })
      expect(read).toMatchObject(legacy)
      expect(read.proactive_instruction_text).toBe(originalText)
      expect(read).not.toHaveProperty('proactive_format_version')
      expect(pinnedProactiveWakeText(read)).toBe(pinnedProactiveWakeText(legacy))
      expect(pinnedProactiveWakeText(read)).toBeNull()
      expect(read.proactive_instruction).toEqual(legacy.proactive_instruction)
    } finally { await f.db.destroy() }
  })

  it('retains legacy inline data when its original message is missing or denied', async () => {
    const f = createRecordingKysely(index => {
      if (index === 0) return [{ remaining_inline: '1', envelope_only: '0' }]
      if (index === 1) return [{ id: wakeId, session_id: sessionId,
        event_payload: { message_id: 'missing-message', proactive_instruction: { source: 'TEST' } },
        created_at: createdAt }]
      if (index === 3) return [{ remaining_inline: '1', envelope_only: '0' }]
      return []
    })
    try {
      expect(await archiveProactiveWakeDetails(f.db, tenantId, now)).toEqual(
        { archived: 0, remaining_inline: 1, envelope_only: 0, original_unavailable: 1 })
      expect(f.queries).toHaveLength(4)
      expect(f.queries.every(query => query.sql.startsWith('select'))).toBe(true)
    } finally { await f.db.destroy() }
  })

  it('archives a valid wake when another in the batch has no original', async () => {
    const validId = '44444444-4444-4444-8444-444444444444'
    const f = createRecordingKysely(index => {
      if (index === 0) return [{ remaining_inline: '2', envelope_only: '12' }]
      if (index === 1) return [
        { id: wakeId, session_id: sessionId, event_payload: { message_id: 'missing-message' }, created_at: createdAt },
        { id: validId, session_id: sessionId, event_payload: payload, created_at: createdAt },
      ]
      if (index === 5) return [{ remaining_inline: '1', envelope_only: '12' }]
      return []
    })
    try {
      expect(await archiveProactiveWakeDetails(f.db, tenantId, now)).toEqual(
        { archived: 1, remaining_inline: 1, envelope_only: 12, original_unavailable: 1 })
      const inserts = f.queries.filter(query => query.sql.startsWith('insert into "proactive_wake_detail"'))
      const updates = f.queries.filter(query => query.sql.startsWith('update "agent_session_pending_event"'))
      expect(inserts).toHaveLength(1)
      expect(inserts[0].parameters[0]).toBe(validId)
      expect(updates).toHaveLength(1)
      expect(updates[0].parameters).toContain(validId)
    } finally { await f.db.destroy() }
  })

  it('does not rewrite pending, recent, boundary-age or already referenced wakes', async () => {
    // SQL excludes NULL/recent/exactly-seven-day processed_at and every reference before loading a body.
    const f = createRecordingKysely(() => [{ remaining_inline: '0', envelope_only: '19' }])
    try {
      expect(await archiveProactiveWakeDetails(f.db, tenantId, now))
        .toEqual({ archived: 0, remaining_inline: 0, envelope_only: 19, original_unavailable: 0 })
      expect(f.queries).toHaveLength(1)
      expect(f.queries[0].sql).toContain('count(*)')
      expect(f.queries[0].sql).not.toContain('for update')
      expect(f.queries[0].parameters).toEqual([tenantId, 'proactive.wakeup', cutoff])
      expect(f.queries[0].sql).toContain('"processed_at" < $3')
      expect(f.queries[0].parameters[2]).toEqual(cutoff)
      expect(f.queries[0].sql).toContain("NOT (event_payload ? 'wake_detail_ref')")
      expect(f.queries.every(query => query.sql.startsWith('select'))).toBe(true)
    } finally { await f.db.destroy() }
  })

  it('never replaces the inline payload when inserting its detail fails', async () => {
    const f = createRecordingKysely(index => {
      if (index === 0) return [{ remaining_inline: '1', envelope_only: '0' }]
      if (index === 1) return [{ id: wakeId, event_payload: payload, created_at: createdAt }]
      throw new Error('TEST_DETAIL_INSERT_DENIED')
    })
    try {
      await expect(archiveProactiveWakeDetails(f.db, tenantId, now)).rejects.toThrow('TEST_DETAIL_INSERT_DENIED')
      expect(f.queries).toHaveLength(3)
      expect(f.queries.some(query => query.sql.startsWith('update'))).toBe(false)
    } finally { await f.db.destroy() }
  })

  it('rechecks the balance when another worker has already claimed the eligible wake', async () => {
    const f = createRecordingKysely(index => {
      if (index === 0) return [{ remaining_inline: '1', envelope_only: '3' }]
      if (index === 1) return []
      return [{ remaining_inline: '0', envelope_only: '3' }]
    })
    try {
      expect(await archiveProactiveWakeDetails(f.db, tenantId, now))
        .toEqual({ archived: 0, remaining_inline: 0, envelope_only: 3, original_unavailable: 0 })
      expect(f.queries).toHaveLength(3)
      expect(f.queries[1].sql).toContain('for update skip locked')
      expect(f.queries[2].sql).toEqual(f.queries[0].sql)
    } finally { await f.db.destroy() }
  })
})
