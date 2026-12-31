// "Forget that" in a workspace that has just been created. The workspace comes from
// TenantBootstrapService on the platform login; the resolver, the gateway, the tool, the writer and RLS are real.
// Only the provider and the default prompt texts are replaced: those go through the REST interface of Supabase,
// which this isolated database does not have.
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  // The invitation of a new workspace is encrypted. Only this isolated run knows these keys.
  process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE ??= 'true'
  process.env.ENCRYPTION_KEY ??= Math.random().toString(36).repeat(4)
})

import { RuntimeProfileService } from '../../ai-runtime/profiles/RuntimeProfileService'
import { AI_WORKLOAD_CATALOG } from '../../ai-runtime/workloads/catalog'
import { ProviderClientDispatcher } from '../../ai-runtime/gateway/ProviderClientDispatcher'
import { executeCanonicalAgentKnowledgeRetractionTool } from '../../ai-employees/canonical/tools/executor/knowledgeRetractionTools'
import { closeDatabase, getDatabase } from '../../config/database'
import { closePlatformAdminRoleDatabase, getPlatformAdminRoleDatabase } from '../../config/database-runtime'
import { readAtomicUnitGovernedFence } from '../../db/repositories/atomicUnitGovernance'
import { createAtomicUnitGovernedActionCoordinator } from '../../services/atomic-units/AtomicUnitGovernedActionFactory'
import { KnowledgeRememberService } from '../../services/atomic-units/KnowledgeRememberService'
import { KnowledgeRetractionService } from '../../services/atomic-units/KnowledgeRetractionService'
import { KyselyAtomicUnitProjectionWriterControlReader } from '../../services/atomic-units/AtomicUnitProjectionWriterControl'
import { OWN_STATEMENT_LABELS } from '../../services/atomic-units/ownStatementRelease'
import { KNOWLEDGE_RECORD_FAMILIES } from '../../services/atomic-units/projectionWriterControlStart'
import { CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION } from '../../services/chat/ChatAtomicUnitMaterializationContract'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { WIKI_ITEM_ACTION_CONSUMER_ID, WIKI_ITEM_ACTION_PROFILE_ID, WIKI_ITEM_ACTION_SOURCE_CLASS } from '../../services/semantic-memory/wiki/ObjectWikiItemActionContracts'
import { OBJECT_WIKI_EDIT_CAPABILITY_ID, OBJECT_WIKI_EDIT_CAPABILITY_VERSION } from '../../services/semantic-memory/wiki/ObjectWikiProjectionContracts'
import { NotificationService } from '../../services/NotificationService'
import { PromptService } from '../../services/PromptService'
import { newWorkspaceReleases, TenantBootstrapService } from '../../services/TenantBootstrapService'
import { hashToolBrokerRolloutDecision } from '../../toolbroker/rollout/ToolBrokerRolloutService'
import { readSearchOriginals } from '../../db/operations/knowledgeOriginals'
import { authorizedCandidates, readKnowledgeCandidates } from '../../db/operations/knowledgeCandidates'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { createTestDb } from '../heartbeat/test-fixtures'

const db = createTestDb()
const exec = (query: ReturnType<typeof sql>) => query.execute(db)
type Person = { tenantId: string; userId: string }
const as = <T>(person: Person, work: () => Promise<T>) =>
  runWithDatabaseTenantContext({ ...person, tenantRole: 'user', isPlatformAdmin: false }, work)
let tenantId: string, userId: string, agentId: string, colleague: Person, stranger: Person
const inTenant = <T>(work: () => Promise<T>) => as({ tenantId, userId }, work)

async function addPerson(tenant: string): Promise<Person> {
  const id = randomUUID(), email = id + '@test.example.com'
  await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${id}::uuid,'authenticated','authenticated',${email},'x')`)
  await exec(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${id}::uuid,${id}::uuid,${email},'Person',${tenant}::uuid,'user') ON CONFLICT DO NOTHING`)
  await exec(sql`UPDATE user_profiles SET tenant_id=${tenant}::uuid, is_active=true WHERE user_id=${id}::uuid`)
  await exec(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenant}::uuid,${id}::uuid,'user') ON CONFLICT DO NOTHING`)
  return { tenantId: tenant, userId: id }
}
/** The real creation, as the platform administration and the self-hosted setup run it. */
async function createWorkspace(name: string, actorId: string): Promise<string> {
  const service = new TenantBootstrapService(getPlatformAdminRoleDatabase())
  const preview = await service.preview({ name: `TEST ${name} ${randomUUID()}`, ownerEmail: `${randomUUID()}@test.example.com` })
  const created = await service.execute({ previewToken: preview.preview_token, previewHash: preview.preview_hash,
    idempotencyKey: randomUUID(), actorId, reason: 'Isolated test', requestId: randomUUID(), confirmedName: preview.normalized_input.name })
  expect(created, JSON.stringify(created)).toMatchObject({ status: 'succeeded' })
  return created.tenant!.id
}

type Turn = { threadId: string; sessionId: string; runId: string; messageId: string; turnId: string }
async function openTurn(content: string, after?: Turn): Promise<Turn> {
  const [runId, messageId, turnId] = Array.from({ length: 3 }, () => randomUUID()) as [string, string, string]
  const threadId = after?.threadId ?? randomUUID(), sessionId = after?.sessionId ?? randomUUID()
  if (!after) {
    await exec(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${threadId}::uuid,${tenantId}::uuid,${userId}::uuid,'TEST new tenant','private')`)
    await exec(sql`INSERT INTO agent_session(id,tenant_id,session_type,source_entity_type,source_entity_id,agent_id)
      VALUES (${sessionId}::uuid,${tenantId}::uuid,'chat','chat_thread',${threadId}::uuid,${agentId}::uuid)`)
  }
  await exec(sql`INSERT INTO chat_messages(id,thread_id,role,content,created_at) VALUES (${messageId}::uuid,${threadId}::uuid,'user',${content},clock_timestamp())`)
  await exec(sql`INSERT INTO chat_turn(id,tenant_id,thread_id,user_message_id,requested_by_user_id,agent_id,agent_session_id,status)
    VALUES (${turnId}::uuid,${tenantId}::uuid,${threadId}::uuid,${messageId}::uuid,${userId}::uuid,${agentId}::uuid,${sessionId}::uuid,'running')`)
  await exec(sql`INSERT INTO agent_session_run(id,session_id,tenant_id,run_type,chat_turn_id) VALUES (${runId}::uuid,${sessionId}::uuid,${tenantId}::uuid,'manual',${turnId}::uuid)`)
  await exec(sql`UPDATE chat_turn SET active_run_id=${runId}::uuid WHERE id=${turnId}::uuid`)
  await exec(sql`UPDATE agent_session SET active_run_id=${runId}::uuid WHERE id=${sessionId}::uuid`)
  return { threadId, sessionId, runId, messageId, turnId }
}
async function finish(at: Turn, content: string) {
  const id = randomUUID()
  await exec(sql`INSERT INTO chat_messages(id,thread_id,role,content,created_at,chat_turn_id,agent_session_run_id)
    VALUES (${id}::uuid,${at.threadId}::uuid,'assistant',${content},clock_timestamp(),${at.turnId}::uuid,${at.runId}::uuid)`)
  await exec(sql`UPDATE chat_turn SET status='completed', final_message_id=${id}::uuid, active_run_id=NULL, completed_at=now() WHERE id=${at.turnId}::uuid`)
}
/** One turn stores a statement of the owner. */
async function remember(word: string) {
  const statement = `Die Testfarbe ${word} ist gelb.`
  const at = await openTurn(statement)
  const saved = await inTenant(() => new KnowledgeRememberService(getDatabase()).remember({ tenantId, userId, threadId: at.threadId,
    turnId: at.turnId, runId: at.runId, sourceMessageId: at.messageId,
    proposal: { assertionId: 'statement', category: 'source_fact', labelKey: 'chat.source_fact', summary: statement,
      sourceQuote: statement, sourceStart: 0, sourceEnd: statement.length },
    classifierRuntime: { provider: 'deterministic-fixture', model: 'fixture', promptVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION } } as never))
  expect(saved, JSON.stringify(saved)).toMatchObject({ status: 'activated', unitId: expect.any(String) })
  await finish(at, 'Gemerkt.')
  return { unitId: (saved as { unitId: string }).unitId, at }
}
const isActive = async (unitId: string) => (await sql<{ count: number }>`SELECT count(*)::int AS count FROM atomic_unit_head
  WHERE tenant_id=${tenantId}::uuid AND current_unit_id=${unitId}::uuid AND exposure_state='active'`.execute(db)).rows[0]!.count
/** The next turn in the same chat says "forget that". */
async function forget(word: string) {
  const { unitId, at: first } = await remember(word)
  asked.length = 0
  const at = await openTurn('Vergiss das.', first)
  const raw = await inTenant(() => executeCanonicalAgentKnowledgeRetractionTool({ db: getDatabase(),
    parsed: { data: { unit_id: unitId, action: 'retract', user_quote: 'Vergiss das.' } },
    input: { tenantId, userId, agentId, toolName: 'knowledge_retract', runtime: { chatThreadId: at.threadId, chatTurnId: at.turnId,
      sourceMessageId: at.messageId, runId: at.runId, sessionId: at.sessionId, stepId: randomUUID() } } } as never))
  return { result: JSON.parse(raw!) as Record<string, any>, active: await isActive(unitId) }
}
/** The writer itself, past every check before it. */
async function change(person: Person, unitId: string, action: 'retract' | 'confirm' | 'correct') {
  const head = (await sql<{ hash: string; version: number }>`SELECT encode(head_key_hash,'hex') AS hash, head_version::int AS version
    FROM atomic_unit_head WHERE tenant_id=${tenantId}::uuid AND current_unit_id=${unitId}::uuid`.execute(db)).rows[0]!
  const family = (await sql<{ kind: string }>`SELECT ref.object_type AS kind FROM atomic_unit unit
    JOIN object_ref ref ON ref.tenant_id=unit.tenant_id AND ref.id=unit.subject_object_ref_id WHERE unit.id=${unitId}::uuid`.execute(db)).rows[0]!.kind
  const fence = (await inTenant(() => readAtomicUnitGovernedFence(getDatabase(), tenantId, unitId)))!
  return as(person, () => createAtomicUnitGovernedActionCoordinator(getDatabase()).execute({
    action, tenantId: person.tenantId, actorUserId: person.userId,
    scope: { tenantId: person.tenantId, consumerId: WIKI_ITEM_ACTION_CONSUMER_ID, objectFamily: family,
      profileId: WIKI_ITEM_ACTION_PROFILE_ID, labelKey: 'chat.source_fact', sourceClass: WIKI_ITEM_ACTION_SOURCE_CLASS,
      capabilityId: OBJECT_WIKI_EDIT_CAPABILITY_ID, capabilityVersion: OBJECT_WIKI_EDIT_CAPABILITY_VERSION },
    targetKind: 'unit', targetId: unitId, requestId: randomUUID(), reasonCode: 'USER_WITHDRAWAL', expectedRevision: null,
    expectedPolicyRevision: fence.policyRevision, expectedHeadVersions: { [head.hash]: head.version },
    correctionText: action === 'correct' ? 'Etwas anderes.' : null, proposedScope: null, canonicalUpdate: null,
  } as never))
}

/** Who was asked, and what each side of the provider answers. */
const asked: string[] = []
let jev: 'answers' | 'no access' = 'answers'
/** The set text model fails and the fallback of the workspace answers. */
let fallbackAnswers = false

beforeAll(async () => {
  process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 ??= randomBytes(32).toString('base64url')
  vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockImplementation(async (input) => {
    const key = String(input.runtime_context.runtime_key)
    asked.push(key)
    if (key === 'canonical_agent.tool_intent_normalizer') {
      if (jev === 'no access') throw Object.assign(new Error('No active typesafe credential'), { code: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING' })
      return { model: 'jev-1.13.0', answers: { target: { type: 'choice', choice: 'current_conversation_statement', confidence: 0.99 } } } as never
    }
    if (fallbackAnswers) {
      // The dispatcher swaps the binding this way when the first model is down.
      input.failover!.buildRequest()
      asked.push('fallback ' + input.failover!.fallbackModel)
    }
    return { model: 'test', choices: [{ finish_reason: 'stop', message: { role: 'assistant',
      content: '{"target":"current_conversation_statement"}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } } as never
  })
  vi.spyOn(PromptService.prototype, 'bootstrapTenant').mockResolvedValue({} as never)
  // Somebody of the platform creates both workspaces; this account belongs to an older, unrelated one.
  const older = randomUUID()
  await exec(sql`INSERT INTO tenant(id,name) VALUES (${older}::uuid,${'TEST older ' + older})`)
  const actor = await addPerson(older)
  tenantId = await createWorkspace('new tenant', actor.userId)
  userId = (await addPerson(tenantId)).userId
  colleague = await addPerson(tenantId)
  stranger = await addPerson(await createWorkspace('other tenant', actor.userId))
  agentId = (await sql<{ id: string }>`SELECT id FROM agent WHERE tenant_id=${tenantId}::uuid ORDER BY id LIMIT 1`.execute(db)).rows[0]!.id
  const evidence = JSON.stringify({ schema: 'sara.toolbroker.rollout-decision-evidence.v1', transition: {
    operator_activation_opt_in: true, operator_activation_allowed: true, operator_activation_scorecard_required: false,
    target_scorecard_required: false, legal_transition: true, operator_activation_target_stage: 'default' } })
  // Remembering itself: a self-hosted workspace has these at creation, on the hosted product an operator releases them.
  for (const { capabilityId: capability, capabilityVersion: version } of newWorkspaceReleases('foss'))
    await exec(sql`INSERT INTO tool_broker_capability_rollout_decision(tenant_id,capability_id,capability_version,idempotency_key,to_stage,decision,reason,evidence_json,decision_hash)
      VALUES (${tenantId}::uuid,${capability},${version},${randomUUID()},'default','applied','New tenant fixture',${evidence}::jsonb,${randomBytes(32).toString('hex')})`)
}, 120_000)
beforeEach(() => { jev = 'answers'; fallbackAnswers = false })
afterAll(async () => { vi.restoreAllMocks(); await db.destroy(); await closePlatformAdminRoleDatabase(); await closeDatabase() })

describe('a new workspace', () => {
  it('starts with these assignments, and every other piece of work follows the default model', async () => {
    const { rows } = await sql<{ runtime_key: string; model: string }>`SELECT b.runtime_key, p.provider || ' / ' || p.model AS model
      FROM ai_runtime_profile_binding b JOIN ai_runtime_profile p ON p.id=b.profile_id
      WHERE b.tenant_id=${tenantId}::uuid AND b.is_active ORDER BY 1`.execute(db)
    const bound = rows.map(row => row.runtime_key)
    console.info('[new tenant assignments]', JSON.stringify({ bound: rows,
      follow_default: [...new Set(Object.values(AI_WORKLOAD_CATALOG).map(row => row.runtime_key))].filter(key => !bound.includes(key)).sort() }))
    expect(bound).toEqual(['canonical_agent.chat', 'canonical_agent.tool_intent_normalizer', 'email.index_classification',
      'global.default', 'lagebild.hint_judgment', 'prepared.embedding.chunk', 'prepared.embedding.query'])
  })

  it('lets people take back their own statements and nothing else', async () => {
    const { rows } = await sql<{ object_family: string; label_key: string; decision_revision: string }>`SELECT DISTINCT object_family, label_key, decision_revision
      FROM atomic_unit_au7_governance_decision WHERE tenant_id=${tenantId}::uuid`.execute(db)
    expect(rows).toHaveLength(OWN_STATEMENT_LABELS.length * 6)
    expect([...new Set(rows.map(row => row.decision_revision))]).toEqual(['wiki-item-actions-own-chat-statement-v1'])
    // Nothing about the workspace as a whole, and no note of SARA.
    expect(rows.filter(row => row.object_family === 'tenant' || row.label_key.startsWith('sara.'))).toEqual([])
    const wiki = await sql`SELECT 1 FROM tool_broker_capability_rollout_decision WHERE tenant_id=${tenantId}::uuid
      AND capability_id='semantics.wiki.edit' AND decision='applied' AND to_stage='default'`.execute(db)
    expect(wiki.rows).toHaveLength(1)
  })

  it('may store the summaries SARA writes from day one', async () => {
    const { rows } = await sql<{ object_family: string; stage: string }>`SELECT object_family, stage FROM atomic_unit_projection_writer_control WHERE tenant_id=${tenantId}::uuid`.execute(db)
    expect(rows.map(row => row.object_family).sort()).toEqual([...KNOWLEDGE_RECORD_FAMILIES].sort())
    expect(new Set(rows.map(row => row.stage))).toEqual(new Set(['legacy_primary']))
    const reader = () => new KyselyAtomicUnitProjectionWriterControlReader(getDatabase() as never).getControl(tenantId, 'contact')
    await expect(inTenant(reader)).resolves.toMatchObject({ stage: 'legacy_primary' })
    const start = (target: string) => sql`SELECT public.start_projection_writer_control_v1(${target}::uuid, ARRAY['contact'])`
    await expect(start(tenantId).execute(getPlatformAdminRoleDatabase())).rejects.toThrow('PROJECTION_WRITER_CONTROL_NEW_TENANT_ONLY')
    await expect(inTenant(() => start(tenantId).execute(getDatabase()))).rejects.toThrow('PROJECTION_WRITER_CONTROL_PLATFORM_ONLY')
  })

  it('shows a private statement to its author only, even when a colleague puts it into his own search', async () => {
    const { unitId } = await remember('INDIGO')
    const search = (person: Person, unit?: string) => as(person, () => getDatabase().transaction().execute(async trx => {
      const run = (await sql<{ id: string }>`SELECT pass_id AS id FROM public.knowledge_search_pending(false)`.execute(trx)).rows[0]!.id
      while ((await sql<{ looked: number }>`SELECT public.knowledge_search_refresh(${run}::uuid, 200) AS looked`.execute(trx)).rows[0]!.looked) { /* every page */ }
      if (unit) await sql`SELECT public.knowledge_search_store(ARRAY[${unit}]::uuid[], ARRAY[ROW(${person.tenantId},${TENANT_WORKSPACE_KEY},${person.userId},${unit},'text',0,false,
        'chat.source_fact',false,'\\x00',${unit},1,NULL,NULL,NULL,to_tsvector('simple','testfarbe indigo'),2,NULL,NULL,now())]::public.knowledge_search_projection[])`.execute(trx)
      const query = { ...person, workspace: TENANT_WORKSPACE_KEY, area: 'knowledge' as const, question: 'Testfarbe Indigo', vectors: [] }
      const ranked = await readKnowledgeCandidates(trx, query)
      const originals = await readSearchOriginals(trx, query, ranked.ids)
      expect(originals).not.toBeNull()
      const found = authorizedCandidates(ranked, originals!)
      return { offered: found.coverage.examined, texts: found.candidates.map(entry => entry.text) }
    }))
    expect((await search({ tenantId, userId })).texts.join()).toContain('INDIGO')
    expect(await search(colleague)).toEqual({ offered: 0, texts: [] })
    // Offered, and refused by the check of the original.
    expect(await search(colleague, unitId)).toEqual({ offered: 1, texts: [] })
  }, 120_000)

  it('keeps a statement safe from a colleague and from another workspace', async () => {
    const { unitId } = await remember('AZUR')
    const service = (person: Person) => as(person, () => new KnowledgeRetractionService(getDatabase())
      .prepare({ ...person, unitId })).then(() => 'prepared', () => 'refused')
    expect(await service(stranger)).toBe('refused')
    // The writer has the last word, also for somebody who got past everything before it.
    await expect(change(colleague, unitId, 'retract')).rejects.toMatchObject({ code: 'AU7_OPERATION_DENIED' })
    await expect(change(stranger, unitId, 'retract')).rejects.toThrow()
    await expect(change({ tenantId, userId: stranger.userId }, unitId, 'retract')).rejects.toThrow()
    expect(await isActive(unitId)).toBe(1)
    // The same writer on the same statement: its author may withdraw it, but not confirm or rewrite it.
    for (const action of ['confirm', 'correct'] as const)
      await expect(change({ tenantId, userId }, unitId, action)).rejects.toMatchObject({ code: 'AU7_OPERATION_DENIED' })
    expect(await isActive(unitId)).toBe(1)
    await expect(change({ tenantId, userId }, unitId, 'retract')).resolves.toMatchObject({ state: 'completed' })
    expect(await isActive(unitId)).toBe(0)
  }, 120_000)

  it('gives this right only while a workspace is created, and only to the platform login', async () => {
    const release = (target: string) => sql`SELECT public.release_own_statement_withdrawal_v1(${target}::uuid, ARRAY['chat.source_fact'])`
    await expect(release(tenantId).execute(getPlatformAdminRoleDatabase())).rejects.toThrow('OWN_STATEMENT_RELEASE_NEW_TENANT_ONLY')
    await expect(inTenant(() => release(tenantId).execute(getDatabase()))).rejects.toThrow('OWN_STATEMENT_RELEASE_PLATFORM_ONLY')
    const older = await sql<{ count: number }>`SELECT count(*)::int AS count FROM atomic_unit_au7_governance_decision d
      JOIN tenant t ON t.id=d.tenant_id WHERE t.name LIKE 'TEST older %'`.execute(db)
    expect(older.rows[0]!.count).toBe(0)
  })

  it('forgets a statement with the judgment model it was given', async () => {
    const { result, active } = await forget('KOBALT')
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'ok', governed_action: { action: 'retract', state: 'completed' } })
    expect(active).toBe(0)
    expect(asked).toEqual(['canonical_agent.tool_intent_normalizer'])
  }, 120_000)

  it('forgets a statement without access to Jev, on its default model', async () => {
    jev = 'no access'
    const { result, active } = await forget('SMARAGD')
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'ok', governed_action: { action: 'retract', state: 'completed' } })
    expect(active).toBe(0)
    expect(asked).toEqual(['canonical_agent.tool_intent_normalizer', 'chat.utility'])
  }, 120_000)

  it('lets no fallback model decide what is forgotten', async () => {
    jev = 'no access'; fallbackAnswers = true
    await exec(sql`INSERT INTO tenant_settings(tenant_id,key,value) VALUES (${tenantId}::uuid,'ai_runtime','{"fallback_model":"tokenplan/qwen3.8-flash"}'::jsonb)`)
    const { result, active } = await forget('TOPAS')
    expect(JSON.stringify(result)).toContain('KNOWLEDGE_WITHDRAWAL_TARGET_CHECK_UNAVAILABLE_RETRYABLE')
    expect(active).toBe(1)
    expect(asked).toEqual(['canonical_agent.tool_intent_normalizer', 'chat.utility', 'fallback tokenplan/qwen3.8-flash'])
  }, 120_000)

  it('says that a model is missing, keeps the statement and leaves a notice', async () => {
    await exec(sql`DELETE FROM ai_runtime_profile_binding WHERE tenant_id=${tenantId}::uuid AND runtime_key='canonical_agent.tool_intent_normalizer'`)
    await exec(sql`UPDATE ai_runtime_profile SET is_enabled=false WHERE tenant_id=${tenantId}::uuid AND profile_key='default.fast_chat'`)
    const { result, active } = await forget('RUBIN')
    expect(JSON.stringify(result)).toContain('KNOWLEDGE_WITHDRAWAL_MODEL_MISSING')
    expect(JSON.stringify(result)).toContain('/automations?process=model.default')
    expect(active).toBe(1)
    expect(asked).toEqual([])
    const notices = await sql<{ title: string; href: string }>`SELECT title, href FROM user_notification WHERE tenant_id=${tenantId}::uuid
      AND metadata->>'reason'='AI_RUNTIME_MODEL_NOT_CONFIGURED'`.execute(db)
    expect(notices.rows).toEqual([{ title: 'A model for judgments is missing', href: '/automations?process=chat.tool_intent_normalizer' }])

    // An answer through another judgment setting does not settle it; one through this setting does.
    const open = async () => {
      await inTenant(() => new NotificationService(getDatabase()).resolveRecoveredProviderIssues(tenantId))
      return (await sql<{ count: number }>`SELECT count(*)::int AS count FROM user_notification WHERE tenant_id=${tenantId}::uuid
        AND metadata->>'reason'='AI_RUNTIME_MODEL_NOT_CONFIGURED' AND resolved_at IS NULL`.execute(db)).rows[0]!.count
    }
    const answered = async (runtimeKey: string) => {
      const attemptId = randomUUID()
      await exec(sql`INSERT INTO ai_provider_attempt(id,idempotency_key,tenant_id,actor_kind,service_principal,logical_request_id,workload,runtime_key,lane,
          provider,resolved_provider,requested_model,resolved_model,protocol,endpoint_fingerprint,started_at)
        VALUES (${attemptId}::uuid,${attemptId},${tenantId}::uuid,'system','test',${attemptId},${runtimeKey},${runtimeKey},'test',
          'typesafe','typesafe','jev-latest','jev-latest','typesafe_systemone',${'a'.repeat(64)},now() + interval '1 second')`)
      await exec(sql`INSERT INTO ai_provider_attempt_outcome(attempt_id,tenant_id,terminal_status,ended_at,latency_ms,usage_parser_version)
        VALUES (${attemptId}::uuid,${tenantId}::uuid,'succeeded',now() + interval '2 seconds',1,'test')`)
    }
    await answered('lagebild.hint_judgment')
    expect(await open()).toBe(1)
    await answered('canonical_agent.tool_intent_normalizer')
    expect(await open()).toBe(0)
  }, 120_000)
})

describe('workspaces that already exist', () => {
  const migration = readFileSync(resolve(__dirname, '../../../../../database/migrations/V20261230160002__existing_workspaces_own_statement_withdrawal.sql'), 'utf8')
  const migrate = () => db.transaction().execute(async trx => {
    await sql`SET LOCAL ROLE sara_migration_admin`.execute(trx)
    await sql.raw(migration).execute(trx)
  })
  const refusal = { schema: 'sara.toolbroker.rollout-decision-evidence.v1',
    rejection_reason: 'Operator activation is not allowed for this exact capability version and target stage.' }
  async function existing(used: boolean, rollout?: { decision: 'applied' | 'rejected'; stage: string; evidence: object }) {
    const id = randomUUID()
    await exec(sql`INSERT INTO tenant(id,name) VALUES (${id}::uuid,${'TEST existing ' + id})`)
    if (used) await new RuntimeProfileService(db).ensureTenantDefaults(id)
    if (rollout) await exec(sql`INSERT INTO tool_broker_capability_rollout_decision(tenant_id,capability_id,capability_version,idempotency_key,to_stage,decision,reason,evidence_json,decision_hash)
      VALUES (${id}::uuid,'semantics.wiki.edit','1.0.0','earlier',${rollout.stage},${rollout.decision},'Earlier decision',${JSON.stringify(rollout.evidence)}::jsonb,${'a'.repeat(64)})`)
    return id
  }
  const decisions = async (id: string) => (await sql<Record<string, unknown> & { label_key: string }>`SELECT consumer_id, object_family, profile_id, label_key, source_class,
      capability_id, capability_version, stage, enabled, decision_revision, allowed_operations, decided_by
    FROM atomic_unit_au7_governance_decision WHERE tenant_id=${id}::uuid ORDER BY object_family, label_key`.execute(db)).rows
  const rollouts = async (id: string) => (await sql<Record<string, any>>`SELECT * FROM tool_broker_capability_rollout_decision
    WHERE tenant_id=${id}::uuid AND capability_id='semantics.wiki.edit' ORDER BY decision_sequence`.execute(db)).rows

  it('get the rows of a new workspace when they are in use, and every earlier decision of a person stays', async () => {
    const applied = { ...refusal, rejection_reason: null, transition: { operator_activation_opt_in: true, operator_activation_allowed: true,
      operator_activation_scorecard_required: false, target_scorecard_required: false, legal_transition: true, operator_activation_target_stage: 'default' } }
    const inUse = await existing(true)
    const refusedBySoftware = await existing(true, { decision: 'rejected', stage: 'default', evidence: refusal })
    const alreadyReleased = await existing(true, { decision: 'applied', stage: 'default', evidence: applied })
    const unused = await existing(false)
    const rejectedByPerson = await existing(true, { decision: 'rejected', stage: 'default', evidence: {} })
    const disabledByPerson = await existing(true, { decision: 'applied', stage: 'disabled', evidence: {} })
    const switchedOff = await existing(true)
    await exec(sql`INSERT INTO atomic_unit_au7_governance_decision(tenant_id,consumer_id,object_family,profile_id,label_key,source_class,capability_id,capability_version,decision_revision,decided_by)
      VALUES (${switchedOff}::uuid,'object-wiki','contact','object_wiki.v1','chat.source_fact','current-policy-visible-lineage','semantics.wiki.edit','1.0.0','switched-off','operator')`)

    await migrate()
    const own = await decisions(inUse), labels = new Set(own.map(row => row.label_key))
    expect(labels.size).toBe(21)
    expect(own).toHaveLength(21 * 6)
    // The same rows as in a workspace that was just created. Kinds added later exist only there.
    expect(own).toEqual((await decisions(tenantId)).filter(row => labels.has(row.label_key)))
    expect(await decisions(refusedBySoftware)).toEqual(own)
    expect(await decisions(alreadyReleased)).toEqual(own)
    for (const id of [unused, rejectedByPerson, disabledByPerson]) expect(await decisions(id)).toEqual([])
    expect(await decisions(switchedOff)).toHaveLength(1)
    expect((await Promise.all([inUse, refusedBySoftware, alreadyReleased, unused, rejectedByPerson, disabledByPerson, switchedOff]
      .map(rollouts))).map(rows => rows.map(row => `${row.decision} ${row.to_stage}`))).toEqual([['applied default'],
      ['rejected default', 'applied default'], ['applied default'], [], ['rejected default'], ['applied disabled'], []])

    // The release is what the service itself would have written, hash included.
    const release = (await rollouts(inUse))[0]!, [created] = await rollouts(tenantId)
    expect({ ...release.evidence_json, requested_reason: null }).toEqual({ ...created!.evidence_json, requested_reason: null })
    expect(release.decision_hash).toBe(hashToolBrokerRolloutDecision({ tenantId: inUse, capabilityId: release.capability_id,
      capabilityVersion: release.capability_version, idempotencyKey: release.idempotency_key, fromStage: null, toStage: 'default', decision: 'applied',
      emergencyDisabled: false, scorecardId: null, reason: release.reason, decidedBy: null, evidence: release.evidence_json }))

    const all = () => sql`SELECT (SELECT count(*) FROM atomic_unit_au7_governance_decision) AS decisions,
      (SELECT count(*) FROM tool_broker_capability_rollout_decision) AS rollouts`.execute(db).then(result => result.rows)
    const before = await all()
    await migrate()
    expect(await all()).toEqual(before)
    const forced = await sql`SELECT 1 FROM pg_class WHERE relname IN ('ai_runtime_profile','atomic_unit_au7_governance_decision',
      'tool_broker_capability_rollout_decision') AND relnamespace='public'::regnamespace AND relrowsecurity AND relforcerowsecurity`.execute(db)
    expect(forced.rows).toHaveLength(3)
  }, 120_000)
})
