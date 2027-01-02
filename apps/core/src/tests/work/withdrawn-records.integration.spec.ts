// What stays of a record in a chat after it was closed to AI, deleted or made private to somebody else: the whole way from
// the message to the serialized provider request. Only the model is written here. From the release check of 31.12.2026.
import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import { DeepSeekChatCompletionsAdapter } from '../../ai-runtime/adapters/DeepSeekChatCompletionsAdapter'
import { ProviderClientDispatcher } from '../../ai-runtime/gateway/ProviderClientDispatcher'
import type { NativeToolTurnInput } from '../../ai-runtime/gateway/chatTurnGateway'
import { fromCanonicalAgentMessages, fromNativeToolDefinitions, projectProviderProtocolStateForTarget } from '../../ai-runtime/messages'
import { testResolvedProfile } from '../../ai-runtime/testHelpers'
import type { NativeToolTurnResult } from '../../ai-runtime/messages/chatTurnTypes'

/** The model of the turn: every round is written here and answers what it was shown. */
const model = vi.hoisted(() => {
  process.env.AGENT_RUNTIME_DURABILITY_ENABLED ??= 'true'
  process.env.SARA_RUNTIME_ENVIRONMENT ??= 'dev'
  return { latest: undefined as NativeToolTurnInput | undefined, rounds: undefined as undefined | Iterator<object>, shown: [] as string[], bodies: [] as string[],
    turns: [] as { role: string; content: string }[][], selected: 'chat-model:v1:deepseek:deepseek_chat_completions:tLDnI965-vfsdjRMRjHQGia-YxYkk9oPGLHq8B0j04A:ZGVlcHNlZWstZmxhc2g' }
})
vi.mock('../../ai-employees/canonical/round/model', () => ({
  answerIdentity: () => null,
  bindChatModel: async () => ({ modelId: 'written-here', runtimeKey: 'canonical_agent.chat', seesImages: async () => true, ai: {
    chatCompletionWithTools: async (request: NativeToolTurnInput): Promise<NativeToolTurnResult> => {
      await (model as { hook?: () => Promise<void> }).hook?.()
      await sendToClient(request)
      await (model as { sent?: () => Promise<unknown> }).sent?.()
      model.latest = { ...request, messages: [...request.messages] }
      model.shown.push(request.messages.map(message => String(message.content)).join('\n'))
      model.turns.push(request.messages.map(message => ({ role: message.role, content: String(message.content) })))
      const { value: round, done } = model.rounds!.next()
      if (done) throw new Error('NO_ROUND_LEFT')
      return { content: '', toolCalls: [], stopReason: 'stop', ...round } as unknown as NativeToolTurnResult
    },
    modelReferenceBrokerEnabled: () => true,
  } }),
}))
/** `tool` runs after a tool was executed, before its result is taken. */
vi.mock('../../ai-employees/canonical/tools/executor', async original => {
  const real = await original<typeof import('../../ai-employees/canonical/tools/executor')>()
  return { ...real, executeCanonicalAgentTool: async (...args: Parameters<typeof real.executeCanonicalAgentTool>) => {
    const result = await real.executeCanonicalAgentTool(...args)
    await (model as { tool?: () => Promise<void> }).tool?.()
    return result
  } }
})
// This workspace has no provider. Its chat model is named here, everything about the message stays real.
vi.mock('../../routes/chat/chatEnginePresets', async original => {
  const real = await original<typeof import('../../routes/chat/chatEnginePresets')>()
  return { ...real, resolveChatSettings: (input: Parameters<typeof real.resolveChatSettings>[0]) => real.resolveChatSettings({ ...input,
    workspaceProfile: { id: '00000000-0000-4000-8000-0000000000aa', is_enabled: true, model: model.selected, thinking_enabled: true, reasoning_enabled: true } as never,
    models: [{ model: model.selected, native_model: 'deepseek-flash', label: 'Flash', provider: 'deepseek' }] }) }
})

import { compactTurnOriginals, readCompactionOriginals } from '../../ai-employees/canonical/runtime/chatCompactionLookup'
import { stepPair } from '../../ai-employees/canonical/runtime/chatStepViews'
import { renderCompactHistory } from '../../ai-employees/canonical/runtime/compactProjection'
import { runCanonicalTurn } from '../../ai-employees/canonical/runtime/coordinator'
import { closeDatabase, getDatabase } from '../../config/database'
import { messageRoutes } from '../../routes/chat/messages'
import { threadRoutes } from '../../routes/chat/threads'
import { chatAdmissionService } from '../../services/chat/ChatAdmissionService'
import { chatTurnLifecycleService } from '../../services/chat/ChatTurnLifecycleService'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { policyService } from '../../services/PolicyService'
import { admin, insert, newApp, newTenant, type Person, type Tenant } from './work-fixture'

// The scripted answer replaces model inference. The adapter, tool compilation, prefix
// persistence, before-send check and HTTP body all run before the in-memory client.
async function sendToClient(input: NativeToolTurnInput) {
  const context = input.runtimeContext!
  const profile = testResolvedProfile({ model: 'deepseek-flash', thinking_enabled: true },
    { supportsThinking: true, thinkingParamLocation: 'thinking', requiresReasoningReplayForToolCalls: true })
  const adapter = new DeepSeekChatCompletionsAdapter()
  const converted = fromCanonicalAgentMessages([{ role: 'system', content: input.systemPrompt }, ...input.messages],
    { toolReplayMode: 'strict_text_fallback' })
  const { messages } = projectProviderProtocolStateForTarget({ messages: converted.value, target: profile.capability })
  const providerRequest = adapter.buildInitialRequest({ profile, messages, stream: true, runtime_context: context,
    tools: fromNativeToolDefinitions(input.tools), tool_mode: 'auto' })
  providerRequest.chatWire = input.chatWire
  const client = new ProviderClientDispatcher({
    credentialResolver: { resolveCredentialForModel: async ({ tenantId, userId, model }) => ({
      source: 'operation_override', tenant_id: tenantId!, user_id: userId ?? null, provider: 'openai',
      provider_name: 'deepseek', model, credentialId: randomUUID(), apiKey: 'fixture',
      baseURL: 'https://provider.invalid/v1', maxTokens: null, ignored_models: [],
    }) },
    egressPolicyResolver: { resolveForTenant: async () => null },
    capacityAdmission: { acquire: async () => ({ admitted: true, bypassed: false, waitMs: 0, release: async () => {} }) },
    ledger: { start: async ({ attemptId }) => ({ attemptId, duplicate: false }), finish: async () => ({ duplicate: false }) },
    billingMemory: null, budgetRequired: () => false,
    budget: {
      reserve: async () => ({ configured: false, mode: 'observe/warn', enforcementActive: false,
        wouldBlock: false, quality: 'unconfigured', reservations: [] }),
      settleActual: async () => [], retainUnknownLiability: async () => [], releaseNotDelivered: async () => [], expireStale: async () => 0,
    },
    fetchProvider: async (_url, init) => {
      model.bodies.push(String(init.body))
      return Response.json({ choices: [{ message: { content: 'ok' } }] })
    },
  })
  await client.call({ providerRequest, runtime_context: context, beforeSend: input.beforeSend })
}

let http: Awaited<ReturnType<typeof newApp>>
let alpha: Tenant
const as = <T>(who: Person, run: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId: who.tenantId, userId: who.userId, tenantRole: 'admin', isPlatformAdmin: false }, run)
const release = { demo_hot_chat_generation: '7', demo_hot_chat_allowed: 'true' }
const before: string[] = []
beforeAll(async () => {
  http = await newApp(async app => {
    await app.register(threadRoutes, { prefix: '/api/chat/threads' })
    await app.register(messageRoutes, { prefix: '/api/chat' })
  })
  alpha = await newTenant('TEST withdrawn records')
  await insert('tenant_settings', { tenant_id: alpha.tenantId, key: 'ai_runtime', value: { chat_tool_surface: 'two_rail' } })
  for (const [capability_id, capability_version] of [['workspace.read', '2.0.0'], ['sara.document.retrieval', '1.0.0']]) {
    await insert('tool_broker_capability_rollout_decision', { tenant_id: alpha.tenantId, capability_id, capability_version, idempotency_key: randomUUID(),
      to_stage: 'default', decision: 'applied', reason: 'Chat history fixture', decision_hash: createHash('sha256').update(randomUUID()).digest('hex'), evidence_json: {
        schema: 'sara.toolbroker.rollout-decision-evidence.v1', transition: { operator_activation_opt_in: true, operator_activation_allowed: true,
          operator_activation_scorecard_required: false, target_scorecard_required: false, legal_transition: true, operator_activation_target_stage: 'default' } } })
  }
  await as(alpha, () => policyService.ensureDefaultPolicy(alpha.tenantId))
  for (const [name, value] of Object.entries(release)) {
    const { definition, body } = (await admin.query(`SELECT pg_get_functiondef(oid) AS definition, prosrc AS body FROM pg_proc
      WHERE proname = $1 AND pronamespace = 'public'::regnamespace`, [name])).rows[0]
    before.push(definition)
    await admin.query(definition.replace(body, () =>
      `SELECT CASE WHEN public.app_current_tenant_id() = '${alpha.tenantId}'::uuid THEN ${value} ELSE (${body.trim().replace(/;$/u, '')}) END`))
  }
  vi.spyOn(chatAdmissionService, 'preflight').mockImplementation(async () => ({ agentId: alpha.agents.sara }))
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

type Rounds = () => Generator<object>
const says = (content: string): Rounds => function* () { yield { content } }
const calls = (name: string, args: object) => ({ stopReason: 'tool_calls', toolCalls: [{ id: `call-${randomUUID()}`, name, arguments: args }] })

/** Runs the waiting turn of a chat, as the worker does. */
async function answer(who: Person, thread: string, rounds: Rounds) {
  const { rows: [turn] } = await admin.query(`SELECT * FROM chat_turn WHERE thread_id = $1 AND status = 'queued'`, [thread])
  expect(turn, 'the message has a turn').toBeTruthy()
  model.bodies.length = model.shown.length = model.turns.length = 0
  model.rounds = rounds()
  const result = await as(who, () => runCanonicalTurn({ tenantId: who.tenantId, agentId: turn.agent_id, requestedByUserId: who.userId, source: 'manual', sourceType: 'chat',
    sourceEntityId: thread, chatThreadId: thread, chatSourceMessageId: turn.user_message_id, chatTurnId: turn.id, agentSessionId: turn.agent_session_id } as never))
  const { rows: [after] } = await admin.query('SELECT status, terminal_reason, final_message_id FROM chat_turn WHERE id = $1', [turn.id])
  const { rows: [stored] } = await admin.query(`SELECT content, message_key, message_params FROM chat_messages WHERE chat_turn_id = $1 AND role = 'assistant'`, [turn.id])
  return { bodies: [...model.bodies], turns: model.turns[0] ?? [], start: model.shown[0] ?? '', shown: [...model.shown], status: result.status, turn: after, stored }
}
async function ask(who: Person, thread: string, text: string, rounds: Rounds) {
  await http.call(who, 'POST', `/api/chat/threads/${thread}/messages`, { content: text }, 201)
  return answer(who, thread, rounds)
}
const open = async (who: Person) => (await http.call<{ id: string }>(who, 'POST', '/api/chat/threads', { title: 'Farben' }, 201)).id

// Several whole turns each. A slow machine must not let one case run into the next: they share the written model.
vi.setConfig({ testTimeout: 300_000 })

const task = (title: string, description: string) => insert('task', { tenant_id: alpha.tenantId, hat_id: alpha.hatId, title, description, status: 'todo' })
const detail = (id: string) => ({ reads: [{ domain: 'task', read_mode: 'detail', answer_contract: 'fact', record_ref: 'task:' + id }] })
const search = (query: string) => ({ reads: [{ domain: 'task', read_mode: 'open_enumeration', answer_contract: 'list', task_filters: { query } }] })
const objectRef = async (id: string, set: string) => {
  await admin.query(`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash) VALUES ($1,'task',$2::uuid,md5($2::text)) ON CONFLICT DO NOTHING`, [alpha.tenantId, id])
  const { rowCount } = await admin.query(`UPDATE object_ref SET ${set} WHERE tenant_id=$1 AND object_type='task' AND object_id=$2`, [alpha.tenantId, id])
  expect(rowCount).toBe(1)
}
const losses: [string, (id: string) => Promise<unknown>][] = [
  ['NOAI', id => objectRef(id, 'no_ai_usage = true')],
  ['DELETED', id => admin.query('UPDATE task SET deleted_at = now() WHERE id=$1', [id])],
  ['PRIVATE', id => objectRef(id, `visibility_scope = 'private', owner_user_id = '${alpha.member.userId}'`)],
]
const reads = (id: string): Rounds => function* () { yield calls('workspace_read', detail(id)); yield { content: 'Gelesen.' } }
const finds = (query: string): Rounds => function* () { yield calls('workspace_read', search(query)); yield { content: 'Gesucht.' } }

it.each(losses)('withdraws the words of a closed record from the arguments of a later call: %s', async (loss, lose) => {
  const word = 'HOLUNDER' + loss, kept = 'QUITTE' + loss
  const lost = await task('Gehaltsliste', 'Huber bekommt ' + word), open_ = await task('Obst', 'Heuer viel ' + kept)
  const thread = await open(alpha)
  await ask(alpha, thread, 'Lies.', reads(lost.id))
  await ask(alpha, thread, 'Lies auch das.', reads(open_.id))
  await ask(alpha, thread, 'Suche weiter.', finds('Nachtrag ' + word))
  await ask(alpha, thread, 'Und das andere.', finds('Ernte ' + kept))
  const before = (await ask(alpha, thread, 'Weiter.', says('Ok.'))).bodies[0]!
  expect(before).toContain('Nachtrag ' + word)
  expect(before).toContain('Ernte ' + kept)
  await lose(lost.id)
  const after = (await ask(alpha, thread, 'Und jetzt?', says('Ok.'))).bodies[0]!
  expect(after).not.toContain(word)
  expect(after).toContain('Nachtrag [withheld]')
  // A word that an open record still says stays in the arguments.
  expect(after).toContain('Ernte ' + kept)
  // The next request repeats the same closed form.
  const next = (await ask(alpha, thread, 'Noch etwas?', says('Ok.'))).bodies[0]!
  const messages = (body: string) => JSON.parse(body).messages as unknown[]
  expect(messages(next).slice(1, messages(after).length - 1)).toEqual(messages(after).slice(1, -1))
})

// The check of a request starts beside its writing, so the loss stands before that: when the first request has left. With
// time in between, the instructions are read anew by themselves before the check asks for the steps.
it.each(losses.flatMap(([name, lose]) => [[name, 0, lose], [name, 4_000, lose]] as const))(
  'withdraws them between two requests of the same turn: %s, %i ms before the next', async (loss, wait, lose) => {
    const word = 'SANDDORN' + loss + wait, lost = await task('Gehaltsliste', 'Huber bekommt ' + word), thread = await open(alpha)
    await ask(alpha, thread, 'Lies.', reads(lost.id))
    await ask(alpha, thread, 'Suche weiter.', finds('Nachtrag ' + word))
    const double = model as { sent?: () => Promise<unknown> }
    double.sent = async () => {
      double.sent = undefined
      await lose(lost.id)
      await new Promise(done => setTimeout(done, wait))
    }
    const { bodies } = await ask(alpha, thread, 'Weiter.', finds('Ganz anderes')).finally(() => { double.sent = undefined })
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toContain('Nachtrag ' + word)
    expect(bodies[1]).not.toContain(word)
    expect(bodies[1]).toContain('Ganz anderes')
  })

it.each(losses)('closes the record in a rebuilt compact and in the places that were already issued: %s', async (loss, lose) => {
  const word = 'EBERESCHE' + loss, lost = await task('Titel ' + word, 'Beschreibung ' + word), thread = await open(alpha)
  await ask(alpha, thread, 'Lies die Aufgabe.', reads(lost.id))
  const { rows: [turn] } = await admin.query('SELECT agent_session_id, user_message_id FROM chat_turn WHERE thread_id=$1', [thread])
  const scope = { tenantId: alpha.tenantId, userId: alpha.userId, sessionId: turn.agent_session_id, conversationId: thread, sourceEntityType: 'chat_thread' as const }
  const project = () => as(alpha, () => compactTurnOriginals(getDatabase(), scope, [turn.user_message_id], randomUUID(), (rows, programs) =>
    rows.filter(row => row.id && !row.memory_pass && row.tool_key && row.tool_key !== 'chat_message_create').flatMap(row => stepPair(row, new Map(), programs, 1))))
  const render = (parts: Awaited<ReturnType<typeof project>>) => renderCompactHistory({ recent: new Set(parts.map((_, i) => i + 1)),
    originals: parts.map((part, i) => ({ ...part, position: i + 1, at: '2026-12-31T09:00:00Z' })) })
  const before = await project()
  expect(render(before)).toContain(word)
  await lose(lost.id)
  const after = await project()
  expect(after.every(part => (part as { closed?: boolean }).closed)).toBe(true)
  expect(render(after)).not.toContain(word)
  expect(render(after)).toContain('not shown here')
  expect(await as(alpha, () => readCompactionOriginals(getDatabase(), scope, before))).toEqual(before.map(() => null))
})

it('gives another member neither my step by its handle nor my thread once it is shared', async () => {
  const word = 'MISTEL', record = await task('Titel ' + word, 'Beschreibung ' + word), thread = await open(alpha)
  await ask(alpha, thread, 'Lies die Aufgabe.', reads(record.id))
  const { rows: [step] } = await admin.query(`SELECT s.id FROM agent_session_step s JOIN chat_turn t ON t.tenant_id=s.tenant_id AND t.agent_session_id=s.session_id
    WHERE t.thread_id=$1 AND s.tool_key='workspace_read'`, [thread])
  const member = alpha.member as unknown as Person, own = await open(member)
  const reopened = await ask(member, own, 'Oeffne.', function* () {
    yield calls('workspace_read', { reads: [{ domain: 'knowledge', read_mode: 'object', answer_contract: 'fact', record_ref: 'chat_read_result:' + step.id }] })
    yield { content: 'Ok.' }
  })
  expect(reopened.shown.join(' ')).not.toContain(word)
  await admin.query(`UPDATE chat_threads SET visibility='tenant' WHERE id=$1`, [thread])
  await expect(ask(member, thread, 'Was stand da?', says('Ok.'))).rejects.toThrow('CHAT_START_SOURCE_UNAVAILABLE')
})

/** Stops a run at its second request, when it has read the task and the reader already sees a beginning of the answer. */
async function stoppedAfterReading(thread: string, id: string, beginning: string) {
  const double = model as { sent?: () => Promise<unknown> }
  let requests = 0
  double.sent = async () => {
    if (++requests < 2) return
    double.sent = undefined
    const { rows: [turn] } = await admin.query('SELECT id, agent_session_id, active_run_id, user_message_id FROM chat_turn WHERE thread_id = $1 AND active_run_id IS NOT NULL', [thread])
    await admin.query(`INSERT INTO agent_session_progress_event (id, tenant_id, session_id, event_type, merge_key, event_payload)
      VALUES (gen_random_uuid(), $1, $2, 'chat.progress', 'chat.reply.stream', $3)`,
      [alpha.tenantId, turn.agent_session_id, JSON.stringify({ kind: 'reply_delta', tenant_id: alpha.tenantId, session_id: turn.agent_session_id, run_id: turn.active_run_id,
        thread_id: thread, user_message_id: turn.user_message_id, chat_turn_id: turn.id, stream_id: randomUUID(), offset: 0, content: beginning })])
    await http.call(alpha, 'POST', `/api/chat/threads/${thread}/cancel-active`, {}, 200)
  }
  await ask(alpha, thread, 'Lies.', reads(id)).finally(() => { double.sent = undefined })
}
const answersIn = (body: string) => (JSON.parse(body).messages as { role: string; content?: string | null }[])
  .flatMap(message => message.role === 'assistant' && message.content ? [message.content] : []).join('\n')
const WITHHELD = 'The user was shown a text of yours for the message above'
const gone: [string, (id: string) => Promise<unknown>] = ['GONE', id => admin.query('DELETE FROM task WHERE id=$1', [id])]

it.each([...losses, gone])('shows her the text a stopped turn left, and withholds it once what it had read is closed: %s', async (loss, lose) => {
  const word = 'SCHLEHE' + loss, beginning = 'Huber bekommt ' + word
  const lost = await task('Gehaltsliste', beginning), thread = await open(alpha)
  await stoppedAfterReading(thread, lost.id, beginning)
  const shown = (await ask(alpha, thread, 'Was hattest du?', says('Ok.'))).bodies[0]!
  expect(answersIn(shown)).toContain(beginning)
  await lose(lost.id)
  const after = (await ask(alpha, thread, 'Und jetzt?', says('Ok.'))).bodies[0]!
  expect(after).not.toContain(word)
  expect(after).toContain(WITHHELD)
})

it('gives another member of the thread nothing of the text a stopped turn left', async () => {
  const word = 'SCHLEHEMEMBER', beginning = 'Huber bekommt ' + word
  const lost = await task('Gehaltsliste', beginning), thread = await open(alpha)
  await stoppedAfterReading(thread, lost.id, beginning)
  await admin.query(`UPDATE chat_threads SET visibility = 'tenant' WHERE id = $1`, [thread])
  // No run of theirs starts in this chat: nothing of it leaves, the text the stopped turn left included.
  await expect(ask(alpha.member, thread, 'Was stand hier?', says('Ok.'))).rejects.toThrow('CHAT_START_SOURCE_UNAVAILABLE')
  expect(model.bodies).toEqual([])
})

it.each([...losses, gone])('leaves no word of a withdrawn record in a call that a stop cut off: %s', async (loss, lose) => {
  const word = 'HAGEBUTTE' + loss, lost = await task('Gehaltsliste', 'Huber bekommt ' + word), thread = await open(alpha)
  await ask(alpha, thread, 'Lies.', reads(lost.id))
  const double = model as { tool?: () => Promise<void> }
  double.tool = async () => { double.tool = undefined; await http.call(alpha, 'POST', `/api/chat/threads/${thread}/cancel-active`, {}, 200) }
  await ask(alpha, thread, 'Suche weiter.', finds('Nachtrag ' + word)).finally(() => { double.tool = undefined })
  const shown = (await ask(alpha, thread, 'Weiter.', says('Ok.'))).bodies[0]!
  expect(shown).toContain('Nachtrag ' + word)
  await lose(lost.id)
  const after = (await ask(alpha, thread, 'Und jetzt?', says('Ok.'))).bodies[0]!
  expect(after).not.toContain(word)
  const next = (await ask(alpha, thread, 'Noch etwas?', says('Ok.'))).bodies[0]!
  const messages = (body: string) => JSON.parse(body).messages as unknown[]
  expect(messages(next).slice(1, messages(after).length - 1)).toEqual(messages(after).slice(1, -1))
})

// The stopped turn reads another record. Its text cites nothing and can repeat what an earlier turn had read.
it.each([...losses, gone])('withholds a stopped text once something an earlier turn had read is closed: %s', async (loss, lose) => {
  const word = 'PREISEL' + loss, beginning = 'Huber bekommt ' + word
  const earlier = await task('Gehaltsliste', beginning), other = await task('Obst', 'Heuer viele Birnen'), thread = await open(alpha)
  await ask(alpha, thread, 'Lies den Lohn.', reads(earlier.id))
  await stoppedAfterReading(thread, other.id, beginning)
  const shown = (await ask(alpha, thread, 'Was hattest du?', says('Ok.'))).bodies[0]!
  expect(answersIn(shown)).toContain(beginning)
  await lose(earlier.id)
  const after = (await ask(alpha, thread, 'Und jetzt?', says('Ok.'))).bodies[0]!
  expect(after).not.toContain(word)
  expect(after).toContain(WITHHELD)
})
