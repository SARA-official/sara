import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Buffer } from 'node:buffer'
import { createRecordingKysely } from '../tests/recording-kysely'
import { projectEmailSpeakerView } from './EmailMessageSpeakerView'
import { segmentEmail } from './EmailThreadSegmenter'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import {
  EmailSpeakerViewBackfillService,
  estimateEmailSpeakerPersistencePayload,
} from './EmailSpeakerViewBackfillService'

const ports = vi.hoisted(() => ({
  originals: vi.fn(),
  project: vi.fn(),
  read: vi.fn(),
  persist: vi.fn(),
}))
vi.mock('./EmailMessageSpeakerViewService', async (original) => ({
  ...(await original<typeof import('./EmailMessageSpeakerViewService')>()),
  EmailMessageSpeakerViewService: class {
    loadOriginalsBatch = ports.originals
    project = ports.project
    readCurrent = ports.read
    persistCurrentSource = ports.persist
  },
}))
const scope = {
  tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  sourceAccountId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
}
const ids = [1, 2, 3].map((index) => `dddddddd-dddd-4ddd-8ddd-${String(index).padStart(12, '0')}`)
const rows = ids.map((id) => ({
  id,
  source_provider: 'imap',
  source_object_id: id,
  thread_id: null,
  body_html: '<p>HTML first: vollständige Antwort 😀.</p>',
  body_text: 'WRONG PLAIN FALLBACK',
  from_email_norm: 'ben@reply.invalid',
  from_name: 'Ben',
  sent_at: new Date('2026-11-03T08:00:00Z'),
  received_at: null,
  ingested_at: new Date('2026-11-03T08:00:00Z'),
  in_reply_to: null,
  references: [],
  speaker_source_hash: '1'.repeat(64),
}))
function fixture() {
  const saved = new Map<string, any>()
  const recording = createRecordingKysely((index) => {
    const query = recording.queries[index]
    if (!query.sql.includes('from "email_message" as "message"')) return []
    const after = query.parameters.find(
      (value) => typeof value === 'string' && ids.includes(value)
    ) as string | undefined
    return rows.filter((row) => !after || row.id > after).slice(0, Number(query.parameters.at(-1)))
  })
  ports.read.mockImplementation(async ({ emailId }) => saved.get(emailId) ?? null)
  ports.persist.mockImplementation(async ({ emailId, sourceHash, view }) => {
    const current = {
      ...view,
      id: `stable-view-${emailId}`,
      email_message_id: emailId,
      source_hash: sourceHash,
    }
    saved.set(emailId, current)
    return { id: current.id, view_hash: current.view_hash }
  })
  return { ...recording, saved, service: new EmailSpeakerViewBackfillService(recording.db) }
}
beforeEach(() => {
  vi.resetAllMocks()
  ports.originals.mockImplementation(async (_scope, targets: unknown[]) => ({
    addressRoles: new Map(),
    originalsByTarget: targets.map(() => []),
  }))
  ports.project.mockImplementation(async (_tenant, segmented, addressRoles) =>
    projectEmailSpeakerView(segmented, { addressRoles })
  )
})

describe('speaker view batch backfill', () => {
  it('measures in a read-only transaction without speaker tables, retaining scope and HTML-first source authority', async () => {
    const { service, queries, db } = fixture()
    const result = await runWithDatabaseTenantContext(scope, () => service.measureBatch(scope))
    expect(result).toMatchObject({
      mode: 'measure',
      status: 'complete',
      completed_sources: 3,
      next_cursor: ids[2],
      has_more: false,
      writes_performed: 0,
      timings_ms: { parser_samples: 3 },
    })
    expect(result.timings_ms.parser_p95).toBeGreaterThanOrEqual(0)
    expect(result.persistence_estimate.physical_toast_index_bytes).toBeNull()
    expect(ports.read).not.toHaveBeenCalled()
    expect(ports.persist).not.toHaveBeenCalled()
    expect(
      ports.project.mock.calls
        .flatMap((call) => call[1].segments)
        .map((segment) => segment.text)
        .join('')
    ).toContain('HTML first:')
    expect(
      ports.project.mock.calls
        .flatMap((call) => call[1].segments)
        .map((segment) => segment.text)
        .join('')
    ).not.toContain('WRONG PLAIN')
    expect(ports.originals).toHaveBeenCalledOnce()
    expect(ports.originals).toHaveBeenCalledWith(scope, expect.arrayContaining(
      ids.map(id => expect.objectContaining({ sourceObjectId: id }))
    ))
    const selected = queries.find((query) =>
      query.sql.includes('from "email_message" as "message"')
    )!
    expect(selected.parameters).toEqual(expect.arrayContaining(Object.values(scope)))
    expect(selected.parameters.at(-1)).toBe(501)
    expect(selected.sql).toContain('"message"."tenant_id" =')
    expect(selected.sql).toContain('"message"."user_id" =')
    expect(selected.sql).toContain('"message"."source_account_id" =')
    expect(selected.sql).toContain('blocked_thread.no_ai_usage')
    expect(selected.sql).toContain('deleted_mailbox.deleted_at IS NOT NULL')
    expect(
      queries.some((query) => /email_message_speaker_view|email_message_segment/.test(query.sql))
    ).toBe(false)
    const prior = queries.length
    await expect(
      runWithDatabaseTenantContext(
        { tenantId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', userId: scope.userId },
        () => service.measureBatch(scope)
      )
    ).rejects.toThrow('EMAIL_SPEAKER_BACKFILL_SCOPE_DENIED')
    expect(queries).toHaveLength(prior)
    await db.destroy()
  })

  it('loads one full page and one final partial page, passing each writer its own originals', async () => {
    const { service, db } = fixture()
    const originalId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    ports.originals.mockImplementation(async (_scope, targets: { sourceObjectId: string }[]) => ({
      addressRoles: new Map(),
      originalsByTarget: targets.map(target => target.sourceObjectId === ids[1] ? [{
        id: originalId, author: { email: 'previous@reply.invalid', name: null },
        sentAt: null, bodyText: 'Previous message', bodyHtml: null,
      }] : []),
    }))
    const first = await service.applyBatch(scope, { batchSize: 2 })
    expect(first).toMatchObject({ completed_sources: 2, next_cursor: ids[1], has_more: true })
    const last = await service.applyBatch(scope, { batchSize: 2, after: first.next_cursor })
    expect(last).toMatchObject({ completed_sources: 1, next_cursor: ids[2], has_more: false })
    expect(ports.originals.mock.calls.map(([, targets]) =>
      targets.map((target: { sourceObjectId: string }) => target.sourceObjectId)
    )).toEqual([ids.slice(0, 2), ids.slice(2)])
    expect(ports.persist.mock.calls.map(([input]) => [input.emailId, input.originalIds])).toEqual([
      [ids[0], []], [ids[1], [originalId]], [ids[2], []],
    ])
    await db.destroy()
  })

  it('stops at a rejected source snapshot, resumes without loss, and reuses complete generations without altering source fields', async () => {
    const before = JSON.stringify(rows)
    const { service, saved, db } = fixture()
    const persist = ports.persist.getMockImplementation()!
    let rejected = false
    ports.persist.mockImplementation(async (input) => {
      if (input.emailId === ids[1] && !rejected) {
        rejected = true
        return null
      }
      return persist(input)
    })
    const first = await service.applyBatch(scope, { batchSize: 2 })
    expect(first).toMatchObject({
      status: 'blocked',
      completed_sources: 1,
      persisted_sources: 1,
      next_cursor: ids[0],
      has_more: true,
      blocking_code: 'EMAIL_SPEAKER_BACKFILL_SOURCE_CHANGED',
    })
    const resumed = await service.applyBatch(scope, { after: first.next_cursor, batchSize: 2 })
    expect(resumed).toMatchObject({
      status: 'complete',
      completed_sources: 2,
      persisted_sources: 2,
      has_more: false,
      next_cursor: ids[2],
    })
    expect(saved.size).toBe(3)
    const stableIds = [...saved].map(([id, view]) => [id, view.id])
    const repeated = await service.applyBatch(scope)
    expect(repeated).toMatchObject({
      persisted_sources: 0,
      unchanged_sources: 3,
      completed_sources: 3,
    })
    expect([...saved].map(([id, view]) => [id, view.id])).toEqual(stableIds)
    expect(JSON.stringify(rows)).toBe(before)
    await db.destroy()
  })

  it('returns only the last complete source cursor when interrupted during an atomic source write', async () => {
    const { service, db } = fixture()
    const controller = new AbortController()
    const persist = ports.persist.getMockImplementation()!
    ports.persist.mockImplementation(async (input) => {
      const saved = await persist(input)
      controller.abort()
      return saved
    })
    const result = await service.applyBatch(scope, { signal: controller.signal })
    expect(result).toMatchObject({
      status: 'blocked',
      completed_sources: 1,
      persisted_sources: 1,
      next_cursor: ids[0],
      has_more: true,
      blocking_code: 'EMAIL_SPEAKER_BACKFILL_INTERRUPTED',
    })
    expect(ports.persist).toHaveBeenCalledOnce()
    await db.destroy()
  })

  it('estimates persisted child rows without charging a second copy of their visible text', () => {
    const view = projectEmailSpeakerView(
      segmentEmail({
        bodyText: 'x'.repeat(10000),
        from: { email: 'ben@reply.invalid', name: 'Ben' },
      }),
      { addressRoles: new Map() }
    )
    const estimate = estimateEmailSpeakerPersistencePayload(scope, ids[0], '1'.repeat(64), view)
    expect(estimate).toMatchObject({ parentRows: 1, segmentRows: view.segments.length })
    expect(estimate.bytes).toBeGreaterThan(Buffer.byteLength(view.view_text))
    expect(estimate.bytes).toBeLessThan(Buffer.byteLength(JSON.stringify(view)))
  })
})
