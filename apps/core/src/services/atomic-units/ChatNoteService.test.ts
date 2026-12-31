import { beforeEach, describe, expect, it, vi } from 'vitest'
const { authorize, read, prepare, retire } = vi.hoisted(() => ({ authorize: vi.fn(), read: vi.fn(), prepare: vi.fn(), retire: vi.fn() }))
vi.mock('../TenantAccessService', () => ({ TenantAccessService: class { resolveTenantContextForRead = authorize } }))
vi.mock('./AtomicUnitProductionRuntime', () => ({ getAtomicUnitProductionRuntime: () => ({ contextRead: { execute: read } }) }))
vi.mock('./KnowledgeRetractionService', () => ({ KnowledgeRetractionService: class { prepare = prepare; retract = retire } }))
import { ChatNoteService } from './ChatNoteService'
import { ObjectWikiItemActionError } from '../semantic-memory/wiki/ObjectWikiItemActionContracts'
import { OperationError } from '../../utils/errors'
const actor = { tenantId: 'tenant', userId: 'owner', threadId: 'thread' }
function service(owner = 'owner', withheld = false, inventory: string[] | Error = ['a']) {
  // Thread deletion passes its transaction to the paged inventory reader.
  return new ChatNoteService({ isTransaction: true, selectFrom: (table: string) => {
    let readable = true
    const q: any = { select: () => q, innerJoin: () => q, distinct: () => q, as: () => q,
      clearOrderBy: () => q, clearLimit: () => q, clearOffset: () => q, orderBy: () => q, limit: () => q,
      where: (column: string, _op: string, value: string) => {
      if (table === 'chat_threads' && column === 'owner_user_id' && value !== owner) readable = false
      return q
    }, execute: async () => {
      if (inventory instanceof Error) throw inventory
      return inventory.map(id => ({ id }))
    }, executeTakeFirst: async () => !readable ? undefined : table === 'chat_threads' ? { id: 'thread' }
      : { id: 'subject', deleted_at: null, no_ai_usage: withheld } }
    return q
  } } as never)
}
function page(id: string, next?: string) {
  return { context: { schema: 'sara.atomic-context-result.v2', status: 'success', omitted_count: 0,
    limitations: [] as string[], coverage: { limitations: [], continuation_available: Boolean(next) }, continuation_ref: next,
    current: { units: [{ assertion: { unit_id: id, observed_at: '2026-11-04T10:00:00Z',
      value: { type: 'string', value: `Notiz ${id}` }, lineage: { source: 'original reply', origin_kind: 'model' },
      label_schema_version: 1, unit_type: 'observation', source_state: 'active',
      assessment: { authority_class: 'model_inferred' }, qualifiers: { schema_id: 'empty.v1' } },
      head: { exposure_state: 'active', head_key_hash: id.repeat(64), head_version: 3, cardinality_key: `value:${id}` } }] } } }
}
beforeEach(() => { vi.clearAllMocks(); prepare.mockResolvedValue({ expected_head_versions: { head: 3 } }); retire.mockResolvedValue({ state: 'completed' }); authorize.mockResolvedValue({ tenantId: 'tenant', memberships: [{ tenant_id: 'tenant', role: 'user' }] }) })
describe('1.64 complete owned-thread notebook', () => {
  it('follows every page and retains SARA provenance as data', async () => {
    read.mockResolvedValueOnce(page('a', 'next')).mockResolvedValueOnce(page('b'))
    const result = await service().readCurrent(actor)
    expect(result).toMatchObject({ complete: true, omitted_count: 0, instruction_authority: false })
    expect(result.notes.map(n => n.unit_id)).toEqual(['a', 'b'])
    expect(result.notes[0]).toMatchObject({ author: 'sara', thread_id: 'thread', text: 'Notiz a', instruction_authority: false })
    expect(read.mock.calls[1][0]).toMatchObject({ user_id: 'owner', tenant_id: 'tenant', label_keys: ['sara.chat_note'], after: 'next' })
  })
  it('offers only admitted SARA observations with their current head fences across pages', async () => {
    const current = page('a', 'next')
    const agreement = page('b')
    agreement.context.current.units[0]!.assertion.qualifiers.schema_id = 'agreement.v1'
    read.mockResolvedValueOnce(current).mockResolvedValueOnce(agreement)
    const result = await service().readCurrent({ ...actor, includeReplacementTargets: true })
    expect(result.notes.map(note => note.unit_id)).toEqual(['a', 'b'])
    expect(result.replacementTargets).toEqual([{ unitId: 'a', value: 'Notiz a',
      observedAt: '2026-11-04T10:00:00Z', headKeyHash: 'a'.repeat(64), headVersion: 3, cardinalityKey: 'value:a' }])
    read.mockResolvedValueOnce(page('a'))
    expect(await service().readCurrent(actor)).not.toHaveProperty('replacementTargets')
  })
  it('gives the same absence response for another user, another tenant and an unavailable source', async () => {
    await expect(service('someone-else').readCurrent(actor)).rejects.toMatchObject({ code: 'CHAT_NOTE_NOT_FOUND', statusCode: 404 })
    authorize.mockResolvedValueOnce({ tenantId: 'other', memberships: [{ tenant_id: 'other' }] })
    await expect(service().readCurrent(actor)).rejects.toMatchObject({ code: 'CHAT_NOTE_NOT_FOUND', statusCode: 404 })
    await expect(service('owner', true).readCurrent(actor)).rejects.toMatchObject({ code: 'CHAT_NOTE_NOT_FOUND', statusCode: 404 })
    expect(read).not.toHaveBeenCalled()
  })
  it('fails visibly when a required next page cannot advance', async () => {
    read.mockResolvedValue(page('a', 'repeat'))
    await expect(service().readCurrent(actor)).rejects.toThrow('CHAT_NOTE_CONTINUATION_UNAVAILABLE')
  })
  it('deletes only a line read from this notebook through the existing prepared AU7 retirement', async () => {
    read.mockResolvedValue(page('a'))
    const result = await service().deleteLine({ ...actor, unitId: 'a', requestId: 'request' })
    expect(result).toEqual({ unit_id: 'a', deleted: true })
    expect(retire).toHaveBeenCalledWith({ tenantId: actor.tenantId, userId: actor.userId, unitId: 'a', requestId: 'request',
      objectType: 'chat_thread', objectId: 'thread', expectedHeadVersions: { head: 3 }, expectedRevision: null })
  })
  it('never retires a foreign line or claims deletion after an incomplete native action', async () => {
    read.mockResolvedValue(page('a'))
    await expect(service().deleteLine({ ...actor, unitId: 'foreign', requestId: 'request' })).rejects.toMatchObject({ code: 'CHAT_NOTE_NOT_FOUND' })
    expect(retire).not.toHaveBeenCalled()
    retire.mockResolvedValueOnce({ state: 'candidate_pending_review' })
    await expect(service().deleteLine({ ...actor, unitId: 'a', requestId: 'request' })).rejects.toThrow('CHAT_NOTE_RETIREMENT_NOT_COMPLETED')
  })
  it('retires every persisted line despite partial source preparation, keeping reader coverage truthful', async () => {
    const partial = page('a', 'next'); partial.context.status = 'partial'
    partial.context.limitations = ['PREPARED_GENERATION_MISSING', 'SOURCE_COVERAGE_FAILED']
    read.mockImplementation(async (input: { after?: string }) => input.after ? page('b') : partial)
    const notebook = service('owner', false, ['a', 'b'])
    expect((await notebook.readCurrent(actor)).complete).toBe(false)
    await expect(notebook.deleteWithThread(actor)).resolves.toBeUndefined()
    expect(retire.mock.calls.map(([input]) => input.unitId)).toEqual(['a', 'b'])
    expect(retire.mock.calls.every(([input]) => input.objectType === 'chat_thread' && input.objectId === actor.threadId)).toBe(true)
  })
  it('refuses retirement when a persisted current unit is missing from the notebook', async () => {
    read.mockResolvedValue(page('a'))
    await expect(service('owner', false, ['a', 'hidden']).deleteWithThread(actor))
      .rejects.toThrow('CHAT_NOTE_DELETE_COVERAGE_INCOMPLETE')
    expect(retire).not.toHaveBeenCalled()
  })
  it('does not treat a failed inventory read as an empty notebook', async () => {
    read.mockResolvedValue(page('a'))
    await expect(service('owner', false, new Error('inventory unavailable')).deleteWithThread(actor))
      .rejects.toThrow('inventory unavailable')
    expect(retire).not.toHaveBeenCalled()
  })
  it('refuses a thread-delete sweep when notebook coverage is incomplete', async () => {
    const partial = page('a'); partial.context.omitted_count = 1
    read.mockResolvedValue(partial)
    await expect(service().deleteWithThread(actor)).rejects.toThrow('CHAT_NOTE_DELETE_COVERAGE_INCOMPLETE')
    expect(retire).not.toHaveBeenCalled()
  })

})

it('preserves the scratchpad refusal for the chat error handler on both deletion paths', async () => {
  read.mockResolvedValue(page('a'))
  const denied = new ObjectWikiItemActionError('AU7_DECISION_MISSING', 'Missing decision', 403)
  const expected = { statusCode: 403, code: 'CHAT_SCRATCHPAD_DELETE_FORBIDDEN' }
  retire.mockRejectedValueOnce(denied)
  const line = service().deleteLine({ ...actor, unitId: 'a', requestId: 'request' })
  await expect(line).rejects.toBeInstanceOf(OperationError)
  await expect(line).rejects.toMatchObject(expected)
  retire.mockRejectedValueOnce(denied)
  await expect(service().deleteWithThread(actor)).rejects.toMatchObject(expected)
  const conflict = new ObjectWikiItemActionError('WIKI_STALE_HEAD', 'Changed', 409)
  retire.mockRejectedValueOnce(conflict)
  await expect(service().deleteWithThread(actor)).rejects.toBe(conflict)
})
