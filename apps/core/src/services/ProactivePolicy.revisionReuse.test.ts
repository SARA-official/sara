import { describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'

vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
const note = { unit_id: 'unit-1', sentence: 'Captured line' }
const readCurrent = vi.hoisted(() => vi.fn())
vi.mock('./atomic-units/ChatNoteService', () => ({
  ChatNoteService: class { readCurrent = readCurrent },
}))
const complete = { status: 'complete', rows: [] }
const readProactiveOwnerBindings = vi.hoisted(() => vi.fn())
vi.mock('./ProactiveOwnerBindings', () => ({
  readProactiveOwnerBindings,
  retainProactiveOwnerBindings: (captured: unknown, current?: unknown) => current ? captured : null,
}))

const { projectProactiveRuntimeInstructions } = await import('./ProactivePolicy')
await Promise.all([import('./ProactiveWakeText'), import('./ProactiveNotebookReference'),
  import('../ai-employees/canonical/runtime/readWorkingSummary')])

// Between rounds of one run the wake revalidation reuses the notebook and owner
// bindings only while knowledge_delivery_revision is unchanged; a changed revision reads again.
describe('Round revalidation reuses knowledge reads at an unchanged revision', () => {
  const wakeId = '40000000-0000-4000-8000-000000000001'
  const payload = {
    outcome: null, message_id: 'message-1', proactive_format_version: 5, proactive_instruction_text: 'Wake 1', time_zone: 'Europe/Vienna',
    chat_notebook: { status: 'available', complete: true, notes: [note] },
    owner_bindings: { rules: complete, preferences: complete, weekly_priorities: complete,
      agreements: { status: 'complete', rows: [{ unit_id: 'unit-2', scope: 'thread', observed_at: '2026-12-17T10:00:00Z', wording: 'Agreed' }] } },
    session_wake_cause: { available_at: '2026-12-18T03:25:00Z' },
  }
  const event = { id: wakeId, created_at: new Date('2026-12-18T03:26:00Z'), event_payload: payload }
  const entry = { sourceIdentity: `session_wake_cause:${wakeId}`, content: 'stale' }

  function database(revision: () => string | null, wake = event) {
    const fixture: ReturnType<typeof createRecordingKysely> = createRecordingKysely(index => {
      const text = fixture.queries[index]!.sql
      if (text.includes('knowledge_delivery_revision')) return revision() === null ? [] : [{ stamp: revision() }]
      if (text.includes('"user_settings"')) return [{ user_id: 'owner', value: { session_id: 'session', agent_id: 'agent', thread_id: 'thread' } }]
      if (text.includes('agent_loop_version')) return [{ id: 'session', agent_loop_version: 'canonical' }]
      if (text.includes('"candidate"')) return [{ id: wakeId }]
      if (text.includes('jsonb_build_object')) return [{ id: wakeId, created_at: event.created_at, message_id: 'message-1',
        event_payload: { outcome: null, message_id: 'message-1', session_wake_cause: payload.session_wake_cause } }]
      if (text.includes('"event_payload"')) return [{ ...wake, message_id: 'message-1' }]
      return []
    })
    Object.defineProperty(fixture.db, 'isTransaction', { value: true })
    return fixture
  }
  const round = (db: ReturnType<typeof database>['db'], runScope?: object) => projectProactiveRuntimeInstructions({
    tenantId: 'tenant', sessionId: 'session', sourceEntityId: 'thread', requestedByUserId: 'owner',
    phase: 'revalidate', entries: [entry], ...(runScope ? { runScope } : {}),
  }, db)
  const reset = (notes: () => unknown[]) => {
    readCurrent.mockReset().mockImplementation(async () => ({ status: 'available', complete: true, notes: notes() }))
    readProactiveOwnerBindings.mockReset().mockImplementation(async () =>
      ({ rules: complete, preferences: complete, weekly_priorities: complete, agreements: complete }))
  }

  it('unchanged revision: later rounds of the run do not read the notebook or the owner bindings again', async () => {
    reset(() => [note])
    const { db, queries } = database(() => '144765:116075:144765:1:')
    const run = {}
    const texts = [await round(db, run), await round(db, run), await round(db, run)]
    expect(readCurrent).toHaveBeenCalledTimes(1)
    expect(readProactiveOwnerBindings).toHaveBeenCalledTimes(1)
    expect(new Set(texts.map(result => result.get(entry.sourceIdentity))).size).toBe(1)
    // The revision itself is read in every round, before any reuse.
    expect(queries.filter(query => query.sql.includes('knowledge_delivery_revision'))).toHaveLength(6)
    expect(queries.every(query => query.sql.trimStart().toLowerCase().startsWith('select'))).toBe(true)
  })

  it('does not discard complete owner reads when the wake has no terms to revalidate', async () => {
    reset(() => [note])
    const partial = { status: 'partial', rows: [] }
    const captured = { ...payload.owner_bindings, terminology: partial }
    const wake = { ...event, event_payload: { ...payload, owner_bindings: captured } }
    readProactiveOwnerBindings.mockResolvedValue(captured)
    let stamp = '1:2:3:1:'
    const { db } = database(() => stamp, wake)
    const run = {}
    await round(db, run)
    await round(db, run)
    expect(readProactiveOwnerBindings).toHaveBeenCalledTimes(1)
    stamp = '2:2:3:1:'
    await round(db, run)
    expect(readProactiveOwnerBindings).toHaveBeenCalledTimes(2)
    // A later carrier with terms may not inherit the partial carrier's projection.
    Object.assign(partial, { rows: [{ unit_id: 'term' }] })
    await round(db, run)
    await round(db, run)
    expect(readProactiveOwnerBindings).toHaveBeenCalledTimes(4)
  })

  it('never promotes an unavailable rule or a missing current term check into a hit', async () => {
    reset(() => [note])
    const wake = { ...event, event_payload: { ...payload, owner_bindings: {
      ...payload.owner_bindings, terminology: { status: 'complete', rows: [] },
    } } }
    const { db } = database(() => '1:2:3:1:', wake)
    const run = {}
    readProactiveOwnerBindings.mockResolvedValue({ ...payload.owner_bindings, terminology: { status: 'partial', rows: [] } })
    await round(db, run)
    await round(db, run)
    readProactiveOwnerBindings.mockResolvedValue({ ...payload.owner_bindings, rules: { status: 'unavailable', rows: [] } })
    await round(db, run)
    await round(db, run)
    expect(readProactiveOwnerBindings).toHaveBeenCalledTimes(4)
  })

  it('changed revision: the next round reads again', async () => {
    reset(() => [note])
    let revision = '144765:116075:144765:1:'
    const { db } = database(() => revision)
    const run = {}
    await round(db, run)
    revision = '144766:116076:144766:1:'
    await round(db, run)
    expect(readCurrent).toHaveBeenCalledTimes(2)
    expect(readProactiveOwnerBindings).toHaveBeenCalledTimes(2)
  })

  it('revoked access between rounds is still caught', async () => {
    let notes: unknown[] = [note]
    reset(() => notes)
    let revision = '144765:116075:144765:1:'
    const { db } = database(() => revision)
    const run = {}
    const before = (await round(db, run)).get(entry.sourceIdentity)
    // The revocation commits: the trigger moves the revision and the line is no longer readable.
    notes = []
    revision = '144766:116076:144766:1:'
    const after = (await round(db, run)).get(entry.sourceIdentity)
    expect(after).toBeDefined()
    expect(after).not.toBe(before)
    expect(after).not.toContain('Captured line')
    expect(readCurrent).toHaveBeenCalledTimes(2)
  })

  it('no readable revision or no run scope: every round reads as before', async () => {
    reset(() => [note])
    const missing = database(() => null)
    const run = {}
    await round(missing.db, run)
    await round(missing.db, run)
    expect(readCurrent).toHaveBeenCalledTimes(2)
    const unscoped = database(() => '144765:116075:144765:1:')
    await round(unscoped.db)
    await round(unscoped.db)
    expect(readCurrent).toHaveBeenCalledTimes(4)
    expect(unscoped.queries.some(query => query.sql.includes('knowledge_delivery_revision'))).toBe(false)
  })

  it('terminal wakes get their references from one query, not one per wake', async () => {
    reset(() => [note])
    const ids = [1, 2, 3].map(index => `40000000-0000-4000-8000-00000000001${index}`)
    const fixture: ReturnType<typeof createRecordingKysely> = createRecordingKysely(index => {
      const text = fixture.queries[index]!.sql
      if (text.includes('"user_settings"')) return [{ user_id: 'owner', value: { session_id: 'session', agent_id: 'agent', thread_id: 'thread' } }]
      if (text.includes('agent_loop_version')) return [{ id: 'session', agent_loop_version: 'canonical' }]
      if (text.includes('jsonb_build_object')) return ids.map((id, n) => ({ id, created_at: event.created_at, message_id: `m-${n}`,
        event_payload: { outcome: 'completed', message_id: `m-${n}`, completed_run_id: null, session_wake_cause: payload.session_wake_cause } }))
      if (text.includes('proactive_format_version')) return ids.map((id, n) => ({ id, event_payload: { ...payload, outcome: 'completed', message_id: `m-${n}` } }))
      return []
    })
    Object.defineProperty(fixture.db, 'isTransaction', { value: true })
    const result = await projectProactiveRuntimeInstructions({
      tenantId: 'tenant', sessionId: 'session', sourceEntityId: 'thread', requestedByUserId: 'owner', phase: 'revalidate',
      runScope: {}, entries: ids.map(id => ({ sourceIdentity: `session_wake_cause:${id}`, content: 'stale' })),
    }, fixture.db)
    expect(result.size).toBe(3)
    for (const id of ids) expect(JSON.parse(result.get(`session_wake_cause:${id}`)!)).toMatchObject({ type: 'proactive_wake_reference', wake_id: id })
    expect(fixture.queries.filter(query => query.sql.includes('jsonb_build_object'))).toHaveLength(1)
    expect(readCurrent).not.toHaveBeenCalled()
  })
})
