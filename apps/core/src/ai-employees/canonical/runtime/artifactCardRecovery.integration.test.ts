/** PPW103 T04: real creation, failed card INSERT, automatic recovery, and a fresh ChatService read. */
import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { closeDatabase, type Database } from '../../../config/database'
import { CanonicalArtifactService } from '../../../artifacts/service'
import type { ArtifactDatabase, ArtifactReceipt } from '../../../artifacts/types'
import { ChatService } from '../../../services/ChatService'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import {
  createTenantContextTestDb,
  createTestDb,
  ensureTenant,
  requireDraftMigrationTestDatabaseUrl,
} from '../../../tests/heartbeat/test-fixtures'
import { artifactCreateSchema } from '../tools/schemas'
import {
  canonicalArtifactCreateOperationKey,
  executeCanonicalAgentArtifactCreateTool,
} from '../tools/executor/artifactCreate'
import { beginStepRecord, recoverInterruptedAgentRunSteps, settleStepRecord } from './stepRecovery'

let admin: Kysely<Database>
let db: Kysely<Database>
let activation: string | undefined
const fixtures: Array<{ tenantId: string; owner: string }> = []

beforeAll(async () => {
  requireDraftMigrationTestDatabaseUrl() // Existing disposable-target guard; no DDL is applied.
  activation = process.env.AGENT_RUNTIME_DURABILITY_ENABLED
  process.env.AGENT_RUNTIME_DURABILITY_ENABLED = '1'
  admin = createTestDb()
  db = createTenantContextTestDb()
  const role = await sql<{ role: string }>`SELECT current_user AS role`.execute(db)
  expect(role.rows[0]!.role).toBe('sara_app')
})

afterAll(async () => {
  for (const { tenantId, owner } of fixtures) {
    await admin.transaction().execute(async (trx) => {
      // Fixture-local FK cycles only; no shared database or schema mutation.
      await sql`SET LOCAL session_replication_role = replica`.execute(trx)
      await sql`DELETE FROM chat_messages WHERE thread_id IN (SELECT id FROM chat_threads WHERE tenant_id = ${tenantId})`.execute(
        trx
      )
      for (const table of [
        'chat_turn',
        'chat_threads',
        'artifact_render_operation',
        'artifact_output',
        'artifact_relation',
        'artifact_revision',
        'artifact_instance',
        'agent_session_step',
        'agent_session_run',
        'agent_session',
        'agent',
        'hats',
        'user_roles',
        'user_profiles',
        'tenant',
      ]) {
        const column = table === 'tenant' ? 'id' : 'tenant_id'
        await sql`DELETE FROM ${sql.table(table)} WHERE ${sql.ref(column)} = ${tenantId}`.execute(
          trx
        )
      }
      await sql`DELETE FROM auth.users WHERE id = ${owner}`.execute(trx)
    })
  }
  await db.destroy()
  await admin.destroy()
  await closeDatabase()
  if (activation === undefined) delete process.env.AGENT_RUNTIME_DURABILITY_ENABLED
  else process.env.AGENT_RUNTIME_DURABILITY_ENABLED = activation
})

async function fixture() {
  const tenantId = randomUUID(),
    owner = randomUUID(),
    agentId = randomUUID(),
    hatId = randomUUID()
  const sessionId = randomUUID(),
    runId = randomUUID(),
    threadId = randomUUID(),
    turnId = randomUUID(),
    userMessageId = randomUUID()
  fixtures.push({ tenantId, owner })
  await ensureTenant(admin, tenantId)
  const email = `ppw103-${owner}@test.example.com`
  await sql`INSERT INTO auth.users (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES (${owner}, 'authenticated', 'authenticated', ${email}, 'x', '{}'::jsonb, '{}'::jsonb, now(), now())`.execute(
    admin
  )
  await sql`INSERT INTO user_profiles (id, user_id, email, full_name, tenant_id, role)
    VALUES (${owner}, ${owner}, ${email}, 'PPW103 Owner', ${tenantId}, 'admin')`.execute(admin)
  await sql`INSERT INTO user_roles (user_id, tenant_id, role) VALUES (${owner}, ${tenantId}, 'admin')`.execute(
    admin
  )
  await sql`INSERT INTO hats (id, tenant_id, name, links, icon, color, sort_order, is_default, is_system)
    VALUES (${hatId}, ${tenantId}, 'PPW103', '{}'::jsonb, 'test', '#005f5b', 1, false, false)`.execute(
    admin
  )
  await sql`INSERT INTO agent (id, tenant_id, name, agent_key, display_name, role, capabilities, active_projects, status, created_by, hat_id)
    VALUES (${agentId}, ${tenantId}, 'PPW103', ${`ppw103-${agentId}`}, 'PPW103', 'communicator', '{}', '{}', 'active', 'system', ${hatId})`.execute(
    admin
  )
  await sql`INSERT INTO chat_threads (id, tenant_id, owner_user_id, visibility) VALUES (${threadId}, ${tenantId}, ${owner}, 'private')`.execute(
    admin
  )
  await sql`INSERT INTO chat_messages (id, thread_id, role, content) VALUES (${userMessageId}, ${threadId}, 'user', 'Create a chart')`.execute(
    admin
  )
  await sql`INSERT INTO agent_session (id, tenant_id, session_type, source_entity_type, source_entity_id, agent_id, agent_loop_version, status, lock_status, session_version, active_run_id)
    VALUES (${sessionId}, ${tenantId}, 'chat_thread', 'chat_thread', ${threadId}, ${agentId}, 'canonical', 'active', 'processing', 1, NULL)`.execute(
    admin
  )
  await sql`INSERT INTO agent_session_run (id, session_id, tenant_id, run_type, execution_mode, agent_loop_version, lease_owner, lease_generation, lease_expires_at)
    VALUES (${runId}, ${sessionId}, ${tenantId}, 'scheduled_recheck', 'live', 'canonical', 'ppw103-original', 1, now() + interval '5 minutes')`.execute(
    admin
  )
  await admin
    .updateTable('agent_session')
    .set({ active_run_id: runId })
    .where('id', '=', sessionId)
    .execute()
  await sql`INSERT INTO chat_turn (id, tenant_id, thread_id, user_message_id, requested_by_user_id, agent_id, agent_loop_version, agent_session_id, active_run_id, status)
    VALUES (${turnId}, ${tenantId}, ${threadId}, ${userMessageId}, ${owner}, ${agentId}, 'canonical', ${sessionId}, ${runId}, 'running')`.execute(
    admin
  )
  const asOwner = <T>(work: () => Promise<T>) =>
    runWithDatabaseTenantContext(
      { tenantId, userId: owner, tenantRole: 'admin', isPlatformAdmin: false },
      work
    )
  const asWorker = <T>(work: () => Promise<T>) =>
    runWithDatabaseTenantContext(
      { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
      work
    )
  const payload = {
    type: 'chart',
    title: 'Revenue',
    vega_lite_spec: {
      data: { values: [{ month: 'Jan', value: 70000 }] },
      mark: 'bar',
      encoding: { x: { field: 'month', type: 'ordinal' } },
    },
    outputs: ['svg'],
  }
  const toolCallId = 'call_original_ppw103'
  const stepId = await asOwner(() =>
    beginStepRecord(
      {
        db,
        tenantId,
        sessionId,
        runId,
        runLeaseOwner: 'ppw103-original',
        runLeaseGeneration: 1,
        stepIndex: 0,
        toolCallId,
        toolKey: 'artifact_create',
        inputJson: payload,
        normalizedInputJson: payload,
      },
      { startedAt: new Date() }
    )
  )
  // Fail the actual card SQL (invalid UUID), after the real artifact transaction has committed.
  const failingDb = new Proxy(db, {
    get(target, key) {
      if (key === 'transaction')
        return () => ({
          execute: (work: (trx: Transaction<Database>) => Promise<unknown>) =>
            target.transaction().execute((trx) =>
              work(
                new Proxy(trx, {
                  get(writer, property) {
                    if (property === 'insertInto')
                      return (table: 'chat_messages') => ({
                        values: (row: Record<string, unknown>) =>
                          writer
                            .insertInto(table)
                            .values({ ...row, id: 'technical-card-failure' } as never),
                      })
                    const value = Reflect.get(writer, property, writer)
                    return typeof value === 'function' ? value.bind(writer) : value
                  },
                })
              )
            ),
        })
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const created = vi.fn(
    () => new CanonicalArtifactService(db as unknown as Kysely<ArtifactDatabase>)
  )
  const toolResult = await asOwner(() =>
    executeCanonicalAgentArtifactCreateTool(
      {
        db: failingDb,
        parsed: { data: artifactCreateSchema.parse(payload) },
        input: {
          tenantId,
          agentId,
          userId: owner,
          toolName: 'artifact_create',
          payload,
          runtime: {
            sessionId,
            runId,
            stepId,
            toolCallId,
            chatThreadId: threadId,
            chatTurnId: turnId,
          },
        },
      },
      created
    )
  )
  const receipt = (JSON.parse(toolResult!) as { receipt: ArtifactReceipt }).receipt
  expect(receipt.warnings).toEqual(
    expect.arrayContaining([expect.objectContaining({ code: 'CARD_PERSIST_FAILED' })])
  )
  expect(receipt.operation_ref).not.toBeNull()
  await asOwner(() =>
    settleStepRecord({
      db,
      tenantId,
      runId,
      runLeaseOwner: 'ppw103-original',
      runLeaseGeneration: 1,
      stepId,
      toolKey: 'artifact_create',
      resultStatus: 'success',
      resultJson: { tool_result: toolResult, runtime_references: { original: true } },
      latencyMs: 0,
      actionLogId: null,
    })
  )
  await admin
    .updateTable('agent_session_run')
    .set({ lease_expires_at: new Date(Date.now() - 60000) })
    .where('id', '=', runId)
    .execute()
  const cardId = (() => {
    const digest = createHash('sha256')
      .update(
        `sara:artifact-revision:card-message:${canonicalArtifactCreateOperationKey({ sessionId, runId, toolCallId })}`
      )
      .digest('hex')
      .split('')
    digest[12] = '4'
    digest[16] = ((parseInt(digest[16]!, 16) & 3) | 8).toString(16)
    const hex = digest.join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  })()
  return {
    tenantId,
    owner,
    runId,
    sessionId,
    turnId,
    threadId,
    stepId,
    receipt,
    cardId,
    created,
    asOwner,
    asWorker,
  }
}

describe('PPW103 completed artifact card recovery (real Schema V1)', () => {
  it('automatically delivers the original card once, preserves output refs, and reloads through ChatService', async () => {
    const f = await fixture()
    expect(
      await f.asOwner(() => new ChatService().listMessages(f.threadId, f.tenantId, f.owner))
    ).toHaveLength(1)
    await f.asWorker(() => recoverInterruptedAgentRunSteps({ db, tenantId: f.tenantId }))
    const reload = await f.asOwner(() =>
      new ChatService().listMessages(f.threadId, f.tenantId, f.owner)
    )
    const cards = reload.filter((message) => message.semantic_type === 'artifact_revision')
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({
      id: f.cardId,
      chat_turn_id: f.turnId,
      message_params: {
        artifact_ref: f.receipt.artifact_ref,
        artifact_revision_ref: f.receipt.revision_ref,
        artifact_operation_ref: f.receipt.operation_ref,
      },
    })
    await f.asWorker(() => recoverInterruptedAgentRunSteps({ db, tenantId: f.tenantId }))
    expect(
      (
        await f.asOwner(() => new ChatService().listMessages(f.threadId, f.tenantId, f.owner))
      ).filter((message) => message.semantic_type === 'artifact_revision')
    ).toHaveLength(1)
    const step = await admin
      .selectFrom('agent_session_step')
      .selectAll()
      .where('id', '=', f.stepId)
      .executeTakeFirstOrThrow()
    expect(step).toMatchObject({ status: 'completed', attempt: 1, run_id: f.runId })
    const repaired = JSON.parse(step.result_json.tool_result as string).receipt
    expect(repaired).toMatchObject({ ...f.receipt, warnings: [] })
    expect(f.created).toHaveBeenCalledTimes(1)
    for (const table of ['artifact_instance', 'artifact_revision', 'artifact_render_operation']) {
      const result = await sql<{
        count: string
      }>`SELECT count(*) FROM ${sql.table(table)} WHERE tenant_id = ${f.tenantId}`.execute(admin)
      expect(Number(result.rows[0]!.count)).toBe(1)
    }
    await expect(
      f.asOwner(() => new ChatService().listMessages(f.threadId, randomUUID(), f.owner))
    ).rejects.toThrow('Thread not found')
    await expect(
      f.asOwner(() => new ChatService().listMessages(f.threadId, f.tenantId, randomUUID()))
    ).rejects.toThrow('Thread not found')
  })

  it.each(['finished', 'cancelled', 'superseded'] as const)(
    'does not claim or repair %s original authority',
    async (state) => {
      const f = await fixture()
      if (state === 'finished')
        await admin
          .updateTable('agent_session_run')
          .set({ finished_at: new Date() })
          .where('id', '=', f.runId)
          .execute()
      if (state === 'cancelled')
        await admin
          .updateTable('chat_turn')
          .set({ status: 'cancelled' })
          .where('id', '=', f.turnId)
          .execute()
      if (state === 'superseded')
        await admin
          .updateTable('agent_session')
          .set({ active_run_id: null })
          .where('id', '=', f.sessionId)
          .execute()
      await f.asWorker(() => recoverInterruptedAgentRunSteps({ db, tenantId: f.tenantId }))
      expect(
        await admin
          .selectFrom('chat_messages')
          .select('id')
          .where('id', '=', f.cardId)
          .executeTakeFirst()
      ).toBeUndefined()
      const run = await admin
        .selectFrom('agent_session_run')
        .select('lease_generation')
        .where('id', '=', f.runId)
        .executeTakeFirstOrThrow()
      expect(Number(run.lease_generation)).toBe(1)
      const step = await admin
        .selectFrom('agent_session_step')
        .select('result_json')
        .where('id', '=', f.stepId)
        .executeTakeFirstOrThrow()
      expect(JSON.parse(step.result_json.tool_result as string).receipt.warnings).toEqual(
        f.receipt.warnings
      )
    }
  )

  it('refuses cancellation after claim without changing the receipt or writing a late card', async () => {
    const f = await fixture()
    await expect(
      f.asWorker(() =>
        recoverInterruptedAgentRunSteps({
          db,
          tenantId: f.tenantId,
          testOnlyAfterPlan: async () => {
            await admin
              .updateTable('chat_turn')
              .set({ status: 'cancelled' })
              .where('id', '=', f.turnId)
              .execute()
          },
        })
      )
    ).rejects.toThrow('no longer authorizes')
    expect(
      await admin
        .selectFrom('chat_messages')
        .select('id')
        .where('id', '=', f.cardId)
        .executeTakeFirst()
    ).toBeUndefined()
    const step = await admin
      .selectFrom('agent_session_step')
      .select('result_json')
      .where('id', '=', f.stepId)
      .executeTakeFirstOrThrow()
    expect(JSON.parse(step.result_json.tool_result as string).receipt.warnings).toEqual(
      f.receipt.warnings
    )
  })

  it('cannot repair after losing the exact recovery lease', async () => {
    const f = await fixture()
    await f.asWorker(() =>
      recoverInterruptedAgentRunSteps({
        db,
        tenantId: f.tenantId,
        testOnlyAfterPlan: async (lease) => {
          await admin
            .updateTable('agent_session_run')
            .set({ lease_owner: 'takeover-worker', lease_generation: lease.generation + 1 })
            .where('id', '=', f.runId)
            .execute()
        },
      })
    )
    expect(
      await admin
        .selectFrom('chat_messages')
        .select('id')
        .where('id', '=', f.cardId)
        .executeTakeFirst()
    ).toBeUndefined()
  })

  it('does not wait on a contended turn while holding recovery locks, then repairs on the next sweep', async () => {
    const f = await fixture()
    let unlock!: () => void, locked!: () => void
    const release = new Promise<void>((resolve) => {
      unlock = resolve
    })
    const acquired = new Promise<void>((resolve) => {
      locked = resolve
    })
    const holder = admin.transaction().execute(async (trx) => {
      await trx
        .selectFrom('chat_turn')
        .select('id')
        .where('id', '=', f.turnId)
        .forUpdate()
        .executeTakeFirstOrThrow()
      locked()
      await release
    })
    await acquired
    try {
      await expect(
        f.asWorker(() => recoverInterruptedAgentRunSteps({ db, tenantId: f.tenantId }))
      ).rejects.toMatchObject({ code: '55P03' })
      expect(
        await admin
          .selectFrom('chat_messages')
          .select('id')
          .where('id', '=', f.cardId)
          .executeTakeFirst()
      ).toBeUndefined()
      const step = await admin
        .selectFrom('agent_session_step')
        .select('result_json')
        .where('id', '=', f.stepId)
        .executeTakeFirstOrThrow()
      expect(JSON.parse(step.result_json.tool_result as string).receipt.warnings).toEqual(
        f.receipt.warnings
      )
    } finally {
      unlock()
      await holder
    }
    await f.asWorker(() => recoverInterruptedAgentRunSteps({ db, tenantId: f.tenantId }))
    expect(
      await admin
        .selectFrom('chat_messages')
        .select('id')
        .where('id', '=', f.cardId)
        .executeTakeFirst()
    ).toBeDefined()
  })
})
