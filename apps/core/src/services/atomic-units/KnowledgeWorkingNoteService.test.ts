import { beforeEach, describe, expect, it, vi } from 'vitest'

import { KnowledgeWorkingNoteService } from './KnowledgeWorkingNoteService'

const { authorize, read } = vi.hoisted(() => ({ authorize: vi.fn(), read: vi.fn() }))
vi.mock('../TenantAccessService', () => ({ TenantAccessService: class {
  resolveTenantContextFresh = authorize
  resolveTenantContextForRead = authorize
} }))
vi.mock('./AtomicUnitProductionRuntime', () => ({
  getAtomicUnitProductionRuntime: () => ({ contextRead: { execute: read } }),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const subjectId = '33333333-3333-4333-8333-333333333333'
function service() {
  const query = { select: () => query, where: () => query,
    executeTakeFirst: async () => ({ id: subjectId, deleted_at: null, no_ai_usage: false }) }
  return new KnowledgeWorkingNoteService({ selectFrom: () => query } as never)
}
function page(id: string, next?: string, contested = false) {
  return { context: { schema: 'sara.atomic-context-result.v2', status: 'success',
    omitted_count: 0, limitations: [], coverage: { limitations: [], continuation_available: Boolean(next) },
    continuation_ref: next, current: { units: [{
      head: { exposure_state: contested ? 'contested' : 'active' },
      assertion: { unit_id: id, observed_at: '2026-10-20T07:00:00Z',
        value: { type: 'structured', schema_id: 'working_note.v1', fields: {
          note: `Hint ${id}`, reason: 'Observed during the run', judgment: 'working_method_only',
        } }, lineage: { run: 'run-1' } },
    }] } } }
}

describe('workspace working-note reads', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authorize.mockResolvedValue({ tenantId, memberships: [{ tenant_id: tenantId, role: 'user' }] })
  })

  it('denies a stale or foreign workspace membership before reading values', async () => {
    authorize.mockResolvedValue({ tenantId, memberships: [] })
    await expect(service().readCurrent({ tenantId, userId })).rejects.toMatchObject({
      code: 'WORKING_NOTE_WORKSPACE_ACCESS_DENIED', statusCode: 403,
    })
    expect(read).not.toHaveBeenCalled()
  })

  it('loads all AU4 pages with authenticated scope and retains reason and run lineage', async () => {
    read.mockResolvedValueOnce(page('a', 'cursor-a')).mockResolvedValueOnce(page('b'))
    const result = await service().readCurrent({ tenantId, userId })
    expect(result.notes.map(note => note.unit_id)).toEqual(['a', 'b'])
    expect(result.notes[0]).toMatchObject({ reason: 'Observed during the run', lineage: { run: 'run-1' } })
    expect(result.notes[0]).toMatchObject({ kind: 'working_method',
      provenance: { source: 'sara', form: 'inferred', origin: null } })
    expect(result).toMatchObject({ complete: true, may_exclude_sources: false,
      may_change_permissions_or_sending: false, application: 'working_hint_only' })
    expect(read.mock.calls[1][0]).toMatchObject({ tenant_id: tenantId, user_id: userId,
      object_ref_id: subjectId, label_keys: ['sara.working_note'], after: 'cursor-a' })
  })

  it('uses literal coverage for an active workspace working note', async () => {
    read.mockResolvedValueOnce(page('a'))
    const result = await service().readCurrent({ tenantId, userId })
    expect(result.notes).toHaveLength(1)
    expect(result.notes[0]).toMatchObject({ unit_id: 'a', sentence: 'Hint a', reason: 'Observed during the run' })
    expect(result.complete).toBe(true)
    const scope = read.mock.calls[0][1].coverageScope
    expect(scope).toMatchObject({ tenantId, userId })
    await expect(scope.sourceCoverage).resolves.toEqual({ forcePartial: false, stale: false, limitations: [] })
  })

  it('fails visibly rather than silently stopping a repeated continuation', async () => {
    read.mockResolvedValue(page('a', 'cursor-a'))
    await expect(service().readCurrent({ tenantId, userId })).rejects.toMatchObject({
      code: 'WORKING_NOTE_CONTINUATION_UNAVAILABLE', statusCode: 503,
    })
  })

  it('discloses a contested hint instead of applying it or implying complete coverage', async () => {
    read.mockResolvedValueOnce(page('a', undefined, true))
    const result = await service().readCurrent({ tenantId, userId })
    expect(result).toMatchObject({ notes: [], complete: false, omitted_count: 1,
      limitations: ['WORKING_NOTE_CONTESTED:a'] })
  })
})
