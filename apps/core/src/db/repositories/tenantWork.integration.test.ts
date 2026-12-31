// First, as in the worker: the chat services import each other and load only in this order.
import '../../services/AiEmployeeChatRunRecoveryService'
import { terminalChatTurnRecoveryCandidates } from '../../services/chat/ChatTurnLifecycleService'
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { recoverInterruptedAgentRunSteps } from '../../ai-employees/canonical/runtime/stepRecovery'
import { EmailEnrichLane } from '../../heartbeat/lanes/emailEnrichLane'
import { EmailGateLane } from '../../heartbeat/lanes/emailGateLane'
import { EmailSpamLane } from '../../heartbeat/lanes/emailSpamLane'
import { FeedMaterializeLane } from '../../heartbeat/lanes/feedMaterializeLane'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { PreparedWorkLedgerService } from '../../services/prepared-work/PreparedWorkLedgerService'
import { WorkPlannerQueueOutboxService, scanWorkPlannerOutboxTenants } from '../../workplanner/WorkPlannerQueueOutboxService'
import * as sessions from './agentSession'
import { listTenantsWithWork, type TenantWorkKind } from './tenantWork'

// A round asks one question and then visits only the tenants it names. For every tenant it leaves
// out, the complete visit of before is run here and must neither find nor change anything.
const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1 }) }) }) : null
const version = 'canonical-agent-v1'
const queue = { name: 'queue.dev.workplanner.coordinator', add: vi.fn(async () => { throw new Error('QUEUE_OFFLINE') }), getJob: vi.fn(async () => null) }

const mail = (values: string) => (t: string) => {
  const defaults: Record<string, string> = { spam_state: `'done'`, gate_state: `'done'`, ai_processing_state: `'completed'`, feed_state: `'done'`, direction: `'inbound'` }
  for (const part of values.split(';')) { const at = part.indexOf('='); defaults[part.slice(0, at).trim()] = part.slice(at + 1).trim() }
  return `INSERT INTO email_message(tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,received_at,${Object.keys(defaults)})
    VALUES ('${t}',gen_random_uuid(),'google',gen_random_uuid(),'${randomUUID()}','x',now(),${Object.values(defaults)})`
}
const row = (table: string, values: Record<string, string>) => (t: string) =>
  `INSERT INTO ${table}(tenant_id,${Object.keys(values)}) VALUES ('${t}',${Object.values(values)})`
const id = 'gen_random_uuid()', past = `now()-interval '2 hours'`, future = `now()+interval '3 days'`
const turn = (status: string) => row('chat_turn', { agent_id: id, agent_loop_version: `'${version}'`, thread_id: id, user_message_id: id, status: `'${status}'`, updated_at: past, created_at: past })
const session = (extra: Record<string, string>) => row('agent_session', { id, session_type: `'task'`, source_entity_type: `'task'`, source_entity_id: id,
  agent_id: id, agent_loop_version: `'${version}'`, status: `'active'`, ...extra })
const job = (status: string) => row('prepared_job', { lane: `'prepared.embedding'`, source_hash: `'x'`, job_version: `'v'`, idempotency_key: `'${randomUUID()}'`, status: `'${status}'` })
const planner = row('workplanner_run', { capability_id: `'x'`, capability_version: `'1'`, plan_version: `'1'`, status: `'queued'`, idempotency_key: `'k'` })

/** One tenant each: every state a round can meet, among them due, not yet due and abandoned work. */
const cases: Array<[string, TenantWorkKind, Array<(t: string) => string>]> = [
  ['spam pending', 'mail_spam', [mail(`spam_state='pending';gate_state='pending'`)]],
  ['spam retry due', 'mail_spam', [mail(`spam_state='error';spam_next_retry_at=${past}`)]],
  ['spam retry later', 'mail_spam', [mail(`spam_state='error';spam_next_retry_at=${future}`)]],
  ['spam reservation expired', 'mail_spam', [mail(`spam_state='processing';spam_lease_until=${past}`)]],
  ['gate pending', 'mail_gate', [mail(`gate_state='pending'`)]],
  ['gate reservation expired', 'mail_gate', [mail(`gate_state='processing';gate_lease_until=${past}`)]],
  ['gate pending, own mail', 'mail_gate', [mail(`spam_state='error';spam_next_retry_at=${future};gate_state='pending';direction='outbound'`)]],
  ['enrich pending', 'mail_enrich', [mail(`ai_processing_state='pending'`)]],
  ['enrich retry later', 'mail_enrich', [mail(`ai_processing_state='failed';enrich_next_retry_at=${future}`)]],
  ['feed pending', 'mail_feed', [mail(`feed_state='pending'`)]],
  ['feed retry due', 'mail_feed', [mail(`feed_state='error';feed_next_retry_at=${past}`)]],
  ['feed reservation expired', 'mail_feed', [mail(`feed_state='processing';feed_lease_until=${past}`)]],
  ['background turn', 'chat_background_turns', [turn('background')]],
  ['queued turn', 'chat_waiting_turns', [turn('queued')]],
  ['running turn', 'chat_waiting_turns', [turn('running')]],
  ['active chat session', 'chat_active_sessions', [session({ session_type: `'chat'`, source_entity_type: `'chat_thread'`, active_run_id: id })]],
  ['finished presentation', 'chat_presentations', [row('agent_session_pending_event', { id, session_id: id, event_type: `'session.presentation_finished'`, event_payload: `'{}'` })]],
  ['employee task', 'employee_tasks', [row('task', { hat_id: id, title: `'x'`, assigned_agent_id: id, agent_loop_version: `'${version}'`, status: `'todo'`, control_state: `'active'` })]],
  ['recheck due', 'employee_sessions', [session({ next_recheck_at: past })]],
  ['recheck later', 'employee_sessions', [session({ next_recheck_at: future })]],
  ['left wake cause', 'employee_sessions', [t => { const s = randomUUID(); return session({ id: `'${s}'` })(t) + ';' +
    row('agent_session_pending_event', { id, session_id: `'${s}'`, event_type: `'session.timer_wake'`, event_payload: `'{}'` })(t) }]],
  ['proactive binding', 'proactive_bindings', [row('user_settings', { user_id: id, key: `'sara.proactive'`, value: `'{}'` })]],
  ['interrupted run', 'run_recovery', [row('agent_session_run', { id, session_id: id, started_at: past, lease_expires_at: past })]],
  ['queued chat action', 'run_recovery', [row('action_log', { trace_id: id, idempotency_key: `'k'`, hat_id: id, actor_type: `'agent'`, actor_id: id, intent_json: `'{}'`, source: `'chat'`, status: `'queued'` })]],
  ['open prepared job', 'prepared_retirement', [job('pending')]],
  ['skipped without reason', 'prepared_retirement', [job('skipped')]],
  ['open asset job', 'prepared_retirement', [row('asset_processing_jobs', { asset_id: id, asset_version_id: id, job_type: `'text_extract'`, status: `'pending'`, attempts: '3', max_attempts: '3' })]],
  ['open enrichment', 'prepared_retirement', [row('object_enrichment_job', { object_ref_id: id, job_kind: `'initial'`, input_hash: `'x'`, status: `'pending'`, attempt: '3', max_attempts: '3' })]],
  ['expired outbox claim', 'prepared_retirement', [planner, t => `INSERT INTO workplanner_queue_intent(tenant_id,run_id,queue_name,intent_key,trigger,status,delivery_lease_token,delivery_lease_until)
    SELECT '${t}',id,'${queue.name}','initial','start','delivering',gen_random_uuid(),${past} FROM workplanner_run WHERE tenant_id='${t}'`]],
]
const tenants = cases.map(() => randomUUID()), idle = Array.from({ length: 18 }, () => randomUUID()), all = [...tenants, ...idle]
const kinds = [...new Set(cases.map(([, kind]) => kind))]
const tables = ['email_message', 'chat_turn', 'agent_session', 'agent_session_run', 'agent_session_pending_event', 'task',
  'action_log', 'prepared_job', 'asset_processing_jobs', 'object_enrichment_job', 'workplanner_queue_intent', 'workplanner_run']

const write = async (statements: string[]) => admin!.transaction().execute(async trx => {
  await sql`SET LOCAL session_replication_role=replica`.execute(trx)
  for (const statement of statements) for (const part of statement.split(';')) await sql.raw(part).execute(trx)
})
const createTenant = (t: string) => `INSERT INTO tenant(id,name,status,settings) VALUES ('${t}','Work ${t}','active','{}')`
const fingerprint = async (t: string) => (await Promise.all(tables.map(async table => (await sql<{ h: string }>`
  SELECT md5(coalesce(string_agg(r::text,'|' ORDER BY r::text),'')) h FROM ${sql.table(table)} r WHERE tenant_id=${t}::uuid`.execute(admin!)).rows[0]!.h))).join()
const inTenant = <T>(t: string, action: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId: t, userId: null, tenantRole: 'tenant_worker', isPlatformAdmin: false }, action)
const options = (t?: string) => ({ db: getDatabase(), queue: {} as never, batch_size: 20, lease_duration_seconds: 60, worker_id: 'work-test',
  ...(t && { email_repository_tenant_id: t }) }) as never
const rows = async (page: Promise<{ rows: unknown[] }>) => (await page).rows

/** The complete work of one visit, exactly as a round runs it for one tenant. */
const visits: Record<TenantWorkKind, (t: string) => Promise<unknown[]>> = {
  mail_spam: async t => (await new EmailSpamLane().discover(options(t))).items,
  mail_gate: async t => { const lane = new EmailGateLane()
    const found = [...(await lane.discover(options(t))).items, ...(await lane.discoverLaneERetries(options(t))).items]
    await lane.recover(options(t)); return found },
  mail_enrich: async t => (await new EmailEnrichLane().discover(options(t))).items,
  mail_feed: async t => (await new FeedMaterializeLane().discover(options(t))).items,
  chat_background_turns: t => inTenant(t, () => rows(sessions.listRecoveryBackgroundDependenciesPage({ tenantId: t }, Date.now(), 60_000) as never)),
  chat_waiting_turns: t => inTenant(t, async () => [
    ...await rows(sessions.listRecoveryQueuedSessionsPage({ tenantId: t }, new Date(), { configured: false, epochMs: null }) as never),
    ...await terminalChatTurnRecoveryCandidates(getDatabase(), t, new Date()).select('turn.id').execute()]),
  chat_active_sessions: t => inTenant(t, () => rows(sessions.listRecoveryOrphanActiveSessionsPage({ tenantId: t }))),
  chat_presentations: t => inTenant(t, () => rows(sessions.listRecoveryPresentationSessionsPage({ tenantId: t }) as never)),
  employee_tasks: t => inTenant(t, async () => (await Promise.all([true, false].map(changedTasksOnly => rows(sessions.listTriggerCandidateTasksPage(
    { tenantId: t }, { runnableVersionIds: [version], changedTasksOnly }, { configured: false, epochMs: null }))))).flat()),
  employee_sessions: t => inTenant(t, async () => [...await rows(sessions.listTaskSessionRetirementCandidatesPage({ tenantId: t }, [version]) as never),
    ...await rows(sessions.listDueAgentSessionsPage({ tenantId: t }, [version], ['task', 'chat_thread'], false) as never)]),
  proactive_bindings: t => inTenant(t, () => rows(sessions.listProactiveAgentSessionBindingsPage({ tenantId: t }) as never)),
  run_recovery: t => inTenant(t, async () => { const result = await recoverInterruptedAgentRunSteps({ tenantId: t })
    return result.scannedRuns || result.recoveredSteps || result.hasMore ? [result] : [] }),
  prepared_retirement: t => inTenant(t, async () => { const ledger = new PreparedWorkLedgerService(getDatabase())
    const a = await ledger.retireObsoleteSources({ tenantId: t, limit: 100, maxAgeDays: 30 })
    const b = await ledger.retireObsolete({ tenantId: t, limit: 100, maxAgeDays: 30, apply: true })
    const c = await ledger.repairMissingSkipReasons({ tenantId: t, limit: 100 })
    const d = await new WorkPlannerQueueOutboxService(queue as never).recoverPending({ tenantId: t })
    return a.retired || b.retired.length || c || d.scanned ? [{ a, b, c, d }] : [] }),
}

describe.skipIf(!url)('a round visits every tenant that has work, and only those', () => {
  beforeAll(async () => {
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'true')
    await write(all.map(createTenant))
    await write(cases.flatMap(([, , inserts], index) => inserts.map(insert => insert(tenants[index]!))))
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    await write([...tables, 'user_settings', 'prepared_skip_reason_repair_state'].map(table => `DELETE FROM ${table} WHERE tenant_id IN (${all.map(t => `'${t}'`)})`))
    await write([`DELETE FROM tenant WHERE id IN (${all.map(t => `'${t}'`)})`])
    await admin?.destroy(); await closeDatabase()
  })

  it.each(cases.map(([name, kind], index) => [name, kind, index] as const))('names the tenant with: %s', async (_name, kind, index) => {
    expect(await listTenantsWithWork(kind)).toContain(tenants[index])
    // Without any permission nothing is asked, and a permission is never widened.
    expect(await listTenantsWithWork(kind, new Set())).toEqual([])
    expect(await listTenantsWithWork(kind, new Set(idle))).toEqual([])
    expect(await listTenantsWithWork(kind, new Set([...idle, tenants[index]!]))).toEqual([tenants[index]])
  })

  it.each(kinds)('%s: a complete visit to every tenant left out finds and changes nothing', async kind => {
    const named = new Set(await listTenantsWithWork(kind)), left = all.filter(t => !named.has(t))
    expect(left.length).toBeGreaterThan(idle.length - 1)
    for (const t of left) {
      const before = await fingerprint(t)
      expect(await visits[kind](t), `${kind}: ${cases[tenants.indexOf(t)]?.[0] ?? 'idle'}`).toEqual([])
      expect(await fingerprint(t), `${kind}: ${cases[tenants.indexOf(t)]?.[0] ?? 'idle'}`).toBe(before)
    }
  }, 180_000)

  it('names a tenant that was created after the previous round', async () => {
    const late = randomUUID(); all.push(late)
    expect(await listTenantsWithWork('mail_spam')).not.toContain(late)
    await write([createTenant(late), mail(`spam_state='pending'`)(late)])
    expect(await listTenantsWithWork('mail_spam')).toContain(late)
  })

  it('scans the outbox of tenants with runs or staged operations, without reading intents across tenants', async () => {
    const seen: string[] = [], outbox = tenants[cases.findIndex(([name]) => name === 'expired outbox claim')]!
    await runWithDatabaseTenantContext({ tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true }, () =>
      scanWorkPlannerOutboxTenants({ db: getDatabase(), stagedTenants: new Set([idle[0]!]), pageSize: 1, visit: async t => { seen.push(t) } }))
    expect(seen).toEqual(expect.arrayContaining([outbox, idle[0]]))
    expect(seen.filter(t => all.includes(t))).toHaveLength(2)
  })
})
