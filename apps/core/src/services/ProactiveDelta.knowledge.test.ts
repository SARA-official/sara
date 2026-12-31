import { describe, expect, it, vi } from 'vitest'
import { readCursorStaleError, type ServerReadCheckpoint, type ServerReadPage } from './read-adapters/ReadAdapter'
const mailRef = 'email_message:00000000-0000-4000-8000-000000000013'
const assessmentState = vi.hoisted(() => ({ read: vi.fn(), windowRead: vi.fn() }))
vi.mock('./EmailMessageAssessmentRead', async original => ({ ...await original<typeof import('./EmailMessageAssessmentRead')>(), readCurrentMailAssessments: assessmentState.read }))
vi.mock('./retrieval/EmailRetrievalGatewayService', () => ({ EmailRetrievalGatewayService: class {
  async readMessageEvidenceBacking() { return { revision: 'stable', contentHash: 'mail', sourceScope: 'owner' } }
  async messageDetail() { return { message: { assessment: { important: false } } } }
} }))
const records = ['chat', 'background_run', 'proactive_wake'].map((origin, index) => ({
  ref: `atomic_unit:${index}`, value: `${origin} fact`, label_key: 'chat.source_fact', subject_ref: 'user:owner',
  status: 'active', observed_at: '2026-01-01T00:00:00Z', recorded_at: '2026-01-01T00:00:00Z',
  sources: [{ source_ref: `chat_run:${origin}`, provenance: { source: 'mail', origin, form: 'literal' } }],
}))
const unexpectedWindowRecords = ['dev.rule', 'sara.chat_note'].map((label_key, index) => ({
  ...records[0]!, ref: `atomic_unit:${records.length + index}`, label_key, value: label_key,
}))
vi.mock('./read-adapters/KnowledgeAtomicReadGateway', () => ({ KnowledgeAtomicReadGateway: class {
  async readExactUnitRevisions(scope: object, refs: string[]) {
    const page = await this.read({ ...scope, recentChanges: { unitRefs: refs } })
    return new Map(refs.map(ref => [ref, page.records.some((r: Record<string, unknown>) => r.ref === ref) ? page.revision : null]))
  }
  async read(input: any, page?: ServerReadPage) {
    const result = await assessmentState.windowRead(input, page)
    if (result !== undefined) return result
    return { records: input.recentChanges?.unitRefs ? records.filter(r => input.recentChanges.unitRefs.includes(r.ref)) : records,
      revision: 'stable', changesPage: { has_more: false, cursor: null, excluded_development_count: 12 } }
  }
} }))
vi.mock('./read-adapters/ReadAdapterRegistry', () => ({ createDefaultReadAdapterRegistry: () => ({}), readWorkspaceDomain: vi.fn() }))
vi.mock('../ai-employees/canonical/runtime/readWorkingSummary', () => ({
  readSummaryHash: (value: unknown) => JSON.stringify(value),
  snapshotReadSummarySource: vi.fn(),
  snapshotReadSummarySourceBatch: async (_db: unknown, _scope: unknown, refs: string[]) => new Map(refs.map(ref => [ref, { ref }])),
}))
vi.mock('./TenantAccessService', () => ({ TenantAccessService: class {
  async resolveTenantContextFresh() { return { tenantId: 'tenant', tenantRole: 'user', memberships: [{ tenant_id: 'tenant' }] } }
} }))
import { captureProactiveSourceInformation } from './ProactiveDelta'
describe('Proactive knowledge delta', () => {
  it('delivers current mail assessment with knowledge-only source refs and proof, even when the mail delta is empty', async () => {
    const source = { source_ref: mailRef, provenance: { source: 'mail', origin: 'provider_sync', form: 'literal' } }
    records[0]!.sources.push(source)
    const assessment = { status: 'complete', important: false, urgent: false, needs_decision: false,
      reason: 'Kaltakquise', due_at: null, info_sent: false }
    assessmentState.read.mockResolvedValue(new Map([[mailRef, assessment]]))
    try {
      const result = await captureProactiveSourceInformation({} as never, 'tenant', 'user', {
        thread_id: 'thread', session_id: 'session', delta_started_at: '2026-01-01T00:00:00Z',
        delta_sources: { knowledge: true, mail: false, tasks: false, activity: false },
      } as never, { deltas: [], activity_cursor: { at: '2026-01-01T00:00:00Z', id: 'id' }, capture_anchor: null })
      expect(result.information?.mail).toEqual([])
      expect(result.information?.knowledge[0]?.mail_assessments).toEqual([{ source_ref: mailRef, assessment }])
      expect(result.source_proofs?.some(proof => proof.ref === mailRef)).toBe(true)
    } finally { records[0]!.sources.pop() }
  })
  it('delivers work knowledge and reports the development exclusions without repeating notebook or wake-origin entries', async () => {
    records.push(...unexpectedWindowRecords)
    try {
      const result = await captureProactiveSourceInformation({} as never, 'tenant', 'user', {
        thread_id: 'thread', session_id: 'session', delta_started_at: '2026-01-01T00:00:00Z',
        delta_sources: { knowledge: true, mail: false, tasks: false, activity: false },
      } as never, { deltas: [], activity_cursor: { at: '2026-01-01T00:00:00Z', id: 'id' }, capture_anchor: null })
      expect(result.information?.knowledge.map(item => item.content)).toEqual(['chat fact', 'background_run fact'])
      expect(result.source_pages?.knowledge.cursor).toBeNull()
      expect(result.deltas.find(item => item.source === 'knowledge')).toMatchObject({
        count: 2,
        has_more: false,
        excluded_development_count: 12,
        reason: expect.stringContaining('12 development-knowledge changes are not listed here; read them with workspace_read domain=knowledge category=dev.'),
      })
    } finally { records.splice(-unexpectedWindowRecords.length) }
  })

  it('Captures lifecycle signals and advances the same window without disclosing their values', async () => {
    const from = '2026-01-01T00:00:00.000Z'
    const through = '2026-01-01T02:00:00.000Z'
    const at = '2026-01-01T01:00:00.000000Z'
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    const ref = (n: number) => `atomic_unit:${id(n)}`
    const original = { source_ref: mailRef, source_state: 'available', domain: 'email',
      read_mode: 'detail', record_ref: mailRef }
    const active = { ...records[0]!, ref: ref(4), value: 'Current value', recorded_at: at, sources: [] }
    const more = { ...active, ref: ref(0), value: 'Next page', recorded_at: '2026-01-01T00:30:00.000000Z' }
    const superseded = { ...active, ref: ref(3), lifecycle_notice: true, status: 'superseded',
      value: 'Retired value', superseding_unit_ref: more.ref, successor: { ref: more.ref },
      sources: [{ ...original, subject: 'Retired source title', quote: 'Retired quote' }] }
    const contested = { ...active, ref: ref(2), lifecycle_notice: true, status: 'contradicted',
      value: 'Disputed value', sources: [original, { source_ref: 'email_message:unavailable',
        source_state: 'no_longer_available', domain: 'email', read_mode: 'detail', record_ref: 'email_message:unavailable' }] }
    const hidden = { ...superseded, ref: ref(1), superseding_unit_ref: ref(9), successor: null }
    const firstPage = [active, superseded, contested, hidden]
    const checkpoint = { position: { at, id: id(1) } } as ServerReadCheckpoint
    const resumedPages: Array<ServerReadCheckpoint | undefined> = []
    assessmentState.windowRead.mockImplementation((input, page?: ServerReadPage) => {
      const { unitRefs } = input.recentChanges
      if (unitRefs) return { records: [...firstPage, more].filter(item => unitRefs.includes(item.ref)), revision: 'stable' }
      resumedPages.push(page?.resume)
      return page?.resume
        ? { records: [more], changesPage: { has_more: false, cursor: null } }
        : { records: firstPage, changesPage: { has_more: true, cursor: 'next-page' }, server_checkpoint: checkpoint }
    })
    vi.useFakeTimers()
    vi.setSystemTime(new Date(through))
    try {
      const result = await captureProactiveSourceInformation({} as never, 'tenant', 'user', {
        thread_id: 'thread', session_id: 'session', delta_started_at: from,
        delta_sources: { knowledge: true, mail: false, tasks: false, activity: false },
      } as never, { deltas: [], activity_cursor: { at: from, id: 'id' }, capture_anchor: null })
      const knowledge = result.information!.knowledge
      expect(knowledge.map(item => [item.source_ref, item.change])).toEqual([
        [active.ref, 'recorded'], [superseded.ref, 'superseded'], [contested.ref, 'contested'],
        [hidden.ref, 'withdrawn'], [more.ref, 'recorded'],
      ])
      expect(knowledge[0]?.content).toBe('Current value')
      expect(knowledge[1]).toMatchObject({ content: null, superseding_ref: more.ref,
        source_refs: [superseded.ref, more.ref], original_sources: [{
          source_ref: mailRef, domain: 'email', read_mode: 'detail', record_ref: mailRef,
        }] })
      expect(knowledge[2]).toMatchObject({ content: null, superseding_ref: null, original_sources: [{
        source_ref: mailRef, domain: 'email', read_mode: 'detail', record_ref: mailRef,
      }] })
      expect(knowledge[2]?.original_sources).toHaveLength(1)
      expect(knowledge[3]?.superseding_ref).toBeNull()
      for (const withheld of ['Retired value', 'Retired source title', 'Retired quote', 'Disputed value',
        'email_message:unavailable', ref(9)])
        expect(JSON.stringify(knowledge)).not.toContain(withheld)
      expect(result.source_proofs?.slice(0, 5).map(proof => proof.ref)).toEqual([
        active.ref, superseded.ref, more.ref, contested.ref, hidden.ref,
      ])
      expect(resumedPages).toEqual([undefined, undefined, checkpoint, checkpoint])
      expect(result.source_pages?.knowledge).toEqual({ from, through, cursor: null, open_windows: [] })
      expect(result.deltas.find(item => item.source === 'knowledge')).toMatchObject({
        status: 'complete', count: 5, has_more: false, open_window_count: 0,
      })
    } finally {
      assessmentState.windowRead.mockReset()
      vi.useRealTimers()
    }
  })

  it.each(['revision_changed', 'query_mismatch'] as const)('shortens a refused open checkpoint (%s) and retains unread timestamp ties', async reason => {
    const from = '2026-01-01T00:00:00.000Z'
    const previousThrough = '2026-01-01T01:00:00.000Z'
    const checkpointAt = '2026-01-01T00:30:00.123456Z'
    const freshAt = '2026-01-01T01:30:00.000000Z'
    const currentThrough = '2026-01-01T02:00:00.000Z'
    const unitId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    const unit = (n: number, at: string) => ({
      ...records[0]!, ref: `atomic_unit:${unitId(n)}`, recorded_at: at, value: `fact ${n}`,
    })
    const fresh = unit(10, freshAt)
    const tied = [unit(4, checkpointAt), unit(3, checkpointAt), unit(2, checkpointAt),
      unit(1, '2026-01-01T00:30:00.123455Z')]
    const checkpoint = { position: { at: checkpointAt, id: unitId(3) } } as ServerReadCheckpoint
    const windowReads: Array<{ from: string; to: string; count: number }> = []
    assessmentState.windowRead.mockImplementation((input, page?: ServerReadPage) => {
      const { unitRefs, ...window } = input.recentChanges
      if (unitRefs) return { records: [fresh, ...tied].filter(item => unitRefs.includes(item.ref)) }
      if (page?.resume) throw readCursorStaleError('knowledge_cursor', reason)
      windowReads.push(window)
      return { records: window.from === previousThrough ? [fresh] : tied, changesPage: { has_more: false, cursor: null } }
    })
    vi.useFakeTimers()
    vi.setSystemTime(new Date(currentThrough))
    try {
      const result = await captureProactiveSourceInformation({} as never, 'tenant', 'user', {
        thread_id: 'thread', session_id: 'session', delta_started_at: from,
        delta_sources: { knowledge: true, mail: false, tasks: false, activity: false },
      } as never, {
        deltas: [], activity_cursor: { at: from, id: 'id' }, capture_anchor: null,
        source_pages: { knowledge: { from, through: previousThrough, cursor: 'old-knowledge-page', checkpoint } },
      })
      expect(windowReads).toEqual([
        { from: previousThrough, to: currentThrough, count: 25 }, { from: previousThrough, to: currentThrough, count: 25 },
        { from, to: checkpointAt, count: 25 }, { from, to: checkpointAt, count: 25 },
      ])
      expect(result.information?.knowledge.map(item => item.source_ref)).toEqual([fresh.ref, tied[2]!.ref, tied[3]!.ref])
      expect(result.source_pages?.knowledge).toEqual({ from: previousThrough, through: currentThrough, cursor: null, open_windows: [] })
      expect(result.deltas.find(item => item.source === 'knowledge')).toMatchObject({
        status: 'complete', count: 3, open_window_count: 0, open_windows_oldest_from: null,
      })
    } finally {
      assessmentState.windowRead.mockReset()
      vi.useRealTimers()
    }
  })
})
