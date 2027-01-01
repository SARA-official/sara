/**
 * A later turn of a chat carries what an earlier turn read. What the run writes from it keeps the
 * origin of that mail in the audit, as the turn that read it does. Real routes, turn and rights;
 * only the model is written here.
 */
import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import type { NativeToolTurnInput, NativeToolTurnResult } from '../../ai-runtime/messages/chatTurnTypes'

const model = vi.hoisted(() => {
  process.env.AGENT_RUNTIME_DURABILITY_ENABLED ??= 'true'
  process.env.SARA_RUNTIME_ENVIRONMENT ??= 'dev'
  return { rounds: undefined as undefined | Iterator<object>, requests: [] as string[],
    selected: 'chat-model:v1:deepseek:deepseek_chat_completions:tLDnI965-vfsdjRMRjHQGia-YxYkk9oPGLHq8B0j04A:ZGVlcHNlZWstZmxhc2g' }
})
// Statements the product sends, counted where every connection sends them.
const sent = vi.hoisted(() => ({ n: 0 }))
vi.mock('pg', async original => {
  const real = await original<typeof import('pg') & { default: typeof import('pg') }>()
  const client = real.default.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }
  const query = client.query
  client.query = function (this: unknown, ...args: unknown[]) { sent.n += 1; return query.apply(this, args) }
  return real
})
// What the start of each turn hands to the run as earlier results, and for whom.
const handed = vi.hoisted(() => [] as { reader: string; tools: string[] }[])
vi.mock('../../ai-employees/canonical/tools/executor/principalMailExposure', async original => {
  const real = await original<typeof import('../../ai-employees/canonical/tools/executor/principalMailExposure')>()
  return { ...real, rememberEarlierMailRead: (...[store, history, reader]: Parameters<typeof real.rememberEarlierMailRead>) => {
    handed.push({ reader, tools: history.filter(row => row.kind === 'tool_result').map(row => row.tool!) })
    real.rememberEarlierMailRead(store, history, reader)
  } }
})
// The check for passwords in a written text asks a model; here there is none.
vi.mock('../../ai-employees/canonical/tools/executor/credentialReference', async original => ({
  ...await original<object>(),
  protectCredentialsInWorkspaceText: async (_ctx: unknown, fields: Record<string, unknown>) => ({ fields, replaced: false }),
}))
vi.mock('../../ai-employees/canonical/round/model', () => ({
  answerIdentity: () => null,
  bindChatModel: async () => ({ modelId: 'written-here', runtimeKey: 'canonical_agent.chat', seesImages: async () => true, ai: {
    chatCompletionWithTools: async (request: NativeToolTurnInput): Promise<NativeToolTurnResult> => {
      await request.beforeSend?.()
      model.requests.push(request.systemPrompt + '\n' + JSON.stringify(request.messages))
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
import { closeDatabase } from '../../config/database'
import { messageRoutes } from '../../routes/chat/messages'
import { threadRoutes } from '../../routes/chat/threads'
import { chatAdmissionService } from '../../services/chat/ChatAdmissionService'
import { chatTurnLifecycleService } from '../../services/chat/ChatTurnLifecycleService'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { policyService } from '../../services/PolicyService'
import { admin, insert, newApp, newTenant, type Person, type Tenant } from './work-fixture'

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
const calls = (name: string, args: object) => ({ stopReason: 'tool_calls', toolCalls: [{ id: `call-${randomUUID()}`, name, arguments: args }] })

let startedAt = 0

/** The person writes into the chat and its turn runs as the worker runs it. */
async function ask(thread: string, text: string, rounds: Rounds, who: Person = alpha) {
  await http.call(who, 'POST', `/api/chat/threads/${thread}/messages`, { content: text }, 201)
  const { rows: [turn] } = await admin.query(`SELECT * FROM chat_turn WHERE thread_id = $1 AND status = 'queued'`, [thread])
  model.rounds = rounds()
  startedAt = sent.n
  return as(who, () => runCanonicalTurn({ tenantId: who.tenantId, agentId: turn.agent_id, requestedByUserId: who.userId, source: 'manual', sourceType: 'chat',
    sourceEntityId: thread, chatThreadId: thread, chatSourceMessageId: turn.user_message_id, chatTurnId: turn.id, agentSessionId: turn.agent_session_id } as never))
}

/** The mails the audit names as the origin of what one tool wrote. */
const origins = async (tool: string) => (await admin.query(`SELECT patch->'principal_mail_provenance' AS origin FROM audit_revisions
  WHERE tenant_id = $1 AND patch->'principal_mail_provenance'->>'tool_name' = $2`, [alpha.tenantId, tool])).rows.map(row => row.origin)

/** One mail of the owner, as a mailbox stores it. */
async function ownerMail() {
  const account = randomUUID(), mailThread = randomUUID(), mail = randomUUID(), own = [alpha.tenantId, alpha.userId]
  // The mailbox triggers ask for the tenant of the writing transaction.
  const client = await admin.connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [alpha.tenantId])
    await client.query(`INSERT INTO integration_account(id,tenant_id,user_id,provider,provider_account_id,account_label,status)
      VALUES ($1,$2,$3,'imap',$4,'Box','active')`, [account, ...own, account])
    await client.query(`INSERT INTO email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject_norm,subject_canonical,message_count,first_message_at,last_message_at,outbound_ratio)
      VALUES ($1,$2,$3,'imap',$4,$5,'bank','Bank',1,now(),now(),0)`, [mailThread, ...own, account, mailThread])
    await client.query(`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,thread_id,subject,subject_raw,from_email_norm,body_clean_text,sent_at,received_at,direction)
      VALUES ($1,$2,$3,'imap',$4,$5,$6,'Bank','Bank','bank@example.invalid','Kontostand 4711',now(),now(),'inbound')`, [mail, ...own, account, mail, mailThread])
    await client.query('COMMIT')
  } finally {
    client.release()
  }
  await insert('object_ref', { tenant_id: alpha.tenantId, object_type: 'email_message', object_id: mail, source_hash: mail })
  return mail
}

it('names the mail of an earlier turn as the origin of what a later turn writes', async () => {
  const mail = await ownerMail()
  const { id: thread } = await http.call<{ id: string }>(alpha, 'POST', '/api/chat/threads', { title: 'Mail' }, 201)

  await ask(thread, 'Was schreibt die Bank?', function* () {
    yield calls('workspace_read', { reads: [{ domain: 'email', read_mode: 'detail', answer_contract: 'fact', record_ref: 'email_message:' + mail }] })
    yield { content: 'Der Kontostand ist 4711.' }
  })
  // Counted from the start of the run to its first request to the model.
  let before = -1
  await ask(thread, 'Leg daraus eine Aufgabe an.', function* () {
    before = sent.n - startedAt
    yield calls('execute', { operation: 'task_create', arguments: { title: 'Kontostand prüfen', description: 'Kontostand 4711' } })
    yield { content: 'Angelegt.' }
  })
  console.info('statements of the later turn before its first model request', before)

  const { rows: [step] } = await admin.query(`SELECT result_status, result_json->>'tool_result' AS result FROM agent_session_step
    WHERE tenant_id = $1 AND tool_key = 'task_create'`, [alpha.tenantId])
  expect(step?.result_status, String(step?.result).slice(0, 600)).toBe('success')
  const named = await origins('task_create')
  expect(named.length).toBeGreaterThan(0)
  expect(named[0]).toMatchObject({ kind: 'principal_mail', principal_user_id: alpha.userId,
    source_mail_refs: expect.arrayContaining([expect.objectContaining({ entity_id: mail })]) })
})

it('hands a run only the results its own person read: nobody else starts a turn in the chat', async () => {
  const mail = await ownerMail()
  const { id: thread } = await http.call<{ id: string }>(alpha, 'POST', '/api/chat/threads', { title: 'Mail' }, 201)
  await ask(thread, 'Was schreibt die Bank?', function* () {
    yield calls('workspace_read', { reads: [{ domain: 'email', read_mode: 'detail', answer_contract: 'fact', record_ref: 'email_message:' + mail }] })
    yield { content: 'Der Kontostand ist 4711.' }
  })
  await http.call(alpha, 'PUT', `/api/chat/threads/${thread}/sharing`, { visibility: 'tenant' }, 200)

  // In a shared chat no turn starts, neither another member's nor the owner's: nothing is handed to anybody.
  handed.length = 0
  const nothing = function* () { yield { content: 'Gern.' } }
  await expect(ask(thread, 'Worum ging es?', nothing, alpha.member)).rejects.toThrow('CHAT_START_SOURCE_UNAVAILABLE')
  await expect(ask(thread, 'Danke.', nothing)).rejects.toThrow('CHAT_START_SOURCE_UNAVAILABLE')
  expect(handed).toEqual([])

  // Private again: the owner's start holds her own read and nothing of the turn the member asked for.
  await admin.query(`UPDATE chat_turn SET status = 'failed', completed_at = now() WHERE thread_id = $1 AND status IN ('queued', 'running')`, [thread])
  await http.call(alpha, 'PUT', `/api/chat/threads/${thread}/sharing`, { visibility: 'private' }, 200)
  await ask(thread, 'Und jetzt?', nothing)
  expect(handed).toEqual([{ reader: alpha.userId, tools: ['workspace_read'] }])
})
