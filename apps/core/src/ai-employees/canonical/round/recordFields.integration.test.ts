// Data.change creates and changes the fields a person can enter, and the failed steps of the two runs of
// 2027-01-01 succeed. The turn, the broker, the admission and every writer are real, only the model is a script.
// The harness is the one of loadedAction.integration.test.ts.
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

describe.skipIf(!url)('data.change with every field of a record', () => {
  beforeAll(async () => {
    // Which statement does the user mean? A model answers that. Here the request names the statement.
    vi.spyOn(AIModelGateway.prototype, 'evaluateNativeIntent').mockImplementation(async input => 'target' in input.questions
      ? { status: 'completed', trace_id: 'script', provider: 'typesafe', model: 'script', answers: { target: { type: 'choice', choice: 'explicitly_named_statement', confidence: 1 } } }
      : { status: 'unavailable', reason: 'disabled', trace_id: 'script' })
    process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 ??= randomBytes(32).toString('base64url')
    await exec(sql`INSERT INTO tenant(id,name) VALUES (${tenantId}::uuid,'Record fields')`)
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
    await exec(sql`INSERT INTO hats(id,tenant_id,name,is_default) VALUES (${randomUUID()}::uuid,${tenantId}::uuid,'TEST Bereich',true)`)
    await exec(sql`UPDATE agent SET agent_key='sara_chief_of_staff' WHERE id=${agentId}::uuid`)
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
  const change = (entity: string, fields: object, reference?: string) => execute('data.change', { entity, ...(reference ? { reference } : {}), fields })
  const list = (domain: string) => call('workspace_read', { domain, read_mode: 'list', answer_contract: 'list', count: 25 })
  const detail = (domain: string, record_ref: string) => call('workspace_read', { domain, read_mode: 'detail', answer_contract: 'fact', record_ref })
  /** The number SARA sees in the heading of the record with this name. */
  const sign = (name: string) => {
    // The tool message is JSON, so a line ends with the two signs backslash and n. Only the number of that very line counts.
    const shown = new RegExp('\\[\\d+\\](?=(?:(?!\\\\n|\\[\\d)[^\\n])*' + name + ')').exec(lastResult())?.[0]
    expect(shown, lastResult().slice(0, 2000)).toBeDefined()
    return shown!
  }
  const rows = async <Row>(query: ReturnType<typeof sql>) => (await query.execute(admin!)).rows as Row[]
  const outcome = (steps: Step[]) => JSON.stringify(steps.map(step => [step.tool, step.status, step.code, step.result.slice(0, 500)]))
  const failed = (steps: Step[]) => steps.filter(step => step.status !== 'success')
  const companyId = async (name: string) => (await rows<{ id: string }>(sql`SELECT id FROM company WHERE tenant_id=${tenantId}::uuid AND name=${name}`))[0]?.id
  const addresses = (id: string) => rows<{ line_1: string; postal_code: string; country_code: string; is_primary: boolean; ended: boolean }>(
    sql`SELECT line_1, postal_code, country_code, is_primary, valid_to IS NOT NULL ended FROM company_postal_address WHERE company_id=${id}::uuid ORDER BY line_1, created_at`)
  const phones = (id: string) => rows<{ value_raw: string; label: string | null; is_primary: boolean }>(
    sql`SELECT value_raw, label, is_primary FROM company_channel_link WHERE company_id=${id}::uuid AND valid_to IS NULL ORDER BY value_raw`)
  const stored = (id: string) => rows<Record<string, unknown>>(
    sql`SELECT name, website, industry, size, relationship_type, organisation_kind, is_active, contacts, metadata FROM company WHERE id=${id}::uuid`).then(found => found[0]!)

  const CREATE = { name: 'TEST Musterwerk', website: 'musterwerk.example', industry: 'Joinery', size: '1-10', vat_id: 'DE123456789',
    services: 'Proofreading, Translation (DE, EN)', relationship_type: 'Customer', organisation_kind: 'company',
    address: { street: 'Musterweg 1', zip: '1010', city: 'Wien' }, phone: '+43 1 5550100', emails: [{ address: 'office@musterwerk.example', label: 'Office' }] }

  it('creates a company with everything in one call and reads it back', async () => {
    let readBack = ''
    const { result, steps } = await run('Leg die Firma TEST Musterwerk mit Adresse und Telefon an.', function* () {
      yield round(load('data.change'))
      yield round(change('company', CREATE))
      yield round(list('company'))
      yield round(detail('company', sign('TEST Musterwerk')))
      readBack = lastResult()
      yield answer
    })
    expect(failed(steps), outcome(steps)).toEqual([])
    expect(result).toMatchObject({ status: 'completed' })
    const receipt = steps.find(step => step.tool === 'company_create')!.result
    for (const value of ['Musterweg 1', '+43 1 5550100', 'office@musterwerk.example', 'customer']) {
      expect(receipt).toContain(value)
      expect(readBack).toContain(value)
    }
    expect(readBack).toContain('Translation (DE, EN)')
    const id = (await companyId('TEST Musterwerk'))!
    expect(await stored(id)).toMatchObject({ website: 'https://musterwerk.example', industry: 'Joinery', size: '1-10', relationship_type: 'customer',
      organisation_kind: 'company', is_active: true, contacts: { emails: [{ value: 'office@musterwerk.example', label: 'Office', primary: true }] },
      metadata: { vat_id: 'DE123456789', services: ['Proofreading', 'Translation (DE, EN)'] } })
    expect(await addresses(id)).toEqual([{ line_1: 'Musterweg 1', postal_code: '1010', country_code: 'AT', is_primary: true, ended: false }])
    expect(await phones(id)).toEqual([{ value_raw: '+43 1 5550100', label: null, is_primary: true }])
    // The change log of the company page, with which the classification can be undone there.
    expect(await rows(sql`SELECT a.source FROM audit_revisions r JOIN audit_activity a ON a.tenant_id=r.tenant_id AND a.id=r.activity_id
      WHERE r.tenant_id=${tenantId}::uuid AND r.table_name='company' AND r.record_pk=${id} AND r.changed_fields && ARRAY['relationship_type']::text[] AND r.op='U'`))
      .toEqual([{ source: 'company.classification.manual' }])
  })

  it('changes each new field of a company, and says what is there when an entry is not found', async () => {
    const id = (await companyId('TEST Musterwerk'))!
    const { steps } = await run('Ändere die Firma TEST Musterwerk.', function* () {
      yield round(load('data.change'))
      yield round(list('company'))
      const firm = sign('TEST Musterwerk')
      yield round(detail('company', firm))
      yield round(change('company', { size: '11-50', services: ['Joinery'], relationship_type: 'supplier', organisation_kind: 'association', is_active: false }, firm))
      yield round(change('company', { postal_addresses: [{ line_1: 'Nebenweg 2', postal_code: '8010', locality: 'Graz' }] }, firm))
      yield round(change('company', { postal_addresses: [{ existing: 'Musterweg 1', postal_code: '1020' }] }, firm))
      yield round(change('company', { postal_addresses: [{ existing: 'Nebenweg 2', primary: true }] }, firm))
      yield round(change('company', { postal_addresses: [{ existing: 'Musterweg 1, 1020 Wien, AT', remove: true }] }, firm))
      yield round(change('company', { phones: [{ existing: '+43 1 5550100', number: '+43 1 5550111' }, { number: '+43 1 5550122', label: 'Fax' }] }, firm))
      yield round(change('company', { emails: [{ existing: 'office@musterwerk.example', remove: true }, { address: 'hello@musterwerk.example', label: 'Hello' }] }, firm))
      yield round(change('company', { size: 'EPU' }, firm))
      // One entry is found, the other is not: nothing of the call is stored.
      yield round(change('company', { industry: 'Nothing', phones: [{ existing: '+43 9 999999', remove: true }] }, firm))
      yield answer
    })
    expect(failed(steps).map(step => step.tool), outcome(steps)).toEqual(['execute', 'company_update'])
    expect(failed(steps)[0]!.result).toContain('send \\"1-10\\" for a one-person business')
    expect(failed(steps)[1]!.result).toContain('does not name exactly one current phone')
    expect(failed(steps)[1]!.result).toContain('+43 1 5550111')
    expect(await stored(id)).toMatchObject({ size: '11-50', industry: 'Joinery', relationship_type: 'supplier', organisation_kind: 'association', is_active: false,
      contacts: { emails: [{ value: 'hello@musterwerk.example', label: 'Hello', primary: true }] }, metadata: { services: ['Joinery'] } })
    expect(await addresses(id)).toEqual([
      { line_1: 'Musterweg 1', postal_code: '1020', country_code: 'AT', is_primary: false, ended: true },
      { line_1: 'Nebenweg 2', postal_code: '8010', country_code: 'AT', is_primary: true, ended: false }])
    expect(await phones(id)).toEqual([{ value_raw: '+43 1 5550111', label: null, is_primary: true }, { value_raw: '+43 1 5550122', label: 'Fax', is_primary: false }])
  })

  it('refuses a member without the right and another tenant, and stores nothing', async () => {
    const foreignTenant = randomUUID(), foreign = randomUUID()
    await exec(sql`INSERT INTO tenant(id,name) VALUES (${foreignTenant}::uuid,'TEST Fremder Mandant')`)
    await exec(sql`INSERT INTO company(id,tenant_id,name) VALUES (${foreign}::uuid,${foreignTenant}::uuid,'TEST Fremdfirma')`)
    const { companyService } = await import('../../../services/CompanyService')
    await expect(inTenant(() => companyService.update(foreign, tenantId, { profile: { phones: [{ number: '+43 1 5550177' }], is_active: false } },
      { traceId: randomUUID(), source: 'canonical-agent', actorType: 'ai_employee', actorId: agentId, principalUserId: userId, tenantId } as never))).rejects.toThrow('Company not found')
    const other = await run('Trag bei der Fremdfirma eine Nummer ein.', function* () {
      yield round(load('data.change'))
      yield round(change('company', { phones: [{ number: '+43 1 5550177' }] }, 'company:' + foreign))
      yield answer
    })
    expect(failed(other.steps).map(step => step.code), outcome(other.steps)).toEqual(['DATA_CHANGE_READ_REQUIRED'])
    await exec(sql`UPDATE user_roles SET role='viewer' WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid`)
    await exec(sql`UPDATE user_profiles SET role='viewer' WHERE user_id=${userId}::uuid`)
    try {
      // The chat of a viewer does not start here, or the change is refused. The refusal of the writer itself is
      // asserted in companyWriteTools.test.ts.
      const steps = await run('Leg die Firma TEST Verboten an.', function* () {
        yield round(load('data.change'))
        yield round(change('company', { name: 'TEST Verboten', phones: [{ number: '+43 1 5550198' }] }))
        yield answer
      }).then(viewer => viewer.steps, (error: Error) => { expect(error.message).toContain('CHAT_START_SOURCE_UNAVAILABLE'); return [] as Step[] })
      expect(steps.filter(step => step.tool === 'company_create' && step.status === 'success'), outcome(steps)).toEqual([])
    } finally {
      await exec(sql`UPDATE user_roles SET role='user' WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid`)
      await exec(sql`UPDATE user_profiles SET role='user' WHERE user_id=${userId}::uuid`)
    }
    expect(await companyId('TEST Verboten')).toBeUndefined()
    expect(await rows(sql`SELECT id FROM company_channel_link WHERE company_id=${foreign}::uuid`)).toEqual([])
    expect(await stored(foreign)).toMatchObject({ is_active: true })
  })

  it('links a contact with a stored statement as source, and her own company write is no change by somebody else', async () => {
    const statement = 'Anna Testfrau ist die Inhaberin von TEST Lektorat.'
    const unitId = await remembered(statement)
    const first = await run('Leg den Kontakt Anna Testfrau an.', function* () {
      yield round(load('data.change'))
      yield round(change('contact', { first_name: 'Anna', last_name: 'Testfrau', email: 'anna.testfrau@example.org' }))
      yield round(list('contact'))
      yield answer
    })
    expect(failed(first.steps), outcome(first.steps)).toEqual([])
    const second = await run('Es ist ein EPU. Leg die Firma TEST Lektorat an und verknüpfe Anna Testfrau.', async function* () {
      yield round(load('data.change'))
      yield round(call('workspace_read', { domain: 'contact', read_mode: 'list', answer_contract: 'list', name: 'Anna Testfrau' }))
      const anna = sign('Anna Testfrau')
      // Her own write links the contact and so changes it.
      yield round(change('company', { name: 'TEST Lektorat', contact_id: anna }))
      yield round(list('company'))
      const firm = sign('TEST Lektorat')
      yield round(call('workspace_read', { domain: 'knowledge', read_mode: 'detail', answer_contract: 'fact', record_ref: 'atomic_unit:' + unitId }))
      const source = /\[\d+\]/.exec(lastResult())?.[0] ?? 'atomic_unit:' + unitId
      const quoted = { source_ref: source, quote_or_reason: statement }
      // field_provenance written inside fields, as in the first failed step.
      yield round(change('contact_company', { company_id: firm, role_title: 'Inhaberin', field_provenance: { company_id: quoted, role_title: quoted } }, anna))
      yield answer
    }, first.at)
    expect(failed(second.steps), outcome(second.steps)).toEqual([])
    expect(await rows(sql`SELECT cc.role_title FROM contact_company cc JOIN company c ON c.id=cc.company_id
      WHERE cc.tenant_id=${tenantId}::uuid AND c.name='TEST Lektorat' AND cc.is_current`)).toEqual([{ role_title: 'Inhaberin' }])
  })

  it('adds, changes and ends the further fields of a contact', async () => {
    const person = () => rows<{ id: string; business_relationship: string | null; is_active: boolean; nickname: string | null }>(
      sql`SELECT id, business_relationship, is_active, nickname FROM contact WHERE tenant_id=${tenantId}::uuid AND first_name='Bert'`).then(found => found[0]!)
    const channels = async () => rows(sql`SELECT type, value_raw, label, is_primary FROM contact_channel_link
      WHERE person_id=${(await person()).id}::uuid AND valid_to IS NULL ORDER BY type, value_raw COLLATE "C"`)
    const places = async () => rows(sql`SELECT line_1, postal_code, label FROM contact_postal_address
      WHERE person_id=${(await person()).id}::uuid AND valid_to IS NULL ORDER BY line_1`)
    let shownContact = ''
    const { result, steps } = await run('Leg Bert Beispiel mit allem an und ändere ihn dann.', function* () {
      yield round(load('data.change'))
      yield round(change('contact', { first_name: 'Bert', last_name: 'Beispiel', email: 'bert@example.org', business_relationship: 'customer',
        phones: [{ number: '+43 1 5550200', label: 'Mobile' }], websites: 'https://bert.example',
        postal_addresses: [{ street: 'Lindenweg 3', zip: '4020', city: 'Linz', label: 'Home' }] }))
      yield round(list('contact'))
      const bert = sign('Bert Beispiel')
      yield round(detail('contact', bert))
      shownContact = lastResult()
      yield round(change('contact', { nickname: 'Bertl', emails: [{ address: 'bert.privat@example.org', label: 'Private' }], business_relationship: 'partner', is_active: false }, bert))
      yield round(change('contact', { phones: [{ existing: '+43 1 5550200', label: 'Work' }], websites: [{ existing: 'https://bert.example', remove: true }],
        postal_addresses: [{ existing: 'Lindenweg 3', postal_code: '4040' }] }, bert))
      yield answer
    })
    expect(result, outcome(steps) + '\n' + shownContact.slice(0, 3000)).toMatchObject({ status: 'completed' })
    expect(failed(steps), outcome(steps)).toEqual([])
    expect(shownContact).toContain('Mobile')
    expect(shownContact).toContain('customer')
    expect(await person()).toMatchObject({ business_relationship: 'partner', is_active: false, nickname: 'Bertl' })
    expect(await channels()).toEqual([
      { type: 'email', value_raw: 'bert.privat@example.org', label: 'Private', is_primary: false },
      { type: 'email', value_raw: 'bert@example.org', label: null, is_primary: true },
      { type: 'phone', value_raw: '+43 1 5550200', label: 'Work', is_primary: true }])
    expect(await places()).toEqual([{ line_1: 'Lindenweg 3', postal_code: '4040', label: 'Home' }])
  })

  it('creates a project with its dates and links a task to a company when changing it', async () => {
    let seen = ''
    const { result, steps } = await run('Leg das Projekt TEST Umbau und die Aufgabe Umbau planen an und ordne sie zu.', function* () {
      yield round(load('data.change'))
      yield round(change('initiative', { name: 'TEST Umbau', start_date: '2027-02-01', target_date: '2027-03-01', notes: 'TEST Notiz', priority: 2 }))
      yield round(change('task', { title: 'Umbau planen' }))
      yield round(list('company'))
      const firm = sign('TEST Lektorat')
      yield round(call('workspace_read', { domain: 'task', read_mode: 'open_enumeration', answer_contract: 'list', task_filters: { query: 'Umbau planen' } }))
      seen = lastResult()
      yield round(change('task', { company_id: firm, start_date: '2027-02-02', effort_minutes: 90 }, sign('Umbau planen')))
      yield answer
    })
    expect(result, outcome(steps) + '\n' + seen.slice(0, 3000)).toMatchObject({ status: 'completed' })
    expect(failed(steps), outcome(steps)).toEqual([])
    expect(await rows(sql`SELECT to_char(start_date,'YYYY-MM-DD') "from", to_char(target_date,'YYYY-MM-DD') "to", notes, priority FROM initiative WHERE tenant_id=${tenantId}::uuid AND name='TEST Umbau'`))
      .toEqual([{ from: '2027-02-01', to: '2027-03-01', notes: 'TEST Notiz', priority: 2 }])
    expect(await rows(sql`SELECT c.name, t.effort_minutes FROM task t JOIN company c ON c.id=t.company_id WHERE t.tenant_id=${tenantId}::uuid AND t.title='Umbau planen'`))
      .toEqual([{ name: 'TEST Lektorat', effort_minutes: 90 }])
  })
})
