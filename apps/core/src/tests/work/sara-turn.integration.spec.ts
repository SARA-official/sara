import { createHash, randomUUID } from 'node:crypto'
import type { WorkOrderDetail } from '@sara/contracts'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import type { NativeToolTurnInput, NativeToolTurnResult } from '../../ai-runtime/messages/chatTurnTypes'

/** The model of the turn: every round is written here and answers what it was shown. All else is real. */
const model = vi.hoisted(() => {
  // As Demo runs it: an answer is stored with its step. Read once while the modules load.
  process.env.AGENT_RUNTIME_DURABILITY_ENABLED ??= 'true'
  process.env.SARA_RUNTIME_ENVIRONMENT ??= 'dev'
  return { rounds: undefined as undefined | Iterator<object> | AsyncIterator<object>, shown: [] as string[] }
})
vi.mock('../../ai-employees/canonical/round/model', () => ({
  answerIdentity: () => null,
  bindChatModel: async () => ({ modelId: 'written-here', runtimeKey: 'chat', ai: {
    chatCompletionWithTools: async (request: NativeToolTurnInput): Promise<NativeToolTurnResult> => {
      await request.beforeSend?.()
      const shown = request.messages.at(-1)!.content
      model.shown.push(shown)
      const { value: round, done } = await model.rounds!.next()
      if (done) throw new Error('NO_ROUND_LEFT')
      return { content: '', toolCalls: [], stopReason: 'stop', ...round } as unknown as NativeToolTurnResult
    },
    // As live: an id she sees is a short name, and what she sends is put back.
    modelReferenceBrokerEnabled: () => true,
  } }),
}))

import { runCanonicalTurn } from '../../ai-employees/canonical/runtime/coordinator'
import { closeDatabase } from '../../config/database'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { chatTurnLifecycleService } from '../../services/chat/ChatTurnLifecycleService'
import { policyService } from '../../services/PolicyService'
import { admin, insert, newApp, newTenant, unit, writeExample, type Tenant } from './work-fixture'

/** A chat turn from the message to the stored answer: SARA finds, loads and uses the project management by herself. */
let http: Awaited<ReturnType<typeof newApp>>
let alpha: Tenant
let x: Awaited<ReturnType<typeof writeExample>>
const asOwner = <T>(run: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId: alpha.tenantId, userId: alpha.userId, tenantRole: 'admin', isPlatformAdmin: false }, run)

beforeAll(async () => {
  http = await newApp()
  alpha = await newTenant('TEST SARA turn')
  x = await writeExample(alpha)
  await asOwner(() => policyService.ensureDefaultPolicy(alpha.tenantId))
  // As in the live workspace: the short list of tools, and the reader switched on.
  await insert('tenant_settings', { tenant_id: alpha.tenantId, key: 'ai_runtime', value: { chat_tool_surface: 'two_rail' } })
  await insert('tool_broker_capability_rollout_decision', { tenant_id: alpha.tenantId, capability_id: 'workspace.read', capability_version: '2.0.0', idempotency_key: randomUUID(),
    to_stage: 'default', decision: 'applied', reason: 'SARA turn fixture', decision_hash: createHash('sha256').update(randomUUID()).digest('hex'), evidence_json: {
      schema: 'sara.toolbroker.rollout-decision-evidence.v1', transition: { operator_activation_opt_in: true, operator_activation_allowed: true,
        operator_activation_scorecard_required: false, target_scorecard_required: false, legal_transition: true, operator_activation_target_stage: 'default' } } })
})
afterAll(async () => {
  await http.app.close()
  await closeDatabase()
  await admin.end()
})

/** The person writes, SARA answers in rounds: each one is written with what she was shown last. */
async function turn(says: string, rounds: (shown: () => string) => Generator<object> | AsyncGenerator<object>, processes = 1) {
  const own = { tenant_id: alpha.tenantId }
  const agentId = alpha.agents.sara
  const thread = await insert('chat_threads', { ...own, owner_user_id: alpha.userId, assigned_agent_id: agentId, visibility: 'private', title: 'Ask' })
  const message = await insert('chat_messages', { id: randomUUID(), thread_id: thread.id, role: 'user', content: says, ai_context_enabled: true })
  const session = await insert('agent_session', { ...own, id: randomUUID(), agent_id: agentId, session_type: 'chat', source_entity_type: 'chat_thread', source_entity_id: thread.id })
  const row = await insert('chat_turn', { ...own, id: randomUUID(), thread_id: thread.id, user_message_id: message.id, requested_by_user_id: alpha.userId,
    agent_id: agentId, agent_session_id: session.id, status: 'queued' })
  model.shown.length = 0
  model.rounds = rounds(() => model.shown.at(-1)!)
  const run = () => asOwner(() => runCanonicalTurn({ tenantId: alpha.tenantId, agentId, requestedByUserId: alpha.userId, source: 'chat', sourceType: 'chat',
    sourceEntityId: thread.id, chatThreadId: thread.id, chatSourceMessageId: message.id, chatTurnId: row.id, agentSessionId: session.id } as never))
  const results = await Promise.all(Array.from({ length: processes }, run)), result = results[0]
  const { rows: steps } = await admin.query(`SELECT tool_key AS tool, result_status AS status, normalized_input_json AS input, result_json->>'tool_result' AS result
    FROM agent_session_step WHERE session_id = $1 ORDER BY step_index`, [session.id])
  return { result, results, steps, thread: thread.id, turnId: row.id as string }
}
const call = (name: string, args: object) => ({ stopReason: 'tool_calls', toolCalls: [{ id: `call-${randomUUID()}`, name, arguments: args }] })
const runs = (operation: string, args: object) => call('execute', { operation, arguments: args })
const reads = (args: object) => runs('project_work_read', args)
const changes = (args: object) => runs('project_work_change', args)
/** Both contracts stand completely in the first answer; she calls the tools right after it and pages no further. */
const loads = () => call('get_my_capabilities', { tool_names: ['project_work_read', 'project_work_change'], include_schemas: true })
/** Copies a reference exactly as it stands in what she was shown. */
function copied(shown: string, as: RegExp): string {
  const found = as.exec(shown)?.[1]
  if (!found) throw new Error(`NOT_SHOWN ${as} in ${shown.slice(0, 4000)}`)
  return found
}

const said = async (thread: string) => (await admin.query(`SELECT content FROM chat_messages WHERE thread_id = $1 AND role = 'assistant'`, [thread])).rows.map((row) => row.content)
const newOrder = async (title: string, more: object = {}) => (await http.call<WorkOrderDetail>(alpha, 'POST', `/api/work/projects/${x.project.id}/orders`,
  { title, topicId: x.topics.chat.id, why: 'Sie ist zu hoch', checks: ['Eine Zeile'], ...more }, 201)).order

it('reads the order the question names, makes each change in one step and still answers', async () => {
  const order = await newOrder('Kopfzeile der Karte')
  const ask = 'Leg im Thema Chat einen Auftrag an Claude an: Die Fußzeile wird auch schmaler.'
  const { result, steps, thread } = await turn(`${order.number}: Was ist der Stand? Nenn ihn Schmale Kopfzeile. Schreib den Stand auf. ${ask}`, function* (shown) {
    // Found as a task too, so the answer rests on the very order she changes afterwards.
    yield call('workspace_read', { reads: [{ domain: 'task', read_mode: 'open_enumeration', task_filters: { query: 'Kopfzeile der Karte' }, answer_contract: 'list' },
      { domain: 'task', read_mode: 'open_enumeration', task_filters: { query: order.number }, answer_contract: 'list' }] })
    const named = copied(shown(), /„Kopfzeile der Karte“ \(offen\); lies ihn mit project_work_read, view=order, order=([^.\s]+)\./u)
    yield loads()
    // Nothing she needs stands on a further page.
    for (const last of ['closed_since', 'rule_ref', 'Nothing you write makes anybody begin']) copied(shown(), new RegExp(`(${last})`, 'u'))
    yield reads({ view: 'order', order: named })
    yield changes({ action: 'change_order', owner_words: 'Nenn ihn Schmale Kopfzeile.', order: named, name: 'Schmale Kopfzeile' })
    yield changes({ action: 'comment', order: named, text: 'Heute umbenannt.' })
    yield changes({ action: 'write_stand', topic: 'Chat', text: 'Die Kopfzeile wird schmal.' })
    yield changes({ action: 'create_order', owner_words: ask, name: 'Fußzeile schmaler', topic: 'Chat', checks: ['Eine Zeile'], assignee: 'Claude' })
    yield { content: `Angelegt: ${copied(shown(), /(SARA-\d+)[^]*Fußzeile schmaler/u)}` }
  })
  const seen = JSON.stringify({ result, steps, last: model.shown.at(-1)?.slice(0, 1500) }).slice(0, 12_000)
  expect(steps.filter((step) => step.tool !== 'get_my_capabilities').map((step) => [step.tool, step.status]), seen).toEqual([['workspace_read', 'success'], ['workspace_read', 'success'],
    ['project_work_read', 'success'], ...Array(4).fill(['project_work_change', 'success']), ['chat_message_create', 'success']])
  // The search, the contract, the read, four changes, the answer.
  expect(model.shown.length, seen).toBe(8)
  const { order: now } = await http.call<WorkOrderDetail>(alpha, 'GET', `/api/work/orders/${order.id}`)
  expect(now.title).toBe('Schmale Kopfzeile')
  expect((await admin.query('SELECT body FROM task_comment WHERE task_id = $1', [order.id])).rows).toEqual([{ body: 'Heute umbenannt.' }])
  const created = (await admin.query(`SELECT id, order_no FROM task WHERE tenant_id = $1 AND title = 'Fußzeile schmaler'`, [alpha.tenantId])).rows
  expect(created, seen).toHaveLength(1)
  expect((await http.call<WorkOrderDetail>(alpha, 'GET', `/api/work/orders/${created[0].id}`)).order).toMatchObject({
    state: 'open', createdBy: { kind: 'person', name: 'Test Owner' }, origin: { chat: { id: thread, words: ask } } })
  // Her own changes of what she had read do not take the answer away.
  expect(result, seen).toMatchObject({ status: 'completed' })
  expect(await said(thread)).toEqual([`Angelegt: SARA-${created[0].order_no}`])
}, 180_000)

it('is told what is valid now when somebody changed it after she read it', async () => {
  const order = await newOrder('Zwischenzeile', { what: 'Alte Worte\n- mit Liste' })
  const words = 'Das Was lautet jetzt: Neue Worte.'
  const { result, steps, thread } = await turn(words, async function* (shown) {
    yield loads()
    yield reads({ view: 'order', order: order.number })
    const change = { action: 'change_order', owner_words: words, order: order.number, what: 'Neue Worte' }
    await http.call(alpha, 'PATCH', `/api/work/orders/${order.id}`, { what: 'Worte des Eigentümers' })
    yield changes(change)
    copied(shown(), /(Was: Worte des Eigentümers)/u)
    yield changes(change)
    // A Stand she has not seen yet; then her own, which she has.
    await http.call(alpha, 'POST', `/api/work/topics/${x.topics.nav.id}/stand`, { body: 'Stand des Eigentümers', baseVersion: 2 }, 201)
    yield changes({ action: 'write_stand', topic: 'Mobile Navigation', text: 'Neu' })
    copied(shown(), /(Stand des Eigentümers)/u)
    yield changes({ action: 'write_stand', topic: 'Mobile Navigation', text: 'Neu und Stand des Eigentümers' })
    yield changes({ action: 'write_stand', topic: 'Mobile Navigation', text: 'Noch neuer' })
    yield { content: 'Erledigt.' }
  })
  const used = steps.filter((step) => step.tool === 'project_work_change')
  expect(used.map((step) => step.status), JSON.stringify({ result, used })).toEqual(['error', 'success', 'error', 'success', 'success'])
  for (const step of used) expect(step.result).not.toMatch(/version|uuid|updated_at|baseVersion/iu)
  expect((await http.call<WorkOrderDetail>(alpha, 'GET', `/api/work/orders/${order.id}`)).order.what).toBe('Neue Worte')
  expect(await said(thread)).toEqual(['Erledigt.'])
}, 180_000)

it('is understood with every reference exactly as she was shown it', async () => {
  const rule = await unit(alpha, 'constraint', 'Zorbulon bleibt immer oben')
  await admin.query(`INSERT INTO task (tenant_id, hat_id, initiative_id, board_id, title, status, work_topic_id)
    SELECT $1, $2, $3, $4, 'Viele ' || n, 'todo', $5 FROM generate_series(1, 60) n`, [alpha.tenantId, alpha.hatId, x.project.id, x.board.id, x.topics.iphone.id])
  const words = 'Ordne das bitte so, wie du es gelesen hast.'
  const expected: string[] = []
  const about = <T>(part: string, round: T) => { expected.push(part); return round }
  const { result, steps } = await turn(words, function* (shown) {
    yield loads()
    // Names of the project, a Thema, a Meilenstein, an order and a person, as the answers print them.
    yield about('Mobile Navigation', reads({ view: 'overview' }))
    const project = copied(shown(), /# (SARA entwickeln \(SARA\))/u)
    const topic = copied(shown(), /- (Mobile Navigation): /u)
    yield about('Jede Hauptseite', reads({ view: 'topic', topic, project }))
    const [milestone, assignee, path, place] = [copied(shown(), /- (Jede Hauptseite[^:]+): Ziel/u), copied(shown(), /Verantwortlich: ([^.]+)\./u),
      copied(shown(), /Liegt unter: ([^;\\]+)/u), copied(shown(), /Adresse: ([^\s"\\]+)/u)]
    yield about('# Thema UI', reads({ view: 'topic', topic: path }))
    for (const name of [`${path} > ${topic}`, place, `Thema ${topic}`]) yield about('Mit einem Tippen überall hin', reads({ view: 'topic', topic: name }))
    yield about('Menü öffnet nicht', reads({ view: 'orders', assignee }))
    yield about('Fußleiste', reads({ view: 'orders', milestone }))
    const title = copied(shown(), /SARA-\d+ (Fußleiste[^:]+): offen/u)
    // An order by its title, its number however it is written, the line of a list and its address.
    yield about('Fabian sucht', reads({ view: 'order', order: title }))
    const [number, address] = [copied(shown(), /# (SARA-\d+): /u), copied(shown(), /Adresse: ([^\s"\\]+)/u)]
    const no = number.slice(5)
    for (const name of [number, `Sara-${no}`, no, `#${no}`, `Auftrag SARA ${no}`, `${number}: ${title}`, `${number} ${title}`, address, copied(address, /task=(.+)$/u)])
      yield about('Fabian sucht', reads({ view: 'order', order: name }))
    // The next page of a list.
    yield about('hier 50', reads({ view: 'orders', topic: 'iPhone' }))
    yield about('Viele', reads({ view: 'orders', topic: 'iPhone', page: copied(shown(), /page=\\*"([^"\\]+)/u) }))
    // A rule: found here, in a knowledge read, or by its words.
    yield about('Zorbulon', reads({ view: 'rules', text: 'Zorbulon' }))
    const reference = copied(shown(), /- (\S+) \(Regel/u)
    yield about('Zorbulon', reads({ view: 'rules', text: reference }))
    for (const name of [reference, `atomic_unit:${reference}`, 'Zorbulon bleibt immer oben']) {
      yield about('"linked_to":"Chat"', changes({ action: 'link_rule', owner_words: words, topic: 'Chat', rule_ref: name }))
      yield about('Regel (Chat)', reads({ view: 'topic', topic: 'Chat' }))
      yield about('"applies":[]', changes({ action: 'unlink_rule', owner_words: words, topic: 'Chat', rule_ref: copied(shown(), /- (Regel \(Chat\): [^\\]+)/u) }))
    }
    yield about('"Fußleiste auf allen Seiten"', changes({ action: 'comment', order: title, text: 'Gelesen' }))
    yield about('"links"', changes({ action: 'link_orders', owner_words: words, order: 'suche in der fußleiste', follow_up_of: address }))
    yield { content: 'Erledigt.' }
  })
  const used = steps.filter((step) => step.tool.startsWith('project_work'))
  for (const [index, part] of expected.entries()) {
    const about = `${part}: ${JSON.stringify(used[index] ?? { result, last: steps.at(-1) }).slice(0, 2500)}`
    expect(used[index], about).toMatchObject({ status: 'success' })
    expect(used[index].result, about).toContain(part)
  }
  expect(used).toHaveLength(expected.length)
  expect(result).toMatchObject({ status: 'completed' })
  expect(rule).toBeTruthy()
}, 300_000)

it('answers once when two workers of this installation get the same turn', async () => {
  // The one that comes second hands the turn back to the queue. There is no queue here.
  const handBack = vi.spyOn(chatTurnLifecycleService, 'dispatchNext').mockResolvedValue(null as never)
  try {
    const { results, thread, turnId } = await turn('Zwei Prozesse, eine Antwort?', function* () {
      yield { content: 'Eine Antwort.' }
      yield { content: 'Eine zweite Antwort.' }
    }, 2)
    expect(results.map((one) => one.status).sort()).toEqual(['completed', 'yielded'])
    expect(model.shown).toHaveLength(1)
    expect(await said(thread)).toEqual(['Eine Antwort.'])
    expect((await admin.query('SELECT status, demo_hot_generation FROM chat_turn WHERE id = $1', [turnId])).rows).toEqual([{ status: 'completed', demo_hot_generation: 0 }])
    expect((await admin.query('SELECT stop_reason FROM agent_session_run WHERE chat_turn_id = $1', [turnId])).rows.map((row) => row.stop_reason)).toContain('chat_turn_busy')
  } finally { handBack.mockRestore() }
}, 180_000)

it('publishes the retained Today mail after disconnect and removes only the lost matter after deletion or a revoked grant', async () => {
  const { getDatabase } = await import('../../config/database')
  const { SystemCService } = await import('../../services/today/SystemCService')
  const owner = await newTenant('TEST Today publication')
  const { tenantId, userId } = owner
  const scope = { tenantId, userId }
  const time = new Date('2026-12-30T11:07:00Z')
  // The account and message triggers require the tenant on the same connection as each write.
  const inTenant = async (write: (connection: import('pg').PoolClient) => Promise<void>) => {
    const connection = await admin.connect()
    try {
      await connection.query('BEGIN')
      await connection.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId])
      await write(connection)
      await connection.query('COMMIT')
    } catch (error) {
      await connection.query('ROLLBACK')
      throw error
    } finally { connection.release() }
  }
  const mailbox = async (person: string) => {
    const account = randomUUID(), thread = randomUUID(), message = randomUUID()
    const own = { tenant_id: tenantId, user_id: person, source_provider: 'imap', source_account_id: account }
    await inTenant(async connection => {
      await connection.query(`INSERT INTO integration_account(id,tenant_id,user_id,provider,provider_account_id,account_email,
        account_label,status,enabled_products,capabilities) VALUES ($1,$2,$3,'imap',$4,$5,'Inbox','active','{}','{}')`,
      [account, tenantId, person, account, account + '@example.invalid'])
      await connection.query(`INSERT INTO email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,
        subject_norm,subject_canonical,message_count,first_message_at,last_message_at,outbound_ratio)
        VALUES ($1,$2,$3,$4,$5,$6,'review','Review',1,$7,$7,0)`, [thread, ...Object.values(own), thread, time])
      await connection.query(`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,
        thread_id,subject,subject_raw,from_email_norm,body_clean_text,sent_at,received_at,direction)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'Review','Review','mail@example.invalid','Review this',$8,$8,'inbound')`,
      [message, ...Object.values(own), message, thread, time])
    })
    await insert('object_ref', { tenant_id: tenantId, object_type: 'email_message', object_id: message, source_hash: message })
    return { account, message }
  }
  const mine = await mailbox(userId), shared = await mailbox(owner.member.userId)
  await insert('tenant_settings', { tenant_id: tenantId, key: 'mailbox_read_grants',
    value: { owners: { [owner.member.userId]: [userId] } } })
  await insert('lagebild_section', { tenant_id: tenantId, user_id: userId, section: 'today', as_of: time,
    state: 'ready', payload: { today: { page: { items: [] } } } })
  for (const change of ['disconnect', 'deleted', 'granted', 'withdrawn'] as const) {
    const id = randomUUID()
    const mail = change === 'disconnect' || change === 'deleted' ? mine : shared
    const ref = 'email_message:' + mail.message
    time.setMinutes(time.getMinutes() + 1)
    const at = time.toISOString()
    const retained = (key: string, source: string) => ({
      matter_key: key, section: 'important' as const, category_label: 'Important', title: key, summary: key,
      why_shown: 'Due', expected_action: 'review' as const, action_text: 'Read', deadline: null, urgency: 'normal' as const,
      importance: 'normal' as const, primary_refs: [key], source_refs: [key, source], source_handles: [7],
      items: [{ handle: 7, ref: key, title: key, source_refs: [source], role: null, kind: 'B-Ergebnis', at, href: null }],
      entry_revision: key === 'private-report' ? 'a'.repeat(64) : 'b'.repeat(64), options: [],
    })
    const input = {
      packet: { date: '2026-12-30', snapshot_at: at, time_zone: 'Europe/Vienna', owner_importance_text: '',
        feedback: [], sources: [{ source: 7, kind: 'Kalender', title: 'Calendar', at: null, summary: '' }],
        knowledge: [], conflict_candidates: [], limitations: [] },
      input_hash: id, handle_map: { 7: { ref: 'calendar:fixture', href: null, kind: 'Kalender', title: 'Calendar', at: null,
        source_refs: [], original: {} } }, estimated_tokens: 100, test_count: 0, omitted_count: 0,
      token_counting_strategy: 'conservative_estimate', over_budget: false,
      owner_retained_matters: [retained('private-report', ref), retained('unrelated', 'task:other')],
    } satisfies import('../../services/today/SystemCInput').SystemCInput
    await insert('today_system_c_run', { tenant_id: tenantId, user_id: userId, id, input_hash: id,
      input_snapshot: input, output: { greeting: { text: 'Guten Morgen, Alex!', intro: 'Dein Kalender ist bereit.', source_refs: [7] },
        calendar_judgments: [], matters: [], history: [{ source_refs: [7], reason_code: 'no_action' }] },
      run: { id, input_hash: id, state: 'deferred', trigger: 'schedule', started_at: at, finished_at: at, duration_ms: 0,
        model: null, thinking: null, input_counts: {}, output_counts: {}, model_requested: true,
        tokens: { input: 10, output: 5, cache: 0, fresh: 15, total: 15 }, cost_usd: null, discarded_refs: 0,
        discarded_matters: 0, guards: [], limitations: ['SNAPSHOT_CHANGED_OR_PRIVATE'], backoff_until: null } })
    if (change !== 'granted') await inTenant(async connection => {
      if (change === 'disconnect') await connection.query("UPDATE integration_account SET status='error' WHERE id=$1 AND tenant_id=$2", [mail.account, tenantId])
      if (change === 'deleted') await connection.query('UPDATE email_message SET deleted_at=now() WHERE id=$1 AND tenant_id=$2', [mail.message, tenantId])
      if (change === 'withdrawn') await connection.query("UPDATE tenant_settings SET value='{}' WHERE tenant_id=$1 AND key='mailbox_read_grants'", [tenantId])
    })
    // A deleted mail makes the database clear the saved page; the lagebild run rebuilds it before anything is published.
    await inTenant(async connection => {
      await connection.query(`UPDATE lagebild_section SET state='ready', as_of=$3,
        payload=coalesce(payload,'{}'::jsonb)||'{"today":{"page":{"items":[]}}}'::jsonb
        WHERE tenant_id=$1 AND user_id=$2 AND section='today'`, [tenantId, userId, time])
    })
    let builds = 0
    await runWithDatabaseTenantContext({ ...scope, tenantRole: 'admin', isPlatformAdmin: false }, async () => {
      const service = new SystemCService(getDatabase(), { now: () => time, input: async () => { builds++; return input },
        routine: async () => ({ timezone: 'Europe/Vienna' } as never),
        profile: async () => ({ profile: { runtime_flags: {}, thinking_enabled: true, provider: 'tokenplan',
          model: 'deepseek-v4.1-flash-1214' } } as never) })
      const published = await service.republish(scope, id).catch(async (error: Error) => {
        const { rows } = await admin.query('SELECT run->\'limitations\' AS notes FROM today_system_c_run WHERE id=$1', [id])
        throw new Error(`${change}: ${error.message} ${JSON.stringify(rows[0]?.notes)}`)
      })
      expect(published).toMatchObject({ id, state: 'ok', tokens: { total: 15 } })
    })
    expect(builds).toBe(1)
    const saved = (await admin.query("SELECT payload->'system_c' AS layer FROM lagebild_section WHERE tenant_id=$1 AND user_id=$2 AND section='today'", [tenantId, userId])).rows[0].layer
    const readable = change === 'disconnect' || change === 'granted'
    expect(saved.sections.important.matters.map((row: { matter_key: string }) => row.matter_key), change)
      .toEqual(readable ? ['private-report', 'unrelated'] : ['unrelated'])
    expect(saved.withdrawn_sources?.length ?? 0).toBe(readable ? 0 : 1)
    if (!readable) expect(JSON.stringify(saved.sections)).not.toContain(ref)
  }
})

// The real input builder, on the connection pool of the app: what the model was not shown at generation must not
// invalidate its answer, and what it was shown stays readable when the sign-in breaks.
it.each(['connected throughout', 'disconnected before the run', 'disconnected during the model call'])(
  'keeps a Today notice about a stored mail, mailbox %s', async (when) => {
    const { getDatabase } = await import('../../config/database')
    const { SystemCService } = await import('../../services/today/SystemCService')
    const { tenantId, userId } = await newTenant('TEST Today notice')
    const time = new Date('2026-11-10T06:45:00Z'), account = randomUUID(), mail = randomUUID()
    const inTenant = async (sql: string, values: unknown[]) => {
      const connection = await admin.connect()
      try {
        await connection.query('BEGIN')
        await connection.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId])
        await connection.query(sql, values)
        await connection.query('COMMIT')
      } catch (error) {
        await connection.query('ROLLBACK')
        throw error
      } finally { connection.release() }
    }
    await inTenant(`INSERT INTO integration_account(id,tenant_id,user_id,provider,provider_account_id,account_email,account_label,status)
      VALUES ($1,$2,$3,'imap',$4,'box@example.invalid','Box',$5)`,
    [account, tenantId, userId, account, when === 'disconnected before the run' ? 'error' : 'active'])
    await inTenant(`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject)
      VALUES ($1,$2,$3,'imap',$4,$5,'Anmeldung')`, [mail, tenantId, userId, account, mail])
    await insert('object_ref', { tenant_id: tenantId, object_type: 'email_message', object_id: mail, source_hash: mail })
    const page = { greeting: { name: 'Alex', part: 'morning' }, summary: [], day: { dateLabel: '', now: 0, from: 0, to: 1440, events: [], nextDays: [] },
      items: [{ id: 'notification:one', section: 'know', mark: { kind: 'initials', text: 'A', name: 'Anmeldung' }, title: 'Anmeldung prüfen',
        paragraphs: ['Die vorbereiteten Unterlagen sind verfügbar.'], basis: { kind: 'confirmed' }, actions: [], sources: [],
        href: '/notifications', source_refs: ['artifact_revision:' + randomUUID(), 'email_message:' + mail] }],
      atHand: { resume: { title: '', summary: '', prepared: '', stamp: '' }, recent: [], tasks: { total: 0, items: [] }, priorities: [] },
      learned: [], work: [], evening: { summary: '', groups: [], tomorrow: [] }, visiblePerSection: 5 }
    await insert('lagebild_section', { tenant_id: tenantId, user_id: userId, section: 'today', as_of: time, state: 'ready',
      payload: { today: { page }, system_c_request: { trigger: 'on_demand', requested_at: time.toISOString() } } })
    const answer = { greeting: { text: 'Guten Morgen, Alex. Deine Unterlagen für die Anmeldung sind vorbereitet. Du kannst die aktuelle Übersicht in Ruhe prüfen. 🙂', source_refs: [1] },
      calendar_judgments: [], history: [], matters: [{ matter_key: 'registration', section: 'important', title: 'Anmeldung prüfen',
        summary: 'Die Unterlagen liegen bereit und die Anmeldung ist noch offen. Die aktuelle Übersicht enthält die nächsten Schritte.',
        why_shown: 'Die Anmeldung steht für diese Woche an.', expected_action: 'review', action_text: 'Prüfe die vorbereiteten Unterlagen.',
        deadline: null, urgency: 'normal', importance: 'normal', source_refs: [1], items: [{ source_ref: 1, role: null }], options: [] }] }
    let calls = 0
    await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false }, async () => {
      const service = new SystemCService(getDatabase(), { now: () => time, load: () => 0,
        profile: async () => ({ profile: { is_enabled: true, provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash-1214',
          runtime_flags: {}, thinking_enabled: true, reasoning_effort: 'medium', thinking_config: {}, max_tokens: 393216 } } as never),
        routine: async () => ({ timezone: 'Europe/Vienna' } as never), prefix: async () => '',
        model: async () => {
          calls++
          if (when === 'disconnected during the model call') await inTenant("UPDATE integration_account SET status='error' WHERE id=$1", [account])
          return { final_text: JSON.stringify(answer), stop_reason: 'final' } as never
        },
        usage: async () => ({ attempts: 1, tokens: { input: 10, output: 10, cache: 7, fresh: 13, total: 20 }, cost_usd: 0.01 }),
        dayCost: async () => ({ cost: 0, unknown: 0 }) })
      const run = await service.run({ tenantId, userId })
      expect(run.state, JSON.stringify(run.limitations)).toBe('ok')
      const saved = (await admin.query("SELECT payload->'system_c' AS layer FROM lagebild_section WHERE tenant_id=$1 AND user_id=$2 AND section='today'", [tenantId, userId])).rows[0].layer
      expect(saved.sections.important.matters.map((row: { matter_key: string }) => row.matter_key), JSON.stringify(run.limitations)).toEqual(['registration'])
    })
    expect(calls).toBe(1)
  })
