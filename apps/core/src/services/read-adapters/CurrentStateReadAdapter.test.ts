import { afterEach, describe, expect, it, vi } from 'vitest'

import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import * as agentSession from '../../db/repositories/agentSession'
import * as objectRef from '../../db/repositories/objectRef'
import * as ThoughtService from '../ProactiveThoughtService'
import { StartService } from '../StartService'
import * as backgroundWork from './BackgroundWorkReadAdapter'
import { toWorkspaceReadAdapterInput, type WorkspaceReadRequest } from './workspaceReadRequest'

import { CurrentStateReadAdapter, type CurrentStateWorkspaceReadInput } from './CurrentStateReadAdapter'
import type { KnowledgeAtomicReadResult } from './KnowledgeAtomicReadGateway'

vi.mock('./BackgroundWorkReadAdapter', () => ({
  countReadableBackgroundMessages: vi.fn(),
  isSharedBackgroundRead: vi.fn(),
  readBackgroundMessages: vi.fn(),
  readBackgroundThoughts: vi.fn(),
  readOwnBackgroundBinding: vi.fn(),
}))
vi.mock('../ProactiveThoughtService', () => ({
  isSeparateThoughtOrigin: vi.fn(),
  readPreviousTurnAt: vi.fn(),
}))
vi.mock('../StartService', () => ({
  StartService: class {
    readAttentionSection() { throw new Error('Unstubbed attention reader') }
  },
}))

const db = {} as ConstructorParameters<typeof CurrentStateReadAdapter>[1]

const input: Extract<CurrentStateWorkspaceReadInput, { readMode: 'changes' }> = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  userId: '10000000-0000-4000-8000-000000000001',
  domain: 'current_state',
  answerContract: 'list',
  readMode: 'changes',
  dateRange: { from: '2026-12-01T00:00:00+01:00', to: '2026-12-02T00:00:00+01:00' },
  stores: ['knowledge'],
  count: 2,
}
const developmentInput: typeof input = { ...input, stores: ['development'] }

const newest = {
  ref: 'atomic_unit:70000000-0000-4000-8000-000000000002',
  recorded_at: '2026-12-01T13:00:00.000002Z',
  observed_at: '2026-11-28T15:00:00.000Z',
  valid_from: '2026-11-29T11:00:00.000Z',
  valid_until: '2026-12-04T17:00:00.000Z',
  status: 'active',
  label_key: 'sara.working_note',
  subject_ref: 'user:10000000-0000-4000-8000-000000000001',
  value: { text: 'TEST knowledge change' },
}
const older = {
  ...newest,
  ref: 'atomic_unit:70000000-0000-4000-8000-000000000001',
  recorded_at: '2026-12-01T13:00:00.000001Z',
  status: 'superseded',
  value: undefined,
}

function page(records: KnowledgeAtomicReadResult['records'], changesPage: KnowledgeAtomicReadResult['changesPage']): KnowledgeAtomicReadResult {
  return {
    records, changesPage, revision: 'fixture',
    examinedCount: changesPage?.examined_count ?? 0,
    omittedCount: (changesPage?.examined_count ?? 0) - records.length,
    participation: { considered: 0, without_units: 0, unresolved: 0 },
  }
}

function reader() {
  const read = vi.fn<ConstructorParameters<typeof CurrentStateReadAdapter>[0]['read']>(async request => {
    if (request.tenantId !== input.tenantId) return page([], {
      candidate_count: 0, excluded_development_count: 0, examined_count: 0, has_more: false, cursor: null,
    })
    if (request.recentChanges?.development) {
      return request.recentChanges.cursor === 'development-page-two'
        ? page([{ ...older, label_key: 'dev.finding', qualifiers: { fields: { kind: 'attempt' } } }], {
          candidate_count: 3, excluded_development_count: 0, examined_count: 1, has_more: false, cursor: null,
        })
        : page([{ ...newest, label_key: 'dev.decision', qualifiers: { fields: {
          card: '21.42', kind: 'decision', author_kind: 'planner', author_form: 'planner',
        } } }], { candidate_count: 3, excluded_development_count: 0, examined_count: 2,
          has_more: true, cursor: 'development-page-two' })
    }
    return request.recentChanges?.cursor === 'knowledge-page-two'
      ? page([older], { candidate_count: 4, excluded_development_count: 1, examined_count: 1, has_more: false, cursor: null })
      : page([newest], { candidate_count: 4, excluded_development_count: 1, examined_count: 2, has_more: true, cursor: 'knowledge-page-two' })
  })
  return { read, adapter: new CurrentStateReadAdapter({ read }, db) }
}

describe('current_state.changes', () => {
  it('reads the explicitly selected development window through the last page and keeps its qualifiers and coverage', async () => {
    const { read, adapter } = reader()
    const first = await adapter.read(developmentInput)
    const last = await adapter.read({ ...developmentInput, cursor: first.meta.continuation.token! })

    expect([...first.records, ...last.records]).toEqual([
      expect.objectContaining({ store: 'development', changed_at: newest.recorded_at, label: 'dev.decision',
        card: '21.42', kind: 'decision', author_kind: 'planner', author_form: 'planner',
        read: { domain: 'knowledge', read_mode: 'detail', record_ref: newest.ref, answer_contract: 'fact' } }),
      expect.objectContaining({ store: 'development', changed_at: older.recorded_at, label: 'dev.finding',
        card: null, kind: 'attempt', author_kind: null, author_form: null }),
    ])
    expect(first.meta).toMatchObject({
      coverage: { candidate_count: 3, not_admitted_count: 1, excluded_development_count: 0 },
      continue: { stores: ['development'], date_range: input.dateRange, page: 'next' },
    })
    expect(last.meta).toMatchObject({
      coverage: { candidate_count: 3, not_admitted_count: 0, excluded_development_count: 0, has_more: false },
      stores: { development: { returned_so_far: 2, candidate_count: 3, not_admitted_count: 1, done: true } },
      continuation: { token: null }, continue: null,
    })
    expect(read.mock.calls.map(([request]) => request.recentChanges)).toEqual([
      { ...input.dateRange, count: 2, development: true, exclusiveEnd: true, cursor: undefined },
      { ...input.dateRange, count: 2, development: true, exclusiveEnd: true, cursor: 'development-page-two' },
    ])
  })

  it.each([
    ['knowledge', 'inactive', false], ['knowledge', 'superseded', false], ['knowledge', 'expired', false],
    ['development', 'inactive', false], ['development', 'superseded', true], ['knowledge', 'active', true],
  ] as const)('says of a %s entry that is %s only what the reader may know', async (store, status, shown) => {
    const entry = { ...newest, status, value: { type: 'string', value: 'THE WORDS' } }
    const adapter = new CurrentStateReadAdapter({ read: async () => page([entry], { candidate_count: 1, excluded_development_count: 0,
      examined_count: 1, has_more: false, cursor: null }) }, db)
    // The raw list and the curated list. The merged list of several stores is covered below.
    for (const read of [{ ...input, stores: [store] }, { ...input, stores: [store], readMode: 'changes_digest' }]) {
      const result = await adapter.read(read as never)
      const text = JSON.stringify(result)
      expect([text.includes('THE WORDS'), text.includes(entry.ref), text.includes(entry.subject_ref)]).toEqual([shown, shown, shown])
      expect(result.records[0]).toMatchObject({ store: result.records[0]!.store, changed_at: entry.recorded_at, status, label: entry.label_key })
      if (!shown) expect(result.records[0]).toHaveProperty('note', 'Content not shown, because this entry is no longer in force.')
    }
  })

  it('rejects continuations between the knowledge and development streams in either direction', async () => {
    const { read, adapter } = reader()
    const knowledge = await adapter.read(input)
    const development = await adapter.read(developmentInput)
    await expect(adapter.read({ ...developmentInput, cursor: knowledge.meta.continuation.token! }))
      .rejects.toMatchObject({ field: 'continuation_token', code: 'stale_cursor' })
    await expect(adapter.read({ ...input, cursor: development.meta.continuation.token! }))
      .rejects.toMatchObject({ field: 'continuation_token', code: 'stale_cursor' })
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('continues in recorded-time order without repeats and reconciles readable, development and withheld counts', async () => {
    const { read, adapter } = reader()
    const first = await adapter.read(input)
    expect(first.records).toEqual([{
      store: 'knowledge', subject: newest.subject_ref, label: newest.label_key, value: newest.value, status: newest.status,
      changed_at: newest.recorded_at, observed_at: newest.observed_at, valid_from: newest.valid_from, valid_until: newest.valid_until,
      read: { domain: 'knowledge', read_mode: 'detail', record_ref: newest.ref, answer_contract: 'fact' },
    }])
    expect(first.meta).toMatchObject({
      coverage: { total_count: 4, candidate_count: 4, excluded_development_count: 1, not_admitted_count: 1, has_more: true },
      continue: { domain: 'current_state', read_mode: 'changes', answer_contract: 'list', date_range: input.dateRange,
        stores: ['knowledge'], count: 2, page: 'next' },
    })
    expect(first.meta.continuation.token).toMatch(/^v1\./)
    expect(first.meta.limitations).toContain(
      "excluded_development_count covers the whole window; read those development units with stores ['development'] and the same date_range. Sum not_admitted_count across pages. The knowledge change stream excludes chat Scratchpad notes.")

    const last = await adapter.read({ ...input, cursor: first.meta.continuation.token! })
    expect(read).toHaveBeenLastCalledWith({
      tenantId: input.tenantId, userId: input.userId, section: 'recent_changes',
      recentChanges: { ...input.dateRange, count: 2, cursor: 'knowledge-page-two', exclusiveEnd: true },
      signal: undefined,
    })
    // A replaced entry about a person or a chat is listed, its words and its address are not.
    expect(last.records).toEqual([{ store: 'knowledge', changed_at: older.recorded_at, label: older.label_key, status: 'superseded',
      note: 'Content not shown, because this entry is no longer in force.' }])
    expect(last.meta).toMatchObject({
      coverage: { total_count: 4, candidate_count: 4, excluded_development_count: 1, not_admitted_count: 0, has_more: false },
      continuation: { token: null }, continue: null,
    })
  })

  it('passes the authenticated tenant to the gateway and rejects a different tenant, actor or window on continuation', async () => {
    const { read, adapter } = reader()
    const first = await adapter.read(input)
    const foreign = { ...input, tenantId: '00000000-0000-4000-8000-000000000002' }
    expect(await adapter.read(foreign)).toMatchObject({ records: [], meta: { coverage: { total_count: 0, has_more: false } } })
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ tenantId: foreign.tenantId }))
    for (const patch of [
      { tenantId: foreign.tenantId },
      { userId: '10000000-0000-4000-8000-000000000002' },
      { dateRange: { ...input.dateRange, to: '2026-12-03T00:00:00+01:00' } },
      { stores: undefined },
    ]) {
      await expect(adapter.read({ ...input, ...patch, cursor: first.meta.continuation.token! })).rejects.toMatchObject({
        field: 'continuation_token', code: 'stale_cursor',
      })
    }
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('preserves the change and its full-detail read when the existing byte budget cannot fit its value', async () => {
    const { read, adapter } = reader()
    const result = await adapter.read({ ...input, resultFits: () => false })
    expect(read.mock.calls.map(([request]) => request.recentChanges?.count)).toEqual([2, 1])
    expect(result.records).toEqual([expect.objectContaining({
      changed_at: newest.recorded_at, value: null, value_available_via_read: true,
      read: expect.objectContaining({ record_ref: newest.ref }),
    })])
    expect(result.meta.coverage).toMatchObject({ candidate_count: 4, has_more: true })
    expect(result.meta.limitations).toContain('This value exceeds the workspace read response budget. Use the row’s read call for the full value.')
  })

  it('passes consecutive pages with no admitted knowledge rows and counts their candidates', async () => {
    const { read, adapter } = reader()
    const empty = { candidate_count: 7, excluded_development_count: 2, examined_count: 2, has_more: true }
    read.mockResolvedValueOnce(page([], { ...empty, cursor: 'empty-page-two' }))
      .mockResolvedValueOnce(page([], { ...empty, cursor: 'page-with-row' }))
      .mockResolvedValueOnce(page([newest], { ...empty, examined_count: 1, has_more: false, cursor: null }))

    const result = await adapter.read(input)
    expect(read.mock.calls.map(([request]) => request.recentChanges?.cursor))
      .toEqual([undefined, 'empty-page-two', 'page-with-row'])
    expect(result.records).toEqual([expect.objectContaining({ read: expect.objectContaining({ record_ref: newest.ref }) })])
    expect(result.meta).toMatchObject({
      coverage: { candidate_count: 7, excluded_development_count: 2, not_admitted_count: 4, has_more: false },
      stores: { knowledge: { done: true, returned_so_far: 1, not_admitted_count: 4 } },
      continuation: { token: null },
    })
  })
})

afterEach(() => vi.restoreAllMocks())

const openInput: Extract<CurrentStateWorkspaceReadInput, { readMode: 'open_and_new' }> = {
  tenantId: input.tenantId, userId: input.userId, domain: 'current_state', answerContract: 'list',
  readMode: 'open_and_new', count: 25, dateRange: { from: input.dateRange.from },
}
const thought: ThoughtService.ProactiveThought = {
  schema: 'sara.topic.v1', n: 1, title: 'TEST thought', why: null, importance: 'high', importance_reason: null,
  state: 'open', progress: 'TEST progress', origin: { kind: 'Chat', title: 'TEST origin', at: newest.recorded_at, speaker: 'Owner' },
  sources: [], findings: [], next_step: 'TEST next step', last_progress_at: newest.recorded_at,
}
const threadRef = 'chat_thread:70000000-0000-4000-8000-000000000003'
const backgroundText: backgroundWork.BackgroundMessage = {
  ref: 'chat_message:70000000-0000-4000-8000-000000000004', at: newest.recorded_at, text: 'TEST background text',
  text_truncated: true, href: '/chat?conversation=thread&message=one', citation: 'TEST source',
  source_detail: { domain: 'chat', read_mode: 'transcript', record_ref: threadRef, continuation_token: 'source-detail-token' },
}
const taskRef = 'task:70000000-0000-4000-8000-000000000005'
const noteRef = 'note:70000000-0000-4000-8000-000000000006'
const attentionItem = {
  id: 'TEST question',
  kind: 'task',
  title: 'TEST task',
  subtitle: null,
  href: '/tasks?task=task',
  reason: 'TEST task question',
  priority: 98,
  due_at: null,
  status: 'needs_input',
  rank: 1,
  reason_key: 'start.reason.taskQuestion',
  reason_params: {},
  urgency_band: 'high',
  is_stale: false,
  metadata: { is_test: true, created_at: newest.recorded_at, source_ref: taskRef },
} as const

function openReader() {
  const { read, adapter } = reader()
  const shared = vi.spyOn(backgroundWork, 'isSharedBackgroundRead').mockResolvedValue(false)
  const ownBinding = vi.spyOn(backgroundWork, 'readOwnBackgroundBinding').mockResolvedValue(
    {} as NonNullable<Awaited<ReturnType<typeof backgroundWork.readOwnBackgroundBinding>>>,
  )
  vi.spyOn(ThoughtService, 'isSeparateThoughtOrigin')
    .mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(true)
  vi.spyOn(backgroundWork, 'readBackgroundThoughts').mockResolvedValue([
    thought, { ...thought, n: 2, state: 'resting' }, { ...thought, n: 3, state: 'done' },
    { ...thought, n: 4, origin: { ...thought.origin, class: 'test' } },
  ])
  const messages = vi.spyOn(backgroundWork, 'readBackgroundMessages').mockImplementation(async (_db, request) => ({
    source_refs: [backgroundText.ref],
    records: [backgroundText, { ...backgroundText, ref: 'chat_message:second' }].slice(0, request.count),
    total_count: 7, has_more: true, continuation: { supported: true, token: 'source-message-page-two' }, limitations: [],
  }))
  const tally = vi.spyOn(backgroundWork, 'countReadableBackgroundMessages').mockResolvedValue(7)
  const waiting = vi.spyOn(StartService.prototype, 'readAttentionSection').mockResolvedValue({
    items: [attentionItem,
      { ...attentionItem, id: 'TEST info', kind: 'info', metadata: { needs_decision: true, notification_id: 'TEST info' } },
      { ...attentionItem, id: 'TEST regular info', kind: 'info', metadata: { needs_decision: false } }],
    source_status: {},
  })

  const closedTasks = vi.spyOn(objectRef, 'findTasksClosedToAi').mockResolvedValue(new Set())

  return { read, adapter, shared, ownBinding, messages, tally, waiting, closedTasks }
}

vi.mock('./CanonicalTaskReadGateway', () => ({
  CanonicalTaskReadGateway: class {
    recentActivity() { throw new Error('Unstubbed task reader') }
  },
}))
vi.mock('./WorkspaceNoteReadGateway', () => ({
  WorkspaceNoteReadGateway: class {
    recentChanges() { throw new Error('Unstubbed note reader') }
  },
}))

async function mixedReader() {
  const { CanonicalTaskReadGateway } = await import('./CanonicalTaskReadGateway')
  const { WorkspaceNoteReadGateway } = await import('./WorkspaceNoteReadGateway')
  const { read, adapter } = reader()
  vi.spyOn(backgroundWork, 'isSharedBackgroundRead').mockResolvedValue(false)
  vi.spyOn(backgroundWork, 'readOwnBackgroundBinding').mockResolvedValue(
    {} as NonNullable<Awaited<ReturnType<typeof backgroundWork.readOwnBackgroundBinding>>>,
  )
  vi.spyOn(backgroundWork, 'readBackgroundThoughts').mockResolvedValue([
    { ...thought, last_progress_at: undefined, row_created_at: '2026-12-01T14:00:00.000000Z' },
  ])
  const messages = vi.spyOn(backgroundWork, 'readBackgroundMessages').mockResolvedValue({
    source_refs: [backgroundText.ref],
    records: [{ ...backgroundText,
      href: '/chat?conversation=70000000-0000-4000-8000-000000000003&message=70000000-0000-4000-8000-000000000004',
    }],
    total_count: 1, has_more: false, continuation: { supported: true, token: null }, limitations: [],
  })
  const tasks = vi.spyOn(CanonicalTaskReadGateway.prototype, 'recentActivity').mockResolvedValue({
    records: [{ ref: taskRef, title: 'TEST task change', updated_at: newest.recorded_at }],
    source_refs: [taskRef], total_count: 1, examined_count: 1, returned_count: 1,
    has_more: false, predicate_exhausted: true, negative_claims_allowed: false,
    continuation: { supported: true, token: null }, limitations: [], resolution: null,
  })
  const notePage = {
    records: [{ ref: noteRef, title: 'TEST note change', updated_at: '2026-12-01T09:00:00.000000Z' }],
    source_refs: [noteRef], examined_count: 1, returned_count: 1, has_more: false,
    continuation: { supported: true, token: null }, limitations: [], stage_timings: {},
  }
  const notes = vi.spyOn(WorkspaceNoteReadGateway.prototype, 'recentChanges').mockResolvedValue(notePage)
  return { read, adapter, messages, tasks, notes, notePage }
}

describe('current_state.changes across stores', () => {
  const mixed = { ...input, count: 3, stores: undefined }

  it('merges all five stores across pages, keeps ties stable and retains independent clocks and detail reads', async () => {
    const { adapter, read, tasks } = await mixedReader()
    const first = await adapter.read(mixed)
    const last = await adapter.read({ ...mixed, cursor: first.meta.continuation.token! })
    const rows = [...first.records, ...last.records]
    expect(rows.map(row => row.store)).toEqual(['topics', 'background_texts', 'knowledge', 'tasks', 'knowledge', 'notes'])
    expect(read.mock.calls.every(([request]) => request.recentChanges?.development === undefined)).toBe(true)
    expect(first.meta.limitations).toContain(
      "excluded_development_count covers the whole window; read those development units with stores ['development'] and the same date_range.")
    // Five open their original, the replaced one only says that it changed.
    expect(new Set(rows.flatMap(row => (row.read as { record_ref: string } | undefined)?.record_ref ?? [])).size).toBe(5)
    expect(rows[4]).toMatchObject({ status: 'superseded', note: expect.any(String) })
    expect(first.records[0]).toMatchObject({ changed_at: '2026-12-01T14:00:00.000000Z',
      read: { domain: 'my_background_work', read_mode: 'topics', record_ref: 'T1' } })
    expect(first.records[1]).toMatchObject({ read: { domain: 'chat', read_mode: 'transcript',
      record_ref: `${threadRef}/${backgroundText.ref}` } })
    expect(first.records[2]).toMatchObject({ observed_at: newest.observed_at, valid_from: newest.valid_from, valid_until: newest.valid_until })
    expect(last.records[0]).not.toHaveProperty('valid_from')
    expect(tasks).toHaveBeenCalledWith(expect.objectContaining({ changedRange: mixed.dateRange,
      tenantId: mixed.tenantId, userId: mixed.userId, sdkCollectionRead: true }), undefined, true)
    expect(first.meta).toMatchObject({ stores: {
      knowledge: { candidate_count: 4, excluded_development_count: 1, returned_so_far: 1, done: false },
      tasks: { total_count: 1, returned_so_far: 0, done: false },
    } })
    expect(last.meta).toMatchObject({ continuation: { token: null }, stores: {
      knowledge: { candidate_count: 4, returned_so_far: 2, done: true },
      topics: { total_count: 1, returned_so_far: 1, done: true },
      tasks: { total_count: 1, returned_so_far: 1, done: true },
      background_texts: { total_count: 1, returned_so_far: 1, done: true },
      notes: { total_count: 1, returned_so_far: 1, done: true },
    } })
  })

  it('reports the unavailable store while finishing all remaining streams', async () => {
    const { adapter, messages } = await mixedReader()
    messages.mockRejectedValue(Object.assign(new Error('Reader failed'), { code: 'BACKGROUND_READ_FAILED' }))
    const result = await adapter.read({ ...mixed, count: 25 })
    expect(result.records.map(row => row.store)).toEqual(['topics', 'knowledge', 'tasks', 'knowledge', 'notes'])
    expect(result.meta).toMatchObject({ coverage: { has_more: false, complete_for_request: false, predicate_exhausted: false },
      stores: { background_texts: { status: 'unavailable', reason_code: 'BACKGROUND_READ_FAILED', total_count: null, done: true },
        knowledge: { returned_so_far: 2, done: true }, topics: { done: true }, tasks: { done: true }, notes: { done: true } } })
  })

  it('closes note recency on the first row older than from and keeps the remaining stores live', async () => {
    const { adapter, notes, notePage } = await mixedReader()
    notes.mockResolvedValue({ ...notePage, records: [
      ...notePage.records, { ref: 'note:older', title: 'TEST older note', updated_at: '2026-11-30T10:00:00.000000Z' },
    ], has_more: true, continuation: { supported: true, token: 'past-the-window' } })
    const first = await adapter.read({ ...mixed, count: 1 })
    expect(first.meta.continuation.token).not.toBeNull()
    const result = await adapter.read({ ...mixed, count: 25, stores: ['notes', 'topics'] })
    expect(result.records.map(row => row.store)).toEqual(['topics', 'notes'])
    expect(result.meta).toMatchObject({ continuation: { token: null }, stores: {
      notes: { total_count: 1, returned_so_far: 1, done: true },
    } })
    expect(notes).toHaveBeenCalledTimes(2)
    expect(notes.mock.calls.every(([request]) => request.cursor === undefined)).toBe(true)
  })
})

describe('current_state.open_and_new', () => {
  it('keeps failed and refused attempts reachable from Stand when its first response cannot fit them', async () => {
    const { adapter } = openReader()
    const threadId = threadRef.slice('chat_thread:'.length)
    const turnId = '70000000-0000-4000-8000-000000000006'
    const actor = { tenantId: openInput.tenantId, userId: openInput.userId, threadId, turnId,
      agentId: 'agent', sessionId: 'session', runId: 'run', leaseOwner: null, leaseGeneration: null }
    const refused = { ref: 'agent_session_step:70000000-0000-4000-8000-000000000007',
      tool: 'workspace_read', outcome: 'refused' as const, scope: 'chat_thread:' + threadId,
      at: '2026-12-01T14:00:00+01:00', reason: 'SCHEMA_VALIDATION_FAILED', next_action: null,
      evidence_refs: ['chat_message:70000000-0000-4000-8000-000000000009'] }
    const failed = { ...refused, ref: 'agent_session_step:70000000-0000-4000-8000-000000000008',
      outcome: 'failed' as const, reason: null }
    const unresolved = { ...failed, ref: 'agent_session_step:70000000-0000-4000-8000-000000000010',
      outcome: 'effect_unknown' as const, reason: 'SIDE_EFFECT_UNKNOWN' }
    const readAttempts = vi.spyOn(agentSession, 'readChatToolAttemptHistoryPage').mockImplementation(async (_scope, request) => {
      const records = request.after ? [failed, unresolved] : [refused]
      return { records, examined_count: 3, returned_count: records.length,
        complete: Boolean(request.after), next: request.after ? null : 'next-attempt' }
    })
    const asActor = <T>(run: () => T) => runWithDatabaseTenantContext({
      tenantId: actor.tenantId, userId: actor.userId, canonicalAgentOperation: actor,
    }, run)
    const first = await asActor(() => adapter.read({ ...openInput, resultFits: candidate =>
      (candidate.records[0]?.tool_attempts as { returned_count?: number })?.returned_count === 0 }))
    const part = first.records[0]!.tool_attempts as { continue: WorkspaceReadRequest }
    expect(part).toMatchObject({ returned_count: 0, examined_count: 3, complete: false })
    const resume = (workspace: WorkspaceReadRequest) => toWorkspaceReadAdapterInput({
      workspace, tenantId: actor.tenantId, userId: actor.userId,
    }) as CurrentStateWorkspaceReadInput
    const request = resume(part.continue)
    const second = await asActor(() => adapter.read(request))
    expect(second.records[0]).toMatchObject({ continued_part: 'tool_attempts', tool_attempts: {
      records: [refused], returned_count: 1, examined_count: 3, complete: false,
    } })
    const next = (second.records[0]!.tool_attempts as typeof part).continue
    const third = await asActor(() => adapter.read(resume(next)))
    expect(third.records[0]).toMatchObject({ tool_attempts: {
      records: [failed, unresolved], returned_count: 2, complete: true, continue: null,
    } })
    expect(readAttempts.mock.calls.map(([, query]) => [query.threadId, query.from, query.after])).toEqual([
      [threadId, openInput.dateRange?.from, null], [threadId, openInput.dateRange?.from, null],
      [threadId, openInput.dateRange?.from, 'next-attempt'],
    ])
    await expect(runWithDatabaseTenantContext({ canonicalAgentOperation: { ...actor,
      threadId: '70000000-0000-4000-8000-000000000099' } }, () => adapter.read(request)))
      .rejects.toMatchObject({ code: 'stale_cursor' })
    expect(readAttempts).toHaveBeenCalledTimes(3)
  })

  it('uses the previous turn and gives the four scoped reads, their counts and callable continuations in one result', async () => {
    const { adapter, read, messages, tally, waiting } = openReader()
    const previous = vi.spyOn(ThoughtService, 'readPreviousTurnAt').mockResolvedValue(input.dateRange.from)
    const threadId = threadRef.slice('chat_thread:'.length), turnId = '70000000-0000-4000-8000-000000000006'
    const result = await runWithDatabaseTenantContext({ canonicalAgentOperation: {
      tenantId: openInput.tenantId, userId: openInput.userId, threadId, turnId,
      agentId: 'agent', sessionId: 'session', runId: 'run', leaseOwner: null, leaseGeneration: null,
    } }, () => adapter.read({ ...openInput, dateRange: undefined }))
    const envelope = result.records[0]!
    const range = { from: input.dateRange.from, to: envelope.as_of }
    const scope = { tenantId: input.tenantId, userId: input.userId }
    expect(previous).toHaveBeenCalledWith(db, { ...scope, threadId, turnId })
    expect(messages).toHaveBeenCalledWith(db, { ...scope, dateRange: range, count: 25, answerContract: 'list' })
    expect(tally).toHaveBeenCalledWith(db, { ...scope, since: range.from, until: range.to })
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ ...scope, section: 'recent_changes',
      recentChanges: expect.objectContaining({ ...range, count: 25 }) }))
    expect(waiting).toHaveBeenCalledWith(scope)
    // Two parts are incomplete and carry a token; the reading says so and offers one loadable
    // continuation whose token is exactly the first incomplete part's continue token.
    expect(result.meta.coverage).toMatchObject({ has_more: true, predicate_exhausted: false })
    expect(result.meta.continuation).toEqual({
      supported: true, token: (envelope.background_texts as { continue: { continuation_token: string } }).continue.continuation_token,
    })
    expect(envelope).toMatchObject({
      since: range.from, as_of: expect.any(String),
      topics: { returned_count: 1, total_count: 3, complete: true, state_counts: { open: 1, resting: 1, done: 1 },
        separate_origin: 1, records: [{ ref: 'T1', title: thought.title, next_step: thought.next_step, progress: thought.progress }],
        continue: { domain: 'my_background_work', read_mode: 'topics' } },
      background_texts: { returned_count: 2, total_count: 7, complete: false,
        records: [backgroundText, expect.anything()], continue: { domain: 'my_background_work', read_mode: 'messages', date_range: range } },
      knowledge_changes: { returned_count: 1, total_count: 4, complete: false, excluded_development_count: 1,
        continue: { domain: 'current_state', read_mode: 'changes', date_range: range, stores: ['knowledge'] } },
      waiting_on_you: { returned_count: 3, total_count: 3, complete: true, continue: null,
        delivered_count: 3, question_count: 2, info_count: 1, test_count: 1, records: [
        { question: true, is_task_or_decision: true, kind: 'info', severity: 'high' },
        { question: false, is_task_or_decision: false, kind: 'info', severity: 'high', due: null, age: null },
        { question: true, is_task_or_decision: true, kind: 'task', is_test: true, severity: null, due: null,
          age: expect.any(Number), created_at: newest.recorded_at,
          read: { domain: 'task', read_mode: 'detail', record_ref: taskRef } },
      ] },
    })

    const backgroundContinue = (envelope.background_texts as { continue: WorkspaceReadRequest }).continue
    expect(toWorkspaceReadAdapterInput({ workspace: backgroundContinue, ...scope })).toMatchObject({ cursor: 'source-message-page-two' })
    const knowledgeContinue = (envelope.knowledge_changes as { continue: WorkspaceReadRequest }).continue
    const last = await adapter.read(toWorkspaceReadAdapterInput({
      workspace: knowledgeContinue, ...scope,
    }) as CurrentStateWorkspaceReadInput)
    expect(last.records[0]).toMatchObject({ changed_at: older.recorded_at })
    await expect(async () => toWorkspaceReadAdapterInput({ workspace: backgroundContinue, ...scope, userId: 'another-user' }))
      .rejects.toMatchObject({ code: 'stale_cursor' })
  })

  it('reports the failing reader separately and still returns the other three parts', async () => {
    const { adapter, messages } = openReader()
    messages.mockRejectedValueOnce(Object.assign(new Error('private driver message'), { code: 'READER_UNAVAILABLE' }))
    const result = await adapter.read(openInput)
    expect(result.records[0]).toMatchObject({
      topics: { status: 'available', returned_count: 1 },
      background_texts: { status: 'unavailable', reason_code: 'READER_UNAVAILABLE', total_count: null, complete: false },
      knowledge_changes: { status: 'available', returned_count: 1 },
      waiting_on_you: { status: 'available', returned_count: 3 },
    })
    expect(JSON.stringify(result)).not.toContain('private driver message')
  })

  it('offers no continuation when no incomplete part carries a token', async () => {
    const { adapter, read, messages } = openReader()
    read.mockResolvedValue(page([newest], {
      candidate_count: 1, excluded_development_count: 0, examined_count: 1, has_more: false, cursor: null,
    }))
    messages.mockResolvedValue({
      source_refs: [backgroundText.ref], records: [backgroundText], total_count: 1,
      has_more: false, continuation: { supported: true, token: null }, limitations: [],
    })
    const result = await adapter.read(openInput)
    // The thread-scoped attempts part is incomplete but has nothing to load: say so without
    // offering a continuation that page next could not follow.
    expect(result.records[0]).toMatchObject({ tool_attempts: { complete: false, continue: null } })
    expect(result.meta.coverage).toMatchObject({ has_more: false, predicate_exhausted: false })
    expect(result.meta.continuation).toEqual({ supported: false, token: null })
  })

  it('protects the topics section of a shared chat without reading its private thought binding', async () => {
    const { adapter, shared, ownBinding } = openReader()
    shared.mockResolvedValueOnce(true)
    const result = await adapter.read(openInput)
    expect(result.records[0]).toMatchObject({ topics: { status: 'private', total_count: null, records: [], complete: false },
      background_texts: { status: 'available' }, knowledge_changes: { status: 'available' }, waiting_on_you: { status: 'available' } })
    expect(ownBinding).not.toHaveBeenCalled()
  })

  it('resizes background first and then knowledge, retaining all totals and callable remainders', async () => {
    const { adapter, read, tally } = openReader()
    read.mockImplementation(async request => page([newest, older].slice(0, request.recentChanges?.count), {
      candidate_count: 4, excluded_development_count: 1, examined_count: 2, has_more: true, cursor: 'knowledge-page-two',
    }))
    const result = await adapter.read({ ...openInput, resultFits: candidate => {
      const row = candidate.records[0]!
      return (row.background_texts as { returned_count: number }).returned_count === 0 &&
        (row.knowledge_changes as { returned_count: number }).returned_count <= 1
    } })
    expect(result.records[0]).toMatchObject({
      topics: { returned_count: 1, total_count: 3 },
      background_texts: { returned_count: 0, total_count: 7, complete: false, continue: { read_mode: 'messages' } },
      knowledge_changes: { returned_count: 1, total_count: 4, complete: false,
        continue: { read_mode: 'changes', continuation_token: expect.stringMatching(/^current-state:/) } },
      waiting_on_you: { returned_count: 3, total_count: 3 },
    })
    expect(read.mock.calls.map(([request]) => request.recentChanges?.count)).toEqual([25, 1])
    expect(tally).toHaveBeenCalledTimes(1)
  })

  it('continues overflowing attention through the same read without losing any of the first response totals', async () => {
    const { adapter } = openReader()
    const resultFits: NonNullable<CurrentStateWorkspaceReadInput['resultFits']> = candidate => {
      const row = candidate.records[0]!
      const returned = (key: string) => (row[key] as { returned_count: number } | undefined)?.returned_count ?? 0
      return returned('background_texts') === 0 && returned('knowledge_changes') === 0 && returned('waiting_on_you') <= 1
    }
    const first = (await adapter.read({ ...openInput, resultFits })).records[0]!
    expect(first).toMatchObject({
      topics: { total_count: 3 }, background_texts: { total_count: 7 }, knowledge_changes: { total_count: 4 },
      waiting_on_you: { total_count: 3, returned_count: 1, complete: false },
    })
    let part = first.waiting_on_you as { records: { id: string }[]; continue: WorkspaceReadRequest; complete: boolean }
    expect(part).toMatchObject({ question_count: 2, info_count: 1, test_count: 1, delivered_count: 1, total_count: 3 })
    const readIds = part.records.map(row => row.id)
    for (let index = 0; index < 2; index++) {
      const request = toWorkspaceReadAdapterInput({
        workspace: part.continue, tenantId: openInput.tenantId, userId: openInput.userId,
      }) as CurrentStateWorkspaceReadInput
      const row = (await adapter.read({ ...request, resultFits })).records[0]!
      expect(row).toMatchObject({ continued_part: 'waiting_on_you', since: first.since, as_of: first.as_of })
      part = row.waiting_on_you as typeof part
      // The counters name the whole part on every page, never only the page.
      expect(part).toMatchObject({ question_count: 2, info_count: 1, test_count: 1, total_count: 3 })
      readIds.push(...part.records.map(item => item.id))
    }
    expect(part).toMatchObject({ complete: true, continue: null, delivered_count: 3 })
    expect(readIds).toEqual(['TEST info', 'TEST regular info', 'TEST question'])
  })

  it('names due, age and severity, sorts by due then severity then age, and counts tests as their own group', async () => {
    const { adapter, waiting } = openReader()
    const item = (id: string, extra: Record<string, unknown>) => ({ ...attentionItem, id, ...extra })
    waiting.mockResolvedValue({
      items: [
        item('undated normal older', { kind: 'info', urgency_band: 'normal', metadata: { created_at: '2026-12-01T03:00:00.000Z' } }),
        item('dated later', { kind: 'info', urgency_band: 'low', due_at: '2026-12-20T09:00:00.000Z',
          metadata: { created_at: '2026-12-10T03:00:00.000Z' } }),
        item('dated sooner', { kind: 'info', urgency_band: 'low', due_at: '2026-12-16T09:00:00.000Z',
          metadata: { created_at: '2026-12-14T03:00:00.000Z' } }),
        item('undated high', { kind: 'info', urgency_band: 'high', metadata: { created_at: '2026-12-13T03:00:00.000Z' } }),
        item('task question', { kind: 'task', metadata: { created_at: '2026-12-12T03:00:00.000Z', is_test: true } }),
      ],
      source_status: {},
    })
    vi.useFakeTimers({ now: new Date('2026-12-15T03:00:00.000Z') })
    try {
      const result = await adapter.read(openInput)
      const part = result.records[0]!.waiting_on_you as { records: Record<string, unknown>[]; test_count: number }
      expect(part.records.map(row => row.id))
        .toEqual(['dated sooner', 'dated later', 'undated high', 'undated normal older', 'task question'])
      expect(part.records[0]).toMatchObject({ due: '2026-12-16T09:00:00.000Z', age: 1, severity: 'low',
        is_task_or_decision: false, question: false })
      expect(part.records[2]).toMatchObject({ due: null, age: 2, severity: 'high' })
      expect(part.records[4]).toMatchObject({ due: null, age: 3, severity: null, is_task_or_decision: true, is_test: true })
      expect(part.test_count).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('counts what waits on a task that is closed to AI and shows nothing of it', async () => {
    const { adapter, closedTasks } = openReader()
    closedTasks.mockImplementation(async (_db, _tenant, ids) => new Set(ids))
    const part = (await adapter.read(openInput)).records[0]!.waiting_on_you as { records: { id: string }[]; limitations: string[]; question_count: number }
    expect(part.records.map(row => row.id)).toEqual(['TEST info', 'TEST regular info'])
    expect(JSON.stringify(part)).not.toContain(taskRef)
    expect(part.limitations.join(' ')).toContain('1 more entry waits on tasks that are closed to AI')
  })
})
