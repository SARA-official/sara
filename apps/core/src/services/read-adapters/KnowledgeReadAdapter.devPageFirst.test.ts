import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { KnowledgeReadAdapter, type KnowledgeWorkspaceReadInput } from './KnowledgeReadAdapter'
import { encodeReadOffsetCursor } from './ReadAdapter'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '10000000-0000-4000-8000-000000000001'
const originalJwt = process.env.JWT_SECRET
beforeAll(() => { process.env.JWT_SECRET = 'synthetic-development-page-first-adapter-test-32' })
afterAll(() => { if (originalJwt === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = originalJwt })

const refs = Array.from({ length: 5 }, (_, index) => `atomic_unit:70000000-0000-4000-8000-${String(index).padStart(12, '0')}`)
const basis = {
  orderedRefs: refs, total: refs.length, examined: 12, omitted: 7,
  textFilter: {
    text: 'Harness', directMatchCount: 5, linkedEvidenceCount: 0, contestedContextCount: 0,
    excludedCount: 7, unassessedCount: 0,
    preTextAdmissionFailuresByReason: {
      incomplete_assertion: 0, unavailable_required_reference: 0, source_policy_or_lineage: 0, incomplete_conflict: 0,
    },
  },
  query: 'Harness', sourceState: { served: 'active' as const, inactive_matching: 0, inactive_total: 0 },
  heads: refs.map(ref => [ref, null, null, null] as [string, string | null, number | null, string | null]),
  admissionFailures: { incomplete_assertion: 0, unavailable_required_reference: 0,
    source_policy_or_lineage: 0, incomplete_conflict: 0 },
  rejectedRefs: [],
}
const records = refs.map(ref => ({ ref, section: 'environment', unit_type: 'fact', label_key: 'dev.finding',
  subject_ref: 'dev_file:apps/core/src/example.ts', value: { type: 'string', value: 'Harness' },
  qualifiers: { fields: { kind: 'finding' } }, sources: [], observed_at: '2026-01-01T00:00:00.000Z',
  status: 'active', lifecycle_state: 'active', source_state: 'active' }))

function adapter(options: { pages?: boolean; revision?: string } = {}) {
  const calls: Array<{ offset: number; size: number }> = []
  let oldPathCalls = 0
  let revision = options.revision ?? 'atomic-development-literal-page-v1:page-revision-1'
  const atomic = {
    readDevelopmentLiteralPage: async (_input: unknown, offset: number, size: number) => {
      calls.push({ offset, size })
      if (options.pages === false) return null
      return {
        basis, revision, offset, size,
        records: records.slice(offset, offset + size), total: basis.total,
        nextOffset: offset + size < basis.total ? offset + size : null,
        remaining: Math.max(0, basis.total - offset - size), rejected: [],
        ranking: { semanticAvailable: false, indexedCount: 0, eligibleCount: basis.total, limitations: ['literal filter'] },
      }
    },
    read: async () => {
      oldPathCalls++
      return { records, revision: 'atomic-text-read-v1', examinedCount: 0, omittedCount: 0,
        sourceState: basis.sourceState,
        participation: { considered: 0, without_units: 0, unresolved: 0 } }
    },
  }
  return { adapter: new KnowledgeReadAdapter({} as never, {} as never, { atomic: atomic as never }), calls,
    oldPathCalls: () => oldPathCalls, setRevision: (next: string) => { revision = next } }
}

const request: KnowledgeWorkspaceReadInput = { domain: 'knowledge', tenantId: TENANT, userId: USER,
  answerContract: 'list', readMode: 'search', category: 'dev', question: 'Harness', requestedCount: 2 }

describe('KnowledgeReadAdapter Development literal page-first', () => {
  it('serves the page window and total from the basis and continues with the signed cursor', async () => {
    const { adapter: subject, calls, oldPathCalls } = adapter()
    const first = await subject.read(request)
    expect(first.records.map(record => record.ref)).toEqual(refs.slice(0, 2))
    expect(first.meta.coverage.total_count).toBe(basis.total)
    expect(first.meta.coverage.has_more).toBe(true)
    expect(first.meta.limitations.join(' ')).toContain(`of ${basis.total}`)
    expect(first.meta.continuation.token).toBeTruthy()
    expect(calls).toEqual([{ offset: 0, size: 2 }])
    expect(oldPathCalls()).toBe(0)

    const second = await subject.read({ ...request, cursor: first.meta.continuation.token! })
    expect(second.records.map(record => record.ref)).toEqual(refs.slice(2, 4))
    expect(second.meta.coverage.total_count).toBe(basis.total)
    expect(calls).toEqual([{ offset: 0, size: 2 }, { offset: 2, size: 2 }])
    expect(oldPathCalls()).toBe(0)
  })

  it('keeps the old path when the literal page route declines', async () => {
    const { adapter: subject, oldPathCalls } = adapter({ pages: false })
    const page = await subject.read(request)
    expect(page.records.map(record => record.ref)).toEqual(refs.slice(0, 2))
    expect(oldPathCalls()).toBe(1)
  })

  it('does not attempt page-first for a sentence/meaning question', async () => {
    const { adapter: subject, calls, oldPathCalls } = adapter()
    const page = await subject.read({ ...request,
      question: 'Welche Entscheidung traf das Team beim Harness fuer die Wissensbasis?' })
    expect(page.records.map(record => record.ref)).toEqual(refs.slice(0, 2))
    expect(calls).toEqual([])
    expect(oldPathCalls()).toBe(1)
  })

  it('serves the advertised full-record detail cursor through the same basis revision', async () => {
    const { adapter: subject, calls } = adapter()
    const first = await subject.read(request)
    const table = (first.meta as unknown as { atomic_window?: { full_record_cursor_prefix?: string } }).atomic_window
    const suffix = (first.records[0] as Record<string, unknown>).full_record_cursor_suffix
    expect(table?.full_record_cursor_prefix).toBeTruthy()
    expect(typeof suffix).toBe('string')
    const detail = await subject.read({ ...request, cursor: table!.full_record_cursor_prefix! + String(suffix) })
    expect(detail.records.map(record => record.ref)).toEqual([refs[0]])
    expect(calls).toEqual([{ offset: 0, size: 2 }, { offset: 0, size: 1 }])
  })

  it('accepts a legacy full-record detail cursor from the pre-page-first revision', async () => {
    const { adapter: subject, oldPathCalls } = adapter()
    const first = await subject.read(request)
    const table = (first.meta as unknown as { atomic_window?: { full_record_cursor_prefix?: string } }).atomic_window
    const suffix = (first.records[0] as Record<string, unknown>).full_record_cursor_suffix
    const token = table!.full_record_cursor_prefix! + String(suffix)
    const body = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as {
      b: string; p: { o: number; c: number }
    }
    const legacy = encodeReadOffsetCursor({
      scope: { tenantId: TENANT, actorId: USER }, adapter: 'knowledge', shape: 'knowledge.atomic_record',
      binding: body.b, revision: 'atomic-text-read-v1',
      position: { offset: body.p.o, character: body.p.c },
    })
    const detail = await subject.read({ ...request, cursor: legacy })
    expect(detail.records.map(record => record.ref)).toEqual([refs[0]])
    expect(oldPathCalls()).toBe(1)
  })

  it('names the byte contract as the cut reason when no count was requested and pages every match', async () => {
    const largeRefs = Array.from({ length: 4 }, (_, index) => `atomic_unit:72000000-0000-4000-8000-${String(index).padStart(12, '0')}`)
    const largeRecords = largeRefs.map(ref => ({ ref, section: 'environment', unit_type: 'fact', label_key: 'dev.finding',
      subject_ref: 'dev_file:apps/core/src/example.ts', value: { type: 'string', value: 'Harness ' + 'x'.repeat(35000) },
      qualifiers: { fields: { kind: 'finding' } }, sources: [], observed_at: '2026-01-01T00:00:00.000Z',
      status: 'active', lifecycle_state: 'active', source_state: 'active' }))
    const largeBasis = { ...basis, orderedRefs: largeRefs, total: largeRefs.length,
      textFilter: { ...basis.textFilter, directMatchCount: largeRefs.length } }
    const atomic = {
      readDevelopmentLiteralPage: async (_input: unknown, offset: number, size: number) => ({
        basis: largeBasis, revision: 'atomic-development-literal-page-v1:large', offset, size,
        records: largeRecords.slice(offset, offset + size), total: largeBasis.total,
        nextOffset: offset + size < largeBasis.total ? offset + size : null,
        remaining: Math.max(0, largeBasis.total - offset - size), rejected: [],
      }),
      read: async () => { throw new Error('The literal page route must serve the complete literal match set') },
    }
    const subject = new KnowledgeReadAdapter({} as never, {} as never, { atomic: atomic as never })
    const { requestedCount: _omitCount, ...unbounded } = request
    const first = await subject.read(unbounded)
    expect(first.records.length).toBeLessThan(largeRecords.length)
    expect(first.meta.limitations.join(' ')).toContain('65536-byte workspace_read result contract')
    expect(first.meta.limitations.join(' ')).toContain('no count was requested')
    expect(first.meta.coverage.has_more).toBe(true)
    const seen = new Set(first.records.map(record => String(record.ref)))
    let cursor = first.meta.continuation.token ?? ''
    while (cursor) {
      const next = await subject.read({ ...unbounded, cursor })
      for (const record of next.records) seen.add(String(record.ref))
      cursor = next.meta.continuation.token ?? ''
    }
    expect([...seen].sort()).toEqual([...largeRefs].sort())
  })

  it('marks summary and full-record detail cursors stale after a detail-only revision change', async () => {
    const { adapter: subject, setRevision } = adapter()
    const first = await subject.read(request)
    const summary = first.meta.continuation.token!
    const table = (first.meta as unknown as { atomic_window?: { full_record_cursor_prefix?: string } }).atomic_window
    const suffix = (first.records[0] as Record<string, unknown>).full_record_cursor_suffix
    const detailToken = table!.full_record_cursor_prefix! + String(suffix)
    setRevision('atomic-development-literal-page-v1:page-revision-2')
    await expect(subject.read({ ...request, cursor: summary })).rejects.toThrow(/different read|page itself changed/u)
    await expect(subject.read({ ...request, cursor: detailToken })).rejects.toThrow(/different read|page itself changed/u)
    const fresh = await subject.read(request)
    expect(fresh.records.map(record => record.ref)).toEqual(refs.slice(0, 2))
  })
})
