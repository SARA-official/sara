import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import type { NativeToolTurnResult } from '../../ai-runtime/messages/chatTurnTypes'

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
    chatCompletionWithTools: async (request: { beforeSend?: () => unknown; messages: readonly { content: unknown }[] }): Promise<NativeToolTurnResult> => {
      await request.beforeSend?.()
      model.shown.push(request.messages.map(message => String(message.content)).join('\n'))
      const { value: round, done } = model.rounds!.next()
      if (done) throw new Error('NO_ROUND_LEFT')
      return { content: '', toolCalls: [], stopReason: 'stop', ...await round } as unknown as NativeToolTurnResult
    },
    modelReferenceBrokerEnabled: () => true,
  } }),
}))
// Is there a credential in the text of a write? A model answers that. Here there is none.
vi.mock('../../services/chat/chatSemanticMessages', async original => ({ ...await original<object>(),
  resolveChatUtilityDispatch: async () => ({ utilityProfile: {}, fallbackModel: null, runtimeContext: { metadata: {} },
    gateway: { generate: async () => ({ stop_reason: 'final', final_message: {}, final_text: JSON.stringify({ findings: [] }) }) } }) }))
// This workspace has no provider. Its chat model is named here, everything about the message stays real.
vi.mock('../../routes/chat/chatEnginePresets', async original => {
  const real = await original<typeof import('../../routes/chat/chatEnginePresets')>()
  return { ...real, resolveChatSettings: (input: Parameters<typeof real.resolveChatSettings>[0]) => real.resolveChatSettings({ ...input,
    workspaceProfile: { id: '00000000-0000-4000-8000-0000000000aa', is_enabled: true, model: model.selected, thinking_enabled: true, reasoning_enabled: true } as never,
    models: [{ model: model.selected, native_model: 'deepseek-flash', label: 'Flash', provider: 'deepseek' }] }) }
})

import { AIBudgetExceededError } from '../../ai-runtime/usage/budget/errors'
import { runCanonicalTurn } from '../../ai-employees/canonical/runtime/coordinator'
import { chatMessageCreateExecutionSchema } from '../../ai-employees/canonical/tools/schemas'
import { collectStoppedChatReply } from '../../services/chat/chatSemanticMessages'
import { presentThinkingLine } from '../../ai-employees/canonical/round/thinking'
import { readChatReadReceipts } from '../../db/operations/chatReadReceipts'
import { readSinceAnswerMarkdown, sinceAnswerMarkdown, unansweredLines } from '../../ai-employees/canonical/start/sinceAnswer'
import { writtenRecord } from '../../ai-employees/canonical/runtime/receiptMarkdown'
import { recordsClosedToChat } from '../../db/operations/chatSeenRecords'
import { closeDatabase, getDatabase } from '../../config/database'
import { messageRoutes } from '../../routes/chat/messages'
import { threadRoutes } from '../../routes/chat/threads'
import { chatAdmissionService } from '../../services/chat/ChatAdmissionService'
import { chatTurnLifecycleService } from '../../services/chat/ChatTurnLifecycleService'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { policyService } from '../../services/PolicyService'
import { WIKI_ITEM_ACTION_CONSUMER_ID, WIKI_ITEM_ACTION_PROFILE_ID, WIKI_ITEM_ACTION_SOURCE_CLASS } from '../../services/semantic-memory/wiki/ObjectWikiItemActionContracts'
import { OBJECT_WIKI_EDIT_CAPABILITY_ID, OBJECT_WIKI_EDIT_CAPABILITY_VERSION } from '../../services/semantic-memory/wiki/ObjectWikiProjectionContracts'
import { admin, insert, newApp, newTenant, type Person, type Tenant } from './work-fixture'

/** What SARA knows at the start about her own chat: clicks on answers, turns without an answer, the previous turn. */
let http: Awaited<ReturnType<typeof newApp>>
let alpha: Tenant
const as = <T>(who: Person, run: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId: who.tenantId, userId: who.userId, tenantRole: 'admin', isPlatformAdmin: false }, run)
const release = { demo_hot_chat_generation: '7', demo_hot_chat_allowed: 'true' }
const before: string[] = []
async function releaseCapability(capabilityId: string, version: string) {
  await insert('tool_broker_capability_rollout_decision', { tenant_id: alpha.tenantId, capability_id: capabilityId, capability_version: version, idempotency_key: randomUUID(),
    to_stage: 'default', decision: 'applied', reason: 'Own chat state fixture', decision_hash: createHash('sha256').update(randomUUID()).digest('hex'), evidence_json: {
      schema: 'sara.toolbroker.rollout-decision-evidence.v1', transition: { operator_activation_opt_in: true, operator_activation_allowed: true,
        operator_activation_scorecard_required: false, target_scorecard_required: false, legal_transition: true, operator_activation_target_stage: 'default' } } })
}

beforeAll(async () => {
  // The isolated workspace needs its own fingerprint key for real knowledge writes.
  vi.stubEnv('ATOMIC_UNIT_FINGERPRINT_KEK_V1', randomBytes(32).toString('base64url'))
  http = await newApp(async app => {
    await app.register(threadRoutes, { prefix: '/api/chat/threads' })
    await app.register(messageRoutes, { prefix: '/api/chat' })
  })
  alpha = await newTenant('TEST own chat state')
  await insert('tenant_settings', { tenant_id: alpha.tenantId, key: 'ai_runtime', value: { chat_tool_surface: 'two_rail' } })
  await releaseCapability('workspace.read', '2.0.0')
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
  vi.unstubAllEnvs()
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
  model.shown.length = 0
  model.rounds = rounds()
  const result = await as(who, () => runCanonicalTurn({ tenantId: who.tenantId, agentId: turn.agent_id, requestedByUserId: who.userId, source: 'manual', sourceType: 'chat',
    sourceEntityId: thread, chatThreadId: thread, chatSourceMessageId: turn.user_message_id, chatTurnId: turn.id, agentSessionId: turn.agent_session_id } as never))
  const { rows: [after] } = await admin.query('SELECT status, terminal_reason, final_message_id FROM chat_turn WHERE id = $1', [turn.id])
  // What the turn ended with: her answer, or the line of the system where she wrote none.
  const { rows: [stored] } = await admin.query('SELECT content, message_key, message_params FROM chat_messages WHERE id = $1', [after.final_message_id])
  return { start: model.shown[0] ?? '', shown: [...model.shown], status: result.status, turn: after, stored }
}
async function ask(who: Person, thread: string, text: string, rounds: Rounds) {
  await http.call(who, 'POST', `/api/chat/threads/${thread}/messages`, { content: text }, 201)
  return answer(who, thread, rounds)
}
const open = async (who: Person) => (await http.call<{ id: string }>(who, 'POST', '/api/chat/threads', { title: 'Farben' }, 201)).id
async function click(id: string, verdict: 'up' | 'down' | 'none') {
  const response = await http.app.inject({ method: 'PUT', url: `/api/chat/messages/${id}/feedback`, headers: alpha.headers, payload: { verdict, request_key: randomUUID() } })
  expect(response.statusCode, response.body).toBeLessThan(300)
  return response.json()
}
async function rate(thread: string, verdict: 'up' | 'down', rounds: Rounds) {
  const { rows: [last] } = await admin.query(`SELECT id FROM chat_messages WHERE thread_id = $1 AND role = 'assistant' AND semantic_type = 'plain' ORDER BY created_at DESC LIMIT 1`, [thread])
  await click(last.id, verdict)
  return answer(alpha, thread, rounds)
}

it('answers a thumbs up: silently when nothing is asked for, visibly otherwise', async () => {
  const thread = await open(alpha)
  await ask(alpha, thread, 'Welche Farbe hat ein Postauto?', says('Ein Postauto ist gelb.'))
  const silent = await rate(thread, 'up', says('[OWNER_FEEDBACK_NO_REPLY]'))
  expect(silent.status, silent.start).toBe('completed')
  expect(silent.turn).toMatchObject({ terminal_reason: 'owner_feedback_no_reply', final_message_id: null })
  expect(silent.stored).toBeUndefined()
  for (const known of ['## Feedback click', 'Thumbs up means', 'Ein Postauto ist gelb.']) expect(silent.start).toContain(known)
  // The next message follows on it, and nothing counts as unanswered.
  const next = await ask(alpha, thread, 'Und ein Rettungswagen?', says('Rot.'))
  expect(next.status, next.start).toBe('completed')
  expect(next.start).not.toContain('## Since your last answer')
  expect(next.start).not.toContain('## Feedback click')
  const visible = await rate(thread, 'up', says('Gern, ich mache weiter.'))
  expect(visible).toMatchObject({ status: 'completed', stored: { content: 'Gern, ich mache weiter.' } })
  const down = await rate(thread, 'down', says('Was war falsch?'))
  expect(down.status, down.start).toBe('completed')
  expect(down.start).toContain('Thumbs down means')
  expect(down.start).toContain('The rated run used model')
})

it('tells the next turn what a failed turn wrote, why it ended, and only once', async () => {
  const thread = await open(alpha)
  await ask(alpha, thread, 'Hallo', says('Hallo.'))
  const title = 'Lampe bestellen ' + randomUUID().slice(0, 8).replace(/./gu, digit => 'ghijklmnopqrstuv'[parseInt(digit, 16)]!)
  const failed = await ask(alpha, thread, 'Lege die Aufgabe an.', function* () {
    yield calls('get_my_capabilities', { tool_names: ['task_create'], include_schemas: true })
    yield calls('execute', { operation: 'task_create', arguments: { title } })
    throw new Error('CHAT_TEST_PROVIDER_GONE')
  })
  expect(failed.turn.status, failed.shown.at(-1)).toBe('failed')
  expect(failed.stored.message_params).toMatchObject({ failure_code: 'CHAT_TEST_PROVIDER_GONE' })
  const { rows: written } = await admin.query(`SELECT s.tool_key, s.status, s.result_status, left(s.result_json->>'tool_result', 600) result FROM agent_session_step s
    JOIN agent_session_run r ON r.id = s.run_id WHERE r.tenant_id = $1 AND s.tool_key NOT IN ('get_my_capabilities', 'chat_message_create') ORDER BY s.created_at`, [alpha.tenantId])
  expect(written, JSON.stringify(written)).toEqual([expect.objectContaining({ tool_key: 'task_create', result_status: 'success' })])
  const next = await ask(alpha, thread, 'Und jetzt?', says('Die Aufgabe steht schon.'))
  expect(next.status, next.start).toBe('completed')
  // The line stands at its message in the conversation.
  for (const known of ['ended without your answer', 'a technical error', 'CHAT_TEST_PROVIDER_GONE',
    'task_create `' + title + '`: done', 'The user was shown', '## Previous turn', 'time to first visible text not recorded']) expect(next.start).toContain(known)
  const after = await ask(alpha, thread, 'Danke', says('Gern.'))
  expect(after.start).not.toContain('## Since your last answer')
  expect(after.start.match(/ended without your answer/gu)).toHaveLength(1)
  expect(after.start).toContain('## Previous turn')
  expect(after.start).toMatch(/total [\d.]+ (s|min)/u)
  // Withdraw the notice and the record while the first request is in flight.
  const changed = await ask(alpha, thread, 'Noch da?', function* () {
    yield admin.query(`UPDATE chat_messages SET ai_context_enabled=false WHERE id=$1`, [failed.turn.final_message_id])
      .then(() => admin.query(`INSERT INTO object_ref (tenant_id, object_type, object_id, source_kind, source_hash, no_ai_usage)
        SELECT tenant_id, 'task', id, 'user_created', 'x', true FROM task WHERE tenant_id=$1 AND title=$2
        ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET no_ai_usage=true`, [alpha.tenantId, title]))
      .then(() => calls('get_my_capabilities', { tool_names: ['task_create'], include_schemas: true }))
    yield { content: 'Geprüft.' }
  })
  expect(changed.status, changed.shown.at(-1)).toBe('completed')
  expect(changed.start).toContain(title)
  expect(changed.start).toContain('The user was shown')
  expect(changed.shown[1]).toContain('task_create: done')
  expect(changed.shown[1]).not.toContain(title)
  expect(changed.shown[1]).not.toContain('The user was shown')
})

it('shows nothing of the unanswered turns of another member', async () => {
  const theirs = await open(alpha.member)
  await ask(alpha.member, theirs, 'Geheime Frage', function* () { throw new Error('CHAT_TEST_OTHER_MEMBER') })
  const own = await open(alpha)
  await ask(alpha, own, 'Hallo', says('Hallo.'))
  const next = await ask(alpha, own, 'Und?', says('Weiter.'))
  expect(next.start).not.toContain('CHAT_TEST_OTHER_MEMBER')
  expect(next.start).not.toContain('Geheime')
  const theirNext = await ask(alpha.member, theirs, 'Und?', says('Weiter.'))
  expect(theirNext.start).toContain('CHAT_TEST_OTHER_MEMBER')
})

it('keeps the own reason of a budget ending', async () => {
  const thread = await open(alpha)
  const failed = await ask(alpha, thread, 'Hallo', function* () { throw new AIBudgetExceededError() })
  expect(failed.stored.message_key).toMatch(/^chat\.notice\.aiBudgetExceeded/u)
  const next = await ask(alpha, thread, 'Und?', says('Weiter.'))
  expect(next.start).toContain('the daily AI budget was used up')
})

it('gives a refused answer text one correction round', async () => {
  const thread = await open(alpha)
  const envelope = JSON.stringify({ kind: 'social', text: 'Hallo', research_requested: false, comparison_requested: false })
  const corrected = await ask(alpha, thread, 'Sag Hallo.', function* () { yield { content: envelope }; yield { content: 'Hallo.' } })
  expect(corrected.status, corrected.shown.at(-1)).toBe('completed')
  expect(corrected.stored.content).toBe('Hallo.')
  expect(corrected.shown[1]).toContain('Your answer was not sent yet')
  const twice = await ask(alpha, thread, 'Noch einmal.', function* () { yield { content: envelope }; yield { content: envelope } })
  expect(twice.turn.status).toBe('failed')
})

it('stores exactly what she wrote and keeps an unlinked source as a name beside it', async () => {
  const thread = await open(alpha)
  const written = 'Der Bericht ist beim Planner.'
  const turn = await ask(alpha, thread, 'Und?', function* () {
    yield calls('chat_message_create', { content: written, sources: ['Planner report 61'] })
  })
  expect(turn.status, turn.shown.at(-1)).toBe('completed')
  expect(turn.stored.content).toBe(written)
  expect(JSON.parse(turn.stored.message_params.source_omissions)).toMatchObject({ count: 1, notice: null, names: [expect.stringContaining('Planner report 61')] })
  // An answer stored earlier carries the line in its text. It is not handed to her as her words.
  const line = 'Eine Quelle konnte nicht verlinkt werden: Quelle: Planner report 61'
  const old = written + '\n\n' + line
  await admin.query(`UPDATE chat_messages SET content = $2, message_params = message_params || jsonb_build_object('source_omissions', $3::text)
    WHERE thread_id = $1 AND role = 'assistant'`, [thread, old, JSON.stringify({ count: 1, notice: { start: written.length + 2, end: old.length } })])
  const next = await ask(alpha, thread, 'Danke', says('Gern.'))
  expect(next.start).toContain(written)
  expect(next.start).not.toContain(line)
})

const marker = '[OWNER_FEEDBACK_NO_REPLY]'
const remember = () => calls('knowledge_remember', { statement: 'Die Farbe ist Gelb.' })
const saves = async (thread: string) => (await admin.query(`SELECT s.status, s.result_status FROM agent_session_step s
  JOIN agent_session_run r ON r.id = s.run_id JOIN chat_turn t ON t.id = r.chat_turn_id
  WHERE t.thread_id = $1 AND s.tool_key = 'knowledge_remember'`, [thread])).rows

it('F1 checks every receipt shape together, including private files and malformed references', async () => {
  const id = randomUUID(), file = 'art_' + randomUUID(), hidden = 'art_' + randomUUID()
  for (const public_id of [file, hidden]) await insert('artifact_instance', { tenant_id: alpha.tenantId, public_id,
    owner_user_id: public_id === file ? alpha.userId : alpha.member.userId, artifact_type: 'document', title: 'Farben' })
  const refs = [{ record_ref: 'task:' + id }, { where: 'company:' + id }, { draft_ref: 'outbound_draft:' + id },
    { note: { id } }, { state_after: { board: { id } } }, { groups: [{ target_contact_id: id }] }, { calendar_event_id: id },
    { receipt: { artifact_ref: file } }, { receipt: { artifact_ref: hidden } }].map(row => writtenRecord('create', row)!.ref)
  const invalid = ['task:wrong', 'note:', 'bad', 'task:' + id + ':other']
  const closed = await as(alpha, () => recordsClosedToChat(getDatabase(), { tenantId: alpha.tenantId, actorId: alpha.userId }, [...refs, ...invalid]))
  expect(closed).toEqual(new Set(['artifact:' + hidden, ...invalid]))
  const thread = await open(alpha)
  await ask(alpha, thread, 'Datei anlegen', function* () {
    yield calls('get_my_capabilities', { tool_names: ['artifact_create'], include_schemas: true })
    throw new Error('CHAT_FILE_INTERRUPTED')
  })
  // Replay the stored receipt of a successful file write before the provider failure.
  const changed = await admin.query(`UPDATE agent_session_step s SET tool_key = 'artifact_create', input_json = '{"title":"Farben"}',
    result_json = jsonb_build_object('tool_result', $2::text), result_status = 'success', status = 'completed'
    FROM agent_session_run r JOIN chat_turn t ON t.id = r.chat_turn_id
    WHERE t.thread_id = $1 AND s.run_id = r.id AND s.tool_key = 'get_my_capabilities'`, [thread, JSON.stringify({ receipt: { artifact_ref: file } })])
  expect(changed.rowCount).toBe(1)
  const next = await ask(alpha, thread, 'Weiter?', says('Ja.'))
  expect(next.start).toContain('artifact_create `Farben`: done')
  expect(next.status).toBe('completed')
})

it('F2 retains the preceding answer and its numbered results across silent feedback and the next exchange', async () => {
  const thread = await open(alpha), title = 'Blaue Gartenlampe'
  await insert('task', { tenant_id: alpha.tenantId, hat_id: alpha.hatId, title, status: 'todo' })
  await ask(alpha, thread, 'Welche Lampe?', function* () {
    yield calls('workspace_read', { reads: [{ domain: 'task', read_mode: 'open_enumeration', task_filters: { query: title }, answer_contract: 'list' }] })
    yield { content: 'Die blaue [1].' }
  })
  const silent = await rate(thread, 'up', says(marker))
  expect(silent.turn.terminal_reason).toBe('owner_feedback_no_reply')
  const next = await ask(alpha, thread, 'Welche Farbe?', says('Blau.'))
  expect(next.start).toContain('Die blaue [1].')
  for (const turn of [next, await ask(alpha, thread, 'Und?', says('Ja.'))])
    // The numbered result itself stands in the conversation. The start of the turn no longer lists it again.
    expect(turn.start).toMatch(/### \[1\] `Blaue Gartenlampe/u)
})

it('F3 refuses the marker in direct execution and previously pinned drafts before recovery', async () => {
  const clean = { thread_id: randomUUID(), agent_session_id: randomUUID(), agent_session_run_id: randomUUID(),
    chat_turn_id: randomUUID(), content: 'Hallo.' }
  expect(chatMessageCreateExecutionSchema.safeParse(clean).success).toBe(true)
  for (const payload of [{ ...clean, content: marker }, { ...clean, details: '  ' + marker + '  ' }]) {
    expect(chatMessageCreateExecutionSchema.safeParse(payload).success).toBe(false)
    const input = { tenantId: alpha.tenantId, threadId: clean.thread_id, userMessageId: randomUUID(), runId: clean.agent_session_run_id, userId: alpha.userId }
    const step = { id: randomUUID(), tool_key: 'chat_message_create', tenant_id: input.tenantId, run_id: input.runId,
      session_id: clean.agent_session_id, checkpoint_json: { chat_final_draft: {
        schema: 'sara.chat-final-draft.v1', quality: 'pending', source_status_notice: '', payload } } }
    // A private draft is ineligible even before looking up the run that produced it.
    expect(await collectStoppedChatReply({} as never, input, 'worker_failed', [step] as never)).toBeNull()
  }
})

it('F3 hides the private marker in a completed reasoning line before streaming and storage', () => {
  expect(presentThinkingLine('End ' + marker + ' now')).not.toContain(marker)
})

it.each(['up', 'none'] as const)('F3 a thumbs down changed to %s requires a visible answer', async verdict => {
  const thread = await open(alpha)
  const first = await ask(alpha, thread, 'Farbe?', says('Gelb.'))
  await rate(thread, 'down', says('Welche Farbe meinst du?'))
  await click(first.turn.final_message_id, verdict)
  const changed = await answer(alpha, thread, function* () { yield { content: marker }; yield { content: 'Verstanden.' } })
  expect(changed.start).toContain('visible reply')
  expect(changed.start).not.toContain(marker)
  expect(changed.stored.content).toBe('Verstanden.')
})

it.each([{ content: '  ' + marker + '\n' }, calls('chat_message_create', { content: marker }),
  calls('chat_message_create', { content: 'Text', details: marker })])('F3 keeps private output out of typed replies and recoverable drafts %#', async draft => {
  const thread = await open(alpha)
  const result = await ask(alpha, thread, 'Hallo', function* () { yield draft; yield { content: 'Hallo.' } })
  expect(result.stored.content).toBe('Hallo.')
  const drafts = await admin.query(`SELECT s.id FROM agent_session_step s JOIN agent_session_run r ON r.id = s.run_id
    JOIN chat_turn t ON t.id = r.chat_turn_id WHERE t.thread_id = $1 AND s.tool_key = 'chat_message_create'
    AND position($2 in s.input_json::text) > 0`, [thread, marker])
  expect(drafts.rows).toHaveLength(0)
})

it('F4 a silent click does not acknowledge the failure and its write', async () => {
  const thread = await open(alpha)
  const first = await ask(alpha, thread, 'Hallo', says('Guten Tag.'))
  await ask(alpha, thread, 'Lege die Aufgabe an.', function* () {
    yield calls('get_my_capabilities', { tool_names: ['task_create'], include_schemas: true })
    yield calls('execute', { operation: 'task_create', arguments: { title: 'Rosen gießen' } })
    throw new Error('TEST_ROSES')
  })
  await click(first.turn.final_message_id, 'up')
  const silent = await answer(alpha, thread, says(marker))
  expect(silent.turn.terminal_reason).toBe('owner_feedback_no_reply')
  const next = await ask(alpha, thread, 'Und?', says('Erledigt.'))
  expect(next.start).toContain('TEST_ROSES')
  expect(next.start).toContain('task_create `Rosen gießen`: done')
})

it('F5 drains a queued save once before releasing the silent turn', async () => {
  const thread = await open(alpha)
  await ask(alpha, thread, 'Farbe?', says('Gelb.'))
  const silent = await rate(thread, 'up', function* () { yield remember(); yield { content: marker } })
  expect(silent.shown[1]).toContain('do not say that it is saved')
  expect(silent.turn.terminal_reason).toBe('owner_feedback_no_reply')
  expect(await saves(thread)).toEqual([{ status: 'completed', result_status: 'success' }])
})

it.each(['older generation', 'report without a turn'])('F6 binds a rated %s and rechecks access', async kind => {
  const thread = await open(alpha)
  const id = kind === 'older generation'
    ? (await ask(alpha, thread, 'Bericht?', says('Die Eiche blüht.'))).turn.final_message_id
    : (await insert('chat_messages', { thread_id: thread, role: 'assistant', content: 'Die Eiche blüht.', message_key: 'chat.agent.message' })).id
  if (kind === 'older generation') await admin.query('UPDATE chat_turn SET demo_hot_generation = 0 WHERE final_message_id = $1', [id])
  await ask(alpha, thread, 'Farbe?', says('Gelb.'))
  await click(id, 'up')
  const up = await answer(alpha, thread, says(marker))
  expect(up.start).toContain('The user rated your complete answer')
  expect(up.start).toContain('Die Eiche blüht.')
  await admin.query('UPDATE chat_messages SET ai_context_enabled = false WHERE id = $1', [id])
  await click(id, 'down')
  const down = await answer(alpha, thread, says('Welchen Bericht meinst du?'))
  expect(down.start).toContain('## Selected answer\nUnavailable')
  expect(down.start).not.toContain('Die Eiche blüht.')
})

it('F7 distinguishes queued work, refused execution and an unknown outcome', () => {
  const line = sinceAnswerMarkdown({ notices: [], previous: null, turns: [{ messageId: randomUUID(), askedAt: new Date().toISOString(), endedAt: null,
    status: 'failed', reason: 'worker_failed', noticeKey: null, noticeReason: null, notice: null, code: null, writes: [
      { tool: 'presentation_create', status: 'completed', result: 'success', receipt: '{"status":"queued"}', input: {} },
      { tool: 'execute', status: 'completed', result: 'error', receipt: '{"status":"rejected","executed":false}', input: { operation: 'task_create' } },
      { tool: 'note_create', status: 'failed', result: 'error', receipt: null, input: {} },
    ] }] })
  expect(line).toContain('presentation_create: queued')
  expect(line).toContain('task_create: refused, did not run')
  expect(line).toContain('note_create: reported an error, check whether it took effect')
})

it('N1 distinguishes approval states and names the requested effects without exposing drafts', () => {
  const box = (fields: object, args: object = { kind: 'prepared', effects: [
    { kind: 'task_create', after: 'Lampe bestellen' },
    { kind: 'email_draft', subject: 'Lieferzeit', after: 'Private draft body' },
  ] }) => sinceAnswerMarkdown({ notices: [], previous: null, turns: [{ messageId: randomUUID(),
    askedAt: new Date().toISOString(), endedAt: null, status: 'failed', reason: 'worker_failed',
    noticeKey: null, noticeReason: null, notice: null, code: null, writes: [{
      tool: 'request_user_approval', status: 'completed', result: 'success', input: { arguments: args },
      receipt: JSON.stringify({ status: 'success', executed: false, ...fields }),
    }] }] })
  const pending = box({ state: 'pending', approval_id: randomUUID(), count: 2 })
  for (const text of ['waiting for approval', 'Lampe bestellen', 'Lieferzeit']) expect(pending).toContain(text)
  expect(pending).not.toMatch(/no change|Private draft body/u)
  for (const state of ['declined', 'expired', 'superseded', 'withdrawn', 'accepted'])
    expect(box({ state, approval_id: randomUUID() })).toContain('approval ' + state)
  expect(box({ status: 'queued_for_approval' }, { kind: 'routine_delete' })).toContain('routine_delete')
  expect(box({ status: 'queued_for_approval', state: 'declined' })).toContain('approval declined')
  expect(box({ approval_state: 'pending', outcome: 'queued_for_approval' })).toContain('waiting for approval')
  expect(box({ approval_state: 'rejected', status: 'approval_already_resolved', outcome: 'executed_no_effect' })).toContain('approval rejected')
  expect(box({ count: 0 }, { kind: 'routine_delete' })).toContain('no change')
  expect(box({ outcome: 'executed_no_effect' }, {})).toContain('no change')
})

const replyAndSave = (content: string) => ({ stopReason: 'tool_calls', toolCalls: [
  ...calls('chat_message_create', { content }).toolCalls, ...remember().toolCalls,
] })

it('N2 a preamble beside a save leaves the model free to do more work', async () => {
  const thread = await open(alpha)
  const result = await ask(alpha, thread, 'Weiter?', function* () {
    yield { ...remember(), content: 'Einen Moment.' }
    yield calls('get_my_capabilities', { tool_names: ['task_create'], include_schemas: true })
    yield { content: 'Die Aufgabe kann ich anlegen.' }
  })
  expect(result.shown).toHaveLength(3)
  expect(result.stored.content).toBe('Die Aufgabe kann ich anlegen.')
  expect(await saves(thread)).toEqual([{ status: 'completed', result_status: 'success' }])
})

it('N2 delivers a real answer beside a save once in the same round', async () => {
  const thread = await open(alpha)
  const result = await ask(alpha, thread, 'Farbe?', function* () { yield replyAndSave('Gelb.') })
  expect(result.shown).toHaveLength(1)
  expect(result.stored.content).toBe('Gelb.')
  expect(await saves(thread)).toEqual([{ status: 'completed', result_status: 'success' }])
  expect((await admin.query("SELECT id FROM chat_messages WHERE thread_id = $1 AND role = 'assistant'", [thread])).rows).toHaveLength(1)
})

it('N2 corrects a refused native reply beside a save without repeating the save', async () => {
  const thread = await open(alpha)
  const result = await ask(alpha, thread, 'Hallo', function* () {
    yield replyAndSave(JSON.stringify({ kind: 'social', text: 'Hallo', research_requested: false, comparison_requested: false }))
    yield { content: 'Hallo.' }
  })
  expect(result.shown).toHaveLength(2)
  expect(result.shown[1]).toContain('structured Chat utility response')
  expect(result.stored.content).toBe('Hallo.')
  expect(await saves(thread)).toEqual([{ status: 'completed', result_status: 'success' }])
})

it('N3 withdrawing a click preserves completed writes without reopening the click or a hidden record', async () => {
  const thread = await open(alpha)
  const first = await ask(alpha, thread, 'Was nun?', says('Soll ich die Aufgabe anlegen?'))
  const id = first.turn.final_message_id, up = await click(id, 'up')
  const title = 'Sonnenblumen pflanzen'
  const withdrawn = await answer(alpha, thread, function* () {
    yield calls('get_my_capabilities', { tool_names: ['task_create'], include_schemas: true })
    yield calls('execute', { operation: 'task_create', arguments: { title } })
    yield click(id, 'none').then(() => ({ content: 'Erledigt.' }))
  })
  expect(withdrawn.turn).toMatchObject({ status: 'cancelled', final_message_id: null })
  const next = await ask(alpha, thread, 'Stand?', says('Die Aufgabe steht.'))
  expect(next.start).toContain('task_create `' + title + '`: done')
  expect(next.start).not.toContain('thumbs up on your answer')
  const later = await ask(alpha, thread, 'Und?', says('Ja.'))
  expect(later.start).not.toContain('task_create `' + title + '`: done')
  expect(later.start).not.toContain('the user withdrew the thumbs up')
  const { rows: [turn] } = await admin.query('SELECT * FROM chat_turn WHERE final_message_id=$1', [next.turn.final_message_id])
  const scope = { tenantId: alpha.tenantId, actorId: alpha.userId, threadId: thread, agentId: turn.agent_id,
    turnId: turn.id, sessionId: turn.agent_session_id, messageId: turn.user_message_id }
  const inPlace = () => as(alpha, () => readSinceAnswerMarkdown(getDatabase(), scope, true))
  expect(await inPlace()).toContain('task_create `' + title + '`: done')
  const lines = () => as(alpha, () => unansweredLines(getDatabase(), scope))
  expect((await lines()).get(up.message_id)).toContain(title)
  await admin.query(`INSERT INTO object_ref (tenant_id, object_type, object_id, source_kind, source_hash, no_ai_usage)
    SELECT tenant_id, 'task', id, 'user_created', 'x', true FROM task WHERE tenant_id=$1 AND title=$2
    ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET no_ai_usage=true`, [alpha.tenantId, title])
  const hidden = (await lines()).get(up.message_id)
  expect(hidden).toContain('task_create: done')
  expect(hidden).not.toContain(title)
  expect(await inPlace()).not.toContain(title)
  await admin.query('UPDATE chat_messages SET deleted_at=now() WHERE id=$1', [up.message_id])
  expect((await lines()).has(up.message_id)).toBe(false)
})

it('N4 a mention of the marker is ordinary prose in the answer and its details', async () => {
  const thread = await open(alpha)
  const content = 'Der Marker ' + marker + ' steht für eine stille Antwort.'
  const result = await ask(alpha, thread, 'Was bedeutet der Marker?', function* () {
    yield calls('chat_message_create', { content, details: 'Beispiel: ' + marker })
  })
  expect(result.shown).toHaveLength(1)
  expect(result.stored.content).toBe(content)
  expect(result.stored.message_params.details).toBe('Beispiel: ' + marker)
})

it('a withdrawn silent save is reported as retracted until the next answer', async () => {
  const thread = await open(alpha)
  const first = await ask(alpha, thread, 'Welche Blume?', says('Eine Narzisse.'))
  const silent = await rate(thread, 'up', function* () {
    yield calls('knowledge_remember', { statement: 'Die gewählte Blume ist eine Narzisse.' })
    yield { content: marker }
  })
  expect(silent.turn.terminal_reason).toBe('owner_feedback_no_reply')
  expect(await saves(thread)).toEqual([{ status: 'completed', result_status: 'success' }])
  // This case exercises a successful withdrawal. The isolated workspace needs the operator's two AU7 decisions.
  await releaseCapability(OBJECT_WIKI_EDIT_CAPABILITY_ID, OBJECT_WIKI_EDIT_CAPABILITY_VERSION)
  for (const family of ['user', 'chat_thread']) await insert('atomic_unit_au7_governance_decision', {
    tenant_id: alpha.tenantId, consumer_id: WIKI_ITEM_ACTION_CONSUMER_ID, object_family: family,
    profile_id: WIKI_ITEM_ACTION_PROFILE_ID, label_key: 'chat.source_fact', source_class: WIKI_ITEM_ACTION_SOURCE_CLASS,
    capability_id: OBJECT_WIKI_EDIT_CAPABILITY_ID, capability_version: OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
    stage: 'default', enabled: true, decision_revision: 'own-chat-state-v1', evidence_hash: randomBytes(32).toString('hex'),
    allowed_operations: ['governed_update'], decided_by: 'operator',
  })
  const revoked = await click(first.turn.final_message_id, 'none')
  expect(revoked.retraction.retracted, JSON.stringify(revoked.retraction.failures.map((item: { code: string }) => item.code))).toBeGreaterThan(0)
  const next = await ask(alpha, thread, 'Stand?', says('Zurückgenommen.'))
  expect(next.start).toContain('knowledge_remember: retracted')
  expect(next.start).not.toContain('knowledge_remember: done')
  const later = await ask(alpha, thread, 'Danke', says('Gern.'))
  expect(later.start).not.toContain('knowledge_remember: retracted')
})

it.each([false, true])('a typed follow-up rechecks a generation-zero source, closed today: %s', async closed => {
  const thread = await open(alpha), title = closed ? 'Rote Kastanie' : 'Grüne Bank'
  const task = await insert('task', { tenant_id: alpha.tenantId, hat_id: alpha.hatId, title, status: 'todo' })
  const first = await ask(alpha, thread, 'Was steht an?', function* () {
    yield calls('workspace_read', { reads: [{ domain: 'task', read_mode: 'open_enumeration', task_filters: { query: title }, answer_contract: 'list' }] })
    yield { content: 'Mein Fund [1].' }
  })
  const id = first.turn.final_message_id
  await admin.query('UPDATE chat_turn SET demo_hot_generation=0 WHERE final_message_id=$1', [id])
  if (closed) await admin.query(`INSERT INTO object_ref (tenant_id, object_type, object_id, source_kind, source_hash, no_ai_usage)
    VALUES ($1,'task',$2,'user_created','x',true)
    ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET no_ai_usage=true`, [alpha.tenantId, task.id])
  const second = await ask(alpha, thread, 'Und?', says('Hallo.'))
  expect(second.status).toBe('completed')
  if (closed) {
    expect(second.start).not.toContain(title)
    expect(second.start).not.toContain('Mein Fund [1].')
    return
  }
  expect(second.start).toContain('Mein Fund [1].')
  expect(second.start).toContain('[1] `' + title)
  const receipts = async (target: string, reader: Person) => {
    const { rows: [turn] } = await admin.query('SELECT * FROM chat_turn WHERE thread_id=$1 AND final_message_id=$2', [thread, target])
    return as(reader, () => getDatabase().transaction().execute(tx => readChatReadReceipts(tx, {
      tenantId: alpha.tenantId, actorId: alpha.userId, threadId: thread, turnId: turn.id,
      sessionId: turn.agent_session_id, agentId: turn.agent_id, messageId: turn.user_message_id,
    }, id)))
  }
  expect(await receipts(second.turn.final_message_id, alpha.member)).toHaveLength(0)
  expect((await receipts(second.turn.final_message_id, alpha)).length).toBeGreaterThan(0)
  const third = await ask(alpha, thread, 'Noch da?', says('Ja.'))
  expect(third.start).toContain('[1] `' + title)
  await http.call(alpha, 'POST', `/api/chat/threads/${thread}/messages`, { content: 'Diese?', selected_answer_id: id }, 201)
  const selected = await answer(alpha, thread, says('Ja.'))
  expect(selected.start).toContain('The user selected your complete answer')
  expect(selected.start).toContain('Mein Fund [1].')
  await click(id, 'down')
  const rated = await answer(alpha, thread, says('Was war falsch?'))
  expect((await receipts(rated.turn.final_message_id, alpha)).length).toBeGreaterThan(0)
  await admin.query('UPDATE chat_turn SET demo_hot_generation=0 WHERE final_message_id=$1', [second.turn.final_message_id])
  expect(await receipts(second.turn.final_message_id, alpha)).toHaveLength(0)
})

it.each(['queued', 'running'])('F9 withdraws only the %s thumbs up without an error reply', async state => {
  const thread = await open(alpha)
  const first = await ask(alpha, thread, 'Farbe?', says('Gelb.'))
  const id = first.turn.final_message_id, up = await click(id, 'up')
  if (state === 'queued') {
    await http.call(alpha, 'POST', `/api/chat/threads/${thread}/messages`, { content: 'Und?' }, 201)
    await click(id, 'none')
  } else {
    await answer(alpha, thread, function* () { yield click(id, 'none').then(() => ({ content: marker })) })
  }
  const { rows } = await admin.query('SELECT status, final_message_id, active_run_id FROM chat_turn WHERE id = $1', [up.chat_turn_id])
  expect(rows).toEqual([{ status: 'cancelled', final_message_id: null, active_run_id: null }])
  const next = state === 'queued' ? await answer(alpha, thread, says('Weiter.')) : await ask(alpha, thread, 'Und?', says('Weiter.'))
  expect(next.status).toBe('completed')
  expect(next.start).toContain('Gelb.')
})

it('previous turn labels queue time in its total', async () => {
  const thread = await open(alpha)
  await ask(alpha, thread, 'Hallo', says('Hallo.'))
  expect((await ask(alpha, thread, 'Und?', says('Ja.'))).start).toContain('including queue wait')
})

it('previous turn counts overlapping answer storage and a write only once', async () => {
  const thread = await open(alpha)
  await ask(alpha, thread, 'Hallo', function* () {
    yield calls('get_my_capabilities', { tool_names: ['task_create'], include_schemas: true })
    yield { content: 'Hallo.' }
  })
  const changed = await admin.query(`UPDATE agent_session_step s SET
    tool_key = CASE WHEN s.tool_key = 'get_my_capabilities' THEN 'task_create' ELSE s.tool_key END,
    started_at = r.started_at, latency_ms = CASE WHEN s.tool_key = 'chat_message_create' THEN 3000 ELSE 1000 END,
    completed_at = r.started_at + CASE WHEN s.tool_key = 'chat_message_create' THEN interval '3 seconds' ELSE interval '1 second' END
    FROM agent_session_run r JOIN chat_turn t ON t.id = r.chat_turn_id WHERE t.thread_id = $1 AND s.run_id = r.id
    AND s.tool_key IN ('chat_message_create', 'get_my_capabilities')`, [thread])
  expect(changed.rowCount).toBe(2)
  expect((await ask(alpha, thread, 'Und?', says('Ja.'))).start).toContain('storing 3.0 s')
})
