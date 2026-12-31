import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import { DeepSeekChatCompletionsAdapter } from '../../ai-runtime/adapters/DeepSeekChatCompletionsAdapter'
import { ProviderClientDispatcher } from '../../ai-runtime/gateway/ProviderClientDispatcher'
import type { NativeToolTurnInput } from '../../ai-runtime/gateway/chatTurnGateway'
import { fromCanonicalAgentMessages, fromNativeToolDefinitions, projectProviderProtocolStateForTarget } from '../../ai-runtime/messages'
import { testResolvedProfile } from '../../ai-runtime/testHelpers'
import { compareContinuation } from './chat-continuation'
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
      await sendToClient(request)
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
// This workspace has no provider. Its chat model is named here, everything about the message stays real.
vi.mock('../../routes/chat/chatEnginePresets', async original => {
  const real = await original<typeof import('../../routes/chat/chatEnginePresets')>()
  return { ...real, resolveChatSettings: (input: Parameters<typeof real.resolveChatSettings>[0]) => real.resolveChatSettings({ ...input,
    workspaceProfile: { id: '00000000-0000-4000-8000-0000000000aa', is_enabled: true, model: model.selected, thinking_enabled: true, reasoning_enabled: true } as never,
    models: [{ model: model.selected, native_model: 'deepseek-flash', label: 'Flash', provider: 'deepseek' }] }) }
})

import { renderCompactHistory } from '../../ai-employees/canonical/runtime/compactProjection'
import { runCanonicalTurn } from '../../ai-employees/canonical/runtime/coordinator'
import { closeDatabase, getDatabase } from '../../config/database'
import { readChatHistory } from '../../db/operations/chatHistory'
import { CURRENT_CHAT_NOT_READ } from '../../ai-employees/canonical/start/liveInput'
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

/** The whole current chat stands in the context as turns, and no read returns it. */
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
  alpha = await newTenant('TEST chat history')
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

const read = (args: object): Rounds => function* () {
  yield calls('workspace_read', { reads: [{ domain: 'chat', ...args }] })
  yield { content: 'Gelesen.' }
}

function assertContinued(previous: string, current: string) {
  const result = compareContinuation(previous, current)
  if (result.difference) throw new Error('CHAT-019 first difference ' + JSON.stringify(result.difference))
  return result
}

it('CHAT-019 continues the last provider request across three turns with one file and one native tool result', async () => {
  const thread = await open(alpha)
  const name = 'Vertrag.pdf', mime = 'application/pdf'
  const clause = '4. Die Kündigungsfrist beträgt siebzehn Wochen.'
  const text = 'Seite 1\n1. Beginn im Mai.\n2. Laufzeit ein Jahr.\n\fSeite 2\n3. Standort Wien.\n' + clause
  const checksum = createHash('sha256').update(text).digest('hex')
  const file = { mime, size_bytes: Buffer.byteLength(text), status: 'ready' }
  const asset = await insert('assets', { ...file, tenant_id: alpha.tenantId, owner_id: alpha.userId,
    title: name, original_filename: name, read_only: false, no_ai_usage: false, current_version: 1 })
  const version = await insert('asset_versions', { ...file, asset_id: asset.id, version_number: 1,
    storage_bucket: 'assets', storage_path: randomUUID(), filename: name, checksum, created_by: alpha.userId })
  await insert('asset_text', { asset_version_id: version.id, text_plain: text, text_source: 'unknown',
    coverage_status: 'complete', content_hash: checksum, metadata_json: {} })
  const question = 'Prüfe den Vertrag.'
  const message = await http.call<{ id: string }>(alpha, 'POST', `/api/chat/threads/${thread}/messages`, { content: question }, 201)
  await insert('chat_message_attachments', { tenant_id: alpha.tenantId, message_id: message.id, type: 'asset',
    ref_id: asset.id, asset_version_id: version.id, filename_snapshot: name, mime_snapshot: mime,
    size_bytes_snapshot: file.size_bytes, display_order: 0 })
  const reasoning = 'Check the exact wording in the document.'
  const replies = ['Die Frist ist ungewöhnlich lang.', clause, 'Gern.']
  const first = await answer(alpha, thread, function* () {
    yield { ...calls('workspace_read', { reads: [{ domain: 'document', read_mode: 'detail', answer_contract: 'fact', record_ref: 'datei_1' }] }),
      protocolState: { provider: 'deepseek', protocol: 'deepseek_chat_completions', deepseek_reasoning_content: reasoning } }
    yield { content: replies[0] }
  })
  const second = await ask(alpha, thread, 'Wie lautet Ziffer 4 wörtlich?', says(replies[1]!))
  const third = await ask(alpha, thread, 'Danke.', says(replies[2]!))
  const turns = [first, second, third]
  turns.forEach((turn, index) => {
    expect(turn.status).toBe('completed')
    expect(turn.stored.content).toContain(replies[index])
    expect(turn.bodies).toHaveLength(index ? 1 : 2)
  })
  const sent = JSON.parse(first.bodies.at(-1)!)
  expect(sent.tools.length).toBeGreaterThan(0)
  expect(sent.messages[1].content).toContain(question)
  expect(sent.messages).toMatchObject([
    { role: 'system' }, { role: 'user', content: expect.stringContaining(name) },
    { role: 'assistant', reasoning_content: reasoning, tool_calls: [{ function: { name: 'workspace_read' } }] },
    { role: 'tool', content: expect.stringContaining(clause) },
  ])
  expect(sent.messages[3].tool_call_id).toBe(sent.messages[2].tool_calls[0].id)
  for (const [previous, next] of [[first, second], [second, third]] as const) {
    const prior = previous.bodies.at(-1)!, current = next.bodies[0]!
    const counts = assertContinued(prior, current)
    const messages = JSON.parse(current).messages
    expect(messages).toHaveLength(JSON.parse(prior).messages.length + 2)
    expect(messages.at(-2)).toMatchObject({ role: 'assistant', content: expect.stringContaining(previous.stored.content) })
    expect(messages.filter((m: { role: string }) => m.role === 'tool')).toHaveLength(1)
    const answers = messages.flatMap((m: { role: string; content?: string }) => m.role === 'assistant' && m.content ? [m.content] : [])
    expect(answers.join('\n').split(previous.stored.content)).toHaveLength(2)
    console.info('CHAT-019', counts)
  }

  // Break the captured third turn at the model boundary. Each fault must fail the
  // same assertion on the physical body without creating any further chat turns.
  const observed = model.latest!
  const last = observed.messages.at(-1)!
  const previous = second.bodies.at(-1)!
  const faults = {
    disconnected: [last],
    text_only: [observed.messages[0]!, ...observed.messages.slice(3)],
    time_first: [last, ...observed.messages.slice(0, -1)],
  }
  for (const [fault, messages] of Object.entries(faults)) {
    await sendToClient({ ...observed, messages, beforeSend: undefined, chatWire: undefined })
    const current = model.bodies.at(-1)!
    expect(() => assertContinued(previous, current)).toThrow('CHAT-019 first difference')
    const { difference } = compareContinuation(previous, current)
    expect(difference?.reason).toBe('unexplained')
    console.info('CHAT-019 fault', fault, difference)
  }
})

it.each(['compact', 'system', 'tools', 'model'] as const)('CHAT-019 records a changed %s at the first differing byte', reason => {
  const request = { model: 'deepseek-flash', messages: [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Öl' }],
    tools: [{ name: 'workspace_read' }] }
  const previous = JSON.stringify(request)
  if (reason === 'model') request.model = 'deepseek-pro'
  if (reason === 'tools') request.tools[0]!.name = 'workspace_write'
  if (reason === 'system') request.messages[0]!.content = 'Rules changed'
  if (reason === 'compact') request.messages[1]!.content = renderCompactHistory({ recent: new Set(), originals: [
    { position: 1, turn: 1, kind: 'user', content: 'Öl', at: '2026-12-30T12:00:00Z', sourceRefs: [] },
  ], note: 'Check the contract.' })
  const next = JSON.stringify(request)
  const { difference } = compareContinuation(previous, next, reason === 'compact' ? reason : undefined)
  const bytes = Buffer.from(next)
  expect(difference).toMatchObject({ reason, byte: Buffer.from(previous).findIndex((byte, i) => byte !== bytes[i]) })
  console.info('CHAT-019', difference)
})

it('shows every message of the chat in order, and a later request only appends to it', async () => {
  const thread = await open(alpha)
  const asked = ['Was habe ich dich zuerst gefragt?', 'Zweite Frage', 'Dritte Frage', 'Vierte Frage']
  await ask(alpha, thread, asked[0]!, says('Erste Antwort.'))
  await ask(alpha, thread, asked[1]!, function* () { throw new Error('CHAT_TEST_PROVIDER_GONE') })
  const third = await ask(alpha, thread, asked[2]!, says('Dritte Antwort.'))
  const fourth = await ask(alpha, thread, asked[3]!, says('Vierte Antwort.'))
  expect(fourth.status, fourth.start).toBe('completed')
  const history = fourth.turns.slice(0, -1)
  expect(history.map(turn => turn.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant'])
  for (const [index, known] of [asked[0]!, 'Erste Antwort.', asked[1]!, 'CHAT_TEST_PROVIDER_GONE', asked[2]!, 'Dritte Antwort.'].entries())
    expect(history[index]!.content).toContain(known)
  expect(history[0]!.content).toContain('## Conversation')
  expect(history[0]!.content).toMatch(/## Current time\n\w+, \d{4}-\d\d-\d\d \d\d:\d\d:\d\d Vienna/u)
  expect(history[0]!.content).toContain('## Current user message\n' + asked[0])
  expect(history.slice(0, third.turns.length - 1)).toEqual(third.turns.slice(0, -1))
  const current = fourth.turns.at(-1)!.content
  expect(current).toContain(asked[3]!)
  for (const gone of ['## Preceding exchange', '## Chat run_summary', 'Erste Antwort.', 'Dritte Antwort.', 'CHAT_TEST_PROVIDER_GONE']) expect(current).not.toContain(gone)
})

it('keeps the place of a message that is closed to AI, without its words', async () => {
  const thread = await open(alpha)
  await ask(alpha, thread, 'Mein Codewort ist Haselnuss.', says('Ich habe es gehoert.'))
  const before = await ask(alpha, thread, 'Und weiter?', says('Weiter geht es.'))
  await admin.query(`UPDATE chat_messages SET ai_context_enabled = false WHERE thread_id = $1 AND content = 'Mein Codewort ist Haselnuss.'`, [thread])
  const next = await ask(alpha, thread, 'Und jetzt?', says('Jetzt.'))
  expect(next.status, next.start).toBe('completed')
  const { difference } = compareContinuation(before.bodies.at(-1)!, next.bodies[0]!, 'withdrawn_right')
  expect(difference?.reason).toBe('withdrawn_right')
  console.info('CHAT-019', difference)
  expect(next.start).not.toContain('Haselnuss')
  expect(next.turns[0]!.content).toContain('It is not shown to you')
  // Its answer rests on that message and is closed with it, as the preceding exchange always did. The rest stands.
  expect(next.turns[1]!.content).toContain('It is not shown to you')
  expect(next.turns[3]!.content).toContain('Weiter geht es.')
})

it('shows nothing of the chat of another member', async () => {
  const theirs = await open(alpha.member)
  await ask(alpha.member, theirs, 'Fremdes Geheimnis Quitte', says('Verstanden.'))
  const own = await open(alpha)
  const next = await ask(alpha, own, 'Lies den Chat', read({ read_mode: 'transcript', record_ref: `chat_thread:${theirs}`, answer_contract: 'list' }))
  expect(next.shown.join('\n')).not.toContain('Quitte')
  const { rows: [turn] } = await admin.query('SELECT * FROM chat_turn WHERE thread_id = $1', [theirs])
  const rows = await as(alpha, () => readChatHistory(getDatabase(), { tenantId: alpha.tenantId, actorId: alpha.userId, threadId: theirs,
    turnId: turn.id, messageId: turn.user_message_id, sessionId: turn.agent_session_id, agentId: turn.agent_id }))
  expect(rows).toEqual([])
})

/** Another chat that shares a word with the current one, and the current one. */
// These tests share a tenant. A current chat in one case is a legitimate search result in the next.
async function twoChats(subject: string, city = 'Bregenz') {
  const other = await open(alpha)
  await ask(alpha, other, `Der ${subject} fliegt nach Ankara.`, says('Notiert.'))
  const thread = await open(alpha)
  await ask(alpha, thread, `Der ${subject} landet in ${city}.`, says('Gut.'))
  return { thread }
}

it('reads the current chat neither as a transcript nor as a measured run', async () => {
  const { thread } = await twoChats('Ballon', 'Graz')
  const transcript = await ask(alpha, thread, 'Lies nach', read({ read_mode: 'transcript', record_ref: `chat_thread:${thread}`, answer_contract: 'list' }))
  expect(transcript.shown[1]).toContain(CURRENT_CHAT_NOT_READ)
  const measured = await ask(alpha, thread, 'Wie lange?', read({ read_mode: 'run_summary', record_ref: 'this chat', answer_contract: 'fact' }))
  expect(measured.status).toBe('completed')
})

for (const args of [{ read_mode: 'thread_recency', answer_contract: 'list' }, { read_mode: 'topic_search', answer_contract: 'research', question: 'Zeppelin' }]) {
  it(`leaves the current chat out of ${args.read_mode} and keeps the others`, async () => {
    const { thread } = await twoChats(args.question ?? 'Flieger')
    const listed = await ask(alpha, thread, 'Suche', read(args))
    const result = listed.shown[1]!.slice(listed.shown[0]!.length)
    expect(result).toContain('The current chat is not listed')
    if (args.read_mode === 'topic_search') expect(result).toContain('Ankara')
    expect(result).not.toContain('Bregenz')
    expect(result).not.toContain(thread)
  })
}

it('still reads the transcript of another chat', async () => {
  const other = await open(alpha)
  await ask(alpha, other, 'Der Zeppelin fliegt nach Ankara.', says('Notiert.'))
  const thread = await open(alpha)
  const elsewhere = await ask(alpha, thread, 'Lies den anderen', read({ read_mode: 'transcript', record_ref: `chat_thread:${other}`, answer_contract: 'list' }))
  expect(elsewhere.shown[1]).toContain('Ankara')
})

it('retains both queued messages in order across a lost acknowledgment and a second dispatcher', async () => {
  const thread = await open(alpha)
  const post = (content: string, key: string) => http.call<{ id: string }>(
    alpha, 'POST', `/api/chat/threads/${thread}/messages`, { content, idempotency_key: key }, 201)
  const key = randomUUID()
  const first = await post('One', key)
  expect((await post('One', key)).id).toBe(first.id)
  const second = await post('Two', randomUUID())
  const { rows } = await admin.query(
    'SELECT id, user_message_id, agent_session_id, status FROM chat_turn WHERE thread_id=$1 ORDER BY created_at,id', [thread])
  expect(rows.map(row => [row.user_message_id, row.status])).toEqual([[first.id, 'queued'], [second.id, 'queued']])
  const scope = { tenantId: alpha.tenantId, threadId: thread, sessionId: rows[0].agent_session_id }
  const claims = await as(alpha, () => Promise.all([
    chatTurnLifecycleService['reserveNextDispatch'](scope),
    chatTurnLifecycleService['reserveNextDispatch'](scope),
  ]))
  expect(claims.filter(Boolean).map(turn => turn!.user_message_id)).toEqual([first.id])
  const stopped = await as(alpha, () => chatTurnLifecycleService.cancelThread(scope))
  expect(stopped.cancelledTurnIds.sort()).toEqual(rows.map(row => row.id).sort())
  expect(await as(alpha, () => chatTurnLifecycleService['reserveNextDispatch'](scope))).toBeNull()
})

it('is done with the whole chat before the interim answer of a stopped turn, so the next message keeps its run', async () => {
  const thread = await open(alpha)
  const post = (content: string) => http.call<{ id: string }>(
    alpha, 'POST', `/api/chat/threads/${thread}/messages`, { content, idempotency_key: randomUUID() }, 201)
  const first = await post('One'), order: string[] = []
  const turns = async () => (await admin.query(
    'SELECT user_message_id AS message, status FROM chat_turn WHERE thread_id=$1 ORDER BY created_at,id', [thread])).rows
  // The interim answer is written here in the real order. The person already writes on while it takes its seconds.
  let next: { id: string } | undefined
  const interim = vi.spyOn(chatTurnLifecycleService as never as { dispatchChatRetrievalArrival: () => Promise<void> }, 'dispatchChatRetrievalArrival')
    .mockImplementation(async () => { order.push('interim'); next ??= await post('Two') })
  const stop = chatTurnLifecycleService.cancelThread.bind(chatTurnLifecycleService)
  const stopping = vi.spyOn(chatTurnLifecycleService, 'cancelThread').mockImplementation(input => stop({ ...input,
    afterStop: async ids => { await input.afterStop?.(ids); order.push('cleared ' + ids.length) } }))
  try {
    const answer = await http.call<{ cancelled: boolean; cancelled_chat_turn_ids: string[] }>(
      alpha, 'POST', `/api/chat/threads/${thread}/cancel-active`, {}, 200)
    expect(answer).toMatchObject({ cancelled: true, cancelled_chat_turn_ids: [expect.any(String)] })
  } finally { interim.mockRestore(); stopping.mockRestore() }
  expect(order).toEqual(['cleared 1', 'interim'])
  expect(await turns()).toEqual([{ message: first.id, status: 'cancelled' }, { message: next!.id, status: 'queued' }])
  const { rows } = await admin.query(`SELECT processed_at FROM agent_session_pending_event WHERE dedupe_key=$1`, [`chat:user_message:${thread}:${next!.id}`])
  expect(rows).toEqual([{ processed_at: null }])
})
