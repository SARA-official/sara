import { randomBytes, randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import {
  createTenantContextTestDb,
  createTestDb,
  ensureTenant,
} from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { getAtomicContextProfileContract } from '../atomic-units/AtomicContextProfileContract'
import { GovernedChatAtomicUnitMaterializer } from '../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
import {
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from './ChatAtomicUnitMaterializationContract'
import {
  createChatAtomicUnitSourceRegistrationService,
  KyselyChatAtomicUnitCanonicalSourceReader,
} from './ChatAtomicUnitSourceRegistrationService'

const RUNNING_AT = new Date('2026-12-17T09:00:00.000Z')

interface Fixture {
  tenantId: string
  userId: string
  agentId: string
  threadId: string
  sessionId: string
  runId: string
  turnId: string
  userMessageId: string
  assistantMessageId: string
}

async function seedRunningTurn(
  db: Kysely<Database>,
  status: 'running' | 'completed' = 'running'
): Promise<Fixture> {
  const tenantId = randomUUID()
  await ensureTenant(db, tenantId)
  const user = await sql<{ id: string }>`SELECT id FROM auth.users ORDER BY id LIMIT 1`
    .execute(db)
    .then((result) => result.rows[0])
  if (!user) throw new Error('Isolated baseline auth user is required')
  const fixture: Fixture = {
    tenantId,
    userId: user.id,
    agentId: randomUUID(),
    threadId: randomUUID(),
    sessionId: randomUUID(),
    runId: randomUUID(),
    turnId: randomUUID(),
    userMessageId: randomUUID(),
    assistantMessageId: randomUUID(),
  }
  const f = fixture
  await sql`INSERT INTO public.agent (id,tenant_id,name,role,agent_key,display_name)
    VALUES (${f.agentId}::uuid,${f.tenantId}::uuid,'source-mark','communicator',
            ${`source-mark-${f.agentId}`},'Source mark')`.execute(db)
  await sql`INSERT INTO public.chat_threads (id,tenant_id,owner_user_id,title)
    VALUES (${f.threadId}::uuid,${f.tenantId}::uuid,${f.userId}::uuid,'Running source mark')`
    .execute(db)
  await sql`INSERT INTO public.chat_messages (id,thread_id,role,content,created_at)
    VALUES (${f.userMessageId}::uuid,${f.threadId}::uuid,'user','I will ship the feature.',
            ${new Date(RUNNING_AT.getTime() - 1_000)})`.execute(db)
  await sql`INSERT INTO public.chat_messages (id,thread_id,role,content,created_at)
    VALUES (${f.assistantMessageId}::uuid,${f.threadId}::uuid,'assistant','Recorded.',
            ${new Date(RUNNING_AT.getTime() + 1_000)})`.execute(db)
  await sql`INSERT INTO public.agent_session
    (id,tenant_id,session_type,source_entity_type,source_entity_id,agent_id)
    VALUES (${f.sessionId}::uuid,${f.tenantId}::uuid,'chat','chat_thread',
            ${f.threadId}::uuid,${f.agentId}::uuid)`.execute(db)
  await sql`INSERT INTO public.agent_session_run
    (id,session_id,tenant_id,run_type,chat_turn_id,finished_at)
    VALUES (${f.runId}::uuid,${f.sessionId}::uuid,${f.tenantId}::uuid,'chat',
            ${f.turnId}::uuid,${status === 'running' ? null : RUNNING_AT})`.execute(db)
  await sql`INSERT INTO public.chat_turn
    (id,tenant_id,thread_id,user_message_id,requested_by_user_id,agent_id,agent_session_id,
     status,terminal_reason,completed_at,active_run_id)
    VALUES (${f.turnId}::uuid,${f.tenantId}::uuid,${f.threadId}::uuid,${f.userMessageId}::uuid,
            ${f.userId}::uuid,${f.agentId}::uuid,${f.sessionId}::uuid,
            ${status},${status === 'running' ? null : 'assistant_reply_persisted'},
            ${status === 'running' ? null : RUNNING_AT},${f.runId}::uuid)`.execute(db)
  if (status !== 'running')
    await sql`UPDATE public.chat_turn SET final_message_id = ${f.assistantMessageId}::uuid
      WHERE id = ${f.turnId}::uuid`.execute(db)
  await sql`INSERT INTO public.user_roles (tenant_id,user_id,role)
    VALUES (${f.tenantId}::uuid,${f.userId}::uuid,'user')`.execute(db)
  return fixture
}

function runningInput(fixture: Fixture) {
  return {
    tenantId: fixture.tenantId,
    threadId: fixture.threadId,
    turnId: fixture.turnId,
    runId: fixture.runId,
    userMessageId: fixture.userMessageId,
    requestedByUserId: fixture.userId,
  }
}

async function messageRefCreated(db: Kysely<Database>, fixture: Fixture, messageId: string) {
  const row = await db
    .selectFrom('object_ref')
    .select('id')
    .where('tenant_id', '=', fixture.tenantId)
    .where('object_type', '=', 'chat_message')
    .where('object_id', '=', messageId)
    .executeTakeFirst()
  return Boolean(row)
}

describe.sequential('running explicit user source mark', () => {
  let admin: Kysely<Database>
  let fixture: Fixture

  beforeEach(async () => {
    admin = createTestDb()
    fixture = await seedRunningTurn(admin)
  })

  afterEach(async () => {
    await admin.destroy()
  })

  it('keeps a superseded owner message and names the mark', async () => {
    await sql`UPDATE public.chat_messages
      SET superseded_by_message_id = ${fixture.assistantMessageId}::uuid
      WHERE id = ${fixture.userMessageId}::uuid`.execute(admin)
    const reader = new KyselyChatAtomicUnitCanonicalSourceReader(admin)
    const read = await reader.readRunningExplicitUserMessage(runningInput(fixture))
    expect(read.ok).toBe(false)
    if (read.ok) throw new Error('expected a soft fence')
    expect(read.reason).toBe('message_superseded')
    expect(read.sources?.map((item) => `${item.objectType}:${item.objectId}`)).toEqual([
      `chat_thread:${fixture.threadId}`,
      `chat_run:${fixture.runId}`,
      `chat_turn:${fixture.turnId}`,
      `chat_message:${fixture.userMessageId}`,
    ])
    const registration = await createChatAtomicUnitSourceRegistrationService(admin)
      .registerRunningExplicitUserMessage({ ...runningInput(fixture), allowSoftSourceWrite: true })
    expect(registration).toMatchObject({ ok: false, reason: 'message_superseded' })
    expect(await messageRefCreated(admin, fixture, fixture.userMessageId)).toBe(true)
  })

  it('keeps the readable owner message after the turn closed', async () => {
    admin = createTestDb()
    fixture = await seedRunningTurn(admin, 'completed')
    const reader = new KyselyChatAtomicUnitCanonicalSourceReader(admin)
    const read = await reader.readRunningExplicitUserMessage(runningInput(fixture))
    expect(read.ok).toBe(false)
    if (read.ok) throw new Error('expected a soft fence')
    expect(read.reason).toBe('turn_not_running')
    expect(read.sources?.some((item) => item.objectId === fixture.userMessageId)).toBe(true)
    const registration = await createChatAtomicUnitSourceRegistrationService(admin)
      .registerRunningExplicitUserMessage({ ...runningInput(fixture), allowSoftSourceWrite: true })
    expect(registration).toMatchObject({ ok: false, reason: 'turn_not_running' })
    expect(await messageRefCreated(admin, fixture, fixture.userMessageId)).toBe(true)
  })

  it('refuses a viewer without writing the source', async () => {
    await sql`UPDATE public.user_roles SET role = 'viewer'
      WHERE tenant_id = ${fixture.tenantId}::uuid AND user_id = ${fixture.userId}::uuid`.execute(admin)
    const reader = new KyselyChatAtomicUnitCanonicalSourceReader(admin)
    const read = await reader.readRunningExplicitUserMessage(runningInput(fixture))
    expect(read).toMatchObject({ ok: false, reason: 'role_mismatch' })
    const registration = await createChatAtomicUnitSourceRegistrationService(admin)
      .registerRunningExplicitUserMessage({ ...runningInput(fixture), allowSoftSourceWrite: true })
    expect(registration).toMatchObject({ ok: false, reason: 'role_mismatch' })
    expect(await messageRefCreated(admin, fixture, fixture.userMessageId)).toBe(false)
  })

  it('refuses a message under NoAI without writing the source', async () => {
    await sql`UPDATE public.chat_messages SET ai_context_enabled = false
      WHERE id = ${fixture.userMessageId}::uuid`.execute(admin)
    const reader = new KyselyChatAtomicUnitCanonicalSourceReader(admin)
    const read = await reader.readRunningExplicitUserMessage(runningInput(fixture))
    expect(read).toMatchObject({ ok: false, reason: 'no_ai' })
    const registration = await createChatAtomicUnitSourceRegistrationService(admin)
      .registerRunningExplicitUserMessage({ ...runningInput(fixture), allowSoftSourceWrite: true })
    expect(registration).toMatchObject({ ok: false, reason: 'no_ai' })
    expect(await messageRefCreated(admin, fixture, fixture.userMessageId)).toBe(false)
  })
})

describe.sequential('explicit statement under a soft source fence', () => {
  let admin: Kysely<Database>
  let db: Kysely<Database>
  let fixture: Fixture
  let priorKey: string | undefined

  beforeEach(async () => {
    priorKey = process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
    process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = randomBytes(32).toString('base64url')
    admin = createTestDb()
    fixture = await seedRunningTurn(admin, 'completed')
    db = createTenantContextTestDb()
    const evidence = JSON.stringify({
      schema: 'sara.toolbroker.rollout-decision-evidence.v1',
      transition: {
        operator_activation_opt_in: true,
        operator_activation_allowed: true,
        operator_activation_scorecard_required: false,
        target_scorecard_required: false,
        legal_transition: true,
        operator_activation_target_stage: 'default',
      },
    })
    await sql`INSERT INTO public.tool_broker_capability_rollout_decision
      (tenant_id,capability_id,capability_version,idempotency_key,to_stage,decision,reason,
       evidence_json,decision_hash)
      VALUES (${fixture.tenantId}::uuid,${CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID},
              ${CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION},${randomUUID()},'default',
              'applied','Soft source fence fixture',${evidence}::jsonb,${'d'.repeat(64)})`
      .execute(admin)
    await sql`INSERT INTO public.user_roles (tenant_id,user_id,role)
      VALUES (${fixture.tenantId}::uuid,${fixture.userId}::uuid,'admin')`.execute(admin)
    for (const profile of ['current', 'timeline'] as const) {
      await sql`INSERT INTO tool_broker_capability_rollout_decision
        (tenant_id,capability_id,capability_version,idempotency_key,to_stage,decision,reason,
         evidence_json,decision_hash)
        SELECT tenant_id,${getAtomicContextProfileContract(profile).rolloutCapabilityId},'1.0.0',
          ${randomUUID()},'default','applied','Soft source fence fixture',evidence_json,
          ${'c'.repeat(64)}
        FROM tool_broker_capability_rollout_decision
        WHERE tenant_id = ${fixture.tenantId}::uuid
          AND capability_id = ${CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID} LIMIT 1`
        .execute(admin)
    }
  })

  afterEach(async () => {
    await db.destroy()
    await admin.destroy()
    process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = priorKey
  })

  it('stores the statement with source_fence_note instead of dropping the owner quote', async () => {
    const text = 'Die Testfirma hat 25 Mitarbeiter.'
    await sql`UPDATE public.chat_messages SET content = ${text}
      WHERE id = ${fixture.userMessageId}::uuid`.execute(admin)
    await runWithDatabaseTenantContext({ tenantId: fixture.tenantId, userId: fixture.userId }, async () => {
      const result = await new GovernedChatAtomicUnitMaterializer(db).materializeExplicitStatement({
        tenantId: fixture.tenantId,
        requestedByUserId: fixture.userId,
        threadId: fixture.threadId,
        turnId: fixture.turnId,
        runId: fixture.runId,
        userMessageId: fixture.userMessageId,
        proposal: {
          assertionId: 'soft-fence',
          category: 'source_fact',
          labelKey: 'chat.source_fact',
          summary: text,
          sourceQuote: text,
          sourceStart: 0,
          sourceEnd: text.length,
        },
        classifier: { provider: 'fixture', model: 'fixture', promptVersion: 's17' },
      })
      expect(result).toMatchObject({ status: 'activated', source_fence_note: 'turn_not_running' })
    })
  })
})
