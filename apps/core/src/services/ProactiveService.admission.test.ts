import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { ProactiveService } from './ProactiveService'
import type { ProactiveSettings } from './ProactivePolicy'
import { proactiveCadenceKey } from './ProactiveWakeReliability'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { OperationError } from '../utils/errors'

const external = vi.hoisted(() => ({ queue: null as any, notify: vi.fn(), dispatch: vi.fn(), createTurn: vi.fn(), routineProfile: vi.fn() }))
vi.mock('../queues', () => ({ getAiEmployeeRunQueue: () => external.queue }))
vi.mock('../config/database', () => ({ getDatabase: () => { throw new Error('A local test database must be supplied') } }))
vi.mock('../ai-employees/canonical/promptContext', () => ({
  loadCanonicalPromptPreferences: async () => ({ settings_time_zone: 'Europe/Vienna', user_language: { primary_language: 'de' } }),
  resolveCanonicalPromptTemporalContext: () => ({ time_zone: 'Europe/Vienna', source: 'settings' }), resolveServerTimeZone: () => 'UTC',
}))
vi.mock('./chat/ChatSessionRecoveryService', () => ({ resetTerminalChatSessionForNextRun: vi.fn() }))
vi.mock('../ai-employees/canonical/tools/registry', () => ({ canonicalAgentToolRegistryEntries: [] }))
vi.mock('../ai-employees/canonical/tools/surfaces/chat', () => ({ getCanonicalAgentChatToolSurface: () => ({ tools: [], gatedTools: [] }) }))
vi.mock('../ai-employees/canonical/sources/chat/context', () => ({ loadChatCapabilities: async () => ({}) }))
vi.mock('./ApiKeyService', () => ({ listTenantCatalogModels: async () => [] }))
vi.mock('./AgentRuntimeService', () => ({ AgentRuntimeService: class { async resolveAgentModelRuntimeForUser() { return { model: 'test' } } } }))
vi.mock('./ProactiveDelta', () => ({ captureProactiveDelta: async () => ({ capture_anchor: null, deltas: [], information: { mail: [], tasks: [], knowledge: [], chats: [], calendar: [], routines: [], decisions: [] } }),
  captureProactiveSourceInformation: async (_db: unknown, _tenant: unknown, _user: unknown, _settings: unknown, batch: unknown) => batch,
  snapshotProactiveSourceDisclosure: async () => new Map(),
}))
vi.mock('./ProactiveOwnerMessages', () => ({ captureProactiveOwnerMessages: async () => ({ messages: [], source_proofs: [] }) }))
vi.mock('./atomic-units/ChatNoteService', () => ({ ChatNoteService: class { async readCurrent() { return { status: 'complete', notes: [] } } } }))
vi.mock('./ProactiveDailyLimit', () => ({ evaluateProactiveDailyLimit: vi.fn(), notifyProactiveDailyLimit: vi.fn(), readDailyLimitProvenance: vi.fn() }))
vi.mock('./read-adapters/BackgroundWorkReadAdapter', () => ({
  readBackgroundActions: async () => ({ records: [], limitations: [] }),
  readBackgroundObjects: async () => ({ records: [], source_refs: [], limitations: [] }),
  readBackgroundDeliveredDocuments: async () => ({ records: [] }),
}))
vi.mock('../ai-employees/registry', () => ({ getDefaultNewChatAgentLoopVersionId: () => 'canonical' }))
vi.mock('./AgentService', () => ({ AgentService: class {} }))
vi.mock('./ChatService', () => ({ ChatService: class {} }))
vi.mock('./chat/createChatSession', () => ({ createChatSession: vi.fn() }))
vi.mock('./chat/ChatTurnLifecycleService', () => ({ ChatTurnLifecycleService: class { dispatchNext = external.dispatch; createOrGet = external.createTurn } }))
vi.mock('./RuntimeInstanceHeartbeatService', () => ({ getRuntimeBuildMetadata: () => ({ build_commit: 'a'.repeat(40) }) }))
vi.mock('../config/runtimeEnvironment', async importOriginal => ({ ...await importOriginal<typeof import('../config/runtimeEnvironment')>(), getCapturedRuntimeEnvironment: () => 'demo' }))
vi.mock('../queues/runtimeQueueNames', () => ({ withIngressRuntimeProvenance: (data: any, provenance: any) => ({ ...data, runtime_environment: provenance.runtimeEnvironment, ingress_release_sha: provenance.ingressReleaseSha }) }))
vi.mock('./logging/AuditLogService', () => ({ auditLogService: {} }))
vi.mock('./AutomationService', () => ({ AutomationService: class { routineProfile = external.routineProfile } }))
vi.mock('./NotificationService', () => ({ NotificationService: class { notifySaraInfo = external.notify } }))

const TENANT = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const SESSION = '33333333-3333-4333-8333-333333333333'
const THREAD = '44444444-4444-4444-8444-444444444444'
const AGENT = '55555555-5555-4555-8555-555555555555'
const TURN = '66666666-6666-4666-8666-666666666666'
const DUE = '2026-11-06T17:25:06.052Z'
const settings = (): ProactiveSettings => ({ schema: 'sara.proactive.settings.v2', enabled: true,
  interval_minutes: 30, system_prompt: 'TEST owner instruction', wake_prompt: '', model: null,
  tool_denylist: [], delta_sources: { mail: true, tasks: true, knowledge: true, activity: true },
  agent_id: AGENT, thread_id: THREAD, session_id: SESSION, config_revision: 22,
  last_successful_wake_at: null, last_wake_id: null, delta_started_at: '2026-11-04T21:48:33.405Z',
  activated_at: '2026-11-04T21:48:33.405Z' })

/** Stand-in SQL driver: real Kysely builds and scopes every query; only storage/queue/provider I/O is replaced. */
function fixture(onQuery?: (query: CompiledQuery) => void) {
  let tables: Record<string, any[]> = {
    user_roles: [{ tenant_id: TENANT, user_id: USER, role: 'user' }],
    user_settings: [{ id: 'setting', tenant_id: TENANT, user_id: USER, key: 'sara.proactive', value: settings() }],
    agent_session: [{ id: SESSION, tenant_id: TENANT, agent_id: AGENT, source_entity_id: THREAD,
      session_type: 'chat', source_entity_type: 'chat_thread', agent_loop_version: 'canonical', next_recheck_at: new Date(DUE) }],
    chat_threads: [{ id: THREAD, tenant_id: TENANT, owner_user_id: USER, assigned_agent_id: AGENT, visibility: 'private', is_archived: false }],
    agent_session_pending_event: [], proactive_wake_detail: [], agent_session_run: [], chat_turn: [], chat_messages: [], settings_mutation_event: [],
  }
  const queries: CompiledQuery[] = []
  let transactionSnapshot: typeof tables | undefined
  let failAudit = false
  const tableName = (node: any): string => node.kind === 'AliasNode' ? tableName(node.node) : node.table.identifier.name
  const identifier = (node: any): string => node.column?.name ?? node.name
  const rawText = (node: any) => node.sqlFragments.join('?').replace(/\s+/g, ' ')
  // The database trigger derives these nullable selectors from the unchanged payload writers.
  function refreshWakeColumns(row: any) {
    if (row.event_type !== 'proactive.wakeup') return
    for (const key of ['cadence_key', 'outcome', 'attempt', 'admission_state'])
      row[key] = row.event_payload[key] ?? null
    for (const key of ['scheduled_due_at', 'alarm_due_at', 'alarm_notified_at'])
      row[key] = row.event_payload[key] == null ? null : new Date(row.event_payload[key])
  }
  function value(node: any, row: any): any {
    if (node.kind === 'ValueNode') return node.value
    if (node.kind === 'ReferenceNode') return row[node.table ? `${tableName(node.table)}.${identifier(node.column.column)}` : identifier(node.column.column)]
    if (node.kind === 'PrimitiveValueListNode') return node.values
    if (node.kind !== 'RawNode') throw new Error(`Unsupported value ${node.kind}`)
    const text = rawText(node), values = node.parameters.map((p: any) => value(p, row))
    if (text.includes('event_payload ||')) {
      const payload = { ...row.event_payload }
      if (text.includes("'last_enqueue_check_at'")) payload.last_enqueue_check_at = values[0]
      else if (text.includes("'alarm_due_at'")) { payload.alarm_due_at ??= values[0]; payload.alarm_reason = values[1] }
      else if (text.includes("'alarm_notified_at'")) { payload.alarm_notified_at = values[0]; payload.alarm_notification_id = values[1] }
      else if (text.includes("'alarm_delivery_failed_at'")) payload.alarm_delivery_failed_at = values[0]
      else if (text.includes("'chat_turn_id'")) payload.chat_turn_id = values[1]
      else Object.assign(payload, ...values.filter((v: any) => typeof v === 'string' && v.startsWith('{')).map((v: string) => JSON.parse(v)))
      return payload
    }
    throw new Error(`Unsupported raw value ${text}`)
  }
  function matches(node: any, row: any): boolean {
    if (!node) return true
    if (node.kind === 'WhereNode') return matches(node.where, row)
    if (node.kind === 'ParensNode') return matches(node.node, row)
    if (node.kind === 'AndNode') return matches(node.left, row) && matches(node.right, row)
    if (node.kind === 'OrNode') return matches(node.left, row) || matches(node.right, row)
    if (node.kind === 'BinaryOperationNode') {
      const left = value(node.leftOperand, row), right = value(node.rightOperand, row)
      switch (node.operator.operator) {
        case '=': case 'is': return left === right
        case '!=': case 'is not': return left !== right
        case 'in': return right.includes(left)
        default: throw new Error(`Unsupported operator ${node.operator.operator}`)
      }
    }
    if (node.kind !== 'RawNode') throw new Error(`Unsupported predicate ${node.kind}`)
    const text = rawText(node), values = node.parameters.map((p: any) => value(p, row)), payload = row.event_payload
    if (text.includes('NOT EXISTS')) return true // fixture has no started runs
    if (text.includes("value->>'thread_id'")) return row.value.thread_id === values[0]
    if (text.includes("'outcome' IS NULL")) return payload.outcome == null
    if (text.includes("admission_state IS DISTINCT FROM 'superseded'")) return row.admission_state !== 'superseded'
    if (text.includes("'admission_state'='pending'")) return payload.admission_state === 'pending' && (!text.includes("'execution_principal'") || payload.execution_principal === values[0])
    if (text.includes("'cadence_key'")) return payload.cadence_key === values[0]
    if (text.replaceAll(' ', '').includes("'outcome'='completed'")) return payload.outcome === 'completed'
    if (text.includes("'last_enqueue_check_at'")) return !payload.last_enqueue_check_at || Date.parse(payload.last_enqueue_check_at) < new Date(values[0]).getTime()
    if (text.includes("processed_at IS NULL OR created_at > now() - interval '24 hours'"))
      return row.processed_at == null || row.created_at.getTime() > Date.now() - 24 * 60 * 60 * 1000
    throw new Error(`Unsupported raw predicate ${text}`)
  }
  const result = (rows: any[]) => ({ rows: structuredClone(rows), numAffectedRows: BigInt(rows.length) })
  const driver = new DummyDriver()
  driver.beginTransaction = async () => { transactionSnapshot = structuredClone(tables) }
  driver.commitTransaction = async () => { transactionSnapshot = undefined }
  driver.rollbackTransaction = async () => { if (transactionSnapshot) tables = transactionSnapshot; transactionSnapshot = undefined }
  driver.acquireConnection = async () => ({ executeQuery: async (q: CompiledQuery) => {
    queries.push(q)
    onQuery?.(q)
    const node = q.query as any
    if (node.kind === 'RawNode') {
      if (q.sql.includes('/* proactive_wake_alarms_v2 */')) return result(tables.agent_session_pending_event.filter(r => r.tenant_id === TENANT && r.session_id === SESSION && r.alarm_due_at && !r.alarm_notified_at).map(r => ({ ...r, root_id: r.id })))
      // Advisory lock, terminal-turn reconciliation, exhausted/retry-slot scans: no terminal rows in this fixture.
      return result([])
    }
    if (node.kind === 'InsertQueryNode') {
      const name = tableName(node.into)
      if (name === 'settings_mutation_event' && failAudit) throw new Error('Audit persistence failed')
      const values = node.values.values[0].values
      const row = Object.fromEntries(node.columns.map((c: any, i: number) => [c.column.name, values[i]?.kind ? value(values[i], {}) : values[i]]))
      if (row.dedupe_key && tables[name].some(r => r.tenant_id === row.tenant_id && r.dedupe_key === row.dedupe_key)) return result([])
      if (name === 'agent_session_pending_event') refreshWakeColumns(row)
      tables[name].push(structuredClone(row))
      return result([row])
    }
    if (node.kind === 'UpdateQueryNode') {
      const name = tableName(node.table)
      const rows = tables[name].filter(r => matches(node.where, r))
      for (const row of rows) {
        for (const update of node.updates) row[update.column.column.name] = value(update.value, row)
        if (name === 'agent_session_pending_event') refreshWakeColumns(row)
      }
      return result(rows)
    }
    if (node.kind === 'SelectQueryNode') {
      const source = node.from.froms[0], name = tableName(source)
      let rows = tables[name].map(row => {
        if (source.kind !== 'AliasNode') return row
        const expanded = { ...row, ...Object.fromEntries(Object.entries(row).map(([key, val]) => [`${source.alias.name}.${key}`, val])) }
        if (name === 'agent_session' && node.joins?.length) for (const [key, val] of Object.entries(tables.chat_threads[0])) expanded[`thread.${key}`] = val
        return expanded
      }).filter(row => matches(node.where, row))
      if (node.orderBy) rows = rows.sort((a, b) => b.created_at?.getTime() - a.created_at?.getTime())
      return result(rows)
    }
    throw new Error(`Unexpected statement ${q.sql}`)
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<any>({ dialect: { createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
    createQueryCompiler: () => new PostgresQueryCompiler(), createIntrospector: d => new PostgresIntrospector(d) } })
  external.createTurn.mockImplementation(async (input, transactionDb) => {
    expect(transactionSnapshot, 'carrier, wake pins and turn must share one transaction').toBeDefined()
    await transactionDb.insertInto('chat_turn').values({ id: TURN, tenant_id: input.tenantId,
      thread_id: input.threadId, agent_session_id: input.agentSessionId, user_message_id: input.userMessageId,
      requested_by_user_id: input.requestedByUserId, status: 'queued' }).execute()
    return { id: TURN }
  })
  const jobs = new Map<string, any>()
  external.queue = { getJob: vi.fn(async (id: string) => jobs.get(id)), add: vi.fn(async (name: string, data: any, options: any) => {
    expect(transactionSnapshot, 'admission must commit before queue publication').toBeUndefined()
    const wake = tables.agent_session_pending_event.find(row => row.id === data.proactive_admission_id)
    expect(wake?.event_payload.admission_state).toBe('pending')
    const job = { id: options.jobId, name, data, getState: async () => 'active', remove: async () => { jobs.delete(options.jobId) } }
    jobs.set(options.jobId, job); return job
  }) }
  return { db, queries, jobs, service: new ProactiveService(db),
    get tables() { return tables }, transactionOpen: () => transactionSnapshot !== undefined, failAudit: () => { failAudit = true } }
}

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-06T17:25:07.234Z'))
  external.notify.mockReset().mockResolvedValue({ id: 'alarm' })
  external.dispatch.mockReset().mockResolvedValue({})
  external.createTurn.mockReset()
  external.routineProfile.mockReset().mockResolvedValue({})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

const wakes = (f: ReturnType<typeof fixture>) => f.tables.agent_session_pending_event.filter(row => row.event_type === 'proactive.wakeup')
const ticks = (f: ReturnType<typeof fixture>) => f.tables.agent_session_pending_event.filter(row => row.event_type === 'proactive.tick')

describe('9.8 W1b durable admission', () => {
  it.each([
    ['2026-11-06T17:25:06.051Z', 'not_due'],
    ['2026-11-06T17:25:06.052Z', 'queued'],
    ['2026-11-06T17:25:07.986Z', 'queued'],
  ] as const)('uses the slot decision time after slow history reads: %s → %s', async (decisionAt, status) => {
    vi.setSystemTime(new Date('2026-11-06T17:25:04.000Z'))
    const f = fixture(query => {
      // The retry/history scan finishes after tick entry; no new heartbeat is needed.
      if (query.sql.includes('/* proactive_wake_retry_v2 */') && query.sql.includes('WITH attempts AS MATERIALIZED'))
        vi.setSystemTime(new Date(decisionAt))
    })
    expect(await f.service.tickWake(TENANT, USER)).toMatchObject({ status })
    if (status === 'queued') {
      expect(wakes(f)).toHaveLength(1)
      expect(wakes(f)[0].event_payload).toMatchObject({
        scheduled_due_at: DUE, next_due_at: '2026-11-06T17:55:06.052Z', attempt: 1,
      })
      expect(ticks(f).some(row => row.event_payload.decision === 'not_due')).toBe(false)
    } else {
      expect(wakes(f)).toHaveLength(0)
      expect(external.queue.add).not.toHaveBeenCalled()
    }
    await f.db.destroy()
  })

  it('admits a legacy interval without routine-profile access and preserves owner binding', async () => {
    const f = fixture()
    external.routineProfile.mockRejectedValue(Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' }))
    await expect(f.service.tickWake(TENANT, '99999999-9999-4999-8999-999999999999'))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(external.routineProfile).not.toHaveBeenCalled()

    expect(await f.service.tickWake(TENANT, USER)).toMatchObject({ status: 'queued', wake_id: expect.any(String) })
    expect(wakes(f)).toHaveLength(1)
    expect(external.routineProfile).not.toHaveBeenCalled()
    await f.db.destroy()
  })

  it('claims one enqueue check per UTC minute bucket despite elapsed-time jitter', async () => {
    const f = fixture()
    const admitted = await f.service.tickWake(TENANT, USER)
    const wake = wakes(f)[0]

    vi.setSystemTime(new Date('2026-11-06T19:28:10.932Z'))
    expect(await f.service.tickWake(TENANT, USER)).toMatchObject({ status: 'queued', wake_id: admitted.wake_id })
    expect(wake.event_payload.last_enqueue_check_at).toBe('2026-11-06T19:28:10.932Z')
    vi.setSystemTime(new Date('2026-11-06T19:29:04.000Z'))
    expect(await f.service.tickWake(TENANT, USER)).toMatchObject({ status: 'queued', wake_id: admitted.wake_id })
    expect(wake.event_payload.last_enqueue_check_at).toBe('2026-11-06T19:29:04.000Z')

    vi.setSystemTime(new Date('2026-11-06T19:29:55.000Z'))
    expect(await f.service.tickWake(TENANT, USER)).toMatchObject({ status: 'not_due', wake_id: admitted.wake_id })
    expect(wake.event_payload.last_enqueue_check_at).toBe('2026-11-06T19:29:04.000Z')
    expect(ticks(f).filter(row => row.event_payload.reason === 'confirmation_check_already_claimed')).toHaveLength(1)
    await f.db.destroy()
  })

  it('replays 17:25: slow preparation leaves the minute checks and six-minute bell runnable', async () => {
    const f = fixture()
    let finish!: (value: any) => void
    const source = vi.spyOn(f.service, 'requestWake').mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const admitted = await f.service.tickWake(TENANT, USER)
    expect(source).not.toHaveBeenCalled()
    expect(wakes(f)).toHaveLength(1)
    expect(wakes(f)[0].event_payload).toMatchObject({ admission_state: 'pending', scheduled_due_at: DUE,
      confirmation_deadline_at: '2026-11-06T17:31:06.052Z', next_due_at: '2026-11-06T17:55:06.052Z' })
    const preparing = f.service.prepareAdmission(TENANT, USER, admitted.wake_id!)
    await vi.waitFor(() => expect(source).toHaveBeenCalledOnce())
    for (let minute = 1; minute <= 6; minute++) {
      vi.setSystemTime(new Date(Date.parse('2026-11-06T17:25:07.234Z') + minute * 60_000))
      expect(await f.service.tickWake(TENANT, USER)).toMatchObject({ wake_id: admitted.wake_id, status: 'queued' })
      expect(external.notify).toHaveBeenCalledTimes(minute === 6 ? 1 : 0)
    }
    expect(external.queue.add).toHaveBeenCalledOnce() // an active deterministic job is re-used, not multiplied
    expect(ticks(f).filter(row => row.event_payload.reason === 'unconfirmed')).toHaveLength(6)
    expect(external.notify.mock.calls[0][0]).toMatchObject({ tenantId: TENANT, userId: USER,
      provenance: { actor: 'proactive_scheduler', wake_id: admitted.wake_id }, title: 'B konnte nicht geweckt werden' })
    finish({ status: 'queued', wake_id: admitted.wake_id }); await preparing
    await f.db.destroy()
  })

  it('promotes the same admitted wake through real source preparation into one pinned carrier and turn atomically', async () => {
    const f = fixture()
    const admitted = await f.service.tickWake(TENANT, USER)
    const original = structuredClone(wakes(f)[0])
    external.dispatch.mockImplementation(async () => {
      // Queue publication is after the complete carrier/turn/pins transaction committed.
      expect(f.transactionOpen()).toBe(false)
      expect(f.tables.chat_messages).toHaveLength(1); expect(f.tables.chat_turn).toHaveLength(1)
      expect(wakes(f)[0].event_payload.admission_state).toBe('admitted')
      expect(f.tables.settings_mutation_event).toHaveLength(1)
      return {}
    })
    const prepared = await f.service.prepareAdmission(TENANT, USER, admitted.wake_id!)
    expect(prepared).toEqual({ status: 'queued', wake_id: admitted.wake_id })
    expect(wakes(f)).toHaveLength(1)
    const wake = wakes(f)[0], carrier = f.tables.chat_messages[0], turn = f.tables.chat_turn[0]
    expect(wake.id).toBe(original.id)
    expect(wake.created_at).toEqual(original.created_at)
    expect(wake.event_payload).toMatchObject({ ...original.event_payload, admission_state: 'admitted', chat_turn_id: TURN,
      message_id: carrier.id, execution_principal: USER, origin: 'proactive_wakeup',
      proactive_format_version: 5,
      session_wake_cause: { cause_id: original.id, tenant_id: TENANT, session_id: SESSION, reason: 'proactive.interval' } })
    expect(wake.event_payload).toMatchObject({ scheduled_due_at: DUE,
      confirmation_deadline_at: original.event_payload.confirmation_deadline_at, next_due_at: original.event_payload.next_due_at })
    // No second copy of the details, and the scratchpad is stored by reference, never copied.
    expect(wake.event_payload).not.toHaveProperty('proactive_instruction')
    expect(wake.event_payload).not.toHaveProperty('chat_notebook')
    expect(wake.event_payload.chat_notebook_ref).toMatchObject({ schema: 'sara.proactive-notebook-ref.v1', notes_copied_into_this_wake: 0 })
    expect(Object.keys(wake.event_payload.preparation_timings).sort()).toEqual([
      'delta_ms', 'formatter_ms', 'request_wake_entry_unix_ms', 'service_entry_to_receipt_ms',
      'service_entry_unix_ms', 'source_information_ms',
    ])
    expect(Object.values(wake.event_payload.preparation_timings).every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)).toBe(true)
    expect(wake.event_payload).not.toHaveProperty('proactive_instruction_text')
    const detail = f.tables.proactive_wake_detail[0]
    expect(f.tables.proactive_wake_detail).toHaveLength(1)
    expect(detail).toMatchObject({ wake_id: wake.id, tenant_id: TENANT, wake_text: carrier.content,
      detail_sha256: wake.event_payload.wake_detail_ref.sha256, calendar: '[]' })
    expect(detail.detail).toHaveProperty('information')
    expect(carrier.content).toBe(detail.wake_text)
    expect(carrier.content).not.toContain('service_entry_unix_ms')
    expect(carrier).toMatchObject({ role: 'system', thread_id: THREAD, agent_session_id: SESSION,
      message_params: { proactive_wake_id: original.id } })
    expect(turn).toMatchObject({ id: TURN, tenant_id: TENANT, thread_id: THREAD, agent_session_id: SESSION,
      user_message_id: carrier.id, requested_by_user_id: USER })
    expect(external.createTurn).toHaveBeenCalledOnce(); expect(external.dispatch).toHaveBeenCalledOnce()
    expect(f.tables.agent_session[0].next_recheck_at).toEqual(new Date(original.event_payload.next_due_at))
    await f.db.destroy()
  })

  it('records a failed preparation queue job at its actual completion time and retries the same slot after two minutes', async () => {
    const f = fixture()
    const admitted = await f.service.tickWake(TENANT, USER)
    const job = f.jobs.get(`proactive_admission_${admitted.wake_id}`)
    job.getState = async () => 'failed'; job.finishedOn = Date.parse('2026-11-06T17:25:35Z')
    vi.setSystemTime(new Date('2026-11-06T17:26:07.234Z'))
    await f.service.tickWake(TENANT, USER)
    expect(wakes(f)).toHaveLength(1)
    expect(wakes(f)[0].event_payload).toMatchObject({ admission_state: 'failed', outcome: 'failed',
      failure_code: 'PROACTIVE_PREPARATION_WORKER_FAILED', completed_at: '2026-11-06T17:25:35.000Z',
      retry_at: '2026-11-06T17:27:35.000Z' })
    expect(f.tables.agent_session[0].next_recheck_at).toEqual(new Date('2026-11-06T17:27:35Z'))
    expect(f.jobs.size).toBe(0)
    vi.setSystemTime(new Date('2026-11-06T17:27:34Z'))
    await f.service.tickWake(TENANT, USER)
    expect(wakes(f)).toHaveLength(1); expect(f.jobs.size).toBe(0)
    vi.setSystemTime(new Date('2026-11-06T17:27:35Z'))
    await f.service.tickWake(TENANT, USER)
    expect(wakes(f)).toHaveLength(2)
    expect(wakes(f)[1].event_payload).toMatchObject({ admission_state: 'pending', attempt: 2, scheduled_due_at: DUE,
      next_due_at: '2026-11-06T17:55:06.052Z' })
    expect(f.jobs.size).toBe(1)
    await f.db.destroy()
  })

  it('recovers a failed enqueue from the persisted slot on the next minute without new source capture', async () => {
    const f = fixture()
    external.queue.add.mockRejectedValueOnce(new Error('Redis temporarily unavailable'))
    const source = vi.spyOn(f.service, 'requestWake')
    const admitted = await f.service.tickWake(TENANT, USER)
    expect(wakes(f)).toHaveLength(1)
    expect(f.jobs.size).toBe(0)
    vi.setSystemTime(new Date('2026-11-06T17:26:07.234Z'))
    await f.service.tickWake(TENANT, USER)
    expect(wakes(f)).toHaveLength(1); expect(f.jobs.size).toBe(1)
    expect(external.queue.add.mock.calls[1][2].jobId).toBe(`proactive_admission_${admitted.wake_id}`)
    expect(source).not.toHaveBeenCalled()
    await f.db.destroy()
  })

  it.each([30, 60] as const)('replans the owed slot immediately on a revision change with interval %s, even while old preparation runs', async interval => {
    const f = fixture()
    let abortOld!: (error: Error) => void
    const source = vi.spyOn(f.service, 'requestWake').mockImplementation(() => new Promise((_resolve, reject) => { abortOld = reject }))
    const first = await f.service.tickWake(TENANT, USER)
    const preparingOld = f.service.prepareAdmission(TENANT, USER, first.wake_id!)
    await vi.waitFor(() => expect(source).toHaveBeenCalledOnce())
    vi.setSystemTime(new Date('2026-11-06T17:26:07.234Z'))
    const current = f.tables.user_settings[0].value
    f.tables.user_settings[0].value = { ...current, interval_minutes: interval, config_revision: 23, wake_prompt: 'new instruction',
      activated_at: interval === 30 ? current.activated_at : '2026-11-06T17:26:04.041Z' }
    const next = await f.service.tickWake(TENANT, USER)
    expect(next.wake_id).not.toBe(first.wake_id)
    expect(wakes(f)).toHaveLength(2)
    expect(wakes(f)[0].event_payload).toMatchObject({ admission_state: 'superseded', outcome: 'cancelled', superseded_by_revision: 23 })
    expect(wakes(f)[1].event_payload).toMatchObject({ admission_state: 'pending', scheduled_due_at: DUE,
      next_due_at: interval === 30 ? '2026-11-06T17:55:06.052Z' : '2026-11-06T18:25:06.052Z',
      confirmation_deadline_at: interval === 30 ? '2026-11-06T17:31:06.052Z' : '2026-11-06T17:37:06.052Z', config_revision: 23 })
    expect(ticks(f).find(row => row.event_payload.decision === 'replanned')?.event_payload).toMatchObject({
      old_cadence_key: proactiveCadenceKey(current), cadence_key: proactiveCadenceKey(f.tables.user_settings[0].value), config_revision: 23 })
    abortOld(new OperationError('Settings changed during source capture.', 'PROACTIVE_STALE_REVISION', 409))
    expect(await preparingOld).toMatchObject({ status: 'not_due', wake_id: null })
    expect(wakes(f)).toHaveLength(2) // the late stale preparation cannot create a third wake
    expect(external.dispatch).not.toHaveBeenCalled()
    await f.db.destroy()
  })

  it('refuses session reset while an admission is pending even when there is no turn or run', async () => {
    const f = fixture()
    const admitted = await f.service.tickWake(TENANT, USER)
    f.tables.user_settings[0].value.enabled = false
    const before = structuredClone(f.tables)
    expect(f.tables.chat_turn).toHaveLength(0); expect(f.tables.agent_session_run).toHaveLength(0)
    await expect(f.service.resetSession(TENANT, USER, 22)).rejects.toMatchObject({ code: 'PROACTIVE_RESET_BUSY' })
    expect(f.tables).toEqual(before)
    expect(f.tables.user_settings[0].value).toMatchObject({ session_id: SESSION, thread_id: THREAD, config_revision: 22 })
    expect(wakes(f)[0]).toMatchObject({ id: admitted.wake_id, processed_at: null, event_payload: { admission_state: 'pending' } })
    expect(f.tables.settings_mutation_event).toHaveLength(0)
    await f.db.destroy()
  })

  it('does not prepare a foreign tenant or a wake attributed to another owner', async () => {
    const f = fixture(), source = vi.spyOn(f.service, 'requestWake')
    const admitted = await f.service.tickWake(TENANT, USER)
    await expect(f.service.prepareAdmission('99999999-9999-4999-8999-999999999999', USER, admitted.wake_id!)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    wakes(f)[0].event_payload.execution_principal = 'another-owner'
    expect(await f.service.prepareAdmission(TENANT, USER, admitted.wake_id!)).toEqual({ status: 'not_due', wake_id: null })
    expect(source).not.toHaveBeenCalled()
    await f.db.destroy()
  })

  it.each(['user', 'worker'])('audits a %s settings writer with its actual actor inside the settings transaction', async role => {
    const f = fixture()
    await runWithDatabaseTenantContext({ tenantId: TENANT, userId: USER, tenantRole: role }, () =>
      f.service.changeTopicStop(TENANT, USER, { action: 'stop', description: 'TEST topic', source_refs: ['task:123'] }))
    expect(f.tables.settings_mutation_event).toHaveLength(1)
    expect(f.tables.settings_mutation_event[0]).toMatchObject({ tenant_id: TENANT, actor_user_id: USER,
      actor_kind: role === 'worker' ? 'service' : 'user', setting_key: 'sara.proactive', scope: 'user', revision: 23,
      before_value: { config_revision: 22 }, after_value: { config_revision: 23 } })
    await f.db.destroy()
  })

  it('rolls settings back if audit persistence fails; stale and foreign writes create no audit event', async () => {
    const f = fixture()
    f.failAudit()
    await expect(f.service.changeTopicStop(TENANT, USER, { action: 'stop', description: 'TEST topic', source_refs: ['task:123'] })).rejects.toThrow('Audit persistence failed')
    expect(f.tables.user_settings[0].value.config_revision).toBe(22)
    expect(f.tables.settings_mutation_event).toHaveLength(0)
    await expect(f.service.updateSettings(TENANT, USER, 21, { interval_minutes: 60 })).rejects.toMatchObject({ code: 'PROACTIVE_STALE_REVISION' })
    await expect(f.service.changeTopicStop(TENANT, 'foreign-user', { action: 'stop', description: 'TEST topic', source_refs: ['task:123'] })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(f.tables.settings_mutation_event).toHaveLength(0)
    await f.db.destroy()
  })
})
