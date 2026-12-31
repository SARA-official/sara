import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import type { NativeToolTurnInput, NativeToolTurnResult } from '../../ai-runtime/messages/chatTurnTypes'

/** The model of the turn: every round is written here and answers what it was shown. */
const model = vi.hoisted(() => {
  process.env.AGENT_RUNTIME_DURABILITY_ENABLED ??= 'true'
  process.env.SARA_RUNTIME_ENVIRONMENT ??= 'dev'
  return { rounds: undefined as undefined | Iterator<object>, shown: [] as string[],
    selected: 'chat-model:v1:deepseek:deepseek_chat_completions:tLDnI965-vfsdjRMRjHQGia-YxYkk9oPGLHq8B0j04A:ZGVlcHNlZWstZmxhc2g' }
})
vi.mock('../../ai-employees/canonical/round/model', () => ({
  answerIdentity: () => null,
  bindChatModel: async () => ({ modelId: 'written-here', runtimeKey: 'chat', ai: {
    chatCompletionWithTools: async (request: NativeToolTurnInput): Promise<NativeToolTurnResult> => {
      await request.beforeSend?.()
      // The chat so far stands as turns before the current message.
      model.shown.push(request.messages.map(message => String(message.content)).join('\n'))
      const { value: round, done } = model.rounds!.next()
      if (done) throw new Error('NO_ROUND_LEFT')
      return { content: '', toolCalls: [], stopReason: 'stop', ...round } as unknown as NativeToolTurnResult
    },
    modelReferenceBrokerEnabled: () => true,
  } }),
}))
// This workspace has no provider. Its chat model is named here, everything about the message stays real.
vi.mock('../../routes/chat/chatEnginePresets', async original => {
  const real = await original<typeof import('../../routes/chat/chatEnginePresets')>()
  return { ...real, resolveChatSettings: (input: Parameters<typeof real.resolveChatSettings>[0]) => real.resolveChatSettings({ ...input,
    workspaceProfile: { id: '00000000-0000-4000-8000-0000000000aa', is_enabled: true, model: model.selected, thinking_enabled: true, reasoning_enabled: true } as never,
    models: [{ model: model.selected, native_model: 'deepseek-flash', label: 'Flash', provider: 'deepseek' }] }) }
})

import { runCanonicalTurn } from '../../ai-employees/canonical/runtime/coordinator'
import { CURRENT_CHAT_NOT_READ } from '../../ai-employees/canonical/start/liveInput'
import { closeDatabase, getDatabase } from '../../config/database'
import { messageRoutes } from '../../routes/chat/messages'
import { threadRoutes } from '../../routes/chat/threads'
import { ChatService } from '../../services/ChatService'
import { chatAdmissionService } from '../../services/chat/ChatAdmissionService'
import { chatTurnLifecycleService } from '../../services/chat/ChatTurnLifecycleService'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { policyService } from '../../services/PolicyService'
import { admin, insert, newApp, newTenant, type Person, type Tenant } from './work-fixture'

/** From the button of the chat to the stored answer: a copy of a chat is answered like the chat it came from. */
let http: Awaited<ReturnType<typeof newApp>>
let alpha: Tenant, beta: Tenant
const as = <T>(who: Person, run: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId: who.tenantId, userId: who.userId, tenantRole: 'admin', isPlatformAdmin: false }, run)

// A chat starts only on the released Demo-Hot. The workspaces of this test get a release, the others keep theirs.
const release = { demo_hot_chat_generation: '7', demo_hot_chat_allowed: 'true' }
const before: string[] = []
beforeAll(async () => {
  http = await newApp(async app => {
    await app.register(threadRoutes, { prefix: '/api/chat/threads' })
    await app.register(messageRoutes, { prefix: '/api/chat' })
  })
  alpha = await newTenant('TEST copied chats')
  beta = await newTenant('TEST copied chats, others')
  for (const { tenantId } of [alpha, beta]) {
    await insert('tenant_settings', { tenant_id: tenantId, key: 'ai_runtime', value: { chat_tool_surface: 'two_rail' } })
    await insert('tool_broker_capability_rollout_decision', { tenant_id: tenantId, capability_id: 'workspace.read', capability_version: '2.0.0', idempotency_key: randomUUID(),
      to_stage: 'default', decision: 'applied', reason: 'Copied chats fixture', decision_hash: createHash('sha256').update(randomUUID()).digest('hex'), evidence_json: {
        schema: 'sara.toolbroker.rollout-decision-evidence.v1', transition: { operator_activation_opt_in: true, operator_activation_allowed: true,
          operator_activation_scorecard_required: false, target_scorecard_required: false, legal_transition: true, operator_activation_target_stage: 'default' } } })
  }
  await as(alpha, () => policyService.ensureDefaultPolicy(alpha.tenantId))
  await as(beta, () => policyService.ensureDefaultPolicy(beta.tenantId))
  for (const [name, value] of Object.entries(release)) {
    const { definition, body } = (await admin.query(`SELECT pg_get_functiondef(oid) AS definition, prosrc AS body FROM pg_proc
      WHERE proname = $1 AND pronamespace = 'public'::regnamespace`, [name])).rows[0]
    before.push(definition)
    await admin.query(definition.replace(body, () =>
      `SELECT CASE WHEN public.app_current_tenant_id() IN ('${alpha.tenantId}'::uuid, '${beta.tenantId}'::uuid) THEN ${value} ELSE (${body.trim().replace(/;$/u, '')}) END`))
  }
  // No provider and no worker here: the message is admitted, and the test runs the turn itself.
  vi.spyOn(chatAdmissionService, 'preflight').mockImplementation(async ({ tenantId }) => ({ agentId: (tenantId === alpha.tenantId ? alpha : beta).agents.sara }))
  vi.spyOn(chatTurnLifecycleService, 'dispatchNext').mockResolvedValue(null as never)
  vi.spyOn(chatTurnLifecycleService, 'getRequestDispatchForTurn').mockResolvedValue(null as never)
})
afterAll(async () => {
  vi.restoreAllMocks()
  for (const definition of before) await admin.query(definition)
  await http.app.close()
  await closeDatabase()
  await admin.end()
})

type Rounds = (shown: () => string) => Generator<object>
const says = (content: string): Rounds => function* () { yield { content } }
const reads = (args: object) => ({ stopReason: 'tool_calls', toolCalls: [{ id: `call-${randomUUID()}`, name: 'workspace_read', arguments: { reads: [args] } }] })
/** What SARA knew before her first round, without the message itself. */
type Answered = { start: string; shown: string[]; status: string; answer: string }

/** Runs the waiting turn of a chat, as the worker does. */
async function answer(who: Person, thread: string, rounds: Rounds): Promise<Answered> {
  const { rows: [turn] } = await admin.query(`SELECT * FROM chat_turn WHERE thread_id = $1 AND status = 'queued'`, [thread])
  expect(turn, 'the message has a turn').toBeTruthy()
  model.shown.length = 0
  model.rounds = rounds(() => model.shown.at(-1)!)
  const input = { tenantId: who.tenantId, agentId: turn.agent_id, requestedByUserId: who.userId, source: 'manual', sourceType: 'chat', sourceEntityId: thread,
    chatThreadId: thread, chatSourceMessageId: turn.user_message_id, chatTurnId: turn.id, agentSessionId: turn.agent_session_id }
  const result = await as(who, () => runCanonicalTurn(input as never))
  const { rows: [stored] } = await admin.query('SELECT content FROM chat_messages WHERE chat_turn_id = $1 AND role = $2', [turn.id, 'assistant'])
  const first = model.shown[0] ?? ''
  return { start: first, shown: [...model.shown], status: result.status, answer: stored?.content }
}
async function ask(who: Person, thread: string, text: string, rounds: Rounds, more: object = {}) {
  await http.call(who, 'POST', `/api/chat/threads/${thread}/messages`, { content: text, ...more }, 201)
  return answer(who, thread, rounds)
}
const messages = async (thread: string) => (await admin.query(`SELECT id, role, content, message_params, chat_turn_id FROM chat_messages
  WHERE thread_id = $1 AND semantic_type = 'plain' ORDER BY created_at, id`, [thread])).rows
const open = async (who: Person, title = 'Farben') => (await http.call<{ id: string }>(who, 'POST', '/api/chat/threads', { title }, 201)).id
const duplicate = async (who: Person, thread: string) => (await http.call<{ id: string }>(who, 'POST', `/api/chat/threads/${thread}/duplicate`, { title: 'Kopie', idempotency_key: randomUUID() }, 201)).id
const branch = async (who: Person, thread: string, until: string) => (await http.call<{ id: string }>(who, 'POST', `/api/chat/threads/${thread}/branch`, { until_message_id: until }, 201)).id
const retry = async (who: Person, thread: string, answerId: string) => (await http.call<{ id: string }>(who, 'POST', `/api/chat/threads/${thread}/branch`,
  { until_message_id: answerId, retry_answer: true, idempotency_key: randomUUID() }, 201)).id

const task = (title: string) => insert('task', { tenant_id: alpha.tenantId, hat_id: alpha.hatId, title, status: 'todo' })
const close = (type: string, id: string) => admin.query(`INSERT INTO object_ref (tenant_id, object_type, object_id, source_kind, source_hash, no_ai_usage)
  VALUES ($1, $2, $3, 'user_created', 'x', true) ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET no_ai_usage = true`, [alpha.tenantId, type, id])

/** Two questions. The first answer rests on a task and names it, the second rests on nothing. */
async function chat(who: Person = alpha) {
  // Letters only: what looks like an id is masked in the lists SARA is shown.
  const lamp = `Rote Lampe ${randomUUID().slice(0, 8).replace(/./gu, digit => 'ghijklmnopqrstuv'[parseInt(digit, 16)]!)}`
  const { id: source } = await task(lamp)
  const thread = await open(who)
  const one = await ask(who, thread, 'Welche Lampe ist offen?', function* (shown) {
    yield reads({ domain: 'task', read_mode: 'open_enumeration', task_filters: { query: lamp }, answer_contract: 'list' })
    const number = new RegExp(`\\[(\\d+)\\][^\\n]*${lamp}`, 'u').exec(shown())?.[1]
    if (!number) throw new Error('NOT_NUMBERED ' + shown().slice(0, 3000))
    yield { content: `Offen ist ${lamp} [${number}].` }
  })
  expect(one.status, one.shown.join('\n---\n').slice(0, 4000)).toBe('completed')
  const two = await ask(who, thread, 'Welche Farbe hat ein Postauto?', says('Ein Postauto ist gelb.'))
  expect(two).toMatchObject({ status: 'completed', answer: 'Ein Postauto ist gelb.' })
  const [q1, a1, q2, a2] = await messages(thread)
  return { thread, lamp, source, q1, a1, q2, a2, two }
}
const NOT_SHOWN = 'no longer shown to you'
const UNPROVEN = 'it was copied from another chat, and what it rested on cannot be checked'
/** Opens the whole chat and gives back what SARA is shown of it. */
const opens = (thread: string): Rounds => function* () {
  yield reads({ domain: 'chat', read_mode: 'transcript', record_ref: `chat_thread:${thread}`, answer_contract: 'list' })
  yield { content: 'Gelesen.' }
}

it('answers in a duplicate, knows what came before and opens the rest', async () => {
  const { thread, lamp } = await chat()
  const copy = await duplicate(alpha, thread)
  const next = await ask(alpha, copy, 'Und ein Rettungswagen?', opens(copy))
  expect(next.status, next.start).toBe('completed')
  // The whole chat stands in the context as turns. No read returns it, so none is offered.
  for (const known of ['Welche Lampe ist offen?', 'Welche Farbe hat ein Postauto?', 'Ein Postauto ist gelb.']) expect(next.start).toContain(known)
  // What the first answer rests on is checked and listed under its number, and the first answer itself can be read.
  expect(next.start).toMatch(new RegExp(`still open to you[^]*\\[1\\] \`${lamp}`, 'u'))
  expect(next.shown[1]).toContain(CURRENT_CHAT_NOT_READ)
  // From here on it is a chat of its own.
  const after = await ask(alpha, copy, 'Danke', says('Gern.'))
  expect(after.start).toContain('Und ein Rettungswagen?')
  expect(after.start).toContain('Welche Lampe ist offen?')
})

it('answers in a branch', async () => {
  const { thread, lamp, a1 } = await chat()
  const copy = await branch(alpha, thread, a1.id)
  await admin.query(`INSERT INTO chat_messages(thread_id,role,semantic_type,content,created_at)
    SELECT thread_id,'system','system_notice','Earlier notice',created_at - interval '1 millisecond'
    FROM chat_messages WHERE thread_id=$1 AND role='assistant'`, [copy])
  await insert('chat_messages', { thread_id: copy, role: 'system', semantic_type: 'system_notice', content: 'Later notice' })
  const first = await ask(alpha, copy, 'Und jetzt?', says('Weiter.'))
  expect(first.start).not.toContain('Earlier notice')
  expect(first.start).toContain('Later notice')
  expect(first.status, first.start).toBe('completed')
  expect(first.start).toContain(`Offen ist ${lamp}`)
})

it('answers the second question again', async () => {
  const { thread, lamp, a2 } = await chat()
  const second = await answer(alpha, await retry(alpha, thread, a2.id), says('Noch einmal gelb.'))
  expect(second).toMatchObject({ status: 'completed', answer: 'Noch einmal gelb.' })
  expect(second.start).toContain(`Offen ist ${lamp}`)
  expect(second.start).not.toContain('Ein Postauto ist gelb.')
})

it('withholds a copied answer whose source is closed later, as in the original', async () => {
  const { thread, lamp, source, a1, two } = await chat()
  const copy = await branch(alpha, thread, a1.id), whole = await duplicate(alpha, thread)
  expect((await ask(alpha, await branch(alpha, thread, a1.id), 'Und?', says('Weiter.'))).start).toContain(`Offen ist ${lamp}`)
  await close('task', source)
  expect(two.start).toContain(lamp)
  const next = await ask(alpha, copy, 'Und jetzt?', says('Weiter.'))
  expect(next.status, next.start).toBe('completed')
  expect(next.start).toContain('Welche Lampe ist offen?')
  expect(next.start).toContain(NOT_SHOWN + ': a source is no longer open to you')
  expect(next.start).not.toContain(lamp)
  // The rest of the chat is withheld alike, in the original and in the copy. The second answer followed on the first.
  const withheld: unknown[] = []
  for (const id of [thread, whole]) {
    const { shown } = await ask(alpha, await open(alpha), 'Lies alles', opens(id))
    expect(shown[1]).toContain('Welche Lampe ist offen?')
    expect(shown[1]).not.toContain(lamp)
    withheld.push(/\d+ prior answers? [^.]*withheld/u.exec(shown[1]!)?.[0])
  }
  expect(withheld[0]).toMatch(/^2 prior answers/u)
  expect(withheld[1]).toBe(withheld[0])
})

it('withholds a copied answer that read its own chat once a message it had read is closed to AI', async () => {
  const thread = await open(alpha)
  await ask(alpha, thread, 'Mein Wort ist Zebrafink', says('Notiert.'))
  await ask(alpha, thread, 'Was habe ich gesagt?', function* () {
    yield reads({ domain: 'chat', read_mode: 'transcript', record_ref: 'this chat', answer_contract: 'list' })
    yield { content: 'Du hast Zebrafink gesagt, frueher in diesem Chat.' }
  })
  const secret = (await messages(thread)).find(row => row.content === 'Mein Wort ist Zebrafink')!
  // The current reader no longer returns this chat. Reproduce the original broker receipt of the older reader.
  const ref = 'chat_thread:' + thread
  const page = { records: [{ ref, messages: [{ role: 'user', ref: 'chat_message:' + secret.id, content: secret.content }] }],
    read_adapter_meta: { source_refs: [ref], query_shape: 'chat.transcript' } }
  const client = await admin.connect()
  try {
    await client.query('BEGIN')
    await client.query('SET LOCAL session_replication_role=replica')
    await client.query(`INSERT INTO tool_broker_run(id,tenant_id,idempotency_key,capability_id,capability_version,
      normalized_schema_version,surface,status,requested_by,agent_session_id,agent_session_run_id,tool_broker_session_id,result_json,completed_at)
      SELECT gen_random_uuid(),t.tenant_id,$2,'workspace.read','2.0.0','1','chat','completed',requested_by_user_id,
        t.agent_session_id, m.agent_session_run_id,gen_random_uuid(),$3::jsonb,clock_timestamp()
      FROM chat_turn t JOIN chat_messages m ON m.id=t.final_message_id WHERE t.thread_id=$1 ORDER BY t.created_at DESC LIMIT 1`,
    [thread, randomUUID(), JSON.stringify({ result: page })])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
  const allowed = await duplicate(alpha, thread), denied = await duplicate(alpha, thread)
  expect((await ask(alpha, allowed, 'Und?', says('Weiter.'))).start).toContain('Du hast Zebrafink gesagt')
  await close('chat_message', secret.id)
  expect((await ask(alpha, thread, 'Und?', says('Weiter.'))).start, 'original').not.toContain('Du hast Zebrafink')
  expect((await ask(alpha, denied, 'Und?', says('Weiter.'))).start, 'copy').not.toContain('Du hast Zebrafink')
})

it('gives nobody a chat he may not read, and proves nothing by a link to somebody else', async () => {
  const { thread, lamp, a1 } = await chat()
  await http.call(alpha.member, 'POST', `/api/chat/threads/${thread}/duplicate`, { title: 'x', idempotency_key: randomUUID() }, 404)
  await http.call(alpha.member, 'POST', `/api/chat/threads/${thread}/branch`, { until_message_id: a1.id }, 404)
  // Shared with the workspace, the chat may be copied. Its answers rest on reads of somebody else.
  await admin.query(`UPDATE chat_threads SET visibility = 'tenant' WHERE id = $1`, [thread])
  const shared = await duplicate(alpha.member, thread)
  await admin.query('DELETE FROM chat_messages WHERE thread_id = $1 AND created_at > (SELECT created_at FROM chat_messages WHERE thread_id = $1 AND content = $2)', [shared, a1.content])
  const next = await ask(alpha.member, shared, 'Und jetzt?', says('Weiter.'))
  expect(next.status, next.start).toBe('completed')
  expect(next.start).toContain(`${NOT_SHOWN}: ${UNPROVEN}`)
  expect(next.start).not.toContain(lamp)
  // A link written by hand to the same words of another person, or of another workspace, opens nothing either.
  const foreign = await as(beta, async () => {
    const id = await open(beta)
    await ask(beta, id, 'Hallo', says(a1.content))
    return id
  })
  for (const [from, id] of [[thread, a1.id], [foreign, (await messages(foreign))[1].id]]) {
    const { rows: [original] } = await admin.query('SELECT agent_session_run_id AS run FROM chat_messages WHERE id = $1', [id])
    const copy = await duplicate(alpha.member, shared)
    await admin.query(`UPDATE chat_messages SET message_params = message_params || jsonb_build_object('copied_from', $2::jsonb) WHERE thread_id = $1 AND role = 'assistant'`,
      [copy, JSON.stringify({ thread: from, message: id, run: original.run, text: createHash('md5').update(a1.content).digest('hex') })])
    expect((await ask(alpha.member, copy, 'Und jetzt?', says('Weiter.'))).start).toContain(`${NOT_SHOWN}: ${UNPROVEN}`)
  }
})

it('lets no client write the link', async () => {
  const { thread, a1 } = await chat()
  const forged = { copied_from: { thread, message: a1.id, run: randomUUID(), text: 'x' } }
  await ask(alpha, thread, 'Mit Verweis', says('Ja.'), { message_params: forged, ...forged })
  // Nor any other caller of the one writer of messages.
  await as(alpha, () => new ChatService(getDatabase()).createMessage(thread, alpha.tenantId, { role: 'assistant', content: 'Fremd', reasoning_content: null, used_snippets: [],
    sources: [], agent_session_id: null, agent_session_run_id: null, message_params: forged as never }, alpha.userId))
  const stored = await messages(thread)
  expect(stored.map(row => row.content)).toEqual(expect.arrayContaining(['Mit Verweis', 'Fremd']))
  for (const row of stored) expect(row.message_params).not.toHaveProperty('copied_from')
})
