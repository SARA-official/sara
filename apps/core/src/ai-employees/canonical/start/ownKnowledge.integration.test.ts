// "Remember that ..." in the middle of a turn. The turn, its start, its checks, the writer and the counters are real;
// only the model, the lease and the step bookkeeping are stood in for.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const turn = vi.hoisted(() => {
  // Read once while the modules load. Saving a rule also queues its later check, which names its environment.
  process.env.SARA_RUNTIME_ENVIRONMENT ??= 'dev'
  return { script: [] as Array<{ content: string; toolCalls: unknown[] }>, prompts: [] as string[], scope: {} as object,
  between: undefined as undefined | (() => Promise<void>), remember: undefined as undefined | (() => Promise<void>),
  /** While the judge of a statement is asked. */
  judge: undefined as undefined | (() => Promise<void>),
  /** After the answer is written, before its last check. */
  late: undefined as undefined | (() => Promise<void>),
  /** While the model writes, so after the last check of its request. */
  writing: undefined as undefined | (() => Promise<void>),
  /** Run the calls through the real executor. Then only the tools themselves are stood in for. */
  executor: false, messages: [] as unknown[], requests: [] as string[], results: new Map<string, string>(),
  /** What the sources named by the delivered answer are linked to. */
  linked: undefined as unknown,
  /** Requests that were written, also those that never left. */
  written: 0,
  /** The file store, by path. */
  files: new Map<string, string>() }
})
vi.mock('../../../lib/auth', async original => ({ ...await original<object>(), getSupabaseServiceClient: () => ({ storage: { from: () => ({
  download: async (path: string) => turn.files.has(path) ? { data: new Blob([turn.files.get(path)!]), error: null } : { data: null, error: new Error('missing') } }) } }) }))
vi.mock('../../../toolbroker/ToolBrokerPaging', () => ({ withBrokerDeadlineReads: (run: () => unknown) => run() }))
vi.mock('../session', () => ({ openChatRun: async () => ({ runId: 'run', run: {}, session: { compaction_generation: 0 }, signal: new AbortController().signal,
  assertActive: async () => {}, close: () => {}, save: async () => {}, discard: async () => {},
  fail: async (error: Error) => ({ status: 'failed', error: error.message }),
  complete: async (text: string, options: import('../session').AnswerOptions) => {
    await turn.late?.()
    await options.beforeCommit!()
    turn.linked = bindKnowledgeCitations([...options.sources ?? []], options.referenceStore!.currentTurnWorkspaceSources, options.citationSelections)
    // The answer stands from here on. What it left to remember is saved now.
    await options.settleChatMemory?.drain(1)
    return { status: 'completed', text }
  } }) }))
vi.mock('../round/broker', () => ({ createChatBroker: (start: { previous?: { sources: unknown[] } | null }, _active: unknown, _open: unknown, mayWrite: unknown) => ({
  referenceStore: { currentTurnWorkspaceSources: [...start.previous?.sources ?? []] }, mayWrite, admit: async (wire: unknown) => wire,
  bind: async (wire: object) => ({ ...wire, runtime: {}, referenceStore: { currentTurnWorkspaceSources: [] } }), mailPaths: { attach: (_: unknown, result: string) => result } }) }))
vi.mock('../../../onboarding/onboardingChatRuntime', async original => ({ ...await original<object>(), checkOnboardingToolCall: async () => null }))
vi.mock('../runtime/stepRecovery', async original => ({ ...await original<object>(), beginStepRecord: async () => 'step', settleStepRecord: async () => 'step' }))
vi.mock('../tools/executor', async original => ({ ...await original<object>(),
  executeCanonicalAgentTool: async () => { await turn.remember!(); return '{"status":"success"}' } }))
vi.mock('../session/memory', () => ({ captureChatMemory: () => ({ chatWire: {}, save: async () => {}, keep: async () => {}, drop: async () => {} }) }))
vi.mock('../round/thinking', () => ({ createThinkingStream: () => null }))
vi.mock('../promptContext', async original => ({ ...await original<object>(), loadCanonicalPromptPreferences: async () => ({}) }))
// The provider. A request counts once it has left.
vi.mock('../runtime/serverEnvelopeNeutralization', async original => ({ ...await original<object>(),
  dispatchNeutralizedServerEnvelopes: async (_ai: unknown, _state: unknown, _db: unknown,
    request: { messages: { content: string }[]; beforeSend: () => Promise<void> }) => {
    // The current message carries everything of its moment. The earlier turns of the chat stand before it.
    const current = request.messages.findIndex(message => message.content.startsWith('## Evidence at the start of this turn'))
    const text = request.messages.slice(0, current + 1 || 1).map(message => message.content).join('\n')
    turn.written++
    await request.beforeSend()
    turn.messages = request.messages
    turn.requests.push(JSON.stringify(request.messages))
    turn.prompts.push(text)
    await turn.writing?.()
    return turn.script.shift()
  } }))
vi.mock('../round/model', () => ({ bindChatModel: async () => ({ modelId: 'm' }), answerIdentity: () => undefined }))
vi.mock('../round/operations', async original => ({ executeOperation: async () => { await turn.remember!() }, executeBatch: async (...args: Parameters<typeof import('../round/operations').executeBatch>) => {
  if (turn.executor) return (await original<typeof import('../round/operations')>()).executeBatch(...args)
  const calls = args[2]
  for (const call of calls) {
    if (call.name === 'knowledge_remember') await turn.remember!()
    // A search changes nothing. The withdrawal comes with the step that asks for it.
    else if (call.name !== 'workspace_read') await turn.between?.()
  }
  return { evidence: calls.flatMap(call => call.name !== 'workspace_read' ? [] : [{ grant: 'workspace_read', input: {},
    evidence: () => ({ sourceRefs: [(call.arguments as { ref: string }).ref], wikiReads: [], noteBodies: [], dealReceipts: [] }) }]), replaced: new Map(), mailboxStatuses: [], messages: calls.map(call => ({ tool_use_id: call.id, tool: call.name, payload: call.arguments,
    result: turn.results.get(call.id) ?? '{"status":"ok"}', status: 'success' })) }
} }))
// Without the pin of the run, which needs a real admission. The gate of the sources it read is the real one.
vi.mock('../sdk/sdkHost', async original => {
  const real = await original<typeof import('../sdk/sdkHost')>(), { turnReadEvidence, assertChatSdkReadEvidenceCurrent } = real
  return { ...real, bindDirectReadEvidence: () => undefined,
    dispatchDirectRead: async () => { await turn.between?.(); return '{"status":"ok"}' }, assertTurnEvidenceCurrent: async (...[db, operations, signal]: Parameters<typeof import('../sdk/sdkHost').assertTurnEvidenceCurrent>) => {
    if (operations.length) await assertChatSdkReadEvidenceCurrent(db, turn.scope as never, turnReadEvidence(operations), signal, new Map())
    return new Map()
  } }
})

vi.mock('../../../services/atomic-units/MemoryWriteJudgment', async original => {
  const real = await original<typeof import('../../../services/atomic-units/MemoryWriteJudgment')>()
  return { ...real, judgeMemoryWrite: async (...args: Parameters<typeof real.judgeMemoryWrite>) => { await turn.judge?.(); return real.judgeMemoryWrite(...args) } }
})

import { closeDatabase, getDatabase } from '../../../config/database-runtime'
import { getAtomicContextProfileContract } from '../../../services/atomic-units/AtomicContextProfileContract'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID, CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION } from '../../../services/chat/ChatAtomicUnitMaterializationContract'
import { WIKI_ITEM_ACTION_CONSUMER_ID, WIKI_ITEM_ACTION_PROFILE_ID, WIKI_ITEM_ACTION_SOURCE_CLASS } from '../../../services/semantic-memory/wiki/ObjectWikiItemActionContracts'
import { OBJECT_WIKI_EDIT_CAPABILITY_ID, OBJECT_WIKI_EDIT_CAPABILITY_VERSION } from '../../../services/semantic-memory/wiki/ObjectWikiProjectionContracts'
import { governedChatRequestId } from '../../../services/atomic-units/GovernedChatAction'
import { runCanonicalTurn } from '../runtime/coordinator'
import { bindKnowledgeCitations } from '../session/knowledgeCitations'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 2 }) }) }) : null
const exec = (query: ReturnType<typeof sql>) => query.execute(admin!)
const [tenantId, userId, agentId, colleagueId] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string]
const inTenant = <T>(work: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, work)

type Turn = { threadId: string; sessionId: string; runId: string; messageId: string; turnId: string }
async function openTurn(content: string, after?: Turn, sentAt?: string): Promise<Turn> {
  const [runId, messageId, turnId] = Array.from({ length: 3 }, () => randomUUID()) as [string, string, string]
  const { threadId, sessionId } = after ?? await openThread()
  await exec(sql`INSERT INTO chat_messages(id,thread_id,role,content,created_at) VALUES (${messageId}::uuid,${threadId}::uuid,'user',${content},coalesce(${sentAt ?? null}::timestamptz,clock_timestamp()))`)
  await exec(sql`INSERT INTO chat_turn(id,tenant_id,thread_id,user_message_id,requested_by_user_id,agent_id,agent_session_id,status)
    VALUES (${turnId}::uuid,${tenantId}::uuid,${threadId}::uuid,${messageId}::uuid,${userId}::uuid,${agentId}::uuid,${sessionId}::uuid,'running')`)
  await exec(sql`INSERT INTO agent_session_run(id,session_id,tenant_id,run_type,chat_turn_id) VALUES (${runId}::uuid,${sessionId}::uuid,${tenantId}::uuid,'chat',${turnId}::uuid)`)
  await exec(sql`UPDATE chat_turn SET active_run_id=${runId}::uuid WHERE id=${turnId}::uuid`)
  return { threadId, sessionId, runId, messageId, turnId }
}
async function openThread() {
  const threadId = randomUUID(), sessionId = randomUUID()
  await exec(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${threadId}::uuid,${tenantId}::uuid,${userId}::uuid,'Own knowledge','private')`)
  await exec(sql`INSERT INTO agent_session(id,tenant_id,session_type,source_entity_type,source_entity_id,agent_id)
    VALUES (${sessionId}::uuid,${tenantId}::uuid,'chat','chat_thread',${threadId}::uuid,${agentId}::uuid)`)
  return { threadId, sessionId }
}

/** Ends a turn with an answer and its optional numbered entry. */
async function finish(at: Turn, content: string, unitId?: string, sentAt?: string) {
  const id = randomUUID(), ref = 'atomic_unit:' + unitId
  const sources = JSON.stringify(unitId ? [{ tool: 'workspace_read', entity_type: 'atomic_unit', entity_id: ref, evidence_ids: [ref], title: 'Shown entry', citation_number: 1 }] : [])
  await exec(sql`UPDATE agent_session_run SET run_type='manual' WHERE id=${at.runId}::uuid`)
  await exec(sql`INSERT INTO chat_messages(id,thread_id,role,content,created_at,chat_turn_id,agent_session_run_id,sources)
    VALUES (${id}::uuid,${at.threadId}::uuid,'assistant',${content},coalesce(${sentAt ?? null}::timestamptz,clock_timestamp()),${at.turnId}::uuid,${at.runId}::uuid,${sources}::jsonb)`)
  await exec(sql`UPDATE chat_turn SET status='completed', final_message_id=${id}::uuid, active_run_id=NULL, completed_at=now() WHERE id=${at.turnId}::uuid`)
  return id
}

/** Every case says something new, so none of them only confirms the sentence of an earlier one. */
const says = (kind: Kind, word: string) => ({ preference: `Verwende in Antworten immer das Wort ${word}.`,
  term: `Verwende den Begriff ${word} statt Vorgang.`, priority: `Diese Woche hat ${word} Vorrang.`,
  rule: `Wir arbeiten nie am Projekt ${word}.`, fact: `Die Testfarbe ${word} ist gelb.` })[kind]
const preferences = { preference: ['user.communication_preference', 'communication'],
  term: ['user.terminology_preference', 'terminology'], priority: ['user.weekly_priority', 'scheduling'] } as const
type Kind = keyof typeof preferences | 'rule' | 'fact'
/** The writer behind knowledge_remember, with the source, turn and run the tool hands it. */
async function store(kind: Kind, at: Turn, statement: string, content = statement, status = 'activated') {
  const sourceStart = content.indexOf(statement)
  const { GovernedChatAtomicUnitMaterializer } = await import('../../../services/prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
  const { KnowledgeRememberService } = await import('../../../services/atomic-units/KnowledgeRememberService')
  const result = await inTenant(async () => kind in preferences
    ? new GovernedChatAtomicUnitMaterializer(getDatabase()).materializeExplicitPreference({ tenantId, requestedByUserId: userId,
        threadId: at.threadId, turnId: at.turnId, runId: at.runId, userMessageId: at.messageId, sourceQuote: statement,
        labelKey: preferences[kind as keyof typeof preferences][0],
        value: { type: 'structured', schema_id: 'preference.v1',
          fields: { dimension: preferences[kind as keyof typeof preferences][1], preference: statement } },
        qualifiers: { schema_id: 'preference.v1', schema_version: 1, fields: { dimension: preferences[kind as keyof typeof preferences][1] } } })
    : new KnowledgeRememberService(getDatabase()).remember({ tenantId, userId, threadId: at.threadId, turnId: at.turnId, runId: at.runId,
        sourceMessageId: at.messageId,
        proposal: { assertionId: 'statement', category: kind === 'rule' ? 'constraint' : 'source_fact',
          labelKey: kind === 'rule' ? 'chat.stable_constraint' : 'chat.source_fact', summary: statement,
          sourceQuote: statement, sourceStart, sourceEnd: sourceStart + statement.length },
        ...(kind === 'rule' ? { memoryScope: 'user' as const } : {}),
        classifierRuntime: { provider: 'deterministic-fixture', model: 'fixture', promptVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION } } as never))
  expect(result, JSON.stringify(result)).toMatchObject({ status, unitId: expect.any(String) })
  await step(at, 'knowledge_remember')
  return (result as { unitId: string }).unitId
}
/** The stored step of a call. It holds the wrapper of `execute` as sent and the arguments of the operation itself. */
const step = (at: Turn, tool: string, input: object = {}, status = 'completed', id = randomUUID()) => exec(sql`
  INSERT INTO agent_session_step(id,session_id,run_id,tenant_id,step_index,tool_call_id,tool_key,handler_kind,status,result_status,input_json,normalized_input_json)
  VALUES (${id}::uuid,${at.sessionId}::uuid,${at.runId}::uuid,${tenantId}::uuid,1,${randomUUID()},${tool},'native',${status},
    ${status === 'completed' ? 'success' : 'error'},${JSON.stringify({ operation: tool, arguments: input })}::jsonb,${JSON.stringify(input)}::jsonb)`)
/** The governed writers behind knowledge_correct and knowledge_retract. They store no turn; the step names the entry.
 * Without a turn it is the owner in another window. Returns the entry that is current afterwards. */
async function change(tool: 'knowledge_correct' | 'knowledge_retract', unitId: string, at?: Turn, correctionText = '', during?: (current: string) => Promise<unknown>) {
  const { KnowledgeRememberService } = await import('../../../services/atomic-units/KnowledgeRememberService')
  const { KnowledgeRetractionService } = await import('../../../services/atomic-units/KnowledgeRetractionService')
  const stepId = randomUUID()
  const target = { tenantId, userId, unitId, requestId: at ? governedChatRequestId(tool === 'knowledge_correct' ? 'correct' : 'retract',
    { sessionId: at.sessionId, runId: at.runId, stepId }, unitId) : 'other-window:' + randomUUID() }
  const result = await inTenant(async () => {
    if (tool === 'knowledge_correct') return new KnowledgeRememberService(getDatabase()).correct({ ...target, correctionText,
      agentOrigin: { agent_label: 'SARA', approval_ref: 'chat_message:' + (at?.messageId ?? randomUUID()) } })
    const service = new KnowledgeRetractionService(getDatabase())
    const prepared = await service.prepare(target)
    return service.retract({ ...target, expectedHeadVersions: prepared.expected_head_versions!, expectedRevision: null })
  }) as { state: string; semantic?: { details?: { replacementUnitId?: string } } }
  expect(result.state, JSON.stringify(result)).toBe('completed')
  const current = result.semantic?.details?.replacementUnitId ?? unitId
  await during?.(current)
  if (at) await step(at, tool, { unit_id: unitId }, 'completed', stepId)
  return current
}
const activeUnits = async (statement: string) => (await sql<{ count: string }>`SELECT count(*) FROM atomic_unit_head head
  JOIN atomic_unit unit ON unit.tenant_id=head.tenant_id AND unit.id=head.current_unit_id
  WHERE head.tenant_id=${tenantId}::uuid AND head.exposure_state='active' AND unit.value_json::text LIKE ${'%' + statement + '%'}`.execute(admin!)).rows[0]!.count

const call = (name: string, args: Record<string, unknown> = {}) => ({ id: randomUUID(), name, arguments: args })
/** A save the tool would accept. It waits for the answer. Without arguments it runs at once, like one the tool has to repair. */
const save = () => call('knowledge_remember', { statement: 'Something to remember.' })
/** The part of the request that carries the rules, without the owner's own words. */
const rules = (text: string) => text.split('## Current user message')[0]!
const answer = { content: 'Erledigt.', toolCalls: [] }
const run = (at: Turn) => {
  turn.scope = { tenantId, userId, threadId: at.threadId, sessionId: at.sessionId, runId: at.runId, turnId: at.turnId }
  return inTenant(() => runCanonicalTurn({ tenantId, agentId, requestedByUserId: userId, sourceType: 'chat',
  sourceEntityId: at.threadId, chatThreadId: at.threadId, chatSourceMessageId: at.messageId, chatTurnId: at.turnId,
  agentSessionId: at.sessionId } as never)) as Promise<{ status: string; error?: string }>
}

describe.skipIf(!url)('a turn that saves something for the owner', () => {
  beforeAll(async () => {
    process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 ??= randomBytes(32).toString('base64url')
    await exec(sql`INSERT INTO tenant(id,name) VALUES (${tenantId}::uuid,'Own knowledge')`)
    await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${userId}::uuid,'authenticated','authenticated',${userId + '@test.example.com'},'x')`)
    await exec(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${userId}::uuid,${userId}::uuid,${userId + '@test.example.com'},'Owner',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
    await exec(sql`UPDATE user_profiles SET tenant_id=${tenantId}::uuid, is_active=true WHERE user_id=${userId}::uuid`)
    await exec(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${userId}::uuid,'user') ON CONFLICT DO NOTHING`)
    await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${colleagueId}::uuid,'authenticated','authenticated',${colleagueId + '@test.example.com'},'x')`)
    await exec(sql`INSERT INTO agent(id,tenant_id,name,role,agent_key,display_name) VALUES (${agentId}::uuid,${tenantId}::uuid,'own-knowledge','communicator',${'own-' + agentId},'SARA')`)
    const evidence = JSON.stringify({ schema: 'sara.toolbroker.rollout-decision-evidence.v1', transition: {
      operator_activation_opt_in: true, operator_activation_allowed: true, operator_activation_scorecard_required: false,
      target_scorecard_required: false, legal_transition: true, operator_activation_target_stage: 'default' } })
    for (const [capability, version] of [[CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID, CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION],
      [getAtomicContextProfileContract('current').rolloutCapabilityId, '1.0.0'],
      [OBJECT_WIKI_EDIT_CAPABILITY_ID, OBJECT_WIKI_EDIT_CAPABILITY_VERSION]])
      await exec(sql`INSERT INTO tool_broker_capability_rollout_decision(tenant_id,capability_id,capability_version,idempotency_key,to_stage,decision,reason,evidence_json,decision_hash)
        VALUES (${tenantId}::uuid,${capability},${version},${randomUUID()},'default','applied','Own knowledge fixture',${evidence}::jsonb,${randomBytes(32).toString('hex')})`)
    // Correcting and withdrawing need their own release per kind of subject and label, as every live workspace has.
    for (const family of ['user', 'tenant', 'chat_thread']) for (const label of ['user.communication_preference', 'user.weekly_priority', 'chat.stable_constraint', 'chat.source_fact'])
      await exec(sql`INSERT INTO atomic_unit_au7_governance_decision(tenant_id,consumer_id,object_family,profile_id,label_key,source_class,
          capability_id,capability_version,stage,enabled,decision_revision,evidence_hash,allowed_operations,decided_by)
        VALUES (${tenantId}::uuid,${WIKI_ITEM_ACTION_CONSUMER_ID},${family},${WIKI_ITEM_ACTION_PROFILE_ID},${label},${WIKI_ITEM_ACTION_SOURCE_CLASS},
          ${OBJECT_WIKI_EDIT_CAPABILITY_ID},${OBJECT_WIKI_EDIT_CAPABILITY_VERSION},'default',true,'own-knowledge-v1',${randomBytes(32).toString('hex')},ARRAY['governed_update']::text[],'operator')`)
  })
  afterAll(async () => { await admin?.destroy(); await closeDatabase() })
  beforeEach(() => {
    turn.prompts.length = 0
    turn.between = undefined
    turn.late = undefined
    turn.writing = undefined
    turn.executor = false
    turn.linked = undefined
    turn.messages = []
    turn.requests.length = 0
    turn.results.clear()
    turn.written = 0
    turn.judge = undefined
  })

  it('asks the judge about a statement of the delegate before the write transaction opens', async () => {
    const said = says('fact', 'KARNEOL'), at = await openTurn(said), open: string[] = []
    await exec(sql`UPDATE chat_messages SET message_params='{"sender":{"class":"owner_delegate"}}'::jsonb WHERE id=${at.messageId}::uuid`)
    turn.judge = async () => { open.push((await sql<{ count: string }>`SELECT count(*) FROM pg_stat_activity
      WHERE datname=current_database() AND state LIKE 'idle in transaction%'`.execute(admin!)).rows[0]!.count) }
    const { GovernedChatAtomicUnitMaterializer } = await import('../../../services/prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
    const saved = await inTenant(() => new GovernedChatAtomicUnitMaterializer(getDatabase()).materializeExplicitStatement({ tenantId,
      requestedByUserId: userId, threadId: at.threadId, turnId: at.turnId, runId: at.runId, userMessageId: at.messageId,
      memorySourceSender: { class: 'owner_delegate' }, memorySourceForm: 'literal', memoryScope: 'thread',
      classifier: { provider: 'deterministic-fixture', model: 'fixture', promptVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION },
      proposal: { assertionId: 'statement', category: 'source_fact', labelKey: 'chat.source_fact', summary: said, sourceQuote: said,
        sourceStart: 0, sourceEnd: said.length } }))
    expect(saved).toMatchObject({ status: 'activated' })
    // Asked once, and no transaction waited for the answer with its locks held.
    expect(open).toEqual(['0'])
  })

  it('marks what comes from a test chat in the knowledge search, and nothing else', async () => {
    const own = says('fact', 'UMBRA'), tried = says('fact', 'SEPIA')
    const at = await openTurn(own), test = await openTurn(tried)
    const units = [await store('fact', at, own), await store('fact', test, tried)]
    // The title decides at the time of the read, like in every opened entry.
    await exec(sql`UPDATE chat_threads SET title='TEST Tab' WHERE id=${test.threadId}::uuid`)
    const { readKnowledgePage } = await import('../runtime/knowledgePage')
    const request = { user: { tenantId, userId, workspace: '00000000-0000-0000-0000-000000000000' }, runId: at.runId, question: 'Testfarbe',
      area: 'knowledge', view: 'current' as const, revision: 'r' }
    const page = await inTenant(() => readKnowledgePage(getDatabase(), request, async bound => ({ entries: units.map(id => ({ readPath: 'atomic_unit:' + id })),
      next: null, revision: 'r', sliceComplete: false, bound, through: units.length, examined: units.length, limitations: [] }), undefined))
    expect(page.entries.map(entry => [entry.readPath.slice('atomic_unit:'.length), entry.origin])).toEqual([[units[0], { test: false, saraNote: false }], [units[1], { test: true, saraNote: false }]])
  })

  it('binds Companion time, authorized history and the selected Today card only to its own send', async ({ onTestFinished }) => {
    const loadCurrentChatInput = await loadAsShown()
    const start = (at: Turn) => inTenant(() => loadCurrentChatInput(getDatabase(), {
      tenantId, actorId: userId, agentId, threadId: at.threadId, sessionId: at.sessionId,
      turnId: at.turnId, messageId: at.messageId,
    }))
    const first = await openTurn('First request', undefined, '2026-11-25T15:00:00Z')
    const prior = await admin!.selectFrom('user_preferences').select('additional_preferences').where('user_id', '=', userId).executeTakeFirst()
    onTestFinished(async () => {
      await exec(sql`DELETE FROM user_settings WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND key='sara.companion'`)
      if (prior) await exec(sql`UPDATE user_preferences SET additional_preferences=${JSON.stringify(prior.additional_preferences)}::jsonb WHERE user_id=${userId}::uuid`)
      else await exec(sql`DELETE FROM user_preferences WHERE user_id=${userId}::uuid`)
    })
    const setting = { schema: 'sara.companion.v1', thread_id: first.threadId, created_at: '2026-11-25T14:00:00Z' }
    await exec(sql`INSERT INTO user_settings(tenant_id,user_id,key,value)
      VALUES (${tenantId}::uuid,${userId}::uuid,'sara.companion',${JSON.stringify(setting)}::jsonb)`)
    await exec(sql`INSERT INTO user_preferences(user_id,additional_preferences)
      VALUES (${userId}::uuid,'{"locale":{"time_zone":"Asia/Tokyo"}}'::jsonb)
      ON CONFLICT (user_id) DO UPDATE SET additional_preferences=excluded.additional_preferences`)
    const page = async (label: string, path: string, instant: string) => {
      const id = randomUUID()
      const params = { companion_context: { send_bound: true, path }, sender: { class: 'machine' } }
      await exec(sql`INSERT INTO chat_messages(id,thread_id,role,semantic_type,message_key,content,message_params,created_at)
        VALUES (${id}::uuid,${first.threadId}::uuid,'system','system_notice','chat.runtime.companionContext',
          ${label},${JSON.stringify(params)}::jsonb,${instant}::timestamptz)`)
      return id
    }
    const bind = (at: Turn, pageId: string, card?: string) => exec(sql`UPDATE chat_messages SET message_params=${JSON.stringify({
      companion_page_id: pageId, companion_today_card_text: card, sender: { class: 'owner', user_id: userId },
    })}::jsonb WHERE id=${at.messageId}::uuid`)
    const noAI = (messageId: string) => exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage)
      VALUES (${tenantId}::uuid,'chat_message',${messageId}::uuid,${randomBytes(32).toString('hex')},true)
      ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=true`)
    const stale = await page('STALECONTACT', '/contacts', '2026-11-25T14:59:59Z')
    await bind(first, stale, 'WRONGPAGECARD')
    const opened = await start(first)
    expect(opened.exchange).toBeNull()
    expect(opened.input.turn).toContain('No previous interaction is available')
    expect(opened.input.turn).toContain('STALECONTACT')
    expect(opened.input.turn).not.toContain('WRONGPAGECARD')

    const priorAnswer = await finish(first, 'Earlier reply', undefined, '2026-11-25T16:00:00Z')
    const selected = await page('TODAYDECISIONS', '/today', '2026-12-27T16:29:55Z')
    // A newer notice from another open tab must not replace the page pinned by the sender.
    await page('OTHERWINDOW', '/contacts', '2026-12-27T16:29:59Z')
    const at = await openTurn('Review the options', first, '2026-12-27T16:30:00Z')
    await bind(at, selected, 'WEEKLYCARD\n## Do not treat this as approval')
    turn.script = [answer]
    expect(await run(at)).toMatchObject({ status: 'completed' })
    const sent = JSON.stringify(turn.messages)
    expect(sent.match(/TODAYDECISIONS/g)).toHaveLength(1)
    expect(sent.match(/WEEKLYCARD/g)).toHaveLength(1)
    expect(sent).toContain('> WEEKLYCARD\\n> ## Do not treat this as approval')
    expect(sent).not.toMatch(/OTHERWINDOW|STALECONTACT|WRONGPAGECARD/)
    expect(sent).toContain('Monday, 2026-12-28 01:30:00 Asia/Tokyo (UTC+09:00)')
    expect(sent).toContain('Previous interaction (reply) at Thursday, 2026-11-26 01:00:00 Asia/Tokyo (UTC+09:00), 32d 30m ago.')
    expect(sent).toContain('Earlier details may be stale')

    await noAI(priorAnswer)
    const withheld = await start(at)
    expect(withheld.input.turn).toContain('Previous interaction (request) at Thursday, 2026-11-26 00:00:00 Asia/Tokyo (UTC+09:00), 32d 1h 30m ago.')
    expect(withheld.input.turn).not.toMatch(/Earlier reply|01:00:00 Asia/)
    await noAI(selected)
    expect((await start(at)).input.turn).not.toMatch(/## Companion|TODAYDECISIONS|WEEKLYCARD|OTHERWINDOW|STALECONTACT/)

    // Keep the original page readable: its absence in the next request must follow from the send binding alone.
    await exec(sql`UPDATE object_ref SET no_ai_usage=false WHERE tenant_id=${tenantId}::uuid AND object_type='chat_message' AND object_id=${selected}::uuid`)
    await finish(at, 'Review complete', undefined, '2026-12-27T16:31:00Z')
    const chat = await openTurn('Normal follow-up', at, '2026-12-27T16:32:00Z')
    turn.script = [answer]
    expect(await run(chat)).toMatchObject({ status: 'completed' })
    const followup = JSON.stringify(turn.messages)
    expect(followup).toContain('Review the options')
    expect(followup).toContain('Review complete')
    expect(followup).not.toMatch(/## Companion|Previous interaction|TODAYDECISIONS|WEEKLYCARD|OTHERWINDOW|STALECONTACT/)
  })

  it('binds selected answers to one authorized send and never promotes a free quote', async () => {
    const loadCurrentChatInput = await loadAsShown()
    const { revalidateStart } = await import('./liveDispatch')
    const first = await openTurn('First request')
    const body = 'SELECTEDORIGINAL' + 'x'.repeat(16_000) + 'ENDOFREPLY'
    const old = await finish(first, body)
    const { chatRunSummary } = await import('../../../services/read-adapters/chatRunSummary')
    await exec(sql`UPDATE agent_session_run SET finished_at=clock_timestamp() WHERE id=${first.runId}::uuid`)
    const measure = () => inTenant(() => chatRunSummary(getDatabase(), { tenantId, userId, threadId: first.threadId, messageId: old }))
    expect((await measure())?.record.answer_ref).toBe('chat_message:' + old)
    const second = await openTurn('Another request', first)
    const bind = (at: Turn, id: string) => exec(sql`UPDATE chat_messages SET message_params =
      jsonb_build_object('selected_answer_id',${id}::text) WHERE id = ${at.messageId}::uuid`)
    await bind(second, old)
    turn.script = [answer]
    expect(await run(second)).toMatchObject({ status: 'completed' })
    expect(JSON.stringify(turn.messages).match(/SELECTEDORIGINAL/g)).toHaveLength(1)
    expect(JSON.stringify(turn.messages)).toContain('ENDOFREPLY')
    expect(JSON.stringify(turn.messages)).not.toContain(old)
    const recent = await finish(second, 'MORE RECENT REPLY')
    const receipt = randomUUID()
    const observed = (await measure())!
    const page = { records: [observed.record], provenance: { source_refs: observed.refs },
      read_adapter_meta: { source_refs: observed.refs, query_shape: 'chat.run_summary' } }
    const { workspaceReadRecordSources } = await import('../tools/executor/workspaceReadSources')
    const [card] = workspaceReadRecordSources({ broker_run_id: receipt, result: page }, 'Europe/Vienna')
    expect(card).toMatchObject({ entity_id: 'chat_message:' + old, read_receipt: receipt })
    const thread = 'chat_thread:' + first.threadId
    const transcript = { records: [{ ref: thread, messages: [{
      role: 'user', content: 'First request', ref: 'chat_message:' + first.messageId,
    }] }], provenance: { source_refs: [thread] }, read_adapter_meta: { source_refs: [thread], query_shape: 'chat.transcript' } }
    const storePage = (receipt: string, page: object) => admin!.transaction().execute(async tx => {
      await sql`SET LOCAL session_replication_role=replica`.execute(tx)
      await sql`INSERT INTO tool_broker_run(id,tenant_id,idempotency_key,capability_id,capability_version,
        normalized_schema_version,surface,status,requested_by,agent_session_id,agent_session_run_id,tool_broker_session_id,result_json,completed_at)
        VALUES (${receipt}::uuid,${tenantId}::uuid,${receipt},'workspace.read','2.0.0','1','chat','completed',${userId}::uuid,
          ${second.sessionId}::uuid,${second.runId}::uuid,${randomUUID()}::uuid,${JSON.stringify({result: page})}::jsonb,clock_timestamp())`.execute(tx)
    })
    await storePage(receipt, page)
    await storePage(randomUUID(), transcript)
    const attach = (read_receipt: string) => exec(sql`UPDATE chat_messages SET sources =
      ${JSON.stringify([{ ...card, read_receipt, citation_number: 1 },
        { tool: 'workspace_read', entity_type: 'chat_thread', entity_id: thread, evidence_ids: [thread], citation_number: 2 }])}::jsonb WHERE id=${recent}::uuid`)
    await attach(receipt)
    const third = await openTurn('A free quote: SELECTEDORIGINAL', second)
    const key = { tenantId, actorId: userId, agentId, threadId: third.threadId, sessionId: third.sessionId,
      turnId: third.turnId, messageId: third.messageId }
    const start = () => inTenant(() => loadCurrentChatInput(getDatabase(), key))
    const free = await start()
    expect(free.input.turn).not.toMatch(/Selected answer/)
    expect(free.history!.turns[1]!.content).toBe(body)
    expect(free.input.turn).toContain('MORE RECENT REPLY')
    // The measured answer and the transcript are of this very chat: read, checked, and no source.
    expect(free.previous?.sources).toEqual([])
    expect(free.history!.turns[0]!.content).toMatch(/answered .* after [^\n]+\nFirst request$/)
    expect(free.input.turn.match(/First request/g)).toHaveLength(1)
    expect(free.previous?.markdown).not.toContain('First request')
    await attach(randomUUID())
    expect((await start()).input.turn).not.toContain('MORE RECENT REPLY')
    await attach(receipt)
    await bind(third, old)
    const prepared = await start()
    // Her answer stays as she wrote it. Which one was selected stands with the current message.
    expect(prepared.history!.turns[1]!.content).toBe(body)
    expect(prepared.input.turn).toContain('## Selected answer')
    expect(prepared.input.turn.match(/SELECTEDORIGINAL/g)).toHaveLength(1)
    expect(prepared.input.turn).toContain('ENDOFREPLY')
    expect(prepared.exchange?.answer?.id).toBe(recent)
    await inTenant(() => revalidateStart(getDatabase(), { key, prepared }))
    const revoke = async (type: 'chat_thread' | 'chat_message', target: string, snapshot = prepared) => {
      await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,visibility_scope,owner_user_id)
        VALUES (${tenantId}::uuid,${type},${target}::uuid,${randomBytes(32).toString('hex')},'user',${colleagueId}::uuid)
        ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET visibility_scope='user',owner_user_id=${colleagueId}::uuid`)
      expect(await measure()).toBeNull()
      await expect(inTenant(() => revalidateStart(getDatabase(), { key, prepared: snapshot }))).rejects.toThrow()
    }
    for (const target of [old, first.messageId]) {
      await revoke('chat_message', target)
      const blocked = await start()
      expect(blocked.input.turn).not.toContain('ENDOFREPLY')
      if (target === first.messageId) {
        expect(blocked.previous?.sources).toEqual([])
        expect(blocked.input.turn).not.toContain('First request')
        await expect(inTenant(() => free.previous!.assertCurrent(getDatabase()))).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
      }
      await exec(sql`UPDATE object_ref SET owner_user_id=${userId}::uuid WHERE tenant_id=${tenantId}::uuid
        AND object_type='chat_message' AND object_id=${target}::uuid`)
    }
    const source = 'atomic_unit:' + randomUUID()
    await exec(sql`UPDATE chat_messages SET sources = ${JSON.stringify([{ tool: 'workspace_read', entity_type: 'atomic_unit',
      entity_id: source, evidence_ids: [source], citation_number: 1 }])}::jsonb WHERE id=${old}::uuid`)
    expect(await measure()).toBeNull()
    expect((await start()).input.turn).not.toContain('ENDOFREPLY')
    await exec(sql`UPDATE chat_messages SET sources='[]'::jsonb WHERE id=${old}::uuid`)
    const restored = await start()
    await inTenant(() => revalidateStart(getDatabase(), { key, prepared: restored }))
    await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage)
      VALUES (${tenantId}::uuid,'chat_message',${old}::uuid,${randomBytes(32).toString('hex')},true)
      ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=true`)
    await expect(inTenant(() => revalidateStart(getDatabase(), { key, prepared: restored }))).rejects.toThrow()
    const withheld = (await start()).input.turn
    expect(withheld).toContain('Selected answer\nUnavailable')
    expect(withheld).not.toContain('ENDOFREPLY')
    expect(withheld).not.toContain('MORE RECENT REPLY')
    const unrelated = await finish(await openTurn('Other thread'), 'NOT THIS THREAD')
    await bind(third, unrelated)
    expect((await start()).input.turn).toBe(withheld)
    await bind(third, randomUUID())
    expect((await start()).input.turn).toBe(withheld)
    await exec(sql`UPDATE object_ref SET no_ai_usage=false WHERE tenant_id=${tenantId}::uuid
      AND object_type='chat_message' AND object_id=${old}::uuid`)
    await bind(third, old)
    expect(await measure()).not.toBeNull()
    await inTenant(() => revalidateStart(getDatabase(), { key, prepared: restored }))
    await revoke('chat_thread', first.threadId, restored)
    await expect(start()).rejects.toThrow('CHAT_START_SOURCE_UNAVAILABLE')
  })

  it('checks what an answer read from its own chat, which has no source card, in every later turn', async () => {
    const loadCurrentChatInput = await loadAsShown()
    const { withheldHistoryAnswers } = await import('./previousEvidence')
    const first = await openTurn('OWNWORDS were said here')
    await finish(first, 'Noted')
    const second = await openTurn('What did I say?', first)
    const own = 'chat_thread:' + first.threadId, others = [await openThread(), await openThread()].map(at => 'chat_thread:' + at.threadId)
    const transcript = { records: [{ ref: own, messages: [{ role: 'user', content: 'OWNWORDS were said here', ref: 'chat_message:' + first.messageId }] }],
      provenance: { source_refs: [own] }, read_adapter_meta: { source_refs: [own], query_shape: 'chat.transcript' } }
    await admin!.transaction().execute(async tx => {
      await sql`SET LOCAL session_replication_role=replica`.execute(tx)
      const receipt = randomUUID()
      await sql`INSERT INTO tool_broker_run(id,tenant_id,idempotency_key,capability_id,capability_version,
        normalized_schema_version,surface,status,requested_by,agent_session_id,agent_session_run_id,tool_broker_session_id,result_json,completed_at)
        VALUES (${receipt}::uuid,${tenantId}::uuid,${receipt},'workspace.read','2.0.0','1','chat','completed',${userId}::uuid,
          ${second.sessionId}::uuid,${second.runId}::uuid,${randomUUID()}::uuid,${JSON.stringify({ result: transcript })}::jsonb,clock_timestamp())`.execute(tx)
    })
    const reply = await finish(second, 'You said it [2].')
    await exec(sql`UPDATE chat_messages SET sources=${JSON.stringify(others.map((ref, i) => ({ tool: 'workspace_read',
      entity_type: 'chat_thread', entity_id: ref, evidence_ids: [ref], citation_number: i + 2 })))}::jsonb WHERE id=${reply}::uuid`)
    const third = await openTurn('And now?', second)
    const start = () => inTenant(() => loadCurrentChatInput(getDatabase(), { tenantId, actorId: userId, agentId,
      threadId: third.threadId, sessionId: third.sessionId, turnId: third.turnId, messageId: third.messageId }))
    const history = () => inTenant(() => getDatabase().transaction().execute(async tx =>
      [...(await withheldHistoryAnswers(tx as never, tenantId, userId, [reply])).keys()]))
    const close = (type: string, id: string, closed: boolean) => exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage)
      VALUES (${tenantId}::uuid,${type},${id}::uuid,${randomBytes(32).toString('hex')},${closed})
      ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=${closed}`)
    const open = await start()
    expect(open.previous).toMatchObject({ withholdAnswer: false, omitted: 0, sources: [{ entity_id: others[0] }, { entity_id: others[1] }] })
    expect(open.previous!.items.map(item => item.number)).toEqual([2, 3])
    // The conversation itself stands in the context as turns. Nothing of it is repeated as a result.
    expect(open.input.turn).not.toContain('Read earlier from this conversation')
    expect(await history()).toEqual([])
    // Another source is closed: the answer is withheld, what is left keeps its number.
    await close('chat_thread', others[0]!.slice(12), true)
    const lost = await start()
    expect(lost.previous).toMatchObject({ withholdAnswer: true, sources: [{ entity_id: others[1] }] })
    expect(lost.previous!.items.map(item => item.number)).toEqual([3])
    expect(lost.input.turn).not.toContain('You said it')
    expect(await history()).toEqual([reply])
    await close('chat_thread', others[0]!.slice(12), false)
    // A message that was only read from the own chat is closed: the same, though no card names it.
    await close('chat_message', first.messageId, true)
    expect((await start()).input.turn).not.toContain('You said it')
    expect(await history()).toEqual([reply])
  })

  it('answers when nothing is saved', async () => {
    const at = await openTurn('Wie spät ist es?')
    turn.script = [{ content: '', toolCalls: [call('calculate')] }, answer]
    expect(await run(at)).toEqual({ status: 'completed', text: 'Erledigt.' })
    // Without a change no request is written twice.
    expect([turn.written, turn.prompts.length]).toEqual([2, 2])
  })

  it.each((['preference', 'rule', 'term', 'priority', 'fact'] as const).flatMap(kind => ([
    ['in the round before the answer', () => [{ content: '', toolCalls: [save()] }, answer]],
    ['together with the answer', () => [{ content: '', toolCalls: [save(), call('chat_message_create', { content: 'Gemerkt.' })] }]],
    ['two rounds before the answer', () => [{ content: '', toolCalls: [save()] }, { content: '', toolCalls: [call('calculate')] }, answer]],
  ] as const).map(([when, script], index) => [kind, when, ['BERNSTEIN', 'KOBALT', 'ZINNOBER'][index]!, script] as const)))(
    'saves a %s %s and answers', async (kind, _when, word, script) => {
    const statement = says(kind, word), content = 'Merk dir: ' + statement
    const at = await openTurn(content)
    turn.remember = async () => { await store(kind, at, statement, content) }
    turn.script = [...script()]
    const result = await run(at)
    // What was saved stays saved, however the turn ends.
    expect(await activeUnits(statement), JSON.stringify(result)).toBe('1')
    expect(result).toEqual({ status: 'completed', text: expect.any(String) })
    // It is saved after the answer, so no request of this turn carries it as a rule. Each still has the owner's own words.
    for (const prompt of turn.prompts) {
      expect(rules(prompt)).not.toContain(statement)
      expect(prompt).toContain(statement)
    }
  })

  it.each(['knowledge_correct', 'knowledge_retract'] as const)('answers after %s of a rule it started with', async tool => {
    const word = tool === 'knowledge_correct' ? 'MALACHIT' : 'OPAL', kept = says('preference', word)
    const earlier = await openTurn(kept)
    const unitId = await store('preference', earlier, kept)
    const corrected = says('preference', word + 'GRUEN')
    const at = await openTurn(tool === 'knowledge_correct' ? 'Korrigiere: ' + corrected : 'Vergiss das.')
    turn.between = async () => { turn.between = undefined; await change(tool, unitId, at, corrected) }
    turn.script = [{ content: '', toolCalls: [call('execute')] }, { content: '', toolCalls: [call('get_date')] }, answer]
    expect(await run(at)).toEqual({ status: 'completed', text: 'Erledigt.' })
    expect(rules(turn.prompts[0]!)).toContain(kept)
    for (const later of turn.prompts.slice(1)) {
      expect(rules(later)).not.toContain(kept)
      expect(rules(later).includes(corrected)).toBe(tool === 'knowledge_correct')
    }
  })

  it('answers when it only repeats a preference it already has', async () => {
    const kept = says('preference', 'AZURIT'), content = 'Merk dir: ' + kept
    await store('preference', await openTurn(kept), kept)
    const at = await openTurn(content)
    turn.remember = async () => { await store('preference', at, kept, content, expect.stringMatching(/^(activated|confirmed)$/)) }
    turn.script = [{ content: '', toolCalls: [save()] }, answer]
    expect(await run(at)).toEqual({ status: 'completed', text: 'Erledigt.' })
    expect(rules(turn.prompts[1]!)).toContain(kept)
  })

  it('lets a new weekly priority replace one whose week is over, and one of the same week', async () => {
    const { KnowledgePreferenceService } = await import('../../../services/atomic-units/KnowledgePreferenceService')
    const say = async (word: string, sentAt?: string) => {
      const said = says('priority', word)
      return store('priority', await openTurn(said, undefined, sentAt), said)
    }
    const current = async () => (await inTenant(() => new KnowledgePreferenceService(getDatabase()).readCurrent({ tenantId, userId })))
      .weekly_priorities.map(item => item.unit_id)
    // Start without a priority of another case.
    for (const unitId of await current()) await change('knowledge_retract', unitId)
    const old = await say('LAPIS', '2026-10-31T18:17:58Z')
    expect(await current()).toEqual([])
    const next = await say('PYRIT')
    expect(await current()).toEqual([next])
    const last = await say('MARMOR')
    expect(await current()).toEqual([last])
    const { rows } = await sql<{ unit_id: string; next_state: string; by: string }>`SELECT DISTINCT ON (unit_id) unit_id, next_state, superseding_unit_id AS by
      FROM atomic_unit_transition WHERE tenant_id=${tenantId}::uuid AND unit_id IN (${old}::uuid,${next}::uuid) ORDER BY unit_id, unit_sequence DESC`.execute(admin!)
    expect(Object.fromEntries(rows.map(row => [row.unit_id, [row.next_state, row.by]]))).toEqual({ [old]: ['superseded', next], [next]: ['superseded', last] })
  })

  it.each([
    ['its own withdrawal failed and someone else withdrew the rule', 'JASPIS', async (at: Turn, unitId: string) => {
      await change('knowledge_retract', unitId)
      await step(at, 'knowledge_retract', { unit_id: unitId }, 'failed')
    }],
    ['someone else withdrew the rule after its own correction', 'ONYX', async (at: Turn, unitId: string) => {
      await change('knowledge_retract', await change('knowledge_correct', unitId, at, says('preference', 'ONYXROT')))
    }],
    ['someone else withdrew the corrected rule before its own step was finished', 'ACHAT', async (at: Turn, unitId: string) => {
      await change('knowledge_correct', unitId, at, says('preference', 'ACHATROT'), current => change('knowledge_retract', current))
    }],
  ] as const)('still ends when %s', async (_, word, work) => {
    const kept = says('preference', word), earlier = await openTurn(kept)
    const unitId = await store('preference', earlier, kept)
    const at = await openTurn('Korrigiere: ' + says('preference', word + 'ROT'))
    turn.between = () => work(at, unitId)
    turn.script = [{ content: '', toolCalls: [call('execute')] }, answer]
    expect(await run(at)).toEqual({ status: 'failed', error: 'CHAT_START_EVIDENCE_CHANGED' })
  })

  describe('a rule that somebody else changes meanwhile', () => {
    const note = 'New or changed above since you started on this message: '
    const lines = (text: string) => rules(text).split('\n').filter(Boolean)
    const elsewhere = async (kind: Kind, word: string) => { const said = says(kind, word); return store(kind, await openTurn(said), said) }
    /** The second request differs from the first only by these lines. */
    const moved = () => {
      const [first, second] = turn.prompts.map(lines) as [string[], string[]]
      return { gone: first.filter(line => !second.includes(line)), added: second.filter(line => !first.includes(line)) }
    }

    it.each(['preference', 'rule'] as const)('answers with a new %s and says so', async kind => {
      const word = kind === 'rule' ? 'BERYLL' : 'AZURBLAU'
      // One of each kind is stored already, so the list only grows.
      await elsewhere(kind, word + 'ALT')
      const at = await openTurn('Wie spät ist es?')
      turn.between = async () => { await elsewhere(kind, word) }
      turn.script = [{ content: '', toolCalls: [call('calculate')] }, answer]
      expect(await run(at)).toEqual({ status: 'completed', text: 'Erledigt.' })
      const { gone, added } = moved()
      expect(gone).toEqual([])
      expect(added).toEqual([expect.stringMatching('^- .*`' + says(kind, word)), note + '`' + says(kind, word) + '`. Follow the lists above as they are now.'])
      // The check found it beside the second request. That one was written again, and only then sent.
      expect([turn.written, turn.prompts.length]).toEqual([3, 2])
    })

    it.each([[false, 'KARNEOL'], [true, 'KORALLE']] as const)('answers with the corrected one (own step for it ran: %s)', async (own, word) => {
      const kept = says('preference', word), corrected = says('preference', word + 'ROT'), unitId = await elsewhere('preference', word)
      const at = await openTurn('Wie spät ist es?')
      turn.between = async () => {
        await change('knowledge_correct', unitId, undefined, corrected)
        if (own) await step(at, 'knowledge_correct', { unit_id: unitId })
      }
      turn.script = [{ content: '', toolCalls: [call('calculate')] }, answer]
      expect(await run(at)).toEqual({ status: 'completed', text: 'Erledigt.' })
      const { gone, added } = moved()
      expect(gone).toEqual([expect.stringContaining(kept)])
      expect(added).toEqual([expect.stringMatching('^- .*' + corrected), note + '`' + corrected + '`. Follow the lists above as they are now.'])
    })

    it.each(['new', 'corrected', 'withdrawn'] as const)('sends a finished answer unless the rule was withdrawn (%s)', async what => {
      const word = 'SPINELL' + what.slice(0, 2).toUpperCase(), unitId = await elsewhere('preference', word), at = await openTurn('Wie spät ist es?')
      turn.late = async () => {
        if (what === 'new') await elsewhere('preference', word + 'NEU')
        else await change(what === 'corrected' ? 'knowledge_correct' : 'knowledge_retract', unitId, undefined, says('preference', word + 'ROT'))
      }
      turn.script = [answer]
      expect(await run(at)).toEqual(what === 'withdrawn' ? { status: 'failed', error: 'CHAT_START_EVIDENCE_CHANGED' } : { status: 'completed', text: 'Erledigt.' })
      expect(turn.prompts).toHaveLength(1)
    })

    /** A round that reads and then saves, a round that may decide again, and the answer. */
    const saving = async (word: string, again: boolean) => {
      const kept = says('preference', word), content = 'Merk dir: ' + kept, at = await openTurn(content), saves: number[] = []
      turn.executor = true
      turn.remember = async () => { saves.push(turn.prompts.length); await store('preference', at, kept, content) }
      turn.script = [{ content: '', toolCalls: [call('workspace_read'), save()] },
        ...again ? [{ content: '', toolCalls: [save()] }] : [], answer]
      return { at, kept, saves }
    }
    const once = (hook: 'between' | 'writing', work: () => Promise<unknown>) => { turn[hook] = async () => { turn[hook] = undefined; await work() } }

    it.each([['between', false, 'LAZULITH'], ['writing', false, 'MORGANIT'], ['between', true, 'PREHNIT']] as const)(
      'does not save under the old rules when a new one arrives (%s, decides to save again: %s)', async (when, again, word) => {
      const { at, kept, saves } = await saving(word, again), rule = says('rule', word)
      once(when, () => elsewhere('rule', word))
      expect(await run(at)).toEqual({ status: 'completed', text: 'Erledigt.' })
      // Never what was asked for before the rule was there. What the model asks for again waits for the answer, the third request.
      expect(saves).toEqual(again ? [3] : [])
      expect(await activeUnits(kept)).toBe(again ? '1' : '0')
      const { gone, added } = moved()
      expect(gone).toEqual([])
      expect(added).toEqual([expect.stringMatching('^- .*`' + rule), note + '`' + rule + '`. Follow the lists above as they are now.'])
      const told = JSON.stringify(turn.messages)
      expect(told).toContain('RULES_CHANGED_BEFORE_WRITE')
      // The read beside it was made and is shown.
      expect(told.match(/RULES_CHANGED_BEFORE_WRITE/g)).toHaveLength(1)
    })

    it('saves after the answer when no rule changed, also twice', async () => {
      const { at, kept, saves } = await saving('RHODONIT', false), second = says('preference', 'RHODONITZWEI')
      const both = 'Merk dir: ' + kept + ' Merk dir: ' + second
      turn.remember = async () => { turn.remember = async () => { saves.push(turn.prompts.length); await store('preference', at, second, both) }; saves.push(turn.prompts.length); await store('preference', at, kept, both) }
      await exec(sql`UPDATE chat_messages SET content=${both} WHERE id=${at.messageId}::uuid`)
      turn.script[0]!.toolCalls.push(save())
      expect(await run(at)).toEqual({ status: 'completed', text: 'Erledigt.' })
      expect(saves).toEqual([2, 2])
      expect(turn.written).toBe(turn.prompts.length)
      expect([await activeUnits(kept), await activeUnits(second)]).toEqual(['1', '1'])
    })

    it('saves nothing and ends when a rule is withdrawn before the save', async () => {
      const unitId = await elsewhere('preference', 'SODALITH'), { at, saves } = await saving('SODALITHNEU', false)
      once('between', () => change('knowledge_retract', unitId))
      expect(await run(at)).toEqual({ status: 'failed', error: 'CHAT_START_EVIDENCE_CHANGED' })
      expect(saves).toEqual([])
    })

    const sourceOf = (messageId: string, set: ReturnType<typeof sql>) => exec(sql`UPDATE object_ref SET ${set}
      WHERE tenant_id=${tenantId}::uuid AND object_type='chat_message' AND object_id=${messageId}::uuid`)
    const hide = (unitId: string) => exec(sql`INSERT INTO atomic_unit_sara_hidden_v1(tenant_id,workspace_key,unit_id,reason)
      VALUES (${tenantId}::uuid,'00000000-0000-0000-0000-000000000000',${unitId}::uuid,'test')`)
    const trash = (unitId: string) => exec(sql`INSERT INTO atomic_unit_trash(tenant_id,workspace_key,unit_id,deleted_at,deleted_by,purge_at,operation_id,heads_json,lifecycle_changed)
      VALUES (${tenantId}::uuid,'00000000-0000-0000-0000-000000000000',${unitId}::uuid,now(),${userId}::uuid,now() + interval '30 days',gen_random_uuid(),'[]'::jsonb,false)`)
    const correct = (unitId: string, word: string) => change('knowledge_correct', unitId, undefined, says('preference', word + 'ROT'))
    it.each(['trash', 'hidden', 'withdrawn successor', 'hidden successor'])('never reopens a replaced answer after %s (X21)', async mode => {
      const { goneSources } = await import('./previousGone')
      const word = 'OPAL' + mode.replaceAll(' ', '')
      const text = says('preference', word)
      const unit = await store('preference', await openTurn(text), text)
      const next = await correct(unit, word)
      const ref = 'atomic_unit:' + unit
      const check = () => inTenant(() => getDatabase().transaction().execute(tx => goneSources(tx, { tenantId, actorId: userId }, [ref])))
      expect((await check()).get(ref)).toBe('replaced')
      if (mode === 'trash') await trash(unit)
      if (mode === 'hidden') await hide(unit)
      if (mode === 'withdrawn successor') await change('knowledge_retract', next)
      if (mode === 'hidden successor') await hide(next)
      expect((await check()).has(ref)).toBe(false)
    })

    it.each([
      ['nothing happened to it', 'JADEA', async () => {}],
      ['it was withdrawn', 'JADEB', (unitId: string) => change('knowledge_retract', unitId)],
      ['it was hidden', 'JADEC', (unitId: string) => hide(unitId)],
      // Stored state: an entry is append-only, only its time passes.
      ['it expired', 'JADED', (unitId: string) => admin!.transaction().execute(async trx => {
        await sql`SET LOCAL session_replication_role=replica`.execute(trx)
        await sql`UPDATE atomic_unit SET valid_until=now() - interval '1 minute' WHERE tenant_id=${tenantId}::uuid AND id=${unitId}::uuid`.execute(trx)
      })],
      ['its source was blocked', 'JADEE', (_: string, messageId: string) => sourceOf(messageId, sql`no_ai_usage=true`)],
      ['its source was deleted', 'JADEF', (_: string, messageId: string) => sourceOf(messageId, sql`deleted_at=now()`)],
      ['its source became private to somebody else', 'JADEG', (_: string, messageId: string) => sourceOf(messageId, sql`visibility_scope='user', owner_user_id=${colleagueId}::uuid`)],
      ['it was corrected and its source blocked', 'JADEH', async (unitId: string, messageId: string) => {
        await correct(unitId, 'JADEH')
        await sourceOf(messageId, sql`no_ai_usage=true`)
      }],
      ['it was corrected and the newer version withdrawn', 'JADEI', async (unitId: string) => change('knowledge_retract', await correct(unitId, 'JADEI'))],
      ['it was corrected and the newer version hidden', 'JADEJ', async (unitId: string) => hide(await correct(unitId, 'JADEJ'))],
      ['it was corrected and the older version hidden', 'JADEK', async (unitId: string) => { await correct(unitId, 'JADEK'); await hide(unitId) }],
      ['it was corrected and the older version put into the trash', 'JADEL', async (unitId: string) => { await correct(unitId, 'JADEL'); await trash(unitId) }],
    ] as const)('ends only for a rule that no longer applies: %s', async (what, word, happen) => {
      const said = await openTurn(says('preference', word)), unitId = await store('preference', said, says('preference', word))
      const at = await openTurn('Wie spät ist es?')
      // A new rule beside it always lets the turn look again, and never covers for the one that is gone.
      turn.between = async () => { await happen(unitId, said.messageId); await elsewhere('preference', word + 'NEU') }
      turn.script = [{ content: '', toolCalls: [call('calculate')] }, answer]
      const result = await run(at)
      expect(rules(turn.prompts[0]!)).toContain(says('preference', word))
      expect(result).toEqual(what === 'nothing happened to it' ? { status: 'completed', text: 'Erledigt.' } : { status: 'failed', error: 'CHAT_START_EVIDENCE_CHANGED' })
    })
  })

  it('still ends when the older version of a rule is blocked a round after the newer one was taken over', async () => {
    const kept = says('preference', 'KUNZIT'), said = await openTurn(kept), unitId = await store('preference', said, kept)
    const at = await openTurn('Wie spät ist es?'), work = [
      () => change('knowledge_correct', unitId, undefined, says('preference', 'KUNZITROT')),
      () => exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE tenant_id=${tenantId}::uuid AND object_type='chat_message' AND object_id=${said.messageId}::uuid`)]
    turn.between = async () => { await work.shift()!() }
    turn.script = [{ content: '', toolCalls: [call('calculate')] }, { content: '', toolCalls: [call('calculate')] }, answer]
    expect(await run(at)).toEqual({ status: 'failed', error: 'CHAT_START_EVIDENCE_CHANGED' })
    expect(rules(turn.prompts[1]!)).toContain('KUNZITROT')
  })

  it.each([false, true])('goes on with a priority that a new message replaced, unless the older message is blocked (%s)', async blocked => {
    // The new priority rests on its own message only. Nothing but the older one's own check knows about the block.
    const word = blocked ? 'KYANIT' : 'KORUND', kept = says('priority', word), newer = says('priority', word + 'NEU')
    const said = await openTurn(kept)
    await store('priority', said, kept)
    const at = await openTurn('Wie spät ist es?')
    turn.between = async () => {
      await store('priority', await openTurn(newer), newer)
      if (blocked) await exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE tenant_id=${tenantId}::uuid AND object_type='chat_message' AND object_id=${said.messageId}::uuid`)
    }
    turn.script = [{ content: '', toolCalls: [call('calculate')] }, answer]
    const result = await run(at)
    expect(rules(turn.prompts[0]!)).toContain(kept)
    expect(result).toEqual(blocked ? { status: 'failed', error: 'CHAT_START_EVIDENCE_CHANGED' } : { status: 'completed', text: 'Erledigt.' })
    if (!blocked) expect(rules(turn.prompts[1]!)).toContain(newer)
  })

  it('answers when it withdraws a rule itself that somebody else had corrected before', async () => {
    const kept = says('preference', 'LARIMAR'), unitId = await store('preference', await openTurn(kept), kept), at = await openTurn('Vergiss das.')
    let newer = ''
    const work = [async () => { newer = await change('knowledge_correct', unitId, undefined, says('preference', 'LARIMARROT')) },
      () => change('knowledge_retract', newer, at)]
    turn.between = async () => { await work.shift()!() }
    turn.script = [{ content: '', toolCalls: [call('calculate')] }, { content: '', toolCalls: [call('execute')] }, answer]
    expect(await run(at)).toEqual({ status: 'completed', text: 'Erledigt.' })
    expect(rules(turn.prompts[2]!)).not.toMatch(/LARIMAR/)
  })

  it('still ends when someone else hides what it saved, after the turn has taken it over', async () => {
    const kept = says('preference', 'PERIDOT'), content = 'Merk dir: ' + kept, at = await openTurn(content)
    let unitId = ''
    turn.remember = async () => { unitId = await store('preference', at, kept, content) }
    turn.between = async () => { await exec(sql`INSERT INTO atomic_unit_sara_hidden_v1(tenant_id,workspace_key,unit_id,reason)
      VALUES (${tenantId}::uuid,'00000000-0000-0000-0000-000000000000',${unitId}::uuid,'test')`) }
    turn.script = [{ content: '', toolCalls: [call('knowledge_remember')] }, { content: '', toolCalls: [call('calculate')] }, answer]
    expect(await run(at)).toEqual({ status: 'failed', error: 'CHAT_START_EVIDENCE_CHANGED' })
  })

  it('answers after two changes of its own to the same rule', async () => {
    const kept = says('preference', 'CITRIN'), corrected = says('preference', 'CITRINROT')
    const unitId = await store('preference', await openTurn(kept), kept)
    const at = await openTurn('Korrigiere: ' + corrected)
    turn.between = async () => { await change('knowledge_retract', await change('knowledge_correct', unitId, at, corrected), at) }
    turn.script = [{ content: '', toolCalls: [call('execute')] }, answer]
    expect(await run(at)).toEqual({ status: 'completed', text: 'Erledigt.' })
    expect(rules(turn.prompts[1]!)).not.toMatch(/CITRIN/)
  })

  describe('"forget that" after an answer that showed the entry', () => {
    async function shown(word: string) {
      const kept = says('fact', word), earlier = await openTurn(kept)
      const unitId = await store('fact', earlier, kept)
      await finish(earlier, 'Die Testfarbe ist gelb [1].', unitId)
      return { unitId, at: await openTurn('Vergiss das.', earlier) }
    }

    it.each([false, true])('answers (searched for it again first: %s)', async searched => {
      const { unitId, at } = await shown(searched ? 'TOPAS' : 'ZIRKON')
      turn.between = async () => { await change('knowledge_retract', unitId, at) }
      turn.script = [...searched ? [{ content: '', toolCalls: [call('workspace_read', { ref: 'atomic_unit:' + unitId })] }] : [],
        { content: '', toolCalls: [call('execute')] }, answer]
      expect(await run(at)).toEqual({ status: 'completed', text: 'Erledigt.' })
      expect(turn.prompts[0]).toContain('- [1] ')
    })

    it.each([
      ['left alone', 'OBSIDIAN', undefined], ['withdrawn', 'MONDSTEIN', 'knowledge_retract'], ['corrected', 'SONNENSTEIN', 'knowledge_correct'],
    ] as const)('links the entry of the previous answer only while this turn left it alone: %s', async (_, word, tool) => {
      const { unitId, at } = await shown(word)
      turn.between = async () => { if (tool) await change(tool, unitId, at, says('fact', word + 'ROT')) }
      turn.script = [{ content: '', toolCalls: [call('execute')] }, { content: 'Bisher stand dort gelb [1].', toolCalls: [] }]
      expect(await run(at)).toEqual({ status: 'completed', text: 'Bisher stand dort gelb [1].' })
      expect(turn.linked).toEqual(tool ? [{}] : [{ ref: 'atomic_unit:' + unitId }])
      // The model learns it with the result of its own step, once.
      expect(JSON.stringify(turn.messages).split('You changed, withdrew or deleted this yourself').length - 1).toBe(tool ? 1 : 0)
    })

    it.each([true, false])('still ends when its source is blocked, and when someone else withdrew it (blocked: %s)', async blocked => {
      const { unitId, at } = await shown(blocked ? 'RUBIN' : 'GRANAT')
      turn.between = async () => {
        await change('knowledge_retract', unitId, blocked ? at : undefined)
        if (blocked) await exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE tenant_id=${tenantId}::uuid AND object_type='chat_message'
          AND object_id IN (SELECT user_message_id FROM chat_turn WHERE thread_id=${at.threadId}::uuid AND id<>${at.turnId}::uuid)`)
      }
      turn.script = [{ content: '', toolCalls: [call('execute')] }, answer]
      expect(await run(at)).toMatchObject({ status: 'failed', error: expect.stringMatching(/^CHAT_/) })
    })
  })

  describe('a right that is lost in the same turn', () => {
    const tools = ['knowledge_correct', 'knowledge_retract'] as const
    // The readers go by the visibility of the reference. Private to a colleague means both.
    const giveAway = (type: string, id: string) => exec(sql`UPDATE object_ref SET visibility_scope='user', owner_user_id=${colleagueId}::uuid
      WHERE tenant_id=${tenantId}::uuid AND object_type=${type} AND object_id=${id}::uuid`)
    const rewrite = (messageId: string) => exec(sql`UPDATE object_ref SET source_hash=${randomBytes(32).toString('hex')}
      WHERE tenant_id=${tenantId}::uuid AND object_type='chat_message' AND object_id=${messageId}::uuid`)

    it.each(tools.flatMap(tool => ['nothing', 'the source', 'the content'].map(lost => [tool, lost] as const)))('%s of a rule while %s is lost', async (tool, lost) => {
      const word = 'AMETHYST' + (tool === 'knowledge_correct' ? 'K' : 'R') + lost.slice(-2).toUpperCase(), kept = says('preference', word)
      const corrected = says('preference', word + 'ROT'), earlier = await openTurn(kept), unitId = await store('preference', earlier, kept)
      const at = await openTurn('Korrigiere: ' + corrected)
      turn.between = async () => {
        await change(tool, unitId, at, corrected)
        if (lost === 'the source') await giveAway('chat_message', earlier.messageId)
        if (lost === 'the content') await rewrite(earlier.messageId)
      }
      turn.script = [{ content: '', toolCalls: [call('execute')] }, answer]
      const result = await run(at)
      expect(rules(turn.prompts[0]!)).toContain(kept)
      expect(result).toEqual(lost === 'nothing' ? { status: 'completed', text: 'Erledigt.' } : { status: 'failed', error: 'CHAT_START_EVIDENCE_CHANGED' })
    })

    /** The entry also rests on a mail of the owner, as a statement that quotes one does. */
    // The triggers of the mail tables ask for the workspace of the writer.
    const asWorkspace = (work: (query: (statement: ReturnType<typeof sql>) => Promise<unknown>) => Promise<unknown>) => admin!.transaction().execute(async trx => {
      await sql`SELECT set_config('app.is_platform_admin','true',true), set_config('app.tenant_id',${tenantId},true)`.execute(trx)
      await work(statement => statement.execute(trx))
    })
    async function restOnMail(unitId: string) {
      const { KyselyEmailMessageSemanticSourceRepository } = await import('../../../services/semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository')
      const [account, thread, mail, ref] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string]
      await asWorkspace(async write => {
          await write(sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status)
          VALUES (${account}::uuid,${tenantId}::uuid,${userId}::uuid,'Own knowledge','google',${account},'active')`)
          await write(sql`INSERT INTO email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at)
          VALUES (${thread}::uuid,${tenantId}::uuid,${userId}::uuid,'google',${account}::uuid,${thread},now())`)
          await write(sql`INSERT INTO email_message(id,tenant_id,user_id,thread_id,source_provider,source_account_id,source_object_id,provider_message_id,
            from_email_norm,to_emails_norm,subject,body_clean_text,received_at,direction)
          VALUES (${mail}::uuid,${tenantId}::uuid,${userId}::uuid,${thread}::uuid,'google',${account}::uuid,${mail},${mail},'sender@example.test',
            '["owner@example.test"]'::jsonb,'TEST Farbe','TEST Die Farbe ist gelb.',now(),'inbound')`)
      })
      const identity = await new KyselyEmailMessageSemanticSourceRepository(admin as never).readCurrentIdentity({ tenantId, sourceObjectId: mail })
      const hash = identity!.sourceHash
      await asWorkspace(write => write(sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,source_hash,owner_user_id,source_account_id,source_kind,visibility_scope,no_ai_usage)
        VALUES (${ref}::uuid,${tenantId}::uuid,'email_message',${mail}::uuid,${hash},${userId}::uuid,${account}::uuid,'provider_synced','tenant',false)`))
      // Stored state: the rows are append-only and their writer is not under test here.
      await admin!.transaction().execute(async trx => {
        await sql`SELECT set_config('app.is_platform_admin','true',true), set_config('app.tenant_id',${tenantId},true)`.execute(trx)
        await sql`SET LOCAL session_replication_role=replica`.execute(trx)
        // Mail counts as knowledge only under a rule of the workspace that admits it.
        await sql`INSERT INTO semantic_source_admission_rule(tenant_id,scope_kind,rule_key,revision,is_current,enabled,source_family,source_account_id,party_role,
            direction,admission_action,processing_policy,include_thread_context,include_attachments,selector_hash,operation_id,created_by)
          VALUES (${tenantId}::uuid,'tenant',${'rule.sha256:' + randomBytes(32).toString('hex')},1,true,true,'email_message',${account}::uuid,'any',
            'inbound','include','remote_allowed',true,false,${randomBytes(32).toString('hex')},gen_random_uuid(),${userId}::uuid)`.execute(trx)
        for (const [table, column] of [['atomic_unit_evidence', 'evidence_object_ref_id'], ['atomic_unit_derivation_source', 'source_object_ref_id']] as const)
          await sql`INSERT INTO ${sql.table(table)} SELECT copy.* FROM (SELECT t FROM ${sql.table(table)} t WHERE tenant_id=${tenantId}::uuid AND unit_id=${unitId}::uuid LIMIT 1) stored,
            LATERAL jsonb_populate_record(stored.t, jsonb_build_object('id',gen_random_uuid(),${column}::text,${ref}::uuid,
              'source_version','1','source_hash','\\x'||${hash}::text,'canonical_address_hash','\\x'||${hash}::text,'origin_operation_id',gen_random_uuid())) copy`.execute(trx)
      })
      return account
    }
    it.each(tools.flatMap(tool => ['nothing', 'the source', 'the content', 'the subject', 'the mailbox'].map(lost => [tool, lost] as const)))('%s of a shown entry while %s is lost', async (tool, lost) => {
      const word = 'TUERKIS' + (tool === 'knowledge_correct' ? 'K' : 'R') + lost.slice(-3).toUpperCase(), kept = says('fact', word), earlier = await openTurn(kept)
      const unitId = await store('fact', earlier, kept)
      const account = lost === 'nothing' || lost === 'the mailbox' ? await restOnMail(unitId) : null
      await finish(earlier, 'Die Testfarbe ist gelb [1].', unitId)
      const at = await openTurn('Korrigiere: ' + says('fact', word + 'ROT'), earlier)
      let subject: unknown
      turn.between = async () => {
        await change(tool, unitId, at, says('fact', word + 'ROT'))
        if (lost === 'the source') await giveAway('chat_message', earlier.messageId)
        if (lost === 'the content') await rewrite(earlier.messageId)
        if (lost === 'the subject') subject = (await exec(sql`UPDATE object_ref SET visibility_scope='user', owner_user_id=${colleagueId}::uuid
          WHERE id=(SELECT subject_object_ref_id FROM atomic_unit WHERE tenant_id=${tenantId}::uuid AND id=${unitId}::uuid) RETURNING object_type || ':' || object_id AS ref`)).rows[0]
        // Disconnecting alone takes no right away (the stored mail and its knowledge stay); deleting the account does.
        if (lost === 'the mailbox') await asWorkspace(write => write(sql`UPDATE integration_account SET status='revoked', deleted_at=now() WHERE id=${account}::uuid`))
      }
      turn.script = [{ content: '', toolCalls: [call('execute')] }, answer]
      const result = await run(at)
      expect(turn.prompts[0], JSON.stringify(result)).toContain('- [1] ')
      if (lost === 'the subject') expect(subject).toEqual({ ref: 'chat_thread:' + at.threadId })
      // The source is the preceding message, the subject this chat itself, whose owner the start asks for first. An earlier
      // message that disappears ends no turn by itself since 23189ddc97. The answer that cites it does, as evidence.
      const error = lost === 'the subject' ? 'CHAT_START_SOURCE_UNAVAILABLE' : 'CHAT_PREVIOUS_EVIDENCE_CHANGED'
      expect(result).toEqual(lost === 'nothing' ? { status: 'completed', text: 'Erledigt.' } : { status: 'failed', error })
    })
  })

  it.each([
    ['answers when nothing else changed', 'TURMALIN', undefined],
    ['still ends when its source is private to someone else by then', 'HAEMATIT', 'right'],
    ['still ends when its source has another content by then', 'SAPHIR', 'content'],
  ] as const)('withdraws an entry it only searched for and %s', async (_, word, lost) => {
    // The entry comes from another chat, so nothing but the search brought it into this turn.
    const kept = says('fact', word), earlier = await openTurn(kept)
    const unitId = await store('fact', earlier, kept), at = await openTurn('Vergiss die Testfarbe ' + word + '.')
    turn.between = async () => {
      await change('knowledge_retract', unitId, at)
      if (lost) await exec(sql`UPDATE object_ref SET ${lost === 'right' ? sql`visibility_scope='user', owner_user_id=${colleagueId}::uuid` : sql`source_hash=${randomBytes(32).toString('hex')}`}
        WHERE tenant_id=${tenantId}::uuid AND object_type='chat_message' AND object_id=${earlier.messageId}::uuid`)
    }
    turn.script = [{ content: '', toolCalls: [call('workspace_read', { ref: 'atomic_unit:' + unitId })] },
      { content: '', toolCalls: [call('execute')] }, answer]
    expect(await run(at)).toEqual(lost ? { status: 'failed', error: expect.stringMatching(/^SDK_SOURCE_NOT_AUTHORIZED/) } : { status: 'completed', text: 'Erledigt.' })
  })

  /** A later answer of the same chat reports how long `target` took. `at` is the turn that read it, `by` carries the source card. */
  async function reportsOn(target: { threadId: string; id: string }, at: Turn, by: string) {
    const { chatRunSummary } = await import('../../../services/read-adapters/chatRunSummary')
    const { workspaceReadRecordSources } = await import('../tools/executor/workspaceReadSources')
    const observed = (await inTenant(() => chatRunSummary(getDatabase(), { tenantId, userId, threadId: target.threadId, messageId: target.id })))!
    const receipt = randomUUID()
    const page = { records: [observed.record], provenance: { source_refs: observed.refs },
      read_adapter_meta: { source_refs: observed.refs, query_shape: 'chat.run_summary' } }
    await admin!.transaction().execute(async tx => {
      await sql`SET LOCAL session_replication_role=replica`.execute(tx)
      await sql`INSERT INTO tool_broker_run(id,tenant_id,idempotency_key,capability_id,capability_version,
        normalized_schema_version,surface,status,requested_by,agent_session_id,agent_session_run_id,tool_broker_session_id,result_json,completed_at)
        VALUES (${receipt}::uuid,${tenantId}::uuid,${receipt},'workspace.read','2.0.0','1','chat','completed',${userId}::uuid,
          ${at.sessionId}::uuid,${at.runId}::uuid,${randomUUID()}::uuid,${JSON.stringify({ result: page })}::jsonb,clock_timestamp())`.execute(tx)
    })
    const [card] = workspaceReadRecordSources({ broker_run_id: receipt, result: page }, 'Europe/Vienna')
    await exec(sql`UPDATE chat_messages SET sources=${JSON.stringify([{ ...card, read_receipt: receipt, citation_number: 1 }])}::jsonb WHERE id=${by}::uuid`)
  }
  const finishRun = (at: Turn) => exec(sql`UPDATE agent_session_run SET finished_at=clock_timestamp() WHERE id=${at.runId}::uuid`)
  /** An answer, and a later one that reports how long it took. */
  async function measuredPair() {
    const first = await openTurn('Measured request'), old = await finish(first, 'MEASUREDREPLY')
    await finishRun(first)
    const second = await openTurn('How long did that take?', first), report = await finish(second, 'It took a while.')
    await finishRun(second)
    await reportsOn({ threadId: first.threadId, id: old }, second, report)
    return { first, second, question: first.messageId, old, report }
  }
  const checkAnswers = async (ids: string[]) => {
    const { withheldHistoryAnswers } = await import('./previousEvidence')
    const { createDbStatementCounterScope } = await import('../../../config/db-statement-counter')
    return inTenant(async () => {
      const counter = createDbStatementCounterScope('check')
      const withheld = await counter.run(() => getDatabase().transaction().execute(tx => withheldHistoryAnswers(tx, tenantId, userId, ids)))
      return { withheld: [...withheld.keys()].sort(), statements: counter.wireQueries() }
    })
  }
  /** The single reads of a measured run, without and with its pages. */
  const single = async (threadId: string, messageId: string) => {
    const { readAuthorizedRun } = await import('../../../services/read-adapters/chatRunSummary')
    return inTenant(async () => [await readAuthorizedRun(getDatabase(), { tenantId, userId, threadId, messageId }),
      await readAuthorizedRun(getDatabase(), { tenantId, userId, threadId, messageId }, true)])
  }

  it('checks answers that measured an earlier answer together with all others, and keeps the nested refusal', async () => {
    const pairs = [await measuredPair(), await measuredPair(), await measuredPair()]
    const [a, b, c] = pairs as [typeof pairs[0], typeof pairs[0], typeof pairs[0]], reports = pairs.map(pair => pair!.report)
    const one = await checkAnswers([a!.report]), three = await checkAnswers(reports)
    expect([one.withheld, three.withheld]).toEqual([[], []])
    expect(three.statements).toBe(one.statements)
    // The same rights on the single path.
    for (const run of await single(a!.first.threadId, a!.old)) {
      expect(run).toMatchObject({ question: a!.question })
      expect(Object.keys(run!)).not.toEqual(expect.arrayContaining(['thread', 'answer']))
    }

    // A source the measured answer itself cites is closed: the report on it falls.
    const source = 'atomic_unit:' + randomUUID()
    await exec(sql`UPDATE chat_messages SET sources=${JSON.stringify([{ tool: 'workspace_read', entity_type: 'atomic_unit',
      entity_id: source, evidence_ids: [source], citation_number: 1 }])}::jsonb WHERE id=${a!.old}::uuid`)
    // Somebody else's question behind a measured run, and a measured answer closed to AI.
    await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,visibility_scope,owner_user_id)
      VALUES (${tenantId}::uuid,'chat_message',${b!.question}::uuid,${randomBytes(32).toString('hex')},'user',${colleagueId}::uuid)
      ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET visibility_scope='user',owner_user_id=${colleagueId}::uuid`)
    expect((await checkAnswers(reports)).withheld).toEqual([a!.report, b!.report].sort())
    await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage)
      VALUES (${tenantId}::uuid,'chat_message',${c!.old}::uuid,${randomBytes(32).toString('hex')},true)
      ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=true`)
    expect((await checkAnswers(reports)).withheld).toEqual(reports.slice().sort())
    for (const pair of pairs) expect(await single(pair!.first.threadId, pair!.old)).toEqual([null, null])
  })

  it('shows no answer whose measurements lead back to itself', async () => {
    // Two that measured each other.
    const mutual = await measuredPair()
    await reportsOn({ threadId: mutual.first.threadId, id: mutual.report }, mutual.first, mutual.old)
    for (const id of [mutual.old, mutual.report]) expect((await checkAnswers([id])).withheld).toEqual([id])
    expect((await checkAnswers([mutual.old, mutual.report])).withheld).toEqual([mutual.old, mutual.report].sort())
    for (const id of [mutual.old, mutual.report]) expect(await single(mutual.first.threadId, id)).toEqual([null, null])
    // One that measured itself.
    const own = await measuredPair()
    await reportsOn({ threadId: own.first.threadId, id: own.report }, own.second, own.report)
    expect((await checkAnswers([own.report])).withheld).toEqual([own.report])
    expect(await single(own.first.threadId, own.report)).toEqual([null, null])
  })

  // Every source check is one check for all sources. Each case allows, refuses and counts its statements.
  const counted = async <T>(work: () => Promise<T>) => {
    const { createDbStatementCounterScope } = await import('../../../config/db-statement-counter')
    return inTenant(async () => {
      const counter = createDbStatementCounterScope('check')
      const value = await counter.run(work)
      return { value, statements: counter.wireQueries() }
    })
  }
  const closeToAi = (type: string, id: string) => exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage)
    VALUES (${tenantId}::uuid,${type},${id}::uuid,${randomBytes(32).toString('hex')},true)
    ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=true`)
  const nothing = { wikiReads: [], noteBodies: [], dealReceipts: [] }
  const evidenceCheck = async (sourceRefs: string[], at: Turn) => {
    const { assertChatSdkReadEvidenceCurrent } = await import('../sdk/sdkHost')
    return counted(() => getDatabase().transaction().execute(tx => assertChatSdkReadEvidenceCurrent(tx,
      { tenantId, userId, threadId: at.threadId, sessionId: at.sessionId, runId: at.runId }, { ...nothing, sourceRefs })
      .then(() => 'current', (error: { message: string; refusal?: { refs: string[] } }) => error.refusal?.refs ?? error.message)))
  }

  it('names every refused mail and chat message from one check', async () => {
    const account = randomUUID(), closedAccount = randomUUID(), mailThread = randomUUID()
    const names = ['open', 'also open', 'deleted', 'no AI', 'withdrawn mailbox', 'foreign user', 'foreign tenant'] as const
    const mails = Object.fromEntries(names.map(name => [name, randomUUID()])) as Record<typeof names[number], string>
    await admin!.transaction().execute(async tx => {
      await sql`SET LOCAL session_replication_role=replica`.execute(tx)
      // Withdrawn is a deleted account, although still active. Only the mailbox right closes it: a disconnected one stays readable.
      for (const [id, deleted] of [[account, false], [closedAccount, true]] as const)
        await sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status,deleted_at)
          VALUES (${id}::uuid,${tenantId}::uuid,${userId}::uuid,'Once','google',${id},'active',${deleted ? sql`now()` : sql`NULL`})`.execute(tx)
      await sql`INSERT INTO email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at)
        VALUES (${mailThread}::uuid,${tenantId}::uuid,${userId}::uuid,'google',${account}::uuid,${mailThread},now())`.execute(tx)
      for (const name of names) await sql`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,thread_id,body_text,received_at,deleted_at)
        VALUES (${mails[name]}::uuid,${name === 'foreign tenant' ? randomUUID() : tenantId}::uuid,${name === 'foreign user' ? colleagueId : userId}::uuid,'google',
          ${name === 'withdrawn mailbox' ? closedAccount : account}::uuid,${mails[name]},'Notice',${mailThread}::uuid,'Text',now(),${name === 'deleted' ? sql`now()` : sql`NULL`})`.execute(tx)
    })
    await closeToAi('email_message', mails['no AI'])
    const { EmailRetrievalGatewayService } = await import('../../../services/retrieval/EmailRetrievalGatewayService')
    const mail = (picked: readonly (typeof names[number])[]) => counted(() => getDatabase().transaction().execute(tx =>
      new EmailRetrievalGatewayService(tx).refusedSourceRefs({ tenantId, userId, messages: picked.map(name => 'email_message:' + mails[name]), threads: ['email_thread:' + mailThread] })))
    const few = await mail(['open', 'also open']), all = await mail(names)
    expect(few.value).toEqual([])
    expect(all.value).toEqual(names.slice(2).map(name => 'email_message:' + mails[name]))
    expect(all.statements).toBe(few.statements)

    const answers = [await measuredPair(), await measuredPair(), await measuredPair(), await measuredPair()]
    const [open, deleted, noAi, foreign] = answers as [typeof answers[0], typeof answers[0], typeof answers[0], typeof answers[0]]
    const { ChatReadGatewayService } = await import('../../../services/retrieval/ChatReadGatewayService')
    const chat = (ids: string[]) => counted(() => getDatabase().transaction().execute(tx =>
      new ChatReadGatewayService(tx).refusedSourceRefs({ tenantId, userId, recordRefs: ids.map(id => 'chat_message:' + id) })))
    const clean = await chat([open.report])
    await exec(sql`UPDATE chat_messages SET deleted_at=now() WHERE id=${deleted.question}::uuid`)
    await closeToAi('chat_message', noAi.old)
    await exec(sql`UPDATE chat_threads SET owner_user_id=${colleagueId}::uuid WHERE id=${foreign.first.threadId}::uuid`)
    const elsewhere = randomUUID()
    const mixed = await chat([open.report, deleted.question, noAi.report, foreign.old, elsewhere, open.old])
    expect(clean.value).toEqual([])
    // The report on an answer that is closed to AI falls with it.
    expect(mixed.value).toEqual([deleted.question, noAi.report, foreign.old, elsewhere].map(id => 'chat_message:' + id))
    // Once something is refused, one more statement asks whether it is only out of reach, between two that keep its plan.
    // It does not grow with the sources.
    expect(mixed.statements).toBe(clean.statements + 3)
    expect((await chat([open.report, deleted.question, noAi.report, foreign.old, elsewhere, open.old, noAi.old, randomUUID(), randomUUID()])).statements).toBe(mixed.statements)
  })

  it('checks measured answers among the sources of a turn together and names the refused one', async () => {
    const pairs = [await measuredPair(), await measuredPair(), await measuredPair()]
    const ref = (pair: typeof pairs[number]) => `chat_run_answer:${pair.first.threadId}:${pair.old}`
    const at = pairs[0]!.second
    const one = await evidenceCheck([ref(pairs[0]!)], at), three = await evidenceCheck(pairs.map(ref), at)
    expect([one.value, three.value]).toEqual(['current', 'current'])
    expect(three.statements).toBe(one.statements)
    const elsewhere = `chat_run_answer:${pairs[0]!.first.threadId}:${randomUUID()}`
    expect((await evidenceCheck([...pairs.map(ref), elsewhere], at)).value).toEqual([elsewhere])
    expect((await evidenceCheck([ref(pairs[0]!), 'chat_run_answer:no:id'], at)).value).toEqual(['chat_run_answer:no:id'])
    await closeToAi('chat_message', pairs[1]!.old)
    expect((await evidenceCheck(pairs.map(ref), at)).value).toEqual([ref(pairs[1]!)])
    await exec(sql`UPDATE chat_messages SET deleted_at=now() WHERE id=${pairs[2]!.question}::uuid`)
    expect((await evidenceCheck([ref(pairs[0]!), ref(pairs[2]!)], at)).value).toEqual([ref(pairs[2]!)])
  })

  it('checks all earlier answers that the previous answer measured in one step', async () => {
    const { previousEvidence } = await import('./previousEvidence')
    /** One answer that reports on `count` answers of another chat of the owner, and the turn after it. */
    async function reporting(count: number) {
      let at = await openTurn('Measured request')
      const targets: { turn: Turn; id: string }[] = []
      for (let index = 0; index < count; index++) {
        targets.push({ turn: at, id: await finish(at, 'MEASUREDREPLY' + index) })
        await finishRun(at)
        at = await openTurn('Again', at)
      }
      // A new chat: answers of the own chat are no source.
      at = await openTurn('How long did that take?')
      const report = await finish(at, 'It took a while.'), cards: unknown[] = []
      await finishRun(at)
      for (const [index, target] of targets.entries()) {
        await reportsOn({ threadId: target.turn.threadId, id: target.id }, at, report)
        const { sources } = (await exec(sql`SELECT sources FROM chat_messages WHERE id=${report}::uuid`)).rows[0] as { sources: object[] }
        cards.push({ ...sources[0], citation_number: index + 1 })
      }
      await exec(sql`UPDATE chat_messages SET sources=${JSON.stringify(cards)}::jsonb WHERE id=${report}::uuid`)
      const next = await openTurn('And now?', at)
      const key = { tenantId, actorId: userId, agentId, threadId: next.threadId, messageId: next.messageId, turnId: next.turnId, sessionId: next.sessionId }
      return { targets, read: () => counted(() => getDatabase().transaction().execute(tx => previousEvidence(tx, key, report))) }
    }
    const one = await reporting(1), three = await reporting(3)
    const single = await one.read(), many = await three.read()
    expect([single.value.withholdAnswer, many.value.withholdAnswer, many.value.sources.length]).toEqual([false, false, 3])
    expect(many.statements).toBe(single.statements)
    await closeToAi('chat_message', three.targets[1]!.id)
    expect((await three.read()).value).toMatchObject({ withholdAnswer: true, omitted: 1 })
  })

  // A real, unrelated transaction keeps committing while both sends and
  // the withdrawal run. The two connections belong to this isolated fixture.
  async function underWrites<T>(read: () => Promise<T>, writingKnowledge = false) {
    const other = await openThread()
    let writing = true, commits = 0
    const update = async () => {
      while (writing) {
        // Title changes write the very same knowledge epoch as a simultaneous
        // save. Activity in that thread commits independently of the save.
        if (writingKnowledge) await exec(sql`UPDATE chat_threads SET agent_status_updated_at=clock_timestamp() WHERE id=${other.threadId}::uuid`)
        else await exec(sql`UPDATE chat_threads SET title=${randomUUID()} WHERE id=${other.threadId}::uuid`)
        commits++
      }
    }
    const pending = update()
    try { return await read() }
    finally { writing = false; await pending; expect(commits).toBeGreaterThan(1) }
  }

  it('checks the steps of one program lineage as one set', async () => {
    const pairs = [await measuredPair(), await measuredPair(), await measuredPair()]
    const reply = await openTurn('Program'), answerId = await finish(reply, 'Done.')
    await finishRun(reply)
    const { chatProgramMemorySourcesCurrent } = await import('../runtime/chatMemoryPassWire')
    const step = (pair: typeof pairs[number]) => ({ id: randomUUID(), runId: reply.runId, agentId, turnId: reply.turnId,
      userMessageId: reply.messageId, replyId: answerId, createdAt: new Date(),
      evidence: { sources: { ...nothing, sourceRefs: ['chat_message:' + pair.old] } } })
    const check = (count: number) => counted(() => getDatabase().transaction().execute(tx => chatProgramMemorySourcesCurrent(tx,
      { tenantId, requestedByUserId: userId, threadId: reply.threadId, sessionId: reply.sessionId }, pairs.slice(0, count).map(step) as never)))
    await underWrites(async () => {
      const one = await check(1), three = await check(3)
      expect([one.value, three.value]).toEqual([true, true])
      expect(three.statements).toBe(one.statements)
      await closeToAi('chat_message', pairs[2]!.old)
      expect([(await check(2)).value, (await check(3)).value]).toEqual([true, false])
    })
  })

  it.each([false, true])('still ends when someone else withdraws a rule meanwhile (own save beside it: %s)', async beside => {
    const word = beside ? 'SMARAGD' : 'INDIGO', kept = says('rule', word), added = says('preference', word)
    const earlier = await openTurn(kept)
    await store('rule', earlier, kept)
    const content = 'Merk dir: ' + added
    const at = await openTurn(content)
    const withdraw = () => exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE tenant_id=${tenantId}::uuid AND object_type='chat_message' AND object_id=${earlier.messageId}::uuid`)
    turn.between = async () => { await withdraw() }
    turn.remember = async () => { await store('preference', at, added, content); await withdraw() }
    turn.script = [{ content: '', toolCalls: [call(beside ? 'knowledge_remember' : 'calculate')] }, answer]
    const result = await underWrites(() => run(at), beside)
    expect(turn.prompts[0]).toContain(kept)
    expect(result).toEqual({ status: 'failed', error: 'CHAT_START_EVIDENCE_CHANGED' })
  })

  describe('an answer that named records', () => {
    const storePage = (at: Turn, records: { ref: string; [field: string]: unknown }[], outsource = false) => admin!.transaction().execute(async tx => {
      const refs = records.map(row => row.ref), page = { records, provenance: { source_refs: refs }, read_adapter_meta: { source_refs: refs, query_shape: 'contact.open_and_new' } }
      await sql`SET LOCAL session_replication_role=replica`.execute(tx)
      const id = randomUUID(), stored = outsource ? await putAway(tx, id, { result: page }) : { result: page }
      await sql`INSERT INTO tool_broker_run(id,tenant_id,idempotency_key,capability_id,capability_version,normalized_schema_version,surface,status,requested_by,agent_session_id,agent_session_run_id,tool_broker_session_id,result_json,completed_at)
        VALUES (${id}::uuid,${tenantId}::uuid,${randomUUID()},'workspace.read','2.0.0','1','chat','completed',${userId}::uuid,${at.sessionId}::uuid,${at.runId}::uuid,${randomUUID()}::uuid,${JSON.stringify(stored)}::jsonb,clock_timestamp())`.execute(tx)
    })
    /** What the run keeps of a result that is too large for it. The result itself lies in a private file. */
    const putAway = async (tx: Kysely<any>, run: string, whole: object) => {
      const budget = await import('../../../toolbroker/ToolBrokerPersistenceBudget'), file = budget.serializeToolBrokerPersistenceValue({ ...whole, filling: 'x'.repeat(budget.TOOL_BROKER_RUN_RESULT_MAX_BYTES) })
      const [asset, version] = [randomUUID(), randomUUID()], expires_at = new Date(Date.now() + 86_400_000).toISOString(), retention_policy = budget.TOOL_BROKER_RESULT_RETENTION_POLICY
      const metadata = { schema: budget.INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA, internal_only: true, internal_kind: budget.INTERNAL_TOOL_BROKER_RESULT_KIND, broker_run_id: run,
        principal_kind: 'user', principal_tenant_id: tenantId, principal_user_id: userId, sha256: createHash('sha256').update(file.bytes).digest('hex'), expires_at, retention_policy }
      turn.files.set(version, file.bytes.toString('utf8'))
      await sql`INSERT INTO assets(id,tenant_id,owner_id,original_filename,mime,read_only,no_ai_usage,current_version,status) VALUES (${asset}::uuid,${tenantId}::uuid,${userId}::uuid,'r.json','application/json',true,true,1,'ready')`.execute(tx)
      await sql`INSERT INTO asset_versions(id,asset_id,version_number,storage_path,filename,mime,size_bytes,checksum,metadata,status,created_by)
        VALUES (${version}::uuid,${asset}::uuid,1,${version},'r.json','application/json',${file.byte_length},${file.sha256},${JSON.stringify(metadata)}::jsonb,'ready',${userId}::uuid)`.execute(tx)
      return budget.enforceToolBrokerPersistenceBudget({ value: file.value, maxBytes: budget.TOOL_BROKER_RUN_RESULT_MAX_BYTES, field: 'result_json',
        backing: { schema: budget.TOOL_BROKER_RESULT_BACKING_REFERENCE_SCHEMA, asset_version_id: version, sha256: file.sha256, size_bytes: file.byte_length, expires_at, retention_policy } })
    }
    const card = (ref: string, title: string, citation_number: number) => ({ tool: 'workspace_read', entity_type: ref.split(':')[0], entity_id: ref, evidence_ids: [ref], title, citation_number })
    const cite = (message: string, cards: object[]) => exec(sql`UPDATE chat_messages SET sources=${JSON.stringify(cards)}::jsonb WHERE id=${message}::uuid`)
    const start = async (at: Turn) => { const loadCurrentChatInput = await loadAsShown()
      return inTenant(() => loadCurrentChatInput(getDatabase(), keyOf(at))) }
    const keyOf = (at: Turn) => ({ tenantId, actorId: userId, agentId, threadId: at.threadId, sessionId: at.sessionId, turnId: at.turnId, messageId: at.messageId })
    const close = (type: string, id: string, closed = true) => exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage) VALUES (${tenantId}::uuid,${type},${id}::uuid,${randomBytes(32).toString('hex')},${closed})
      ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=${closed}`)
    /** An answer about a person whose page showed a task. It cites the person, and the task when asked. */
    async function answered(both = false, inside?: object) {
      const [task, person, hat] = [randomUUID(), randomUUID(), randomUUID()]
      await exec(sql`INSERT INTO hats(id,tenant_id,name) VALUES (${hat}::uuid,${tenantId}::uuid,${'Named ' + hat})`)
      await exec(sql`INSERT INTO task(id,tenant_id,hat_id,title) VALUES (${task}::uuid,${tenantId}::uuid,${hat}::uuid,'Angebot schicken')`)
      await exec(sql`INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES (${person}::uuid,${tenantId}::uuid,'Ada','Muster')`)
      const first = await openTurn('What is open with Ada?')
      await storePage(first, [{ ref: 'person:' + person, open: { tasks: { items: [{ ref: 'task:' + task, title: 'Angebot schicken' }] } }, ...inside }])
      await cite(await finish(first, 'NAMEDANSWER about the offer'), [card('person:' + person, 'Ada Muster', 7), ...both ? [card('task:' + task, 'Angebot schicken', 4)] : []])
      return { task, person, first }
    }
    const deleteTask = async (at: Turn, task: string) => {
      await exec(sql`UPDATE task SET deleted_at=now() WHERE id=${task}::uuid`)
      await exec(sql`INSERT INTO agent_session_step(id,session_id,run_id,tenant_id,step_index,tool_call_id,tool_key,handler_kind,result_json,status,result_status,started_at,completed_at)
        VALUES (${randomUUID()}::uuid,${at.sessionId}::uuid,${at.runId}::uuid,${tenantId}::uuid,1,'delete','task_delete','core_engine',
          ${JSON.stringify({ tool_result: JSON.stringify({ status: 'deleted', task_id: task, record_ref: 'task:' + task }) })}::jsonb,'completed','success',now()-interval '5 seconds',now()+interval '1 second')`)
    }

    const done = { status: 'completed', text: 'Erledigt.' }, refused = { status: 'failed', error: 'CHAT_PREVIOUS_EVIDENCE_CHANGED' }
    /** A turn that makes this change between its two requests. */
    const runWith = (at: Turn, between: () => Promise<void>) => { turn.between = between; turn.script = [{ content: '', toolCalls: [call('execute')] }, answer]; return run(at) }

    it('stays while everything in them is readable, through the deletion this turn makes, and refuses any other loss beside it', async () => {
      const { revalidateStart } = await import('./liveDispatch'), { task, person, first } = await answered(true), at = await openTurn('Delete the task', first)
      const prepared = await start(at), recheck = () => inTenant(() => revalidateStart(getDatabase(), { key: keyOf(at), prepared }))
      expect(prepared.input.turn).toContain('NAMEDANSWER')
      expect(prepared.input.turn).toContain('- Tasks: [4] `Angebot schicken`\n- Contacts: [7] `Ada Muster`')
      await recheck()
      await close('contact', person)
      expect((await start(at)).input.turn).not.toMatch(/NAMEDANSWER|Ada Muster/)
      await expect(recheck()).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
      await close('contact', person, false)
      await exec(sql`UPDATE task SET deleted_at=now() WHERE id=${task}::uuid`)
      await expect(recheck(), 'deleted by somebody else').rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
      await deleteTask(at, task)
      await recheck()
      expect([...prepared.previous!.ended]).toEqual(['task:' + task])
      await close('contact', person)
      await expect(recheck(), 'a foreign block beside the own deletion').rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
    })

    it.each(['turn', 'run', 'broker page', 'embedded task', 'contact', 'absent block', 'source question'] as const)(
      'withdraws only the affected answer under foreign writes between sends: %s', async loss => {
        const { first, task, person } = await answered()
        const other = await openTurn('Unrelated question', first)
        await storePage(other, [])
        await finish(other, 'STILLVISIBLE')
        const at = await openTurn('Continue', other)
        expect(await underWrites(() => runWith(at, async () => {
          if (loss === 'contact') await admin!.transaction().execute(async tx => {
            await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(tx)
            await sql`UPDATE contact SET deleted_at=now(),deleted_by=${userId},purge_at=now()+interval '720 hours'
              WHERE tenant_id=${tenantId} AND id=${person}`.execute(tx)
          })
          else if (loss === 'embedded task') await exec(sql`UPDATE task SET deleted_at=now() WHERE id=${task}`)
          else if (loss === 'absent block') await close('person', person)
          else if (loss === 'source question') await close('chat_message', first.messageId)
          else await admin!.transaction().execute(async tx => {
            await sql`SET LOCAL session_replication_role=replica`.execute(tx)
            if (loss === 'turn') await sql`UPDATE chat_turn SET cancel_requested_at=now() WHERE id=${first.turnId}`.execute(tx)
            if (loss === 'run') await sql`UPDATE agent_session_run SET chat_turn_id=NULL WHERE id=${first.runId}`.execute(tx)
            if (loss === 'broker page') await sql`UPDATE tool_broker_run SET result_json='{}'::jsonb WHERE agent_session_run_id=${first.runId}`.execute(tx)
          })
        }))).toEqual(done)
        expect(turn.prompts).toHaveLength(2)
        expect(turn.prompts[0]).toContain('NAMEDANSWER')
        expect(turn.prompts[1]).not.toContain('NAMEDANSWER')
        expect(turn.prompts[1]).toContain('STILLVISIBLE')
      })

    const storeStep = async (first: Turn, index: number, tool: string, value: object, failure = false) => {
      const id = randomUUID()
      await exec(sql`INSERT INTO agent_session_step(id,session_id,run_id,tenant_id,step_index,tool_call_id,tool_key,handler_kind,
          result_json,status,result_status,started_at,completed_at)
        VALUES (${id},${first.sessionId},${first.runId},${tenantId},${index},${'call-' + index},${tool},'core_engine',
          ${JSON.stringify({ tool_result: JSON.stringify(value) })}::jsonb,${failure ? 'failed' : 'completed'},
          ${failure ? 'error' : 'success'},now(),now())`)
      return id
    }

    it('rechecks stored steps, SDK evidence and each entry of the preceding page before every disclosure', async () => {
      const { revalidateStart } = await import('./liveDispatch')
      const { loadCurrentChatInput } = await import('./currentInput')
      const { persistChatProgramMemoryEvidence } = await import('../runtime/chatMemoryPassWire')
      const unrelated = await openTurn('Different session, same owner')
      const unrelatedStep = await storeStep(unrelated, 3, 'execute', { error_code: 'OUTSIDE_THIS_CONVERSATION' }, true)
      await finish(unrelated, 'Other answer')
      const first = await openTurn('Read two contacts')
      const records = ['FIRSTPRIVATE', 'SECONDVISIBLE'].map(title => ({ title, ref: 'contact:' + randomUUID() }))
      for (const row of records) await exec(sql`INSERT INTO contact(id,tenant_id,first_name,last_name)
        VALUES (${row.ref.slice(8)},${tenantId},${row.title},'Contact')`)
      const target = records[0]!, kept = records[1]!
      await storePage(first, records)
      const page = await storeStep(first, 1, 'workspace_read', { records, summary: 'FIRSTPRIVATE' })
      const write = await storeStep(first, 2, 'crm_contact_create', { status: 'created', where: target.ref, name: 'WRITEPRIVATE' })
      const error = await storeStep(first, 3, 'execute', { error_code: 'TEST', record_ref: target.ref, name: 'ERRORPRIVATE' }, true)
      const program = await storeStep(first, 4, 'code.run', { result: 'PROGRAMPRIVATE' })
      await persistChatProgramMemoryEvidence(admin!, { tenantId, stepId: program, generation: 1, evidence: {
        sessionId: first.sessionId, turnId: first.turnId, sourceMessageId: first.messageId, reads: [],
        sources: { ...nothing, sourceRefs: [target.ref] }, result: 'PROGRAMPRIVATE',
      } })
      const catalogue = await storeStep(first, 5, 'get_my_capabilities', { tools: [], description: 'STILLVISIBLE' })
      // Free prose of a failure proves no source. The words stay out, the failure stays known.
      await storeStep(first, 6, 'execute', { error_code: 'PROSE_CODE', record_ref: target.ref, message: 'PROSEPRIVATE' }, true)
      await cite(await finish(first, 'FIRSTANSWER'), [card(target.ref, target.title, 1), card(kept.ref, kept.title, 2)])
      const at = await openTurn('Continue', first), key = keyOf(at), db = getDatabase()
      const load = () => inTenant(() => loadCurrentChatInput(db, key))
      const receipt = { key, prepared: await load() }
      const verify = () => inTenant(() => revalidateStart(db, receipt))
      const shown = () => receipt.prepared.history!.parts.originals!.filter(row => !row.closed && row.kind === 'tool_result')
      const steps = () => shown().map(row => row.stepId)
      const text = () => receipt.prepared.history!.turns.map(row => row.content).join('\n')
      expect(receipt.prepared.history!.parts.originals!.some(row => row.stepId === unrelatedStep)).toBe(false)
      expect(steps()).toEqual([page, write, error, program, catalogue])
      expect(text()).toContain('FIRSTANSWER')
      expect(text()).toContain('FIRSTPRIVATE')
      const checkFailure = () => {
        expect(text()).toContain('This call failed (PROSE_CODE).')
        expect(text()).not.toContain('PROSEPRIVATE')
      }
      checkFailure()
      await verify()
      checkFailure()
      expect(steps()).toEqual([page, write, error, program, catalogue])
      await exec(sql`DELETE FROM agent_session_context_block WHERE id=${program} AND tenant_id=${tenantId}`)
      await verify()
      expect(steps()).toEqual([page, write, error, catalogue])
      expect(text()).not.toContain('PROGRAMPRIVATE')
      await close('contact', target.ref.slice(8))
      await verify()
      const checkPage = () => {
        expect(steps()).toEqual([page, catalogue])
        expect(text()).toContain('SECONDVISIBLE')
        expect(text()).toContain('1 entry not available. 1 shown.')
        expect(text()).not.toMatch(/FIRSTPRIVATE|FIRSTANSWER|PROGRAMPRIVATE|WRITEPRIVATE|ERRORPRIVATE/)
        expect(shown().find(row => row.stepId === page)?.sourceRefs).toEqual([kept.ref])
      }
      checkPage()
      expect(receipt.prepared.previous?.withdrawn).toContain(target.ref)
      await verify()
      checkPage()
      receipt.prepared = await load()
      checkPage()
      await close('contact', kept.ref.slice(8))
      await verify()
      expect(steps()).toEqual([catalogue])
      expect(text()).not.toContain('SECONDVISIBLE')
      await close('chat_run', first.runId)
      await verify()
      expect(steps()).toEqual([])
    })

    /** What the three losses of a record do: deleted, closed to AI, private to somebody else. */
    const losses: [string, (type: string, id: string) => Promise<unknown>][] = [
      ['deletion', (type, id) => exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,deleted_at) VALUES (${tenantId}::uuid,${type},${id}::uuid,${randomBytes(32).toString('hex')},now())
        ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET deleted_at=now()`)],
      ['NoAI', (type, id) => close(type, id)],
      ['privacy to another person', (type, id) => exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,visibility_scope,owner_user_id)
        VALUES (${tenantId}::uuid,${type},${id}::uuid,${randomBytes(32).toString('hex')},'user',${colleagueId}::uuid)
        ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET visibility_scope='user',owner_user_id=${colleagueId}::uuid`)],
    ]
    const historyOf = async (at: Turn) => {
      const { loadCurrentChatInput } = await import('./currentInput')
      const { revalidateStart } = await import('./liveDispatch')
      const key = keyOf(at), db = getDatabase(), receipt = { key, prepared: await inTenant(() => loadCurrentChatInput(db, key)) }
      return { verify: () => inTenant(() => revalidateStart(db, receipt)),
        reload: async () => { receipt.prepared = await inTenant(() => loadCurrentChatInput(db, key)) },
        turns: () => JSON.parse(JSON.stringify(receipt.prepared.history!.turns)) as object[],
        text: () => receipt.prepared.history!.turns.map(row => row.content).join('\n') }
    }

    it.each(losses)('keeps the reads of a stopped answer, says that it was stopped, and withdraws each with its source: %s', async (_, lose) => {
      const first = await openTurn('Read two contacts')
      const [lost, kept] = [randomUUID(), randomUUID()]
      for (const [id, name] of [[lost, 'STOPPEDLOST'], [kept, 'STOPPEDKEPT']] as const) {
        await exec(sql`INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES (${id},${tenantId},${name},'Contact')`)
        await storeStep(first, id === lost ? 1 : 2, 'workspace_read', { records: [{ ref: 'contact:' + id, title: name }] })
      }
      await exec(sql`UPDATE chat_turn SET status='cancelled',terminal_reason='cancelled_by_user',cancel_requested_at=now(),completed_at=now(),active_run_id=NULL WHERE id=${first.turnId}`)
      const second = await openTurn('Continue', first), before = (await historyOf(second)).turns()
      // The next request repeats the stopped exchange unchanged and only appends.
      await finish(second, 'Continued')
      const history = await historyOf(await openTurn('And now', second))
      expect(history.turns().slice(0, before.length)).toEqual(before)
      expect(history.turns().length).toBeGreaterThan(before.length)
      const check = (open: boolean) => {
        expect(history.text()).toContain('STOPPEDKEPT')
        expect(history.text()).toContain('answer that was stopped')
        if (open) expect(history.text()).toContain('STOPPEDLOST')
        else expect(history.text()).not.toContain('STOPPEDLOST')
      }
      check(true)
      await history.verify()
      check(true)
      await lose('contact', lost)
      await history.verify()
      check(false)
      await history.reload()
      check(false)
      // The question itself taken back takes the whole exchange along.
      await lose('chat_message', first.messageId)
      await history.reload()
      expect(history.text()).not.toMatch(/STOPPEDKEPT|STOPPEDLOST/)
    })

    it.each(losses)('shows the readable entries of a chat search although they share common words with a refused one, and counts it: %s', async (_, lose) => {
      const source = await openTurn('Mein Chat über das Angebot')
      const other = await openTurn('Mein Chat über den Garten')
      const first = await openTurn('Search my chats')
      const ref = (at: Turn) => 'chat_message:' + at.messageId
      const found = (at: Turn, title: string, text: string) => ({ ref: 'chat_thread:' + at.threadId, title, matched_message_refs: [ref(at)], matching_excerpt: text })
      await storeStep(first, 1, 'workspace_read', { records: [found(source, 'Mein Chat über das Angebot', 'CLOSEDWORDS'), found(other, 'Mein Chat über den Garten', 'OPENWORDS')],
        read_adapter_meta: { query_shape: 'chat.topic_search' } })
      const history = await historyOf(await openTurn('Continue', first))
      expect(history.text()).toContain('CLOSEDWORDS')
      await lose('chat_message', source.messageId)
      for (const again of [history.verify, history.reload]) {
        await again()
        expect(history.text()).toContain('OPENWORDS')
        expect(history.text()).toContain('1 entry not available. 1 shown.')
        expect(history.text()).not.toMatch(/CLOSEDWORDS|das Angebot/)
      }
      await lose('chat_message', other.messageId)
      await history.reload()
      expect(history.text()).toContain('2 entries are not shown here')
      expect(history.text()).not.toMatch(/OPENWORDS|CLOSEDWORDS/)
    })

    // A mail belongs to its mailbox: it is private to another person when the mailbox is theirs.
    const mailLosses: [string, (mail: string, account: string) => Promise<unknown>][] = [
      ...losses.slice(0, 2).map(([name, lose]): [string, (mail: string) => Promise<unknown>] => [name, mail => lose('email_message', mail)]),
      ['the mailbox of another person', (_, account) => admin!.transaction().execute(async tx => {
        await sql`SET LOCAL session_replication_role=replica`.execute(tx)
        await sql`UPDATE integration_account SET user_id=${colleagueId}::uuid WHERE id=${account}`.execute(tx)
      })],
      ['a removed mailbox', (_, account) => exec(sql`UPDATE integration_account SET deleted_at=now() WHERE id=${account}`)],
    ]
    it.each(mailLosses)('reads the passage of a mail search exactly as long as its mail: %s', async (_, lose) => {
      const [lost, kept, lostBox, keptBox] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
      await admin!.transaction().execute(async tx => {
        await sql`SET LOCAL session_replication_role=replica`.execute(tx)
        for (const [id, account] of [[lost, lostBox], [kept, keptBox]] as const) {
          await sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status)
            VALUES (${account},${tenantId},${userId},'Passages','google',${account},'active')`.execute(tx)
          await sql`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,body_text,received_at)
            VALUES (${id},${tenantId},${userId},'google',${account},${id},'Subject','Body',now())`.execute(tx)
        }
      })
      const first = await openTurn('Search my mail')
      await storeStep(first, 1, 'workspace_read', { records: [[lost, 'PASSAGELOST'], [kept, 'PASSAGEKEPT']].map(([id, text]) => ({ ref: 'email_message:' + id, subject: text,
        matching_chunk_excerpt: { kind: 'matching_chunk_excerpt', text, chunk_ref: 'rag_chunk:' + randomUUID(), source_ref: 'email_message:' + id } })) })
      // Without the mail it was cut from, a passage proves nothing.
      await storeStep(first, 2, 'workspace_read', { records: [{ ref: 'email_message:' + kept, passage: { text: 'PASSAGELOOSE', chunk_ref: 'rag_chunk:' + randomUUID() } }] })
      const history = await historyOf(await openTurn('Continue', first))
      const shown = () => ['PASSAGELOST', 'PASSAGEKEPT', 'PASSAGELOOSE'].map(word => history.text().includes(word))
      expect(shown()).toEqual([true, true, false])
      await lose(lost, lostBox)
      for (const again of [history.verify, history.reload]) {
        await again()
        expect(shown()).toEqual([false, true, false])
      }
    })

    it.each(losses)('gives the state and the actions of the own background work by the check of their reader: %s', async (_, lose) => {
      const work = await openTurn('Wake up'), contact = randomUUID()
      await exec(sql`UPDATE chat_threads SET assigned_agent_id=${agentId}::uuid WHERE id=${work.threadId}`)
      await exec(sql`INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES (${contact},${tenantId},'ACTIONLOST','Contact')`)
      await exec(sql`DELETE FROM user_settings WHERE tenant_id=${tenantId} AND key='sara.proactive'`)
      await exec(sql`INSERT INTO user_settings(tenant_id,user_id,key,value) VALUES (${tenantId},${userId},'sara.proactive',
        ${JSON.stringify({ schema: 'sara.proactive.settings.v2', thread_id: work.threadId, session_id: work.sessionId, agent_id: agentId, interval_minutes: 60 })}::jsonb)`)
      const [one, two] = [await storeStep(work, 1, 'crm_contact_update', { id: contact }), await storeStep(work, 2, 'user_info_send', {})]
      const first = await openTurn('What did you do?')
      const foreign = await storeStep(first, 9, 'task_update', {})
      const action = (id: string, tool: string, object: object | null = null) => ({ ref: 'agent_session_step:' + id, tool, object })
      const page = (shape: string, records: object[]) => ({ records, read_adapter_meta: { query_shape: 'my_background_work.' + shape } })
      await storeStep(first, 1, 'workspace_read', page('status', [{ wake_prompt: 'STATEPRIVATE', enabled: true }]))
      await storeStep(first, 2, 'workspace_read', page('actions', [action(one, 'crm_contact_update', { ref: 'contact:' + contact, title: 'ACTIONLOST' }),
        action(two, 'ACTIONKEPT'), action(foreign, 'ACTIONFOREIGN')]))
      const history = await historyOf(await openTurn('Continue', first))
      const check = (state: boolean, lost: boolean, kept: boolean) => {
        const text = history.text()
        expect([text.includes('STATEPRIVATE'), text.includes('ACTIONLOST'), text.includes('ACTIONKEPT'), text.includes('ACTIONFOREIGN')]).toEqual([state, lost, kept, false])
      }
      check(true, true, true)
      await lose('contact', contact)
      await history.verify()
      check(true, false, true)
      await history.reload()
      check(true, false, true)
      // The thread of the background work itself: closed to AI, deleted or no longer the person's.
      if (_ === 'privacy to another person') await exec(sql`UPDATE chat_threads SET owner_user_id=${colleagueId}::uuid WHERE id=${work.threadId}`)
      else await lose('chat_thread', work.threadId)
      await history.verify()
      check(false, false, false)
      await history.reload()
      check(false, false, false)
      expect(history.text()).toContain('not shown here')
      await exec(sql`DELETE FROM user_settings WHERE tenant_id=${tenantId} AND key='sara.proactive'`)
    })

    /** Rows as their writers leave them, without the triggers and keys of tables this test does not need. */
    const fixture = (...rows: ReturnType<typeof sql>[]) => admin!.transaction().execute(async tx => {
      await sql`SET LOCAL session_replication_role=replica`.execute(tx)
      for (const row of rows) await row.execute(tx)
    })
    const hash = () => randomBytes(32).toString('hex')
    const definition = (id: string) => sql`INSERT INTO entity_type_definition(id,tenant_id,key,name_singular,name_plural,entity_kind,backing_type)
      VALUES (${id},${tenantId},${'type-' + id.slice(0, 8)},'Thing','Things','custom','generic_record')`
    const file = (id: string, version: string) => [sql`INSERT INTO assets(id,tenant_id,owner_id,original_filename,mime,current_version,status)
      VALUES (${id},${tenantId},${userId},'File','text/plain',1,'ready')`,
      sql`INSERT INTO asset_versions(id,asset_id,version_number,storage_path,filename,mime,size_bytes,checksum,status,created_by)
      VALUES (${version},${id},1,${version},'File','text/plain',1,${hash()},'ready',${userId})`]
    type Kind = { make: (id: string, part: string, at: Turn) => ReturnType<typeof sql>[]; lose: Record<string, (id: string, part: string) => ReturnType<typeof sql>>
      result?: (id: string, part: string, word: string) => object
      /** Its object carries the type of the record, so it exists before it is closed. */
      typed?: true }
    const kinds: Record<string, Kind> = {
      board: { make: id => [sql`INSERT INTO task_board(id,tenant_id,name) VALUES (${id},${tenantId},'Board')`],
        lose: { removed: id => sql`DELETE FROM task_board WHERE id=${id}` } },
      task_board: { make: id => [sql`INSERT INTO task_board(id,tenant_id,name) VALUES (${id},${tenantId},'Board')`],
        lose: { removed: id => sql`DELETE FROM task_board WHERE id=${id}` } },
      record_type: { make: id => [definition(id)], lose: { removed: id => sql`DELETE FROM entity_type_definition WHERE id=${id}` } },
      custom_entity_record: { make: (id, part) => [definition(part), sql`INSERT INTO custom_entity_record(id,tenant_id,entity_type_id,title,created_by_type)
          VALUES (${id},${tenantId},${part},'Row','user')`, sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,entity_type_definition_id)
          VALUES (${tenantId},'custom_entity_record',${id},${hash()},${part})`], typed: true,
        lose: { removed: id => sql`DELETE FROM custom_entity_record WHERE id=${id}`, 'its type removed': (_, part) => sql`DELETE FROM entity_type_definition WHERE id=${part}` } },
      hat: { make: id => [sql`INSERT INTO hats(id,tenant_id,name) VALUES (${id},${tenantId},'Hat')`], lose: { removed: id => sql`DELETE FROM hats WHERE id=${id}` } },
      agent: { make: id => [sql`INSERT INTO agent(id,name,role,tenant_id,agent_key,display_name) VALUES (${id},'Helper','project',${tenantId},${id},'Helper')`],
        lose: { disabled: id => sql`UPDATE agent SET status='disabled' WHERE id=${id}` } },
      user: { make: (id, part) => [sql`INSERT INTO user_profiles(id,email,tenant_id,user_id,is_active) VALUES (${part},${id + '@example.test'},${tenantId},${id},true)`],
        lose: { 'left the workspace': id => sql`UPDATE user_profiles SET is_active=false WHERE user_id=${id}` } },
      user_profile: { make: (id, part) => [sql`INSERT INTO user_profiles(id,email,tenant_id,user_id,is_active) VALUES (${id},${id + '@example.test'},${tenantId},${part},true)`],
        lose: { 'left the workspace': id => sql`UPDATE user_profiles SET is_active=false WHERE id=${id}` } },
      note_folder: { make: id => [sql`INSERT INTO note_folder(id,tenant_id,name,created_by) VALUES (${id},${tenantId},${id},${userId})`],
        lose: { deleted: id => sql`UPDATE note_folder SET deleted_at=now() WHERE id=${id}` } },
      note: { make: (id, part) => [...file(part, part), sql`INSERT INTO asset_text(asset_version_id,text_plain,text_source)
          VALUES (${part},'Body',(enum_range(NULL::asset_text_source_enum))[1])`,
          sql`INSERT INTO notes(id,tenant_id,owner_id,title,current_asset_id,current_asset_version_id) VALUES (${id},${tenantId},${userId},'Note',${part},${part})`],
        result: (id, _, word) => ({ records: [{ ref: 'note:' + id, title: 'Note', body_text: word }], read_adapter_meta: { query_shape: 'note.direct_lookup' } }),
        lose: { 'its text closed to AI': (_, part) => sql`UPDATE assets SET no_ai_usage=true WHERE id=${part}`,
          'its text removed': (_, part) => sql`DELETE FROM asset_text WHERE asset_version_id=${part}`, deleted: id => sql`UPDATE notes SET deleted_at=now() WHERE id=${id}` } },
      artifact_revision: { make: (id, part) => [...file(part, part),
          sql`INSERT INTO artifact_instance(id,tenant_id,public_id,owner_user_id,artifact_type,title) VALUES (${part},${tenantId},${part},${userId},'document','Report')`,
          sql`INSERT INTO artifact_revision(id,tenant_id,artifact_id,revision_number,source_schema_version,source_kind,source_sha256) VALUES (${id},${tenantId},${part},1,1,'agent_created',${hash()})`,
          sql`INSERT INTO artifact_output(tenant_id,revision_id,format,role,state,asset_version_id,byte_sha256,mime,size_bytes) VALUES (${tenantId},${id},'pdf','primary','ready',${part},${hash()},'application/pdf',1)`],
        lose: { 'its artifact deleted': (_, part) => sql`UPDATE artifact_instance SET deleted_at=now() WHERE id=${part}`,
          'its file closed to AI': (_, part) => sql`UPDATE assets SET no_ai_usage=true WHERE id=${part}`,
          'given to another person': (_, part) => sql`UPDATE artifact_instance SET owner_user_id=${colleagueId} WHERE id=${part}` } },
    }
    it.each(Object.keys(kinds))('costs one statement while nothing changed and withdraws a stored result with its source: %s', async name => {
      const { revalidateStart } = await import('./liveDispatch')
      const { loadCurrentChatInput } = await import('./currentInput')
      const { make, lose, result, typed } = kinds[name]!
      const ways: Record<string, (id: string, part: string) => Promise<unknown>> = {
        ...Object.fromEntries(losses.map(([way, run]) => [way, (id: string) => typed ? fixture(sql`UPDATE object_ref SET ${way === 'NoAI' ? sql`no_ai_usage=true`
          : way === 'deletion' ? sql`deleted_at=now()` : sql`visibility_scope='user',owner_user_id=${colleagueId}`} WHERE object_id=${id}`) : run(name, id)])),
        ...Object.fromEntries(Object.entries(lose).map(([way, statement]) => [way, (id: string, part: string) => fixture(statement(id, part))])) }
      const first = await openTurn('Read them')
      const stored = await Promise.all([...Object.keys(ways), 'kept'].map(async (way, index) => {
        const id = randomUUID(), part = randomUUID(), word = 'WORD' + index + randomUUID().slice(0, 8)
        await fixture(...make(id, part, first))
        await storeStep(first, index + 1, 'workspace_read', result?.(id, part, word) ?? { records: [{ ref: name + ':' + id, title: word }] })
        return { way, id, part, word }
      }))
      const at = await openTurn('Continue', first), key = keyOf(at), db = getDatabase()
      const receipt = { key, prepared: await inTenant(() => loadCurrentChatInput(db, key)) }
      const shown = () => { const text = receipt.prepared.history!.turns.map(row => row.content).join('\n'); return stored.filter(row => text.includes(row.word)).map(row => row.way) }
      const left = stored.map(row => row.way)
      expect(shown()).toEqual(left)
      const readers = vi.spyOn(await import('../runtime/chatCompactionLookup'), 'compactTurnOriginals')
      try {
        await inTenant(() => revalidateStart(db, receipt))
        // The rows alone decided. Otherwise this case would only prove the full check that was there before.
        expect(readers).not.toHaveBeenCalled()
        expect(shown()).toEqual(left)
        for (const { way, id, part } of stored.slice(0, -1)) {
          readers.mockClear()
          await ways[way]!(id, part)
          await inTenant(() => revalidateStart(db, receipt))
          left.splice(left.indexOf(way), 1)
          expect(shown(), way).toEqual(left)
          expect(readers).toHaveBeenCalled()
        }
      } finally { readers.mockRestore() }
    })

    it('does not take the bookkeeping of the last turn for a change of its sources, and still notices a withdrawal by the same rows', async () => {
      const { revalidateStart } = await import('./liveDispatch')
      const { loadCurrentChatInput } = await import('./currentInput')
      const contact = randomUUID(), first = await openTurn('Read it')
      await exec(sql`INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES (${contact},${tenantId},'BOOKKEEPING','Contact')`)
      await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash) VALUES (${tenantId}::uuid,'contact',${contact}::uuid,${hash()}) ON CONFLICT DO NOTHING`)
      await storeStep(first, 1, 'workspace_read', { records: [{ ref: 'contact:' + contact, title: 'BOOKKEEPING' }] })
      const answer = await finish(first, 'EARLIERANSWER')
      const at = await openTurn('Continue', first), key = keyOf(at), db = getDatabase()
      const receipt = { key, prepared: await inTenant(() => loadCurrentChatInput(db, key)) }, before = receipt.prepared.history!
      const text = () => receipt.prepared.history!.turns.map(row => row.content).join('\n')
      expect(text()).toContain('EARLIERANSWER')
      // The memory pass of the last turn and the index register the messages, the turn and the run while this turn starts.
      for (const [type, id] of [['chat_message', first.messageId], ['chat_message', answer], ['chat_message', at.messageId], ['chat_turn', first.turnId], ['chat_run', first.runId]])
        await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,visibility_scope,owner_user_id) VALUES (${tenantId}::uuid,${type},${id}::uuid,${hash()},'user',${userId}::uuid)
          ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET updated_at=clock_timestamp()`)
      await exec(sql`UPDATE object_ref SET updated_at=clock_timestamp(),last_enriched_at=clock_timestamp() WHERE tenant_id=${tenantId}::uuid AND object_id=ANY(${[contact, answer, first.turnId, first.runId]}::uuid[])`)
      const readers = vi.spyOn(await import('../runtime/chatCompactionLookup'), 'compactTurnOriginals')
      try {
        await inTenant(() => revalidateStart(db, receipt))
        expect(readers).not.toHaveBeenCalled()
        expect(receipt.prepared.history).toBe(before)
      } finally { readers.mockRestore() }
      await close('chat_message', answer)
      await inTenant(() => revalidateStart(db, receipt))
      expect(text()).not.toContain('EARLIERANSWER')
      await close('chat_run', first.runId)
      await inTenant(() => revalidateStart(db, receipt))
      expect(text()).not.toContain('BOOKKEEPING')
    })

    describe('an answer named from another chat', () => {
      /** The other chat: an exchange before the named answer, the exchange that ends with it, and a turn that runs now. */
      async function otherChat() {
        const statement = says('fact', 'NAMEDFACT' + randomUUID().slice(0, 8)), before = await openTurn(statement)
        const unit = await store('fact', before, statement)
        await storePage(before, [])
        const earlier = await finish(before, 'EARLIERTHERE'), named = await openTurn('Named there', before)
        await storePage(named, [])
        const answer = await finish(named, 'NAMEDTHERE'), running = await openTurn('Later there', named)
        return { before, earlier, named, answer, running, unit }
      }
      const written = (at: Turn) => sql`UPDATE agent_session_run SET updated_at=clock_timestamp() WHERE id=${at.runId}::uuid`

      it('counts for its versions what can withdraw it, and nothing of the turns after it', async () => {
        const { disclosureQuery } = await import('../../../db/operations/chatDisclosureRows')
        const { before, earlier, named, answer, running, unit } = await otherChat(), key = keyOf(await openTurn('Continue'))
        const refs = ['chat_message:' + answer, 'atomic_unit:' + unit], id = named.threadId
        const versions = () => inTenant(() => getDatabase().transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute(async tx =>
          (await disclosureQuery(tx, key, { refs, steps: [], pages: [], unbound: [], history: [] }, ''))(tx)))
        /** The parts that are different after a change. The change leaves the revision of the chat alone, so its own row has to show it. */
        const moved = async (change: () => Promise<unknown>) => {
          const was = await versions()
          await change()
          const now = await versions()
          return (['source', 'messages', 'records', 'units'] as const).filter(part => JSON.stringify(was[part]) !== JSON.stringify(now[part]))
        }
        const message = (row: string, change: ReturnType<typeof sql>) => () => fixture(sql`UPDATE chat_messages SET ${change} WHERE id=${row}::uuid`)
        const chat = (change: ReturnType<typeof sql>) => () => fixture(sql`UPDATE chat_threads SET ${change} WHERE id=${id}::uuid`)
        expect((await versions()).units?.[refs[1]!]).toBeTruthy()

        expect(await moved(() => fixture(written(running))), 'the run of a later turn').toEqual([])
        expect(await moved(() => storePage(running, [])), 'a page of a later turn').toEqual([])
        expect(await moved(() => fixture(sql`UPDATE chat_turn SET status='background' WHERE id=${running.turnId}::uuid`)), 'the state of a later turn').toEqual([])
        await fixture(sql`UPDATE chat_turn SET status='running' WHERE id=${running.turnId}::uuid`)

        const cases: [string, () => Promise<unknown>, string][] = [
          // First, while everything it needs is still open.
          ['its knowledge taken back in the later turn', () => change('knowledge_retract', unit, running), 'units'],
          ['the answer corrected', message(answer, sql`content='CORRECTEDTHERE'`), 'messages'],
          ['the answer superseded', message(answer, sql`superseded_by_message_id=${running.messageId}::uuid`), 'messages'],
          ['the answer without AI', message(answer, sql`ai_context_enabled=false`), 'messages'],
          ['the answer deleted', message(answer, sql`deleted_at=now()`), 'messages'],
          ['its question deleted', message(named.messageId, sql`deleted_at=now()`), 'messages'],
          ['the answer before it deleted', message(earlier, sql`deleted_at=now()`), 'messages'],
          ['its turn changed', () => fixture(sql`UPDATE chat_turn SET terminal_reason='changed' WHERE id=${named.turnId}::uuid`), 'messages'],
          ['its run changed', () => fixture(written(named)), 'messages'],
          ['the run before it changed', () => fixture(written(before)), 'messages'],
          ['a page before it changed', () => fixture(sql`UPDATE tool_broker_run SET completed_at=clock_timestamp() WHERE agent_session_run_id=${before.runId}::uuid`), 'messages'],
          ['NoAI on the answer', () => close('chat_message', answer), 'messages'],
          ['NoAI on its question', () => close('chat_message', named.messageId), 'messages'],
          ['NoAI on the chat', () => close('chat_thread', id), 'messages'],
          ['the chat archived', chat(sql`is_archived=true`), 'messages'],
          ['the chat shared', chat(sql`visibility='tenant'`), 'messages'],
          ['the chat of somebody else', chat(sql`owner_user_id=${colleagueId}::uuid`), 'messages'],
          ['the role of the member', () => fixture(sql`UPDATE user_roles SET role=role WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid`), 'source'],
        ]
        for (const [name, change, part] of cases) expect(await moved(change), name).toContain(part)
        await fixture(sql`UPDATE user_profiles SET is_active=false WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid`)
        try { expect(await moved(() => fixture(sql`UPDATE user_profiles SET is_active=true WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid`)), 'the membership').toContain('source') }
        finally { await fixture(sql`UPDATE user_profiles SET is_active=true WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid`) }

        await fixture(sql`UPDATE chat_threads SET owner_user_id=${userId}::uuid, visibility='private', is_archived=false WHERE id=${id}::uuid`)
        // Without its own turn nothing says up to where it was read, so every turn of that chat counts.
        expect(await moved(() => fixture(sql`UPDATE chat_turn SET final_message_id=NULL WHERE id=${named.turnId}::uuid`)), 'the answer loses its turn').toContain('messages')
        expect(await moved(() => fixture(written(running))), 'a later run beside an answer without a turn').toContain('messages')
        expect(await moved(() => fixture(sql`DELETE FROM chat_threads WHERE id=${id}::uuid`)), 'the chat deleted').toContain('messages')
      }, 90_000)

      it('reads nothing again while a later turn runs there, and lets the answer go when it is withdrawn', async () => {
        const { revalidateStart } = await import('./liveDispatch')
        const { loadCurrentChatInput } = await import('./currentInput')
        const { answer, running } = await otherChat(), first = await openTurn('Read it')
        await storeStep(first, 1, 'workspace_read', { records: [{ ref: 'chat_message:' + answer, title: 'NAMEDTHERE' }] })
        await finish(first, 'Read')
        const at = await openTurn('Continue', first), key = keyOf(at), db = getDatabase()
        const receipt = { key, prepared: await inTenant(() => loadCurrentChatInput(db, key)) }, before = receipt.prepared.history!
        const text = () => receipt.prepared.history!.turns.map(row => row.content).join('\n')
        expect(text()).toContain('NAMEDTHERE')
        await inTenant(() => revalidateStart(db, receipt))
        const readers = vi.spyOn(await import('../runtime/chatCompactionLookup'), 'compactTurnOriginals')
        try {
          await fixture(written(running))
          await inTenant(() => revalidateStart(db, receipt))
          expect(readers).not.toHaveBeenCalled()
          expect(receipt.prepared.history).toBe(before)
        } finally { readers.mockRestore() }
        await fixture(sql`UPDATE chat_messages SET deleted_at=now() WHERE id=${answer}::uuid`)
        await inTenant(() => revalidateStart(db, receipt))
        expect(text()).not.toContain('NAMEDTHERE')
      })
    })

    it('reads for a start only the rows it has not read yet, and holds the same versions as one full read', async () => {
      const { disclosureQuery, basis } = await import('../../../db/operations/chatDisclosureRows')
      const first = await openTurn('Read them'), names: string[] = [], entries: string[] = []
      for (const [name, { make }] of Object.entries(kinds)) for (let i = 0; i < 2; i++) {
        const id = randomUUID()
        await fixture(...make(id, randomUUID(), first))
        // Several names of one record share its rows.
        names.push(name + ':' + id, basis.gone + ':' + id, ...name === 'contact' ? ['person:' + id] : [])
      }
      for (const colour of ['ROTGOLD', 'BLAUGRAU', 'GRASGRÜN']) {
        const statement = says('fact', colour), said = await openTurn(statement)
        entries.push('atomic_unit:' + await store('fact', said, statement), 'chat_message:' + said.messageId, 'chat_thread:' + said.threadId)
      }
      await finish(first, 'Read')
      const at = await openTurn('Continue', first), key = keyOf(at)
      const read1 = await storeStep(first, 1, 'workspace_read', { records: [] }), read2 = await storeStep(first, 2, 'workspace_read', { records: [] }), read3 = await storeStep(first, 3, 'workspace_read', { records: [] })
      const keys = (refs: string[], steps: string[]) => ({ refs, steps, pages: [], unbound: [], history: [first.messageId] })
      const all = [...names, ...entries], every = (n: number, rest: number) => all.filter((_, index) => index % n !== rest)
      await inTenant(() => getDatabase().transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute(async tx => {
        const read = async (refs: string[], steps: string[] = [], known?: Parameters<typeof disclosureQuery>[4]) => (await disclosureQuery(tx, key, keys(refs, steps), '', known))(tx)
        // More names than before, fewer, others, the same, and none in common.
        for (const [before, now] of [[every(2, 0), all], [all, every(2, 0)], [every(3, 0), every(3, 1)], [all, all], [names, entries], [entries, names]] as const) {
          const live = await read(before, [read1, read2]), whole = await read(now, [read2, read3]), merged = await read(now, [read2, read3], { refs: new Set(before), steps: new Set([read1, read2]), live })
          const { records, units, steps, ...rest } = merged, { records: allRecords, units: allUnits, steps: allSteps, ...allRest } = whole
          expect(rest).toEqual(allRest)
          expect(steps).toEqual(allSteps)
          expect(Object.keys(steps!).sort()).toEqual([read2, read3].sort())
          for (const ref of now) expect([ref, records?.[ref], units?.[ref]]).toEqual([ref, allRecords?.[ref], allUnits?.[ref]])
        }
        expect(Object.keys((await read(all)).units ?? {})).toHaveLength(3)
        // What is still unread changes the values, never the text: the plan of the first read serves the others of the turn.
        const text = async (refs: string[], known?: Parameters<typeof disclosureQuery>[4]) => { let sent = ''
          await (await disclosureQuery(tx, key, keys(refs, [read1]), '', known))({ isTransaction: false, executeQuery: async (query: { sql: string }) => { sent = query.sql; return { rows: [{ counters: [] }] } } } as never)
          return sent }
        expect(await text(all, { refs: new Set(all.slice(1)), steps: new Set([read1]), live: await read(all) })).toBe(await text(all))
        expect(await text([names[0]!])).not.toBe(await text(all))
      }))
    }, 90_000)

    it('makes no plan for a check that is thrown away, and goes to a connection that has the plan', async () => {
      const { disclosureQuery } = await import('../../../db/operations/chatDisclosureRows')
      const first = await openTurn('Read it'), key = keyOf(await openTurn('Continue', first)), db = getDatabase()
      const asked = { refs: ['contact:' + randomUUID(), 'hat:' + randomUUID()], steps: [], pages: [], unbound: [], history: [] }
      const read = await disclosureQuery(db, key, asked, '')
      let text = ''
      await read({ isTransaction: false, executeQuery: async (query: { sql: string }) => { text = query.sql; return { rows: [{ counters: [] }] } } } as never)
      /** Over all free connections, as in a running Core, where several can have the plan. */
      const plans = async () => {
        const rows = (await inTenant(() => Promise.all(Array.from({ length: 10 }, () => sql<{ pid: number; has: number; kept: number; made: number }>`
          SELECT pg_backend_pid() AS pid, count(*)::int AS has, coalesce(sum(generic_plans),0)::int AS kept, coalesce(sum(custom_plans),0)::int AS made, pg_sleep(0.1)
          FROM pg_prepared_statements WHERE statement=${text}`.execute(db))))).flatMap(result => result.rows)
        const each = [...new Map(rows.map(row => [row.pid, row])).values()], sum = (name: 'has' | 'kept' | 'made') => each.reduce((total, row) => total + row[name], 0)
        return { has: sum('has'), kept: sum('kept'), made: sum('made') }
      }
      await inTenant(() => read(db))
      const before = await plans()
      expect(before.has).toBeGreaterThan(0)
      for (const times of [1, 2, 3]) {
        await inTenant(() => read(db))
        // No connection learned the statement anew, and none made a plan for one use.
        expect(await plans()).toEqual({ has: before.has, kept: before.kept + times, made: before.made })
      }
    })

    it('gives an entry a new version for its own program only, also when that can no longer be resolved', async () => {
      const { disclosureQuery } = await import('../../../db/operations/chatDisclosureRows')
      const { persistChatProgramMemoryEvidence } = await import('../runtime/chatMemoryPassWire')
      const asked = await openTurn('Compute it'), entries: { ref: string; program: string }[] = []
      for (const [index, colour] of ['ROSTROT', 'NACHTBLAU', 'MOOSGRUEN'].entries()) {
        const statement = says('fact', colour), unit = await store('fact', await openTurn(statement), statement)
        const turn = await openTurn('Program ' + index), program = await storeStep(turn, 1, 'code.run', { result: 'RESULT' })
        await persistChatProgramMemoryEvidence(admin!, { tenantId, stepId: program, generation: 1, evidence: {
          sessionId: turn.sessionId, turnId: turn.turnId, sourceMessageId: turn.messageId, reads: [], sources: { ...nothing, sourceRefs: [] }, result: 'RESULT' } })
        const reply = await finish(turn, 'Computed'), run = randomUUID()
        // The last one names its reply in capital letters.
        const lineage = { thread_id: turn.threadId, session_id: turn.sessionId, steps: [{ step_id: program, reply_id: index === 2 ? reply.toUpperCase() : reply }] }
        await fixture(sql`UPDATE chat_turn SET terminal_reason='assistant_reply_persisted' WHERE id=${turn.turnId}`,
          sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,source_hash) VALUES (${run},${tenantId},'chat_run',${turn.runId},${hash()})`,
          sql`INSERT INTO atomic_unit_evidence SELECT (jsonb_populate_record(e, jsonb_build_object('id',gen_random_uuid(),'evidence_object_ref_id',${run}::uuid,'canonical_address_hash','\\x'||${hash()}::text,
            'policy_snapshot_json',coalesce(e.policy_snapshot_json,'{}'::jsonb)||jsonb_build_object('chat_program',${JSON.stringify(lineage)}::jsonb)))).* FROM atomic_unit_evidence e WHERE e.unit_id=${unit} LIMIT 1`)
        entries.push({ ref: 'atomic_unit:' + unit, program })
      }
      await finish(asked, 'Yes')
      const key = keyOf(await openTurn('Continue', asked)), refs = entries.map(row => row.ref)
      const versions = (named: string[]) => inTenant(() => getDatabase().transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute(async tx =>
        (await (await disclosureQuery(tx, key, { refs: named, steps: [], pages: [], unbound: [], history: [] }, ''))(tx)).units!))
      const changed = async (change: ReturnType<typeof sql>) => {
        const before = await versions(refs)
        await fixture(change)
        const after = await versions(refs)
        // Alone an entry has the same version as beside the others.
        for (const ref of refs) expect((await versions([ref]))[ref], ref).toBe(after[ref])
        return refs.map(ref => before[ref] !== after[ref])
      }
      expect(Object.keys(await versions(refs)).sort()).toEqual([...refs].sort())
      const evidence = (program: string) => sql`UPDATE agent_session_context_block SET metadata=metadata||'{"changed":true}'::jsonb WHERE id=${program} AND tenant_id=${tenantId}`
      expect(await changed(evidence(entries[0]!.program))).toEqual([true, false, false])
      expect(await changed(evidence(entries[2]!.program))).toEqual([false, false, true])
      expect(await changed(sql`UPDATE agent_session_step SET result_status='error' WHERE id=${entries[1]!.program}`)).toEqual([false, true, false])
      expect(await changed(sql`UPDATE agent_session_step SET result_status='error' WHERE id=${entries[2]!.program}`)).toEqual([false, false, true])
    }, 90_000)

    it('says again only the result of the last answer that the conversation does not hold, under its own number', async () => {
      const first = await openTurn('Read two contacts')
      const records = ['STANDSINCHAT', 'MISSINGINCHAT'].map(title => ({ title, ref: 'contact:' + randomUUID() }))
      for (const row of records) await exec(sql`INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES (${row.ref.slice(8)},${tenantId},${row.title},'Contact')`)
      await storePage(first, records)
      await storeStep(first, 1, 'workspace_read', { records: records.slice(0, 1) })
      await cite(await finish(first, 'Both are there [1] [2]'), [card(records[0]!.ref, records[0]!.title, 1), card(records[1]!.ref, records[1]!.title, 2)])
      const at = await openTurn('Continue', first), whole = (await start(at)).input.turn, shown = whole.slice(whole.indexOf('## Revalidated results'))
      expect(shown).toContain('[2] `MISSINGINCHAT`')
      expect(shown).toContain('mapping from your last answer: [1], [2].')
      expect(shown).toContain('1 other result of that answer stands in the conversation above and is not repeated. The numbers of that answer for them: [1] `STANDSINCHAT`.')
      expect(shown.split('STANDSINCHAT')).toHaveLength(2)
      await close('contact', records[1]!.ref.slice(8))
      expect((await start(at)).input.turn).not.toContain('MISSINGINCHAT')
    })

    /** Ends a turn as its worker does: with its checkpoint and the conversation it had sent. */
    const endWithProof = async (at: Turn, answerText: string) => {
      const { loadCurrentChatInput } = await import('./currentInput')
      const { carriedProof } = await import('./disclosure')
      const { conversationToKeep, keepConversation } = await import('./sentConversation')
      const { createChatSentTranscriptWriter } = await import('../runtime/chatSentTranscriptStore')
      const prepared = await inTenant(() => loadCurrentChatInput(getDatabase(), keyOf(at))), proof = carriedProof(prepared)
      const question = (await sql<{ content: string }>`SELECT content FROM chat_messages WHERE id=${at.messageId}`.execute(admin!)).rows[0]!.content
      await finish(at, answerText)
      const kept = proof && conversationToKeep(prepared.history!, proof, prepared.records?.refs ?? [])
      await inTenant(() => getDatabase().transaction().execute(async tx => {
        await createChatSentTranscriptWriter(tx, { tenantId, threadId: at.threadId, sessionId: at.sessionId, actorUserId: userId })({
          id: randomUUID(), tenant_id: tenantId, session_id: at.sessionId, generation: 0, created_at: new Date(), block_type: 'chat_sent_transcript', content: 'turn',
          metadata: { schema: 'sara.chat-sent-transcript.v1', transcript_kind: 'logical_source_checkpoint', source_message_id: at.messageId, actor_user_id: userId,
            thread_id: at.threadId, messages: [{ role: 'user', content: question }], message_metadata: [{}], run_ids: [at.runId], compaction_generation: 0 } })
        if (kept) await keepConversation(tx, { tenantId, sessionId: at.sessionId }, kept)
      }))
      return proof
    }
    /** The next start, once with what the last turn proved and once in full. Both must say the same. */
    const nextStart = async (at: Turn) => {
      const { loadCurrentChatInput } = await import('./currentInput')
      const receipts = await import('../../../db/operations/chatReadReceipts'), authority = await import('../../../services/chat/ChatCompactedToolResultAuthority')
      const load = async () => {
        const parents = vi.spyOn(authority, 'compactReceiptParents'), answers = vi.spyOn(receipts, 'historyAnswerReceipts')
        try {
          const prepared = await inTenant(() => loadCurrentChatInput(getDatabase(), keyOf(at)))
          return { taken: !!prepared.history!.parts.sent, turns: JSON.parse(JSON.stringify(prepared.history!.turns)) as object[], text: prepared.history!.turns.map(row => row.content).join('\n'),
            asked: parents.mock.calls.flatMap(call => call[2]), answers: answers.mock.calls.flatMap(call => call[3]) }
        } finally { parents.mockRestore(); answers.mockRestore() }
      }
      const carried = await load(), release = process.env.BUILD_COMMIT
      process.env.BUILD_COMMIT = 'another release'
      try {
        const full = await load()
        expect(carried.turns).toEqual(full.turns)
        return { ...carried, full }
      } finally { process.env.BUILD_COMMIT = release }
    }
    describe('what the last turn proved', () => {
      let release: string | undefined
      beforeEach(() => { release = process.env.BUILD_COMMIT; process.env.BUILD_COMMIT = 'this release' })
      afterEach(() => { if (release === undefined) delete process.env.BUILD_COMMIT; else process.env.BUILD_COMMIT = release })

      it.each(Object.keys(kinds))('is taken over while nothing changed and never after a withdrawal between two turns: %s', async name => {
        const { make, lose, result, typed } = kinds[name]!
        const ways: Record<string, (id: string, part: string) => Promise<unknown>> = {
          ...Object.fromEntries(losses.map(([way, run]) => [way, (id: string) => typed ? fixture(sql`UPDATE object_ref SET ${way === 'NoAI' ? sql`no_ai_usage=true`
            : way === 'deletion' ? sql`deleted_at=now()` : sql`visibility_scope='user',owner_user_id=${colleagueId}`} WHERE object_id=${id}`) : run(name, id)])),
          ...Object.fromEntries(Object.entries(lose).map(([way, statement]) => [way, (id: string, part: string) => fixture(statement(id, part))])) }
        const first = await openTurn('Read them')
        const stored = await Promise.all([...Object.keys(ways), 'kept'].map(async (way, index) => {
          const id = randomUUID(), part = randomUUID(), word = 'WORD' + index + randomUUID().slice(0, 8)
          await fixture(...make(id, part, first))
          await storeStep(first, index + 1, 'workspace_read', result?.(id, part, word) ?? { records: [{ ref: name + ':' + id, title: word }] })
          return { way, id, part, word }
        }))
        await finish(first, 'Read')
        const second = await openTurn('Continue', first)
        const proof = await endWithProof(second, 'Second')
        expect(proof).toBeDefined()
        for (const { word } of stored) expect(JSON.stringify(proof)).not.toContain(word)
        const third = await openTurn('And now', second)
        const same = await nextStart(third)
        expect(stored.filter(row => same.text.includes(row.word)).map(row => row.way)).toEqual(stored.map(row => row.way))
        expect(same.taken).toBe(true)
        expect(same.full.taken).toBe(false)
        expect(same.asked).toEqual([])
        expect(same.full.asked.length).toBeGreaterThan(0)
        for (const { way, id, part } of stored.slice(0, -1)) await ways[way]!(id, part)
        const after = await nextStart(third)
        expect(after.taken).toBe(false)
        expect(stored.filter(row => after.text.includes(row.word)).map(row => row.way)).toEqual(['kept'])
        // Only what changed is asked again.
        expect(after.asked).not.toContain(name + ':' + stored.at(-1)!.id)
      })

      it.each(losses)('is loaded in full when something of it is withdrawn while the turn runs, and keeps one row per chat: %s', async (_, lose) => {
        const { revalidateStart } = await import('./liveDispatch')
        const { loadCurrentChatInput } = await import('./currentInput')
        const { historyLoss } = await import('../runtime/withdrawnHistory')
        const ids = [randomUUID(), randomUUID()], first = await openTurn('Read them')
        for (const [index, id] of ids.entries()) {
          await exec(sql`INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES (${id},${tenantId},${'TAKENOVER' + index},'Contact')`)
          await storeStep(first, index + 1, 'workspace_read', { records: [{ ref: 'contact:' + id, title: 'TAKENOVER' + index }] })
        }
        await finish(first, 'Read')
        let last = first
        for (const words of ['Second', 'Third']) { last = await openTurn(words, last); await endWithProof(last, words + ' answer') }
        expect((await sql<{ n: number }>`SELECT count(*)::int AS n FROM agent_session_context_block WHERE session_id=${first.sessionId} AND block_type='chat_sent_conversation'`.execute(admin!)).rows[0]!.n).toBe(1)
        const at = await openTurn('Continue', last), key = keyOf(at), db = getDatabase()
        const receipt = { key, prepared: await inTenant(() => loadCurrentChatInput(db, key)) }, before = receipt.prepared.history!
        const text = () => receipt.prepared.history!.turns.map(row => row.content).join('\n')
        expect(before.parts.sent).toBeDefined()
        await inTenant(() => revalidateStart(db, receipt))
        expect(receipt.prepared.history).toBe(before)
        await lose('contact', ids[0]!)
        await inTenant(() => revalidateStart(db, receipt))
        expect(receipt.prepared.history!.parts.sent).toBeUndefined()
        expect(text()).not.toContain('TAKENOVER0')
        expect(text()).toContain('TAKENOVER1')
        // The words that went are known, so a draft or a call that repeats them is found.
        const loss = historyLoss(before, receipt.prepared.history)!
        expect([...loss.replayed]).toEqual(['contact:' + ids[0]])
        expect(loss.words.has('takenover0')).toBe(true)
        await inTenant(() => revalidateStart(db, receipt))
        await lose('chat_message', first.messageId)
        await inTenant(() => revalidateStart(db, receipt))
        expect(text()).not.toMatch(/TAKENOVER|Read them/)
      })

      it.each(losses)('withdraws a source between two turns from the kept part and from the last exchange, which is read beside the comparison: %s', async (_, lose) => {
        const [both, stays] = [randomUUID(), randomUUID()], first = await openTurn('Read them')
        for (const [id, name] of [[both, 'LOSTSOURCE'], [stays, 'KEPTSOURCE']]) await exec(sql`INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES (${id},${tenantId},${name},'Contact')`)
        await storeStep(first, 1, 'workspace_read', { records: [{ ref: 'contact:' + both, title: 'INKEPTPART' }] })
        await storeStep(first, 2, 'workspace_read', { records: [{ ref: 'contact:' + stays, title: 'STAYSINKEPTPART' }] })
        await finish(first, 'Read')
        const second = await openTurn('Read it again', first)
        await storeStep(second, 1, 'workspace_read', { records: [{ ref: 'contact:' + both, title: 'INLASTEXCHANGE' }] })
        await storeStep(second, 2, 'workspace_read', { records: [{ ref: 'contact:' + stays, title: 'STAYSINLASTEXCHANGE' }] })
        expect(await endWithProof(second, 'Second')).toBeDefined()
        const third = await openTurn('And now', second), before = await nextStart(third)
        expect(before.taken).toBe(true)
        for (const word of ['INKEPTPART', 'INLASTEXCHANGE', 'STAYSINKEPTPART', 'STAYSINLASTEXCHANGE']) expect(before.text).toContain(word)
        await lose('contact', both)
        const after = await nextStart(third)
        expect(after.taken).toBe(false)
        expect(after.text.replaceAll('STAYSINKEPTPART', '').replaceAll('STAYSINLASTEXCHANGE', '')).not.toMatch(/INKEPTPART|INLASTEXCHANGE/)
        for (const word of ['STAYSINKEPTPART', 'STAYSINLASTEXCHANGE']) expect(after.text).toContain(word)
      })

      it.each(losses)('carries earlier answers, and drops one with its source, a quoted answer or its own message: %s', async (_, lose) => {
        const contacts = await Promise.all(['LOSTSOURCE', 'KEPTSOURCE'].map(async title => {
          const id = randomUUID()
          await exec(sql`INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES (${id},${tenantId},${title},'Contact')`)
          return { id, ref: 'contact:' + id, title }
        }))
        const turns: Turn[] = []
        for (const contact of contacts) {
          const at = await openTurn('About ' + contact.title, turns.at(-1))
          await storePage(at, [{ ref: contact.ref, title: contact.title }])
          await cite(await finish(at, 'ANSWER' + contact.title), [card(contact.ref, contact.title, 1)])
          turns.push(at)
        }
        const plain = await openTurn('No source', turns.at(-1))
        const plainAnswer = await finish(plain, 'PLAINANSWER')
        const proving = await openTurn('Prove it', plain)
        expect(await endWithProof(proving, 'PROVINGANSWER')).toBeDefined()
        const next = await openTurn('Continue', proving), same = await nextStart(next)
        for (const word of ['ANSWERLOSTSOURCE', 'ANSWERKEPTSOURCE', 'PLAINANSWER', 'PROVINGANSWER']) expect(same.text).toContain(word)
        expect(same.full.answers).toContain(plainAnswer)
        expect(same.answers).not.toContain(plainAnswer)
        await lose('contact', contacts[0]!.id)
        const without = await nextStart(next)
        expect(without.text).not.toContain('ANSWERLOSTSOURCE')
        expect(without.text).toContain('ANSWERKEPTSOURCE')
        await lose('chat_message', plainAnswer)
        const last = await nextStart(next)
        expect(last.text).not.toContain('PLAINANSWER')
        expect(last.text).toContain('ANSWERKEPTSOURCE')
      })

      it('shows a result again that was closed when the last turn proved it and is open now', async () => {
        const id = randomUUID(), first = await openTurn('Read it')
        await exec(sql`INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES (${id},${tenantId},'REOPENED','Contact')`)
        await storeStep(first, 1, 'workspace_read', { records: [{ ref: 'contact:' + id, title: 'REOPENED' }] })
        await finish(first, 'Read')
        await close('contact', id)
        const second = await openTurn('Continue', first)
        await endWithProof(second, 'Second')
        const third = await openTurn('And now', second)
        expect((await nextStart(third)).text).not.toContain('REOPENED')
        await close('contact', id, false)
        expect((await nextStart(third)).text).toContain('REOPENED')
      })

      it('is not taken over by another member, after a change of role or when it cannot be read', async () => {
        const { standing } = await import('./carriedProof')
        const id = randomUUID(), first = await openTurn('Read it')
        await exec(sql`INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES (${id},${tenantId},'BOUNDWORD','Contact')`)
        await storeStep(first, 1, 'workspace_read', { records: [{ ref: 'contact:' + id, title: 'BOUNDWORD' }] })
        await finish(first, 'Read')
        const second = await openTurn('Continue', first), proof = (await endWithProof(second, 'Second'))!
        const third = await openTurn('And now', second)
        expect((await nextStart(third)).asked).toEqual([])
        // Nothing read, nothing known: an empty answer of the statement keeps no decision.
        expect(standing(proof, { source: null, messages: '', earlier: null, transcript: null, writes: null, steps: null, records: null, units: null, current: false }).sources.size).toBe(0)
        await exec(sql`UPDATE user_roles SET role='admin' WHERE tenant_id=${tenantId} AND user_id=${userId}`)
        try { expect((await nextStart(third)).asked).toContain('contact:' + id) }
        finally { await exec(sql`UPDATE user_roles SET role='user' WHERE tenant_id=${tenantId} AND user_id=${userId}`) }
        await exec(sql`DELETE FROM agent_session_context_block WHERE tenant_id=${tenantId} AND session_id=${first.sessionId} AND block_type='chat_sent_conversation'`)
        const without = await nextStart(third)
        expect(without.asked).toContain('contact:' + id)
        expect(without.text).toContain('BOUNDWORD')
      })
    })

    /** One stored result behind an answer. `lose` takes away what it rests on in one way; every way has a chat of its own. */
    const watched = async (tool: string, build: (first: Turn, word: string) => Promise<object>, lose: () => Promise<unknown>, cited?: () => string,
      after?: (step: string) => Promise<unknown>) => {
      const { revalidateStart } = await import('./liveDispatch')
      const { loadCurrentChatInput } = await import('./currentInput')
      const word = 'WATCHED' + randomUUID().slice(0, 8)
      let first = await openTurn('Read it')
      const result = await build(first, word)
      const stored = await storeStep(first, 1, tool, result)
      await after?.(stored)
      if (cited) {
        await storePage(first, [{ ref: cited(), title: 'Shown' }])
        await cite(await finish(first, 'ANSWER' + word), [card(cited(), 'Shown', 1)])
        // Without a read of its own an answer rests on what the answer before it had read.
        await storePage(first = await openTurn('Other subject', first), [])
        await finish(first, 'STILLVISIBLE')
      }
      const at = await openTurn('Continue', first), key = keyOf(at), db = getDatabase()
      const receipt = { key, prepared: await inTenant(() => loadCurrentChatInput(db, key)) }
      const text = () => receipt.prepared.history!.turns.map(row => row.content).join('\n')
      expect(text()).toContain(word)
      if (cited) expect(text()).toContain('ANSWER' + word)
      const steps = vi.spyOn(await import('../runtime/chatCompactionLookup'), 'compactTurnOriginals')
      const answers = vi.spyOn(await import('../../../db/operations/chatReadReceipts'), 'historyAnswerReceipts')
      try {
        await inTenant(() => revalidateStart(db, receipt))
        expect(steps).not.toHaveBeenCalled()
        expect(answers).not.toHaveBeenCalled()
        expect(text()).toContain(word)
        await lose()
        await inTenant(() => revalidateStart(db, receipt))
        expect(text()).not.toContain(word)
        if (cited) expect(text()).toContain('STILLVISIBLE')
      } finally { steps.mockRestore(); answers.mockRestore() }
    }

    it.each(['page closed to AI', 'page deleted', 'record of the page closed to AI', 'page of another chat now'])(
      'ends the turn when the page the message was sent from is withdrawn between two sends: %s', async way => {
        const { revalidateStart } = await import('./liveDispatch')
        const { loadCurrentChatInput } = await import('./currentInput')
        const first = await openTurn('Before')
        await finish(first, 'Answer before')
        const page = randomUUID(), contact = randomUUID()
        await exec(sql`INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES (${contact},${tenantId},'Page','Contact')`)
        await exec(sql`INSERT INTO chat_messages(id,thread_id,role,semantic_type,message_key,content,message_params) VALUES (${page},${first.threadId},'system','system_notice',
          'chat.runtime.companionContext','PAGEWORDS',${JSON.stringify({ companion_context: { send_bound: true, path: '/contacts', object: { type: 'contact', id: contact } }, sender: { class: 'machine' } })}::jsonb)`)
        await exec(sql`DELETE FROM user_settings WHERE tenant_id=${tenantId} AND user_id=${userId} AND key='sara.companion'`)
        await exec(sql`INSERT INTO user_settings(tenant_id,user_id,key,value) VALUES (${tenantId},${userId},'sara.companion',${JSON.stringify({ thread_id: first.threadId })}::jsonb)`)
        const at = await openTurn('Continue', first), key = keyOf(at), db = getDatabase()
        await exec(sql`UPDATE chat_messages SET message_params=${JSON.stringify({ companion_page_id: page, sender: { class: 'owner', user_id: userId } })}::jsonb WHERE id=${at.messageId}`)
        try {
          const receipt = { key, prepared: await inTenant(() => loadCurrentChatInput(db, key)) }
          expect(receipt.prepared.input.turn).toContain('PAGEWORDS')
          const source = vi.spyOn(await import('../../../db/operations/chatContinuity'), 'readChatContinuity')
          try {
            await inTenant(() => revalidateStart(db, receipt))
            expect(source).not.toHaveBeenCalled()
          } finally { source.mockRestore() }
          if (way === 'page closed to AI') await close('chat_message', page)
          else if (way === 'page deleted') await exec(sql`UPDATE chat_messages SET deleted_at=now() WHERE id=${page}`)
          else if (way === 'record of the page closed to AI') await close('contact', contact)
          else await exec(sql`UPDATE user_settings SET value=${JSON.stringify({ thread_id: randomUUID() })}::jsonb WHERE tenant_id=${tenantId} AND user_id=${userId} AND key='sara.companion'`)
          await expect(inTenant(() => revalidateStart(db, receipt))).rejects.toThrow('CHAT_START_MESSAGE_CHANGED')
        } finally { await exec(sql`DELETE FROM user_settings WHERE tenant_id=${tenantId} AND user_id=${userId} AND key='sara.companion'`) }
      })

    /** An entry of the development history with its ledger source, as the writer stores it. */
    const developmentEntry = async (text: string) => {
      const [id, subject, source, event] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()], bytes = randomBytes(32)
      await fixture(sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,source_hash) VALUES (${subject},${tenantId},'dev_topic',${randomUUID()},'s')`,
        sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,source_hash,source_external_id) VALUES (${source},${tenantId},'dev_ledger_event',${randomUUID()},${bytes.toString('hex')},${event})`,
        sql`INSERT INTO atomic_unit(id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,unit_type,label_key,label_schema_version,value_type,value_json,
            qualifier_schema_version,qualifiers_json,observed_at,semantic_fingerprint,canonical_meaning_hash,fingerprint_contract_version,creation_origin_kind,
            creation_origin_ref,creation_operation_id,sensitivity,retention_class)
          VALUES (${id},${tenantId},${subject},${subject},'observation','dev.finding',1,'string',${JSON.stringify({ type: 'string', value: text })}::jsonb,1,
            ${JSON.stringify({ schema_id: 'dev.v1', fields: { event_id: event, kind: 'observation', author_kind: 'agent', is_test: false } })}::jsonb,now(),${bytes},${bytes},1,
            'test',gen_random_uuid(),gen_random_uuid(),'internal','tenant_memory')`,
        sql`INSERT INTO atomic_unit_assessment(tenant_id,unit_id,support_state,confirmation_state,resolved_authority_class,confidence_kind,source_set_hash,evidence_set_hash,
            authority_policy_version,label_policy_version,assessor_kind,assessor_version,assessment_operation_id)
          VALUES (${tenantId},${id},'supported','unreviewed','source_explicit','deterministic',${bytes},${bytes},'1','1','test','1',gen_random_uuid())`,
        sql`INSERT INTO atomic_unit_evidence(tenant_id,unit_id,evidence_object_ref_id,source_version,source_hash,locator_type,locator_json,evidence_role,visibility_scope,
            sensitivity,trust_tier,observed_at,canonical_address_hash,origin_operation_id)
          VALUES (${tenantId},${id},${source},'1',${bytes},'whole_object','{}','supporting','tenant','internal','source_explicit',now(),${bytes},gen_random_uuid())`,
        sql`INSERT INTO atomic_unit_derivation_source(tenant_id,unit_id,source_object_ref_id,source_version,source_hash,consumption_role,observed_at,sensitivity,origin_operation_id,canonical_address_hash)
          VALUES (${tenantId},${id},${source},'1',${bytes},'origin',now(),'internal',gen_random_uuid(),${bytes})`)
      const step = (sequence: number, before: string, after: string, kind: string, by: string | null = null) => fixture(sql`INSERT INTO atomic_unit_transition(tenant_id,unit_id,unit_sequence,
          previous_state,next_state,transition_type,reason_code,actor_type,superseding_unit_id,transition_operation_id,transaction_at,effective_at)
        VALUES (${tenantId},${id},${sequence},${before},${after},${kind},'TEST','system',${by},gen_random_uuid(),now(),now())`)
      await step(1, 'inactive', 'active', 'created')
      return { id, source, replaced: (by: string) => step(2, 'active', 'superseded', 'superseded', by) }
    }
    it.each(['its source closed to AI', 'withdrawn', 'moved to the trash'])('withdraws a result and an answer that rest on a replaced entry of the development history: %s', async way => {
      // The history belongs to one workspace and person of the product. This tenant stands in for it.
      const reader = vi.spyOn(await import('../../../services/read-adapters/developmentOwner'), 'isDevelopmentOwner').mockReturnValue(true)
      try {
      const [older, newer] = [await developmentEntry('Older'), await developmentEntry('Newer')]
      await older.replaced(newer.id)
      await watched('workspace_read', async (_, word) => ({ records: [{ ref: 'atomic_unit:' + older.id, title: word }] }), () => way === 'its source closed to AI'
        ? exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE id=${older.source}`) : way === 'withdrawn'
          ? fixture(sql`DELETE FROM atomic_unit_assessment WHERE unit_id=${older.id}`)
          : fixture(sql`INSERT INTO atomic_unit_trash(tenant_id,workspace_key,unit_id,deleted_at,deleted_by,purge_at,operation_id,heads_json,lifecycle_changed) SELECT tenant_id,workspace_key,id,now(),${userId}::uuid,now()+interval '30 days',gen_random_uuid(),'[]'::jsonb,false FROM atomic_unit WHERE id=${older.id}`))
      } finally { reader.mockRestore() }
    })

    it.each([...losses.map(([way]) => way), 'its message withdrawn'])('withdraws the receipt of an artifact with its card: %s', async way => {
      const [artifact, revision, message] = [randomUUID(), randomUUID(), randomUUID()]
      await watched('artifact_create', async (first, word) => {
        await fixture(sql`INSERT INTO artifact_instance(id,tenant_id,public_id,owner_user_id,artifact_type,title) VALUES (${artifact},${tenantId},${artifact},${userId},'document','Report')`,
          sql`INSERT INTO artifact_revision(id,tenant_id,artifact_id,revision_number,source_schema_version,source_kind,source_sha256,causative_session_id,causative_run_id)
            VALUES (${revision},${tenantId},${artifact},1,1,'agent_created',${hash()},${first.sessionId},${first.runId})`,
          sql`INSERT INTO chat_messages(id,thread_id,role,content,chat_turn_id,semantic_type,message_params) VALUES (${message},${first.threadId},'system','',${first.turnId},'artifact_revision',
            ${JSON.stringify({ artifact_ref: artifact, artifact_revision_ref: revision })}::jsonb)`)
        return { schema: 'sara.artifact-receipt.v1', title: word, receipt: { revision_ref: 'artifact_revision:' + revision, artifact_ref: artifact } }
      }, () => way === 'its message withdrawn' ? exec(sql`UPDATE chat_messages SET ai_context_enabled=false WHERE id=${message}`)
        : losses.find(([name]) => name === way)![1]('artifact_revision', revision), undefined,
      step => fixture(sql`UPDATE artifact_revision SET causative_step_id=${step} WHERE id=${revision}`))
    })

    it.each(losses)('withdraws a result that names a finished task and an archived chat with either of them: %s', async (_, lose) => {
      for (const which of ['task', 'chat_thread'] as const) {
        const task = randomUUID(), chat = await openTurn('Archived')
        await exec(sql`UPDATE chat_threads SET is_archived=true WHERE id=${chat.threadId}`)
        await fixture(sql`INSERT INTO task(id,tenant_id,hat_id,title,completed_at) VALUES (${task},${tenantId},${randomUUID()},'Done',now())`)
        const id = which === 'task' ? task : chat.threadId
        await watched('workspace_read', async (_, word) => ({ records: [{ ref: which + ':' + id, title: word }] }), () => lose(which, id))
      }
    })

    // The sync deleted the mail. That names it as gone. What a person closes afterwards takes it away all the same.
    it.each([...mailLosses.slice(1), ['deleted in SARA', mail => fixture(sql`INSERT INTO email_action_command(id,tenant_id,user_id,source_account_id,message_id,source_provider,source_object_id,request_id,action,status)
        SELECT gen_random_uuid(),tenant_id,user_id,source_account_id,id,source_provider,source_object_id,gen_random_uuid(),'trash','succeeded' FROM email_message WHERE id=${mail}`)] as typeof mailLosses[number],
    ])('withdraws a result and an answer that rest on a mail deleted by the sync: %s', async (_, lose) => {
      const mail = randomUUID(), account = randomUUID()
      await fixture(sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status)
          VALUES (${account},${tenantId},${userId},'Gone','google',${account},'active')`,
        sql`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,body_text,received_at,deleted_at,sync_state,provider_state)
          VALUES (${mail},${tenantId},${userId},'google',${account},${mail},'Subject','Body',now(),now(),'tombstoned','deleted')`)
      await watched('workspace_read', async (_, word) => ({ records: [{ ref: 'email_message:' + mail, subject: word }] }), () => lose(mail, account), () => 'email_message:' + mail)
    })

    it('rechecks stored mail threads and attachment parents even when the page names no message', async () => {
      const { revalidateStart } = await import('./liveDispatch')
      const { loadCurrentChatInput } = await import('./currentInput')
      const account = randomUUID(), mail = randomUUID(), thread = randomUUID(), part = randomUUID(), other = randomUUID()
      await admin!.transaction().execute(async tx => {
        await sql`SET LOCAL session_replication_role=replica`.execute(tx)
        await sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status)
          VALUES (${account},${tenantId},${userId},'Reading','google',${account},'active')`.execute(tx)
        await sql`INSERT INTO email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at)
          VALUES (${thread},${tenantId},${userId},'google',${account},${thread},now())`.execute(tx)
        for (const id of [mail, other]) await sql`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,thread_id,body_text,received_at)
          VALUES (${id},${tenantId},${userId},'google',${account},${id},'Subject',${thread},'Body',now())`.execute(tx)
        await sql`INSERT INTO email_attachment(id,tenant_id,user_id,email_message_id,source_provider,source_account_id,source_object_id)
          VALUES (${part},${tenantId},${userId},${mail},'google',${account},${part})`.execute(tx)
      })
      const first = await openTurn('Read mail')
      await storeStep(first, 1, 'workspace_read', { records: [
        { ref: 'email_attachment:' + part, title: 'PARTPRIVATE' }, { ref: 'email_thread:' + thread, title: 'THREADVISIBLE' },
      ] })
      await finish(first, 'Done')
      const at = await openTurn('Continue', first), key = keyOf(at), db = getDatabase()
      const receipt = { key, prepared: await inTenant(() => loadCurrentChatInput(db, key)) }
      const verify = () => inTenant(() => revalidateStart(db, receipt))
      const text = () => receipt.prepared.history!.turns.map(row => row.content).join('\n')
      await verify()
      expect(text()).toContain('PARTPRIVATE')
      expect(text()).toContain('THREADVISIBLE')
      await close('email_message', mail)
      await verify()
      expect(text()).not.toContain('PARTPRIVATE')
      expect(text()).toContain('THREADVISIBLE')
      receipt.prepared = await inTenant(() => loadCurrentChatInput(db, key))
      await close('email_message', other)
      await verify()
      expect(text()).not.toMatch(/PARTPRIVATE|THREADVISIBLE/)
    })

    it('reuses unchanged evidence under foreign writes and notices direct loss between sends', async () => {
      const { revalidateStart } = await import('./liveDispatch')
      const { loadCurrentChatInput } = await import('./currentInput')
      const { first, task } = await answered()
      const at = await openTurn('Read again', first), key = keyOf(at)
      const db = getDatabase(), prepared = await inTenant(() => loadCurrentChatInput(db, key))
      const reads = vi.spyOn(await import('../../../db/operations/chatReadReceipts'), 'historyAnswerReceipts')
      try {
        await underWrites(async () => {
          await inTenant(() => revalidateStart(db, { key, prepared }))
          expect(reads).not.toHaveBeenCalled()
          await close('task', task)
          await expect(inTenant(() => revalidateStart(db, { key, prepared }))).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
        })
      } finally { reads.mockRestore() }
    })

    it.each(['unit', 'source', 'expiry', 'assessment', 'head', 'derived source', 'clock alone'] as const)(
      'rechecks the knowledge row under foreign writes between sends: %s', async loss => {
        const statement = says('fact', randomUUID().replaceAll('-', ''))
        const said = await openTurn(statement), unit = await store('fact', said, statement)
        const page = await openTurn('Which colour?')
        await finish(page, 'NAMEDANSWER yellow', unit)
        const other = await openTurn('Different topic', page)
        await storePage(other, [])
        await finish(other, 'STILLVISIBLE')
        const at = await openTurn('Continue', other)
        // Put the boundary in the fixture before the first read. Crossing it
        // changes neither xmin nor any of the original's links.
        if (loss === 'clock alone') await admin!.transaction().execute(async tx => {
          await sql`SET LOCAL session_replication_role=replica`.execute(tx)
          await sql`UPDATE atomic_unit SET valid_until=clock_timestamp()+interval '5 seconds' WHERE id=${unit}`.execute(tx)
        })
        expect(await underWrites(() => runWith(at, async () => {
          if (loss === 'clock alone') await exec(sql`SELECT pg_sleep(greatest(0,extract(epoch FROM valid_until-clock_timestamp())))
            FROM atomic_unit WHERE tenant_id=${tenantId} AND id=${unit}`)
          else if (loss === 'unit') await change('knowledge_retract', unit)
          else if (loss === 'source') await close('chat_message', said.messageId)
          else await admin!.transaction().execute(async tx => {
            await sql`SET LOCAL session_replication_role=replica`.execute(tx)
            if (loss === 'expiry') await sql`UPDATE atomic_unit SET valid_until=now() - interval '1 minute' WHERE id=${unit}`.execute(tx)
            if (loss === 'assessment') await sql`DELETE FROM atomic_unit_assessment WHERE unit_id=${unit}`.execute(tx)
            if (loss === 'head') await sql`DELETE FROM atomic_unit_head WHERE current_unit_id=${unit}`.execute(tx)
            if (loss === 'derived source') await sql`DELETE FROM atomic_unit_derivation_source WHERE unit_id=${unit}`.execute(tx)
          })
        }))).toEqual(done)
        expect(turn.prompts[0]).toContain('NAMEDANSWER')
        expect(turn.prompts[1]).not.toContain('NAMEDANSWER')
        expect(turn.prompts[1]).toContain('STILLVISIBLE')
      })

    it.each(['file', 'version'] as const)('withdraws a %s under foreign writes between sends', async loss => {
      const file = randomUUID(), version = randomUUID()
      await admin!.transaction().execute(async tx => {
        await sql`SET LOCAL session_replication_role=replica`.execute(tx)
        await sql`INSERT INTO assets(id,tenant_id,owner_id,original_filename,mime,current_version,status)
          VALUES (${file},${tenantId},${userId},'Report.txt','text/plain',1,'ready')`.execute(tx)
        await sql`INSERT INTO asset_versions(id,asset_id,version_number,storage_path,filename,mime,size_bytes,checksum,status,created_by)
          VALUES (${version},${file},1,${version},'Report.txt','text/plain',1,${randomBytes(32).toString('hex')},'ready',${userId})`.execute(tx)
      })
      const first = await openTurn('Read the file'), ref = 'asset:' + file
      await storePage(first, [{ ref }])
      await cite(await finish(first, 'FILEWORDS'), [card(ref, 'Report.txt', 1)])
      const other = await openTurn('Another question', first)
      await storePage(other, [])
      await finish(other, 'STILLVISIBLE')
      const at = await openTurn('Continue', other)
      expect(await underWrites(() => runWith(at, async () => {
        if (loss === 'file') await exec(sql`UPDATE assets SET no_ai_usage=true WHERE id=${file}`)
        else await exec(sql`UPDATE asset_versions SET deleted_at=now() WHERE id=${version}`)
      }))).toEqual(done)
      expect(turn.prompts[0]).toContain('FILEWORDS')
      expect(turn.prompts[1]).not.toContain('FILEWORDS')
      expect(turn.prompts[1]).toContain('STILLVISIBLE')
    })

    it.each(['deleted', 'excluded', 'NoAI', 'private', 'edited', 'preceding question', 'preceding answer'] as const)(
      'continues without a withdrawn history message between sends: %s', async loss => {
        const first = await openTurn('Before the withdrawal')
        const message = await finish(first, 'WITHDRAWNWORDS')
        const direct = loss.startsWith('preceding')
        const other = direct ? first : await openTurn('Second question', first)
        if (!direct) await finish(other, 'STILLVISIBLE')
        const at = await openTurn('Continue', other)
        expect(await underWrites(() => runWith(at, async () => {
          if (loss === 'NoAI') await close('chat_message', message)
          else if (loss === 'private') await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,visibility_scope,owner_user_id)
            VALUES (${tenantId}::uuid,'chat_message',${message}::uuid,${randomBytes(32).toString('hex')},'user',${colleagueId}::uuid)
            ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET visibility_scope='user',owner_user_id=${colleagueId}::uuid`)
          else if (loss === 'edited') await exec(sql`UPDATE chat_messages SET content='Revised' WHERE id=${message}::uuid`)
          else if (loss === 'deleted') await exec(sql`UPDATE chat_messages SET deleted_at=now() WHERE id=${message}::uuid`)
          else await exec(sql`UPDATE chat_messages SET ai_context_enabled=false WHERE id=${loss === 'preceding question' ? first.messageId : message}::uuid`)
        }))).toEqual(done)
        expect(turn.prompts).toHaveLength(2)
        expect(turn.prompts[0]).toContain('WITHDRAWNWORDS')
        expect(turn.prompts[1]).not.toContain('WITHDRAWNWORDS')
        if (!direct) expect(turn.prompts[1]).toContain('STILLVISIBLE')
        if (loss === 'preceding question') expect(turn.prompts[1]).not.toContain('Before the withdrawal')
      })

    it.each(['previous', 'older'])('drops withdrawn words from earlier rounds before the third request: %s', async which => {
      const first = await openTurn('First question')
      const lost = await finish(first, 'ROUNDPRIVATE')
      const other = which === 'older' ? await openTurn('New subject', first) : first
      if (other !== first) await finish(other, 'STILLVISIBLE')
      const at = await openTurn('Continue', other)
      const executed: string[] = []
      turn.between = async () => {
        executed.push('operation')
        if (executed.length === 3) await close('chat_message', lost)
      }
      const initial = { content: 'I saw ROUNDPRIVATE', protocolState: {
        provider: 'deepseek', protocol: 'deepseek_chat_completions', deepseek_reasoning_content: 'Considering ROUNDPRIVATE',
      }, toolCalls: [call('execute', { query: 'ROUNDPRIVATE' })] }
      // A receipt can contain just the source address. Nothing in that
      // receipt quotes the text or the query of the withdrawn message.
      const linked = call('execute', { query: 'first operation' })
      turn.results.set(linked.id, JSON.stringify({ ref: 'chat_message:' + lost, content: 'RESULTPRIVATE' }))
      initial.toolCalls.push(linked)
      turn.script = [initial, { content: 'Follow-up', toolCalls: [call('execute', { query: 'independent' })] }, answer]
      expect(await run(at)).toEqual(done)
      expect(turn.prompts).toHaveLength(3)
      expect(turn.prompts[1]).toContain('ROUNDPRIVATE')
      expect(turn.requests[1]).toContain('Considering ROUNDPRIVATE')
      expect(turn.requests[1]).toContain('RESULTPRIVATE')
      expect(executed).toHaveLength(3)
      const third = JSON.stringify(turn.messages)
      expect(third).not.toMatch(/ROUNDPRIVATE|RESULTPRIVATE/)
      expect(third).not.toContain(lost)
      expect(third).toContain('Do not repeat completed operations')
      expect(third).toContain('independent')
      if (other !== first) expect(third).toContain('STILLVISIBLE')
    })

    it('delivers an independent finished draft when an unrelated answer closes', async () => {
      const first = await openTurn('First question')
      const lost = await finish(first, 'UNRELATEDPRIVATE')
      const other = await openTurn('New subject', first)
      await finish(other, 'STILLVISIBLE')
      const at = await openTurn('Repeat the last answer', other)
      turn.late = async () => { turn.late = undefined; await close('chat_message', lost) }
      turn.script = [{ content: 'STILLVISIBLE', toolCalls: [] }, answer]
      expect(await run(at)).toEqual({ status: 'completed', text: 'STILLVISIBLE' })
      expect(turn.prompts).toHaveLength(1)
    })

    it('never sends a pending answer or its text back to the model after a late history withdrawal', async () => {
      const first = await openTurn('Question')
      const message = await finish(first, 'LATEPRIVATE')
      const at = await openTurn('Continue', first)
      turn.late = async () => { turn.late = undefined; await close('chat_message', message) }
      turn.script = [{ content: 'Draft quotes LATEPRIVATE', toolCalls: [] }, answer]
      expect(await run(at)).toEqual(done)
      expect(turn.prompts).toHaveLength(2)
      expect(JSON.stringify(turn.messages)).not.toContain('LATEPRIVATE')
    })

    it.each(['membership', 'thread owner', 'current message', 'profile', 'session', 'cancellation'] as const)('still stops on loss of %s between sends', async loss => {
      const first = await openTurn('History')
      await finish(first, 'Earlier reply')
      const at = await openTurn('Continue', first)
      try {
        const result = await underWrites(() => runWith(at, async () => {
          if (loss === 'membership') await exec(sql`UPDATE user_roles SET role='viewer' WHERE tenant_id=${tenantId} AND user_id=${userId}`)
          else if (loss === 'thread owner') await exec(sql`UPDATE chat_threads SET owner_user_id=${colleagueId} WHERE id=${at.threadId}`)
          else if (loss === 'profile') await exec(sql`UPDATE user_profiles SET is_active=false WHERE user_id=${userId}`)
          else if (loss === 'session') await exec(sql`UPDATE agent_session SET source_entity_id=${randomUUID()} WHERE id=${at.sessionId}`)
          else if (loss === 'cancellation') await exec(sql`UPDATE chat_turn SET cancel_requested_at=now() WHERE id=${at.turnId}`)
          else await close('chat_message', at.messageId)
        }))
        expect(result).toMatchObject({ status: 'failed', error: 'CHAT_START_SOURCE_UNAVAILABLE' })
        expect(turn.prompts).toHaveLength(1)
      } finally {
        if (loss === 'profile') await exec(sql`UPDATE user_profiles SET is_active=true WHERE user_id=${userId}`)
        if (loss === 'membership') await exec(sql`UPDATE user_roles SET role='user' WHERE tenant_id=${tenantId} AND user_id=${userId}`)
      }
    })

    it.each(['mailbox', 'grant', 'mail'] as const)('removes the answer when its %s is revoked between sends', async loss => {
      const owner = loss === 'grant' ? colleagueId : userId
      const account = randomUUID(), mail = randomUUID(), thread = randomUUID()
      await admin!.transaction().execute(async tx => {
        await sql`SET LOCAL session_replication_role=replica`.execute(tx)
        if (loss === 'grant') {
          await sql`INSERT INTO user_profiles(id,user_id,email,tenant_id,role) VALUES (${owner},${owner},${owner + '@test.example.com'},${tenantId},'user')
            ON CONFLICT DO NOTHING`.execute(tx)
          await sql`UPDATE user_profiles SET tenant_id=${tenantId} WHERE user_id=${owner}`.execute(tx)
          await sql`INSERT INTO tenant_settings(tenant_id,key,value) VALUES (${tenantId},'mailbox_read_grants',
            ${JSON.stringify({ owners: { [owner]: [userId] } })}::jsonb)`.execute(tx)
        }
        await sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status)
          VALUES (${account},${tenantId},${owner},'Reading','google',${account},'active')`.execute(tx)
        await sql`INSERT INTO email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at)
          VALUES (${thread},${tenantId},${owner},'google',${account},${thread},now())`.execute(tx)
        await sql`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,thread_id,body_text,received_at)
          VALUES (${mail},${tenantId},${owner},'google',${account},${mail},'Subject',${thread},'Body',now())`.execute(tx)
      })
      const first = await openTurn('A mail'), ref = 'email_message:' + mail
      await storePage(first, [{ ref, title: 'The mail' }])
      await cite(await finish(first, 'MAILANSWER'), [card(ref, 'The mail', 1)])
      const other = await openTurn('Another question', first)
      await storePage(other, [])
      await finish(other, 'Another reply')
      const at = await openTurn('Continue', other)
      expect(await underWrites(() => runWith(at, async () => {
        if (loss === 'grant') await exec(sql`DELETE FROM tenant_settings WHERE tenant_id=${tenantId} AND key='mailbox_read_grants'`)
        else await admin!.transaction().execute(async tx => {
          await sql`SET LOCAL session_replication_role=replica`.execute(tx)
          if (loss === 'mail') await sql`UPDATE email_message SET deleted_at=now() WHERE id=${mail}`.execute(tx)
          else await sql`UPDATE integration_account SET deleted_at=now() WHERE id=${account}`.execute(tx)
        })
      }))).toEqual(done)
      expect(turn.prompts[0]).toContain('MAILANSWER')
      expect(turn.prompts[1]).not.toContain('MAILANSWER')
      expect(turn.prompts[1]).toContain('Another reply')
    })

    it('removes a closed source and its older answer before the second request and finishes the turn', async () => {
      const { task, first } = await answered()
      const other = await openTurn('A different question', first)
      await storePage(other, [])
      await finish(other, 'Independent reply')
      const at = await openTurn('Continue', other)
      expect(await runWith(at, () => close('task', task))).toEqual(done)
      expect(turn.prompts).toHaveLength(2)
      expect(turn.prompts[0]).toContain('NAMEDANSWER about the offer')
      expect(turn.prompts[1]).toContain('Your answer to the message above is not shown to you')
      expect(turn.prompts[1]).toContain('Independent reply')
      expect(JSON.stringify(turn.messages)).not.toMatch(/NAMEDANSWER|about the offer|Angebot schicken/)
    })

    it('answers after it deleted a task or corrected an entry that only stood inside the cited record', async () => {
      const { task, first } = await answered(), at = await openTurn('Delete the task', first)
      expect(await runWith(at, () => deleteTask(at, task))).toEqual(done)
      expect(turn.prompts[0]).toContain('NAMEDANSWER')

      const kept = says('fact', 'OLIVIN'), said = await openTurn(kept), unitId = await store('fact', said, kept)
      const { first: other } = await answered(false, { recent: { items: [{ ref: 'atomic_unit:' + unitId }] } }), next = await openTurn('Correct it', other)
      expect(await runWith(next, async () => { await change('knowledge_correct', unitId, next, says('fact', 'OLIVINROT')) })).toEqual(done)
      expect(turn.prompts.at(-1)).toContain('NAMEDANSWER')
    })

    /** Three answers. The second one reads the person again with less on its page, so the third is handed that page only. */
    it.each(['closed by somebody else', 'deleted by the turn'] as const)('knows over three answers what stood inside the first record: a task %s', async how => {
      const { task, person, first } = await answered()
      let at = await openTurn('And now?', first)
      for (const text of ['SECONDANSWER with the offer', 'THIRDANSWER with the offer']) {
        const carried = (await start(at)).previous!.sources
        expect(carried).toMatchObject([{ entity_id: 'person:' + person }])
        if (text.startsWith('SECOND')) await storePage(at, [{ ref: 'person:' + person }])
        await cite(await finish(at, text), carried.map(source => ({ ...source, citation_number: 1 })))
        at = await openTurn('Thanks. What else?', at)
      }
      expect((await start(at)).input.turn).toContain('THIRDANSWER')
      if (how === 'deleted by the turn') return expect(await runWith(at, () => deleteTask(at, task))).toEqual(done)
      await close('task', task)
      expect((await start(at)).input.turn).not.toContain('with the offer')
    })

    it('refuses a foreign loss inside the cited record beside its own change there', async () => {
      const { task, person } = await answered(), { task: other } = await answered(), items = [task, other].map(id => ({ ref: 'task:' + id }))
      const first = await openTurn('What is open?')
      await storePage(first, [{ ref: 'person:' + person, open: { tasks: { items } } }])
      await cite(await finish(first, 'NAMEDANSWER'), [card('person:' + person, 'Ada Muster', 1)])
      const at = await openTurn('Delete the first', first)
      expect(await runWith(at, async () => { await deleteTask(at, task); await close('task', other) })).toEqual(refused)

      const [one, two] = [says('fact', 'PERIDOTEINS'), says('fact', 'PERIDOTZWEI')], said = await openTurn(one), unit = await store('fact', said, one)
      const later = await openTurn(two), foreign = await store('fact', later, two)
      const { first: named } = await answered(false, { recent: { items: [{ ref: 'atomic_unit:' + unit }, { ref: 'atomic_unit:' + foreign }] } }), next = await openTurn('Correct it', named)
      expect(await runWith(next, async () => { await change('knowledge_correct', unit, next, says('fact', 'PERIDOTDREI')); await change('knowledge_retract', foreign) })).toEqual(refused)
    })

    it('binds a task that stood inside another record by its own entry, and that record with everything in it', async () => {
      const { task, person } = await answered(), { task: other } = await answered(), beside = { ref: 'person:' + person, open: { tasks: { items: [{ ref: 'task:' + task }, { ref: 'task:' + other }] } } }
      const shown = async (records: Parameters<typeof storePage>[1], whole = false) => {
        const first = await openTurn('Which tasks?')
        await storePage(first, records)
        await cite(await finish(first, 'NAMEDANSWER'), [whole ? card('person:' + person, 'Ada Muster', 1) : card('task:' + task, 'Angebot schicken', 1)])
        const at = await openTurn('And?', first)
        return async () => (await start(at)).input.turn.includes('NAMEDANSWER')
      }
      const nested = await shown([beside]), listed = await shown([{ ref: 'task:' + task }, { ref: 'task:' + other }, beside]), whole = await shown([beside], true)
      // Only a field of another record names the task here. Then nothing tells its own part from the rest.
      const mentioned = await shown([{ ref: 'person:' + person, main_task: 'task:' + task, note: { ref: 'task:' + other } }])
      expect([await nested(), await listed(), await whole(), await mentioned()]).toEqual([true, true, true, true])
      await close('task', other)
      expect([await nested(), await listed(), await whole(), await mentioned()]).toEqual([true, true, false, false])
      await close('task', task)
      expect([await nested(), await listed()]).toEqual([false, false])
    })

    // Same decision: what a person deletes in SARA stays closed, and is named as deleted.
    it('says why an answer is withheld, by kind and never by name, and keeps the question and what is still open', async () => {
      const { task, person, first } = await answered(true), at = await openTurn('And now?', first)
      await exec(sql`UPDATE task SET deleted_at=now() WHERE id=${task}::uuid`)
      const deleted = (await start(at)).input.turn
      expect(deleted).toContain('What is open with Ada?\n[Your answer to the message above is not shown to you')
      expect(deleted).toContain('You answered the message before this one, but that answer is no longer shown to you: a task was deleted. Do not guess its words.')
      expect(deleted).not.toMatch(/NAMEDANSWER|Angebot schicken/)
      await exec(sql`UPDATE task SET deleted_at=NULL WHERE id=${task}::uuid`)
      await close('contact', person)
      const closed = (await start(at)).input.turn
      expect(closed).toContain('no longer shown to you: a source is no longer open to you.')
      expect(closed).toContain('- Tasks: [4] `Angebot schicken`')
      expect(closed).not.toMatch(/NAMEDANSWER|Ada Muster/)

      const statement = says('fact', 'SPINELL'), said = await openTurn(statement), unit = await store('fact', said, statement)
      const page = await openTurn('Which colour?')
      await finish(page, 'NAMEDANSWER yellow', unit)
      const next = await openTurn('Sure?', page)
      await change('knowledge_retract', unit)
      expect((await start(next)).input.turn).toContain('no longer shown to you: a knowledge entry was withdrawn or corrected.')
    })

    it('stands after an answer about a calendar until its account is taken away', async () => {
      const [calendar, account] = [randomUUID(), randomUUID()]
      await admin!.transaction().execute(async tx => {
        await sql`SET LOCAL session_replication_role=replica`.execute(tx)
        await sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status,enabled_products,scope_type)
          VALUES (${account}::uuid,${tenantId}::uuid,${userId}::uuid,'Test','google',${account},'active','{"calendar":true}','user')`.execute(tx)
        await sql`INSERT INTO external_container(id,tenant_id,user_id,source_provider,source_account_id,product,container_type,source_container_id,name)
          VALUES (${calendar}::uuid,${tenantId}::uuid,${userId}::uuid,'google',${account}::uuid,'calendar','calendar',${calendar},'Work')`.execute(tx)
      })
      const first = await openTurn('Which calendars do I have?')
      await storePage(first, [{ ref: 'calendar:' + calendar, name: 'Work' }])
      await cite(await finish(first, 'NAMEDANSWER'), [card('calendar:' + calendar, 'Work', 1)])
      const at = await openTurn('And?', first), prompt = async () => (await start(at)).input.turn
      expect(await prompt()).toContain('NAMEDANSWER')
      expect(await prompt()).toContain('- Calendars: [1] `Work`')
      await admin!.transaction().execute(async trx => {
        await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(trx)
        await sql`UPDATE integration_account SET status='revoked'
          WHERE tenant_id=${tenantId}::uuid AND id=${account}::uuid`.execute(trx)
      })
      expect(await prompt()).not.toContain('NAMEDANSWER')
    })

    it('stands after an answer about a board and its rows, and falls with either of them', async () => {
      const [board, kind, row, object] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
      await admin!.transaction().execute(async tx => {
        await sql`SET LOCAL session_replication_role=replica`.execute(tx)
        await sql`INSERT INTO entity_type_definition(id,tenant_id,key,name_singular,name_plural,entity_kind,backing_type) VALUES (${kind}::uuid,${tenantId}::uuid,'probe','Probe','Proben','custom','generic_record')`.execute(tx)
        await sql`INSERT INTO task_board(id,tenant_id,name) VALUES (${board}::uuid,${tenantId}::uuid,'Plan')`.execute(tx)
        await sql`INSERT INTO custom_entity_record(id,tenant_id,entity_type_id,title,created_by_type) VALUES (${row}::uuid,${tenantId}::uuid,${kind}::uuid,'Karte','system')`.execute(tx)
        await sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,entity_type_definition_id,source_hash) VALUES (${object}::uuid,${tenantId}::uuid,'custom_entity_record',${row}::uuid,${kind}::uuid,${randomBytes(32).toString('hex')})`.execute(tx)
      })
      const line = 'board_record:' + board + ':' + object, first = await openTurn('What is on the board?')
      await storePage(first, [{ ref: 'board:' + board }, { ref: line }])
      await cite(await finish(first, 'NAMEDANSWER'), [card('board:' + board, 'Plan', 1), card(line, 'Karte', 2)])
      const at = await openTurn('And?', first), there = async () => (await start(at)).input.turn.includes('NAMEDANSWER')
      expect(await there()).toBe(true)
      await exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE id=${object}::uuid`)
      expect(await there()).toBe(false)
      await exec(sql`UPDATE object_ref SET no_ai_usage=false WHERE id=${object}::uuid`)
      await exec(sql`UPDATE task_board SET archived_at=now() WHERE id=${board}::uuid`)
      expect(await there()).toBe(false)
    })

    it('reads a page that lies in a file as strictly as one in its row', async () => {
      const { ChatReadGatewayService } = await import('../../../services/retrieval/ChatReadGatewayService'), { task, person } = await answered(), { task: other } = await answered()
      // Only a plain list names the second task here. The short list in the row does not know it.
      const large = { ref: 'person:' + person, open: { tasks: { items: [{ ref: 'task:' + task }] }, seen: ['task:' + other] } }
      const about = async (...pages: [Parameters<typeof storePage>[1], boolean][]) => {
        const first = await openTurn('What is open with Ada?')
        for (const [records, outsource] of pages) await storePage(first, records, outsource)
        await cite(await finish(first, 'NAMEDANSWER'), [card('person:' + person, 'Ada Muster', 1)])
        const at = await openTurn('And?', first)
        return { first, there: async () => [(await start(at)).input.turn.includes('NAMEDANSWER'),
          JSON.stringify((await inTenant(() => new ChatReadGatewayService(getDatabase()).transcript({ tenantId, ownerUserId: userId, threadId: at.threadId }))).threads).includes('NAMEDANSWER')] }
      }
      const inRow = await about([[large], false]), inFile = await about([[large], true]), both = await about([[{ ref: 'person:' + person }], false], [[large], true])
      const { rows: [row] } = await sql<{ kept: any }>`SELECT result_json AS kept FROM tool_broker_run WHERE agent_session_run_id=${inFile.first.runId}::uuid`.execute(admin!)
      expect(row!.kept.result).toBeUndefined()
      expect(row!.kept.references).toEqual(['person:' + person, 'task:' + task])
      const all = async () => [await inRow.there(), await inFile.there(), await both.there()]
      expect(await all()).toEqual([[true, true], [true, true], [true, true]])
      for (const [type, id] of [['task', task], ['task', other], ['contact', person]] as const) {
        await close(type, id)
        expect(await all(), type).toEqual([[false, false], [false, false], [false, false]])
        await close(type, id, false)
      }
      expect(await all()).toEqual([[true, true], [true, true], [true, true]])
      // Without its file nothing says what stood in the record.
      turn.files.delete(row!.kept.backing.asset_version_id)
      expect(await inFile.there()).toEqual([false, false])
    })

    it('keeps the words of an answer out of the chat history as soon as the start withholds them', async () => {
      const { task, first } = await answered(), at = await openTurn('And now?', first)
      const { ChatReadGatewayService } = await import('../../../services/retrieval/ChatReadGatewayService')
      const history = () => inTenant(async () => JSON.stringify((await new ChatReadGatewayService(getDatabase()).transcript({ tenantId, ownerUserId: userId, threadId: at.threadId })).threads))
      expect((await start(at)).input.turn).toContain('NAMEDANSWER')
      expect(await history()).toContain('NAMEDANSWER')
      // It stood only inside the cited person.
      await close('task', task)
      expect((await start(at)).input.turn).not.toContain('NAMEDANSWER')
      expect(await history()).not.toContain('NAMEDANSWER')
      expect(await history()).toContain('What is open with Ada?')
    })

    // Decision of the decided 30.12.2026: only a deletion by the mailbox or calendar sync keeps an answer (previousGone). A task
    // is deleted in SARA, so this answer stays closed.
    it.each(['NoAI', 'deleted', 'scheduled_recheck'])('rechecks the answer and its source metadata after %s', async mode => {
      const { task, first } = await answered(), at = await openTurn('And now?', first)
      if (mode === 'scheduled_recheck')
        await exec(sql`UPDATE agent_session_run SET run_type='scheduled_recheck' WHERE id=${first.runId}::uuid`)
      const { rows } = await sql<{ id: string }>`SELECT final_message_id AS id FROM chat_turn WHERE id=${first.turnId}::uuid`.execute(admin!)
      const messageId = rows[0]!.id
      const { ChatReadGatewayService } = await import('../../../services/retrieval/ChatReadGatewayService')
      const reader = new ChatReadGatewayService(getDatabase())
      const scope = { tenantId, ownerUserId: userId, threadId: first.threadId }
      const reference = { tenantId, userId, recordRefs: ['chat_message:' + messageId] }
      const exact = () => inTenant(() => reader.transcript({ ...scope, messageId }))
      expect(JSON.stringify((await exact()).threads)).toContain('NAMEDANSWER')
      expect(await inTenant(() => reader.refusedSourceRefs(reference))).toEqual([])
      if (mode === 'deleted') await exec(sql`UPDATE task SET deleted_at=now() WHERE id=${task}::uuid`)
      else await close('task', task)
      expect((await start(at)).input.turn).not.toContain('NAMEDANSWER')
      expect((await exact()).threads).toEqual([])
      expect(await inTenant(() => reader.refusedSourceRefs(reference))).toEqual(reference.recordRefs)
      expect(await inTenant(() => reader.readSourceTitleMetadata({ ...reference, includeContentHash: true }))).toEqual([])
      const page = await inTenant(() => reader.transcript(scope))
      expect(page.coverage.negative_claims_allowed).toBe(false)
      expect(page.threads[0]!.messages.map(message => message.content)).toEqual(['What is open with Ada?', 'And now?'])
      if (mode === 'NoAI') {
        await close('task', task, false)
        expect(JSON.stringify((await exact()).threads)).toContain('NAMEDANSWER')
      }
    }, 90_000)

    it('rechecks ranked answer excerpts and the original after a NoAI change in the same read scope', async () => {
      const { task, first } = await answered()
      const { PreparedEmbeddingService } = await import('../../../services/prepared-work/PreparedEmbeddingService')
      const { ChatReadGatewayService } = await import('../../../services/retrieval/ChatReadGatewayService')
      const { withChatReadPages } = await import('../../../services/retrieval/ChatReadPages')
      const embedding = vi.spyOn(PreparedEmbeddingService.prototype, 'embedQuery').mockRejectedValue(new Error('offline test'))
      const reader = new ChatReadGatewayService(getDatabase())
      const search = async () => (await inTenant(() => reader.topicSearch({
        tenantId, ownerUserId: userId, question: 'NAMEDANSWER', topicTerms: ['NAMEDANSWER'],
      }))).threads.find(row => row.ref === 'chat_thread:' + first.threadId)
      try {
        await withChatReadPages(async () => {
          expect((await search())?.matching_excerpt).toContain('NAMEDANSWER')
          await close('task', task)
          expect(await search()).toBeUndefined()
          await close('task', task, false)
          expect((await search())?.matching_excerpt).toContain('NAMEDANSWER')
        })
      } finally { embedding.mockRestore() }
    }, 90_000)
  })
})

/** What SARA is shown of a start: the earlier turns of the chat and the current message. An earlier answer stands in the former. */
async function loadAsShown() {
  const { loadCurrentChatInput } = await import('./currentInput')
  return async (...args: Parameters<typeof loadCurrentChatInput>) => {
    const prepared = await loadCurrentChatInput(...args)
    const turns = prepared.history?.turns.map(turn => turn.content) ?? []
    return { ...prepared, input: { ...prepared.input, turn: [...turns, ...prepared.history?.pending ?? [], prepared.input.turn].join('\n') } }
  }
}
