// The joint recheck of a turn against the real source gates, RLS and run pin. Every withdrawal must
// refuse the set exactly when it refuses the one operation that read the source.
import { createHash, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { calendarWriteIdempotencyKey } from '../../../coreengine/idempotency/calendarWriteIdempotencyKey'
import { closeDatabase, getDatabase } from '../../../config/database-runtime'
import { SARA_OWNER_TENANT_ID as tenantId } from '../../../config/ownerTenant'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { ChatReadGatewayService } from '../../../services/retrieval/ChatReadGatewayService'
import { admitStoppedChatSteps, WITHHELD_WRITE } from '../../../services/chat/stoppedChatSources'
import type { ReplacedEntry } from '../runtime/knowledgePage'
import { developmentBinding, directReadEvidence, quotedBinding, refusedEntries, withoutRefusedEntries } from './readEvidence'
import { explainSourceRefusal, refusalOf } from '../../../db/operations/sourceRefusal'
import { describeRunFailure } from '../runtime/runTerminalGuards'
import { withDevelopmentStates } from '../runtime/mixedChanges'
import { assertChatSdkReadEvidenceCurrent, assertTurnEvidenceCurrent, type ChatSdkReadEvidence, type TurnEvidence } from './sdkHost'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
// The pool wraps `query` of each client when it connects, so a test can only step in from here.
const wireQuery = pg.Client.prototype.query as (...args: any[]) => any
let beforeStatement: ((text: string) => Promise<void> | undefined) | undefined
pg.Client.prototype.query = function (this: any, ...args: any[]) {
  const pause = beforeStatement?.(String(args[0]?.text ?? args[0]))
  return pause ? pause.then(() => wireQuery.apply(this, args)) : wireQuery.apply(this, args)
} as any
// The one connection carries the workspace and the role of the session. Closed after ten idle seconds it would lose both.
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1, idleTimeoutMillis: 0 }) }) }) : null
const otherTenantId = '22222222-2222-4222-8222-222222222222'
const ids = () => randomUUID()
const [owner, stranger, thread, message, earlier, agent, session, run, turn, hat, task, foreignHat, foreignTask, account, mail, mailThread] =
  Array.from({ length: 16 }, ids) as string[]
const at = '2026-12-20T08:00:00.000Z'
const exec = (query: ReturnType<typeof sql>) => query.execute(admin!)
const refused = 'SDK_SOURCE_NOT_AUTHORIZED'

const operation = (grant: TurnEvidence['grant'], refs: string[], over: Record<string, unknown> = {},
  more: Partial<ChatSdkReadEvidence> = {}): TurnEvidence => ({
  grant, input: { tenantId, userId: owner, agentId: agent, payload: {}, toolName: grant, runtime: { sessionId: session,
    runId: run, chatThreadId: thread, chatTurnId: turn, sourceMessageId: message }, ...over } as never,
  evidence: () => ({ sourceRefs: refs, wikiReads: [], noteBodies: [], dealReceipts: [], ...more }),
})
// The worker opens the turn in the context of its tenant and requester. The check must not trust that context.
const check = (operations: TurnEvidence[]) => runWithDatabaseTenantContext({ tenantId, userId: owner!, tenantRole: 'user', isPlatformAdmin: false },
  () => assertTurnEvidenceCurrent(getDatabase(), operations))
const outcome = (operations: TurnEvidence[]) => check(operations).then(() => 'admitted', (error: Error) => error.message)

/** A development unit with its ledger source, as the writer stores it. */
async function unit(text: string) {
  const [id, subject, subjectObject, source, sourceObject, event] = Array.from({ length: 6 }, ids) as string[]
  const hash = createHash('sha256').update(text).digest()
  const value = { type: 'string', value: text }
  const qualifiers = { schema_id: 'dev.v1', fields: { event_id: event, kind: 'observation', author_kind: 'agent', is_test: false } }
  await exec(sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,source_hash) VALUES (${subject}::uuid,${tenantId}::uuid,'dev_topic',${subjectObject}::uuid,'s')`)
  await exec(sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,source_hash,source_external_id)
    VALUES (${source}::uuid,${tenantId}::uuid,'dev_ledger_event',${sourceObject}::uuid,${hash.toString('hex')},${event})`)
  await exec(sql`INSERT INTO atomic_unit(id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,unit_type,label_key,label_schema_version,
      value_type,value_json,qualifier_schema_version,qualifiers_json,observed_at,semantic_fingerprint,canonical_meaning_hash,
      fingerprint_contract_version,creation_origin_kind,creation_origin_ref,creation_operation_id,sensitivity,retention_class)
    VALUES (${id}::uuid,${tenantId}::uuid,${subject}::uuid,${subject}::uuid,'observation','dev.finding',1,'string',${JSON.stringify(value)}::jsonb,1,
      ${JSON.stringify(qualifiers)}::jsonb,${at}::timestamptz,${hash},${hash},1,'test',gen_random_uuid(),gen_random_uuid(),'internal','tenant_memory')`)
  await exec(sql`INSERT INTO atomic_unit_assessment(tenant_id,unit_id,support_state,confirmation_state,resolved_authority_class,confidence_kind,
      source_set_hash,evidence_set_hash,authority_policy_version,label_policy_version,assessor_kind,assessor_version,assessment_operation_id)
    VALUES (${tenantId}::uuid,${id}::uuid,'supported','unreviewed','source_explicit','deterministic',${hash},${hash},'1','1','test','1',gen_random_uuid())`)
  await exec(sql`INSERT INTO atomic_unit_evidence(tenant_id,unit_id,evidence_object_ref_id,source_version,source_hash,locator_type,locator_json,
      evidence_role,visibility_scope,sensitivity,trust_tier,observed_at,canonical_address_hash,origin_operation_id)
    VALUES (${tenantId}::uuid,${id}::uuid,${source}::uuid,'1',${hash},'whole_object','{}','supporting','tenant','internal','source_explicit',
      ${at}::timestamptz,${hash},gen_random_uuid())`)
  await exec(sql`INSERT INTO atomic_unit_derivation_source(tenant_id,unit_id,source_object_ref_id,source_version,source_hash,consumption_role,
      observed_at,sensitivity,origin_operation_id,canonical_address_hash)
    VALUES (${tenantId}::uuid,${id}::uuid,${source}::uuid,'1',${hash},'origin',${at}::timestamptz,'internal',gen_random_uuid(),${hash})`)
  await exec(sql`INSERT INTO atomic_unit_transition(tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,
      transition_operation_id,transaction_at,effective_at)
    VALUES (${tenantId}::uuid,${id}::uuid,1,'inactive','active','created','TEST','system',gen_random_uuid(),${at}::timestamptz,${at}::timestamptz)`)
  // The page binds these issued values. A filled predecessor list is one of them, an empty list is none.
  const issued = (predecessors: string[] = [], over: Record<string, unknown> = {}) => 'development:issued:' + developmentBinding(id!, {
    subjectRef: 'dev_topic:' + subjectObject, labelKey: 'dev.finding', unitType: 'observation', value, qualifiers,
    observedAt: at, validFrom: null, validUntil: null, supportState: 'supported', confirmationState: 'unreviewed',
    authorityClass: 'source_explicit', status: 'active', lifecycleState: 'active', lifecycleAt: at, lifecycleRecordedAt: at,
    transitionType: 'created', lifecycleReason: 'TEST', supersedingRef: null, contradictionGroup: null,
    sources: ['dev_ledger_event:' + sourceObject], quotes: [],
    ...(predecessors.length ? { predecessors: predecessors.map(item => 'atomic_unit:' + item) } : {}), ...over,
  }) + ':' + id
  // What an older entry of a page says about this one.
  const quoted = 'development:quoted:' + quotedBinding(id!, { value: text, observedAt: at, validFrom: null, validUntil: null, author: null,
    sources: ['dev_ledger_event:' + sourceObject], quotes: [] }) + ':' + id
  return { id: id!, source: source!, issued, quoted, observation: 'development:observation:clear:' + id }
}

type Refusable = { id: string; source: string }
describe.skipIf(!url)('joint recheck of a turn on the real gates', () => {
  let finding: Awaited<ReturnType<typeof unit>>
  beforeAll(async () => {
    process.env.SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID = owner
    await exec(sql`SELECT set_config('app.is_platform_admin','true',false), set_config('app.tenant_id',${tenantId},false)`)
    await exec(sql`INSERT INTO tenant(id,name,status,settings) VALUES (${tenantId}::uuid,'Recheck owner','active','{}') ON CONFLICT DO NOTHING`)
    for (const id of [owner, stranger]) {
      await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${id}::uuid,'authenticated','authenticated',${id + '@test.example.com'},'x')`)
      await exec(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${id}::uuid,${id}::uuid,${id + '@test.example.com'},'Recheck',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
      await exec(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${id}::uuid,'user') ON CONFLICT DO NOTHING`)
    }
    await exec(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${thread}::uuid,${tenantId}::uuid,${owner}::uuid,'Recheck','private')`)
    for (const id of [message, earlier])
      await exec(sql`INSERT INTO chat_messages(id,thread_id,role,content) VALUES (${id}::uuid,${thread}::uuid,'user','recheck me')`)
    await exec(sql`INSERT INTO hats(id,tenant_id,name) VALUES (${hat}::uuid,${tenantId}::uuid,'Recheck'),(${foreignHat}::uuid,${otherTenantId}::uuid,'Recheck')`)
    await exec(sql`INSERT INTO task(id,tenant_id,hat_id,title) VALUES (${task}::uuid,${tenantId}::uuid,${hat}::uuid,'Recheck')`)
    await exec(sql`SELECT set_config('app.tenant_id',${otherTenantId},false)`)
    await exec(sql`INSERT INTO task(id,tenant_id,hat_id,title) VALUES (${foreignTask}::uuid,${otherTenantId}::uuid,${foreignHat}::uuid,'Foreign')`)
    await exec(sql`SELECT set_config('app.tenant_id',${tenantId},false)`)
    await exec(sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status) VALUES (${account}::uuid,${tenantId}::uuid,${owner}::uuid,'Recheck','google',${account},'active')`)
    await exec(sql`INSERT INTO email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at) VALUES (${mailThread}::uuid,${tenantId}::uuid,${owner}::uuid,'google',${account}::uuid,${mailThread},now())`)
    await exec(sql`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,thread_id,body_text,received_at) VALUES (${mail}::uuid,${tenantId}::uuid,${owner}::uuid,'google',${account}::uuid,${mail},'Recheck',${mailThread}::uuid,'mail body',now())`)
    // Run, turn and knowledge rows are written as stored state. Their writers are not under test here.
    await exec(sql`SET session_replication_role=replica`)
    await exec(sql`INSERT INTO agent_session(id,tenant_id,session_type,source_entity_type,source_entity_id,agent_id,active_run_id)
      VALUES (${session}::uuid,${tenantId}::uuid,'chat','chat_thread',${thread}::uuid,${agent}::uuid,${run}::uuid)`)
    await exec(sql`INSERT INTO chat_turn(id,tenant_id,thread_id,user_message_id,requested_by_user_id,agent_id,agent_session_id,active_run_id,status)
      VALUES (${turn}::uuid,${tenantId}::uuid,${thread}::uuid,${message}::uuid,${owner}::uuid,${agent}::uuid,${session}::uuid,${run}::uuid,'running')`)
    await exec(sql`INSERT INTO agent_session_run(id,session_id,tenant_id,chat_turn_id,tool_scope_snapshot_json) VALUES (${run}::uuid,${session}::uuid,${tenantId}::uuid,${turn}::uuid,
      ${JSON.stringify({ schema: 'canonical_agent_tool_scope_snapshot.v1', source_type: 'chat', chat_tool_surface: 'two_rail', withheld_tools: [],
        tools: ['calculate', 'get_my_capabilities', 'workspace_read'].map(name => ({ name, status: 'available' })) })}::jsonb)`)
    finding = await unit('observed')
    await exec(sql`SET session_replication_role=origin`)
  })
  afterAll(async () => { pg.Client.prototype.query = wireQuery as any; await admin?.destroy(); await closeDatabase() })

  const parts = () => ({
    records: operation('workspace_read', [`task:${task}`]),
    mail: operation('workspace_read', [`email_message:${mail}`, `email_thread:${mailThread}`]),
    chat: operation('code.run', [`chat_message:${earlier}`, `chat_thread:${thread}`]),
    // The same development unit came from a search page and from an object page.
    search: operation('code.run', [finding.observation, `task:${task}`]),
    page: operation('workspace_read', [finding.issued()]),
  })
  const blocked = (type: string, id: string, column: 'no_ai_usage' | 'deleted_at') => async (withdraw: boolean) => {
    const value = column === 'no_ai_usage' ? sql`${withdraw}` : withdraw ? sql`now()` : sql`NULL`
    const updated = await exec(sql`UPDATE object_ref SET ${sql.ref(column)}=${value} WHERE tenant_id=${tenantId}::uuid AND object_type=${type} AND object_id=${id}::uuid RETURNING id`)
    if (!updated.rows.length) await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,${sql.ref(column)}) VALUES (${tenantId}::uuid,${type},${id}::uuid,'t',${value})`)
  }
  const set = (statement: (withdraw: boolean) => ReturnType<typeof sql>) => (withdraw: boolean) => exec(statement(withdraw))

  it('admits every part alone and all of them as one set', async () => {
    for (const [name, part] of Object.entries(parts())) expect([name, await outcome([part])]).toEqual([name, 'admitted'])
    expect(await outcome(Object.values(parts()))).toBe('admitted')
  })

  it.each([
    ['NoAI on a task', ['records', 'search'], () => blocked('task', task!, 'no_ai_usage')],
    ['NoAI on a mail', ['mail'], () => blocked('email_message', mail!, 'no_ai_usage')],
    ['NoAI on a chat message', ['chat'], () => blocked('chat_message', earlier!, 'no_ai_usage')],
    ['a deleted task', ['records', 'search'], () => set(on => sql`UPDATE task SET deleted_at=${on ? sql`now()` : sql`NULL`} WHERE id=${task}::uuid`)],
    ['a deleted mail', ['mail'], () => set(on => sql`UPDATE email_message SET deleted_at=${on ? sql`now()` : sql`NULL`} WHERE id=${mail}::uuid`)],
    ['a deleted chat message', ['chat'], () => set(on => sql`UPDATE chat_messages SET deleted_at=${on ? sql`now()` : sql`NULL`} WHERE id=${earlier}::uuid`)],
    ['a deleted ledger source', ['search', 'page'], () => set(on => sql`UPDATE object_ref SET deleted_at=${on ? sql`now()` : sql`NULL`} WHERE id=${finding.source}::uuid`)],
    ['NoAI on a ledger source', ['search', 'page'], () => set(on => sql`UPDATE object_ref SET no_ai_usage=${on} WHERE id=${finding.source}::uuid`)],
    ['a changed value that the page had issued', ['page'], () => set(on => sql`UPDATE atomic_unit SET value_json=${JSON.stringify({ type: 'string', value: on ? 'changed' : 'observed' })}::jsonb WHERE id=${finding.id}::uuid`)],
  ] as const)('refuses the set for %s, exactly like the operation that read it', async (_, affected, change) => {
    const withdraw = change()
    await exec(sql`SET session_replication_role=replica`)
    await withdraw(true)
    try {
      for (const [name, part] of Object.entries(parts()))
        expect([name, await outcome([part])]).toEqual([name, (affected as readonly string[]).includes(name) ? refused : 'admitted'])
      expect(await outcome(Object.values(parts()))).toBe(refused)
      // Position in the turn does not matter.
      expect(await outcome(Object.values(parts()).reverse())).toBe(refused)
    } finally {
      await withdraw(false)
      await exec(sql`SET session_replication_role=origin`)
    }
    expect(await outcome(Object.values(parts()))).toBe('admitted')
  })

  // A transcript reads one snapshot and holds no lock. A withdrawal that commits while the page is being
  // read cannot be on that page's state, so the joint check must refuse the page before any use.
  it.each([
    ['deleted', (on: boolean) => sql`UPDATE chat_messages SET deleted_at=${on ? sql`now()` : sql`NULL`} WHERE id=${earlier}::uuid`],
    ['excluded from AI', (on: boolean) => sql`UPDATE chat_messages SET ai_context_enabled=${!on} WHERE id=${earlier}::uuid`],
    ['replaced by an edit', (on: boolean) => sql`UPDATE chat_messages SET superseded_by_message_id=${on ? sql`${message}::uuid` : sql`NULL`} WHERE id=${earlier}::uuid`],
    ['marked NoAI', (on: boolean) => on
      ? sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage) VALUES (${tenantId}::uuid,'chat_message',${earlier}::uuid,'t',true)
          ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=true`
      : sql`UPDATE object_ref SET no_ai_usage=false WHERE tenant_id=${tenantId}::uuid AND object_type='chat_message' AND object_id=${earlier}::uuid`],
    ['in a chat that was shared', (on: boolean) => sql`UPDATE chat_threads SET visibility=${on ? 'tenant' : 'private'} WHERE id=${thread}::uuid`],
  ] as const)('never lets a message through that was %s while the transcript was read', async (_, change) => {
    const transcript = (continuationToken?: string) => runWithDatabaseTenantContext({ tenantId, userId: owner!, tenantRole: 'user', isPlatformAdmin: false },
      () => new ChatReadGatewayService(getDatabase()).transcript({ tenantId, ownerUserId: owner!, threadId: thread!, continuationToken }))
    const evidence = (page: Awaited<ReturnType<typeof transcript>>): TurnEvidence => ({ ...operation('workspace_read', []),
      evidence: () => directReadEvidence(JSON.stringify({ result: { records: page.threads, provenance: { source_refs: page.threads.map(row => row.ref) } } }))! })
    let committed = false
    beforeStatement = text => {
      if (committed || !/SELECT m\.id, m\.role, m\.content/.test(text)) return undefined
      committed = true
      // The head was read. The other session commits now, before this page, without waiting for the reader.
      return (async () => { await exec(sql`SET lock_timeout='2s'`); await exec(change(true)) })()
    }
    try {
      const page = await transcript()
      expect(committed).toBe(true)
      expect(page.threads[0]!.messages.map(row => row.ref)).toContain('chat_message:' + earlier)
      expect(evidence(page).evidence().sourceRefs).toContain('chat_message:' + earlier)
      expect(await outcome([evidence(page)])).toBe(refused)
      // Control: with the source check switched off the withdrawn message goes through. The refusal is its work.
      const unchecked: TurnEvidence = { ...evidence(page), evidence: () => ({ ...evidence(page).evidence(), sourceRefs: [] }) }
      expect(await outcome([unchecked])).toBe('admitted')
      expect((await exec(sql`SELECT (m.deleted_at IS NOT NULL OR NOT m.ai_context_enabled OR m.superseded_by_message_id IS NOT NULL
          OR t.visibility <> 'private' OR EXISTS (SELECT 1 FROM object_ref r WHERE r.object_id=m.id AND r.no_ai_usage)) AS withdrawn
        FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id WHERE m.id=${earlier}::uuid`)).rows).toEqual([{ withdrawn: true }])
      const next = await transcript()
      expect(next.threads.flatMap(row => row.messages.map(item => item.ref))).not.toContain('chat_message:' + earlier)
    } finally { beforeStatement = undefined; await exec(change(false)) }
    expect(await outcome([evidence(await transcript())])).toBe('admitted')
  })

  it('refuses records of another workspace and of another member inside an otherwise valid set', async () => {
    expect(await outcome([...Object.values(parts()), operation('code.run', [`task:${foreignTask}`])])).toBe(refused)
    // The stranger is a member of the same workspace but neither owns the mailbox, the chat nor the run.
    for (const part of [parts().mail, parts().chat]) {
      const foreign = { ...part, input: { ...(part.input as object), userId: stranger } } as TurnEvidence
      expect(await outcome([foreign])).not.toBe('admitted')
      expect(await outcome([parts().records, foreign])).toBe('SDK_CHAT_RUN_UNAVAILABLE')
    }
  })

  it.each([
    ['the membership', 'SDK_PRINCIPAL_NOT_AUTHORIZED', (on: boolean) => on
      ? sql`WITH gone AS (DELETE FROM user_roles WHERE user_id=${owner}::uuid) UPDATE user_profiles SET tenant_id=${otherTenantId}::uuid WHERE user_id=${owner}::uuid`
      : sql`WITH back AS (INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${owner}::uuid,'user'))
        UPDATE user_profiles SET tenant_id=${tenantId}::uuid WHERE user_id=${owner}::uuid`],
    ['the run, by a stop request', 'SDK_CHAT_RUN_UNAVAILABLE', (on: boolean) => sql`UPDATE chat_turn SET cancel_requested_at=${on ? sql`now()` : sql`NULL`} WHERE id=${turn}::uuid`],
    ['the lease of the run', /SDK_SURFACE_UNAVAILABLE/, (on: boolean) => sql`UPDATE agent_session SET active_run_id=${on ? sql`gen_random_uuid()` : sql`${run}::uuid`} WHERE id=${session}::uuid`],
    ['the reading tool', /SDK_PROOF_PIN_MISSING/, (on: boolean) => sql`UPDATE agent_session_run SET tool_scope_snapshot_json=jsonb_set(tool_scope_snapshot_json,'{tools}',
      ${JSON.stringify((on ? ['calculate', 'get_my_capabilities'] : ['calculate', 'get_my_capabilities', 'workspace_read']).map(name => ({ name, status: 'available' })))}::jsonb) WHERE id=${run}::uuid`],
  ] as const)('refuses everything after losing %s', async (_, error, change) => {
    await exec(sql`SET session_replication_role=replica`)
    await exec(change(true))
    try {
      expect(await outcome([parts().records])).toMatch(error)
      expect(await outcome(Object.values(parts()))).toMatch(error)
    } finally {
      await exec(change(false))
      await exec(sql`SET session_replication_role=origin`)
    }
    expect(await outcome(Object.values(parts()))).toBe('admitted')
  })

  it('does not let a readable older file version vouch for the withdrawn current one', async () => {
    const [asset, first, second] = [ids(), ids(), ids()]
    await exec(sql`SET session_replication_role=replica`)
    await exec(sql`INSERT INTO assets(id,tenant_id,owner_id,original_filename,mime,current_version) VALUES (${asset}::uuid,${tenantId}::uuid,${owner}::uuid,'n.md','text/markdown',2)`)
    for (const [index, id] of [first, second].entries())
      await exec(sql`INSERT INTO asset_versions(id,asset_id,version_number,storage_path,filename,mime,created_by) VALUES (${id}::uuid,${asset}::uuid,${index + 1},${id},'n.md','text/markdown',${owner}::uuid)`)
    await exec(sql`SET session_replication_role=origin`)
    const current = operation('workspace_read', [`asset:${asset}`]), older = operation('code.run', [`asset_version:${first}`])
    expect(await outcome([current, older])).toBe('admitted')
    await exec(sql`UPDATE asset_versions SET deleted_at=now() WHERE id=${second}::uuid`)
    expect(await outcome([older])).toBe('admitted')
    expect(await outcome([current])).toBe(refused)
    expect(await outcome([current, older])).toBe(refused)
  })

  it('refuses a page that named no predecessor once the unit has one, also beside the newer page', async () => {
    await exec(sql`SET session_replication_role=replica`)
    const next = await unit('newer'), old = await unit('older')
    const before = operation('workspace_read', [next.issued()])
    expect(await outcome([before])).toBe('admitted')
    await exec(sql`INSERT INTO atomic_unit_transition(tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,
        superseding_unit_id,transition_operation_id,transaction_at,effective_at)
      VALUES (${tenantId}::uuid,${old.id}::uuid,2,'active','superseded','superseded','TEST','system',${next.id}::uuid,gen_random_uuid(),now(),now())`)
    await exec(sql`SET session_replication_role=origin`)
    const after = operation('code.run', [next.issued([old.id])])
    expect(await outcome([after])).toBe('admitted')
    expect(await outcome([before])).toBe(refused)
    expect(await outcome([before, after])).toBe(refused)
  })

  // F186: the page names no predecessor the reader may not see. The entry that holds stays readable all the same.
  it.each([
    ['in the trash', (id: string) => sql`INSERT INTO atomic_unit_trash(tenant_id,workspace_key,unit_id,deleted_at,deleted_by,purge_at,operation_id,heads_json,lifecycle_changed)
      VALUES (${tenantId}::uuid,'00000000-0000-0000-0000-000000000000',${id}::uuid,now(),${owner}::uuid,now()+interval '30 days',gen_random_uuid(),'[]',false)`],
    ['hidden', (id: string) => sql`INSERT INTO atomic_unit_sara_hidden_v1(tenant_id,workspace_key,unit_id,reason) VALUES (${tenantId}::uuid,'00000000-0000-0000-0000-000000000000',${id}::uuid,'test')`],
    ['private to someone else', (_: string, source: string) => sql`UPDATE object_ref SET visibility_scope='user', owner_user_id=${stranger}::uuid WHERE id=${source}::uuid`],
  ] as const)('admits an entry whose predecessor is %s, and refuses a page that still names it', async (_, hide) => {
    await exec(sql`SET session_replication_role=replica`)
    const next = await unit('holds'), gone = await unit('hidden one'), kept = await unit('visible one')
    const replace = (old: string) => exec(sql`INSERT INTO atomic_unit_transition(tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,
        superseding_unit_id,transition_operation_id,transaction_at,effective_at)
      VALUES (${tenantId}::uuid,${old}::uuid,2,'active','superseded','superseded','TEST','system',${next.id}::uuid,gen_random_uuid(),now(),now())`)
    const page = (...named: string[]) => outcome([operation('workspace_read', [next.issued(named)])])
    await replace(gone.id)
    expect([await page(), await page(gone.id)]).toEqual([refused, 'admitted'])
    await exec(hide(gone.id, gone.source))
    expect([await page(), await page(gone.id)]).toEqual(['admitted', refused])
    // Beside one the reader may see, that one has to be named.
    await replace(kept.id)
    expect([await page(), await page(kept.id), await page(gone.id, kept.id)]).toEqual([refused, 'admitted', refused])
    await exec(sql`SET session_replication_role=origin`)
  })

  describe('an entry replaced while the turn works', () => {
    const replace = (old: { id: string }, next: { id: string }) => exec(sql`INSERT INTO atomic_unit_transition(tenant_id,unit_id,unit_sequence,previous_state,next_state,
        transition_type,reason_code,actor_type,superseding_unit_id,transition_operation_id,transaction_at,effective_at)
      VALUES (${tenantId}::uuid,${old.id}::uuid,2,'active','superseded','source_update','KNOWLEDGE_NEWER_SOURCE_UPDATE','system',${next.id}::uuid,gen_random_uuid(),now(),now())`)
    const checked = (refs: string[]) => check([operation('workspace_read', refs)])
    const replacedOf = (changes: Awaited<ReturnType<typeof checked>>, id: string) => changes.get(id) as ReplacedEntry | undefined
    const pair = async (old: string, next: string) => {
      await exec(sql`SET session_replication_role=replica`)
      const units = { old: await unit(old), next: await unit(next) }
      await replace(units.old, units.next)
      await exec(sql`SET session_replication_role=origin`)
      return units
    }
    const unitAlone = async (text: string) => {
      await exec(sql`SET session_replication_role=replica`)
      const made = await unit(text)
      await exec(sql`SET session_replication_role=origin`)
      return made
    }
    const strict = (refs: string[]) => runWithDatabaseTenantContext({ tenantId, userId: owner!, tenantRole: 'user', isPlatformAdmin: false },
      () => assertChatSdkReadEvidenceCurrent(getDatabase(), { tenantId, userId: owner!, threadId: thread!, sessionId: session!, runId: run! },
        { sourceRefs: refs, wikiReads: [], noteBodies: [], dealReceipts: [] })).then(() => 'admitted', (error: Error) => error.message)

    it('keeps it for a search page, an object page and a plain reference, and hands over the newer text', async () => {
      const { old, next } = await pair('first version', 'second version')
      for (const ref of [old.observation, old.issued(), 'atomic_unit:' + old.id]) {
        const entry = replacedOf(await checked([ref]), old.id)
        expect([ref, entry?.original, entry?.newer?.original]).toEqual([ref, 'first version', 'second version'])
        // A caller that has no way to tell its reader still refuses.
        expect([ref, await strict([ref])]).toEqual([ref, refused])
      }
      // What is handed over is under the same checks from then on.
      const newer = replacedOf(await checked([old.observation]), old.id)!.newer!.source
      expect((await checked([newer])).size).toBe(0)
      await exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE id=${next.source}::uuid`)
      expect(await outcome([operation('workspace_read', [newer])])).toBe(refused)
      // KNOWN GAP: the read rule on transitions hides a row as soon as one entry it names is blocked. The stored
      // "replaced by" disappears with the blocked version, so the older entry reads as current again. Nothing of the
      // blocked version leaks. Telling that it was replaced needs a database function, not a change in this reader.
      const after = await checked([old.observation])
      expect(JSON.stringify([...after.values()])).not.toContain('second version')
      expect([...after.values()].some(entry => 'newer' in entry)).toBe(false)
    })

    it('stays silent about an entry that was replaced before it was read, as in a list of changes', async () => {
      const { old } = await pair('was old already', 'current')
      const listed = { ...operation('workspace_read', ['atomic_unit:' + old.id]) }
      expect((await check([{ ...listed, since: new Date(Date.now() + 60_000) }])).size).toBe(0)
      expect((await check([{ ...listed, since: new Date(Date.now() - 60_000) }])).size).toBe(1)
      // A page that had it as current is told, whatever the clocks say.
      expect((await check([{ ...operation('workspace_read', [old.observation]), since: new Date(Date.now() + 60_000) }])).size).toBe(1)
    })

    it('holds an entry shown as history and one replaced during the turn in the same turn', async () => {
      const { old: history, next: current } = await pair('shown as history', 'shown as current')
      const fresh = await unitAlone('current when read')
      // The page can only show it under its replacement when both speak about the same subject.
      const link = (to: { id: string }, from: { id: string }) => exec(sql`UPDATE atomic_unit n SET subject_object_ref_id=o.subject_object_ref_id,
        primary_scope_object_ref_id=o.primary_scope_object_ref_id FROM atomic_unit o WHERE n.id=${to.id}::uuid AND o.id=${from.id}::uuid`)
      const quiet = async (work: () => Promise<unknown>) => {
        await exec(sql`SET session_replication_role=replica`)
        try { await work() } finally { await exec(sql`SET session_replication_role=origin`) }
      }
      await quiet(() => link(current, history))
      const asHistory = 'development:superseded:clear:' + history.id
      const refs = [asHistory, current.observation, fresh.observation]
      expect((await checked(refs)).size).toBe(0)
      expect(await strict(refs)).toBe('admitted')
      // Now the second one is replaced, and then the current one of the history page as well.
      const [second, third] = [await unitAlone('replaced it meanwhile'), await unitAlone('newest of all')]
      await quiet(() => replace(fresh, second))
      const one = await checked(refs)
      expect([...one.keys()]).toEqual([fresh.id])
      expect(replacedOf(one, fresh.id)?.newer?.original).toBe('replaced it meanwhile')
      expect(await strict(refs)).toBe(refused)
      expect(await strict([asHistory, current.observation])).toBe('admitted')
      await quiet(async () => { await link(third, current); await replace(current, third) })
      expect(new Set((await checked(refs)).keys())).toEqual(new Set([fresh.id, current.id]))
      // History is held to what it was shown as. A current entry never passes under that name.
      expect(await outcome([operation('workspace_read', ['development:superseded:clear:' + third.id])])).toBe(refused)
      // Each of the two still stands under the hard limits by itself.
      for (const blockedUnit of [history, fresh]) {
        await quiet(() => exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE id=${blockedUnit.source}::uuid`))
        expect(await outcome([operation('workspace_read', refs)])).toBe(refused)
        await quiet(() => exec(sql`UPDATE object_ref SET no_ai_usage=false WHERE id=${blockedUnit.source}::uuid`))
      }
      expect(await outcome([operation('workspace_read', refs)])).toBe('admitted')
    })

    // F177: an object page lists the replaced entries of a card below the ones that hold, each with the newest version.
    it('admits every step of a chain a page shows as replaced, and names only the step that failed', async () => {
      const { old: first, next: middle } = await pair('chain one', 'chain two')
      const last = await unitAlone('chain three'), beside = await unitAlone('another entry of the page')
      await exec(sql`SET session_replication_role=replica`)
      await replace(middle, last)
      await exec(sql`SET session_replication_role=origin`)
      const shown = async (old: typeof first, next: { id: string }) => {
        const { rows: [step] } = await exec(sql`SELECT effective_at, transaction_at FROM atomic_unit_transition WHERE unit_id=${old.id}::uuid AND unit_sequence=2`) as { rows: any[] }
        return old.issued([], { status: 'superseded', lifecycleState: 'superseded', lifecycleAt: step.effective_at, lifecycleRecordedAt: step.transaction_at,
          transitionType: 'source_update', lifecycleReason: 'KNOWLEDGE_NEWER_SOURCE_UPDATE', supersedingRef: 'atomic_unit:' + next.id })
      }
      const refs = [await shown(first, middle), await shown(middle, last), last.issued([middle.id]), last.quoted, beside.issued()]
      // Nothing changed since the page was read, so there is nothing to remark.
      expect((await checked(refs)).size).toBe(0)
      expect(await strict(refs)).toBe('admitted')
      expect(await strict([first.issued()])).toBe(refused)
      // A newer version of the quoted one is told, as for any other entry.
      const newest = await unitAlone('chain four')
      await exec(sql`SET session_replication_role=replica`)
      await replace(last, newest)
      await exec(sql`SET session_replication_role=origin`)
      expect(replacedOf(await checked(refs), last.id)?.newer?.original).toBe('chain four')
      expect(await strict([last.quoted])).toBe(refused)
      await exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE id=${middle.source}::uuid`)
      const failure = await check([operation('workspace_read', refs)]).then(() => null, (error: Error & { entries?: Set<string> }) => error)
      expect(failure?.message).toBe(refused)
      expect(failure?.entries?.has(middle.id)).toBe(true)
      // The newest one names the blocked entry as its predecessor, so it goes as well. That rule is older than this case.
      expect(failure?.entries?.has(last.id)).toBe(true)
      expect(failure?.entries?.has(beside.id)).toBe(false)
      expect(await strict([beside.issued()])).toBe('admitted')
    })

    it('releases the dated and the replaced entry of a mixed list of changes, and leaves out only the blocked one', async () => {
      const { old } = await pair('listed first', 'listed second'), dated = await unitAlone('dated finding'), blocked = await unitAlone('no longer allowed')
      await exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE id=${blocked.source}::uuid`)
      const line = (id: string) => ({ store: 'development', status: 'active', value: { type: 'string', value: id }, read: { record_ref: 'atomic_unit:' + id } })
      const records = [line(dated.id), line(old.id), line(blocked.id), { store: 'topics', title: 'A topic', read: { record_ref: 'T1' } }]
      const page = { records, meta: { limitations: [], coverage: { returned_count: 4 }, source_refs: [dated.id, old.id, blocked.id].map(id => 'atomic_unit:' + id) } }
      // Named only by its address, a finding without a current head is refused.
      expect(await strict(['atomic_unit:' + dated.id])).toBe(refused)
      const read = await runWithDatabaseTenantContext({ tenantId, userId: owner!, tenantRole: 'user', isPlatformAdmin: false }, () =>
        withDevelopmentStates(getDatabase(), { user: { tenantId, workspace: '00000000-0000-0000-0000-000000000000', userId: owner! }, runId: run!, question: 'q',
          area: 'development', view: 'changes', revision: 'r' }, page as never))
      expect(read.records.map(row => row.development_state)).toEqual(['observation', 'superseded', undefined])
      const refs = directReadEvidence(JSON.stringify({ result: { records: read.records, provenance: { source_refs: read.meta.source_refs }, read_adapter_meta: read.meta } }))!.sourceRefs
        .filter(ref => ref !== 'T1')
      expect(refs).toEqual(['development:observation:clear:' + dated.id, 'development:superseded:clear:' + old.id])
      expect(await strict(refs)).toBe('admitted')
    })

    it('names the last version when the replacement was replaced too', async () => {
      const { old, next } = await pair('one', 'two')
      await exec(sql`SET session_replication_role=replica`)
      await replace(next, await unit('three'))
      await exec(sql`SET session_replication_role=origin`)
      expect(replacedOf(await checked([old.observation]), old.id)?.newer?.original).toBe('three')
    })

    it.each([
      ['NoAI on its source', (old: { id: string; source: string }) => sql`UPDATE object_ref SET no_ai_usage=true WHERE id=${old.source}::uuid`],
      ['a deleted source', (old: { id: string; source: string }) => sql`UPDATE object_ref SET deleted_at=now() WHERE id=${old.source}::uuid`],
      ['a source with another content', (old: { id: string; source: string }) => sql`UPDATE object_ref SET source_hash='other' WHERE id=${old.source}::uuid`],
      ['a private source', (old: { id: string; source: string }) => sql`UPDATE object_ref SET visibility_scope='user', owner_user_id=${stranger}::uuid WHERE id=${old.source}::uuid`],
      ['a lost proof', (old: { id: string; source: string }) => sql`UPDATE atomic_unit_assessment SET support_state='not_supported' WHERE unit_id=${old.id}::uuid`],
      ['archiving', (old: { id: string; source: string }) => sql`INSERT INTO atomic_unit_transition(tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,
          actor_type,transition_operation_id,transaction_at,effective_at) VALUES (${tenantId}::uuid,${old.id}::uuid,3,'superseded','archived','archived','TEST','system',gen_random_uuid(),now(),now())`],
    ] as const)('still refuses a replaced entry after %s', async (_, change) => {
      const { old } = await pair('old text', 'new text')
      const refs = [old.observation, old.issued(), 'atomic_unit:' + old.id]
      for (const ref of refs) expect(await outcome([operation('workspace_read', [ref])])).toBe('admitted')
      await exec(sql`SET session_replication_role=replica`)
      try { await exec(change(old)) } finally { await exec(sql`SET session_replication_role=origin`) }
      for (const ref of refs) expect([ref, await outcome([operation('workspace_read', [ref])])]).toEqual([ref, refused])
    })

    it('refuses a withdrawn entry and a replaced one whose issued value differs', async () => {
      await exec(sql`SET session_replication_role=replica`)
      const gone = await unit('withdrawn')
      await exec(sql`INSERT INTO atomic_unit_transition(tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,transition_operation_id,transaction_at,effective_at)
        VALUES (${tenantId}::uuid,${gone.id}::uuid,2,'active','invalidated','user_retract','USER_WITHDRAW','user',gen_random_uuid(),now(),now())`)
      await exec(sql`SET session_replication_role=origin`)
      expect(await outcome([operation('workspace_read', [gone.observation])])).toBe(refused)
      const { old } = await pair('as issued', 'later')
      await exec(sql`SET session_replication_role=replica`)
      await exec(sql`UPDATE atomic_unit SET value_json=${JSON.stringify({ type: 'string', value: 'silently changed' })}::jsonb WHERE id=${old.id}::uuid`)
      await exec(sql`SET session_replication_role=origin`)
      expect(await outcome([operation('workspace_read', [old.issued()])])).toBe(refused)
    })
  })

  /** The refusal of these references, as the failed run stores it. */
  async function refusedFor(sourceRefs: string[], replaced?: Map<string, never>) {
    const inside = <T>(work: () => Promise<T>) => runWithDatabaseTenantContext({ tenantId, userId: owner!, tenantRole: 'user', isPlatformAdmin: false }, work)
    const error = await inside(() => assertChatSdkReadEvidenceCurrent(getDatabase(), { tenantId, userId: owner, threadId: thread, sessionId: session, runId: run } as never,
      { sourceRefs, wikiReads: [], noteBodies: [], dealReceipts: [] }, undefined, replaced)).then(() => undefined, (refused: unknown) => refused)
    expect(refusalOf(error)).toBeDefined()
    const why = await inside(() => explainSourceRefusal(getDatabase(), { tenantId, userId: owner! }, refusalOf(error)!))
    return { why, stored: JSON.stringify({ ...describeRunFailure(error), evidence_refused: true, evidence_refusal: why }) }
  }
  // A failed run keeps why its source was refused. A block is named even when the entry was replaced as well.
  it.each([
    ['blocked', (it: Refusable) => sql`UPDATE object_ref SET no_ai_usage=true WHERE id=${it.source}::uuid`],
    ['deleted', (it: Refusable) => sql`UPDATE object_ref SET deleted_at=now() WHERE id=${it.source}::uuid`],
    ['right_lost', (it: Refusable) => sql`UPDATE object_ref SET visibility_scope='user', owner_user_id=${stranger}::uuid WHERE id=${it.source}::uuid`],
    ['changed', (it: Refusable) => sql`UPDATE object_ref SET source_hash='other' WHERE id=${it.source}::uuid`],
    ['withdrawn', (it: Refusable) => sql`INSERT INTO atomic_unit_sara_hidden_v1(tenant_id,workspace_key,unit_id,reason) VALUES (${tenantId}::uuid,'00000000-0000-0000-0000-000000000000',${it.id}::uuid,'test')`],
    ['replaced', undefined],
  ] as const)('stores the reason of a refused entry: %s', async (reason, change) => {
    await exec(sql`SET session_replication_role=replica`)
    const entry = await unit('why refused ' + reason), next = await unit('its newer version ' + reason)
    if (reason !== 'changed') await exec(sql`INSERT INTO atomic_unit_transition(tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,
        superseding_unit_id,transition_operation_id,transaction_at,effective_at)
      VALUES (${tenantId}::uuid,${entry.id}::uuid,2,'active','superseded','superseded','TEST','system',${next.id}::uuid,gen_random_uuid(),now(),now())`)
    if (change) await exec(change(entry))
    await exec(sql`SET session_replication_role=origin`)
    const { why, stored } = await refusedFor([entry.observation])
    // Row rules hide an entry with a blocked or deleted source altogether, so the stored reason can be that nothing is visible.
    expect(why).toMatchObject({ gate: 'development', kinds: ['atomic_unit'], refused: 1 })
    expect(why.reason === 'not_visible' ? ['blocked', 'deleted'] : [why.reason]).toContain(reason)
    expect(stored).not.toMatch(new RegExp(entry.id + '|' + entry.source + '|why refused'))
  })

  it('stores the reason of the refused entry, not that of a replaced one beside it', async () => {
    await exec(sql`SET session_replication_role=replica`)
    const older = await unit('replaced beside it'), newer = await unit('its newer version beside'), hidden = await unit('hidden beside it'), fine = await unit('fine beside it')
    await exec(sql`INSERT INTO atomic_unit_transition(tenant_id,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,
        superseding_unit_id,transition_operation_id,transaction_at,effective_at)
      VALUES (${tenantId}::uuid,${older.id}::uuid,2,'active','superseded','superseded','TEST','system',${newer.id}::uuid,gen_random_uuid(),now(),now())`)
    await exec(sql`INSERT INTO atomic_unit_sara_hidden_v1(tenant_id,workspace_key,unit_id,reason) VALUES (${tenantId}::uuid,'00000000-0000-0000-0000-000000000000',${hidden.id}::uuid,'test')`)
    await exec(sql`SET session_replication_role=origin`)
    const { why } = await refusedFor([older.observation, fine.observation, hidden.observation], new Map())
    expect(why).toEqual({ gate: 'development', reason: 'withdrawn', kinds: ['atomic_unit'], refused: 1 })
  })

  it('stores no reference of a refused contact, in no part of the failure', async () => {
    const [gone, there] = [ids(), ids()]
    await exec(sql`SET session_replication_role=replica`)
    for (const id of [gone, there]) await exec(sql`INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES (${id}::uuid,${tenantId}::uuid,'Refused','Contact')`)
    await exec(sql`UPDATE contact SET deleted_at=now(), deleted_by=${owner}::uuid, purge_at=now()+interval '720 hours' WHERE id=${gone}::uuid`)
    await exec(sql`SET session_replication_role=origin`)
    const { why, stored } = await refusedFor(['contact:' + there, 'contact:' + gone])
    expect(why).toEqual({ gate: 'contact', reason: 'deleted', kinds: ['contact'], refused: 1 })
    expect(stored).not.toMatch(new RegExp([gone, there].flatMap(id => [id, id.slice(0, 35)]).join('|')))
  })

  // The list of changes over all stores names development entries by their plain reference, a dated one without a head too.
  it('loses only the refused entries of a mixed list, whichever gate refused them', async () => {
    await exec(sql`SET session_replication_role=replica`)
    const headless = await unit('A dated finding without a current head'), second = await unit('Another dated finding without a head'), blockedOne = await unit('A finding whose source was blocked')
    await exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE id=${blockedOne.source}::uuid`)
    await exec(sql`SET session_replication_role=origin`)
    const plain = [headless, second].map(item => 'atomic_unit:' + item.id), rows = [...plain, 'task:' + task]
    let page: Record<string, unknown> = { result: { records: [...rows.map(ref => ({ title: 'A row of the list', read: { domain: 'knowledge', read_mode: 'detail', record_ref: ref } })), { ref: 'atomic_unit:' + blockedOne.id, title: 'blocked', development_state: 'observation' }],
      provenance: { source_refs: [...rows, 'atomic_unit:' + blockedOne.id] }, read_adapter_meta: { query_shape: 'current_state.changes_digest', knowledge_view: { area: 'development' } } } }
    const refusals: string[][] = []
    const recheck = () => check([{ ...operation('workspace_read', []), evidence: () => directReadEvidence(JSON.stringify(page))! }])
    for (;;) try { await recheck(); break } catch (error) {
      refusals.push([...refusedEntries(error) ?? []].sort())
      page = withoutRefusedEntries(error, page)
    }
    expect(refusals).toEqual([[blockedOne.id], [headless.id, second.id].sort()])
    const { records, read_adapter_meta: { limitations } } = page.result as { records: { read: { record_ref: string } }[]; read_adapter_meta: { limitations: string[] } }
    expect(records.map(record => record.read.record_ref)).toEqual(['task:' + task])
    expect(limitations).toEqual([expect.stringContaining('1 entry of this page left out'), expect.stringContaining('2 entries of this page left out')])
    // Every other gate still refuses the whole read.
    expect(await outcome([operation('workspace_read', ['task:' + foreignTask, 'atomic_unit:' + headless.id])])).toBe(refused)
  })

  // One rule for every mailbox: an imported archive is read by its owner while it is active, like any other.
  it.each([
    ['reads', 'the own active archive', owner, 'active'],
    ['loses', 'the archive of somebody else', stranger, 'active'],
    ['loses', 'the own archive after it was disconnected', owner, 'revoked'],
  ] as const)('%s the file of an imported mail out of %s, and keeps the file beside it', async (outcome, _whose, holder, status) => {
    const [imported, letter, conversation, first, second] = Array.from({ length: 5 }, ids) as string[]
    await exec(sql`SET session_replication_role=replica`)
    await exec(sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status) VALUES (${imported}::uuid,${tenantId}::uuid,${holder}::uuid,'Archive','mail_import',${imported},${status})`)
    await exec(sql`INSERT INTO email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at) VALUES (${conversation}::uuid,${tenantId}::uuid,${holder}::uuid,'mail_import',${imported}::uuid,${conversation},now())`)
    await exec(sql`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,thread_id,body_text,received_at)
      VALUES (${letter}::uuid,${tenantId}::uuid,${holder}::uuid,'mail_import',${imported}::uuid,${letter},'Old letter from the archive',${conversation}::uuid,'letter',now())`)
    for (const id of [first, second]) {
      await exec(sql`INSERT INTO assets(id,tenant_id,owner_id,original_filename,mime,current_version) VALUES (${id}::uuid,${tenantId}::uuid,${owner}::uuid,'n.md','text/markdown',1)`)
      await exec(sql`INSERT INTO asset_versions(id,asset_id,version_number,storage_path,filename,mime,created_by) VALUES (gen_random_uuid(),${id}::uuid,1,${id},'n.md','text/markdown',${owner}::uuid)`)
    }
    await exec(sql`SET session_replication_role=origin`)
    const files = [{ ref: 'asset:' + first, title: 'First', parent_mails: [] }, { ref: 'asset:' + second, title: 'Second', parent_mails: [{ ref: 'email_message:' + letter, subject: 'Old letter from the archive' }] }]
    const refs = ['asset:' + first, 'asset:' + second, 'email_message:' + letter]
    let page: Record<string, unknown> = { result: { records: files, provenance: { source_refs: refs }, read_adapter_meta: { query_shape: 'document.enumeration', source_refs: refs, limitations: [] } } }
    const recheck = () => check([{ ...operation('workspace_read', []), evidence: () => directReadEvidence(JSON.stringify(page))! }])
    let rounds = 0
    for (;;) try { await recheck(); break } catch (error) { rounds++; page = withoutRefusedEntries(error, page) }
    if (outcome === 'reads') {
      expect(rounds).toBe(0)
      expect((page.result as { records: unknown[] }).records).toEqual(files)
      return
    }
    expect(rounds).toBe(1)
    expect((page.result as { records: unknown[] }).records).toEqual([files[0]])
    expect(JSON.stringify(page)).not.toMatch(new RegExp([letter, second, 'archive'].join('|')))
    expect(JSON.stringify(page)).toContain('1 entry of this page left out')
  })

  describe('a record that the turn itself removed after reading it', () => {
    type Step = { tool: string; receipt: unknown; status?: string; result?: string; runId?: string }
    const quiet = async (work: () => Promise<unknown>) => {
      await exec(sql`SET session_replication_role=replica`)
      try { await work() } finally { await exec(sql`SET session_replication_role=origin`) }
    }
    const steps: string[] = []
    // The step spans the last ten seconds. Its receipt has the shape the tools store.
    const step = ({ tool, receipt, status = 'completed', result = 'success', runId = run }: Step) => {
      const id = ids(); steps.push(id)
      return exec(sql`INSERT INTO agent_session_step(id,session_id,run_id,tenant_id,step_index,tool_call_id,tool_key,handler_kind,normalized_input_json,result_json,status,result_status,started_at,completed_at)
        VALUES (${id}::uuid,${session}::uuid,${runId}::uuid,${tenantId}::uuid,${50 + steps.length},${id},${tool},'core_engine',${JSON.stringify({ task_id: 'Task 1' })}::jsonb,
          ${JSON.stringify({ tool_result: typeof receipt === 'string' ? receipt : JSON.stringify(receipt) })}::jsonb,${status},${result},now()-interval '10 seconds',now())`)
    }
    const newTask = async () => {
      const id = ids()
      await exec(sql`INSERT INTO task(id,tenant_id,hat_id,title) VALUES (${id}::uuid,${tenantId}::uuid,${hat}::uuid,'Own change')`)
      return id
    }
    const newContact = async () => {
      const id = ids()
      await exec(sql`INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES (${id}::uuid,${tenantId}::uuid,'Own','Change')`)
      return id
    }
    const removed = async (table: 'task' | 'contact', id: string, ago = '5 seconds', by = owner) => {
      const at = sql`date_trunc('milliseconds', now()-${ago}::interval)`
      const { rows: [row] } = await exec(table === 'task' ? sql`UPDATE task SET deleted_at=${at} WHERE id=${id}::uuid RETURNING deleted_at`
        : sql`UPDATE contact SET deleted_at=${at}, deleted_by=${by}::uuid, purge_at=${at}+interval '720 hours' WHERE id=${id}::uuid RETURNING deleted_at`)
      return (row as { deleted_at: Date }).deleted_at.toISOString()
    }
    const merged = async (id: string, target: string, operation: string) => { await exec(sql`INSERT INTO contact_merge_redirect(tenant_id,source_id,target_id,operation_id,source_version,target_version)
      VALUES (${tenantId}::uuid,${id}::uuid,${target}::uuid,${operation}::uuid,1,1)`); return operation }
    const deletedTask = (id: string): Step => ({ tool: 'task_delete', receipt: { status: 'deleted', task_id: id, record_ref: 'task:' + id } })
    const reads = (...refs: string[]) => check([operation('workspace_read', refs)])
    const result = (...refs: string[]) => reads(...refs).then(changes => [...changes.values()].map(entry => 'own' in entry ? entry.own : entry.id), (error: Error) => error.message)
    afterEach(() => quiet(() => exec(sql`DELETE FROM agent_session_step WHERE id=ANY(${steps}::uuid[])`)))

    // How each removal is stored, the receipt that proves it, and receipts that only look like it.
    it.each([
      ['a deleted task', 'task', newTask, (id: string) => removed('task', id), (id: string) => deletedTask(id),
        (id: string): Step[] => [deletedTask(ids()), { tool: 'task_delete', receipt: { status: 'unknown', task_id: id } }, { tool: 'task_update', receipt: { status: 'deleted', task_id: id } }]],
      ['a contact in the trash', 'contact', newContact, (id: string) => removed('contact', id),
        (id: string, at: string): Step => ({ tool: 'crm_contact_trash', receipt: { status: 'trashed', contact_id: id, deleted_at: at } }),
        // Somebody else trashed it in the same second.
        (id: string, at: string): Step[] => [{ tool: 'crm_contact_trash', receipt: { status: 'trashed', contact_id: id, deleted_at: new Date(Date.parse(at) + 1).toISOString() } },
          { tool: 'crm_contact_trash', receipt: { status: 'trashed', contact_id: ids(), deleted_at: at } }]],
      ['a merged contact', 'contact', newContact, async (id: string) => merged(id, await newContact(), ids()),
        (_: string, operation: string): Step => ({ tool: 'crm_contact_merge', receipt: { state: 'completed', operation_id: operation, groups: [] } }),
        // Somebody else merged it while the own merge moved other contacts, or the turn only looked at a preview.
        (id: string): Step[] => [{ tool: 'crm_contact_merge', receipt: { state: 'completed', operation_id: ids(), groups: [] } },
          { tool: 'crm_contact_merge', receipt: { status: 'preview', source_contact_ids: [id] } }]],
    ] as const)('does not end the turn for %s, and takes no other removal for its own', async (_, type, create, remove, own, lookalikes) => {
      let id = '', mark = ''
      await quiet(async () => { id = await create() })
      const ref = `${type}:${id}`
      expect(await result(ref, `task:${task}`)).toEqual([])
      await quiet(async () => { mark = await remove(id); await step(own(id, mark)) })
      expect(await result(ref, `task:${task}`)).toEqual([ref])
      const real = own(id, mark)
      for (const foreign of [{ ...real, status: 'failed', result: 'error' }, { ...real, status: 'running', result: 'running' },
        { ...real, runId: ids() }, { ...real, receipt: 'cut off {' }, ...lookalikes(id, mark)]) {
        await quiet(async () => { await exec(sql`DELETE FROM agent_session_step WHERE id=ANY(${steps}::uuid[])`); await step(foreign) })
        expect([foreign, await result(ref, `task:${task}`)]).toEqual([foreign, refused])
      }
    })

    it('ends only an exact same-turn Google cancellation and keeps every other source gate', async () => {
      const [calendarAccount, container, target, external, providerId, stepId, action] = Array.from({ length: 7 }, ids)
      const ref = 'calendar_event:' + target
      const execution = { status: 'executed', mutation_count: 1 }
      const projection_sync = { success: true, synced_count: 1, errors: [] }
      const event = { provider: 'google', provider_event_id: providerId, status: 'cancelled' }
      const receipt = { action_log_id: action, status: 'success', provider_write_succeeded: true, execution, projection_sync, event }
      const journal = { status: 'success', execution, data: [{ type: 'calendar.event.cancel.result', ...event, projection_sync }] }
      const key = calendarWriteIdempotencyKey({ userId: owner, runtime: { sessionId: session!, runId: run!, stepId } }, 'calendar_event_cancel')
      steps.push(stepId!)
      await quiet(async () => {
        await exec(sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status,enabled_products,scope_type)
          VALUES (${calendarAccount},${tenantId},${owner},'Test','google',${calendarAccount},'active','{"calendar":true}','user')`)
        await exec(sql`INSERT INTO external_container(id,tenant_id,user_id,source_provider,source_account_id,product,container_type,source_container_id,name)
          VALUES (${container},${tenantId},${owner},'google',${calendarAccount},'calendar','calendar',${container},'Test')`)
        for (const local of [target, external]) {
          await exec(sql`INSERT INTO calendar_event(id,tenant_id,user_id,source_provider,source_account_id,calendar_container_id,source_object_id,
            start_time,end_time,deleted_at,updated_at,sync_state)
            VALUES (${local},${tenantId},${owner},'google',${calendarAccount},${container},${local === target ? providerId : ids()},
              now(),now()+interval '1 hour',now(),now(),'tombstoned')`)
        }
        await exec(sql`INSERT INTO action_log(id,tenant_id,hat_id,trace_id,source,actor_type,actor_id,idempotency_key,
          intent_json,result_json,status,created_at,updated_at) VALUES (${action},${tenantId},${hat},${ids()},'chat','user',${owner},${key},
          ${JSON.stringify({ intent: 'calendar.event.cancel', payload: { event_id: target } })}::jsonb,
          ${JSON.stringify(journal)}::jsonb,'success',now()-interval '10 seconds',now())`)
        await exec(sql`INSERT INTO agent_session_step(id,session_id,run_id,tenant_id,step_index,tool_call_id,tool_key,handler_kind,
          normalized_input_json,result_json,status,result_status,started_at,completed_at)
          VALUES (${stepId},${session},${run},${tenantId},${50 + steps.length},${stepId},'calendar_event_cancel','core_engine',
          ${JSON.stringify({ event_ref: ref })}::jsonb,${JSON.stringify({ tool_result: JSON.stringify(receipt) })}::jsonb,
          'completed','success',now()-interval '15 seconds',now())`)
      })
      expect(await result(ref)).toEqual([ref])
      expect(await result(ref, 'calendar_event:' + external)).toBe(refused)
      expect(await result(ref, 'task:' + foreignTask)).toBe(refused)
      await blocked('calendar_event', target!, 'no_ai_usage')(true)
      expect(await result(ref)).toBe(refused)
      await blocked('calendar_event', target!, 'no_ai_usage')(false)
      await exec(sql`UPDATE external_container SET owner_settings='{"enabled":false}' WHERE id=${container}`)
      expect(await result(ref)).toBe(refused)
      await exec(sql`UPDATE external_container SET owner_settings='{}' WHERE id=${container}`)
      await exec(sql`UPDATE integration_account SET enabled_products='{"calendar":false}' WHERE id=${calendarAccount}`)
      expect(await result(ref)).toBe(refused)
      await exec(sql`UPDATE integration_account SET enabled_products='{"calendar":true}' WHERE id=${calendarAccount}`)
      expect(await result(ref)).toEqual([ref])
      await exec(sql`UPDATE action_log SET idempotency_key=${ids()} WHERE id=${action}`)
      expect(await result(ref)).toBe(refused)
    })

    // Seen live: created in one turn, then read, moved and deleted in the next. The answer has to arrive.
    it('goes on after it read a task directly and in a program, moved it and deleted it', async () => {
      let id = ''
      await quiet(async () => { id = await newTask() })
      const ref = `task:${id}`, both = () => check([operation('workspace_read', [ref]), operation('code.run', [ref, `task:${task}`])])
      expect((await both()).size).toBe(0)
      await quiet(async () => {
        await exec(sql`UPDATE task SET status='in_progress', title='Renamed', updated_at=now() WHERE id=${id}::uuid`)
        await step({ tool: 'task_status_move', receipt: { status: 'success', record_ref: ref } })
      })
      expect((await both()).size).toBe(0)
      await quiet(async () => {
        await removed('task', id)
        await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,deleted_at) VALUES (${tenantId}::uuid,'task',${id}::uuid,'t',now()-interval '5 seconds')
          ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET deleted_at=EXCLUDED.deleted_at`)
        await step(deletedTask(id))
      })
      expect([...(await both()).values()]).toEqual([{ id: ref, own: ref }])
    })

    it.each([
      ['contact', newContact, (id: string) => sql`UPDATE contact SET last_name='Renamed', updated_at=now() WHERE id=${id}::uuid`],
      ['note', async () => { const id = ids(); await exec(sql`INSERT INTO notes(id,tenant_id,owner_id,title) VALUES (${id}::uuid,${tenantId}::uuid,${owner}::uuid,'Own note')`); return id },
        (id: string) => sql`UPDATE notes SET title='Renamed', updated_at=now() WHERE id=${id}::uuid`],
    ] as const)('goes on after it changed a %s it had read', async (type, create, change) => {
      let id = ''
      await quiet(async () => { id = await create() })
      expect(await result(`${type}:${id}`)).toEqual([])
      await quiet(() => exec(change(id)))
      expect(await result(`${type}:${id}`)).toEqual([])
    })

    it('takes no contact for its own that another member trashed, whatever the receipt says', async () => {
      let id = ''
      await quiet(async () => {
        id = await newContact()
        const at = await removed('contact', id, '5 seconds', stranger)
        await step({ tool: 'crm_contact_trash', receipt: { status: 'trashed', contact_id: id, deleted_at: at } })
      })
      expect(await result(`contact:${id}`)).toBe(refused)
    })

    it('refuses when someone else acts as well, on the same record or on another one', async () => {
      let mine = '', other = ''
      await quiet(async () => {
        mine = await newTask(); other = await newTask()
        await removed('task', mine); await step(deletedTask(mine))
      })
      expect(await result(`task:${mine}`, `task:${other}`)).toEqual([`task:${mine}`])
      // Another record of the same turn was deleted from outside.
      await quiet(() => removed('task', other))
      expect(await result(`task:${mine}`, `task:${other}`)).toBe(refused)
      await quiet(() => exec(sql`UPDATE task SET deleted_at=NULL WHERE id=${other}::uuid`))
      // The removal that stands now is not the one of the step: restored and deleted again by someone else.
      await quiet(() => removed('task', mine, '-1 minute'))
      expect(await result(`task:${mine}`, `task:${other}`)).toBe(refused)
      await quiet(() => removed('task', mine))
      // Blocked for AI beside the own deletion.
      const block = blocked('task', mine, 'no_ai_usage')
      await quiet(() => block(true))
      expect(await result(`task:${mine}`, `task:${other}`)).toBe(refused)
      await quiet(() => block(false))
      expect(await result(`task:${mine}`, `task:${other}`)).toEqual([`task:${mine}`])
      // Lost membership is no change of the turn.
      await quiet(() => exec(sql`UPDATE chat_turn SET cancel_requested_at=now() WHERE id=${turn}::uuid`))
      expect(await result(`task:${mine}`)).toBe('SDK_CHAT_RUN_UNAVAILABLE')
      await quiet(() => exec(sql`UPDATE chat_turn SET cancel_requested_at=NULL WHERE id=${turn}::uuid`))
    })
  })

  // The recovery writer of a stopped turn reads stored results after the turn ended.
  describe('stored steps of a stopped turn', () => {
    const clock = (seconds: number) => new Date(Date.UTC(2026, 11, 25, 2, 0, seconds))
    const program = ids()
    const step = (id: string, tool: string, started: number, completed: number, input: unknown, result: unknown) => ({
      id, tool_call_id: `call-${id}`, session_id: session, run_id: run, step_index: started, tool_key: tool, status: 'completed',
      result_status: 'success', started_at: clock(started), completed_at: clock(completed), input_json: input,
      normalized_input_json: input, result_json: { tool_result: JSON.stringify(result) } })
    const page = (ref: string, title: string) => ({ result: { records: [{ ref, title }], provenance: { source_refs: [ref] } } })
    const stored = () => [
      step('task', 'workspace_read', 0, 4, { question: 'tasks' }, page(`task:${task}`, 'TASK BODY')),
      // Same round as the task: the model asked for both before it saw either.
      step('mail', 'workspace_read', 0, 6, { question: 'mail' }, page(`email_message:${mail}`, 'MAIL BODY')),
      step(program, 'code.run', 0, 6, { source: 'program' }, { text: 'PROGRAM BODY' }),
      step('later', 'workspace_read', 8, 9, { question: 'more about TASK BODY' }, page(`chat_message:${earlier}`, 'CHAT BODY')),
      step('write', 'task_create', 10, 11, { title: 'from TASK BODY' }, { created: 'from TASK BODY' }),
    ]
    const scope = { tenantId, userId: owner!, threadId: thread!, runId: run! }
    // The turn's own worker, and the one that cleans up after a restart and carries no user.
    const contexts = { requester: { tenantId, userId: owner!, tenantRole: 'user', isPlatformAdmin: false },
      recovery: { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false } } as const
    let context: typeof contexts[keyof typeof contexts] = contexts.requester
    const inContext = <T>(work: () => Promise<T>) => runWithDatabaseTenantContext(context, work)
    const admit = (over: Partial<typeof scope> | { userId: null } = {}) =>
      inContext(() => admitStoppedChatSteps(getDatabase(), { ...scope, ...over }, stored()))
    afterEach(() => { context = contexts.requester })
    beforeAll(async () => {
      await exec(sql`SET session_replication_role=replica`)
      await exec(sql`INSERT INTO agent_session_step(id,session_id,run_id,tenant_id,step_index,tool_call_id,tool_key,handler_kind)
        VALUES (${program}::uuid,${session}::uuid,${run}::uuid,${tenantId}::uuid,3,'program','code.run','runtime')`)
      await exec(sql`INSERT INTO agent_session_context_block(id,session_id,tenant_id,block_type,generation,content,metadata) VALUES (${program}::uuid,${session}::uuid,
        ${tenantId}::uuid,'chat_program_memory_evidence',0,'evidence',${JSON.stringify({ sessionId: session, turnId: turn, sourceMessageId: message, reads: [], result: null,
          sources: { sourceRefs: [`chat_message:${earlier}`], noteBodies: [], wikiReads: [], dealReceipts: [] } })}::jsonb)`)
      await exec(sql`SET session_replication_role=origin`)
    })

    it.each(['requester', 'recovery'] as const)('hands every step over unchanged while all sources are readable, in the context of the %s', async name => {
      context = contexts[name]
      const admitted = await admit()
      expect(admitted.withheld).toBe(0)
      expect(admitted.steps).toEqual(stored())
      expect(await inContext(() => admitted.current(getDatabase()))).toBe(true)
    })

    it.each([
      ['a blocked task', () => blocked('task', task!, 'no_ai_usage'), ['TASK BODY', 'CHAT BODY'], ['MAIL BODY', 'PROGRAM BODY']],
      ['a deleted task', () => set(on => sql`UPDATE task SET deleted_at=${on ? sql`now()` : sql`NULL`} WHERE id=${task}::uuid`), ['TASK BODY', 'CHAT BODY'], ['MAIL BODY', 'PROGRAM BODY']],
      ['a deleted mail', () => set(on => sql`UPDATE email_message SET deleted_at=${on ? sql`now()` : sql`NULL`} WHERE id=${mail}::uuid`), ['MAIL BODY', 'CHAT BODY'], ['PROGRAM BODY']],
      ['a source of a program', () => blocked('chat_message', earlier!, 'no_ai_usage'), ['PROGRAM BODY', 'CHAT BODY'], ['MAIL BODY']],
    ].flatMap(([label, ...rest]) => [['requester', label, ...rest], ['recovery', label, ...rest]] as const) as [keyof typeof contexts, string, () => (on: boolean) => Promise<unknown>, string[], string[]][])(
      'in the context of the %s withholds %s and everything the model did after reading it', async (name, _, change, gone, kept) => {
      context = contexts[name]
      const before = await admit(), withdraw = change()
      await exec(sql`SET session_replication_role=replica`)
      await withdraw(true)
      try {
        const { steps, withheld } = await admit(), text = JSON.stringify(steps)
        for (const body of gone) expect(text).not.toContain(body)
        for (const body of kept) expect(text).toContain(body)
        // The write is still known to have happened, without the words the model gave it.
        expect(steps.at(-1)).toMatchObject({ tool_key: 'task_create', status: 'completed', result_status: 'success',
          input_json: null, result_json: { tool_result: WITHHELD_WRITE } })
        expect(withheld).toBeGreaterThanOrEqual(3)
        // Text written before the withdrawal may not be stored after it.
        expect(await inContext(() => before.current(getDatabase()))).toBe(false)
      } finally {
        await withdraw(false)
        await exec(sql`SET session_replication_role=origin`)
      }
      expect((await admit()).withheld).toBe(0)
    })

    it('admits nothing for another member, without a member, or without stored program evidence', async () => {
      for (const userId of [stranger!, null]) {
        const text = JSON.stringify((await admit({ userId } as never)).steps)
        for (const body of ['MAIL BODY', 'PROGRAM BODY', 'CHAT BODY']) expect([userId, text.includes(body)]).toEqual([userId, false])
      }
      const text = JSON.stringify((await admit({ runId: ids() })).steps)
      expect(text).not.toContain('PROGRAM BODY')
    })
  })
})
