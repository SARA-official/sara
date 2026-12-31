import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../config/database'
import type { ProactiveSettings } from './ProactivePolicy'

const ports = vi.hoisted(() => ({ usage: vi.fn(), notify: vi.fn(), profile: vi.fn(), holiday: vi.fn(), capture: vi.fn(), dispatch: vi.fn(), admissionQueueAdd: vi.fn(), admissionQueueGetJob: vi.fn() }))
// Only unrelated runtime/model ports are replaced. Policy, binding, scheduling,
// daily-limit evaluation and Service transaction boundaries are the real code.
vi.mock('../config/database', () => ({ getDatabase: () => { throw new Error('No default database in mechanism tests') } }))
vi.mock('../ai-employees/canonical/promptContext', () => ({
  loadCanonicalPromptPreferences: async () => ({ settings_time_zone: 'Europe/Vienna', user_language: { primary_language: 'de' } }),
  resolveCanonicalPromptTemporalContext: () => ({ time_zone: 'Europe/Vienna', source: 'settings' }),
  resolveServerTimeZone: () => 'UTC',
}))
vi.mock('./chat/ChatSessionRecoveryService', () => ({ resetTerminalChatSessionForNextRun: async () => {} }))
vi.mock('../ai-employees/canonical/tools/registry', () => ({ canonicalAgentToolRegistryEntries: [] }))
vi.mock('../ai-employees/canonical/tools/surfaces/chat', () => ({ getCanonicalAgentChatToolSurface: () => ({ tools: [], gatedTools: [] }) }))
vi.mock('../ai-employees/canonical/sources/chat/context', () => ({ loadChatCapabilities: async () => ({}) }))
vi.mock('./ApiKeyService', () => ({ listTenantCatalogModels: async () => [] }))
vi.mock('./AgentRuntimeService', () => ({ AgentRuntimeService: class { async resolveAgentModelRuntimeForUser() { return { model: 'unit-model' } } } }))
vi.mock('./ProactiveDelta', () => ({ captureProactiveDelta: ports.capture,
  captureProactiveSourceInformation: async (_db: unknown, _tenant: unknown, _user: unknown, _settings: unknown, batch: unknown) => batch,
  snapshotProactiveSourceDisclosure: async () => new Map(),
}))
vi.mock('./ProactiveOwnerMessages', () => ({ captureProactiveOwnerMessages: async () => ({ records: [] }) }))
vi.mock('./atomic-units/ChatNoteService', () => ({ ChatNoteService: class { async readCurrent() { return { notes: [] } } } }))
vi.mock('./read-adapters/BackgroundWorkReadAdapter', () => ({ readBackgroundDailyUsage: ports.usage,
  readBackgroundActions: async () => ({ records: [], limitations: [] }),
  readBackgroundObjects: async () => ({ records: [], source_refs: [], limitations: [] }),
  readBackgroundDeliveredDocuments: async () => ({ records: [] }),
  readBackgroundThoughts: async () => [],
}))
vi.mock('../ai-employees/registry', () => ({ getDefaultNewChatAgentLoopVersionId: () => 'unit-loop' }))
vi.mock('../ai-employees/canonical/runtime/SessionWakeInbox', () => ({ withSessionWakeCause: (payload: unknown) => payload }))
vi.mock('./AgentService', () => ({}))
vi.mock('./ChatService', () => ({}))
vi.mock('./chat/createChatSession', () => ({}))
vi.mock('./chat/ChatTurnLifecycleService', () => ({ ChatTurnLifecycleService: class { async createOrGet() { return { id: 'unit-turn' } } dispatchNext = ports.dispatch } }))
vi.mock('./logging/AuditLogService', () => ({}))
vi.mock('./AutomationService', () => ({ AutomationService: class { routineProfile = ports.profile } }))
vi.mock('./workflow/workdayCalendar', () => ({ isWorkday: ports.holiday, firstWorkdayOfMonth: ports.holiday }))
vi.mock('./NotificationService', () => ({ NotificationService: class { notifySaraInfo = ports.notify } }))
vi.mock('../queues', () => ({ getAiEmployeeRunQueue: () => ({ add: ports.admissionQueueAdd, getJob: ports.admissionQueueGetJob }) }))
vi.mock('../queues/runtimeQueueNames', () => ({ withIngressRuntimeProvenance: (data: unknown) => ({ ...data as object, runtime_environment: 'demo', ingress_release_sha: 'a'.repeat(40) }) }))
vi.mock('../config/runtimeEnvironment', async importOriginal => ({ ...await importOriginal<typeof import('../config/runtimeEnvironment')>(), getCapturedRuntimeEnvironment: () => 'demo' }))
vi.mock('./RuntimeInstanceHeartbeatService', () => ({ getRuntimeBuildMetadata: () => ({ build_commit: 'a'.repeat(40) }) }))
import { ProactiveService } from './ProactiveService'

const tenantId = '00000000-0000-4000-8000-000000000101'
const userId = '00000000-0000-4000-8000-000000000102'
const sessionId = '00000000-0000-4000-8000-000000000103'
const now = '2026-11-03T10:00:00.000Z'
const midnight = '2026-11-03T23:00:00.000Z'
const legacy: ProactiveSettings = {
  schema: 'sara.proactive.settings.v1', enabled: true, interval_minutes: 15,
  system_prompt: 'Existing instructions', wake_prompt: 'Existing wake', model: null, tool_denylist: [],
  delta_sources: { mail: true, tasks: true, knowledge: true, activity: true },
  agent_id: '00000000-0000-4000-8000-000000000104',
  thread_id: '00000000-0000-4000-8000-000000000105', session_id: sessionId,
  config_revision: 3, last_successful_wake_at: null, last_wake_id: null,
  delta_started_at: now, activated_at: now,
}
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value))
const usage = (amount: number, known = true) => ({ recorded_cost_usd: amount,
  cost_usd: known ? amount : null, cost_status: known ? 'known' : 'unknown',
  input_tokens: 7, cached_input_tokens: 0, output_tokens: 3, total_tokens: 10,
  attempts: 1, wakes: 1, time_zone: 'Europe/Vienna' })

function searchStep(id: string, time: string, input: object, result: object, result_status = 'success', tool_key = 'workspace_read') {
  return { id, tool_key, result_status, completed_at: new Date(time), normalized_input_json: input,
    result_json: { tool_result: JSON.stringify(result) } }
}
type SearchHistory = { actor: string; rows: ReturnType<typeof searchStep>[]; lastSuccess: { id: string; processed_at: Date } }
type ReviewWake = { week: string; outcome: 'completed' | 'failed' | 'cancelled' | null;
  processed?: 'consumed' | 'superseded'; user?: string; tenant?: string }

/** Synthetic SQL port: executes real compiled Service queries, never opens a socket. */
function fixture(settings: ProactiveSettings = legacy, clock: string | null = '2026-11-03T10:09:00.000Z', pendingWakeId?: string, tick: { pending?: any; latest?: any; started?: any; terminal?: any[]; retry?: any; alarms?: any[]; exhausted?: any[]; searchHistory?: SearchHistory; reviewWakes?: ReviewWake[] } = {}) {
  type State = { settings: ProactiveSettings; clock: string | null }
  let state: State = { settings: clone(settings), clock }, transaction: State | null = null
  let failCommit = false
  const queries: CompiledQuery[] = [], events: string[] = []
  const driver = new DummyDriver()
  driver.beginTransaction = async () => { events.push('begin'); transaction = clone(state) }
  driver.commitTransaction = async () => {
    if (failCommit) throw new Error('unit commit refused')
    state = transaction!; transaction = null; events.push('commit')
  }
  driver.rollbackTransaction = async () => { transaction = null; events.push('rollback') }
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    const current = transaction ?? state
    if (query.sql.includes('/* proactive_self_review_week */')) {
      expect(query.parameters).toEqual(expect.arrayContaining([tenantId, userId, 'proactive.wakeup', 'completed', 'consumed']))
      expect(query.sql).toContain('"wake"."processed_at" is null')
      expect(query.sql).toContain('"wake"."outcome" is null')
      const review = tick.reviewWakes?.find(wake => query.parameters.includes(wake.week) &&
        (wake.tenant ?? tenantId) === tenantId && (wake.user ?? userId) === userId &&
        (wake.outcome === 'completed' || (wake.outcome === null && wake.processed !== 'superseded')))
      return { rows: review ? [{ id: 'existing-review' }] : [] }
    }
    if (query.sql.includes('/* proactive_wake_last_completed_v2 */') && tick.searchHistory)
      return { rows: [tick.searchHistory.lastSuccess] }
    if (query.sql.includes('/* proactive_search_history_steps */')) {
      const ownerParameter = /"turn"\."requested_by_user_id" = \$(\d+)/.exec(query.sql)?.[1]
      const rows = ownerParameter && query.parameters[Number(ownerParameter) - 1] === tick.searchHistory?.actor
        ? tick.searchHistory?.rows : []
      return { rows: rows?.map(row => ({ id: row.id, completed_at: row.completed_at, started_at: row.completed_at })) ?? [] }
    }
    if (query.sql.includes('from "agent_session_step"') && query.sql.includes('"normalized_input_json"'))
      return { rows: tick.searchHistory?.rows.filter(row => query.parameters.includes(row.id)) ?? [] }
    if (query.sql.includes('SELECT alarm.id, root.id')) return { rows: tick.alarms ?? [] }
    if (query.sql.includes('/* proactive_wake_exhausted_v2 */')) return { rows: tick.exhausted ?? [] }
    if (query.sql.includes('/* proactive_wake_retry_v2 */') && query.sql.includes('WITH attempts AS MATERIALIZED')) return { rows: tick.retry ? [tick.retry] : [] }
    if (query.sql.includes('SELECT outcome FROM')) return { rows: tick.terminal ?? [] }
    if (query.sql.startsWith('WITH w AS MATERIALIZED') || query.sql.startsWith('UPDATE agent_session_pending_event')) return { rows: [], numAffectedRows: 0n }
    if (query.sql.startsWith('update "agent_session_pending_event"') && query.sql.includes('returning')) return { rows: [{ id: tick.pending?.id }], numAffectedRows: 1n }
    if (query.sql.startsWith('insert into "agent_session_pending_event"') && query.sql.includes('returning'))
      return { rows: [{ id: query.parameters[0] }], numAffectedRows: 1n }
    if (query.sql.startsWith('insert ') || query.sql.startsWith('update "agent_session_pending_event"'))
      return { rows: [], numAffectedRows: 1n }
    if (query.sql.startsWith('update "user_settings"')) {
      current.settings = clone(query.parameters[0] as ProactiveSettings)
      return { rows: [], numAffectedRows: 1n }
    }
    if (query.sql.startsWith('update "agent_session"')) {
      const target = query.parameters.find(value => value instanceof Date) as Date | undefined
      if (!target && query.parameters[0] === null) {
        current.clock = null
        return { rows: [], numAffectedRows: 1n }
      }
      if (!target) throw new Error('Expected actual scheduled Date parameter')
      current.clock = query.sql.includes('LEAST') && current.clock
        ? new Date(Math.min(new Date(current.clock).getTime(), target.getTime())).toISOString()
        : target.toISOString()
      return { rows: [], numAffectedRows: 1n }
    }
    if (query.sql.includes('from "user_roles"')) return { rows: [{ user_id: userId }] }
    if (query.sql.includes('from "user_settings"')) return { rows: [{ user_id: userId, value: clone(current.settings) }] }
    if (query.sql.includes('from "agent_session" as "session"')) return { rows: [{ id: sessionId, agent_loop_version: 'unit-loop' }] }
    if (query.sql.includes('from "agent_session"')) return { rows: [{ id: sessionId, agent_loop_version: 'unit-loop', next_recheck_at: current.clock ? new Date(current.clock) : null, active_run_id: null }] }
    if (query.sql.includes('from "agent_session_run"')) return { rows: tick.started ? [tick.started] : [] }
    if (query.sql.includes('from "chat_turn"')) return { rows: tick.pending ? [{ id: 'unit-turn', status: 'dispatching' }] : [] }
    if (query.sql.includes('from "agent_session_pending_event"') && query.sql.includes('"outcome" is null')) return { rows: tick.pending ? [tick.pending] : [] }
    if (query.sql.includes('/* proactive_wake_latest_v2 */')) return { rows: tick.latest ? [tick.latest] : [] }
    if (query.sql.includes('FROM agent_session_run run JOIN agent_session_step')) return { rows: [{ run_id: 'unit-run', step_id: 'unit-step', wake_id: null }] }
    if (query.sql.includes('from "agent_session_pending_event"') && query.sql.includes('"processed_at" is null') && pendingWakeId)
      return { rows: [{ id: pendingWakeId }] }
    if (query.sql.includes('from "agent_session_pending_event"') || query.sql.includes('pg_advisory_xact_lock')) return { rows: [] }
    throw new Error(`Unexpected SQL: ${query.sql}`)
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { service: new ProactiveService(db), state: () => state, queries, events,
    failCommit: () => { failCommit = true }, writes: () => queries.filter(query => /^(update|insert|delete) /i.test(query.sql) || query.sql.startsWith('WITH w AS MATERIALIZED')) }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now)
  ports.usage.mockReset().mockResolvedValue(usage(0.002))
  ports.notify.mockReset().mockResolvedValue({ created: true, created_at: now, id: 'unit-info' })
  ports.profile.mockReset().mockResolvedValue({ timezone: 'Europe/Vienna' })
  ports.holiday.mockReset().mockImplementation(() => { throw new Error('Holiday behavior is not mocked as passing') })
  ports.dispatch.mockReset().mockResolvedValue({ queueJobId: 'unit-job' })
  ports.capture.mockReset().mockResolvedValue({ capture_anchor: null, deltas: [] })
  ports.admissionQueueGetJob.mockReset().mockResolvedValue(null)
  ports.admissionQueueAdd.mockReset().mockImplementation(async (_name, data, options) => ({ id: options.jobId, data }))
})
afterEach(() => vi.useRealTimers())

describe('Vienna weekly self-review', () => {
  async function wakeReview(f: ReturnType<typeof fixture>, at: string) {
    vi.setSystemTime(at)
    const receipt = await f.service.requestWake(tenantId, userId, `review-${at}`, 'heartbeat')
    expect(receipt.status).toBe('queued')
    const rows = f.writes().filter(query => query.sql.startsWith('insert into "proactive_wake_detail"'))
    const detail = rows.at(-1)?.parameters.find(value => typeof value === 'object' && value &&
      Object.hasOwn(value, 'previous_search_failures')) as { self_review_week?: string } | undefined
    expect(detail).toBeDefined()
    const carrier = rows.at(-1)?.parameters.find(value => typeof value === 'string' && value.startsWith('[PROACTIVE WAKE-UP'))
    expect(carrier).toEqual(expect.any(String))
    expect(String(carrier).includes('Review yourself this week:')).toBe(Boolean(detail?.self_review_week))
    return detail?.self_review_week
  }

  it('pins one review in the normal wake and begins another on the next Vienna Monday', async () => {
    const reviewWakes: ReviewWake[] = []
    const f = fixture(legacy, null, undefined, { reviewWakes })
    const week = await wakeReview(f, '2026-12-28T06:00:00Z')
    expect(week).toBe('2026-12-28')
    const first: ReviewWake = { week: week!, outcome: null }
    reviewWakes.push(first)
    expect(await wakeReview(f, '2026-12-29T11:00:00Z')).toBeUndefined()
    first.processed = 'consumed'
    expect(await wakeReview(f, '2026-12-30T11:00:00Z')).toBeUndefined()
    first.outcome = 'completed'
    expect(await wakeReview(f, '2027-01-01T11:00:00Z')).toBeUndefined()
    expect(await wakeReview(f, '2027-01-04T06:00:00Z')).toBe('2027-01-04')
    expect(f.writes().filter(query => query.sql.startsWith('insert into "chat_messages"'))).toHaveLength(5)
    expect(f.writes().filter(query => query.sql.startsWith('insert into "agent_session_pending_event"'))).toHaveLength(5)
  })

  it.each(['failed', 'cancelled'] as const)('leaves a %s review for the next daytime wake', async outcome => {
    const reviewWakes: ReviewWake[] = [
      { week: '2026-10-19', outcome },
      { week: '2026-10-19', outcome: null, processed: 'superseded' },
      { week: '2026-10-19', outcome: 'completed', user: 'another-user' },
      { week: '2026-10-19', outcome: 'completed', tenant: 'another-tenant' },
    ]
    const f = fixture(legacy, null, undefined, { reviewWakes })
    expect(await wakeReview(f, '2026-10-21T18:00:00Z')).toBeUndefined()
    expect(await wakeReview(f, '2026-10-22T04:59:59Z')).toBeUndefined()
    expect(await wakeReview(f, '2026-10-22T05:00:00Z')).toBe('2026-10-19')
  })

  it('uses the workweek and wall time in Vienna across the daylight-saving transition', async () => {
    const f = fixture(legacy, null)
    expect(await wakeReview(f, '2026-10-25T10:00:00Z')).toBeUndefined()
    expect(await wakeReview(f, '2026-10-26T05:59:59Z')).toBeUndefined()
    expect(await wakeReview(f, '2026-10-26T06:00:00Z')).toBe('2026-10-26')
  })
})

describe('ProactiveService optional LAST mechanisms', () => {
  it('9.8 null/null never creates an automatic wake from a stale due timestamp over two hours', async () => {
    const f = fixture({ ...legacy, interval_minutes: null }, '2026-11-03T09:59:00.000Z')
    // PATCH accepts null/null and normalizes schedule=null to the absent stored field.
    await f.service.updateSettings(tenantId, userId, 3, { interval_minutes: null, schedule: null })
    expect(f.state().settings.interval_minutes).toBeNull()
    expect(f.state().settings).not.toHaveProperty('schedule')
    expect(f.state().clock).toBeNull()
    const writes = f.writes().length
    for (let minute = 0; minute <= 120; minute += 1) {
      vi.setSystemTime(Date.parse(now) + minute * 60_000)
      expect(await f.service.requestWake(tenantId, userId, `interval:stale-${minute}`, 'heartbeat'))
        .toEqual({ status: 'not_due', wake_id: null })
    }
    expect(ports.capture).not.toHaveBeenCalled()
    expect(f.writes()).toHaveLength(writes)
  })

  it('9.8 null cadence refuses a stale timestamp left by a run without rewriting settings', async () => {
    const settings = { ...legacy, interval_minutes: null }
    const f = fixture(settings, '2026-11-03T09:59:00.000Z')
    expect(await f.service.requestWake(tenantId, userId, 'interval:stale', 'heartbeat'))
      .toEqual({ status: 'not_due', wake_id: null })
    expect(f.state().settings).toEqual(settings)
    expect(f.writes()).toEqual([])
    expect(ports.capture).not.toHaveBeenCalled()
  })

  it('9.8 keeps an already admitted manual wake dispatchable by heartbeat without creating another', async () => {
    const f = fixture({ ...legacy, interval_minutes: null }, now, 'admitted-manual-wake')
    expect(await f.service.requestWake(tenantId, userId, 'interval:stale', 'heartbeat'))
      .toEqual({ status: 'queued', wake_id: 'admitted-manual-wake' })
    expect(f.writes()).toEqual([])
    expect(ports.capture).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'manual null/null', settings: { ...legacy, interval_minutes: null }, trigger: 'manual' as const },
    { name: 'heartbeat with interval', settings: { ...legacy, activated_at: '2026-11-03T09:00:00.000Z' }, trigger: 'heartbeat' as const },
    { name: 'heartbeat with schedule and no legacy interval', settings: { ...legacy, interval_minutes: null,
      activated_at: '2026-11-03T09:00:00.000Z',
      schedule: { mode: 'interval' as const, interval_minutes: 30 as const, working_hours_only: false } }, trigger: 'heartbeat' as const },
  ])('9.8 preserves wake creation: $name', async ({ settings, trigger }) => {
    const f = fixture(settings, '2026-11-03T09:59:00.000Z')
    const receipt = await f.service.requestWake(tenantId, userId, 'unit-wake', trigger)
    expect(receipt).toEqual({ status: 'queued', wake_id: expect.any(String) })
    const wake = f.writes().find(query => query.sql.startsWith('insert into "agent_session_pending_event"'))!
    expect(wake).toBeDefined()
    expect(wake.parameters).toContain(`proactive:${sessionId}:unit-wake`)
    expect(wake.parameters).toContainEqual(expect.objectContaining({ trigger }))
    expect(ports.capture).toHaveBeenCalledOnce()
    expect(f.state().settings).toEqual({ ...settings, last_wake_id: receipt.wake_id })
  })

  it('Pins the older mail count and the original read path in the wake carrier', async () => {
    const olderBefore = '2026-10-27T10:00:00.000Z'
    ports.capture.mockResolvedValue({ capture_anchor: null, deltas: [
      { source: 'mail', status: 'complete', count: 0, older_mail_count: 2, older_mail_before: olderBefore },
    ] })
    const f = fixture(legacy, null)
    expect((await f.service.requestWake(tenantId, userId, 'older-mail-count', 'manual')).status).toBe('queued')
    const carrier = f.writes().find(query => query.sql.startsWith('insert into "chat_messages"'))!
    const wakeText = carrier.parameters.find(value => typeof value === 'string' && value.startsWith('[PROACTIVE WAKE-UP')) as string
    expect(wakeText).toContain('Mail older than 7 days: 2 counted and set aside.')
    expect(wakeText).toContain(`workspace_read domain=email read_mode=list with date_range.to=${olderBefore}`)
    expect(wakeText).toContain('open it with read_mode=detail and its email_message reference')
  })

  it('Pins replayable failures after the successful wake for the authorized B actor', async () => {
    const knowledge = { domain: 'knowledge', read_mode: 'search', answer_contract: 'fact', question: 'TEST knowledge search' }
    const mail = { domain: 'email', read_mode: 'list', answer_contract: 'list', topic_terms: ['TEST mail search'] }
    const recovered = { ...knowledge, question: 'TEST recovered search' }
    const deadline = { result: { status: 'partial', records: [], read_adapter_meta: { read_outcome: { status: 'deadline', retryable: true } } } }
    const noExecution = { status: 'not_executed', executed: false, error_code: 'REPEATED_UNSUCCESSFUL_SEARCH' }
    const internal = { schema: 'canonical_agent_tool_error.v1', error_code: 'UPSTREAM_ERROR', message: 'TEST secret diagnostic',
      detected: { tool_broker_error: { error_class: '23514' } }, runtime_retryable: true }
    const rows = [
      searchStep('ignored', '2026-11-03T09:49:00Z', knowledge, noExecution, 'error'),
      searchStep('reset', '2026-11-03T09:48:00Z', { status_message: 'New', ...recovered },
        { result: { status: 'success', records: [] } }),
      searchStep('superseded', '2026-11-03T09:47:00Z', { ...recovered, status_message: 'Old' }, deadline),
      searchStep('retry', '2026-11-03T09:46:00Z', { ...knowledge, page: 'next', knowledge_cursor: 'TEST private cursor' }, deadline),
      searchStep('mail-latest', '2026-11-03T09:45:00Z', mail, internal, 'error'),
      searchStep('mail-older', '2026-11-03T09:44:00Z', mail, internal, 'error'),
    ]
    const lastSuccess = { id: 'previous-successful-wake', processed_at: new Date('2026-11-03T09:40:00Z') }
    ports.capture.mockResolvedValue({ capture_anchor: lastSuccess.id, deltas: [] })
    const prepare = async (actor: string) => {
      const f = fixture(legacy, null, undefined, { searchHistory: { actor, rows, lastSuccess } })
      expect((await f.service.requestWake(tenantId, userId, 'history-wake', 'manual')).status).toBe('queued')
      const saved = f.writes().find(query => query.sql.startsWith('insert into "chat_messages"'))!
      const wakeText = saved.parameters.find(value => typeof value === 'string' && value.startsWith('[PROACTIVE WAKE-UP')) as string
      return { wakeText, queries: f.queries }
    }
    const owner = await prepare(userId)
    const historyRead = owner.queries.find(query => query.sql.includes('/* proactive_search_history_steps */'))!
    expect(historyRead.sql).toContain('"turn"."agent_session_id" =')
    expect(historyRead.sql).toContain('"thread"."owner_user_id" =')
    expect(historyRead.sql).toContain("snapshot.event_type = 'proactive.run.snapshot'")
    expect(historyRead.sql).toContain('"turn"."completed_at" >')
    expect(historyRead.sql).toContain('"history_run"."finished_at" >')
    expect(historyRead.parameters).toEqual(expect.arrayContaining([tenantId, userId, sessionId, legacy.thread_id, legacy.agent_id, lastSuccess.processed_at]))
    expect(owner.wakeText).toContain(`question "TEST knowledge search", page "next" — The search reached its time limit. Call: workspace_read(${JSON.stringify({ ...knowledge, page: 'next' })})`)
    expect(owner.wakeText).toContain(`topic terms ["TEST mail search"] — The reader hit an internal data error. Call: workspace_read(${JSON.stringify(mail)})`)
    expect(owner.wakeText).toMatch(/10:46:00: Workspace search .*TEST knowledge search/)
    expect(owner.wakeText).toMatch(/10:45:00: Workspace search .*TEST mail search/)
    expect(owner.wakeText).toContain('Try again now if it still matters.')
    expect(owner.wakeText).not.toMatch(/10:4[479]:00|TEST recovered search|TEST private cursor|TEST secret diagnostic|23514/)
    expect(owner.queries.some(query => /^(update|insert).*"agent_session_step"/.test(query.sql))).toBe(false)
    expect((await prepare('foreign-actor')).wakeText).not.toContain('Search failures since your last successful wake')
  })

  it('saves a legacy v1 prompt without changing its clock or introducing optional defaults', async () => {
    const f = fixture()
    const result = await f.service.updateSettings(tenantId, userId, 3, { system_prompt: 'Updated instructions' })
    expect(f.state().settings).toEqual({ ...legacy, system_prompt: 'Updated instructions', config_revision: 4 })
    expect(result.settings.schema).toBe('sara.proactive.settings.v1')
    expect(f.state().clock).toBe('2026-11-03T10:09:00.000Z')
    expect(f.writes().map(query => query.sql.split(' set ')[0])).toEqual(['update "user_settings"', expect.stringMatching(/^insert into "settings_mutation_event"/)])
    expect(ports.usage).not.toHaveBeenCalled(); expect(ports.profile).not.toHaveBeenCalled()
  })

  it('9.18 saves and reloads the explicit persona choice without changing unrelated settings', async () => {
    const f = fixture()
    expect((await f.service.getOrInitialize(tenantId, userId)).settings.include_sara_persona).toBeUndefined()
    const result = await f.service.updateSettings(tenantId, userId, 3, { include_sara_persona: true })
    expect(f.state().settings).toEqual({ ...legacy, include_sara_persona: true, config_revision: 4 })
    expect(result.settings.include_sara_persona).toBe(true)
    expect((await f.service.getOrInitialize(tenantId, userId)).settings.include_sara_persona).toBe(true)
    expect(f.state().clock).toBe('2026-11-03T10:09:00.000Z')
  })

  it('9.18 permits an enabled empty prompt only with the explicit persona choice', async () => {
    const f = fixture()
    await expect(f.service.updateSettings(tenantId, userId, 3, { system_prompt: '  ' }))
      .rejects.toMatchObject({ code: 'PROACTIVE_NEEDS_SETUP' })
    expect(f.state().settings).toEqual(legacy)
    const saved = await f.service.updateSettings(tenantId, userId, 3, { system_prompt: '', include_sara_persona: true })
    expect(saved.needs_setup).toBe(false)
    expect(saved.settings).toMatchObject({ system_prompt: '', include_sara_persona: true })
    await expect(f.service.updateSettings(tenantId, userId, 4, { include_sara_persona: false }))
      .rejects.toMatchObject({ code: 'PROACTIVE_NEEDS_SETUP' })
    const empty = fixture({ ...legacy, system_prompt: '' })
    expect((await empty.service.getOrInitialize(tenantId, userId)).needs_setup).toBe(true)
  })

  it.each([undefined, null])('an unset daily limit (%s) reads no accounting and writes nothing', async limit => {
    const f = fixture({ ...legacy, ...(limit === undefined ? {} : { daily_limit_usd: limit }) })
    expect(await f.service.enforceDailyLimit(tenantId, userId)).toBeNull()
    expect(ports.usage).not.toHaveBeenCalled(); expect(ports.notify).not.toHaveBeenCalled()
    expect(f.writes()).toEqual([]); expect(f.events).toEqual([])
  })

  it('persists a chosen limit pause and Vienna midnight clock before notifying', async () => {
    const f = fixture({ ...legacy, daily_limit_usd: 0.001 })
    ports.notify.mockImplementation(async () => {
      expect(f.events).toEqual(['begin', 'commit'])
      expect(f.state().settings.paused_until).toBe(midnight)
      expect(f.state().clock).toBe(midnight)
      f.events.push('notify')
      return { created: true, created_at: now, id: 'unit-info' }
    })
    expect(await f.service.enforceDailyLimit(tenantId, userId)).toEqual({ status: 'daily_limit', wake_id: null })
    expect(f.events).toEqual(['begin', 'commit', 'notify'])
    expect(ports.usage).toHaveBeenCalledOnce()
    expect(ports.usage).toHaveBeenCalledWith(expect.anything(), { tenantId, userId, sessionId, now: new Date(now) })
    expect(ports.notify).toHaveBeenCalledOnce()
    expect(ports.notify).toHaveBeenCalledWith(expect.objectContaining({ tenantId, userId,
      sourceKey: 'proactive.daily_limit:2026-11-03', provenance: expect.objectContaining({ run_id: 'unit-run', step_id: 'unit-step' }) }))
  })

  it('does not emit an Info when persisting the pause fails to commit', async () => {
    const f = fixture({ ...legacy, daily_limit_usd: 0.001 }); f.failCommit()
    await expect(f.service.enforceDailyLimit(tenantId, userId)).rejects.toThrow('unit commit refused')
    expect(f.state().settings.paused_until).toBeUndefined()
    expect(f.state().clock).toBe('2026-11-03T10:09:00.000Z')
    expect(f.events).toEqual(['begin', 'rollback']); expect(ports.notify).not.toHaveBeenCalled()
  })

  it('retains the committed midnight pause if notification fails and the executor records that failure', async () => {
    const f = fixture({ ...legacy, daily_limit_usd: 0.001 })
    const failure = new Error('unit notification failed')
    ports.notify.mockRejectedValue(failure)
    await expect(f.service.enforceDailyLimit(tenantId, userId)).rejects.toThrow('unit notification failed')
    expect(f.events).toEqual(['begin', 'commit'])
    const writesBeforeFailure = f.writes().length
    await f.service.recordWakeFailure(tenantId, userId, new Date(now), failure)
    expect(f.state().settings.paused_until).toBe(midnight)
    expect(f.state().clock).toBe(midnight)
    expect(f.writes()).toHaveLength(writesBeforeFailure)
  })

  it('rechecks the ledger next day and removes the persisted pause when work may resume', async () => {
    const f = fixture({ ...legacy, daily_limit_usd: 0.001, paused_until: midnight }, midnight)
    vi.setSystemTime('2026-11-03T23:00:00.000Z'); ports.usage.mockResolvedValue(usage(0))
    expect(await f.service.enforceDailyLimit(tenantId, userId)).toBeNull()
    expect(f.state().settings).not.toHaveProperty('paused_until')
    expect(f.state().clock).toBe(midnight) // Already due; this path does not defer the wake again.
    expect(ports.usage).toHaveBeenCalledOnce(); expect(ports.notify).not.toHaveBeenCalled()
  })

  it('keeps unknown costs distinct from a reached limit without inventing a pause', async () => {
    const f = fixture({ ...legacy, daily_limit_usd: 0.001 }); ports.usage.mockResolvedValue(usage(0, false))
    expect(await f.service.enforceDailyLimit(tenantId, userId)).toEqual({ status: 'daily_cost_unavailable', wake_id: null })
    expect(f.writes()).toEqual([]); expect(ports.notify).not.toHaveBeenCalled()
  })

  it('uses a deliberately selected daily schedule and real Vienna wall-clock conversion', async () => {
    const f = fixture(legacy, null)
    const schedule = { mode: 'daily' as const, daily_at: '17:15', working_hours_only: false }
    await f.service.updateSettings(tenantId, userId, 3, { schedule })
    expect(f.state().settings).toMatchObject({ schema: 'sara.proactive.settings.v2', schedule, config_revision: 4 })
    expect(f.state().clock).toBe('2026-11-03T16:15:00.000Z')
    expect(ports.profile).toHaveBeenCalledWith(tenantId, userId)
    expect(ports.holiday).not.toHaveBeenCalled(); expect(ports.usage).not.toHaveBeenCalled()
  })

  it('Persists an explicit idle budget through the existing revisioned settings mutation', async () => {
    const f = fixture(legacy, null)
    await f.service.updateSettings(tenantId, userId, 3, { idle_reading: { enabled: false, max_items: 2 } })
    expect(f.state().settings).toMatchObject({ schema: 'sara.proactive.settings.v2', config_revision: 4,
      idle_reading: { enabled: false, max_items: 2 } })
    expect(ports.usage).not.toHaveBeenCalled()
    expect(ports.notify).not.toHaveBeenCalled()
  })

  it.each([0.01, null])('allows an explicit limit change to %s to clear the pause and bring the existing cadence clock forward', async limit => {
    const f = fixture({ ...legacy, daily_limit_usd: 0.001, paused_until: midnight }, midnight)
    await f.service.updateSettings(tenantId, userId, 3, { daily_limit_usd: limit })
    expect(f.state().settings).toMatchObject({ daily_limit_usd: limit, schema: 'sara.proactive.settings.v2' })
    expect(f.state().settings).not.toHaveProperty('paused_until')
    expect(f.state().clock).toBe('2026-11-03T10:15:00.000Z')
    expect(ports.usage).not.toHaveBeenCalled(); expect(ports.notify).not.toHaveBeenCalled()
  })
})


describe('9.8 W1 real tick decisions with synthetic SQL ports', () => {
  const configured = { ...legacy, interval_minutes: 30 as const, activated_at: '2026-11-03T09:00:00.000Z' }
  const slot = { scheduled_due_at: '2026-11-03T09:30:00.000Z', next_due_at: '2026-11-03T10:00:00.000Z',
    attempt: 1, cadence_key: JSON.stringify([configured.activated_at, 30, null]),
    confirmation_deadline_at: '2026-11-03T09:36:00.000Z', catch_up_slots: 0 }
  const wake = (payload: Record<string, unknown>) => ({ id: 'unit-wake', created_at: new Date('2026-11-03T09:30:00Z'),
    processed_at: new Date('2026-11-03T09:31:00Z'), event_payload: { ...slot, ...payload } })
  const admissions = (f: ReturnType<typeof fixture>) => f.writes()
    .filter(query => query.sql.startsWith('insert into "agent_session_pending_event"') && query.parameters.includes('proactive.wakeup'))
    .map(query => query.parameters.find(value => value && typeof value === 'object' && (value as any).admission_state === 'pending') as Record<string, unknown>)
  it('uses the planned slot despite a human turn moving the session timestamp', async () => {
    const f = fixture(configured, '2026-11-03T10:27:00Z', undefined, {
      latest: wake({ outcome: 'completed', completed_at: '2026-11-03T09:37:00Z' }) })
    const request = vi.spyOn(f.service, 'requestWake')
    const result = await f.service.tickWake(tenantId, userId)
    expect(admissions(f)).toEqual([expect.objectContaining({ scheduled_due_at: '2026-11-03T10:00:00.000Z',
      next_due_at: '2026-11-03T10:30:00.000Z', attempt: 1, admission_state: 'pending', config_revision: 3 })])
    expect(request).not.toHaveBeenCalled(); expect(ports.capture).not.toHaveBeenCalled()
    expect(ports.dispatch).not.toHaveBeenCalled()
    expect(ports.admissionQueueAdd).toHaveBeenCalledWith('prepare-proactive-wake', expect.objectContaining({
      tenant_id: tenantId, requested_by_user_id: userId, proactive_admission_id: result.wake_id,
      agent_session_id: sessionId }), expect.objectContaining({ jobId: `proactive_admission_${result.wake_id}`, attempts: 1 }))
    expect(f.writes().filter(q => q.sql.startsWith('insert into "agent_session_pending_event"') && q.parameters.includes('proactive.tick'))).toHaveLength(2)
  })
  it('republishes an unstarted wake using its existing turn, never creates a second wake', async () => {
    vi.setSystemTime('2026-11-03T09:32:00Z')
    const f = fixture(configured, slot.next_due_at, undefined, {
      pending: wake({ chat_turn_id: 'unit-turn' }) })
    const request = vi.spyOn(f.service, 'requestWake')
    expect(await f.service.tickWake(tenantId, userId)).toEqual({ status: 'queued', wake_id: 'unit-wake' })
    expect(ports.dispatch).toHaveBeenCalledWith({ tenantId, threadId: configured.thread_id, sessionId })
    expect(request).not.toHaveBeenCalled()
  })
  it('confirms a started wake even if its cause has already been acknowledged', async () => {
    vi.setSystemTime('2026-11-03T09:32:00Z')
    const pending = wake({ chat_turn_id: 'unit-turn' })
    const f = fixture(configured, slot.next_due_at, undefined, { pending, latest: pending,
      started: { id: 'real-run', started_at: new Date('2026-11-03T09:31:00Z') } })
    const request = vi.spyOn(f.service, 'requestWake')
    await f.service.tickWake(tenantId, userId)
    expect(request).not.toHaveBeenCalled(); expect(ports.dispatch).not.toHaveBeenCalled()
    expect(f.writes().some(q => q.parameters.some(p => p && typeof p === 'object' && (p as any).decision === 'confirmed'))).toBe(true)
  })
  it('waits two minutes after failure then retries the same slot, rather than waiting an interval', async () => {
    const previous = wake({ outcome: 'failed', completed_at: '2026-11-03T09:59:00.000Z' })
    const f = fixture(configured, slot.next_due_at, undefined, { latest: previous })
    const request = vi.spyOn(f.service, 'requestWake')
    await f.service.tickWake(tenantId, userId)
    expect(admissions(f)).toEqual([]); expect(ports.admissionQueueAdd).not.toHaveBeenCalled()
    vi.setSystemTime('2026-11-03T10:01:00Z')
    await f.service.tickWake(tenantId, userId)
    expect(admissions(f)).toEqual([expect.objectContaining({ scheduled_due_at: slot.scheduled_due_at, attempt: 2 })])
    expect(admissions(f)[0]).not.toHaveProperty('outcome')
    expect(admissions(f)[0]).not.toHaveProperty('completed_at')
    expect(ports.admissionQueueAdd).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled(); expect(ports.capture).not.toHaveBeenCalled()
  })
  it('creates only one catch-up after restart and reports skipped slots explicitly', async () => {
    vi.setSystemTime('2026-11-03T11:12:00Z')
    const f = fixture(configured, '2026-11-03T09:30:00Z')
    const request = vi.spyOn(f.service, 'requestWake')
    await f.service.tickWake(tenantId, userId)
    expect(admissions(f)).toEqual([expect.objectContaining({ scheduled_due_at: '2026-11-03T11:00:00.000Z',
      next_due_at: '2026-11-03T11:30:00.000Z', catch_up_slots: 3 })])
    expect(ports.admissionQueueAdd).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled(); expect(ports.capture).not.toHaveBeenCalled()
  })
  it('retains a failed older slot after a later slot was already started', async () => {
    vi.setSystemTime('2026-11-03T10:10:00Z')
    const older = wake({ outcome: 'failed', completed_at: '2026-11-03T10:07:00.000Z' })
    const later = wake({ scheduled_due_at: '2026-11-03T10:00:00.000Z', next_due_at: '2026-11-03T10:30:00.000Z',
      outcome: 'completed', completed_at: '2026-11-03T10:09:00.000Z' })
    const f = fixture(configured, '2026-11-03T10:30:00Z', undefined, { latest: later, retry: older })
    const request = vi.spyOn(f.service, 'requestWake')
    await f.service.tickWake(tenantId, userId)
    expect(admissions(f)).toEqual([expect.objectContaining({ scheduled_due_at: slot.scheduled_due_at, attempt: 2 })])
    expect(ports.admissionQueueAdd).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled(); expect(ports.capture).not.toHaveBeenCalled()
  })
  it('queues the bell obligation after two failed slots even before the current slot exhausts its attempts', async () => {
    const previous = wake({ outcome: 'failed', failure_code: 'worker_failed', completed_at: '2026-11-03T09:59:00Z' })
    const f = fixture(configured, slot.next_due_at, undefined, { latest: previous,
      terminal: [{ outcome: 'failed' }, { outcome: 'failed' }] })
    const alarm = vi.spyOn(f.service as any, 'queueWakeAlarm').mockResolvedValue(undefined)
    await f.service.tickWake(tenantId, userId)
    expect(alarm).toHaveBeenCalledWith(tenantId, userId, configured, 'unit-wake', 'worker_failed')
  })
  it('stops run retries after the third failed attempt and queues the bell obligation', async () => {
    const previous = wake({ attempt: 3, outcome: 'failed', failure_code: 'worker_failed',
      completed_at: '2026-11-03T09:59:00Z', next_due_at: '2026-11-03T10:30:00.000Z' })
    const f = fixture(configured, '2026-11-03T10:30:00Z', undefined, { latest: previous, exhausted: [{ id: 'unit-wake', reason: 'worker_failed' }] })
    const alarm = vi.spyOn(f.service as any, 'queueWakeAlarm').mockResolvedValue(undefined)
    const request = vi.spyOn(f.service, 'requestWake')
    await f.service.tickWake(tenantId, userId)
    expect(request).not.toHaveBeenCalled(); expect(admissions(f)).toEqual([])
    expect(ports.admissionQueueAdd).not.toHaveBeenCalled()
    expect(alarm).toHaveBeenCalledOnce()
  })
  it('queues the bell obligation if the 6-minute confirmation deadline expires and keeps the same wake dispatchable', async () => {
    vi.setSystemTime('2026-11-03T09:36:00Z')
    const f = fixture(configured, slot.next_due_at, undefined, { pending: wake({ trigger: 'heartbeat', chat_turn_id: 'unit-turn' }) })
    const alarm = vi.spyOn(f.service as any, 'queueWakeAlarm').mockResolvedValue(undefined)
    await f.service.tickWake(tenantId, userId)
    expect(alarm).toHaveBeenCalledWith(tenantId, userId, configured, 'unit-wake', 'wake_start_unconfirmed')
    expect(ports.dispatch).toHaveBeenCalledOnce()
  })
  it('refuses a slot selected before an interval/settings change without capturing sources', async () => {
    const f = fixture({ ...configured, interval_minutes: 15 })
    expect(await f.service.requestWake(tenantId, userId, 'obsolete-slot', 'heartbeat', slot))
      .toEqual({ status: 'not_due', wake_id: null })
    expect(ports.capture).not.toHaveBeenCalled()
    expect(f.writes()).toEqual([])
  })

  it('delivers one slot alarm through scheduler provenance and only then acknowledges the obligation', async () => {
    const alarm = { id: 'attempt-three', root_id: 'attempt-one', event_payload: {
      alarm_due_at: now, alarm_reason: 'worker_failed', scheduled_due_at: slot.scheduled_due_at } }
    const f = fixture(configured, slot.next_due_at, undefined, { alarms: [alarm] })
    await (f.service as any).deliverWakeAlarms(tenantId, userId, configured)
    expect(ports.notify).toHaveBeenCalledWith(expect.objectContaining({
      title: 'B konnte nicht geweckt werden', entityId: 'attempt-one', sourceKey: 'proactive.wakeup:attempt-one',
      provenance: { actor: 'proactive_scheduler', requested_by_user_id: userId, session_id: sessionId, wake_id: 'attempt-one' } }))
    const ack = f.writes().find(q => q.sql.includes("'alarm_notified_at'"))
    expect(ack).toBeDefined()
    expect(ack!.parameters).toContain('attempt-three')
    expect(ack!.parameters).toContain('unit-info')
  })
  it('retains an undelivered alarm without blocking the wake retry owner', async () => {
    const f = fixture(configured, slot.next_due_at, undefined, { alarms: [{ id: 'failed-attempt', root_id: 'slot-root',
      event_payload: { alarm_due_at: now, alarm_reason: 'worker_failed' } }] })
    ports.notify.mockRejectedValue(new Error('Notification unavailable'))
    await expect((f.service as any).deliverWakeAlarms(tenantId, userId, configured)).resolves.toBeUndefined()
    expect(f.writes().some(q => q.sql.includes("'alarm_notified_at'"))).toBe(false)
    expect(f.writes().some(q => q.sql.includes("'alarm_delivery_failed_at'"))).toBe(true)
  })

})
