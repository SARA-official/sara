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
  return { latest: undefined as NativeToolTurnInput | undefined, rounds: undefined as undefined | Iterator<object>, during: undefined as undefined | (() => Promise<void>), shown: [] as string[], bodies: [] as string[],
    turns: [] as { role: string; content: string }[][],
    /** Set to compact a long chat; `note` then writes the working note, and `notes` counts the calls for one. */
    policy: undefined as undefined | object, note: undefined as undefined | ((request: NativeToolTurnInput) => Promise<object>), notes: 0, selected: 'chat-model:v1:deepseek:deepseek_chat_completions:tLDnI965-vfsdjRMRjHQGia-YxYkk9oPGLHq8B0j04A:ZGVlcHNlZWstZmxhc2g' }
})
vi.mock('../../ai-employees/canonical/round/model', () => ({
  answerIdentity: () => null,
  bindChatModel: async () => ({ modelId: 'written-here', runtimeKey: 'canonical_agent.chat', seesImages: async () => true, compactPolicy: model.policy, ai: {
    chatCompletionWithTools: async (request: NativeToolTurnInput): Promise<NativeToolTurnResult> => {
      await sendToClient(request)
      if (request.runtimeContext?.metadata?.workload === 'chat.compact_note') {
        model.bodies.pop()
        model.notes++
        return { content: '', toolCalls: [], stopReason: 'final', ...await model.note!(request) } as unknown as NativeToolTurnResult
      }
      model.latest = { ...request, messages: [...request.messages] }
      model.shown.push(request.messages.map(message => String(message.content)).join('\n'))
      model.turns.push(request.messages.map(message => ({ role: message.role, content: String(message.content) })))
      await model.during?.()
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
import { chatCompactPolicy, estimateCompactionTokens } from '../../ai-employees/canonical/runtime/contextBudget'
import { threadPath, UNKNOWN_CHAT_PATH } from '../../ai-employees/canonical/tools/executor/chatPaths'
import { runCanonicalTurn } from '../../ai-employees/canonical/runtime/coordinator'
import { closeDatabase, getDatabase } from '../../config/database'
import { readChatHistory } from '../../db/operations/chatHistory'
import { CURRENT_CHAT_NOT_READ } from '../../ai-employees/canonical/start/liveInput'
import { messageRoutes } from '../../routes/chat/messages'
import { threadRoutes } from '../../routes/chat/threads'
import { chatAdmissionService } from '../../services/chat/ChatAdmissionService'
import { chatTurnLifecycleService } from '../../services/chat/ChatTurnLifecycleService'
import { persistChatSemanticNotice, runStoppedSemanticFields } from '../../services/chat/chatSemanticMessages'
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
  // As the service does: the request is looked at before it leaves.
  await input.inspectMainInput?.(providerRequest)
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

it('says in the chat that a run was stopped when nothing had been done yet', async () => {
  const thread = await open(alpha)
  model.during = async () => {
    model.during = undefined
    await http.call(alpha, 'POST', `/api/chat/threads/${thread}/cancel-active`, {}, 200)
  }
  const stopped = await ask(alpha, thread, 'Warte', says('Zu spät.'))
  expect(stopped.turn).toMatchObject({ status: 'cancelled', final_message_id: expect.any(String) })
  const { rows } = await admin.query(`SELECT id, message_key FROM chat_messages WHERE thread_id = $1 AND role <> 'user'`, [thread])
  expect(rows).toEqual([{ id: stopped.turn.final_message_id, message_key: 'chat.runtime.stopped' }])
})

it('says the stop in one line of its own, and leaves the words of the model alone below it', async () => {
  const thread = await open(alpha)
  const words = 'Die erste Rechnung kommt von Kenji.'
  model.during = async () => {
    model.during = undefined
    const { rows: [turn] } = await admin.query('SELECT id, agent_session_id, active_run_id, user_message_id FROM chat_turn WHERE thread_id = $1', [thread])
    await admin.query(`INSERT INTO agent_session_progress_event (id, tenant_id, session_id, event_type, merge_key, event_payload)
      VALUES (gen_random_uuid(), $1, $2, 'chat.progress', 'chat.reply.stream', $3)`,
      [alpha.tenantId, turn.agent_session_id, JSON.stringify({ kind: 'reply_delta', tenant_id: alpha.tenantId, session_id: turn.agent_session_id, run_id: turn.active_run_id,
        thread_id: thread, user_message_id: turn.user_message_id, chat_turn_id: turn.id, stream_id: randomUUID(), offset: 0, content: words })])
    // The open stream of the reader can write the line first. It stays the only one.
    await as(alpha, () => persistChatSemanticNotice({ db: getDatabase(), threadId: thread, sessionId: turn.agent_session_id,
      runId: turn.active_run_id, turnId: turn.id, fields: runStoppedSemanticFields(turn.active_run_id) }))
    await http.call(alpha, 'POST', `/api/chat/threads/${thread}/cancel-active`, {}, 200)
  }
  const { turn } = await ask(alpha, thread, 'Fasse die Rechnungen zusammen', says('Zu spät.'))
  const { rows } = await admin.query(`SELECT id, role, content, message_key, message_params->>'reason' AS reason, superseded_by_message_id AS hidden
    FROM chat_messages WHERE thread_id = $1 AND role <> 'user' ORDER BY created_at, id`, [thread])
  expect(rows).toEqual([
    { id: expect.any(String), role: 'system', content: null, message_key: 'chat.runtime.stopped', reason: 'cancelled_by_user', hidden: null },
    { id: turn.final_message_id, role: 'assistant', content: words, message_key: null, reason: null, hidden: null }])
  // She still knows that she was stopped, from the line of the server and not from her own words.
  await ask(alpha, thread, 'Weiter', says('Gut.'))
  expect(model.shown.at(-1)).toContain('the user stopped it')
})

it('says it for every message that was stopped before its run began, once each, also if the open stream says it too', async () => {
  const thread = await open(alpha)
  for (const [at, text] of ['Erstens', 'Zweitens'].entries()) {
    const message = await http.call<{ id: string }>(alpha, 'POST', `/api/chat/threads/${thread}/messages`, { content: text }, 201)
    await http.call(alpha, 'POST', `/api/chat/threads/${thread}/cancel-active`, {}, 200)
    const { rows: [turn] } = await admin.query('SELECT * FROM chat_turn WHERE user_message_id = $1', [message.id])
    // No final message: an approval that waited for this answer is still handed to the next turn.
    expect(turn).toMatchObject({ status: 'cancelled', active_run_id: null, final_message_id: null })
    await as(alpha, () => persistChatSemanticNotice({ db: getDatabase(), threadId: thread, sessionId: turn.agent_session_id,
      runId: null, turnId: turn.id, fields: runStoppedSemanticFields(null) }))
    const { rows } = await admin.query(`SELECT chat_turn_id, message_key FROM chat_messages WHERE thread_id = $1 AND role <> 'user' ORDER BY created_at`, [thread])
    expect(rows).toHaveLength(at + 1)
    expect(rows[at]).toEqual({ chat_turn_id: turn.id, message_key: 'chat.runtime.stopped' })
  }
})

/** A message as the browser sends it, under the Idempotency-Key that names it for Stop. */
async function send(who: Person, thread: string, content: string, key: string = randomUUID()) {
  const message = await http.call<{ id: string }>({ ...who, headers: { ...who.headers, 'idempotency-key': key } },
    'POST', `/api/chat/threads/${thread}/messages`, { content }, 201)
  return { id: message.id, key }
}
type Stopped = { cancelled: boolean; message_accepted: boolean; run_id: string | null; cancelled_chat_turn_ids: string[] }
const stopByKey = <T = Stopped>(who: Person, thread: string, key: string, expected = 200) =>
  http.call<T>(who, 'POST', `/api/chat/threads/${thread}/cancel-active`, { message_request_key: key }, expected)
const turnsOf = async (thread: string) => (await admin.query(
  'SELECT id, user_message_id AS message, status FROM chat_turn WHERE thread_id=$1 ORDER BY created_at,id', [thread])).rows
const written = async (thread: string) => (await admin.query(
  `SELECT content, message_key FROM chat_messages WHERE thread_id=$1 AND role <> 'user' ORDER BY created_at,id`, [thread])).rows
const nothingStopped = { ok: true, cancelled: false, cancelled_chat_turn_ids: [] }

it('stops the running turn of a message named by its key, once, and changes nothing on a repeat', async () => {
  const thread = await open(alpha)
  const first = await send(alpha, thread, 'Warte')
  let answers: Stopped[] = []
  model.during = async () => {
    model.during = undefined
    answers = await Promise.all([stopByKey(alpha, thread, first.key), stopByKey(alpha, thread, first.key)])
  }
  await answer(alpha, thread, says('Zu spät.'))
  const [turn] = await turnsOf(thread)
  expect(turn).toMatchObject({ message: first.id, status: 'cancelled' })
  expect(answers.map(one => one.message_accepted)).toEqual([true, true])
  expect(answers.filter(one => one.cancelled)).toEqual([expect.objectContaining({ cancelled_chat_turn_ids: [turn.id], run_id: expect.any(String) })])
  const { rows: runs } = await admin.query('SELECT stop_reason, finished_at FROM agent_session_run WHERE chat_turn_id=$1', [turn.id])
  expect(runs).toEqual([{ stop_reason: 'cancelled_by_user', finished_at: expect.any(Date) }])
  const line = [{ content: null, message_key: 'chat.runtime.stopped' }]
  expect(await written(thread)).toEqual(line)
  expect(await stopByKey(alpha, thread, first.key)).toMatchObject({ ...nothingStopped, message_accepted: true })
  expect(await written(thread)).toEqual(line)
})

it('stops the old turn by its key while a newer message is already there, which then gets its answer', async () => {
  const thread = await open(alpha)
  const first = await send(alpha, thread, 'Schreib sehr lange')
  let next!: { id: string }, stopped!: Stopped
  const dispatch = vi.mocked(chatTurnLifecycleService.dispatchNext)
  model.during = async () => {
    model.during = undefined
    next = await send(alpha, thread, 'Was ist 17 plus 25?')
    dispatch.mockClear()
    stopped = await stopByKey(alpha, thread, first.key)
  }
  await answer(alpha, thread, says('Zu spät.'))
  const [old] = await turnsOf(thread)
  expect(stopped).toMatchObject({ cancelled: true, message_accepted: true, cancelled_chat_turn_ids: [old.id] })
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ tenantId: alpha.tenantId, threadId: thread, startRequestExecution: true }))
  const second = await answer(alpha, thread, says('42'))
  expect(second.status, second.start).toBe('completed')
  expect(second.stored.content).toContain('42')
  expect(await turnsOf(thread)).toMatchObject([{ message: first.id, status: 'cancelled' }, { message: next.id, status: 'completed' }])
})

it('stops a waiting turn by its key and lets the running one go on', async () => {
  const thread = await open(alpha)
  const first = await send(alpha, thread, 'Erstens')
  let waiting!: { id: string; key: string }, stopped!: Stopped
  model.during = async () => {
    model.during = undefined
    waiting = await send(alpha, thread, 'Zweitens')
    stopped = await stopByKey(alpha, thread, waiting.key)
  }
  const run = await answer(alpha, thread, says('Erste Antwort.'))
  expect(run.status, run.start).toBe('completed')
  const turns = await turnsOf(thread)
  expect(turns).toMatchObject([{ message: first.id, status: 'completed' }, { message: waiting.id, status: 'cancelled' }])
  expect(stopped).toMatchObject({ cancelled: true, message_accepted: true, cancelled_chat_turn_ids: [turns[1].id] })
  expect(await written(thread)).toEqual([{ content: null, message_key: 'chat.runtime.stopped' },
    { content: expect.stringContaining('Erste Antwort.'), message_key: null }])
})

it('keeps a finished answer and a later turn, and finds nothing under an unknown key', async () => {
  const thread = await open(alpha)
  const first = await send(alpha, thread, 'Erstens')
  await answer(alpha, thread, says('Fertig.'))
  const later = await send(alpha, thread, 'Zweitens')
  const before = [await turnsOf(thread), await written(thread)]
  expect(await stopByKey(alpha, thread, first.key)).toMatchObject({ ...nothingStopped, message_accepted: true })
  expect(await stopByKey(alpha, thread, randomUUID())).toMatchObject({ ...nothingStopped, message_accepted: false })
  expect([await turnsOf(thread), await written(thread)]).toEqual(before)
  expect(before[0]).toMatchObject([{ message: first.id, status: 'completed' }, { message: later.id, status: 'queued' }])
})

it('finds nothing under the key of another member or of another chat', async () => {
  const theirs = await open(alpha.member)
  const member = await send(alpha.member, theirs, 'Fremd')
  const own = await open(alpha)
  const mine = await send(alpha, own, 'Mein')
  const unknown = { ...nothingStopped, message_accepted: false }
  expect(await stopByKey(alpha, own, member.key)).toMatchObject(unknown)
  expect(await stopByKey(alpha, await open(alpha), mine.key)).toMatchObject(unknown)
  // The owner of the workspace is its admin. A key still names only a message the caller sent.
  const foreign = await http.app.inject({ method: 'POST', url: `/api/chat/threads/${theirs}/cancel-active`,
    payload: { message_request_key: member.key }, headers: alpha.headers })
  console.log('ADMIN_WITH_FOREIGN_KEY', foreign.statusCode, foreign.body)
  expect(foreign.statusCode === 404 || foreign.json().message_accepted === false, foreign.body).toBe(true)
  await stopByKey(alpha.member, own, mine.key, 404)
  expect(await turnsOf(theirs)).toMatchObject([{ message: member.id, status: 'queued' }])
  expect(await turnsOf(own)).toMatchObject([{ message: mine.id, status: 'queued' }])
  expect(await stopByKey(alpha.member, theirs, member.key)).toMatchObject({ cancelled: true, message_accepted: true })
})

it('waits for a message that is still being accepted, and says when it does not know', async () => {
  const thread = await open(alpha)
  const key = randomUUID()
  let entered!: () => void, release!: () => void
  const admitting = new Promise<void>(resolve => { entered = resolve })
  const held = new Promise<void>(resolve => { release = resolve })
  const create = chatTurnLifecycleService.createOrGet.bind(chatTurnLifecycleService)
  const holding = vi.spyOn(chatTurnLifecycleService, 'createOrGet')
    .mockImplementationOnce(async (...input) => { entered(); await held; return create(...input) })
  try {
    const posting = send(alpha, thread, 'Noch unterwegs', key)
    await admitting
    expect(await turnsOf(thread)).toEqual([])
    vi.stubEnv('SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED', '1')
    const impatient = { ...alpha, headers: { ...alpha.headers, 'x-sara-chat-test-timeout-ms': '50' } }
    expect(await stopByKey<{ error: { code: string } }>(impatient, thread, key, 503))
      .toMatchObject({ error: { code: 'CHAT_SEND_OUTCOME_UNKNOWN' } })
    let answered = false
    const stopping = stopByKey(alpha, thread, key).then(result => { answered = true; return result })
    await new Promise(resolve => setTimeout(resolve, 1_500))
    expect(answered).toBe(false)
    release()
    const message = await posting
    const result = await stopping
    const [turn] = await turnsOf(thread)
    expect(turn).toMatchObject({ message: message.id, status: 'cancelled' })
    expect(result).toMatchObject({ cancelled: true, message_accepted: true, cancelled_chat_turn_ids: [turn.id] })
  } finally { release(); holding.mockRestore(); vi.unstubAllEnvs() }
})

it('refuses a message key together with a waiting turn, and a key that cannot be one', async () => {
  const thread = await open(alpha)
  const first = await send(alpha, thread, 'Erstens')
  const url = `/api/chat/threads/${thread}/cancel-active`
  await http.refused(alpha, 'POST', url, { message_request_key: first.key, waiting_turn_id: randomUUID() }, 400)
  await http.refused(alpha, 'POST', url, { message_request_key: 'kurz' }, 400)
  expect(await turnsOf(thread)).toMatchObject([{ message: first.id, status: 'queued' }])
})

/** A stored chat of one message, with the path the reader gives it. */
async function stored(who: Person, title: string, said: string, minute: number) {
  const at = new Date(Date.UTC(2026, 0, 5, 8, minute, 0, 123))
  const thread = await insert('chat_threads', { tenant_id: who.tenantId, owner_user_id: who.userId, title, visibility: 'private', created_at: at })
  await insert('chat_messages', { thread_id: thread.id, role: 'user', content: said })
  return { id: thread.id, path: threadPath({ created_at: at.toISOString() })! }
}
const transcript = (record_ref: string, answer_contract = 'list') => ({ domain: 'chat', read_mode: 'transcript', answer_contract, record_ref })
const added = (shown: string[], round: number) => shown[round]!.slice(shown[round - 1]!.length)
const refusals = (text: string) => text.split(UNKNOWN_CHAT_PATH.slice(0, 45)).length - 1

it('opens every chat path a program result showed, and no other', async () => {
  const about = 'Zum Lektorat der Website sprachen wir über Korrekturen, Absätze und Überschriften. '.repeat(30)
  // One page holds 50 conversations. With these titles and passages it is larger than a direct answer.
  const title = ' über Korrekturen, Absätze, Überschriften und die Reihenfolge der Seiten auf der Website'.repeat(2)
  for (let n = 10; n < 80; n++) await stored(alpha, `Lektorat Notiz ${n}${title}`, `${about}Marke-${n}-Ende`, n)
  const unseen = await stored(alpha, 'Einkauf', 'Marke-Unseen-Ende', 100)
  const theirs = await stored(alpha.member, 'Lektorat fremd', `${about}Marke-Fremd-Ende`, 101)
  const thread = await open(alpha)
  let paths: [string, string][] = [], cited: string[] = []
  const turn = await ask(alpha, thread, 'Suche alte Chats', function* () {
    yield calls('sara_code_mode', { source: `const hits = await sara.data.query({ entity: 'chat', filter: [{ field: 'text', comparison: 'text', value: 'Lektorat' }], page: { size: 100 } })
return { page_chars: JSON.stringify({ ...hits, items: undefined, source: undefined }).length, items: hits.items.map(c => ({ title: c.title, ref: c.ref })) }` })
    paths = [...model.shown.at(-1)!.matchAll(/`Lektorat Notiz (\d\d)[^`]*` · record_ref `(Chat [^`]+ Vienna)`/g)].map(found => [found[1]!, found[2]!])
    // A conversation that is not opened below, so that only the program page can give it its number and card.
    cited = [...model.shown.at(-1)!.matchAll(/### \[(\d+)\] `Lektorat Notiz (\d\d)/g)].find(found => found[2] === paths[5]![0])?.slice(1) ?? []
    const message = /record_ref `(Chat [^`]+ \/ [^`]+ Vienna)`/.exec(model.shown.at(-1)!)?.[1]
    yield calls('workspace_read', { reads: [transcript(paths[0]![1]), transcript(message!), transcript(unseen.path), transcript(theirs.path)] })
    yield { content: `Gelesen [${cited[0]}].` }
  })
  // The page the program received is larger than one direct answer may be (65,536 bytes). The host adds an id to
  // each record, under 3,000 characters in all, so the margin keeps the reader's own page above the limit too.
  const { rows: [program] } = await admin.query(`SELECT result_json::text AS result FROM agent_session_step WHERE tool_key = 'code.run' ORDER BY created_at DESC LIMIT 1`)
  const size = Number(/page_chars\D+(\d+)/.exec(program.result)?.[1])
  expect(size).toBeGreaterThan(68_600)
  // Every conversation of that page has a number, and the answer gets the card of the one it cites, no other.
  expect(turn.shown[1]).not.toMatch(/### `Lektorat Notiz/)
  const { rows: [answered] } = await admin.query(`SELECT sources FROM chat_messages WHERE thread_id = $1 AND role = 'assistant'`, [thread])
  console.log('PROGRAM_PAGE', size, 'numbered headings', (turn.shown[1]!.match(/### \[\d+\] `Lektorat Notiz/g) ?? []).length, 'cards', answered.sources?.length)
  expect(answered.sources).toEqual([expect.objectContaining({ title: expect.stringContaining(`Lektorat Notiz ${cited[1]} `), citation_number: Number(cited[0]) })])
  expect(paths.length).toBeGreaterThan(40)
  const opened = added(turn.shown, 2)
  expect(opened).toContain(`Marke-${paths[0]![0]}-Ende`)
  expect(refusals(opened)).toBe(2)
  expect(opened).not.toContain('Marke-Unseen-Ende')
  expect(turn.shown.join('\n')).not.toContain('Marke-Fremd-Ende')
  // Today's behaviour one turn later, for the report: does a path the conversation still shows open without a new search?
  const later = await ask(alpha, thread, 'Öffne noch einen', read(transcript(paths[1]![1])))
  console.log('EARLIER_TURN_PATH', added(later.shown, 1).includes(`Marke-${paths[1]![0]}-Ende`) ? 'opened' : 'refused')
})

it('opens the path that the message count of one chat showed', async () => {
  const counted = await stored(alpha, 'Zaehlprobe', 'Marke-Zaehl-Ende', 105)
  const thread = await open(alpha)
  const turn = await ask(alpha, thread, 'Wie viele Nachrichten?', function* () {
    yield calls('workspace_read', { reads: [transcript(`chat_thread:${counted.id}`, 'aggregate')] })
    const path = /record_ref `(Chat [^`]+ Vienna)`/.exec(model.shown.at(-1)!.slice(model.shown[0]!.length))?.[1]
    yield calls('workspace_read', { reads: [transcript(path!)] })
    yield { content: 'Gelesen.' }
  })
  expect(added(turn.shown, 2)).toContain('Marke-Zaehl-Ende')
})

/** A text of about `chars` characters that begins with its own mark and holds it once. */
const fileText = (mark: string, chars: number) => mark + '\n' + 'Die Lieferung von Mara an Noel folgt am Dienstag.\n'.repeat(Math.ceil(chars / 50))
/** A message with one text file, as the browser sends it. */
async function withFile(thread: string, question: string, name: string, text: string) {
  const checksum = createHash('sha256').update(text).digest('hex')
  const file = { mime: 'text/plain', size_bytes: Buffer.byteLength(text), status: 'ready' }
  const asset = await insert('assets', { ...file, tenant_id: alpha.tenantId, owner_id: alpha.userId,
    title: name, original_filename: name, read_only: false, no_ai_usage: false, current_version: 1 })
  const version = await insert('asset_versions', { ...file, asset_id: asset.id, version_number: 1,
    storage_bucket: 'assets', storage_path: randomUUID(), filename: name, checksum, created_by: alpha.userId })
  await insert('asset_text', { asset_version_id: version.id, text_plain: text, text_source: 'unknown',
    coverage_status: 'complete', content_hash: checksum, metadata_json: {} })
  const message = await http.call<{ id: string }>(alpha, 'POST', `/api/chat/threads/${thread}/messages`, { content: question }, 201)
  await insert('chat_message_attachments', { tenant_id: alpha.tenantId, message_id: message.id, type: 'asset',
    ref_id: asset.id, asset_version_id: version.id, filename_snapshot: name, mime_snapshot: file.mime,
    size_bytes_snapshot: file.size_bytes, display_order: 0 })
}
const times = (text: string, part: string) => text.split(part).length - 1

it.each(['fails at the provider', 'is stopped while the model writes'])('keeps the file and the result of a turn that %s once, and continues its request', async how => {
  const thread = await open(alpha)
  await withFile(thread, 'Lies die Liste.', 'liste.txt', fileText('Marke-Liste', 600))
  // The stop arrives while the second round is written, after the read.
  let round = 0
  model.during = how === 'fails at the provider' ? undefined : async () => {
    if (++round < 2) return
    model.during = undefined
    await http.call(alpha, 'POST', `/api/chat/threads/${thread}/cancel-active`, {}, 200)
  }
  const first = await answer(alpha, thread, function* () {
    yield calls('workspace_read', { reads: [{ domain: 'chat', read_mode: 'thread_recency', answer_contract: 'list' }] })
    if (how === 'fails at the provider') throw new Error('CHAT_TEST_PROVIDER_GONE')
    yield { content: 'Zu spät.' }
  })
  expect(first.turn.status).toBe(how === 'fails at the provider' ? 'failed' : 'cancelled')
  const second = await ask(alpha, thread, 'Und?', says('Zweite Antwort.'))
  const third = await ask(alpha, thread, 'Danke.', says('Gern.'))
  expect([second.status, third.status], second.start).toEqual(['completed', 'completed'])
  for (const [previous, next] of [[first, second], [second, third]] as const)
    console.info('FAILED-TURN', assertContinued(previous.bodies.at(-1)!, next.bodies[0]!))
  for (const turn of [first, second, third]) {
    const body = turn.bodies.at(-1)!
    expect(times(body, 'Marke-Liste')).toBe(1)
    expect(JSON.parse(body).messages.filter((m: { role: string }) => m.role === 'tool')).toHaveLength(1)
  }
})

it('keeps the file of a message that never ran with the turn that showed it', async () => {
  const thread = await open(alpha)
  await withFile(thread, 'Lies die Liste.', 'liste.txt', fileText('Marke-Vorher', 600))
  await http.call(alpha, 'POST', `/api/chat/threads/${thread}/cancel-active`, {}, 200)
  const second = await ask(alpha, thread, 'Und?', says('Zweite Antwort.'))
  const third = await ask(alpha, thread, 'Danke.', says('Gern.'))
  expect([second.status, third.status], second.start).toEqual(['completed', 'completed'])
  expect(second.bodies[0]).toContain('## Files attached to the message before')
  console.info('FAILED-TURN', assertContinued(second.bodies.at(-1)!, third.bodies[0]!))
  for (const turn of [second, third]) expect(times(turn.bodies[0]!, 'Marke-Vorher')).toBe(1)
})

/** Two answered turns with a large file each. From the next turn on the chat is over its trigger. */
async function longChat() {
  const thread = await open(alpha)
  await withFile(thread, 'Erste Liste', 'eins.txt', fileText('Marke-Eins', 12_000))
  await answer(alpha, thread, says('Erste Antwort.'))
  await withFile(thread, 'Zweite Liste', 'zwei.txt', fileText('Marke-Zwei', 12_000))
  await answer(alpha, thread, says('Zweite Antwort.'))
  model.policy = chatCompactPolicy({ runtimeFlags: { context_budget: { context_window_tokens: 2_000 } } })
  model.notes = 0
  await withFile(thread, 'Dritte Liste', 'drei.txt', fileText('Marke-Drei', 600))
  return thread
}
const compactions = async (thread: string) => (await admin.query(`SELECT b.generation, b.metadata FROM agent_session_context_block b
  JOIN agent_session s ON s.id = b.session_id WHERE s.source_entity_id = $1 AND b.block_type = 'conversation_compact' ORDER BY b.generation`, [thread])).rows
const everything = ['Erste Liste', 'Erste Antwort.', 'Zweite Liste', 'Zweite Antwort.', 'Dritte Liste']

it('ends a turn as stopped when the person presses Stop while the working note is written, and leaves nothing half done', async () => {
  const thread = await longChat()
  let ended = false
  model.note = async request => {
    await http.call(alpha, 'POST', `/api/chat/threads/${thread}/cancel-active`, {}, 200)
    // As a provider call does, this one ends only with its signal.
    await new Promise<never>((_, reject) => request.signal!.addEventListener('abort', () => { ended = true; reject(request.signal!.reason) }))
    return {}
  }
  try {
    const stopped = await answer(alpha, thread, says('Zu spät.'))
    expect({ notes: model.notes, ended }).toEqual({ notes: 1, ended: true })
    expect(stopped.turn.status).toBe('cancelled')
    const lines = await written(thread)
    expect(lines.filter(line => line.message_key === 'chat.runtime.stopped')).toHaveLength(1)
    expect(lines).toHaveLength(3)
    expect(await compactions(thread)).toEqual([])
    const { rows: [session] } = await admin.query('SELECT compaction_generation FROM agent_session WHERE source_entity_id = $1', [thread])
    expect(Number(session.compaction_generation)).toBe(0)
    model.policy = undefined
    const next = await ask(alpha, thread, 'Bist du noch da?', says('Ja.'))
    expect(next.status, next.start).toBe('completed')
    const body = next.bodies[0]!
    for (const words of everything) expect(body).toContain(words)
    for (const mark of ['Marke-Eins', 'Marke-Zwei', 'Marke-Drei']) expect(times(body, mark), mark).toBe(1)
  } finally { model.policy = model.note = undefined }
})

// What the code promises (compactNote.ts): after a note that ran out of time, the same model is not asked again for a
// request at least that large.
it('answers when the working note runs out of time, and does not ask for one again for a larger request', async () => {
  const thread = await longChat()
  model.note = async () => { throw Object.assign(new Error('provider timeout'), { code: 'PROVIDER_TIMEOUT' }) }
  try {
    const third = await answer(alpha, thread, says('Dritte Antwort.'))
    expect(third.status, third.start).toBe('completed')
    expect(third.stored.content).toContain('Dritte Antwort.')
    expect(model.notes).toBe(1)
    const [first] = await compactions(thread)
    expect(first).toMatchObject({ generation: 1, metadata: { note_timeout: { model: 'written-here', size: expect.any(Number) },
      context_budget_report: { note_status: 'failed' } } })
    // A question several times as large as everything the compaction above took out.
    const fourth = await ask(alpha, thread, 'Vierte Frage. ' + 'Alba und Kenji prüfen die Lieferung. '.repeat(1_500), says('Vierte Antwort.'))
    expect(fourth.status, fourth.start).toBe('completed')
    expect(model.notes).toBe(1)
    const stored = await compactions(thread)
    expect(stored).toHaveLength(2)
    expect(stored[1]).toMatchObject({ generation: 2, metadata: { note_timeout: first.metadata.note_timeout,
      context_budget_report: { note_status: 'not_asked' } } })
    const body = fourth.bodies[0]!
    // Even what left after the compaction is larger than the request whose note ran out of time.
    expect(estimateCompactionTokens(JSON.stringify(fourth.turns.map(turn => turn.content)))).toBeGreaterThanOrEqual(first.metadata.note_timeout.size)
    for (const words of [...everything, 'Dritte Antwort.']) expect(body).toContain(words)
    // A file is there in full at most once. One that left the request is named, with the way to it.
    for (const [mark, name] of [['Marke-Eins', 'eins.txt'], ['Marke-Zwei', 'zwei.txt'], ['Marke-Drei', 'drei.txt']] as const) {
      expect(times(body, mark), mark).toBeLessThanOrEqual(1)
      expect(body, name).toContain(name)
    }
    expect(body).toContain('chat_read_result:')
  } finally { model.policy = model.note = undefined }
})
