// Load a contract, then run the action. The start, the lease, the broker, the stored steps and every executor are
// real. Only the model is a script, and the answer is not delivered.
import { randomBytes, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

type Call = { id: string; name: string; arguments: Record<string, unknown> }
type Round = { content: string; toolCalls: Call[] }
const turn = vi.hoisted(() => {
  // Read once while the modules load.
  process.env.SARA_RUNTIME_ENVIRONMENT ??= 'dev'
  // A long turn renews its lease, as on Demo.
  process.env.AGENT_RUNTIME_DURABILITY_ENABLED = '1'
  // Fields of a board can be defined.
  process.env.SARA_BOARD_ENTITY_SCHEMA_MODE = 'schema'
  // The broker with its sessions and the workflows with several sources, released as on Demo.
  for (const name of ['TOOL_BROKER_ENABLED', 'TOOL_BROKER_CONNECTOR_READS_ENABLED', 'TOOL_BROKER_SESSIONS_ENABLED', 'CHAT_TOOL_INTENT_RESOLVER_ENABLED',
    'CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED', 'WORKPLANNER_RESEARCH_ENABLED', 'CASE_RESEARCH_ENABLED', 'EVIDENCE_DOSSIER_ENABLED']) process.env[name] = '1'
  return { input: '', rounds: undefined as unknown as Iterator<unknown> | AsyncIterator<unknown>, messages: [] as ChatMessage[], offered: [] as string[], authorized: [] as string[], whileCredentialsAreRead: undefined as undefined | (() => Promise<void>), credentials: [] as object[] }
})
// Is there a credential in the text of a write? A model answers that. Here there is none.
vi.mock('../../../services/chat/chatSemanticMessages', async original => ({ ...await original<object>(),
  resolveChatUtilityDispatch: async () => ({ utilityProfile: {}, fallbackModel: null, runtimeContext: { metadata: {} }, gateway: { generate: async () => { await turn.whileCredentialsAreRead?.(); return { stop_reason: 'final', final_message: {}, final_text: JSON.stringify({ findings: turn.credentials }) } } } }) }))
// No file storage stands behind this database. It takes every file and keeps none.
vi.mock('../../../lib/auth', async original => ({ ...await original<object>(), getSupabaseServiceClient: () => ({ storage: {
  listBuckets: async () => ({ data: [], error: null }), createBucket: async () => ({ data: {}, error: null }), updateBucket: async () => ({ data: {}, error: null }),
  from: () => new Proxy({}, { get: () => async () => ({ data: {}, error: null }) }) } }) }))
vi.mock('../round/model', () => ({ bindChatModel: async () => ({ modelId: 'script' }), answerIdentity: () => undefined }))
vi.mock('../round/dispatch', () => ({ createDispatch: (start: {
  key: { tenantId: string; actorId: string; turnId: string }; userText: string
  wireTools: { name: string }[]; authorizedTools: { name: string }[]
}, active: { runId: string }) => {
  turn.messages = []
  turn.input = start.userText
  turn.offered = start.wireTools.map(tool => tool.name)
  turn.authorized = start.authorizedTools.map(tool => tool.name)
  return { quotes: createKnowledgeQuotes({ ...start.key, runId: active.runId }), messages: turn.messages, saveMemory: async () => {}, keepRequest: () => {}, dropRequest: async () => {}, thinkingText: async () => null, linesStored: async () => {},
    ask: async (_verify: unknown, beforeSend: () => Promise<void>) => {
      await beforeSend()
      return { ...(await turn.rounds.next()).value as Round, servedRuntime: { provider: 'script', model: 'script', promptVersion: 'script' } }
    } }
} }))
vi.mock('../session', async original => {
  const session = await original<typeof import('../session')>()
  return { ...session, openChatRun: async (input: Parameters<typeof session.openChatRun>[0]) => ({ ...await session.openChatRun(input),
    complete: async (text: string, options: { beforeCommit?: () => Promise<void> }) => {
      await options.beforeCommit?.()
      return { status: 'completed', text }
    } }) }
})

import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import { fromCanonicalAgentMessages } from '../../../ai-runtime/messages/messageConversion'
import { asRecord, openAIStyleMessages } from '../../../ai-runtime/adapters/shared'
import { projectChatToolResultsForProvider } from '../runtime/chatWireCuts'
import { closeDatabase, getDatabase } from '../../../config/database-runtime'
import { listAtomicContextProfileContracts } from '../../../services/atomic-units/AtomicContextProfileContract'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID, CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION } from '../../../services/chat/ChatAtomicUnitMaterializationContract'
import { WIKI_ITEM_ACTION_CONSUMER_ID, WIKI_ITEM_ACTION_PROFILE_ID, WIKI_ITEM_ACTION_SOURCE_CLASS } from '../../../services/semantic-memory/wiki/ObjectWikiItemActionContracts'
import { OBJECT_WIKI_EDIT_CAPABILITY_ID, OBJECT_WIKI_EDIT_CAPABILITY_VERSION } from '../../../services/semantic-memory/wiki/ObjectWikiProjectionContracts'
import { createKnowledgeQuotes } from '../runtime/knowledgeQuotes'
import { AIModelGateway } from '../../../ai-runtime/gateway/AIModelGateway'
import { resolveChatRunHat } from '../../../services/hat-context'
import { runCanonicalTurn } from '../runtime/coordinator'
import { metadataMap } from '../tools/metadata'
import { CHAT_DATA_CHANGE_ONLY_NATIVE_TOOL_NAMES } from '../tools/schemas'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 2 }) }) }) : null
const exec = (query: ReturnType<typeof sql>) => query.execute(admin!)
const [tenantId, userId, agentId, colleagueId] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string]
const inTenant = <T>(work: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, work)

type Turn = { threadId: string; sessionId: string; messageId: string; turnId: string; runId?: string }
/** A queued turn, as the worker receives it. A finished one also gets the run that wrote its entry. */
async function openTurn(content: string, finished = false, before?: Turn): Promise<Turn> {
  const [messageId, turnId, runId] = Array.from({ length: 3 }, () => randomUUID()) as [string, string, string]
  const { threadId, sessionId } = before ?? { threadId: randomUUID(), sessionId: randomUUID() }
  // The answer of the turn before was given. The scripted delivery left its run open.
  if (before) {
    await exec(sql`UPDATE agent_session_run SET finished_at=clock_timestamp(), lease_owner=NULL, lease_expires_at=NULL WHERE session_id=${sessionId}::uuid AND finished_at IS NULL`)
    await exec(sql`UPDATE agent_session SET active_run_id=NULL, status='completed', lock_status='idle', lock_expires_at=NULL WHERE id=${sessionId}::uuid`)
    await exec(sql`UPDATE chat_turn SET status='completed', completed_at=clock_timestamp() WHERE agent_session_id=${sessionId}::uuid AND completed_at IS NULL`)
  }
  if (!before) await exec(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${threadId}::uuid,${tenantId}::uuid,${userId}::uuid,'Loaded action','private')`)
  if (!before) await exec(sql`INSERT INTO agent_session(id,tenant_id,session_type,source_entity_type,source_entity_id,agent_id)
    VALUES (${sessionId}::uuid,${tenantId}::uuid,'chat','chat_thread',${threadId}::uuid,${agentId}::uuid)`)
  await exec(sql`INSERT INTO chat_messages(id,thread_id,role,content,created_at) VALUES (${messageId}::uuid,${threadId}::uuid,'user',${content},clock_timestamp())`)
  await exec(sql`INSERT INTO chat_turn(id,tenant_id,thread_id,user_message_id,requested_by_user_id,agent_id,agent_session_id,status)
    VALUES (${turnId}::uuid,${tenantId}::uuid,${threadId}::uuid,${messageId}::uuid,${userId}::uuid,${agentId}::uuid,${sessionId}::uuid,${finished ? 'running' : 'queued'})`)
  if (!finished) return { threadId, sessionId, messageId, turnId }
  await exec(sql`INSERT INTO agent_session_run(id,session_id,tenant_id,run_type,chat_turn_id) VALUES (${runId}::uuid,${sessionId}::uuid,${tenantId}::uuid,'chat',${turnId}::uuid)`)
  await exec(sql`UPDATE chat_turn SET active_run_id=${runId}::uuid WHERE id=${turnId}::uuid`)
  return { threadId, sessionId, messageId, turnId, runId }
}

const call = (name: string, args: Record<string, unknown> = {}): Call => ({ id: 'call_' + randomUUID(), name, arguments: args })
const load = (...names: string[]) => call('get_my_capabilities', { tool_names: names, include_schemas: true })
const execute = (operation: string, args: Record<string, unknown> = {}) => call('execute', { operation, arguments: args })
const round = (...toolCalls: Call[]): Round => ({ content: '', toolCalls })
const answer: Round = { content: 'Erledigt.', toolCalls: [] }

type Step = { tool: string; status: string; code: string | null; result: string }
/** Runs one turn and returns its stored steps in order. */
async function run(content: string, rounds: () => Iterator<Round> | AsyncIterator<Round>, before?: Turn, hat?: string | null, bound?: Turn) {
  const at = bound ?? await openTurn(content, false, before)
  if (hat) await exec(sql`UPDATE chat_threads SET hat_id=${hat}::uuid WHERE id=${at.threadId}::uuid`)
  // As the entry of the runtime does it for every chat.
  const hatId = hat === undefined ? undefined : (await inTenant(() => resolveChatRunHat(getDatabase(), tenantId, at.threadId))).hatId
  turn.rounds = rounds()
  const result = await inTenant(() => runCanonicalTurn({ tenantId, agentId, requestedByUserId: userId, source: 'manual', sourceType: 'chat',
    sourceEntityId: at.threadId, chatThreadId: at.threadId, chatSourceMessageId: at.messageId, chatTurnId: at.turnId,
    agentSessionId: at.sessionId, hatId } as never)) as { status: string }
  // A script that asserts inside the turn ends it. Say what it had been shown.
  if (result.status !== 'completed') console.info('[turn ' + result.status + ']', content, '\n', lastResult().slice(0, 4000))
  const { rows } = await sql<Step>`SELECT tool_key tool, result_status status, error_json->>'code' code, result_json->>'tool_result' result
    FROM agent_session_step WHERE session_id=${at.sessionId}::uuid AND run_id IN (SELECT id FROM agent_session_run WHERE chat_turn_id=${at.turnId}::uuid) ORDER BY step_index`.execute(admin!)
  return { result, steps: rows, at }
}
const lastResult = () => turn.messages.at(-1)?.content ?? ''
/** Did the last load of this workspace deliver a complete contract, or refuse for good? */
const accepted = async () => (await sql<{ done: boolean }>`SELECT result_status<>'success' OR result_json->>'tool_result' ~ '"accepted_tool_names":\\s*\\["'
    OR result_json->>'tool_result' LIKE '%"operation":"data.change"%' done
  FROM agent_session_step WHERE tenant_id=${tenantId}::uuid AND tool_key='get_my_capabilities' ORDER BY created_at DESC LIMIT 1`.execute(admin!)).rows[0]?.done ?? true

describe.skipIf(!url)('an action whose contract was loaded in this turn', () => {
  beforeAll(async () => {
    // Which statement does the user mean? A model answers that. Here the request names the statement.
    vi.spyOn(AIModelGateway.prototype, 'evaluateNativeIntent').mockImplementation(async input => 'target' in input.questions
      ? { status: 'completed', trace_id: 'script', provider: 'typesafe', model: 'script', answers: { target: { type: 'choice', choice: 'explicitly_named_statement', confidence: 1 } } }
      : { status: 'unavailable', reason: 'disabled', trace_id: 'script' })
    process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 ??= randomBytes(32).toString('base64url')
    await exec(sql`INSERT INTO tenant(id,name) VALUES (${tenantId}::uuid,'Loaded action')`)
    // Every run on Demo is pinned to this surface. Only it offers the evidence research.
    await exec(sql`INSERT INTO tenant_settings(tenant_id,key,value) VALUES (${tenantId}::uuid,'ai_runtime','{"chat_tool_surface":"two_rail"}'::jsonb)`)
    await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${userId}::uuid,'authenticated','authenticated',${userId + '@test.example.com'},'x')`)
    await exec(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${userId}::uuid,${userId}::uuid,${userId + '@test.example.com'},'Owner',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
    await exec(sql`UPDATE user_profiles SET tenant_id=${tenantId}::uuid, is_active=true WHERE user_id=${userId}::uuid`)
    await exec(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${userId}::uuid,'user') ON CONFLICT DO NOTHING`)
    await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${colleagueId}::uuid,'authenticated','authenticated',${colleagueId + '@test.example.com'},'x')`)
    await exec(sql`INSERT INTO agent(id,tenant_id,name,role,agent_key,display_name) VALUES (${agentId}::uuid,${tenantId}::uuid,'loaded-action','communicator',${'own-' + agentId},'SARA')`)
    const evidence = JSON.stringify({ schema: 'sara.toolbroker.rollout-decision-evidence.v1', transition: {
      operator_activation_opt_in: true, operator_activation_allowed: true, operator_activation_scorecard_required: false,
      target_scorecard_required: false, legal_transition: true, operator_activation_target_stage: 'default' } })
    for (const [capability, version] of [['workspace.read', '2.0.0'], [CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID, CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION],
      ...listAtomicContextProfileContracts().map(profile => [profile.rolloutCapabilityId, profile.rolloutCapabilityVersion]),
      [OBJECT_WIKI_EDIT_CAPABILITY_ID, OBJECT_WIKI_EDIT_CAPABILITY_VERSION],
      // The reads of an ordinary workspace, with the versions released on Demo.
      ['workspace.read', '2.0.0'], ...['sara.task.retrieval', 'sara.note.retrieval', 'sara.document.retrieval', 'semantics.context.read', 'atomic-context.read',
        'atomic-units.canonical-agent-context', 'atomic-units.wiki-projection'].map(id => [id, '1.0.0'])])
      await exec(sql`INSERT INTO tool_broker_capability_rollout_decision(tenant_id,capability_id,capability_version,idempotency_key,to_stage,decision,reason,evidence_json,decision_hash)
        VALUES (${tenantId}::uuid,${capability},${version},${randomUUID()},'default','applied','Loaded action fixture',${evidence}::jsonb,${randomBytes(32).toString('hex')})`)
    // Correcting and withdrawing need their own release per kind of subject and label, as every live workspace has.
    for (const family of ['user', 'tenant', 'chat_thread']) for (const label of ['user.communication_preference', 'user.weekly_priority', 'chat.stable_constraint', 'chat.source_fact'])
      await exec(sql`INSERT INTO atomic_unit_au7_governance_decision(tenant_id,consumer_id,object_family,profile_id,label_key,source_class,
          capability_id,capability_version,stage,enabled,decision_revision,evidence_hash,allowed_operations,decided_by)
        VALUES (${tenantId}::uuid,${WIKI_ITEM_ACTION_CONSUMER_ID},${family},${WIKI_ITEM_ACTION_PROFILE_ID},${label},${WIKI_ITEM_ACTION_SOURCE_CLASS},
          ${OBJECT_WIKI_EDIT_CAPABILITY_ID},${OBJECT_WIKI_EDIT_CAPABILITY_VERSION},'default',true,'loaded-action-v1',${randomBytes(32).toString('hex')},ARRAY['governed_update']::text[],'operator')`)
    // Every workspace gets its default policy when it is created. Without one the core refuses each write of an agent.
    const { PolicyService } = await import('../../../services/PolicyService')
    await inTenant(() => new PolicyService().ensureDefaultPolicy(tenantId))
  })
  afterAll(async () => { vi.restoreAllMocks(); await admin?.destroy(); await closeDatabase() })

  async function remembered(statement: string) {
    const at = await openTurn(statement, true)
    const { KnowledgeRememberService } = await import('../../../services/atomic-units/KnowledgeRememberService')
    const stored = await inTenant(async () => new KnowledgeRememberService(getDatabase()).remember({ tenantId, userId, threadId: at.threadId,
      turnId: at.turnId, runId: at.runId, sourceMessageId: at.messageId,
      proposal: { assertionId: 'statement', category: 'source_fact', labelKey: 'chat.source_fact', summary: statement,
        sourceQuote: statement, sourceStart: 0, sourceEnd: statement.length },
      classifierRuntime: { provider: 'deterministic-fixture', model: 'fixture', promptVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION } } as never)) as { unitId: string }
    expect(stored.unitId, JSON.stringify(stored)).toEqual(expect.any(String))
    return stored.unitId
  }
  const isActive = async (unitId: string) => (await sql<{ active: boolean }>`SELECT EXISTS (SELECT 1 FROM atomic_unit_head
    WHERE tenant_id=${tenantId}::uuid AND current_unit_id=${unitId}::uuid AND exposure_state='active') active`.execute(admin!)).rows[0]!.active
  const forget = (unitId: string) => execute('knowledge_retract', { action: 'retract', unit_id: 'atomic_unit:' + unitId, user_quote: 'Vergiss das mit Zorbulon wieder.' })

  it('opens the actual chat contracts through the broker with owner rights and exact paths', async () => {
    const older = await openTurn('Stored question', true)
    const id = randomUUID()
    await exec(sql`INSERT INTO chat_messages(id,thread_id,role,content,created_at,chat_turn_id,agent_session_run_id)
      VALUES (${id}::uuid,${older.threadId}::uuid,'assistant','BOUNDORIGINAL',clock_timestamp(),${older.turnId}::uuid,${older.runId}::uuid)`)
    await exec(sql`UPDATE agent_session_run SET run_type='manual', finished_at=clock_timestamp() WHERE id=${older.runId}::uuid`)
    await exec(sql`UPDATE chat_turn SET status='completed', final_message_id=${id}::uuid, active_run_id=NULL,
      completed_at=clock_timestamp() WHERE id=${older.turnId}::uuid`)
    // The normal update trigger stamps NOW(). Set the synthetic record exactly on the DST window boundary.
    await admin!.transaction().execute(async tx => {
      await sql`SET LOCAL session_replication_role=replica`.execute(tx)
      await sql`UPDATE chat_threads SET title='November fixture', updated_at='2026-03-29T00:00:00+01:00'
        WHERE id=${older.threadId}::uuid`.execute(tx)
    })
    const { chatRunSummary } = await import('../../../services/read-adapters/chatRunSummary')
    const binding = { tenantId, userId, threadId: older.threadId, messageId: id }
    const measurement = (change: Partial<Parameters<typeof chatRunSummary>[1]> = {}) =>
      inTenant(() => chatRunSummary(getDatabase(), { ...binding, ...change }))
    expect(await measurement()).toMatchObject({ record: { server_ms: expect.any(Number), browser_first_text_ms: null } })
    for (const change of [{ userId: colleagueId }, { tenantId: randomUUID() }, { threadId: randomUUID() },
      { messageId: older.messageId }, { messageId: randomUUID() }]) expect(await measurement(change)).toBeNull()
    const date_range = { from: '2026-03-29T00:00:00+01:00', to: '2026-03-30T00:00:00+02:00' }
    const group = (...reads: Record<string, unknown>[]) => round(call('workspace_read', {
      reads: reads.map(read => ({ domain: 'chat', ...read })),
    }))
    // The durable wrapper must retain source identifiers. DeepSeek receives a separate
    // protocol call ID and the converted tool content, exactly as in the main chat path.
    const lastChatRead = () => {
      const converted = fromCanonicalAgentMessages(turn.messages.slice(-2).map(projectChatToolResultsForProvider),
        { toolReplayMode: 'strict_text_fallback' })
      const wire = asRecord(openAIStyleMessages(converted.value, { includeDeepSeekReasoning: true }).at(-1))
      if (wire.role !== 'tool' || typeof wire.tool_call_id !== 'string' || typeof wire.content !== 'string')
        throw new Error('Missing native chat tool result')
      return wire.content
    }
    const sent: string[] = []
    const { result, steps } = await run('Check the past conversation and its measurements.', function* () {
      for (const window of [{}, { date_range }]) {
        yield group(...['fact','list','verify'].map(answer_contract => ({ read_mode: 'thread_recency', answer_contract, ...window })))
        sent.push(lastChatRead())
      }
      const path = /Chat [0-9:. -]+ Vienna/.exec(sent[1]!)?.[0]
      if (!path) throw new Error('Missing conversation path: ' + sent[1])
      yield group(...['research','fact','aggregate'].map(answer_contract => ({ read_mode: 'transcript', answer_contract, record_ref: path })))
      sent.push(lastChatRead())
      const target = /SARA · record_ref .(Chat [0-9:. /-]+ Vienna)/.exec(sent[2]!)?.[1]
      if (!target) throw new Error('Missing exact message path: ' + sent[2])
      yield group({ read_mode: 'run_summary', answer_contract: 'fact', record_ref: target })
      sent.push(lastChatRead())
      yield answer
    })
    expect(result, JSON.stringify({ steps: steps.map(step => [step.tool, step.status, step.code]), sent })).toMatchObject({ status: 'completed' })
    expect(steps.every(step => step.status === 'success')).toBe(true)
    for (const text of sent.slice(0, 2)) {
      expect(text).toContain('November fixture')
      for (const contract of ['fact','list','verify']) expect(text).toContain('thread_recency · ' + contract)
    }
    expect(sent[1]).toContain('UTC+01:00')
    expect(sent[1]).toContain('UTC+02:00')
    expect(sent[2]).toContain('BOUNDORIGINAL')
    expect(sent[2]).toContain('2 visible messages')
    expect(sent[3]).toContain('Server from turn creation to completion')
    expect(sent[3]).not.toMatch(/BOUNDORIGINAL|Stored question/)
    const followup = { threadId: older.threadId, sessionId: older.sessionId, messageId: randomUUID(), turnId: randomUUID() }
    const content = 'How long did that take?'
    await exec(sql`INSERT INTO chat_messages(id,thread_id,role,content,created_at,message_params)
      VALUES (${followup.messageId}::uuid,${older.threadId}::uuid,'user',${content},clock_timestamp(),
        jsonb_build_object('selected_answer_id',${id}::text))`)
    await exec(sql`INSERT INTO chat_turn(id,tenant_id,thread_id,user_message_id,requested_by_user_id,agent_id,agent_session_id,status)
      VALUES (${followup.turnId}::uuid,${tenantId}::uuid,${older.threadId}::uuid,${followup.messageId}::uuid,
        ${userId}::uuid,${agentId}::uuid,${older.sessionId}::uuid,'queued')`)
    const selected = await run(content, function* () {
      yield group({ read_mode: 'run_summary', answer_contract: 'fact', record_ref: 'selected answer' })
      sent.push(lastChatRead())
      yield answer
    }, undefined, undefined, followup)
    expect(selected.result).toMatchObject({ status: 'completed' })
    expect(turn.input.match(/BOUNDORIGINAL/g)).toHaveLength(1)
    expect(sent[4]).toContain('Server from turn creation to completion')
    expect(sent[4]).not.toMatch(/BOUNDORIGINAL|Stored question/)
    await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage)
      VALUES (${tenantId}::uuid,'chat_message',${older.messageId}::uuid,${randomBytes(32).toString('hex')},true)
      ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=true`)
    expect(await measurement()).toBeNull()
    expect(sent.join('')).not.toMatch(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i)
  })

  it('forgets an entry: load knowledge_retract, then execute it', async () => {
    const unitId = await remembered('Der Testplanet Zorbulon hat drei Monde.')
    const { result, steps } = await run('Vergiss das mit Zorbulon wieder.', function* () {
      yield round(load('knowledge_retract'))
      yield round(forget(unitId))
      yield answer
    })
    expect(steps.map(step => [step.tool, step.status, step.code]), JSON.stringify(steps).slice(0, 2000)).toEqual([
      ['get_my_capabilities', 'success', null], ['knowledge_retract', 'success', null]])
    expect(result).toMatchObject({ status: 'completed' })
    expect(await isActive(unitId)).toBe(false)
  })

  it('runs an authorized action once without a separate contract request and refuses a withheld action', async () => {
    const unitId = await remembered('Der Testplanet Zorbulon ist gruen.')
    const { steps } = await run('Vergiss das mit Zorbulon wieder.', function* () {
      yield round(forget(unitId))
      yield round(execute('memory_commit'))
      yield answer
    })
    expect(steps.map(step => [step.tool, step.status, step.code])).toEqual([
      ['knowledge_retract', 'success', null], ['memory_commit', 'error', 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED']])
    expect(await isActive(unitId)).toBe(false)
  })

  it('creates and changes a company through data.change, and nothing it has not read', async () => {
    await exec(sql`INSERT INTO hats(id,tenant_id,name,is_default) VALUES (${randomUUID()}::uuid,${tenantId}::uuid,'TEST Bereich',true)`)
    await exec(sql`UPDATE agent SET agent_key='sara_chief_of_staff' WHERE id=${agentId}::uuid`)
    const foreignTenant = randomUUID(), foreign = randomUUID(), unread = randomUUID()
    await exec(sql`INSERT INTO tenant(id,name) VALUES (${foreignTenant}::uuid,'TEST Fremder Mandant')`)
    await exec(sql`INSERT INTO company(id,tenant_id,name) VALUES (${foreign}::uuid,${foreignTenant}::uuid,'TEST Fremdfirma'),(${unread}::uuid,${tenantId}::uuid,'TEST Ungelesen')`)
    const change = (fields: object, reference?: string) => execute('data.change', { entity: 'company', ...(reference ? { reference } : {}), fields })
    const { result, steps } = await run('Leg die Firma TEST Birnenhof an und trag die Branche Obst ein.', function* () {
      yield round(load('data.change'))
      yield round(change({ industry: 'Obst' }, 'company:' + unread))
      yield round(change({ industry: 'Obst' }, 'company:' + foreign))
      yield round(change({ industry: 'Obst' }, 'TEST Fremdfirma'))
      yield round(change({ name: 'TEST Birnenhof' }))
      yield round(call('workspace_read', { domain: 'company', read_mode: 'list', answer_contract: 'list', count: 25 }))
      // The number SARA sees in the heading of the company she has just read.
      const shown = /\[\d+\](?=[^\n]*TEST Birnenhof)/.exec(lastResult())?.[0]
      expect(shown, lastResult().slice(0, 1500)).toBeDefined()
      yield round(change({ industry: 'Obst' }, shown))
      yield round(change({ size: 'klein', unbekannt: 1 }, 'TEST Birnenhof'))
      yield answer
    })
    const codes = steps.map(step => [step.tool, step.status, step.code])
    expect(codes, JSON.stringify(steps.map(step => step.result.slice(0, 400)))).toEqual([
      ['get_my_capabilities', 'success', null],
      ...Array(3).fill(['execute', 'error', 'DATA_CHANGE_READ_REQUIRED']),
      ['company_create', 'success', null], ['workspace_read', 'success', null], ['company_update', 'success', null],
      ['execute', 'error', 'DATA_CHANGE_FIELD_NOT_ALLOWED']])
    // SARA is told that nothing happened and what to do.
    for (const step of steps.slice(1, 4)) expect(step.result).toContain(
      'Nothing was changed because the entry is missing or ambiguous, read it again and copy its unique sign into reference.')
    expect(result).toMatchObject({ status: 'completed' })
    const { rows } = await sql`SELECT name, industry FROM company WHERE id IN (${foreign}::uuid,${unread}::uuid) OR name='TEST Birnenhof' ORDER BY name`.execute(admin!)
    expect(rows).toEqual([{ name: 'TEST Birnenhof', industry: 'Obst' }, { name: 'TEST Fremdfirma', industry: null }, { name: 'TEST Ungelesen', industry: null }])
  })

  it('creates a task in the area of the chat, else in the default area, and names the conversation it came from', async () => {
    const own = randomUUID()
    await exec(sql`INSERT INTO hats(id,tenant_id,name,is_default) VALUES (${own}::uuid,${tenantId}::uuid,'TEST Garten',false)`)
    const standard = (await sql<{ id: string }>`SELECT id FROM hats WHERE tenant_id=${tenantId}::uuid AND is_default`.execute(admin!)).rows[0]!.id
    const seen: unknown[] = [], expected: unknown[] = []
    for (const [title, hat] of [['Schlehen pflücken', own], ['Schlehen waschen', null]] as const) {
      const { steps, at } = await run(`Leg die Aufgabe ${title} an.`, function* () {
        yield round(load('task_create'))
        yield round(execute('task_create', { title }))
        yield answer
      }, undefined, hat)
      expect(steps.map(step => [step.tool, step.status, step.code]), JSON.stringify(steps.map(step => step.result.slice(0, 400)))).toEqual([
        ['get_my_capabilities', 'success', null], ['task_create', 'success', null]])
      seen.push(...(await sql`SELECT hat_id, origin_kind, origin_ref FROM task WHERE tenant_id=${tenantId}::uuid AND title=${title}`.execute(admin!)).rows)
      expected.push({ hat_id: hat ?? standard, origin_kind: 'conversation', origin_ref: at.threadId })
    }
    expect(seen).toEqual(expected)
  })

  it('names in a document what could not be read for it', async () => {
    const missing = randomUUID()
    const { steps } = await run('Schreib mir ein Dokument über das Obst.', function* () {
      yield round(load('artifact_create'))
      yield round(call('workspace_read', { domain: 'company', read_mode: 'detail', answer_contract: 'fact', record_ref: 'company:' + missing }))
      yield round(execute('artifact_create', { type: 'diagram', title: 'TEST Obst', mermaid: 'graph TD; A[Baum]-->B[Obst]' }))
      yield answer
    })
    const made = steps.at(-1)!
    console.info('[document]', JSON.stringify(steps.map(step => [step.tool, step.status, step.code, step.result.slice(0, 900)])))
    expect([made.tool, made.status]).toEqual(['artifact_create', 'success'])
    const receipt = JSON.parse(made.result)
    expect(receipt.read_gaps).toEqual([{ source_scope: expect.objectContaining({ record_ref: 'company:' + missing }), reason: expect.any(String) }])
    expect(receipt.instruction).toContain('naming the actual affected source')
  })

  it('changes the title of a task by the number in its heading, without a version', async () => {
    const taskId = randomUUID()
    await exec(sql`INSERT INTO task(id,tenant_id,hat_id,title,status,created_by_user_profile_id)
      SELECT ${taskId}::uuid,${tenantId}::uuid,id,'Aufgabe Quitte','todo',${userId}::uuid FROM hats WHERE tenant_id=${tenantId}::uuid LIMIT 1`)
    const { result, steps } = await run('Ändere den Titel der Aufgabe Aufgabe Quitte in Aufgabe Holunder.', function* () {
      yield round(load('data.change'))
      yield round(call('workspace_read', { domain: 'task', read_mode: 'open_enumeration', answer_contract: 'list', task_filters: { query: 'Quitte' } }))
      const shown = /\[\d+\](?=[^\n]*Aufgabe Quitte)/.exec(lastResult())?.[0]
      expect(shown, lastResult().slice(0, 1500)).toBeDefined()
      yield round(execute('data.change', { entity: 'task', reference: shown, fields: { title: 'Aufgabe Holunder' } }))
      yield answer
    })
    expect(steps.map(step => [step.tool, step.status, step.code]), JSON.stringify(steps.map(step => step.result.slice(0, 400)))).toEqual([
      ['get_my_capabilities', 'success', null], ['workspace_read', 'success', null], ['task_update', 'success', null]])
    expect(result).toMatchObject({ status: 'completed' })
    expect((await sql`SELECT title FROM task WHERE id=${taskId}::uuid`.execute(admin!)).rows).toEqual([{ title: 'Aufgabe Holunder' }])
  })

  it('answers after it deleted a record it had read, without another round, and still stops when somebody else deleted one', async () => {
    const own = randomUUID(), foreign = randomUUID()
    for (const [id, title] of [[own, 'Aufgabe Zierquitte'], [foreign, 'Aufgabe Zwetschge']]) await exec(sql`INSERT INTO task(id,tenant_id,hat_id,title,status,created_by_user_profile_id)
      SELECT ${id}::uuid,${tenantId}::uuid,id,${title},'todo',${userId}::uuid FROM hats WHERE tenant_id=${tenantId}::uuid LIMIT 1`)
    const read = (query: string) => call('workspace_read', { domain: 'task', read_mode: 'open_enumeration', answer_contract: 'list', task_filters: { query } })
    const sign = (title: string) => new RegExp('\\[\\d+\\](?=[^\\n]*' + title + ')').exec(lastResult())?.[0] ?? 'not shown'
    const deletes = await run('Lösch die Aufgabe Zierquitte.', function* () {
      yield round(load('task_delete'))
      yield round(read('Zierquitte'))
      const shown = sign('Aufgabe Zierquitte')
      yield round(execute('task_delete', { task_id: shown }))
      yield { content: 'Aufgabe Zierquitte ' + shown + ' liegt im Papierkorb.', toolCalls: [] }
    })
    expect(deletes.steps.map(step => [step.tool, step.status, step.code]), JSON.stringify(deletes.steps.map(step => step.result.slice(0, 400)))).toEqual([
      ['get_my_capabilities', 'success', null], ['workspace_read', 'success', null], ['task_delete', 'success', null]])
    expect(deletes.result).toMatchObject({ status: 'completed' })
    const stopped = await run('Was steht in Aufgabe Zwetschge?', async function* () {
      yield round(read('Zwetschge'))
      const shown = sign('Aufgabe Zwetschge')
      await exec(sql`UPDATE object_ref SET deleted_at=clock_timestamp() WHERE tenant_id=${tenantId}::uuid AND object_type='task' AND object_id=${foreign}::uuid`)
      await exec(sql`UPDATE task SET deleted_at=clock_timestamp(), updated_at=clock_timestamp() WHERE id=${foreign}::uuid`)
      yield { content: 'Aufgabe Zwetschge ' + shown + ' ist offen.', toolCalls: [] }
    })
    expect(stopped.result.status).not.toBe('completed')
  })

  it('changes the state of a task by its number, and refuses it when somebody changed the task after the read', async () => {
    const taskId = randomUUID(), other = randomUUID()
    for (const [id, title] of [[taskId, 'Aufgabe Hagebutte'], [other, 'Aufgabe Mispel']]) await exec(sql`INSERT INTO task(id,tenant_id,hat_id,title,status,created_by_user_profile_id)
      SELECT ${id}::uuid,${tenantId}::uuid,id,${title},'todo',${userId}::uuid FROM hats WHERE tenant_id=${tenantId}::uuid LIMIT 1`)
    const read = (query: string) => call('workspace_read', { domain: 'task', read_mode: 'open_enumeration', answer_contract: 'list', task_filters: { query } })
    const number = (title: string) => new RegExp('\\[(\\d+)\\](?=[^\\n]*' + title + ')').exec(lastResult())?.[1] ?? 'not shown'
    const move = (id: string, status: string) => execute('task_status_move', { task_ids: [id], status })
    const { result, steps } = await run('Setz die Aufgabe Aufgabe Hagebutte auf in Arbeit.', async function* () {
      yield round(load('task_status_move', 'data.change'))
      // An identity this turn never showed.
      yield round(move(other, 'in_progress'))
      yield round(read('Hagebutte'))
      const shown = number('Aufgabe Hagebutte')
      yield round(move(shown, 'in_progress'))
      // Her own change counts as seen.
      yield round(move(`[${shown}]`, 'todo'))
      yield round(execute('data.change', { entity: 'task', reference: `[${shown}]`, fields: { title: 'Aufgabe Hagebuttentee', status: 'review' } }))
      yield round(read('Hagebuttentee'))
      await exec(sql`UPDATE task SET description='Von jemand anderem', updated_at=clock_timestamp() + interval '1 second' WHERE id=${taskId}::uuid`)
      yield round(move(shown, 'done'))
      yield round(move(shown, 'done'))
      yield round(read('Hagebuttentee'))
      yield round(move(shown, 'done'))
      yield answer
    })
    const moved = ['task_status_move', 'success', null], seen = ['workspace_read', 'success', null], conflict = ['task_status_move', 'error', 'OCC_ERROR']
    expect(steps.map(step => [step.tool, step.status, step.code]), JSON.stringify(steps.map(step => step.result.slice(0, 400)))).toEqual([
      ['get_my_capabilities', 'success', null], conflict, seen, moved, moved, ['task_update', 'success', null], moved,
      seen, conflict, conflict, seen, moved])
    expect(result).toMatchObject({ status: 'completed' })
    expect((await sql`SELECT title, status, description FROM task WHERE id IN (${taskId}::uuid,${other}::uuid) ORDER BY title`.execute(admin!)).rows).toEqual([
      { title: 'Aufgabe Hagebuttentee', status: 'done', description: 'Von jemand anderem' }, { title: 'Aufgabe Mispel', status: 'todo', description: null }])
  })

  it('changes in a later turn what the chat has shown, names both values, and refuses what somebody changed since', async () => {
    const shown = randomUUID(), touched = randomUUID(), closed = randomUUID(), never = randomUUID()
    for (const [id, title] of [[shown, 'Schlehe eins'], [touched, 'Schlehe zwei'], [closed, 'Schlehe drei'], [never, 'Vogelbeere']]) await exec(sql`INSERT INTO task(id,tenant_id,hat_id,title,status,created_by_user_profile_id)
      SELECT ${id}::uuid,${tenantId}::uuid,id,${title},'todo',${userId}::uuid FROM hats WHERE tenant_id=${tenantId}::uuid LIMIT 1`)
    const first = await run('Zeig mir die Aufgaben mit Schlehe.', function* () {
      yield round(call('workspace_read', { domain: 'task', read_mode: 'open_enumeration', answer_contract: 'list', task_filters: { query: 'Schlehe' } }))
      yield answer
    })
    expect(first.steps.map(step => step.status)).toEqual(['success'])
    await exec(sql`UPDATE task SET status='review', updated_at=clock_timestamp() WHERE id=${touched}::uuid`)
    // Closed to AI since. The row of the task does not change by that.
    await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_kind,source_hash,no_ai_usage)
      VALUES (${tenantId}::uuid,'task',${closed}::uuid,'user_created',${'a'.repeat(64)},TRUE)
      ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=TRUE`)
    const move = (id: string) => execute('task_status_move', { task_ids: [id], status: 'done' })
    const { steps } = await run('Setz sie auf erledigt.', function* () {
      yield round(load('task_status_move'))
      for (const id of [shown, touched, touched, closed, never]) yield round(move(id))
      yield answer
    }, first.at)
    expect(steps.slice(1).map(step => [step.tool, step.status, step.code]), JSON.stringify(steps.map(step => step.result.slice(0, 400)))).toEqual([
      ['task_status_move', 'success', null], ...Array(4).fill(['task_status_move', 'error', 'OCC_ERROR'])])
    expect(JSON.parse(steps[1]!.result).changed_fields).toEqual([{ record: 'Schlehe eins', field: 'status', from: 'todo', to: 'done' }])
    expect(steps.slice(2).map(step => step.result)).toEqual([...Array(2).fill(expect.stringContaining('was changed after this chat last showed it')), ...Array(2).fill(expect.stringContaining('This chat has not shown this task'))])
    expect(steps.slice(2).map(step => step.result).join()).not.toContain('Schlehe')
    expect((await sql`SELECT status FROM task WHERE id IN (${shown}::uuid,${touched}::uuid,${closed}::uuid,${never}::uuid) ORDER BY title`.execute(admin!)).rows)
      .toEqual([{ status: 'todo' }, { status: 'done' }, { status: 'review' }, { status: 'todo' }])
  })

  it('changes through data.change what an earlier turn has shown, and refuses what somebody changed since or nobody showed', async () => {
    const [kept, touched, never, closed, gone, hidden] = Array.from({ length: 6 }, () => randomUUID()) as [string, string, string, string, string, string]
    await exec(sql`INSERT INTO company(id,tenant_id,name,industry) VALUES (${kept}::uuid,${tenantId}::uuid,'TEST Mispelhof eins','Obst'),
      (${touched}::uuid,${tenantId}::uuid,'TEST Mispelhof zwei','Obst'),(${never}::uuid,${tenantId}::uuid,'TEST Sanddornhof','Obst'),
      (${closed}::uuid,${tenantId}::uuid,'TEST Mispelhof zu','Obst'),(${gone}::uuid,${tenantId}::uuid,'TEST Mispelhof weg','Obst'),(${hidden}::uuid,${tenantId}::uuid,'TEST Mispelhof privat','Obst')`)
    const first = await run('Zeig mir die Firmen mit Mispelhof.', function* () {
      yield round(...[kept, touched, closed, gone, hidden].map(id => call('workspace_read', { domain: 'company', read_mode: 'detail', answer_contract: 'fact', record_ref: 'company:' + id })))
      yield answer
    })
    expect(first.steps.map(step => step.status), JSON.stringify(first.steps.map(step => step.result.slice(0, 400)))).toEqual(Array(5).fill('success'))
    await exec(sql`UPDATE company SET industry='Gemuese', updated_at=clock_timestamp() WHERE id=${touched}::uuid`)
    // Since then closed to AI, deleted, or private to a colleague. None of them may be changed or named any more.
    await exec(sql`UPDATE company SET deleted_at=clock_timestamp() WHERE id=${gone}::uuid`)
    for (const [id, noAi, scope] of [[closed, true, 'tenant'], [hidden, false, 'private']] as const) await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_kind,source_hash,no_ai_usage,visibility_scope,owner_user_id)
      VALUES (${tenantId}::uuid,'company',${id}::uuid,'user_created',${'b'.repeat(64)},${noAi},${scope},${colleagueId}::uuid)
      ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=EXCLUDED.no_ai_usage, visibility_scope=EXCLUDED.visibility_scope, owner_user_id=EXCLUDED.owner_user_id`)
    const change = (id: string) => execute('data.change', { entity: 'company', reference: 'company:' + id, fields: { industry: 'Saft' } })
    // A filled name is replaced only when the user asks for it in this message, and the change quotes the request.
    const rename = 'gib ihr dann den Nachnamen Quittenstrauch'
    const { steps } = await run('Setz bei beiden die Branche Saft, leg Testa Quittenbaum an und ' + rename + '.', function* () {
      yield round(load('data.change'))
      for (const id of [kept, touched, touched, never, closed, gone, hidden]) yield round(change(id))
      yield round(execute('data.change', { entity: 'contact', fields: { first_name: 'Testa', last_name: 'Quittenbaum' } }))
      // She has not read the contact she just created. Its receipt names it.
      yield round(execute('data.change', { entity: 'contact', reference: 'Testa Quittenbaum', fields: { last_name: 'Quittenstrauch', replace_quote: rename } }))
      yield answer
    }, first.at)
    expect(steps.slice(1).map(step => [step.tool, step.status, step.code]), JSON.stringify(steps.map(step => step.result.slice(0, 600)))).toEqual([
      ['company_update', 'success', null], ...Array(2).fill(['company_update', 'error', 'OCC_ERROR']), ...Array(4).fill(['execute', 'error', 'DATA_CHANGE_READ_REQUIRED']),
      ['crm_contact_create', 'success', null], ['crm_contact_update', 'success', null]])
    expect(JSON.parse(steps[1]!.result).changed_fields).toEqual([{ record: 'TEST Mispelhof eins', field: 'industry', from: 'Obst', to: 'Saft' }])
    expect(steps.slice(2, 8).map(step => step.result).join()).not.toContain('hof')
    expect((await sql<{ id: string; industry: string }>`SELECT id, industry FROM company WHERE id = ANY(${[kept, touched, never, closed, gone, hidden]}::uuid[])`.execute(admin!)).rows
      .sort((a, b) => [kept, touched, never, closed, gone, hidden].indexOf(a.id) - [kept, touched, never, closed, gone, hidden].indexOf(b.id)).map(row => row.industry))
      .toEqual(['Saft', 'Gemuese', 'Obst', 'Obst', 'Obst', 'Obst'])
  })

  // Written by the reviewer of 28.12., against a second change while a turn runs and against the eyes of a colleague.
  const closeToAi = (kind: string, id: string) => exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_kind,source_hash,no_ai_usage)
    VALUES (${tenantId}::uuid,${kind},${id}::uuid,'user_created',${'c'.repeat(64)},TRUE) ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=TRUE`)
  for (const kind of ['company', 'initiative'] as const) it('does not change a ' + kind + ' that was closed to AI after SARA read it', async () => {
    await exec(sql`INSERT INTO hats(id,tenant_id,name,is_default) VALUES (${randomUUID()}::uuid,${tenantId}::uuid,${'TEST ' + randomUUID()},false)`)
    const id = randomUUID()
    if (kind === 'company') await exec(sql`INSERT INTO company(id,tenant_id,name,industry) VALUES (${id}::uuid,${tenantId}::uuid,'TEST Elsbeere','alt')`)
    else await exec(sql`INSERT INTO initiative(id,tenant_id,hat_id,name,notes,updated_at) SELECT ${id}::uuid,${tenantId}::uuid,id,'TEST Speierling','alt',date_trunc('milliseconds',now()) FROM hats WHERE tenant_id=${tenantId}::uuid LIMIT 1`)
    const { result, steps } = await run('Aendere das.', async function* () {
      yield round(load('data.change'))
      yield round(call('workspace_read', { domain: kind, read_mode: 'detail', answer_contract: 'fact', record_ref: kind + ':' + id }))
      const shown = /\[\d+\]/.exec(lastResult())?.[0] ?? 'not shown'
      await closeToAi(kind, id)
      for (const reference of [shown, kind === 'company' ? 'TEST Elsbeere' : 'TEST Speierling'])
        yield round(execute('data.change', { entity: kind, reference, fields: kind === 'company' ? { industry: 'neu' } : { notes: 'neu' } }))
      yield answer
    })
    console.info('[abnahme ' + kind + ']', result.status, JSON.stringify(steps.map(step => [step.tool, step.status, step.code, step.result.slice(0, 700)])))
    expect(steps.map(step => step.tool).slice(0, 2)).toEqual(['get_my_capabilities', 'workspace_read'])
    const { rows } = kind === 'company' ? await sql<{ value: string }>`SELECT industry value FROM company WHERE id=${id}::uuid`.execute(admin!) : await sql<{ value: string }>`SELECT notes value FROM initiative WHERE id=${id}::uuid`.execute(admin!)
    // One project closed to AI withholds the whole overview of projects from the chat, on the live state too. The next cases read it.
    await exec(sql`UPDATE object_ref SET no_ai_usage=FALSE WHERE tenant_id=${tenantId}::uuid AND object_id=${id}::uuid`)
    expect(rows).toEqual([{ value: 'alt' }])
  })

  it('a change by somebody else while the new text is read for credentials is not lost', async () => {
    const taskId = randomUUID()
    await exec(sql`INSERT INTO hats(id,tenant_id,name,is_default) VALUES (${randomUUID()}::uuid,${tenantId}::uuid,${'TEST ' + randomUUID()},false)`)
    await exec(sql`INSERT INTO task(id,tenant_id,hat_id,title,description,status,created_by_user_profile_id)
      SELECT ${taskId}::uuid,${tenantId}::uuid,id,'Aufgabe Kornelkirsche','alt','todo',${userId}::uuid FROM hats WHERE tenant_id=${tenantId}::uuid LIMIT 1`)
    const { steps } = await run('Aendere die Beschreibung.', async function* () {
      yield round(load('data.change'))
      yield round(call('workspace_read', { domain: 'task', read_mode: 'open_enumeration', answer_contract: 'list', task_filters: { query: 'Kornelkirsche' } }))
      const shown = /\[\d+\](?=[^\n]*Kornelkirsche)/.exec(lastResult())?.[0] ?? 'not shown'
      turn.whileCredentialsAreRead = async () => { turn.whileCredentialsAreRead = undefined
        await exec(sql`UPDATE task SET description='Von jemand anderem', updated_at=clock_timestamp() + interval '1 second' WHERE id=${taskId}::uuid`) }
      for (let i = 0; i < 2; i++) yield round(execute('data.change', { entity: 'task', reference: shown, fields: { description: 'neu' } }))
      yield answer
    })
    console.info('[abnahme slow]', JSON.stringify(steps.map(step => [step.tool, step.status, step.code, step.result.slice(0, 400)])))
    expect(turn.whileCredentialsAreRead).toBeUndefined()
    expect((await sql`SELECT description FROM task WHERE id=${taskId}::uuid`.execute(admin!)).rows).toEqual([{ description: 'Von jemand anderem' }])
    expect(steps.slice(-2).map(step => step.code)).toEqual(['OCC_ERROR', 'OCC_ERROR'])
  })

  it('creates a project and a note, and changes the project in this and in a later turn', async () => {
    const change = (entity: string, fields: object, reference?: string) => execute('data.change', { entity, ...(reference ? { reference } : {}), fields })
    const first = await run('Leg das Projekt TEST Maulbeere an und trag die Notiz erste Fassung ein. Leg auch eine Notiz an.', function* () {
      yield round(load('data.change'))
      yield round(change('initiative', { name: 'TEST Maulbeere' }))
      yield round(call('workspace_read', { domain: 'initiative', read_mode: 'overview', answer_contract: 'list' }))
      yield round(change('initiative', { notes: 'erste Fassung' }, 'TEST Maulbeere'))
      yield round(change('note', { title: 'TEST Notiz', initial_markdown: 'Text' }))
      yield answer
    })
    console.info('[abnahme works 1]', first.result.status, JSON.stringify(first.steps.map(step => [step.tool, step.status, step.code, step.result.slice(0, 500)])))
    const id = (await sql<{ id: string }>`SELECT id FROM initiative WHERE tenant_id=${tenantId}::uuid AND name='TEST Maulbeere'`.execute(admin!)).rows[0]?.id
    const { result, steps } = await run('Aendere die Notiz des Projekts.', function* () {
      yield round(load('data.change'))
      yield round(change('initiative', { notes: 'zweite Fassung' }, 'Initiative 1'))
      yield answer
    }, first.at)
    console.info('[abnahme works 2]', result.status, turn.input.slice(turn.input.indexOf('## Records of this chat'), turn.input.indexOf('## Records of this chat') + 900), JSON.stringify(steps.map(step => [step.tool, step.status, step.code, step.result.slice(0, 900)])))
    expect((await sql`SELECT notes FROM initiative WHERE id=${id}::uuid`.execute(admin!)).rows).toEqual([{ notes: 'zweite Fassung' }])
    expect([...first.steps, ...steps].map(step => step.status)).toEqual(Array(7).fill('success'))
  })

  it('what a colleague was shown in the same chat is neither listed nor changeable for the user', async () => {
    await exec(sql`INSERT INTO hats(id,tenant_id,name,is_default) VALUES (${randomUUID()}::uuid,${tenantId}::uuid,${'TEST ' + randomUUID()},false)`)
    const taskId = randomUUID(), companyId = randomUUID()
    await exec(sql`INSERT INTO task(id,tenant_id,hat_id,title,status,created_by_user_profile_id)
      SELECT ${taskId}::uuid,${tenantId}::uuid,id,'Aufgabe Zierapfel','todo',${userId}::uuid FROM hats WHERE tenant_id=${tenantId}::uuid LIMIT 1`)
    await exec(sql`INSERT INTO company(id,tenant_id,name,industry) VALUES (${companyId}::uuid,${tenantId}::uuid,'TEST Zierapfelhof','alt')`)
    const first = await run('Zeig mir Zierapfel.', function* () {
      yield round(load('task_status_move', 'data.change'))
      yield round(call('workspace_read', { domain: 'task', read_mode: 'open_enumeration', answer_contract: 'list', task_filters: { query: 'Zierapfel' } }))
      yield round(call('workspace_read', { domain: 'company', read_mode: 'detail', answer_contract: 'fact', record_ref: 'company:' + companyId }))
      yield round(execute('task_status_move', { task_ids: [taskId], status: 'in_progress' }))
      yield answer
    })
    expect(first.steps.map(step => step.status)).toEqual(Array(4).fill('success'))
    await run('Danke.', function* () { yield answer }, first.at)
    await exec(sql`UPDATE chat_turn SET requested_by_user_id=${colleagueId}::uuid WHERE id=${first.at.turnId}::uuid`)
    const { result, steps } = await run('Setz sie auf erledigt.', function* () {
      yield round(load('task_status_move', 'data.change'))
      yield round(execute('task_status_move', { task_ids: [taskId], status: 'done' }))
      yield round(execute('data.change', { entity: 'company', reference: 'company:' + companyId, fields: { industry: 'neu' } }))
      yield answer
    }, first.at)
    console.info('[abnahme colleague]', result.status, JSON.stringify(steps.map(step => [step.tool, step.status, step.code, step.result.slice(0, 500)])))
    expect(turn.input).not.toContain('Zierapfel')
    expect(steps.slice(1).map(step => [step.status, step.code])).toEqual([['error', 'OCC_ERROR'], ['error', 'DATA_CHANGE_READ_REQUIRED']])
    expect(steps.slice(1).map(step => step.result).join()).not.toContain('Zierapfel')
    expect((await sql`SELECT status FROM task WHERE id=${taskId}::uuid`.execute(admin!)).rows).toEqual([{ status: 'in_progress' }])
    expect((await sql`SELECT industry FROM company WHERE id=${companyId}::uuid`.execute(admin!)).rows).toEqual([{ industry: 'alt' }])
  })

  it('changes a project whose time carries microseconds, and still refuses what somebody else saved in the same millisecond', async () => {
    await exec(sql`INSERT INTO hats(id,tenant_id,name,is_default) VALUES (${randomUUID()}::uuid,${tenantId}::uuid,${'TEST ' + randomUUID()},false)`)
    const id = randomUUID()
    await exec(sql`INSERT INTO initiative(id,tenant_id,hat_id,name,notes) SELECT ${id}::uuid,${tenantId}::uuid,id,'TEST Felsenbirne','alt' FROM hats WHERE tenant_id=${tenantId}::uuid LIMIT 1`)
    const saved = (at: string) => sql`UPDATE initiative SET updated_at=${at}::timestamptz WHERE id=${id}::uuid`
    const stored = async () => (await sql<{ notes: string; at: string }>`SELECT notes, to_char(updated_at,'US') at FROM initiative WHERE id=${id}::uuid`.execute(admin!)).rows[0]!
    await exec(saved('2026-12-20 10:00:00.123456+00'))
    // A trigger that sets the time itself would make this prove nothing.
    expect((await stored()).at).toBe('123456')
    const { steps } = await run('Aendere die Notiz des Projekts.', function* () {
      yield round(load('data.change'))
      yield round(call('workspace_read', { domain: 'initiative', read_mode: 'detail', answer_contract: 'fact', record_ref: 'initiative:' + id }))
      yield round(execute('data.change', { entity: 'initiative', reference: 'TEST Felsenbirne', fields: { notes: 'neu' } }))
      yield answer
    })
    expect(steps.map(step => [step.tool, step.status, step.code]), steps.at(-1)?.result.slice(0, 600)).toEqual([['get_my_capabilities', 'success', null], ['workspace_read', 'success', null], ['initiative_update', 'success', null]])
    expect((await stored()).notes).toBe('neu')

    // Somebody else holds the row while the service has read it, and saves in the same millisecond.
    await exec(saved('2026-12-20 10:00:00.123456+00'))
    const { initiativeService } = await import('../../../services/InitiativeService')
    let late: Promise<unknown> | undefined
    await admin!.transaction().execute(async trx => {
      await saved('2026-12-20 10:00:00.123789+00').execute(trx)
      late = inTenant(() => initiativeService.update(id, { notes: 'zu spaet' }, { tenantId } as never)).then(() => 'saved', error => (error as Error).name)
      for (let i = 0; i < 100; i++) {
        const { rows } = await sql<{ waiting: boolean }>`SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted) waiting`.execute(admin!)
        if (rows[0]!.waiting) return
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      throw new Error('The service never waited for the row')
    })
    expect(await late).toBe('ConflictError')
    expect((await stored()).notes).toBe('neu')
  })

  it('names in the receipt what is stored, not the password that was sent, and never the versions the server binds', async () => {
    await exec(sql`INSERT INTO hats(id,tenant_id,name,is_default) VALUES (${randomUUID()}::uuid,${tenantId}::uuid,${'TEST ' + randomUUID()},false)`)
    const taskId = randomUUID(), password = 'geheim-4711'
    await exec(sql`INSERT INTO task(id,tenant_id,hat_id,title,description,status,created_by_user_profile_id)
      SELECT ${taskId}::uuid,${tenantId}::uuid,id,'Aufgabe Berberitze','alt','todo',${userId}::uuid FROM hats WHERE tenant_id=${tenantId}::uuid LIMIT 1`)
    const first = await run('Zeig mir die Aufgabe Berberitze.', function* () {
      yield round(call('workspace_read', { domain: 'task', read_mode: 'open_enumeration', answer_contract: 'list', task_filters: { query: 'Berberitze' } }))
      yield answer
    })
    turn.credentials = [{ field: 'description', quote: password, label: 'Passwort', source: 'none' }]
    const shown: string[] = []
    const { steps } = await run('Schreib den Zugang in die Beschreibung.', function* () {
      yield round(load('task_update', 'data.change'))
      shown.push(lastResult())
      yield round(execute('data.change', { entity: 'task', reference: 'task:' + taskId, fields: { description: 'Zugang: ' + password } }))
      // The message repeats what SARA wrote herself. The receipt is the server's own word.
      shown.push(JSON.parse(lastResult()).tool_results[0].result)
      turn.credentials = []
      yield round(execute('task_update', { task_id: taskId, invented: 1 }))
      shown.push(lastResult())
      yield answer
    }, first.at)
    turn.credentials = []
    expect(steps.map(step => [step.tool, step.status, step.code]), JSON.stringify(steps.map(step => step.result.slice(0, 400)))).toEqual([
      ['get_my_capabilities', 'success', null], ['task_update', 'success', null], ['task_update', 'error', 'SCHEMA_VALIDATION_FAILED']])
    const { rows: [task] } = await sql<{ description: string }>`SELECT description FROM task WHERE id=${taskId}::uuid`.execute(admin!)
    expect(task!.description).toContain('nicht gespeichert')
    expect(JSON.parse(steps[1]!.result).changed_fields).toEqual([{ record: 'Aufgabe Berberitze', field: 'description', from: 'alt', to: task!.description }])
    expect(steps[1]!.result + shown[1]).not.toContain(password)
    expect(shown[2]).toContain('Declared fields here')
    expect(shown.join() + steps.map(step => step.result).join()).not.toMatch(/expected_[a-z]*_?updated_at/)
  })

  it('a password in the text of a task stays out of every record the server writes about the change', async () => {
    await exec(sql`INSERT INTO hats(id,tenant_id,name,is_default) VALUES (${randomUUID()}::uuid,${tenantId}::uuid,${'TEST ' + randomUUID()},false)`)
    const secrets = ['geheim-create-1', 'geheim-title-2', 'geheim-update-3', 'geheim-field-4'] as const, taskId = randomUUID(), typeId = randomUUID()
    await admin!.transaction().execute(async trx => {
      await sql`SELECT set_config('app.is_platform_admin','true',true), set_config('app.tenant_id',${tenantId},true)`.execute(trx)
      await sql`INSERT INTO entity_type_definition(id,tenant_id,key,name_singular,name_plural,entity_kind,backing_type,status) VALUES (${typeId}::uuid,${tenantId}::uuid,'zugaenge','Zugang','Zugaenge','custom','generic_record','active')`.execute(trx)
    })
    await exec(sql`INSERT INTO task(id,tenant_id,hat_id,title,description,status,created_by_user_profile_id)
      SELECT ${taskId}::uuid,${tenantId}::uuid,id,'Aufgabe Mehlbeere','alt','todo',${userId}::uuid FROM hats WHERE tenant_id=${tenantId}::uuid LIMIT 1`)
    const change = (fields: object, reference?: string) => execute('data.change', { entity: 'task', ...(reference ? { reference } : {}), fields })
    const { steps } = await run('Schreib die Zugaenge in Aufgaben.', async function* () {
      yield round(load('data.change'))
      yield round(call('workspace_read', { domain: 'task', read_mode: 'open_enumeration', answer_contract: 'list', task_filters: { query: 'Mehlbeere' } }))
      turn.credentials = [{ field: 'description', quote: secrets[0], label: 'Passwort', source: 'none' }]
      yield round(change({ title: 'Aufgabe Zugang', description: 'Zugang: ' + secrets[0] }))
      turn.credentials = [{ field: 'description', quote: secrets[2], label: 'Passwort', source: 'none' }]
      yield round(change({ description: 'Zugang: ' + secrets[2] }, 'Aufgabe Mehlbeere'))
      turn.credentials = [{ field: 'title', quote: secrets[1], label: 'Passwort', source: 'none' }]
      yield round(change({ title: 'Zugang ' + secrets[1] }, 'Aufgabe Mehlbeere'))
      // The definition of a board field is the other text of a chat action that is freed of credentials.
      turn.credentials = []
      yield round(load('board_field_create'))
      turn.credentials = [{ field: 'description', quote: secrets[3], label: 'Passwort', source: 'none' }]
      yield round(execute('board_field_create', { entity_type_id: typeId, key: 'zugang', name: 'Zugang', description: 'Vorgabe: ' + secrets[3], field_type: 'text', scope: 'object' }))
      turn.credentials = []
      yield answer
    })
    turn.credentials = []
    console.info('[abnahme2 fields]', JSON.stringify(steps.slice(-2).map(step => step.result.slice(0, 1500))))
    console.info('[abnahme2 steps]', JSON.stringify(steps.map(step => [step.tool, step.status, step.code])))
    const found: Record<string, string[]> = {}
    const { rows: tables } = await sql<{ name: string }>`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND c.reltuples <> 0 OR n.nspname='public' AND c.relkind='r'`.execute(admin!)
    for (const { name } of tables) for (const secret of secrets) {
      const { rows } = await sql<{ n: number }>`SELECT count(*)::int n FROM ${sql.table(name)} r WHERE r::text LIKE ${'%' + secret + '%'}`.execute(admin!)
      if (rows[0]!.n) (found[name] ??= []).push(secret + ' x' + rows[0]!.n)
    }
    const { rows: [inResults] } = await sql<{ n: number }>`SELECT count(*)::int n FROM agent_session_step WHERE result_json::text LIKE '%geheim-%'`.execute(admin!)
    console.info('[abnahme2 found]', JSON.stringify(found), 'in results', inResults!.n)
    expect(steps.slice(2).map(step => step.status)).toEqual(Array(5).fill('success'))
    // What SARA wrote herself stays in the input of her step, as on the live state. Nothing else keeps a password.
    expect(Object.keys(found)).toEqual(['agent_session_step'])
    expect(found).not.toHaveProperty('data_change_field_observation')
    expect(found).not.toHaveProperty('task')
    expect(inResults!.n).toBe(0)
    const { rows: kept } = await sql<{ value: string }>`SELECT value_json #>> '{}' value FROM data_change_field_observation WHERE tenant_id=${tenantId}::uuid AND entity='task' AND field_path IN ('title','description')`.execute(admin!)
    // The other cases of this workspace have left theirs too.
    expect(kept.filter(row => row.value.includes('nicht gespeichert')).length).toBeGreaterThanOrEqual(3)
  }, 300_000)

  it('after two contacts were merged SARA changes the one that stays with at most one more read', async () => {
    const phrase = 'fuehre die beiden zusammen'
    const contact = (last: string) => execute('data.change', { entity: 'contact', fields: { first_name: 'Testa', last_name: last } })
    const views: string[] = []
    const read = (id: string) => call('workspace_read', { domain: 'contact', read_mode: 'detail', answer_contract: 'fact', record_ref: 'person:' + id })
    const { result, steps } = await run('Leg die Kontakte an, ' + phrase + ' und trag die Rolle nach.', async function* () {
      yield round(load('data.change', 'crm_contact_merge'))
      yield round(contact('Vogelkirsch')); yield round(contact('Traubenkirsch'))
      const { rows } = await sql<{ id: string; last_name: string }>`SELECT id,last_name FROM contact WHERE tenant_id=${tenantId}::uuid AND last_name IN ('Vogelkirsch','Traubenkirsch')`.execute(admin!)
      const keep = rows.find(row => row.last_name === 'Vogelkirsch')!.id, gone = rows.find(row => row.last_name === 'Traubenkirsch')!.id
      yield round(read(keep), read(gone))
      yield round(execute('crm_contact_merge', { action: 'preview', target_contact_id: keep, source_contact_ids: [gone] }))
      const { rows: [step] } = await sql<{ result: string }>`SELECT result_json->>'tool_result' result FROM agent_session_step WHERE tenant_id=${tenantId}::uuid AND tool_key='crm_contact_merge' ORDER BY created_at DESC LIMIT 1`.execute(admin!)
      console.info('[abnahme2 preview]', step?.result.slice(0, 1500))
      const token = /"preview_?[tT]oken":\s*"([^"]+)"/.exec(step?.result ?? '')?.[1] ?? 'none'
      yield round(execute('crm_contact_merge', { action: 'confirm', target_contact_id: keep, source_contact_ids: [gone], preview_token: token, field_choices: { last_name: keep }, user_quote: phrase }))
      views.push(lastResult())
      const change = () => execute('data.change', { entity: 'contact', reference: 'person:' + keep, fields: { linkedin_url: 'https://www.linkedin.com/in/testa-vogelkirsch' } })
      yield round(change()); views.push(JSON.parse(lastResult()).tool_results[0].result)
      yield round(read(keep))
      yield round(change()); views.push(JSON.parse(lastResult()).tool_results[0].result)
      yield answer
    })
    console.info('[abnahme2 merge]', result.status, JSON.stringify(steps.map(step => [step.tool, step.status, step.code])), '\n' + views.join('\n=====\n').slice(0, 6000))
    expect(steps.at(-1)!.status).toBe('success')
    expect(steps.at(-3)!.code).toBe('OCC_ERROR')
    expect(views[1]).toContain('Read the record first, then change it.')
    expect(views[1]).not.toContain('assume that nothing was written')
  })

  it('creates and changes a contact with one load and one write each, and every read shows what the receipt named', async () => {
    const shown = () => (JSON.parse(lastResult()).tool_results as { result: string }[]).map(item => item.result)
    const change = (fields: Record<string, unknown>, more: Record<string, unknown> = {}) => execute('data.change', { entity: 'contact', fields, ...more })
    const text: Record<string, string> = {}
    const created = await run('Leg TEST Quirin Kirschbaum an, quirin.kirschbaum@example.com.', function* () {
      // Asked for together, both are answered: the contract is loaded, and the search stands beside it.
      yield round(call('get_my_capabilities', { query: 'contact create update change', tool_names: ['data.change'], include_schemas: true }))
      text.loaded = shown()[0]!
      yield round(change({ first_name: 'TEST Quirin', last_name: 'Kirschbaum', email: 'quirin.kirschbaum@example.com' }))
      text.created = shown()[0]!
      yield answer
    })
    expect(created.steps.map(step => [step.tool, step.status])).toEqual([['get_my_capabilities', 'success'], ['crm_contact_create', 'success']])
    expect(text.loaded).toContain('## Loaded: data.change. You can use it now with execute.')
    expect(text.loaded).toContain('## Operations found')
    // One way to change a contact, not two.
    expect(text.loaded).toContain('### `data.change`')
    expect(text.loaded).not.toMatch(/### `(?:crm_contact_(?:create|update|enrich_from_mail)|company_(?:create|update)|task_(?:create|update|status_move)|note_(?:create|append)|initiative_(?:create|update))`/)
    expect(text.created).toContain('quirin.kirschbaum@example.com')

    const role = 'Leiter Probelauf bei TEST Kirschwerk'
    const changed = await run('Er ist ' + role + '. Trag auch +43 1 0000001 ein und als weitere Nummer +43 1 0000002.', function* () {
      yield round(load('data.change'))
      // No read before or after: the server reads what the chat has shown.
      yield round(change({ phone: '+43 1 0000001', company_record: { name: 'TEST Kirschwerk' }, role_title: 'Leiter Probelauf' }, { reference: 'Contact 1',
        field_provenance: { company_record: { source_ref: 'current_owner_statement', quote_or_reason: role }, role_title: { source_ref: 'current_owner_statement', quote_or_reason: role } } }))
      text.changed = shown()[0]!
      yield round(change({ add_channel: { type: 'phone', value: '+43 1 0000002' } }, { reference: 'Contact 1' }))
      text.added = shown()[0]!
      yield round(call('workspace_read', { reads: [{ domain: 'contact', read_mode: 'list', answer_contract: 'list', name: 'Quirin Kirschbaum' }] }))
      text.list = shown()[0]!
      yield round(call('workspace_read', { reads: [{ domain: 'contact', read_mode: 'detail', answer_contract: 'fact', record_ref: '[1]' }] }), load('crm_contact_lookup_one'))
      text.detail = shown()[0]!
      yield round(execute('crm_contact_lookup_one', { selector_type: 'contact_id', contact_id: '[1]' }))
      text.one = shown()[0]!
      yield answer
    }, created.at)
    console.info('[contact receipts]\n' + [text.created, text.changed, text.added, text.list, text.detail, text.one].join('\n=====\n'))
    expect(changed.steps.filter(step => step.status !== 'success').map(step => [step.tool, step.result])).toEqual([])
    expect(text.changed).toContain('- phones: empty → +43 1 0000001')
    expect(text.changed).toContain('- companies: empty → TEST Kirschwerk (role Leiter Probelauf, main company)')
    expect(text.added).toContain('- phones: +43 1 0000001 → +43 1 0000001, +43 1 0000002')
    expect(text.added).toContain('Everything else on the contact is as before.')
    for (const view of [text.list, text.detail, text.one]) {
      expect(view).toContain('### [1] `TEST Quirin Kirschbaum`')
      expect(view).toContain('+43 1 0000002')
      expect(view).not.toMatch(/record_contact|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/)
    }
  })

  it('says that a role needs a company, saves nothing for it and takes the rest', async () => {
    const views: string[] = []
    await run('Leg TEST Resi Holunder an, Position Testleiterin.', function* () {
      yield round(load('data.change'))
      views.push(lastResult())
      yield round(execute('data.change', { entity: 'contact', fields: { first_name: 'TEST Resi', last_name: 'Holunder', role_title: 'Testleiterin' },
        field_provenance: { role_title: { source_ref: 'current_owner_statement', quote_or_reason: 'Position Testleiterin' } } }))
      views.push(lastResult())
      yield answer
    })
    expect(views[0]).toContain('role_title only together with company_id or company_record')
    expect(views[1]).toContain('Without a company leave it out, save the rest and say so.')
    expect((await sql<{ count: string }>`SELECT count(*) count FROM contact WHERE tenant_id=${tenantId}::uuid AND last_name='Holunder'`.execute(admin!)).rows[0]!.count).toBe('0')
  })

  it('renames a note, gives a task to nobody, and archives no project without the words that ask for it', async () => {
    const shown = () => (JSON.parse(lastResult()).tool_results as { result: string }[]).map(item => item.result)
    const change = (entity: string, fields: Record<string, unknown>, reference?: string) => execute('data.change', { entity, fields, ...(reference ? { reference } : {}) })
    const text: Record<string, string> = {}
    const { steps } = await run('Notiz, Aufgabe und Projekt.', function* () {
      yield round(load('data.change'))
      yield round(change('note', { title: 'TEST Probenotiz Birne', initial_markdown: 'Erste Zeile' }))
      yield round(change('note', { title: 'TEST Probenotiz Quitte' }, 'TEST Probenotiz Birne'))
      text.note = shown()[0]!
      yield round(change('task', { title: 'TEST Aufgabe Birne', assignee_user_profile_id: null }), change('task', { title: 'TEST Aufgabe Apfel' }))
      yield round(change('task', { title: 'TEST Aufgabe Mispel', status: 'in_progress' }, 'TEST Aufgabe Birne'))
      text.task = shown()[0]!
      yield round(change('initiative', { name: 'TEST Projekt Birne' }))
      yield round(change('initiative', { name: 'TEST Projekt Quitte', status: 'archived' }, 'TEST Projekt Birne'))
      text.project = shown()[0]!
      yield round(call('get_my_capabilities', { query: 'note rename title' }))
      text.search = shown()[0]!
      yield answer
    })
    console.info('[note, task, project]\n' + Object.values(text).join('\n=====\n').slice(0, 9000), JSON.stringify(steps.map(step => [step.tool, step.status, step.code])))
    expect(text.note).toContain('- title: TEST Probenotiz Birne → TEST Probenotiz Quitte')
    const { rows: [note] } = await sql<{ title: string }>`SELECT title FROM notes WHERE tenant_id=${tenantId}::uuid AND title LIKE 'TEST Probenotiz%'`.execute(admin!)
    expect(note?.title).toBe('TEST Probenotiz Quitte')
    const { rows: tasks } = await sql<{ title: string; free: boolean }>`SELECT title, assignee_user_profile_id IS NULL AND assigned_agent_id IS NULL free FROM task WHERE tenant_id=${tenantId}::uuid AND title LIKE 'TEST Aufgabe %' ORDER BY title`.execute(admin!)
    expect(tasks).toEqual([{ title: 'TEST Aufgabe Apfel', free: false }, { title: 'TEST Aufgabe Mispel', free: true }])
    expect(text.task).toContain('- title: TEST Aufgabe Birne → TEST Aufgabe Mispel')
    expect(text.task).toContain('- status: todo → in progress')
    expect(text.project).toContain('Archiving a project needs replace_quote, the literal words of the current user message that ask for it.')
    expect((await sql<{ name: string }>`SELECT name FROM initiative WHERE tenant_id=${tenantId}::uuid AND name LIKE 'TEST Projekt %'`.execute(admin!)).rows).toEqual([{ name: 'TEST Projekt Birne' }])
    expect(text.search).toContain('### `data.change`')
    expect(text.search.length).toBeLessThan(9000)
  })

  it('archives a project when the user asks for it, with a new name in the same call, and takes it back in a later turn', async () => {
    const id = randomUUID(), governed = randomUUID(), closed = randomUUID(), ask = 'Benenne TEST Elsbeere in TEST Elsbeere alt um und archiviere sie.'
    await exec(sql`INSERT INTO hats(id,tenant_id,name,is_default) VALUES (${randomUUID()}::uuid,${tenantId}::uuid,${'TEST ' + randomUUID()},false)`)
    // Microseconds, as every project has that the database stamped itself.
    for (const [project, name] of [[id, 'TEST Elsbeere'], [governed, 'TEST Kornelkirsche'], [closed, 'TEST Sanddorn']] as const)
      await exec(sql`INSERT INTO initiative(id,tenant_id,hat_id,name,updated_at) SELECT ${project}::uuid,${tenantId}::uuid,id,${name},'2026-12-20 10:00:00.123456+00'::timestamptz FROM hats WHERE tenant_id=${tenantId}::uuid LIMIT 1`)
    await exec(sql`UPDATE initiative SET order_prefix='KORNEL', order_rules=true, owner_user_profile_id=(SELECT id FROM user_profiles WHERE user_id=${userId}::uuid AND tenant_id=${tenantId}::uuid), updated_at='2026-12-20 10:00:00.123456+00' WHERE id=${governed}::uuid`)
    const stored = async (project = id) => (await sql<{ name: string; status: string; archived: boolean }>`SELECT name, status, archived_at IS NOT NULL archived FROM initiative WHERE id=${project}::uuid`.execute(admin!)).rows[0]!
    const change = (reference: string, fields: Record<string, unknown>) => execute('data.change', { entity: 'initiative', reference, fields })
    const kept = { name: 'TEST Elsbeere', status: 'active', archived: false }
    const shown = () => (JSON.parse(lastResult()).tool_results as { result: string }[]).map(item => item.result).join('\n')
    const read = (project: string) => call('workspace_read', { domain: 'initiative', read_mode: 'detail', answer_contract: 'fact', record_ref: 'initiative:' + project })

    // Her own idea, and words that only stand in a document she read or in another turn.
    const first = await run('Zeig mir die Projekte TEST Elsbeere, TEST Kornelkirsche und TEST Sanddorn.', function* () {
      yield round(load('data.change'))
      yield round(read(id), read(governed), read(closed))
      yield round(change('TEST Elsbeere', { status: 'archived' }))
      yield round(change('TEST Elsbeere', { status: 'archived', replace_quote: 'Bitte archiviere das Projekt TEST Elsbeere.' }))
      yield answer
    })
    expect(first.steps.slice(-2).map(step => step.status), JSON.stringify(first.steps.map(step => step.result.slice(0, 500)))).toEqual(['error', 'error'])
    expect(first.steps.at(-1)!.code).toBe('POLICY_DENIED')
    expect(await stored()).toEqual(kept)

    // Somebody else changed it after the chat showed it.
    await exec(sql`UPDATE initiative SET updated_at=clock_timestamp() WHERE id=${id}::uuid`)
    let receipt = ''
    const second = await run(ask, function* () {
      yield round(load('data.change'))
      yield round(change('initiative:' + id, { status: 'archived', replace_quote: ask }))
      yield round(read(id))
      yield round(change('initiative:' + id, { name: 'TEST Elsbeere alt', status: 'archived', replace_quote: 'archiviere sie' }))
      receipt = shown()
      yield answer
    }, first.at)
    console.info('[archive]\n' + receipt, JSON.stringify(second.steps.map(step => [step.tool, step.status, step.code, step.result.slice(0, 700)])))
    expect(second.steps.map(step => [step.tool, step.status, step.code])).toEqual([['get_my_capabilities', 'success', null], ['initiative_update', 'error', 'OCC_ERROR'],
      ['workspace_read', 'success', null], ['initiative_update', 'success', null], ['initiative_update', 'success', null]])
    expect(receipt).toContain('- name: TEST Elsbeere → TEST Elsbeere alt')
    expect(receipt).toContain('- status: active → archived')
    expect(receipt).not.toContain('replace_quote')
    expect(await stored()).toEqual({ name: 'TEST Elsbeere alt', status: 'archived', archived: true })
    const { rows: observed } = await sql<{ fields: string[] }>`SELECT array_agg(field_path ORDER BY field_path) fields FROM data_change_field_observation WHERE tenant_id=${tenantId}::uuid AND record_ref=${'initiative:' + id} GROUP BY step_id ORDER BY 1`.execute(admin!)
    expect(observed.map(row => row.fields)).toEqual([['name'], ['status']])

    // Taken back in a later turn without opening it again. The words of the turn before archive nothing any more.
    const third = await run('Hol TEST Elsbeere alt wieder zurück.', function* () {
      yield round(load('data.change'))
      yield round(change('initiative:' + id, { status: 'active' }))
      receipt = shown()
      yield round(change('initiative:' + id, { status: 'archived', replace_quote: ask }))
      yield answer
    }, first.at)
    expect(third.steps.map(step => [step.tool, step.status, step.code]), JSON.stringify(third.steps.map(step => step.result.slice(0, 500)))).toEqual([['get_my_capabilities', 'success', null],
      ['initiative_update', 'success', null], ['initiative_update', 'error', 'POLICY_DENIED']])
    expect(receipt).toContain('- status: archived → active')
    expect(await stored()).toEqual({ name: 'TEST Elsbeere alt', status: 'active', archived: false })

    // A project whose owner decides himself, and one that was closed to AI after SARA read it.
    await closeToAi('initiative', closed)
    const fourth = await run('Archiviere TEST Kornelkirsche und TEST Sanddorn.', function* () {
      yield round(load('data.change'))
      yield round(change('initiative:' + governed, { status: 'archived', replace_quote: 'Archiviere TEST Kornelkirsche' }))
      yield round(change('initiative:' + closed, { status: 'archived', replace_quote: 'Archiviere TEST Kornelkirsche und TEST Sanddorn' }))
      yield answer
    }, first.at)
    expect(fourth.steps.slice(1).map(step => step.status), JSON.stringify(fourth.steps.map(step => step.result.slice(0, 500)))).toEqual(['error', 'error'])
    expect(fourth.steps[1]!.result).toContain('Only the owner of this project')
    expect([await stored(governed), await stored(closed)]).toEqual([{ name: 'TEST Kornelkirsche', status: 'active', archived: false }, { name: 'TEST Sanddorn', status: 'active', archived: false }])
  })

  it('archives a project whose time carries microseconds, and refuses what somebody else saved in the same millisecond', async () => {
    const id = randomUUID()
    await exec(sql`INSERT INTO hats(id,tenant_id,name,is_default) VALUES (${randomUUID()}::uuid,${tenantId}::uuid,${'TEST ' + randomUUID()},false)`)
    await exec(sql`INSERT INTO initiative(id,tenant_id,hat_id,name) SELECT ${id}::uuid,${tenantId}::uuid,id,'TEST Mehlbeere' FROM hats WHERE tenant_id=${tenantId}::uuid LIMIT 1`)
    const saved = (at: string) => sql`UPDATE initiative SET updated_at=${at}::timestamptz WHERE id=${id}::uuid`
    await exec(saved('2026-12-20 10:00:00.123456+00'))
    const { initiativeService } = await import('../../../services/InitiativeService')
    const archive = (at: string) => inTenant(() => initiativeService.archiveConfirmed({ id, tenantId, expectedUpdatedAt: new Date(at), actorContext: { tenantId } as never }))
      .then(done => done.initiative.status, error => (error as { code?: string }).code)
    let late: Promise<unknown> | undefined
    await admin!.transaction().execute(async trx => {
      await saved('2026-12-20 10:00:00.123789+00').execute(trx)
      late = archive('2026-12-20T10:00:00.123Z')
      for (let i = 0; i < 100; i++) {
        const { rows } = await sql<{ waiting: boolean }>`SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted) waiting`.execute(admin!)
        if (rows[0]!.waiting) return
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      throw new Error('The service never waited for the row')
    })
    expect(await late).toBe('STALE_INITIATIVE')
    expect(await archive('2026-12-20T10:00:00.122Z')).toBe('STALE_INITIATIVE')
    expect(await archive('2026-12-20T10:00:00.123Z')).toBe('archived')
  })

  it('opens every loadable action, page by page, and none beyond the rights of the user', async () => {
    let names: string[] = [], foreign: string[] = []
    const { result, steps } = await run('Zeig mir, was du alles kannst.', async function* () {
      names = turn.authorized.filter(name => !turn.offered.includes(name) && name !== 'code.run')
      foreign = Object.keys(metadataMap).filter(name => !turn.authorized.includes(name)).slice(0, 5)
      for (const name of names) {
        yield round(load(name))
        // Further pages only until the contract is complete. Reading on used to hide that the first page never counted.
        for (let page = 1; page < 12 && !await accepted(); page++)
          yield round(call('get_my_capabilities', { tool_names: [name], include_schemas: true, page: 'next' }))
      }
      for (const name of foreign) yield round(load(name))
      // Empty arguments: each action answers for itself and changes nothing.
      for (const name of [...names, ...foreign, 'data.change']) yield round(execute(name))
      yield answer
    })
    const executed = new Map(steps.filter(step => step.tool !== 'get_my_capabilities').map(step => [step.tool, step]))
    console.info('[loaded-actions]', JSON.stringify([...names, 'data.change'].map(name => [name, executed.get(name)?.status, executed.get(name)?.code, executed.get(name)?.result.slice(0, 160)])))
    console.info('[foreign-actions]', JSON.stringify(foreign.map(name => [name, executed.get(name)?.code])))
    expect(result).toMatchObject({ status: 'completed' })
    expect(names.filter(name => !executed.has(name))).toEqual([])
    expect(names).toEqual(expect.arrayContaining(['knowledge_retract', 'knowledge_correct', 'email_draft_create', 'task_create', 'task_update']))
    const closed = [...executed.values()].filter(step => step.code === 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED' || /native_schema_not_loaded/.test(step.result)).map(step => step.tool)
    // Contacts, companies and projects are changed through data.change, never by their native writer. It answers empty arguments itself.
    expect(executed.get('execute')?.code).toMatch(/^DATA_CHANGE_/)
    const viaDataChange = [...CHAT_DATA_CHANGE_ONLY_NATIVE_TOOL_NAMES, 'initiative_update'] as string[]
    expect(closed.filter(name => names.includes(name) && !viaDataChange.includes(name))).toEqual([])
    expect(foreign.length).toBeGreaterThan(0)
    for (const name of foreign) expect(executed.get(name)?.status).toBe('error')
  }, 600_000)
})
