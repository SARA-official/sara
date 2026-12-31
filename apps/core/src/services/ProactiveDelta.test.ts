import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'

const tenantId = '81d0c5d3-fd55-4670-a4b7-6a6491dcac54'
const userId = '18dc33a9-0000-4000-8000-000000000001'
const from = '2026-11-03T08:00:00.000Z'
const through = '2026-11-03T09:00:00.000Z'
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const state = vi.hoisted(() => ({
  calendar: [] as Array<Record<string, any>>,
  decisions: [] as Array<Record<string, any>>,
  routines: [] as Array<Record<string, any>>,
  completedPages: [] as Array<Record<string, any>>,
  calls: [] as Array<Record<string, any>>,
  queries: [] as CompiledQuery[],
  failCalendar: false,
  calendarPrevious: [] as Array<{source_ref:string; meaningful_state:string}>,
  calendarPreviousError: null as Error | null,
  mail: [] as Array<Record<string, any>>,
  processedMail: [] as Array<Record<string, any>>,
  idleMailRefs: [] as string[],
  mailListRefs: null as string[] | null,
  mailAssessments: [] as Array<Record<string, any>>,
  mailSources: [] as Array<Record<string, any>>,
  mailArchive: { count: 0, earliest: null as string | null, latest: null as string | null },
  mailAge: null as null | Array<{ old_count: number; has_recent: boolean }>,
  mailWindows: false,
  mailWindowFailure: null as null | { from: string; resumed: boolean },
  mailListUnavailable: false,
  chatRecords: [] as Array<Record<string, any>>,
  chatThreadList: null as null | Array<{ ref: string; updated_at: string }>,
  chatProofMessages: [] as Array<Record<string, any>>,
  chatDispositions: [] as Array<Record<string, any>>,
  chatRead: null as null | ((iteration: number) => Array<Record<string, any>>),
  chatLegacyRefs: [] as string[],
  chatPage: null as null | ((ref: string, resume?: { position?: { at: string; id: string }; revision?: string }) => {
    records: Array<Record<string, any>>; checkpoint?: { position: { at: string; id: string }; revision: string }
  }),
  chatReads: 0,
  knowledge: [] as Array<Record<string, any>>,
}))
vi.mock('./read-adapters/KnowledgeAtomicReadGateway', () => ({ KnowledgeAtomicReadGateway: class {
  async readExactUnitRevisions(scope: object, refs: string[]) {
    const page = await this.read({ ...scope, recentChanges: { unitRefs: refs } })
    return new Map(refs.map(ref => [ref, page.records.some((r: Record<string, unknown>) => r.ref === ref) ? page.revision : null]))
  }
  async read(input: Record<string, any>) {
    return { records: input.recentChanges?.unitRefs
      ? state.knowledge.filter(row => input.recentChanges.unitRefs.includes(row.ref)) : state.knowledge,
      revision: 'knowledge-revision', changesPage: { has_more: false, cursor: null }, omittedCount: 0 }
  }
} }))
vi.mock('./read-adapters/ReadAdapterRegistry', () => ({
  createDefaultReadAdapterRegistry: () => ({}),
  readWorkspaceDomain: vi.fn(async (_registry: unknown, input: Record<string, any>, options?: {
    serverPage?: { resume?: { position?: { at: string; id: string }; revision?: string } }
  }) => {
    const position = options?.serverPage?.resume?.position
    state.calls.push({ ...input, ...(position ? { position } : {}) })
    if (input.domain === 'chat') {
      if (input.readMode === 'thread_recency' && state.chatThreadList) {
        const candidates = state.chatThreadList.filter(row => row.updated_at >= input.dateRange.from &&
          row.updated_at <= input.dateRange.to &&
          (!position || row.updated_at < position.at ||
            (row.updated_at === position.at && row.ref.slice('chat_thread:'.length) < position.id)))
          .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.ref.localeCompare(a.ref))
        const records = candidates.slice(0, input.count)
        const last = records.at(-1)
        const hasMore = candidates.length > records.length
        return { records, meta: { coverage: { has_more: hasMore, predicate_exhausted: !position },
          continuation: { token: hasMore ? 'chat-list-token' : null },
          server_checkpoint: hasMore && last ? { position: { at: last.updated_at, id: last.ref.slice('chat_thread:'.length) } } : null,
          answerability: { answerability: records.length || !position ? 'AUTHORITATIVE' : 'INSUFFICIENT' },
          limitations: [] } }
      }
      if (input.readMode === 'transcript' && state.chatPage) {
        const { records, checkpoint } = state.chatPage(input.recordRef, options?.serverPage?.resume)
        return { records, meta: { coverage: { has_more: Boolean(checkpoint), predicate_exhausted: !checkpoint },
          continuation: { token: checkpoint ? 'chat-transcript-token' : null }, server_checkpoint: checkpoint ?? null,
          answerability: { answerability: 'AUTHORITATIVE' }, limitations: [] } }
      }
      const records = input.readMode === 'thread_recency'
        ? state.chatRecords.map(row => ({ ref: row.ref }))
        : state.chatRead ? state.chatRead(++state.chatReads) : state.chatRecords.filter(row => row.ref === input.recordRef)
      return { records, meta: { coverage: { has_more: false, predicate_exhausted: true },
        continuation: { token: null }, server_checkpoint: null,
        answerability: { answerability: 'AUTHORITATIVE' }, limitations: [] } }
    }
    if (input.domain === 'email') {
      const readList = input.readMode !== 'detail'
      const failure = state.mailWindowFailure
      if (readList && (state.mailListUnavailable ||
          (failure?.from === input.dateRange.from && failure?.resumed === Boolean(position)))) return { records: [], meta: {
        coverage: { has_more: false, predicate_exhausted: false }, continuation: { token: null },
        answerability: { answerability: 'INSUFFICIENT' }, limitations: [] } }
      const positionAfter = (row: Record<string, any>) => !position || row.effective_at < position.at ||
        (row.effective_at === position.at && row.ref.slice(14) < position.id)
      const admitted = readList && input.originalFrom ? state.mail.filter(row =>
        (row.received_at ?? row.sent_at ?? row.effective_at) >= input.originalFrom) : state.mail
      const candidates = state.mailWindows && readList ? admitted.filter(row => row.effective_at >= input.dateRange.from &&
        row.effective_at <= input.dateRange.to && positionAfter(row)).sort((a, b) =>
        b.effective_at.localeCompare(a.effective_at) || b.ref.localeCompare(a.ref)) : admitted
      const records = !readList
        ? state.mail.filter(row => row.ref === input.recordRef && row.readable !== false)
        : (state.mailListRefs ? candidates.filter(row => state.mailListRefs!.includes(row.ref)) : candidates)
          .slice(0, input.count).map(({ ref, effective_at, received_at, sent_at, mail_labels }) =>
            ({ ref, effective_at, received_at, sent_at, mail_labels }))
      const hasMore = readList && state.mailWindows && candidates.length > input.count
      const last = records.at(-1)
      return { records, meta: { coverage: { has_more: hasMore, predicate_exhausted: !hasMore },
        continuation: { token: hasMore ? 'native-mail-cursor' : null },
        server_checkpoint: hasMore ? { position: { at: last!.effective_at, id: last!.ref.slice(14) } } : null,
        answerability: { answerability: 'AUTHORITATIVE' }, limitations: [] } }
    }
    if (state.failCalendar) throw new Error('CALENDAR_UNAVAILABLE')
    const row = state.calendar.find(item => `calendar_event:${item.id}` === input.recordRef)
    return { records: row && row.readable && !row.deleted_at ? [{ ref: input.recordRef,
      title: row.title, status: row.status, starts_at: row.starts_at, ends_at: row.ends_at, ...(row.attendees ? {attendees:row.attendees} : {}) }] : [],
    meta: { coverage: { has_more: false, predicate_exhausted: true }, continuation: { token: null },
      answerability: { answerability: 'AUTHORITATIVE' }, limitations: [] } }
  }),
}))
vi.mock('./read-adapters/BackgroundWorkReadAdapter', async importOriginal => ({
  ...await importOriginal<typeof import('./read-adapters/BackgroundWorkReadAdapter')>(),
  readProcessedMail: async () => state.processedMail,
}))
vi.mock('../ai-employees/canonical/runtime/readWorkingSummary', () => ({
  readSummaryHash: (value: unknown) => JSON.stringify(value),
  snapshotReadSummarySource: async () => ({ source_revision: 'task' }),
  snapshotReadSummarySourceBatch: async (_db: unknown, _scope: unknown, refs: string[]) =>
    new Map(refs.filter(ref => ref.startsWith('task:')).map(ref => [ref, { source_revision: 'task' }])),
}))
vi.mock('./TenantAccessService', () => ({ TenantAccessService: class {
  async resolveTenantContextFresh(input: {requestedTenantId: string}) {
    return { tenantId: input.requestedTenantId, tenantRole: 'user', memberships: [{ tenant_id: input.requestedTenantId }] }
  }
} }))
vi.mock('./retrieval/EmailRetrievalGatewayService', () => ({ EmailRetrievalGatewayService: class {
  async readMessageEvidenceBacking(input: { messageRef: string }) {
    const message = state.mail.find(row => row.ref === input.messageRef && row.readable !== false)
    return message ? { revision: JSON.stringify(message), contentHash: message.body_preview, sourceScope: message.ref } : null
  }
  async messageDetail(input: { messageRef: string }) {
    return { message: state.mail.find(row => row.ref === input.messageRef && row.readable !== false) ?? null }
  }
} }))
vi.mock('./ActiveWorkProjectionService', () => ({
  ActiveWorkProjectionService: class {
    async getCompletedPage(options: Record<string, any>) {
      state.calls.push({ ...options, source: 'completed', completedSource: options.source })
      return state.completedPages[options.cursor ? 1 : 0] ?? { items: state.routines, has_more: false, next_cursor: null }
    }
  },
  decodeCompletedWorkCursor: (cursor?: string) => cursor ? JSON.parse(Buffer.from(cursor.slice(4), 'base64url').toString()) : null,
}))
import { proactiveCalendarState } from './ProactiveCalendarState'
import { captureProactiveSourceInformation, type ProactiveDeltaBatch, type ProactiveSourcePage } from './ProactiveDelta'
import { encodeChatMessageContinuation } from './retrieval/ChatReadGatewayService'
import { formatProactiveWakeText } from './ProactiveWakeText'
import { readWorkspaceDomain } from './read-adapters/ReadAdapterRegistry'
import { ReadCursorStaleError, type ServerReadCheckpoint } from './read-adapters/ReadAdapter'

function database() {
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    state.queries.push(query)
    if (query.sql.includes('AS thread_title')) return { rows: state.chatProofMessages }
    if (query.sql.includes("SELECT DISTINCT message->>'source_ref' AS ref")) return { rows: state.chatLegacyRefs.map(ref => ({ ref })) }
    if (query.sql.includes('AS source_message_ref')) return { rows: state.chatDispositions }
    if (query.sql.includes('proactive_calendar_previous_state')) {
      if (state.calendarPreviousError) throw state.calendarPreviousError
      return { rows: state.calendarPrevious }
    }
    if (query.sql.includes('proactive_mail_archive_count')) return { rows: [state.mailArchive] }
    if (query.sql.includes('proactive_mail_age_coverage')) {
      const rangeCount = (query.sql.split('AS ranges')[0].match(/::int,/g) ?? []).length
      return { rows: state.mailAge ?? Array.from({ length: rangeCount }, () => ({ old_count: 0, has_recent: true })) }
    }
    if (query.sql.includes('proactive_idle_mail_candidates')) return { rows: state.idleMailRefs.map(ref => ({ id: ref.slice(14) })) }
    if (query.sql.includes('proactive_mail_assessment_page')) return { rows: state.mail
      .filter(message => query.parameters.some(value => Array.isArray(value) && value.includes(message.ref.slice(14))) ||
        state.mailAssessments.some(row => row.id === message.ref.slice(14) && row.companion))
      .map(message => {
        const row = state.mailAssessments.find(row => row.id === message.ref.slice(14))
        return { id: message.ref.slice(14), source_hash: 'a'.repeat(64), message_revision: '2026-11-03T08:30:00.000000Z',
          status: null, important: null, urgent: null, needs_decision: null, reason: null, due_at: null,
          companion: false, urgent_total: 0, info_sent: false, ...row,
          header: { sender: message.from_name, subject: message.subject, received_at: message.received_at,
            sent_at: message.sent_at, observed_at: message.effective_at, direction: message.direction, thread_ref: message.thread_ref } }
      }).sort((a, b) => Number(a.companion) - Number(b.companion) ||
        state.mailAssessments.findIndex(row => row.id === a.id) - state.mailAssessments.findIndex(row => row.id === b.id)) }
    if (query.sql.includes('proactive_mail_assessment_source_proof')) return { rows: state.mailSources }
    const inWindow = (at: string) => Date.parse(at) > Date.parse(String(query.parameters[2])) && Date.parse(at) <= Date.parse(String(query.parameters[3]))
    if (query.sql.includes('FROM calendar_event ce')) {
      if (query.sql.includes('ORDER BY ce.updated_at')) {
        const position = query.parameters.find(value => typeof value === 'string' && state.calendar.some(row => row.id === value))
        const rows = state.calendar.filter(row => inWindow(row.at)).filter(row => !position || row.id > String(position))
        return { rows: rows.slice(0, 26) }
      }
      const row = state.calendar.find(item => query.parameters.includes(item.id))
      return { rows: row && row.readable && !row.deleted_at ? [{ at: row.at, source_last_modified_at: null }] : [] }
    }
    if (query.sql.includes('FROM user_notification')) {
      if (query.sql.includes('ORDER BY dismissed_at,id')) {
        const position = query.parameters.find(value => typeof value === 'string' && state.decisions.some(row => row.id === value))
        return { rows: state.decisions.filter(row => row.dismissed_at && inWindow(row.at)).filter(row => !position || row.id > String(position)).slice(0, 26) }
      }
      const row = state.decisions.find(item => query.parameters.includes(item.id) && item.dismissed_at)
      return { rows: row ? [{ id: row.id, title: row.title, href: row.href, at: row.at, original_ref: row.original_ref ?? null }] : [] }
    }
    if (query.sql.includes('FROM automation_run r JOIN automation a')) {
      const row = state.routines.find(item => query.parameters.includes(item.id))
      return { rows: row ? [{ id: row.id, status: 'success', finished_at: row.closed_at, name: row.title, artifact_id: null, summary_text: row.result }] : [] }
    }
    return { rows: [] }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  return new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
}
const settings = (extra: Record<string, boolean> = {}) => ({ thread_id: id(1), session_id: id(2), delta_started_at: from,
  delta_sources: { mail: false, tasks: false, activity: false, knowledge: false, ...extra } }) as never
const batch = (source_pages?: ProactiveDeltaBatch['source_pages']): ProactiveDeltaBatch => ({
  deltas: [], activity_cursor: { at: from, id: id(0) }, capture_anchor: null, source_pages,
})
const event = (n: number, status = 'confirmed') => ({ id: id(n), at: '2026-11-03T08:30:00.000000Z',
  created_at: '2026-11-03T08:30:00.000Z', title: `TEST 9.8 event ${n}`, status,
  starts_at: '2026-12-08T10:00:00Z', ends_at: '2026-12-08T11:00:00Z', readable: true, deleted_at: null })
const routine = (n: number) => ({ id: id(n), source: 'automation_run', title: `TEST 9.8 routine ${n}`,
  result: 'The requested check completed.', closed_at: '2026-11-03T08:40:00.000Z', partial: false, href: '/work?routine=test' })
const decision = (n: number) => ({ id: id(n), title: `TEST 9.8 info ${n}`, href: '/tasks?task=test',
  at: '2026-11-03T08:50:00.000000Z', dismissed_at: '2026-11-03T08:50:00Z', resolved_at: null })

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(through))
  state.calendar = []; state.decisions = []; state.routines = []; state.completedPages = []
  state.calendarPrevious = []; state.calendarPreviousError = null
  state.calls = []; state.queries = []; state.failCalendar = false
  state.mail = []; state.processedMail = []; state.idleMailRefs = []; state.mailListRefs = null; state.mailAssessments = []; state.mailSources = []
  state.mailArchive = { count: 0, earliest: null, latest: null }
  state.mailAge = null
  state.mailWindows = false; state.mailListUnavailable = false; state.mailWindowFailure = null
  state.chatRecords = []; state.chatThreadList = null; state.chatProofMessages = []; state.chatDispositions = []
  state.chatRead = null; state.chatPage = null; state.chatReads = 0; state.chatLegacyRefs = []
  state.knowledge = []
})
afterEach(() => vi.useRealTimers())

it('Carries task reader diagnostics into the unavailable delta', async () => {
  const db = database()
  const readOutcome = { status: 'deadline', retryable: true }
  vi.mocked(readWorkspaceDomain).mockResolvedValueOnce({
    records: [],
    meta: {
      read_outcome: readOutcome,
      answerability: { answerability: 'INSUFFICIENT', reason_code: 'read_deadline_exceeded' },
    },
  } as never)

  const result = await captureProactiveSourceInformation(db, tenantId, userId,
    settings({ tasks: true, calendar: false, routines: false, decisions: false }), batch())
  const delta = result.deltas.find(item => item.source === 'tasks')

  expect(delta).toMatchObject({
    status: 'unavailable',
    error_code: 'PROACTIVE_TASK_READ_UNAVAILABLE',
    refs: [],
  })
  expect(delta?.reader_diagnostics).toEqual({
    read_outcome: readOutcome,
    answerability: 'INSUFFICIENT',
    reason: 'read_deadline_exceeded',
  })
  await db.destroy()
})

describe('9.8 complete source deltas', () => {
  it.each(['inactive', 'superseded', 'contested', 'retracted', 'invalidated', 'expired', 'archived',
    'user_retract', 'user_forget', 'unknown', 'not_current', 'not_yet_valid', undefined, 'active-contested'])
  ('delivers %s knowledge only as a withdrawn ID, preserving the active observation', async status => {
    const db = database()
    const retired = { ref: `atomic_unit:${id(98)}`, status: status === 'active-contested' ? 'active' : status,
      ...(status === 'active-contested' ? { contested: true } : {}),
      label_key: 'person.biography_event', subject_ref: `contact:${id(99)}`, observed_at: from, recorded_at: through,
      value: 'WITHDRAWN FACT', support_state: 'supported', confirmation_state: 'system_confirmed',
      sources: [{ source_ref: `email_message:${id(97)}`, title: 'WITHDRAWN SOURCE', domain: 'email', read_mode: 'detail', record_ref: `email_message:${id(97)}` }] }
    const active = { ...retired, ref: `atomic_unit:${id(100)}`, status: 'active', contested: false,
      value: 'Active fact', sources: [] }
    state.knowledge = [retired, active]
    const result = await captureProactiveSourceInformation(db, tenantId, userId,
      settings({ knowledge: true, calendar: false, routines: false, decisions: false }), batch())
    const [notice, fact] = result.information!.knowledge
    expect(notice).toEqual({ source_ref: retired.ref, source_refs: [retired.ref], observed_at: from,
      change: 'withdrawn', subject: '', content: null, superseding_ref: null })
    expect(fact).toEqual({ source_ref: active.ref, source_refs: [active.ref], original_refs: [], original_sources: [],
      subject: 'person.biography event', subject_ref: active.subject_ref, label_key: active.label_key,
      observed_at: from, recorded_at: through, change: 'recorded', content: active.value, value: active.value,
      support_state: 'supported', confirmation_state: 'system_confirmed', valid_from: null, valid_until: null, superseding_ref: null })
    expect(result.deltas[0]).toMatchObject({ source: 'knowledge', status: 'complete', count: 2 })
    expect(state.queries.some(query => query.sql.includes('proactive_mail_assessment_page'))).toBe(false)
    const text = formatProactiveWakeText({ time_zone: 'Europe/Vienna', information: result.information })
    expect(text).toContain(`Knowledge ${retired.ref}: withdrawn.`)
    expect(text).not.toContain('WITHDRAWN')
    await db.destroy()
  })
  it('delivers a calendar event, routine result and genuine done Info once, then an empty complete window', async () => {
    const db = database()
    state.calendar.push(event(10)); state.routines.push(routine(20)); state.decisions.push(decision(30))
    const first = await captureProactiveSourceInformation(db, tenantId, userId, settings(), batch())
    expect(first.information?.calendar).toMatchObject([{ title: 'TEST 9.8 event 10', change: 'created' }])
    expect(first.information?.routines).toMatchObject([{ title: 'TEST 9.8 routine 20', result: 'The requested check completed.' }])
    expect(first.information?.decisions).toMatchObject([{ title: 'TEST 9.8 info 30', decision: 'done' }])
    expect(first.deltas.map(delta => [delta.source, delta.status, delta.count])).toEqual([
      ['calendar', 'complete', 1], ['routines', 'complete', 1], ['decisions', 'complete', 1],
    ])
    expect(first.source_proofs?.map(proof => proof.ref)).toEqual(expect.arrayContaining([
      `calendar_event:${id(10)}`, `automation_run:${id(20)}`, `user_notification:${id(30)}`,
    ]))
    const second = await captureProactiveSourceInformation(db, tenantId, userId, settings(), batch(first.source_pages))
    expect(second.deltas.every(delta => delta.status === 'complete' && delta.count === 0)).toBe(true)
    expect(state.calls.filter(call => call.source === 'completed').every(call => call.tenantRole === 'user' && call.isPlatformAdmin === false)).toBe(true)
    expect(state.queries.every(query => query.parameters.includes(tenantId) && query.parameters.includes(userId))).toBe(true)
    await db.destroy()
  })
  it('covers updated and cancelled appointments outside the event-time window through calendar/detail', async () => {
    const db = database()
    state.calendar.push({ ...event(11), created_at: '2026-10-01T00:00:00Z' }, event(12, 'cancelled'))
    const result = await captureProactiveSourceInformation(db, tenantId, userId,
      settings({ routines: false, decisions: false }), batch())
    expect(result.information?.calendar?.map(row => row.change)).toEqual(['updated', 'cancelled'])
    expect(state.calls.every(call => call.domain === 'calendar' && call.readMode === 'detail')).toBe(true)
    expect(result.deltas[0]).toMatchObject({ status: 'complete', has_more: false })
    await db.destroy()
  })
  it('keeps an exact change-time/ID continuation and the same window until all calendar rows are consumed', async () => {
    const db = database()
    state.calendar = Array.from({ length: 26 }, (_, i) => event(i + 10))
    const config = settings({ routines: false, decisions: false })
    const first = await captureProactiveSourceInformation(db, tenantId, userId, config, batch())
    expect(first.information?.calendar).toHaveLength(25)
    expect(first.deltas[0]).toMatchObject({ status: 'partial', has_more: true })
    expect(first.source_pages?.calendar.index_position).toEqual({ at: event(34).at, id: id(34) })
    vi.setSystemTime(new Date('2026-11-03T10:00:00Z'))
    const second = await captureProactiveSourceInformation(db, tenantId, userId, config, batch(first.source_pages))
    expect(second.information?.calendar).toHaveLength(1)
    expect(second.deltas[0]).toMatchObject({ status: 'complete', has_more: false, observed_through: through })
    await db.destroy()
  })
  it('reports deleted or NoAI-withdrawn calendar references as omitted without reading their content or claiming complete', async () => {
    const db = database()
    state.calendar.push({ ...event(10), readable: false }, { ...event(11), deleted_at: new Date() })
    const result = await captureProactiveSourceInformation(db, tenantId, userId,
      settings({ routines: false, decisions: false }), batch())
    expect(result.information?.calendar).toEqual([])
    expect(state.calls).toEqual([])
    expect(result.deltas[0]).toMatchObject({ status: 'partial', omitted_count: 2 })
    expect(result.deltas[0].unavailable_records).toEqual([
      { source_ref: `calendar_event:${id(10)}`, reason: 'source_access_withdrawn' },
      { source_ref: `calendar_event:${id(11)}`, reason: 'deleted_source_not_readable' },
    ])
    await db.destroy()
  })
  it('does not treat a system-resolved Info or merely read Info as the user completing it', async () => {
    const db = database()
    state.decisions.push({ ...decision(10), dismissed_at: null, resolved_at: through },
      { ...decision(11), dismissed_at: null, read_at: through }, decision(12))
    const result = await captureProactiveSourceInformation(db, tenantId, userId,
      settings({ calendar: false, routines: false }), batch())
    expect(result.information?.decisions?.map(item => item.source_ref)).toEqual([`user_notification:${id(12)}`])
    const index = state.queries.find(query => query.sql.includes('ORDER BY dismissed_at,id'))!
    expect(index.sql).toContain("type='sara.info'")
    expect(index.sql).not.toContain('resolved_at')
    expect(index.sql).not.toContain('read_at')
    await db.destroy()
  })
  it('retries an unavailable calendar detail in its original window instead of skipping it', async () => {
    const db = database()
    state.calendar.push(event(10)); state.failCalendar = true
    const config = settings({ routines: false, decisions: false })
    const first = await captureProactiveSourceInformation(db, tenantId, userId, config, batch())
    expect(first.deltas[0]).toMatchObject({ status: 'partial', count: 0, has_more: true })
    expect(first.source_pages?.calendar.index_position).toEqual({ at: from, id: '00000000-0000-0000-0000-000000000000' })
    state.failCalendar = false
    vi.setSystemTime(new Date('2026-11-03T10:00:00Z'))
    const second = await captureProactiveSourceInformation(db, tenantId, userId, config, batch(first.source_pages))
    expect(second.deltas[0]).toMatchObject({ status: 'complete', count: 1, has_more: false, observed_through: through })
    await db.destroy()
  })
  it('continues completed-work pages even when one page contains no routine result', async () => {
    const db = database()
    state.routines.push(routine(50))
    const cursor = { since_at: '2026-11-03T09:05:00Z', source: 'automation_run', id: id(40) }
    state.completedPages = [{ items: [{ ...routine(40), closed_at: cursor.since_at }], has_more: true,
      next_cursor: 'cw1.' + Buffer.from(JSON.stringify(cursor)).toString('base64url') },
    { items: [routine(50)], has_more: false, next_cursor: null }]
    const config = settings({ calendar: false, decisions: false })
    const first = await captureProactiveSourceInformation(db, tenantId, userId, config, batch())
    expect(first.deltas[0]).toMatchObject({ count: 0, status: 'partial', has_more: true, next_cursor: cursor })
    const second = await captureProactiveSourceInformation(db, tenantId, userId, config, batch(first.source_pages))
    const calls = state.calls.filter(call => call.source === 'completed')
    expect(calls.every(call => call.tenantId === tenantId && call.userId === userId && call.completedSource === 'automation_run')).toBe(true)
    expect(calls[0]).toMatchObject({ cursor: null })
    expect(calls.at(-1)).toMatchObject({ cursor })
    expect(second.information?.routines).toMatchObject([{ title: 'TEST 9.8 routine 50' }])
    expect(second.deltas[0]).toMatchObject({ count: 1, status: 'complete', has_more: false })
    await db.destroy()
  })
  it('does not read disabled new sources', async () => {
    const db = database()
    const result = await captureProactiveSourceInformation(db, tenantId, userId,
      settings({ calendar: false, routines: false, decisions: false }), batch())
    expect(result.deltas).toEqual([])
    expect(state.calls).toEqual([])
    expect(state.queries).toEqual([])
    await db.destroy()
  })
})

const mail = (n: number) => ({ ref: `email_message:${id(n)}`, effective_at: '2026-11-03T08:30:00.000Z',
  received_at: '2026-11-03T08:30:00.000Z', sent_at: null, direction: 'inbound', from_name: 'TEST sender',
  subject: `TEST 9.14 mail ${n}`, body_preview: 'A source-supported request.', body_truncated: false,
  thread_ref: `email_thread:${id(n + 1000)}` })
const assessmentRow = (n: number, status: 'complete' | 'unavailable' | null = 'complete') => ({
  id: id(n), source_hash: 'a'.repeat(64), message_revision: '2026-11-03T08:30:00.000000Z',
  status, important: status === 'complete' ? true : null, urgent: status === 'complete' ? true : null,
  reason: status === 'complete' ? 'Die Frist läuft morgen ab.' : null,
  needs_decision: status === 'complete' ? true : null, due_at: status === 'complete' ? '2026-11-04T12:00:00Z' : null,
  info_sent: false, companion: false, urgent_total: 0,
})
const mailSettings = () => settings({ mail: true, calendar: false, routines: false, decisions: false })

describe('9.11 mail windows', () => {
  const oldThrough = '2026-11-03T08:45:00.000Z'
  const oldAt = '2026-11-03T08:30:00.000Z'
  const recentAt = '2026-11-03T08:55:00.000Z'
  const nativeMail = (n: number, at: string) => ({ ...mail(n), effective_at: at })
  const legacy = { from, through: oldThrough, cursor: 'old-mail-page', mail_date_basis: 'ingested_at' as const,
    checkpoint: { position: { at: oldAt, id: id(51) } } as ServerReadCheckpoint }
  const listCalls = () => state.calls.filter(call => call.domain === 'email' && call.readMode === 'list')
  const install = (rows: ReturnType<typeof mail>[]) => {
    state.mailWindows = true
    state.mail = rows
    state.mailSources = rows.map(row => assessmentRow(Number(row.ref.slice(-12)), null))
  }
  const capture = (db: ReturnType<typeof database>, mailPage: ProactiveSourcePage = legacy) =>
    captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch({ mail: mailPage }))

  it('delivers all 57 fresh mails before spending 50 deliveries across earlier windows', async () => {
    const db = database()
    const middle = '2026-11-03T08:35:00.000Z'
    const newerBacklog = { from: middle, through: oldThrough, cursor: null }
    const olderBacklog = { ...legacy, through: middle }
    const previous = { ...newerBacklog, mail_date_basis: legacy.mail_date_basis, open_windows: [newerBacklog, olderBacklog] }
    install([
      ...Array.from({ length: 57 }, (_, i) => nativeMail(i + 100, recentAt)),
      ...Array.from({ length: 31 }, (_, i) => nativeMail(i + 200, '2026-11-03T08:40:00.000Z')),
      ...Array.from({ length: 30 }, (_, i) => nativeMail(i + 20, oldAt)),
    ])
    const first = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch({ mail: previous }))
    const saved = first.source_pages!.mail
    expect(listCalls().map(call => [call.dateRange.from, call.count])).toEqual([
      [oldThrough, 25], [oldThrough, 25], [oldThrough, 25], [middle, 25], [middle, 25], [from, 19],
    ])
    expect(first.information?.mail.map(item => item.source_ref)).toEqual([
      ...Array.from({ length: 57 }, (_, i) => mail(156 - i).ref),
      ...Array.from({ length: 31 }, (_, i) => mail(230 - i).ref),
      ...Array.from({ length: 19 }, (_, i) => mail(49 - i).ref),
    ])
    expect(saved).toMatchObject({ from: oldThrough, through, cursor: null, open_windows: [
      { from, through: middle, checkpoint: { position: { at: oldAt, id: id(31) } } },
    ] })
    expect(first.deltas[0]).toMatchObject({ count: 107, open_window_count: 1, open_windows_oldest_from: from })

    const nextThrough = '2026-11-03T09:15:00.000Z'
    vi.setSystemTime(new Date(nextThrough))
    state.calls = []
    install([...state.mail as ReturnType<typeof mail>[], nativeMail(300, '2026-11-03T09:01:00.000Z')])
    const second = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch(first.source_pages))
    expect(listCalls().map(call => [call.dateRange.from, call.position?.id ?? null, call.count])).toEqual([
      [through, null, 25], [from, id(31), 25],
    ])
    expect(second.information?.mail.map(item => item.source_ref)).toEqual([
      mail(300).ref,
      ...Array.from({ length: 11 }, (_, i) => mail(30 - i).ref),
    ])
    expect(second.source_pages?.mail).toMatchObject({ from: through, through: nextThrough, cursor: null, open_windows: [] })
    expect(second.deltas[0]).toMatchObject({ count: 12, open_window_count: 0, open_windows_oldest_from: null })
    await db.destroy()
  })

  it('Counts expired mail and retires its window without opening a rejected or expired original', async () => {
    const db = database()
    const cut = '2026-11-03T08:30:00.000Z'
    const justBefore = '2026-11-03T08:29:59.999Z'
    const expiresBeforeNextWake = '2026-11-03T08:32:00.000Z'
    const wakeAt = '2026-11-10T08:30:00.000Z'
    const archiveWindow = { from, through: oldAt, cursor: null }
    const mixedWindow = { from: oldAt, through: oldThrough, cursor: null }
    const previous = { ...mixedWindow, open_windows: [mixedWindow, archiveWindow] }
    vi.setSystemTime(new Date(wakeAt))
    install([
      { ...nativeMail(200, '2026-11-10T08:00:00.000Z'), received_at: '2026-11-10T07:59:00.000Z' },
      { ...nativeMail(201, '2026-11-10T08:01:00.000Z'), received_at: justBefore },
      { ...nativeMail(100, '2026-11-03T08:43:00.000Z'), received_at: cut },
      { ...nativeMail(101, '2026-11-03T08:42:00.000Z'), received_at: expiresBeforeNextWake },
      { ...nativeMail(102, '2026-11-03T08:40:00.000Z'), received_at: justBefore },
      ...['spam', 'drop', 'quarantine'].map((label, index) => ({
        ...nativeMail(103 + index, '2026-11-03T08:37:00.000Z'), received_at: cut, mail_labels: [label],
      })),
      { ...nativeMail(106, '2026-11-03T08:29:00.000Z'), received_at: justBefore },
    ])
    state.mailAge = [{ old_count: 1, has_recent: true }, { old_count: 1, has_recent: true },
      { old_count: 1, has_recent: false }]
    const result = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch({ mail: previous }))
    expect(result.information?.mail.map(item => item.source_ref)).toEqual([mail(200).ref, mail(100).ref, mail(101).ref])
    expect(result.deltas[0]).toMatchObject({ older_mail_count: 3, older_mail_before: cut, open_window_count: 0 })
    expect(listCalls().map(call => call.dateRange.from)).toEqual([oldThrough, oldAt])
    const sql = state.queries.find(query => query.sql.includes('proactive_mail_age_coverage'))!
    expect(sql.sql).toContain('policy.no_ai_usage')
    expect(sql.parameters).toContain(cut)
    const wake = formatProactiveWakeText({ deltas: result.deltas, information: result.information })
    expect(wake).toContain('Mail older than 7 days: 3 counted and set aside.')
    expect(wake).toContain(`workspace_read domain=email read_mode=list with date_range.to=${cut}`)
    for (const n of [102, 103, 104, 105, 106, 201]) {
      expect(wake).not.toContain(mail(n).ref)
      expect(state.calls.some(call => call.readMode === 'detail' && call.recordRef === mail(n).ref)).toBe(false)
    }

    vi.setSystemTime(new Date('2026-11-10T08:33:00.000Z'))
    state.calls = []
    const retry = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), { ...result, retry_of: id(90) })
    expect(retry.information?.mail.map(item => item.source_ref)).toEqual([mail(200).ref])
    expect(retry.deltas[0]).toMatchObject({ older_mail_count: 5, count: 1 })
    expect(retry.source_proofs?.map(proof => proof.ref)).toEqual([mail(200).ref])
    expect(listCalls()).toEqual([])
    await db.destroy()
  })

  it('keeps new mail and its proofs when an open window fails, then replays those admitted facts on a failed wake', async () => {
    const db = database()
    install([nativeMail(60, recentAt), nativeMail(20, oldAt)])
    state.mailWindowFailure = { from, resumed: true }
    const first = await capture(db)
    expect(first.information?.mail.map(item => item.source_ref)).toEqual([mail(60).ref])
    expect(first.source_proofs?.map(proof => proof.ref)).toEqual([mail(60).ref])
    expect(first.source_pages?.mail).toMatchObject({ from: oldThrough, through, cursor: null, open_windows: [legacy] })
    expect(first.deltas[0]).toMatchObject({ status: 'partial', count: 1, has_more: true, open_window_count: 1,
      open_windows_oldest_from: from, open_window_error: 'PROACTIVE_MAIL_READ_UNAVAILABLE' })
    state.calls = []
    const retried = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), { ...first, retry_of: id(90) })
    expect(retried.information?.mail).toEqual(first.information?.mail)
    expect(retried.source_pages).toEqual(first.source_pages)
    expect(listCalls()).toEqual([])
    await db.destroy()
  })

  it('leaves the saved state and proofs untouched when the second fresh page fails', async () => {
    const db = database()
    install(Array.from({ length: 30 }, (_, i) => nativeMail(i + 100, recentAt)))
    state.mailWindowFailure = { from: oldThrough, resumed: true }
    const result = await capture(db)
    expect(listCalls().map(call => call.dateRange.from)).toEqual([oldThrough, oldThrough])
    expect(result.information?.mail).toEqual([])
    expect(result.source_proofs).toEqual([])
    expect(result.source_pages?.mail).toEqual(legacy)
    expect(result.deltas[0]).toMatchObject({ status: 'unavailable', count: null, open_window_count: 1,
      open_windows_oldest_from: from, error_code: 'PROACTIVE_MAIL_READ_UNAVAILABLE' })
    await db.destroy()
  })

  it('Closes an empty fresh mail window with partial mailbox coverage', async () => {
    const db = database()
    const coverage = { has_more: false, predicate_exhausted: false, negative_claims_allowed: false }
    const limitation = "1 of the acting user's own mailbox(es) are not active (disconnected, paused or in error), so their mail was not read. This read is partial and supports no claim that something is absent."
    vi.mocked(readWorkspaceDomain).mockResolvedValueOnce({ records: [], meta: {
      coverage, continuation: { token: null }, server_checkpoint: null,
      answerability: { answerability: 'INSUFFICIENT', reason_code: 'empty_without_negative_claim' },
      limitations: [limitation],
    } } as never)
    try {
      const result = await capture(db, { ...legacy, cursor: null, checkpoint: null })
      expect(result.deltas[0]).toMatchObject({
        source: 'mail', status: 'partial', count: 0, refs: [], unreadable_refs: [],
        reader_coverage: coverage, reader_limitations: [limitation],
      })
      expect(result.source_pages?.mail).toMatchObject({ from: oldThrough, through, cursor: null, open_windows: [] })
      expect(formatProactiveWakeText({ ...result, time_zone: 'Europe/Vienna' }).split('\n')).toContain(limitation)
    } finally {
      await db.destroy()
    }
  })

  it.each([
    { read_outcome: { status: 'deadline' }, answerability: 'USEFUL_PARTIAL', reason_code: null },
    { read_outcome: { status: 'deadline' }, answerability: 'INSUFFICIENT', reason_code: 'empty_without_negative_claim' },
    { read_outcome: null, answerability: 'INSUFFICIENT', reason_code: 'requested_predicate_unserved' },
  ])('9.11 S21 carries $answerability mail reader diagnostics into the unavailable delta', async failure => {
    const db = database()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(readWorkspaceDomain).mockResolvedValueOnce({ records: [], meta: {
      coverage: { has_more: false, predicate_exhausted: false },
      answerability: { answerability: failure.answerability, reason_code: failure.reason_code },
      read_outcome: failure.read_outcome,
    } } as never)
    const diagnostics = { ...failure, window: { from: oldThrough, through, fresh: true } }
    try {
      const result = await capture(db)
      expect(result.deltas[0]).toMatchObject({
        source: 'mail', status: 'unavailable', count: null, error_code: 'PROACTIVE_MAIL_READ_UNAVAILABLE',
        reader_diagnostics: diagnostics,
      })
      expect(result.source_pages?.mail).toEqual(legacy)
      expect(warn.mock.calls.filter(([message]) => message === '[Proactive mail read unavailable]'))
        .toEqual([['[Proactive mail read unavailable]', JSON.stringify(diagnostics)]])
      const wake = formatProactiveWakeText({ ...result, time_zone: 'UTC' })
      expect(wake).toContain(`Mail reader failure. Read outcome ${failure.read_outcome?.status ?? 'none reported'}. ` +
        `Answerability ${failure.answerability}. Reason code ${failure.reason_code ?? 'none reported'}. ` +
        'The fresh window ran from 3 Nov 2026, 09:45:00 through 3 Nov 2026, 10:00:00 (Vienna).')
    } finally {
      warn.mockRestore()
      await db.destroy()
    }
  })
})

describe('Archive mail', () => {
  it('counts the fresh and inherited ingestion windows once and previews urgent mail only in the fresh window', async () => {
    const db = database()
    const oldThrough = '2026-11-03T08:45:00.000Z'
    const latestArchive = '2026-11-03T07:45:00.000Z'
    const earliestArchive = '2026-10-25T10:00:00.000Z'
    const earlierPage = { from, through: oldThrough, cursor: 'older-page', mail_date_basis: 'ingested_at' as const,
      checkpoint: { position: { at: '2026-11-03T08:31:00.000Z', id: id(99) } } as ServerReadCheckpoint }
    state.mailWindows = true
    state.mail = [
      { ...mail(20), effective_at: '2026-11-03T08:56:00.000Z', received_at: from },
      { ...mail(21), effective_at: '2026-11-03T08:55:00.000Z', received_at: latestArchive },
      { ...mail(22), received_at: null, sent_at: earliestArchive },
    ]
    state.mailSources = [assessmentRow(20)]
    state.mailArchive = { count: 2, earliest: earliestArchive, latest: latestArchive }
    state.mailWindowFailure = { from, resumed: true }

    const first = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch({ mail: earlierPage }))
    expect(first.information?.mail.map(item => item.source_ref)).toEqual([mail(20).ref])
    expect(first.deltas[0]).toMatchObject({ archive_count: 2, archive_from: earliestArchive, archive_to: latestArchive,
      open_window_count: 1, open_windows_oldest_from: from })
    const archiveQuery = state.queries.find(query => query.sql.includes('proactive_mail_archive_count'))!
    expect(archiveQuery.parameters.slice(-5)).toEqual([from, oldThrough, through, from, oldThrough])
    expect(archiveQuery.sql).toContain('policy.no_ai_usage OR policy.deleted_at IS NOT NULL')
    const wake = formatProactiveWakeText({ time_zone: 'Europe/Vienna', deltas: first.deltas, information: first.information })
    expect(wake).toContain('Archive mail stored in this window, not listed: 2 mails originally dated')
    expect(wake).toContain('Readable: workspace_read domain=email read_mode=list with date_range.')
    expect(wake).toContain('Backlog: 1 open windows, oldest from')
    expect(wake).toContain('the next wakes continue them.')
    expect(wake).not.toContain(mail(21).ref)
    expect(wake).not.toContain(mail(22).ref)

    vi.setSystemTime(new Date('2026-11-03T09:15:00.000Z'))
    state.mailWindowFailure = null
    state.mail.push({ ...mail(23), effective_at: '2026-11-03T09:01:00.000Z' })
    state.mailSources.push(assessmentRow(23))
    state.mailArchive = { count: 0, earliest: null, latest: null }
    state.queries = []
    const second = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch(first.source_pages))
    expect(second.information?.mail.map(item => item.source_ref)).toEqual([mail(23).ref])
    expect(second.deltas[0]).toMatchObject({ archive_count: 0, archive_from: null, archive_to: null, open_window_count: 0 })
    expect(state.queries.find(query => query.sql.includes('proactive_mail_archive_count'))?.parameters.slice(-3))
      .toEqual([from, through, '2026-11-03T09:15:00.000Z'])
    const assessmentQueries = state.queries.filter(query => query.sql.includes('proactive_mail_assessment_page'))
    expect(assessmentQueries).toHaveLength(2)
    expect(assessmentQueries[0].parameters).toEqual(expect.arrayContaining([through, '2026-11-03T09:15:00.000Z']))
    expect(assessmentQueries[1].parameters).not.toContain(oldThrough)
    await db.destroy()
  })
})

describe('9.14 mail assessment capture', () => {
  it('refreshes only an unavailable source on a failed-wake retry, preserving all admitted facts and positions', async () => {
    const db = database()
    state.mail = [mail(20)]; state.mailAssessments = [assessmentRow(20)]; state.mailSources = [assessmentRow(20)]
    const task = { source_ref: `task:${id(30)}`, source_refs: [`task:${id(30)}`], observed_at: from,
      title: 'Already captured', change: 'record_updated' as const, status: 'open', due_at: null, assignee: null, description: null }
    const retained = { ...batch({ tasks: { from, through, cursor: 'retained-task-position' } }), retry_of: id(40),
      deltas: [{ source: 'mail', status: 'unavailable', error_code: 'PROACTIVE_MAIL_READ_UNAVAILABLE' },
        { source: 'tasks', status: 'complete', count: 1 }],
      information: { mail: [], tasks: [task], knowledge: [], chats: [] },
      source_proofs: [{ ref: task.source_ref, snapshot: { revision: 'captured' } },
        { ref: mail(20).ref, snapshot: { revision: 'stale-partial-read' } }],
    }
    const before = structuredClone(retained)
    const result = await captureProactiveSourceInformation(db, tenantId, userId,
      settings({ mail: true, tasks: true, activity: true, knowledge: true }), retained)
    expect(result.deltas.find(delta => delta.source === 'mail')).toMatchObject({ status: 'complete', count: 1, refreshed_on_retry: true })
    expect(result.information?.mail[0].content).toBe(mail(20).body_preview)
    expect(result.information?.tasks).toEqual([task])
    expect(result.source_pages?.tasks).toEqual(retained.source_pages?.tasks)
    expect(result.source_proofs).toContainEqual(retained.source_proofs[0])
    expect(result.source_proofs?.filter(proof => proof.ref === mail(20).ref)).toHaveLength(1)
    expect(result.source_proofs).not.toContainEqual(retained.source_proofs[1])
    expect(result.activity_cursor).toEqual(retained.activity_cursor)
    expect(result.retry_of).toBe(retained.retry_of)
    expect(state.calls.every(call => call.domain === 'email')).toBe(true)
    expect(retained).toEqual(before)
    await db.destroy()
  })

  it('keeps a retry source unavailable if its fresh read still fails, without advancing its cursor', async () => {
    const db = database(); state.mailListUnavailable = true
    const page = { from, through, cursor: null }
    const retained = { ...batch({ mail: page }), retry_of: id(40),
      deltas: [{ source: 'mail', status: 'unavailable', error_code: 'PROACTIVE_MAIL_READ_UNAVAILABLE' }] }
    const result = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), retained)
    expect(result.deltas).toEqual([expect.objectContaining({ source: 'mail', status: 'unavailable', count: null,
      error_code: 'PROACTIVE_MAIL_READ_UNAVAILABLE', refreshed_on_retry: true })])
    expect(result.source_pages?.mail).toEqual(page)
    expect(state.calls).toHaveLength(1)
    await db.destroy()
  })

  it('does not reread already admitted source pages on a retry', async () => {
    const db = database()
    const retained = { ...batch(), retry_of: id(40), deltas: [{ source: 'mail', status: 'complete', count: 0 }] }
    expect(await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), retained)).toBe(retained)
    expect(state.calls).toHaveLength(0)
    await db.destroy()
  })

  it('captures late-ingested mail on the local ingestion axis, retaining its original received time', async () => {
    const db = database()
    const lateWindow = '2026-11-03T08:20:00.000Z'
    const received = '2026-11-03T08:05:00.000Z'
    state.mail = [{ ...mail(20), received_at: received, source_projection: 'wake_preview' }]
    state.mailAssessments = [assessmentRow(20)]
    state.mailSources = [assessmentRow(20)]
    const result = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(),
      batch({ mail: { from, through: lateWindow, cursor: null } }))
    expect(state.calls.find(call => call.domain === 'email' && call.readMode === 'list'))
      .toMatchObject({ dateBasis: 'ingested_at', originalFrom: from, dateRange: { from: lateWindow, to: through } })
    expect(state.calls.filter(call => call.domain === 'email' && call.readMode === 'detail'))
      .toEqual(expect.arrayContaining([expect.objectContaining({ sourceDisclosure: true })]))
    expect(result.information?.mail[0]?.received_at).toBe(received)
    expect(result.information?.mail[0]?.content).toBe(mail(20).body_preview)
    expect(result.information?.mail[0]?.content_truncated).toBe(true)
    expect(result.source_pages?.mail.mail_date_basis).toBe('ingested_at')
    await db.destroy()
  })
  it('restarts a pending received-time page on the same ingestion window during upgrade', async () => {
    const db = database()
    const oldThrough = '2026-11-03T08:55:00.000Z'
    const result = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch({
      mail: { from, through: oldThrough, cursor: 'old-received-page', checkpoint: { native: 'old' } as never },
    }))
    expect(state.calls.filter(call => call.readMode === 'list').map(call => call.dateRange)).toEqual([
      { from: oldThrough, to: through }, { from, to: oldThrough },
    ])
    expect(result.deltas[0].restart_notice).toBeTruthy()
    expect(result.source_pages?.mail).toMatchObject({ mail_date_basis: 'ingested_at', cursor: null })
    await db.destroy()
  })
  it('bundles complete, pending and Info-sent facts in one assessment SELECT for the native page', async () => {
    const db = database()
    state.mail = [mail(20), mail(21), mail(22)]
    state.mailAssessments = [assessmentRow(20), assessmentRow(21, null), { ...assessmentRow(22), info_sent: true }]
    state.mailSources = state.mailAssessments.map(row => ({ id: row.id, source_hash: row.source_hash, message_revision: row.message_revision }))
    const result = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch())
    expect(result.information?.mail.map(row => row.assessment)).toEqual([
      { status: 'complete', important: true, urgent: true, reason: 'Die Frist läuft morgen ab.', needs_decision: true,
        due_at: '2026-11-04T12:00:00.000Z', info_sent: false },
      { status: 'complete', important: true, urgent: true, reason: 'Die Frist läuft morgen ab.', needs_decision: true,
        due_at: '2026-11-04T12:00:00.000Z', info_sent: true },
      { status: 'pending', important: null, urgent: null, reason: null, needs_decision: null, due_at: null, info_sent: false },
    ])
    const queries = state.queries.filter(query => query.sql.includes('proactive_mail_assessment_page'))
    expect(queries).toHaveLength(1)
    expect(queries[0].sql).toContain('assessment.source_hash=current_ref.source_hash')
    expect(queries[0].sql).toContain('assessment.user_id=message.user_id')
    expect(queries[0].sql).toContain('mailbox_read_setting')
    expect(queries[0].sql).toContain('account.deleted_at IS NULL')
    expect(queries[0].sql).toContain('policy.no_ai_usage')
    expect(queries[0].sql).not.toMatch(/message\.(body|snippet)/)
    expect(queries[0].parameters).toEqual(expect.arrayContaining([tenantId, userId]))
    expect(result.deltas[0]).toMatchObject({ source: 'mail', status: 'complete', count: 3, has_more: false })
    await db.destroy()
  })

  it('keeps unavailable distinct from pending and never turns either into negative booleans', async () => {
    const db = database()
    state.mail = [mail(20), mail(21)]
    state.mailAssessments = [assessmentRow(20, 'unavailable')]
    state.mailSources = [assessmentRow(20), assessmentRow(21)].map(row => ({ id: row.id, source_hash: row.source_hash, message_revision: row.message_revision }))
    const result = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch())
    expect(result.information?.mail.map(row => [row.assessment?.status, row.assessment?.important, row.assessment?.urgent]))
      .toEqual([['unavailable', null, null], ['pending', null, null]])
    await db.destroy()
  })

  it.each(['source_hash', 'message_revision'])('withholds a complete hint if its %s changed at final source proof', async key => {
    const db = database()
    state.mail = [mail(20)]
    state.mailAssessments = [assessmentRow(20)]
    state.mailSources = [{ ...assessmentRow(20), [key]: key === 'source_hash' ? 'b'.repeat(64) : through }]
    const result = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch())
    expect(result.information?.mail[0].assessment).toMatchObject({ status: 'pending', important: null, urgent: null, reason: null })
    expect(result.information?.mail[0].content).toBe('')
    expect(result.information?.mail[0].processing).toBeUndefined()
    expect(result.information?.mail[0].mail_tier?.tier).toBe(2)
    await db.destroy()
  })

  it('includes both urgent companions outside the native ingestion selection, three times', async () => {
    const db = database()
    state.mail = Array.from({ length: 8 }, (_, i) => mail(i + 20))
    state.mailListRefs = state.mail.slice(0, 5).map(row => row.ref)
    state.mailAssessments = [20, 21, 22, 23, 24].map(n => ({ ...assessmentRow(n), important: false, urgent: false, needs_decision: false, urgent_total: 2 }))
      .concat([27, 26].map(n => ({ ...assessmentRow(n), companion: true, urgent_total: 2 })))
    state.mailSources = state.mailAssessments.map(row => ({ id: row.id, source_hash: row.source_hash, message_revision: row.message_revision }))
    for (let repeat = 0; repeat < 3; repeat++) {
      const result = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch())
      expect(result.information?.mail.map(row => row.source_ref)).toEqual([27, 26, 20, 21, 22, 23, 24].map(n => `email_message:${id(n)}`))
      expect(new Set(result.information?.mail.map(row => row.source_ref)).size).toBe(7)
      expect(result.deltas[0]).toMatchObject({ source: 'mail', status: 'complete', count: 5, has_more: false,
        urgent_companion_count: 2, urgent_remainder_count: 0, urgent_omitted_count: 0, next_cursor: null })
      expect(result.source_pages?.mail).toEqual({ from, through, mail_date_basis: 'ingested_at', mail_original_from: from,
        cursor: null, open_windows: [] })
      expect(result.source_proofs?.map(proof => proof.ref)).toEqual(expect.arrayContaining([`email_message:${id(27)}`, `email_message:${id(26)}`]))
    }
    expect(state.queries.filter(query => query.sql.includes('proactive_mail_assessment_page'))).toHaveLength(3)
    await db.destroy()
  })


  it('reads body text only for tier 1, keeps all native refs, and sorts tiers 2/3 by Lane-D importance', async () => {
    const db = database()
    state.mail = [20, 21, 22, 23, 24].map(n => mail(n))
    const processing = (band: string, automated = false) => ({ precheck: null,
      spam: { score: null, required_score: null, action: null }, auto_generated: automated, own_sender: false,
      deterministic: { importance_band: band, importance_score: 0, urgency_band: 'low', urgency_score: 0 } })
    state.mailAssessments = [
      { ...assessmentRow(20), important: false, urgent: false, needs_decision: false, processing: processing('low') },
      { ...assessmentRow(21), processing: processing('low') },
      { ...assessmentRow(22), important: false, urgent: false, needs_decision: false, processing: processing('high') },
      { ...assessmentRow(23), important: false, urgent: false, needs_decision: false, processing: processing('low', true) },
      { ...assessmentRow(24), important: false, urgent: false, needs_decision: false, processing: processing('high', true) },
    ]
    state.mailSources = state.mailAssessments
    const result = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch())
    expect(result.information?.mail.map(row => row.source_ref)).toEqual([21, 22, 20, 24, 23].map(n => `email_message:${id(n)}`))
    expect(result.information?.mail.map(row => row.mail_tier?.tier)).toEqual([1, 2, 2, 3, 3])
    for (const row of result.information!.mail) expect({ tier: row.tier, subclass: row.subclass, hard_rejected: row.hard_rejected }).toEqual(row.mail_tier)
    expect(state.calls.filter(call => call.domain === 'email' && call.readMode === 'detail').map(call => call.recordRef))
      .toEqual([`email_message:${id(21)}`, `email_message:${id(21)}`])
    expect(result.information?.mail.map(row => row.content)).toEqual([mail(21).body_preview, '', '', '', ''])
    expect(new Set(result.source_proofs?.map(row => row.ref))).toEqual(new Set(state.mail.map(row => row.ref)))
    expect(result.deltas[0]).toMatchObject({ status: 'complete', count: 5, has_more: false })
    await db.destroy()
  })

  it('withholds an unreadable tier-2 mail, discloses the gap and advances its native cursor', async () => {
    const db = database()
    state.mail = [{ ...mail(20), readable: false }]
    state.mailAssessments = [{ ...assessmentRow(20), important: false, urgent: false, needs_decision: false }]
    state.mailSources = state.mailAssessments
    const result = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch())
    expect(result.information?.mail).toEqual([])
    expect(result.deltas[0]).toMatchObject({ status: 'partial', unreadable_count: 1,
      unreadable_refs: [expect.objectContaining({ source_ref: mail(20).ref, error_code: 'PROACTIVE_MAIL_SOURCE_WITHDRAWN' })] })
    expect(result.source_pages?.mail).toMatchObject({ cursor: null, mail_date_basis: 'ingested_at' })
    expect(state.calls.filter(call => call.readMode === 'detail')).toEqual([])
    await db.destroy()
  })


  it('withholds processed mail in three following captures, reopens on a new thread mail, and allows failed-wake retry', async () => {
    const db = database()
    state.mail = [mail(20)]
    state.mailAssessments = [assessmentRow(20)]
    state.mailSources = state.mailAssessments
    state.processedMail = [{ ref: `email_message:${id(20)}`, changed_since: false }]
    for (let repeat = 0; repeat < 3; repeat++) {
      const result = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch())
      expect(result.information?.mail).toEqual([])
      expect(result.processed_mail_count).toBe(1)
      expect(result.deltas[0]).toMatchObject({ count: 0, examined_count: 1, processed_on_page_count: 1, has_more: false })
    }
    state.processedMail[0].changed_since = true
    expect((await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch())).information?.mail).toHaveLength(1)
    state.processedMail[0].changed_since = false
    const retried = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), {
      ...batch(), retry_of: id(90), deltas: [{ source: 'mail', status: 'unavailable' }],
    })
    expect(retried.information?.mail).toHaveLength(1)
    await db.destroy()
  })


  it('Reads exactly three old newsletters, labels excerpts and offers none after a completed wake, three times', async () => {
    const db = database()
    state.mail = [20, 21, 22].map(n => ({ ...mail(n), body_preview: 'Newsletter fact. '.repeat(200) }))
    state.mailListRefs = []
    state.idleMailRefs = state.mail.map(row => row.ref)
    state.mailAssessments = [20, 21, 22].map(n => ({ ...assessmentRow(n), important: false, urgent: false, needs_decision: false,
      processing: { precheck: null, spam: { score: 0, required_score: 15, action: 'no action' }, auto_generated: true, own_sender: false } }))
    state.mailSources = state.mailAssessments
    const first = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch())
    expect(first.information?.mail).toEqual([])
    expect(first.information?.idle_mail?.map(row => row.source_ref)).toEqual(state.idleMailRefs)
    expect(first.information?.idle_mail?.every(row => row.content.length === 1500 && row.content_truncated)).toBe(true)
    state.processedMail = state.idleMailRefs.map(ref => ({ ref, changed_since: false }))
    for (let repeat = 0; repeat < 3; repeat++) {
      state.calls = []
      const result = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch())
      expect(result.information?.idle_mail).toEqual([])
      expect(state.calls.filter(call => call.readMode === 'detail')).toHaveLength(0)
    }
    await db.destroy()
  })

  it.each(['disabled', 'tier-2 mail'] as const)('9.14 S5 does not read idle candidates with %s', async cause => {
    const db = database()
    state.mail = [mail(20)]
    state.mailAssessments = [{ ...assessmentRow(20), important: false, urgent: false, needs_decision: false }]
    state.mailSources = state.mailAssessments
    state.mailListRefs = cause === 'disabled' ? [] : [state.mail[0].ref]
    const result = await captureProactiveSourceInformation(db, tenantId, userId,
      { ...mailSettings() as object, ...(cause === 'disabled' ? { idle_reading: { enabled: false, max_items: 3 } } : {}) } as never, batch())
    expect(result.information?.idle_mail).toEqual([])
    expect(state.queries.filter(query => query.sql.includes('proactive_idle_mail_candidates'))).toHaveLength(0)
    await db.destroy()
  })

  it('preserves the urgent companion preview and discloses candidates beyond it', async () => {
    const db = database()
    state.mail = Array.from({ length: 20 }, (_, i) => mail(i + 20))
    state.mailListRefs = state.mail.slice(0, 5).map(row => row.ref)
    state.mailAssessments = [20, 21, 22, 23, 24].map(n => ({ ...assessmentRow(n), important: false, urgent: false, needs_decision: false, urgent_total: 15 }))
      .concat(Array.from({ length: 10 }, (_, i) => ({ ...assessmentRow(39 - i), companion: true, urgent_total: 15 })))
    state.mailSources = state.mailAssessments.map(row => ({ id: row.id, source_hash: row.source_hash, message_revision: row.message_revision }))
    const result = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch())
    expect(result.information?.mail).toHaveLength(15)
    expect(result.deltas[0]).toMatchObject({ count: 5, status: 'complete', has_more: false, next_cursor: null,
      urgent_companion_count: 10, urgent_remainder_count: 5, urgent_omitted_count: 0 })
    expect(result.source_pages?.mail.open_windows).toEqual([])
    const query = state.queries.find(query => query.sql.includes('proactive_mail_assessment_page'))!
    expect(query.sql).toContain('ORDER BY effective_at DESC,id DESC LIMIT 10')
    expect(query.sql).toContain('NOT(id=ANY(')
    expect(query.sql).toContain('(SELECT count(*) FROM urgent)')
    expect(query.sql).toMatch(/message\.ingested_at > \$\d+::timestamptz\s+AND message\.ingested_at <= \$\d+::timestamptz/)
    expect(query.sql).toMatch(/COALESCE\(message\.received_at,message\.sent_at,message\.ingested_at\) >= \$\d+::timestamptz/)
    expect(query.parameters).toEqual(expect.arrayContaining([from, through]))
    await db.destroy()
  })

  it.each(['canonical_denied', 'hash_changed'])('does not disclose urgent candidate content or hints when %s after selection', async cause => {
    const db = database()
    state.mail = [mail(20), mail(21), mail(22), mail(23), mail(24), { ...mail(25), readable: cause !== 'canonical_denied' }]
    state.mailListRefs = state.mail.slice(0, 5).map(row => row.ref)
    state.mailAssessments = [20, 21, 22, 23, 24].map(n => ({ ...assessmentRow(n), important: false, urgent: false, needs_decision: false, urgent_total: 1 }))
      .concat([{ ...assessmentRow(25), companion: true, urgent_total: 1 }])
    state.mailSources = state.mailAssessments.map(row => ({ id: row.id, source_hash: row.id === id(25) && cause === 'hash_changed' ? 'b'.repeat(64) : row.source_hash,
      message_revision: row.message_revision }))
    const result = await captureProactiveSourceInformation(db, tenantId, userId, mailSettings(), batch())
    expect(result.information?.mail.map(row => row.subject)).not.toContain(mail(25).subject)
    expect(result.information?.mail).toHaveLength(5)
    expect(result.deltas[0]).toMatchObject({ status: cause === 'canonical_denied' ? 'partial' : 'complete', count: 5, has_more: false,
      urgent_companion_count: 0, urgent_remainder_count: 1, urgent_omitted_count: 1, next_cursor: null })
    await db.destroy()
  })

})


describe('9.8cont calendar continuity',()=>{
  it('replays the real 00:19–05:16 series pages with zero individual calendar rows and all originals reachable',async()=>{
    // Read-only Demo capture: titles removed; tuples = id, observed time, created time,
    // starts, ends, recurring, status, opaque series key. The stated range contains eight wakes, not seven.
    const wakes=JSON.parse(readFileSync(resolve(__dirname,'../../../../evidence/kern-c-98-20261104/calendar-replay.json'),'utf8'))
    const db=database()
    expect(wakes).toHaveLength(8)
    for(const wake of wakes) {
      vi.setSystemTime(new Date(wake.window_through))
      state.calendar=wake.rows.map(([id,at,created_at,starts_at,ends_at,recurring,status,series_key]:any[])=>
        ({id,at,created_at,starts_at,ends_at,recurring,status,series_key,title:'TEST 9.8cont historical series',readable:true,deleted_at:null,attendees:[]}))
      const config={...(settings({routines:false,decisions:false}) as Record<string,unknown>),delta_started_at:wake.window_from} as never
      const result=await captureProactiveSourceInformation(db,tenantId,userId,config,batch())
      expect(result.information?.calendar).toEqual([])
      const calendar=result.deltas.find(row=>row.source==='calendar')!
      expect(calendar).toMatchObject({status:'complete',count:0,series_touch_count:25,examined_count:25})
      expect(calendar.reason).toContain('series updated (25 instances)')
      expect(calendar.reason).toContain('not individually assessed')
      expect(calendar.refs).toHaveLength(25)
      expect(result.source_proofs?.length).toBeGreaterThanOrEqual(25)
    }
    await db.destroy()
  })
  it('leaves the calendar window open when an earlier wake has a reference but its detail is unavailable', async () => {
    const db = database()
    state.calendar = [event(10)]
    state.calendarPreviousError = new Error('PROACTIVE_WAKE_DETAIL_UNAVAILABLE')
    const result = await captureProactiveSourceInformation(db, tenantId, userId,
      settings({ routines: false, decisions: false }), batch())
    const previousStateQuery = state.queries.find(query => query.sql.includes('proactive_calendar_previous_state'))!
    expect(previousStateQuery.sql).toContain('LEFT JOIN public.proactive_wake_detail d ON d.wake_id=wake.id AND d.tenant_id=wake.tenant_id')
    expect(previousStateQuery.sql).toMatch(/WHEN wake\.event_payload \? 'wake_detail_ref' AND d\.wake_id IS NULL\s+THEN public\.read_proactive_wake_detail/)
    expect(result.deltas.find(delta => delta.source === 'calendar')).toMatchObject({
      status: 'unavailable', count: null, next_cursor: null, error_code: 'PROACTIVE_WAKE_DETAIL_UNAVAILABLE',
    })
    expect(result.information?.calendar).toEqual([])
    await db.destroy()
  })

  it('uses the calendar projection before unpacking detail for wakes without a stored calendar', async () => {
    const db = database()
    state.calendar = [event(10)]
    try {
      await captureProactiveSourceInformation(db, tenantId, userId,
        settings({ routines: false, decisions: false }), batch())
      const previousStateQuery = state.queries.find(query => query.sql.includes('proactive_calendar_previous_state'))!
      expect(previousStateQuery.sql).toMatch(
        /WHEN d\.calendar IS NOT NULL THEN d\.calendar\s+WHEN d\.detail \? 'information' THEN d\.detail #> '\{information,calendar\}'\s+ELSE wake\.event_payload->'information'->'calendar'/,
      )
    } finally { await db.destroy() }
  })

  it('compares meaningful fields for nearby instances, keeps real changes and cancellations and does not use update timestamps as proof',async()=>{
    const db=database()
    const original={...event(10),recurring:true,created_at:'2026-10-01T00:00:00Z',starts_at:'2026-11-04T12:00:00Z',ends_at:'2026-11-04T13:00:00Z',attendees:[]}
    state.calendarPrevious=[{source_ref:`calendar_event:${id(10)}`,meaningful_state:proactiveCalendarState(original)!}]
    state.calendar=[original]
    expect((await captureProactiveSourceInformation(db,tenantId,userId,settings({routines:false,decisions:false}),batch())).information?.calendar).toEqual([])
    for(const change of [{title:'Changed title'},{starts_at:'2026-11-04T14:00:00Z'},{status:'cancelled'},
      {attendees:[{email:'owner@example.com',response_status:'accepted'}]}]) {
      state.calendar=[{...original,...change}]
      const result=await captureProactiveSourceInformation(db,tenantId,userId,settings({routines:false,decisions:false}),batch())
      expect(result.information?.calendar).toHaveLength(1)
    }
    state.calendar=[{...original,starts_at:'2027-01-01T12:00:00Z',status:'cancelled'}]
    expect((await captureProactiveSourceInformation(db,tenantId,userId,settings({routines:false,decisions:false}),batch())).information?.calendar?.[0]?.change).toBe('cancelled')
    expect(proactiveCalendarState({...original,attendee_count:3,attendees:[]})).toBeNull()
    await db.destroy()
  })
})

describe('9.8 canonical activity source stability', () => {
  const threadId = id(901), messageId = id(902), unitId = id(903)
  function fixture() {
    state.chatReads = 0
    const full = 'Historical conversation source '.repeat(100)
    const message = { ref: `chat_message:${messageId}`, role: 'assistant', content: full.slice(0, 1000),
      created_at: '2026-11-03T08:30:00.000Z', truncated: true, content_chars: full.length }
    const disposition = { source_message_ref: message.ref, unit_ref: `atomic_unit:${unitId}`,
      state: 'retracted', replacement_unit_ref: null, subject_ref: `chat_thread:${threadId}` }
    state.chatDispositions = [disposition]
    state.chatProofMessages = [{ id: messageId, thread_title: 'TEST historical chat', role: message.role,
      created_at: message.created_at, content: full }]
    const record = { ref: `chat_thread:${threadId}`, title: 'TEST historical chat', messages: [message],
      source_page: { schema: 'sara.chat.transcript-page.v1', ref: 'chat_transcript_page:exact', source_revision: '7' },
      knowledge_disposition: [disposition] }
    state.chatRecords = [record]
    state.chatRead = () => {
      vi.setSystemTime(Date.now() + 50)
      return [{ ...record, messages: [{ ...message, content_token: encodeChatMessageContinuation({
        tenantId, actorId: userId, threadId, revision: '7', messageId,
        hash: createHash('sha256').update(full).digest('hex'), offset: 0,
      }) }] }]
    }
    return { record, message, full }
  }
  const config = () => settings({ activity: true, calendar: false, routines: false, decisions: false })

  const addChat = (n: number, minute: number) => {
    const ref = `chat_thread:${id(n)}`
    const title = `TEST 9.11 chat ${n}`
    const append = (created_at: string) => {
      const messageId = id(n * 10 + record.messages.length)
      const message = { ref: `chat_message:${messageId}`, role: 'user', content: title, created_at }
      record.messages.push(message)
      state.chatProofMessages.push({ ...message, id: messageId, thread_title: title })
      return message.ref
    }
    const updated_at = new Date(Date.parse(from) + minute * 60_000).toISOString()
    const record = { ref, title, messages: [] as Array<{ ref: string; created_at: string }> }
    const entry = { ref, updated_at }
    state.chatRecords.push(record)
    state.chatThreadList!.push(entry)
    return { entry, record, first: append(updated_at), append }
  }

  it('reads five new chats first and recovers moved threads without skipping or repeating messages', async () => {
    const db = database()
    state.chatThreadList = []
    const chats = Array.from({ length: 7 }, (_, index) => addChat(901 + index, 60 - index))
    const first = await captureProactiveSourceInformation(db, tenantId, userId, config(), batch())
    expect(first.information?.chats.map(message => message.source_ref)).toEqual(chats.slice(0, 5).map(chat => chat.first))
    expect(first.deltas[0]).toMatchObject({ status: 'partial', open_window_count: 1 })

    const now = '2026-11-03T10:00:00.000Z'
    vi.setSystemTime(new Date(now))
    const moved = [chats[0], chats[5]]
    const newMessages = moved.map((chat, index) => {
      chat.entry.updated_at = `2026-11-03T09:3${index}:00.000Z`
      return chat.append(chat.entry.updated_at)
    })
    state.calls = []
    const second = await captureProactiveSourceInformation(db, tenantId, userId, config(), first)
    expect(state.calls.filter(call => call.readMode === 'thread_recency').map(call => call.dateRange)).toEqual([
      { from: through, to: now }, { from, to: through }, { from: through, to: now },
    ])
    expect(second.information?.chats.map(message => message.source_ref)).toEqual([
      newMessages[1], newMessages[0], chats[6].first, chats[5].first,
    ])
    expect(second.source_proofs?.map(proof => proof.ref)).toEqual(second.information?.chats.map(message => message.source_ref))
    expect(second.deltas[0]).toMatchObject({ status: 'complete', count: 4, observed_after: through, observed_through: now })
    expect(second.source_pages?.activity).toEqual({ from: through, through: now, cursor: null, open_windows: [] })
    await db.destroy()
  })

  it('restarts an empty legacy continuation through now and excludes messages already disclosed', async () => {
    const db = database()
    state.chatThreadList = []
    const alreadyDelivered = addChat(901, 20)
    const unread = addChat(902, 10)
    const now = '2026-11-03T10:00:00.000Z'
    vi.setSystemTime(new Date(now))
    unread.entry.updated_at = '2026-11-03T09:30:00.000Z'
    const newRef = unread.append(unread.entry.updated_at)
    state.chatLegacyRefs = [alreadyDelivered.first]
    const checkpoint = { position: { at: alreadyDelivered.entry.updated_at, id: id(901) } } as ServerReadCheckpoint
    const previous = { from, through, cursor: 'old-thread-page', checkpoint }

    const result = await captureProactiveSourceInformation(db, tenantId, userId, config(), batch({ activity: previous }))

    expect(state.calls.filter(call => call.readMode === 'thread_recency').map(call => call.dateRange)).toEqual([
      { from: through, to: now }, { from, to: through }, { from, to: now },
    ])
    expect(result.information?.chats.map(message => message.source_ref)).toEqual([newRef, unread.first])
    expect(result.deltas[0]).toMatchObject({ status: 'complete', count: 2, restart_notice: expect.stringContaining('moved chats') })
    await db.destroy()
  })

  it('resumes a revised transcript without redelivering its earlier page', async () => {
    const db = database()
    state.chatThreadList = []
    const chat = addChat(901, 20)
    const unread = chat.append('2026-11-03T08:30:00.000Z')
    let revision = 'old'
    state.chatPage = (_ref, resume) => {
      if (resume && resume.revision !== revision)
        throw new ReadCursorStaleError('continuation_token', 'revision_changed', 'Transcript revised')
      const start = resume?.position
        ? chat.record.messages.findIndex(message => message.ref.endsWith(resume.position!.id)) + 1 : 0
      const message = chat.record.messages[start]
      return {
        records: [{ ...chat.record, messages: [message] }],
        ...(start + 1 < chat.record.messages.length ? {
          checkpoint: { revision, position: { at: message.created_at, id: message.ref.slice('chat_message:'.length) } },
        } : {}),
      }
    }
    const first = await captureProactiveSourceInformation(db, tenantId, userId, config(), batch())
    expect(first.information?.chats.map(message => message.source_ref)).toEqual([chat.first])
    expect(first.deltas[0]).toMatchObject({ status: 'partial', open_window_count: 1 })

    vi.setSystemTime(new Date('2026-11-03T10:00:00.000Z'))
    revision = 'new'
    chat.entry.updated_at = '2026-11-03T09:30:00.000Z'
    const newest = chat.append(chat.entry.updated_at)
    const second = await captureProactiveSourceInformation(db, tenantId, userId, config(), first)
    expect(second.information?.chats.map(message => message.source_ref)).toEqual([newest, unread])
    expect(second.deltas[0]).toMatchObject({ status: 'partial', open_window_count: 1 })

    vi.setSystemTime(new Date('2026-11-03T11:00:00.000Z'))
    const third = await captureProactiveSourceInformation(db, tenantId, userId, config(), second)
    expect(third.information?.chats).toEqual([])
    expect(third.deltas[0]).toMatchObject({ status: 'complete', open_window_count: 0 })
    await db.destroy()
  })

  it.each(['fresh', 'after-restart', 'read-outcome'])('keeps %s unreadability visible without repeated restarts', async mode => {
    const db = database()
    const now = '2026-11-03T10:00:00.000Z'
    vi.setSystemTime(new Date(now))
    const previous = { from, through, cursor: 'old-thread-page', checkpoint: { native: 'old-thread-checkpoint' } as never }
    const empty = { records: [], meta: {
      coverage: { has_more: false, predicate_exhausted: false },
      answerability: { answerability: 'INSUFFICIENT' },
      continuation: { token: null }, server_checkpoint: null,
      ...(mode === 'read-outcome' ? { read_outcome: { code: 'CANONICAL_SOURCE_READ_UNAVAILABLE' } } : {}),
    } } as never
    const reader = vi.mocked(readWorkspaceDomain).mockClear()
    if (mode !== 'fresh') reader.mockResolvedValueOnce({ records: [], meta: {
      coverage: { has_more: false, predicate_exhausted: true },
      answerability: { answerability: 'AUTHORITATIVE' },
      continuation: { token: null }, server_checkpoint: null,
    } } as never)
    reader.mockResolvedValueOnce(empty)
    if (mode === 'after-restart') reader.mockResolvedValueOnce(empty)
    const result = await captureProactiveSourceInformation(db, tenantId, userId, config(), batch({ activity: previous }))
    expect(reader).toHaveBeenCalledTimes(mode === 'fresh' ? 1 : mode === 'after-restart' ? 3 : 2)
    expect(result.information?.chats).toEqual([])
    if (mode === 'fresh') {
      expect(result.deltas[0]).toMatchObject({ status: 'unavailable', count: null })
      expect(result.source_pages?.activity).toEqual(previous)
    } else {
      expect(result.deltas[0]).toMatchObject({ status: 'partial', open_window_error: 'PROACTIVE_CHAT_READ_UNAVAILABLE' })
      expect(result.source_pages?.activity).toEqual({ from: through, through: now, cursor: null, open_windows: [previous] })
    }
    await db.destroy()
  })

  it('advances despite renewed authenticated tokens and retains retired-state data with message proofs', async () => {
    const db = database(); const { message } = fixture()
    const result = await captureProactiveSourceInformation(db, tenantId, userId, config(), batch())
    expect(result.deltas).toMatchObject([
      { source: 'activity', status: 'complete', count: 1 },
      { source: 'mail_routine_drafts', status: 'complete', count: 0 },
    ])
    expect(result.information?.chats).toMatchObject([{ source_ref: message.ref, source_refs: [message.ref],
      knowledge_disposition: [{ unit_ref: `atomic_unit:${unitId}`, state: 'retracted' }] }])
    expect(result.source_proofs?.map(row => row.ref)).toEqual([message.ref])
    expect(result.source_proofs?.[0]?.snapshot).toHaveProperty('disposition_hash')
    expect(result.source_pages?.activity?.through).toBe(through)
    expect(state.chatReads).toBe(2)
    await db.destroy()
  })

  it('still refuses fresh content/disposition changes and foreign or altered token claims', async () => {
    for (const change of ['content', 'disposition', 'foreign-token', 'position']) {
      const db = database(); const { record, message, full } = fixture()
      const valid = state.chatRead!
      state.chatRead = iteration => {
        const records = valid(iteration)
        if (change === 'foreign-token') records[0].messages[0].content_token = encodeChatMessageContinuation({
          tenantId, actorId: id(999), threadId, revision: '7', messageId,
          hash: createHash('sha256').update(full).digest('hex'), offset: 0,
        })
        if (iteration === 2) {
          if (change === 'content') records[0].messages[0].content += ' changed'
          if (change === 'disposition') state.chatDispositions = [{ ...record.knowledge_disposition[0], state: 'superseded' }]
          if (change === 'position') records[0].messages[0].content_token = encodeChatMessageContinuation({
            tenantId, actorId: userId, threadId, revision: '7', messageId,
            hash: createHash('sha256').update(full).digest('hex'), offset: 10,
          })
        }
        return records
      }
      const previous = { from, through: '2026-11-03T08:20:00.000Z', cursor: null }
      const result = await captureProactiveSourceInformation(db, tenantId, userId, config(), batch({ activity: previous }))
      expect(result.deltas[0]).toMatchObject({ source: 'activity', status: 'unavailable', count: null })
      expect(result.information?.chats).toEqual([])
      expect(result.source_pages?.activity).toEqual(previous)
      expect(result.source_proofs?.every(row => row.ref === message.ref)).toBe(true)
      await db.destroy()
    }
  })
})
