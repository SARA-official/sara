import { randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { createTestDb, ensureTenant } from '../tests/heartbeat/test-fixtures'
import { executeCanonicalAgentTool } from '../ai-employees/canonical/tools/executor'
import { MailboxReadModelSourcePort } from './mailboxReadModelAdapter'
import {
  deliverLeasedMailboxMessage,
  leaseMailboxDelivery,
  processDueMailboxDeliveries,
  recordMailboxDeliveryFailure,
} from './mailboxPersistencePorts'

/**
 * Real A -> B -> reply proof for `team_message_send`, through the exact productive singleton
 * (`coreEngineMailboxAuthority` in `mailboxPersistencePorts.ts`, `creationReady: true`) and the
 * exact public tool surface a real employee session calls
 * (`ai-employees/canonical/tools/executor`), against `database/migrations/
 * V20260918050000__mailbox_send_path_foundation.sql` applied by the real schema-v1 test-database
 * build (`pnpm test-db run --mode schema-v1`) — no manually-applied draft SQL, because this
 * migration is part of the real chain, not a deferred artifact.
 *
 * This is the design plan's own suggested acceptance shape for this step: "ein Test-/Skript-
 * Aufruf über den echten CoreEngine-Pfad mit zwei echten Employee-Sessions" — not a full web UI.
 */

interface EmployeeFixture {
  hatId: string
  agentId: string
  sessionId: string
}

interface RunFixture {
  runId: string
  stepId: string
  toolCallId: string
  leaseOwner: string
}

async function seedEmployee(
  db: Kysely<Database>,
  tenantId: string,
  label: string
): Promise<EmployeeFixture> {
  const hatId = randomUUID()
  const agentId = randomUUID()
  const sessionId = randomUUID()
  const now = new Date()

  await db
    .insertInto('hats')
    .values({
      id: hatId,
      tenant_id: tenantId,
      name: `Mailbox send-path ${label}`,
      description: 'Hat used by the mailbox send-path integration proof.',
      links: {},
      icon: 'test',
      color: '#1c6f5c',
      sort_order: 1,
      prompt_fragment: null,
      is_default: false,
      is_system: false,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('agent')
    .values({
      id: agentId,
      tenant_id: tenantId,
      name: `Mailbox ${label}`,
      display_name: `Mailbox ${label}`,
      agent_key: `mailbox-send-path-${label}-${agentId.slice(0, 8)}`,
      role: 'project',
      capabilities: {},
      active_projects: [],
      status: 'active',
      created_by: 'system',
      hat_id: hatId,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('agent_session')
    .values({
      id: sessionId,
      tenant_id: tenantId,
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: randomUUID(),
      agent_id: agentId,
      agent_loop_version: 'canonical',
      status: 'active',
      awaiting_input: false,
      lock_status: 'processing',
      session_version: 1,
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      compaction_generation: 0,
      consecutive_failures: 0,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  return { hatId, agentId, sessionId }
}

async function seedRun(
  db: Kysely<Database>,
  tenantId: string,
  sessionId: string,
  toolKey: string
): Promise<RunFixture> {
  const runId = randomUUID()
  const stepId = randomUUID()
  const toolCallId = `mailbox-tool-call-${randomUUID()}`
  const leaseOwner = `mailbox-loop-${randomUUID()}`
  const now = new Date()

  await db
    .insertInto('agent_session_run')
    .values({
      id: runId,
      session_id: sessionId,
      tenant_id: tenantId,
      run_type: 'task_execution',
      execution_mode: 'live',
      agent_loop_version: 'canonical',
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      executed_action_count: 0,
      lease_owner: leaseOwner,
      lease_expires_at: new Date(now.getTime() + 60_000),
      lease_generation: 1,
      started_at: now,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('agent_session_step')
    .values({
      id: stepId,
      session_id: sessionId,
      run_id: runId,
      tenant_id: tenantId,
      step_index: 1,
      tool_call_id: toolCallId,
      tool_key: toolKey,
      handler_kind: 'native',
      input_json: {},
      normalized_input_json: {},
      result_json: {},
      result_status: 'success',
      latency_ms: 0,
      token_usage_input: null,
      token_usage_output: null,
      action_log_id: null,
      error_json: null,
      created_at: now,
    } as never)
    .execute()

  return { runId, stepId, toolCallId, leaseOwner }
}

async function seedActiveTeam(
  db: Kysely<Database>,
  tenantId: string,
  memberAgentIds: readonly string[]
): Promise<void> {
  const teamConfigId = randomUUID()
  const now = new Date()

  await db
    .insertInto('team_config')
    .values({
      id: teamConfigId,
      tenant_id: tenantId,
      version: 1,
      status: 'active',
      hash: 'mailbox-send-path-fixture-hash',
      // `team_config.created_by` is `uuid` in the applied schema, unlike `agent.created_by`
      // (a `'user' | 'sara' | 'system'` text enum) — not a real user, just a valid uuid.
      created_by: randomUUID(),
      created_at: now,
      activated_at: now,
    })
    .execute()

  await db
    .insertInto('agent_team_membership')
    .values(
      memberAgentIds.map((agentId, index) => ({
        team_config_id: teamConfigId,
        agent_id: agentId,
        is_enabled: true,
        sort_order: index,
      }))
    )
    .execute()
}

async function seedPendingMailboxMessage(
  db: Kysely<Database>,
  tenantId: string,
  sender: EmployeeFixture,
  recipient: EmployeeFixture,
  label: string
): Promise<string> {
  const team = await db
    .selectFrom('team_config')
    .select(['id', 'version', 'hash'])
    .where('tenant_id', '=', tenantId)
    .where('status', '=', 'active')
    .executeTakeFirstOrThrow()
  const messageId = randomUUID()
  await db.transaction().execute(async (trx) => {
    await trx
      .insertInto('agent_coordination_message')
      .values({
        id: messageId,
        tenant_id: tenantId,
        sender_employee_id: sender.agentId,
        recipient_employee_id: recipient.agentId,
        recipient_session_id: recipient.sessionId,
        conversation_id: messageId,
        reply_to_message_id: null,
        related_object_type: null,
        related_object_id: null,
        kind: 'inform',
        subject: null,
        body: label,
        expects_reply: false,
        priority: 'normal',
        evidence_refs_json: sql`'[]'::jsonb`,
        artifact_refs_json: sql`'[]'::jsonb`,
        idempotency_key: `mailbox-delivery-${label}-${messageId}`,
        idempotency_fingerprint: 'a'.repeat(64),
        sender_team_config_id: team.id,
        sender_team_config_version: team.version,
        sender_team_config_hash: team.hash,
        recipient_team_config_id: team.id,
        recipient_team_config_version: team.version,
        recipient_team_config_hash: team.hash,
        action_log_id: null,
        delivery_state: 'pending',
        interaction_state: 'open',
        created_at: new Date(),
      })
      .execute()
    await trx
      .insertInto('agent_session_event')
      .values({
        id: randomUUID(),
        tenant_id: tenantId,
        session_id: recipient.sessionId,
        run_id: null,
        event_type: 'team.message.sent',
        event_payload: sql`jsonb_build_object('content_ref', jsonb_build_object('ref_kind', 'coordination_message', 'ref_id', ${messageId}::text))`,
        created_at: new Date(),
      })
      .execute()
  })
  return messageId
}

async function cleanupMailboxSendPathTenant(db: Kysely<Database>, tenantId: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await trx
      .deleteFrom('agent_coordination_message_reply_wait')
      .where('tenant_id', '=', tenantId)
      .execute()
    await trx.deleteFrom('agent_session_event').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_coordination_message').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('action_log').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session_step').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session_run').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session').where('tenant_id', '=', tenantId).execute()
    const teamConfigRows = await trx
      .selectFrom('team_config')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .execute()
    const teamConfigIds = teamConfigRows.map((row) => row.id)
    if (teamConfigIds.length > 0) {
      await trx
        .deleteFrom('agent_team_membership')
        .where('team_config_id', 'in', teamConfigIds)
        .execute()
    }
    await trx.deleteFrom('team_config').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('hats').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('tenant').where('id', '=', tenantId).execute()
  })
}

describe('mailbox send path (E10) — real A -> B -> reply through the productive singleton', () => {
  let db: Kysely<Database>
  const tenantIds: string[] = []

  beforeAll(() => {
    db = createTestDb()
  })

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      await cleanupMailboxSendPathTenant(db, tenantId)
    }
    await db.destroy()
  })

  it('sends A -> B, opens a reply wait and a recipient notification, then resolves both on B -> A reply', async () => {
    const tenantId = randomUUID()
    tenantIds.push(tenantId)
    await ensureTenant(db, tenantId)

    const employeeA = await seedEmployee(db, tenantId, 'sender-a')
    const employeeB = await seedEmployee(db, tenantId, 'recipient-b')
    await seedActiveTeam(db, tenantId, [employeeA.agentId, employeeB.agentId])

    const sendRun = await seedRun(db, tenantId, employeeA.sessionId, 'team_message_send')

    // `coreEngineMailboxAuthority`'s persistence port uses the ambient `getDatabase()` pool, whose
    // RLS-backing session GUCs (`app.tenant_id` etc.) are populated per-checkout from this
    // AsyncLocalStorage context (`config/tenant-context-pool.ts`) — the same mechanism a real
    // authenticated request's middleware (`middleware/database-tenant-route-scope.ts`) establishes
    // before any canonical tool executes. Without it every tenant-scoped table this authority
    // reads (`team_config`, `agent_team_membership`, `agent`, …) is force-RLS-hidden and every
    // read comes back empty, which is silent rather than a connection error.
    const sendResult = await runWithDatabaseTenantContext(
      { tenantId, userId: randomUUID(), tenantRole: 'admin', isPlatformAdmin: true },
      () =>
        executeCanonicalAgentTool({
          tenantId,
          agentId: employeeA.agentId,
          toolName: 'team_message_send',
          payload: {
            recipient_employee_id: employeeB.agentId,
            reply_to_message_id: null,
            related_object_ref: null,
            kind: 'question',
            subject: 'Ready for review?',
            body: 'Can you check the attached evidence before I close this out?',
            expects_reply: true,
            priority: 'normal',
            evidence_refs: [],
            artifact_refs: [],
          },
          runtime: {
            sessionId: employeeA.sessionId,
            runId: sendRun.runId,
            stepId: sendRun.stepId,
            toolCallId: sendRun.toolCallId,
            expectedSessionVersion: 1,
            runLeaseOwner: sendRun.leaseOwner,
            runLeaseGeneration: 1,
            activeHatId: employeeA.hatId,
          } as never,
        })
    )

    const sendParsed = JSON.parse(sendResult) as {
      action_log_id: string
      mailbox_message: {
        status: string
        messageId: string
        conversationId: string
        replyWaitOpened: boolean
      }
    }
    expect(sendParsed.mailbox_message.status).toBe('accepted')
    expect(sendParsed.mailbox_message.replyWaitOpened).toBe(true)
    const originalMessageId = sendParsed.mailbox_message.messageId
    const conversationId = sendParsed.mailbox_message.conversationId
    expect(conversationId).toBe(originalMessageId)

    const messageRow = await db
      .selectFrom('agent_coordination_message')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', originalMessageId)
      .executeTakeFirst()
    expect(messageRow).toMatchObject({
      sender_employee_id: employeeA.agentId,
      recipient_employee_id: employeeB.agentId,
      recipient_session_id: employeeB.sessionId,
      kind: 'question',
      expects_reply: true,
      delivery_state: 'delivered',
      interaction_state: 'open',
    })
    expect(messageRow?.action_log_id).toBe(sendParsed.action_log_id)

    const waitRow = await db
      .selectFrom('agent_coordination_message_reply_wait')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('request_message_id', '=', originalMessageId)
      .executeTakeFirst()
    expect(waitRow).toMatchObject({
      status: 'open',
      sender_employee_id: employeeA.agentId,
      reply_message_id: null,
    })

    const sentEvent = await db
      .selectFrom('agent_session_event')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', employeeB.sessionId)
      .where('event_type', '=', 'team.message.sent')
      .executeTakeFirst()
    expect(sentEvent).toBeDefined()
    expect(
      (sentEvent?.event_payload as { content_ref: { ref_id: string } }).content_ref.ref_id
    ).toBe(originalMessageId)

    // B replies.
    const replyRun = await seedRun(db, tenantId, employeeB.sessionId, 'team_message_send')

    const replyResult = await runWithDatabaseTenantContext(
      { tenantId, userId: randomUUID(), tenantRole: 'admin', isPlatformAdmin: true },
      () =>
        executeCanonicalAgentTool({
          tenantId,
          agentId: employeeB.agentId,
          toolName: 'team_message_send',
          payload: {
            recipient_employee_id: employeeA.agentId,
            reply_to_message_id: originalMessageId,
            related_object_ref: null,
            kind: 'reply',
            subject: null,
            body: 'Checked — looks good, approved.',
            expects_reply: false,
            priority: 'normal',
            evidence_refs: [],
            artifact_refs: [],
          },
          runtime: {
            sessionId: employeeB.sessionId,
            runId: replyRun.runId,
            stepId: replyRun.stepId,
            toolCallId: replyRun.toolCallId,
            expectedSessionVersion: 1,
            runLeaseOwner: replyRun.leaseOwner,
            runLeaseGeneration: 1,
            activeHatId: employeeB.hatId,
          } as never,
        })
    )

    const replyParsed = JSON.parse(replyResult) as {
      mailbox_message: { status: string; messageId: string; conversationId: string }
    }
    expect(replyParsed.mailbox_message.status).toBe('accepted')
    expect(replyParsed.mailbox_message.conversationId).toBe(conversationId)
    const replyMessageId = replyParsed.mailbox_message.messageId

    const resolvedWaitRow = await db
      .selectFrom('agent_coordination_message_reply_wait')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('request_message_id', '=', originalMessageId)
      .executeTakeFirst()
    expect(resolvedWaitRow).toMatchObject({
      status: 'resolved',
      reply_message_id: replyMessageId,
    })

    const repliedMessage = await db
      .selectFrom('agent_coordination_message')
      .select(['conversation_id', 'interaction_state'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', originalMessageId)
      .executeTakeFirstOrThrow()
    expect(repliedMessage).toEqual({
      conversation_id: conversationId,
      interaction_state: 'replied',
    })

    const repliedEvent = await db
      .selectFrom('agent_session_event')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', employeeA.sessionId)
      .where('event_type', '=', 'team.message.replied')
      .executeTakeFirst()
    expect(repliedEvent).toBeDefined()
  }, 30_000)

  it('recovers an expired lease, deduplicates acknowledgement, blocks an invalid target, and bounds retries', async () => {
    const tenantId = randomUUID()
    tenantIds.push(tenantId)
    await ensureTenant(db, tenantId)
    const employeeA = await seedEmployee(db, tenantId, 'recovery-a')
    const employeeB = await seedEmployee(db, tenantId, 'recovery-b')
    const employeeWithoutMembership = await seedEmployee(db, tenantId, 'non-member')
    await seedActiveTeam(db, tenantId, [employeeA.agentId, employeeB.agentId])

    const recoveredMessageId = await seedPendingMailboxMessage(
      db,
      tenantId,
      employeeA,
      employeeB,
      'recover expired delivery lease'
    )
    const now = new Date()
    await sql`
      UPDATE public.agent_coordination_message
      SET delivery_state = 'delivering',
          attempt = 1,
          lease_owner = 'crashed-mailbox-worker',
          lease_until = ${new Date(now.getTime() - 1_000)}
      WHERE tenant_id = ${tenantId}::uuid AND id = ${recoveredMessageId}::uuid
    `.execute(db)

    const recovered = await processDueMailboxDeliveries(db, {
      tenantId,
      messageId: recoveredMessageId,
      now,
      leaseOwner: 'heartbeat-recovery',
    })
    expect(recovered).toMatchObject({
      scanned: 1,
      leased: 1,
      delivered: 1,
      deliveryBlocked: 0,
      errors: 0,
    })
    const duplicate = await processDueMailboxDeliveries(db, {
      tenantId,
      messageId: recoveredMessageId,
      now,
      leaseOwner: 'duplicate-heartbeat',
    })
    expect(duplicate).toMatchObject({ scanned: 0, leased: 0, delivered: 0 })

    const blockedMessageId = await seedPendingMailboxMessage(
      db,
      tenantId,
      employeeA,
      employeeB,
      'block foreign recipient session'
    )
    await sql`
      UPDATE public.agent_coordination_message
      SET recipient_session_id = ${employeeA.sessionId}::uuid
      WHERE tenant_id = ${tenantId}::uuid AND id = ${blockedMessageId}::uuid
    `.execute(db)
    const blockedNow = new Date()
    const blocked = await processDueMailboxDeliveries(db, {
      tenantId,
      messageId: blockedMessageId,
      now: blockedNow,
      leaseOwner: 'heartbeat-block',
    })
    expect(blocked).toMatchObject({ leased: 1, deliveryBlocked: 1, errors: 0 })
    const blockedRow = await sql<{ delivery_state: string; blocked_reason: string | null }>`
      SELECT delivery_state, blocked_reason
      FROM public.agent_coordination_message
      WHERE tenant_id = ${tenantId}::uuid AND id = ${blockedMessageId}::uuid
    `.execute(db)
    expect(blockedRow.rows[0]).toEqual({
      delivery_state: 'delivery_blocked',
      blocked_reason: 'recipient_session_owner_mismatch',
    })

    const exhaustedMessageId = await seedPendingMailboxMessage(
      db,
      tenantId,
      employeeA,
      employeeB,
      'bounded delivery retries'
    )
    let attemptAt = new Date(now.getTime() + 10_000)
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const leased = await leaseMailboxDelivery(db, {
        tenantId,
        messageId: exhaustedMessageId,
        leaseOwner: `retry-${attempt}`,
        now: attemptAt,
      })
      expect(leased?.attempt).toBe(attempt)
      const state = await recordMailboxDeliveryFailure(db, {
        leased: leased!,
        observedAt: attemptAt,
      })
      expect(state).toBe(attempt === 8 ? 'delivery_blocked' : 'pending')
      attemptAt = new Date(attemptAt.getTime() + 61_000)
    }

    const concurrentMessageId = await seedPendingMailboxMessage(
      db,
      tenantId,
      employeeA,
      employeeB,
      'single concurrent lease winner'
    )
    const concurrentNow = new Date(attemptAt.getTime() + 1_000)
    const concurrentLeases = await Promise.all([
      leaseMailboxDelivery(db, {
        tenantId,
        messageId: concurrentMessageId,
        leaseOwner: 'concurrent-a',
        now: concurrentNow,
      }),
      leaseMailboxDelivery(db, {
        tenantId,
        messageId: concurrentMessageId,
        leaseOwner: 'concurrent-b',
        now: concurrentNow,
      }),
    ])
    const concurrentWinner = concurrentLeases.find((leased) => leased !== null)
    expect(concurrentLeases.filter((leased) => leased !== null)).toHaveLength(1)
    await expect(deliverLeasedMailboxMessage(db, concurrentWinner!, concurrentNow)).resolves.toBe(
      'delivered'
    )

    const staleMessageId = await seedPendingMailboxMessage(
      db,
      tenantId,
      employeeA,
      employeeB,
      'stale lease owner fencing'
    )
    const firstLeaseAt = new Date(concurrentNow.getTime() + 1_000)
    const staleLease = await leaseMailboxDelivery(db, {
      tenantId,
      messageId: staleMessageId,
      leaseOwner: 'stale-owner',
      now: firstLeaseAt,
      leaseDurationMs: 100,
    })
    const reclaimedAt = new Date(firstLeaseAt.getTime() + 101)
    const reclaimedLease = await leaseMailboxDelivery(db, {
      tenantId,
      messageId: staleMessageId,
      leaseOwner: 'recovery-owner',
      now: reclaimedAt,
    })
    await expect(
      recordMailboxDeliveryFailure(db, {
        leased: staleLease!,
        observedAt: reclaimedAt,
      })
    ).rejects.toThrow('MAILBOX_DELIVERY_FENCE_MISMATCH')
    await expect(deliverLeasedMailboxMessage(db, reclaimedLease!, reclaimedAt)).resolves.toBe(
      'delivered'
    )

    const foreignTenantId = randomUUID()
    tenantIds.push(foreignTenantId)
    await ensureTenant(db, foreignTenantId)
    const foreignSender = await seedEmployee(db, foreignTenantId, 'foreign-sender')
    const foreignRecipient = await seedEmployee(db, foreignTenantId, 'foreign-recipient')
    await seedActiveTeam(db, foreignTenantId, [foreignSender.agentId, foreignRecipient.agentId])
    await seedPendingMailboxMessage(
      db,
      foreignTenantId,
      foreignSender,
      foreignRecipient,
      'foreign tenant mailbox message'
    )

    // Exercise the adapter as the real sara_app role under a non-platform tenant context. The
    // positive result and both negative results therefore prove its predicates and PostgreSQL
    // RLS together, rather than relying on the test administrator's BYPASSRLS privilege.
    const { mailbox, nonMemberMailbox, crossTenantMailbox } = await db
      .transaction()
      .execute(async (trx) => {
        await sql`SET LOCAL ROLE sara_app`.execute(trx)
        await sql`
          SELECT set_config('app.tenant_id', ${tenantId}, true),
                 set_config('app.user_id', ${randomUUID()}, true),
                 set_config('app.tenant_role', 'admin', true),
                 set_config('app.is_platform_admin', 'false', true)
        `.execute(trx)
        const readSource = new MailboxReadModelSourcePort(trx)
        const mailboxResult = await readSource.loadMailbox({
          tenantId,
          employeeId: employeeB.agentId,
          page: { limit: 20, cursor: null },
        })
        const nonMemberResult = await readSource.loadMailbox({
          tenantId,
          employeeId: employeeWithoutMembership.agentId,
          page: { limit: 20, cursor: null },
        })
        const crossTenantResult = await readSource.loadMailbox({
          tenantId: foreignTenantId,
          employeeId: foreignRecipient.agentId,
          page: { limit: 20, cursor: null },
        })
        return {
          mailbox: mailboxResult,
          nonMemberMailbox: nonMemberResult,
          crossTenantMailbox: crossTenantResult,
        }
      })
    expect(mailbox?.items.map((item) => item.messageRef)).toEqual(
      expect.arrayContaining([
        `message:${recoveredMessageId}`,
        `message:${blockedMessageId}`,
        `message:${exhaustedMessageId}`,
      ])
    )
    expect(
      mailbox?.items.find((item) => item.messageRef === `message:${blockedMessageId}`)
    ).toMatchObject({
      tenantId,
      recipientEmployeeId: employeeB.agentId,
      deliveryState: 'delivery_blocked',
      deliveryBlockedReasonCode: 'recipient_session_owner_mismatch',
    })
    expect(nonMemberMailbox).toBeNull()
    expect(crossTenantMailbox).toBeNull()
  }, 30_000)
})
