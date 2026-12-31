import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { sql, type Kysely, type Transaction } from 'kysely'
import type { JobsOptions } from 'bullmq'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'
import { env } from '../config/env'
import { closeRedisConnection } from '../config/redis'
import {
  createTenantContextTestDb,
  createTestDb,
  ensureTenant,
} from '../tests/heartbeat/test-fixtures'
import {
  SUBPROCESS_SPAWN_ACTION,
  SUBPROCESS_SPAWN_INTENT,
  SUBPROCESS_CANCEL_INTENT,
  EVIDENCE_RESEARCH_CHILD_SELECTOR_REF,
  rebuildSubprocessEnvelopeFromDispatchRow,
  spawnSubprocessRequestSchema,
} from '../ai-employees/canonical/subprocess'
import { commitResearchChildTerminalResult } from '../ai-employees/canonical/subprocess/childTerminalization'
import { processDueSubprocessResultDeliveries } from '../ai-employees/canonical/subprocess/resultDelivery'
import { subprocessReviewedResultIdentity } from '../ai-employees/canonical/subprocess/result'
import {
  deferBusyChatSubprocessDeliveryInTransaction,
  leaseNextSubprocessDelivery,
} from '../ai-employees/canonical/subprocess/resultPersistence'
import {
  consumeSubprocessResultPendingInputs,
  chatSubprocessResultDeliveryReceiptSchema,
  SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
} from '../ai-employees/canonical/subprocess/resultPendingInput'
import {
  SESSION_WAKE_CAUSE_SUPERSESSION_KEY,
  withSessionWakeCause,
} from '../ai-employees/canonical/runtime/SessionWakeInbox'
import {
  resolveAgentRuntimeSchemaReadiness,
  type AgentRuntimeSchemaReadiness,
} from '../ai-employees/canonical/runtime/schemaReadiness'
import { getCanonicalAgentSourceAdapter } from '../ai-employees/canonical/sources'
import type { AgentLoopRunInput } from '../ai-employees/types'
import * as AIServiceModule from '../services/AIService'
import { getRuntimeBuildMetadata } from '../services/RuntimeInstanceHeartbeatService'
import { RuntimeProfileService } from '../ai-runtime/profiles/RuntimeProfileService'
import { TenantApiKeyService } from '../services/TenantApiKeyService'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import {
  ChatTurnLifecycleService,
  terminalChatSubprocessReceiptRunId,
} from '../services/chat/ChatTurnLifecycleService'
import {
  COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
  CoreEngineSubprocessAuthority,
  type CoreEngineSubprocessSpawnCommand,
} from './subprocessAuthority'
import {
  CoreEngineSubprocessCancellationPersistencePort,
  CoreEngineSubprocessHumanCancellationPersistencePort,
  CoreEngineSubprocessSpawnPersistencePort,
  coreEngineSubprocessAuthority,
  loadSubprocessParentPolicyBudgetStateInTransaction,
  persistSubprocessSpawnInTransaction,
  loadSubprocessParentSnapshotInTransaction,
  loadSubprocessParentServerOwnedStateInTransaction,
} from './subprocessPersistencePorts'
import { resolveCoreContext } from './context/resolveContext'
import { createActionLogEntry } from './journal/writeActionLog'
import { getWorkPlannerQueue, type WorkPlannerJobData } from '../queues'
import {
  buildWorkPlannerQueueJobId,
  WORKPLANNER_DEFAULT_CONTINUATION_DELAY_MS,
  WORKPLANNER_QUEUE_JOB_NAME,
} from '../workplanner/WorkPlannerQueueTransport'
import {
  WorkPlannerChatHandoffService,
  workPlannerChatHandoffInternals,
} from '../workplanner/WorkPlannerChatHandoffService'
import { WorkPlannerQueueOutboxService } from '../workplanner/WorkPlannerQueueOutboxService'
import { WorkPlannerService } from '../workplanner/WorkPlannerService'
import { normalizeEvidenceResearchDeliveryText } from '../services/evidence-research/ResearchSynthesisSelection'

const runtimeEnvironmentBefore = vi.hoisted(() => {
  const previous = process.env.SARA_RUNTIME_ENVIRONMENT
  process.env.SARA_RUNTIME_ENVIRONMENT = 'dev'
  return previous
})
const testWorktreeBuildCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
  cwd: process.cwd(),
  encoding: 'utf8',
}).trim()
const buildCommitBefore = process.env.BUILD_COMMIT

/**
 * Owner-mandated two-armed proof for the P10/P12 persistence ports preserved (incomplete and
 * unverified) on `feat/agent0826-subprocess-port-composition` at commit `34b6b3ad3`. This suite
 * proves, against a real isolated PostgreSQL database carrying the immutable Schema V1 package plus
 * the registered Flyway migrations — it applies no `DRAFT_*.sql` of its own any more, see the note
 * on `beforeAll` — that:
 *
 *   - the CANCELLATION port genuinely persists when `cancellationReady` is true and a real port is
 *     bound (arm 1), and still fails closed with zero database writes when readiness is false even
 *     though the same real port is bound (arm 2);
 *   - the SPAWN port's own persistence functions are sound against real tables (arm 1, at the
 *     adapter level: proven directly, not through the full authority);
 *   - the full spawn authority still fails closed with zero writes when `creationReady` is false
 *     (arm 2);
 *   - the parent policy/budget seam (ACT-03 gate 1) is now a real data path, not the `null` stub it
 *     was through 2026-09-18: with `creationReady` true, the real port bound, and the governed
 *     `agent_subprocess_budget_policy` row applied, a spawn is ACCEPTED and persists a dispatch
 *     whose reservation equals the governed ceiling (arm 3); with the tenant's budget policy
 *     disabled, the same call still fails closed at the same seam with zero writes (arm 4). The
 *     old arm asserted only the second half, which a permanently dead loader also satisfies; both
 *     poles are asserted here so a regression to a constant `null` — or to a pass-through of the
 *     requested budget — fails one of them.
 *
 * Nothing here touches the Database-v0 chain, the shared live cluster on 54322, or any readiness
 * flag in productive code. `createTestDb()` fails closed unless the explicit integration-test
 * runner has pointed it at the isolated test server.
 */

/**
 * The readiness guard and the in-transaction parent-snapshot seam both reject with the single code
 * `SUBPROCESS_STATE_CONFLICT`, so no assertion on `code` can tell them apart and a test asserting
 * only the code is satisfied by either path. The messages do differ, and these fragments are the
 * discriminator: each spawn test below pins the one message its arm is about and rules out the
 * other. Same names and style as `subprocessSpawnGuardOrdering.test.ts`, which uses them as
 * corroboration for its structural transaction-entry counts.
 */
const GUARD_MESSAGE_FRAGMENT = 'subprocess creation is disabled'
const SEAM_MESSAGE_FRAGMENT = 'authoritative parent session state is unavailable'

/**
 * The durable schema census `resolveAgentRuntimeSchemaReadiness` runs is repository-wide: besides
 * the two `agent_subprocess_*` relations it also requires the P08 `agent_session_event` envelope
 * columns and their two unique indexes, which Schema V1 does not carry yet (they arrive with the
 * E08 phase-A migration). That fence fires before the authority opens a transaction, so on today's
 * schema every arm below would refuse with `SUBPROCESS_SCHEMA_UNAVAILABLE` and prove nothing about
 * the port, the readiness guard, or the parent seam this suite exists to measure.
 *
 * So the arms bind the REAL persistence ports and replace only that one unrelated census. This is
 * a measured narrowing, not a blind bypass: the first case below runs the real census and fails if
 * anything other than an `agent_session_event` requirement is missing — a vanished
 * `agent_subprocess_dispatch` column would break that case rather than hide behind this constant.
 */
const SUBPROCESS_SCHEMA_READY: AgentRuntimeSchemaReadiness = {
  activationEnabled: true,
  schemaReady: true,
  ready: true,
  reason: 'ready',
  missingRequirements: [],
}

interface ParentFixture {
  tenantId: string
  hatId: string
  ownerEmployeeId: string
  parentSessionId: string
  parentRunId: string
  parentStepId: string
  toolCallId: string
  runLeaseOwner: string
  runLeaseGeneration: number
}

async function seedParent(db: Kysely<Database>): Promise<ParentFixture> {
  const tenantId = randomUUID()
  const fixture: ParentFixture = {
    tenantId,
    hatId: randomUUID(),
    ownerEmployeeId: randomUUID(),
    parentSessionId: randomUUID(),
    parentRunId: randomUUID(),
    parentStepId: randomUUID(),
    toolCallId: `spawn-tool-${randomUUID()}`,
    runLeaseOwner: `p10-loop-${randomUUID()}`,
    runLeaseGeneration: 1,
  }
  const now = new Date()
  await ensureTenant(db, tenantId)

  await db
    .insertInto('hats')
    .values({
      id: fixture.hatId,
      tenant_id: tenantId,
      name: 'P10 subprocess owner',
      description: 'Hat used by the P10/P12 persistence port proof.',
      links: {},
      icon: 'test',
      color: '#005f5b',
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
      id: fixture.ownerEmployeeId,
      tenant_id: tenantId,
      name: 'P10 subprocess owner',
      display_name: 'P10 Subprocess Owner',
      agent_key: `p10-owner-${fixture.ownerEmployeeId}`,
      role: 'project',
      capabilities: {},
      active_projects: [],
      status: 'active',
      created_by: 'system',
      hat_id: fixture.hatId,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('agent_session')
    .values({
      id: fixture.parentSessionId,
      tenant_id: tenantId,
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: randomUUID(),
      agent_id: fixture.ownerEmployeeId,
      agent_loop_version: 'canonical',
      status: 'active',
      awaiting_input: false,
      lock_status: 'processing',
      session_version: 1,
      active_run_id: fixture.parentRunId,
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      compaction_generation: 0,
      consecutive_failures: 0,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('agent_session_run')
    .values({
      id: fixture.parentRunId,
      session_id: fixture.parentSessionId,
      tenant_id: tenantId,
      run_type: 'task_execution',
      execution_mode: 'live',
      agent_loop_version: 'canonical',
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      executed_action_count: 0,
      lease_owner: fixture.runLeaseOwner,
      lease_expires_at: new Date(now.getTime() + 60_000),
      lease_generation: fixture.runLeaseGeneration,
      started_at: now,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('agent_session_step')
    .values({
      id: fixture.parentStepId,
      session_id: fixture.parentSessionId,
      run_id: fixture.parentRunId,
      tenant_id: tenantId,
      step_index: 1,
      tool_call_id: fixture.toolCallId,
      tool_key: 'helper_run_start',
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

  return fixture
}

async function seedDispatch(
  db: Kysely<Database>,
  parent: ParentFixture,
  budgetReserved: {
    input_tokens: number
    output_tokens: number
    tool_calls: number
    cost_micros: number
  } = { input_tokens: 100, output_tokens: 100, tool_calls: 2, cost_micros: 100 }
): Promise<{ subprocessId: string; childSessionId: string }> {
  const subprocessId = randomUUID()
  const childSessionId = randomUUID()
  const now = new Date()
  await db
    .insertInto('agent_session')
    .values({
      id: childSessionId,
      tenant_id: parent.tenantId,
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: subprocessId,
      agent_id: parent.ownerEmployeeId,
      agent_loop_version: 'canonical',
      status: 'active',
      awaiting_input: false,
      lock_status: 'idle',
      session_version: 1,
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      compaction_generation: 0,
      consecutive_failures: 0,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('agent_subprocess_dispatch')
    .values({
      id: subprocessId,
      tenant_id: parent.tenantId,
      owner_employee_id: parent.ownerEmployeeId,
      root_session_id: parent.parentSessionId,
      parent_session_id: parent.parentSessionId,
      parent_run_id: parent.parentRunId,
      parent_step_id: parent.parentStepId,
      parent_tool_call_id: parent.toolCallId,
      child_session_id: childSessionId,
      objective: 'Two-armed proof fixture dispatch.',
      expected_output_schema_json: sql`'{"type":"object"}'::jsonb`,
      context_refs_json: sql`'[]'::jsonb`,
      evidence_refs_json: sql`'[]'::jsonb`,
      allowed_tools_json: sql`'["connected_system_read"]'::jsonb`,
      denied_tools_json: sql`'["chat_message_create"]'::jsonb`,
      write_scope_json: sql`'{"data_scopes":["object:read"],"write_scopes":[]}'::jsonb`,
      budget_reserved_json: budgetReserved,
      policy_snapshot_ref: 'policy:subprocess:v1',
      idempotency_key: `p10-dispatch-${subprocessId}`,
      deadline_at: new Date(now.getTime() + 60_000),
      created_at: now,
    })
    .execute()

  return { subprocessId, childSessionId }
}

async function seedSpawnActionLog(
  db: Kysely<Database>,
  parent: ParentFixture,
  subprocessId: string,
  hatId: string
): Promise<void> {
  const dispatch = await db
    .selectFrom('agent_subprocess_dispatch')
    .selectAll()
    .where('tenant_id', '=', parent.tenantId)
    .where('id', '=', subprocessId)
    .executeTakeFirstOrThrow()
  const envelope = rebuildSubprocessEnvelopeFromDispatchRow(dispatch)
  if (!envelope) throw new Error('test dispatch did not rebuild its spawn envelope')
  const correlationId = `test-spawn:${subprocessId}`
  const now = new Date()
  await db
    .insertInto('action_log')
    .values({
      id: randomUUID(),
      tenant_id: parent.tenantId,
      hat_id: hatId,
      agent_id: parent.ownerEmployeeId,
      agent_loop_version: 'canonical',
      trace_id: randomUUID(),
      source: 'agent',
      actor_type: 'agent',
      actor_id: parent.ownerEmployeeId,
      injection_hash: null,
      tool_schema_hash: null,
      idempotency_key: dispatch.idempotency_key,
      intent_json: { intent: SUBPROCESS_SPAWN_INTENT },
      plan_json: { action: SUBPROCESS_SPAWN_ACTION },
      result_json: {
        subprocess_authority: {
          action: {
            type: SUBPROCESS_SPAWN_ACTION,
            envelope,
            idempotencyKey: dispatch.idempotency_key,
            correlationId,
          },
        },
      },
      status: 'success',
      approval_state: 'none',
      approved_by: null,
      approved_at: null,
      approval_comment: null,
      error: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
}

/**
 * `agent_subprocess_result` restricts deletes of its parent `agent_subprocess_dispatch` row, which
 * in turn only cascades from `tenant`. The shared `cleanupTenant()` fixture helper in
 * `tests/heartbeat/test-fixtures.ts` predates these draft tables and does not know this ordering,
 * so a bare cascade delete of `tenant` fails closed with a foreign-key violation. Delete explicitly,
 * child before parent, the same pattern `stepRecovery.integration.test.ts` uses for its P06/P07/P08
 * draft rows.
 */
async function cleanupSubprocessTenant(db: Kysely<Database>, tenantId: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql`DELETE FROM public.chat_turn WHERE tenant_id = ${tenantId}`.execute(trx)
    await sql`
      DELETE FROM public.chat_messages
      WHERE thread_id IN (SELECT id FROM public.chat_threads WHERE tenant_id = ${tenantId})
    `.execute(trx)
    await sql`DELETE FROM public.chat_threads WHERE tenant_id = ${tenantId}`.execute(trx)
    await trx.deleteFrom('agent_subprocess_result').where('tenant_id', '=', tenantId).execute()
    // `agent_subprocess_dispatch` rejects UPDATE and DELETE unconditionally via its own trigger
    // (`agent_subprocess_dispatch_immutable_v1`, ORIGIN firing mode). Replica mode must be set
    // before this delete, not after, so the trigger does not fire for fixture teardown.
    await sql`SET LOCAL session_replication_role = replica`.execute(trx)
    await trx.deleteFrom('agent_subprocess_dispatch').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session_pending_event').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('action_log').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session_step').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session_run').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('task').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('hats').where('tenant_id', '=', tenantId).execute()
    await sql`DELETE FROM public.user_roles WHERE tenant_id = ${tenantId}`.execute(trx)
    const authUsers = await sql<{ user_id: string }>`
      SELECT user_id FROM public.user_profiles WHERE tenant_id = ${tenantId}
    `.execute(trx)
    await sql`DELETE FROM public.user_profiles WHERE tenant_id = ${tenantId}`.execute(trx)
    for (const { user_id } of authUsers.rows) {
      await sql`DELETE FROM auth.users WHERE id = ${user_id}`.execute(trx)
    }
    // Tenant-scoped subprocess budget policy rows reference `tenant(id)` and do not cascade; the
    // platform row carries no tenant and must survive teardown for the next test.
    await trx
      .deleteFrom('agent_subprocess_budget_policy')
      .where('tenant_id', '=', tenantId)
      .execute()
    await trx.deleteFrom('tenant').where('id', '=', tenantId).execute()
  })
}

interface HumanActorFixture {
  userId: string
  profileId: string
}

async function seedHumanActor(db: Kysely<Database>, tenantId: string): Promise<HumanActorFixture> {
  const userId = randomUUID()
  // Schema V1 binds `user_profiles.id` to the matching public user row; keep its canonical
  // identity aligned with the auth user rather than inventing a separate profile UUID.
  const profileId = userId
  const email = `subprocess-human-${userId.slice(0, 8)}@test.example.com`
  await sql`
    INSERT INTO auth.users
      (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data,
       created_at, updated_at)
    VALUES (${userId}, 'authenticated', 'authenticated', ${email}, 'x', '{}'::jsonb,
            '{}'::jsonb, now(), now())
  `.execute(db)
  await sql`
    INSERT INTO public.user_profiles
      (id, user_id, email, full_name, tenant_id, role, is_active)
    VALUES (${profileId}, ${userId}, ${email}, 'Subprocess Human Test', ${tenantId}, 'user', true)
  `.execute(db)
  return { userId, profileId }
}

interface EvidenceResearchChatParentFixture extends ParentFixture {
  requesterId: string
  threadId: string
  alternateThreadId: string
  userMessageId: string
  turnId: string
  graphSnapshotId: string
}

async function seedEvidenceResearchChatParent(
  db: Kysely<Database>
): Promise<EvidenceResearchChatParentFixture> {
  const parent = await seedParent(db)
  const requester = await seedHumanActor(db, parent.tenantId)
  const threadId = randomUUID()
  const alternateThreadId = randomUUID()
  const userMessageId = randomUUID()
  const turnId = randomUUID()
  const graphSnapshotId = randomUUID()
  const now = new Date()
  for (const id of [threadId, alternateThreadId]) {
    await db
      .insertInto('chat_threads')
      .values({
        id,
        tenant_id: parent.tenantId,
        owner_user_id: requester.userId,
        visibility: 'private',
        context_type: 'none',
        context_id: null,
        detected_entities: [],
        hat_id: null,
        assigned_agent_id: parent.ownerEmployeeId,
        agent_loop_version: 'canonical',
        last_agent_session_id: parent.parentSessionId,
        last_agent_run_id: parent.parentRunId,
        last_processed_user_message_id: null,
        agent_status: 'processing',
        agent_status_updated_at: now,
        current_mode: 'standard',
        title: 'Evidence Research child parent fixture',
        is_archived: false,
        created_at: now,
        updated_at: now,
      } as never)
      .execute()
  }
  await db
    .updateTable('agent_session')
    .set({
      session_type: 'chat',
      source_entity_type: 'chat_thread',
      source_entity_id: threadId,
      status: 'active',
      lock_status: 'processing',
    })
    .where('tenant_id', '=', parent.tenantId)
    .where('id', '=', parent.parentSessionId)
    .execute()
  await db
    .insertInto('chat_messages')
    .values({
      id: userMessageId,
      thread_id: threadId,
      role: 'user',
      content: 'Find evidence for the opted-in child.',
      reasoning_content: null,
      used_snippets: [],
      sources: [],
      agent_session_id: parent.parentSessionId,
      agent_session_run_id: null,
      chat_turn_id: null,
      ai_context_enabled: true,
      ai_context_toggled_at: null,
      ai_context_toggled_by: null,
      created_at: now,
    })
    .execute()
  await db
    .insertInto('chat_turn')
    .values({
      id: turnId,
      tenant_id: parent.tenantId,
      thread_id: threadId,
      user_message_id: userMessageId,
      requested_by_user_id: requester.userId,
      agent_id: parent.ownerEmployeeId,
      agent_loop_version: 'canonical',
      agent_session_id: parent.parentSessionId,
      active_run_id: parent.parentRunId,
      queue_job_id: `child-binding-parent:${turnId}`,
      final_message_id: null,
      status: 'running',
      terminal_reason: null,
      cancel_requested_at: null,
      completed_at: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  await db
    .updateTable('agent_session_run')
    .set({
      chat_turn_id: turnId,
      tool_scope_snapshot_json: {
        semantic_broker_surface: {
          capability_graph_snapshot_id: graphSnapshotId,
          capability_refs: [{ id: 'workspace.evidence-research', version: '2.0.0' }],
        },
      },
    })
    .where('tenant_id', '=', parent.tenantId)
    .where('session_id', '=', parent.parentSessionId)
    .where('id', '=', parent.parentRunId)
    .execute()

  return {
    ...parent,
    requesterId: requester.userId,
    threadId,
    alternateThreadId,
    userMessageId,
    turnId,
    graphSnapshotId,
  }
}

describe('subprocess persistence ports (P10/P12) — two-armed proof', () => {
  let db: Kysely<Database>
  const tenantIds: string[] = []
  let durabilityActivationBefore: string | undefined

  /**
   * Both real persistence ports, bound to the real database, with only the repository-wide durable
   * census replaced — see `SUBPROCESS_SCHEMA_READY`. Everything the arms assert about readiness
   * booleans, transaction entry, persistence and the parent seam still runs unmodified.
   */
  function subprocessAuthority(
    input: {
      creationReady: boolean
      cancellationReady?: boolean
    },
    authorityDb: Kysely<Database> = db
  ): CoreEngineSubprocessAuthority {
    const spawnPort = new CoreEngineSubprocessSpawnPersistencePort(authorityDb)
    const cancellationPort = new CoreEngineSubprocessCancellationPersistencePort(authorityDb)
    return new CoreEngineSubprocessAuthority({
      creationReady: input.creationReady,
      cancellationReady: input.cancellationReady ?? false,
      transactionPort: {
        transaction: (operation) => spawnPort.transaction(operation),
        resolveSchemaReadiness: async () => SUBPROCESS_SCHEMA_READY,
      },
      cancellationTransactionPort: {
        transaction: (operation) => cancellationPort.transaction(operation),
        resolveSchemaReadiness: async () => SUBPROCESS_SCHEMA_READY,
      },
    })
  }

  beforeAll(async () => {
    // `resolveAgentRuntimeSchemaReadiness` reports `activation_disabled` before inspecting a single
    // relation unless `AGENT_RUNTIME_DURABILITY_ENABLED` is set, and it is set in no environment.
    // The census case below needs the inspection itself, so activation is turned on process-locally
    // here and restored in `afterAll`.
    durabilityActivationBefore = process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    process.env.AGENT_RUNTIME_DURABILITY_ENABLED = '1'
    // The ingress release guard intentionally refuses source-mode test processes without an
    // explicit immutable build identity. Bind the fixture to this exact checkout commit rather
    // than weakening or mocking the production provenance validator.
    process.env.BUILD_COMMIT = testWorktreeBuildCommit
    // No `DRAFT_*.sql` is applied here any more. `agent_session_step`'s durability columns and both
    // `agent_subprocess_*` relations are part of the immutable Schema V1 baseline, and the gate-1
    // budget authority arrives as a registered Flyway migration — so this suite now measures the
    // schema production actually has instead of creating, in its own setup, the schema whose
    // absence was the bug (TD-041). Applying the drafts on top of the baseline also fails with
    // 42P07, which is how the tautology finally became visible.
    db = createTestDb()
  }, 60_000)

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      await cleanupSubprocessTenant(db, tenantId)
    }
    await db.destroy()
    if (durabilityActivationBefore === undefined) {
      delete process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    } else {
      process.env.AGENT_RUNTIME_DURABILITY_ENABLED = durabilityActivationBefore
    }
    if (runtimeEnvironmentBefore === undefined) delete process.env.SARA_RUNTIME_ENVIRONMENT
    else process.env.SARA_RUNTIME_ENVIRONMENT = runtimeEnvironmentBefore
    if (buildCommitBefore === undefined) delete process.env.BUILD_COMMIT
    else process.env.BUILD_COMMIT = buildCommitBefore
  })

  it('measures the real durable census: only the P08 event envelope is missing, nothing subprocess', async () => {
    const readiness = await resolveAgentRuntimeSchemaReadiness({ db })

    // This is the case that keeps `SUBPROCESS_SCHEMA_READY` honest. If a subprocess relation,
    // column, index or policy ever goes missing, it appears here and this fails — the constant
    // cannot absorb it.
    expect(readiness.activationEnabled).toBe(true)
    const nonEventRequirements = readiness.missingRequirements.filter(
      (requirement) => !requirement.includes('agent_session_event')
    )
    expect(nonEventRequirements).toEqual([])
    // And the applied budget authority this branch adds is really there, under its own name.
    const relation = await sql<{ relation: string | null }>`
      SELECT to_regclass('public.agent_subprocess_budget_policy')::text AS relation
    `.execute(db)
    expect(relation.rows[0]?.relation).toBe('agent_subprocess_budget_policy')
  })

  it('runs the canonical Chat claim, spawned Research child DAG, and explicit parent re-entry', async () => {
    expect(getRuntimeBuildMetadata().build_commit).toBe(testWorktreeBuildCommit)
    const parent = await seedEvidenceResearchChatParent(db)
    tenantIds.push(parent.tenantId)
    const runtimeDb = createTenantContextTestDb()
    const runtimeFlags = {
      TOOL_BROKER_ENABLED: env.TOOL_BROKER_ENABLED,
      TOOL_BROKER_CONNECTOR_READS_ENABLED: env.TOOL_BROKER_CONNECTOR_READS_ENABLED,
      CHAT_TOOL_INTENT_RESOLVER_ENABLED: env.CHAT_TOOL_INTENT_RESOLVER_ENABLED,
      TOOL_BROKER_SESSIONS_ENABLED: env.TOOL_BROKER_SESSIONS_ENABLED,
      CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED: env.CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED,
      WORKPLANNER_RESEARCH_ENABLED: env.WORKPLANNER_RESEARCH_ENABLED,
      REDIS_URL: env.REDIS_URL,
    }
    const priorApiKeyKeyringPath = process.env.API_KEY_ENCRYPTION_KEYRING_FILE
    const priorLegacyKeyringBridge = process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE
    let keyringDirectory: string | null = null
    let queue: ReturnType<typeof getWorkPlannerQueue> | null = null
    let queueAdd: any = null
    let queueGetJob: any = null
    const recoveredQueueCalls: Array<{
      name: string
      data: unknown
      options: unknown
      waitAtEnqueue: unknown
    }> = []
    let aiFactorySpy: any = null
    let profiledAiFactorySpy: any = null
    const parentModelInputs: Array<Record<string, unknown>> = []
    const fenceResults: Array<{ status: string }> = []
    let replayResult: { status: string; dispatchId?: string; actionLogId?: string } | null = null
    let parentChatCalls = 0
    let researchChildCalls = 0
    let actualClaimVersionAtProvider: number | null = null

    const providerTurn = (content = '', toolCalls: Array<Record<string, unknown>> = []) => ({
      provider: 'openai' as const,
      content,
      toolCalls,
      usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
    })
    const contractArguments: Record<string, Record<string, unknown>> = {
      submit_evidence_research_plan: {
        user_language: 'en',
        entities: [],
        must_all_terms: [],
        should_any_terms: ['isolated-child-proof-token'],
        exclude_terms: [],
        direction: 'all',
        include_document_text: true,
        queue_extraction_if_missing: false,
      },
      submit_evidence_anchors: { must_all_terms: [] },
      submit_frontier_lead_selection: { pursue: [] },
      submit_evidence_frontier: { leads: [] },
      submit_evidence_reduction: {
        claims: [],
        limitations: ['The isolated test workspace supplied no evidence sources.'],
      },
      submit_evidence_evaluation: { findings: [] },
      submit_evidence_review: { verdict: 'pass', issues: [] },
    }

    try {
      keyringDirectory = mkdtempSync(join(tmpdir(), 'sara-chat-subprocess-keyring-'))
      const keyringPath = join(keyringDirectory, 'keyring.json')
      writeFileSync(
        keyringPath,
        JSON.stringify({
          active: 'api-v2',
          legacy: 'api-v1',
          keys: { 'api-v1': '11'.repeat(32), 'api-v2': '22'.repeat(32) },
        }),
        { mode: 0o600 }
      )
      chmodSync(keyringPath, 0o600)
      process.env.API_KEY_ENCRYPTION_KEYRING_FILE = keyringPath
      delete process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE

      env.TOOL_BROKER_ENABLED = true
      env.TOOL_BROKER_CONNECTOR_READS_ENABLED = true
      env.CHAT_TOOL_INTENT_RESOLVER_ENABLED = true
      env.TOOL_BROKER_SESSIONS_ENABLED = true
      env.CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED = true
      env.WORKPLANNER_RESEARCH_ENABLED = true
      // The real outbox leaves the initial request pending_dependency. Keep any accidental queue
      // delivery isolated from App/Dev/Demo even if this path changes later.
      env.REDIS_URL = 'redis://127.0.0.1:1'

      await new RuntimeProfileService(db).ensureTenantDefaults(parent.tenantId)
      await new TenantApiKeyService(db).createTenantApiKey({
        tenantId: parent.tenantId,
        providerType: 'deepseek',
        providerName: 'deepseek',
        apiKey: `isolated-test-${randomUUID()}`,
        baseUrl: 'https://api.deepseek.com',
      })

      const now = new Date()
      await db
        .updateTable('chat_turn')
        .set({ status: 'queued', active_run_id: null, terminal_reason: null, completed_at: null })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.turnId)
        .execute()
      await db
        .updateTable('chat_threads')
        .set({
          hat_id: parent.hatId,
          last_agent_run_id: null,
          agent_status: 'processing',
          agent_status_updated_at: now,
        })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.threadId)
        .execute()
      await db
        .updateTable('agent_session')
        .set({
          active_run_id: null,
          lock_status: 'idle',
          lock_acquired_at: null,
          lock_expires_at: null,
          session_version: 1,
          status: 'active',
        })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.parentSessionId)
        .execute()
      await db
        .deleteFrom('agent_session_step')
        .where('tenant_id', '=', parent.tenantId)
        .where('run_id', '=', parent.parentRunId)
        .execute()
      await db
        .deleteFrom('agent_session_run')
        .where('tenant_id', '=', parent.tenantId)
        .where('session_id', '=', parent.parentSessionId)
        .where('id', '=', parent.parentRunId)
        .execute()

      queue = getWorkPlannerQueue()
      queueAdd = vi.spyOn(queue, 'add')
      const aiSpy = vi.spyOn(AIServiceModule, 'createAIService')
      aiFactorySpy = aiSpy
      aiSpy.mockImplementation(
        (configuration: AIServiceModule.AIServiceConfig) =>
          ({
            chatCompletionWithTools: async (request: {
              messages: unknown[]
              tools: Array<{ name: string }>
              requiredToolName?: string
            }) => {
              const runtimeKey = configuration.runtimeKey ?? configuration.workload ?? ''
              if (runtimeKey === 'canonical_agent.chat') {
                parentChatCalls += 1
                parentModelInputs.push({ runtimeKey, ...request })
                if (parentChatCalls === 1) {
                  expect(request.tools.map((tool) => tool.name)).toContain('helper_run_start')
                  return providerTurn('', [
                    {
                      id: `production-chat-spawn-${randomUUID()}`,
                      name: 'helper_run_start',
                      arguments: {
                        objective: 'Run the isolated evidence research child lifecycle proof.',
                        expected_output_schema_json: { type: 'object' },
                        context_refs: [EVIDENCE_RESEARCH_CHILD_SELECTOR_REF],
                        evidence_refs: [],
                        allowed_tools: ['evidence_research_start'],
                        denied_tools: [],
                        data_scopes: [],
                        write_scopes: [],
                        budget_requested: {
                          input_tokens: 100,
                          output_tokens: 100,
                          tool_calls: 2,
                          cost_micros: 100,
                        },
                        deadline_at: new Date(Date.now() + 600_000).toISOString(),
                      },
                    },
                  ])
                }

                if (parentChatCalls === 2) {
                  const activeRun = await runtimeDb
                    .selectFrom('agent_session_run')
                    .select(['id', 'lease_owner', 'lease_generation', 'finished_at'])
                    .where('tenant_id', '=', parent.tenantId)
                    .where('session_id', '=', parent.parentSessionId)
                    .where('finished_at', 'is', null)
                    .orderBy('created_at', 'desc')
                    .executeTakeFirstOrThrow()
                  const session = await runtimeDb
                    .selectFrom('agent_session')
                    .select('session_version')
                    .where('tenant_id', '=', parent.tenantId)
                    .where('id', '=', parent.parentSessionId)
                    .executeTakeFirstOrThrow()
                  actualClaimVersionAtProvider = session.session_version
                  const spawnStep = await runtimeDb
                    .selectFrom('agent_session_step')
                    .select(['id', 'tool_call_id', 'action_log_id', 'normalized_input_json'])
                    .where('tenant_id', '=', parent.tenantId)
                    .where('run_id', '=', activeRun.id)
                    .where('tool_key', '=', 'helper_run_start')
                    .executeTakeFirstOrThrow()
                  const spawnPayload = spawnStep.normalized_input_json as Record<string, unknown>
                  if (activeRun.lease_owner === null) {
                    throw new Error('spawn parent run has no active lease owner')
                  }
                  const command: CoreEngineSubprocessSpawnCommand = {
                    tenantId: parent.tenantId,
                    ownerEmployeeId: parent.ownerEmployeeId,
                    sessionId: parent.parentSessionId,
                    expectedSessionVersion: session.session_version,
                    runId: activeRun.id,
                    runLeaseOwner: activeRun.lease_owner,
                    runLeaseGeneration: Number(activeRun.lease_generation),
                    stepId: spawnStep.id,
                    toolCallId: spawnStep.tool_call_id,
                    request: spawnSubprocessRequestSchema.parse(spawnPayload),
                  }
                  const foreignTenantId = randomUUID()
                  await ensureTenant(db, foreignTenantId)
                  tenantIds.push(foreignTenantId)
                  for (const invalidCommand of [
                    { ...command, expectedSessionVersion: command.expectedSessionVersion - 1 },
                    {
                      ...command,
                      runLeaseOwner: `${command.runLeaseOwner}-wrong`,
                      request: {
                        ...command.request,
                        objective: `${String(command.request.objective)} (wrong lease owner probe)`,
                      },
                    },
                    { ...command, runLeaseGeneration: command.runLeaseGeneration + 1 },
                    { ...command, tenantId: foreignTenantId },
                  ]) {
                    const result = await coreEngineSubprocessAuthority.execute({
                      type: SUBPROCESS_SPAWN_INTENT,
                      command: invalidCommand,
                    })
                    fenceResults.push({ status: result.status })
                  }
                  replayResult = await coreEngineSubprocessAuthority.execute({
                    type: SUBPROCESS_SPAWN_INTENT,
                    command,
                  })
                  const persistedDispatches = await runtimeDb
                    .selectFrom('agent_subprocess_dispatch')
                    .select(['id', 'parent_run_id', 'parent_step_id'])
                    .where('tenant_id', '=', parent.tenantId)
                    .where('parent_run_id', '=', activeRun.id)
                    .execute()
                  expect(persistedDispatches).toHaveLength(1)
                  expect(persistedDispatches[0]).toMatchObject({
                    id: replayResult?.dispatchId,
                    parent_run_id: activeRun.id,
                    parent_step_id: spawnStep.id,
                  })
                  expect(spawnStep.action_log_id).toBe(replayResult?.actionLogId)
                  return providerTurn('The child request was admitted for isolated processing.')
                }

                return providerTurn('The exact child result is now available to this continuation.')
              }

              if (runtimeKey === 'canonical_agent.relationship_research') {
                researchChildCalls += 1
                expect(request.tools.map((tool) => tool.name)).toContain(
                  'evidence_research_start'
                )
                return providerTurn('', [
                  {
                    id: `research-child-${randomUUID()}`,
                    name: 'evidence_research_start',
                    arguments: {
                      question: 'Find evidence matching isolated-child-proof-token.',
                      user_language: 'en',
                      should_any_terms: ['isolated-child-proof-token'],
                      direction: 'all',
                      include_document_text: true,
                      queue_extraction_if_missing: false,
                    },
                  },
                ])
              }

              const requiredToolName = request.requiredToolName
              if (requiredToolName && contractArguments[requiredToolName]) {
                return providerTurn('', [
                  {
                    id: `research-stage-${randomUUID()}`,
                    name: requiredToolName,
                    arguments: contractArguments[requiredToolName],
                  },
                ])
              }
              if (runtimeKey === 'evidence_research.synthesis') {
                return providerTurn(
                  'No matching evidence was returned from the isolated test workspace. This test result makes no claim about records outside that workspace.\n<!-- SARA_EVIDENCE_SYNTHESIS_COMPLETE -->'
                )
              }
              throw new Error(`Unexpected provider-boundary invocation for ${runtimeKey}.`)
            },
          }) as unknown as ReturnType<typeof AIServiceModule.createAIService>
      )
      profiledAiFactorySpy = vi
        .spyOn(AIServiceModule, 'createProfiledAIService')
        .mockImplementation(async (configuration) => AIServiceModule.createAIService(configuration))

      const { executeCanonicalAgentLoop } = await import('../ai-employees/canonical/runtime/loop')
      await runWithDatabaseTenantContext(
        {
          tenantId: parent.tenantId,
          userId: parent.requesterId,
          tenantRole: 'worker',
          isPlatformAdmin: false,
        },
        async () => {
          const runtimeIdentity = await sql<{
            db_role: string
            tenant_id: string | null
          }>`
            SELECT current_user::text AS db_role,
                   public.app_current_tenant_id()::text AS tenant_id
          `.execute(runtimeDb)
          expect(runtimeIdentity.rows[0]).toEqual({
            db_role: 'sara_app',
            tenant_id: parent.tenantId,
          })

          const readiness = await resolveAgentRuntimeSchemaReadiness({ db: runtimeDb })
          expect(readiness).toMatchObject({
            activationEnabled: true,
            schemaReady: true,
            ready: true,
            missingRequirements: [],
          })

          const sourceAdapter = getCanonicalAgentSourceAdapter('chat')
          const sourceContext = await sourceAdapter.loadContext(
            {
              tenantId: parent.tenantId,
              chatThreadId: parent.threadId,
              chatTurnId: parent.turnId,
              chatSourceMessageId: parent.userMessageId,
              agentSessionId: parent.parentSessionId,
              agentId: parent.ownerEmployeeId,
              requestedByUserId: parent.requesterId,
            },
            runtimeDb
          )
          expect(sourceContext.chat_capabilities.subprocessCreationReady).toBe(true)
          expect(
            sourceAdapter.getToolDefinitions(sourceContext).map((tool) => tool.name)
          ).toContain('helper_run_start')

          const parentInput: AgentLoopRunInput = {
            tenantId: parent.tenantId,
            sessionType: 'chat',
            sourceType: 'chat',
            sourceEntityType: 'chat_thread',
            sourceEntityId: parent.threadId,
            chatThreadId: parent.threadId,
            chatTurnId: parent.turnId,
            chatSourceMessageId: parent.userMessageId,
            agentSessionId: parent.parentSessionId,
            agentId: parent.ownerEmployeeId,
            versionId: 'canonical',
            source: 'manual',
            requestedByUserId: parent.requesterId,
            triggerId: null,
            reason: 'isolated production lifecycle proof',
            overrideVersionId: null,
          }
          const firstParentRun = await executeCanonicalAgentLoop(parentInput, runtimeDb)
          const parentRun = await runtimeDb
            .selectFrom('agent_session_run')
            .selectAll()
            .where('tenant_id', '=', parent.tenantId)
            .where('session_id', '=', parent.parentSessionId)
            .where('id', '=', firstParentRun.runId)
            .executeTakeFirstOrThrow()
          const failedParentSteps = await runtimeDb
            .selectFrom('agent_session_step')
            .select(['id', 'tool_key', 'status', 'error_json'])
            .where('tenant_id', '=', parent.tenantId)
            .where('run_id', '=', firstParentRun.runId)
            .where('status', '=', 'failed')
            .execute()
          expect(
            firstParentRun.status,
            JSON.stringify(
              {
                runStatus: firstParentRun.status,
                runError: parentRun.error_json,
                stopReason: parentRun.stop_reason,
                failedSteps: failedParentSteps,
              },
              null,
              2
            )
          ).toBe('completed')
          expect(parentChatCalls).toBe(2)
          expect(actualClaimVersionAtProvider).toBe(2)
          expect(fenceResults.map((result) => result.status)).toEqual([
            'rejected',
            'rejected',
            'rejected',
            'rejected',
          ])
          expect(replayResult).toMatchObject({ status: 'duplicate' })

          expect(parentRun.finished_at).toBeInstanceOf(Date)
          expect(parentRun.tool_scope_snapshot_json).toMatchObject({
            semantic_broker_surface: {
              status: 'resolved',
              capability_refs: expect.arrayContaining([
                expect.objectContaining({
                  id: 'workspace.evidence-research',
                  version: '2.0.0',
                }),
              ]),
            },
          })

          const dispatch = await runtimeDb
            .selectFrom('agent_subprocess_dispatch')
            .selectAll()
            .where('tenant_id', '=', parent.tenantId)
            .where('parent_run_id', '=', firstParentRun.runId)
            .executeTakeFirstOrThrow()
          expect(dispatch.context_refs_json).toEqual(
            expect.arrayContaining([
              EVIDENCE_RESEARCH_CHILD_SELECTOR_REF,
              { ref_type: 'source_chat_turn', ref_id: parent.turnId },
              {
                ref_type: 'capability_graph_snapshot',
                ref_id: expect.any(String),
              },
            ])
          )
          expect(dispatch.allowed_tools_json).toEqual(['evidence_research_start'])
          const childSession = await runtimeDb
            .selectFrom('agent_session')
            .select(['id', 'session_type', 'source_entity_type', 'source_entity_id'])
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', dispatch.child_session_id)
            .executeTakeFirstOrThrow()
          expect(childSession).toMatchObject({
            session_type: 'research',
            source_entity_type: 'agent_subprocess_dispatch',
            source_entity_id: dispatch.id,
          })

          const childInput: AgentLoopRunInput = {
            tenantId: parent.tenantId,
            sessionType: 'research',
            sourceType: 'research',
            sourceEntityType: 'agent_subprocess_dispatch',
            sourceEntityId: dispatch.id,
            agentSessionId: childSession.id,
            agentId: parent.ownerEmployeeId,
            versionId: 'canonical',
            source: 'system',
            requestedByUserId: null,
            triggerId: null,
            reason: 'production subprocess research dispatch',
            overrideVersionId: null,
          }
          const childLoopResult = await executeCanonicalAgentLoop(childInput, runtimeDb)
          const childRun = await runtimeDb
            .selectFrom('agent_session_run')
            .select([
              'id',
              'finished_at',
              'decision_state_after',
              'stop_reason',
              'error_json',
              'tool_scope_snapshot_json',
            ])
            .where('tenant_id', '=', parent.tenantId)
            .where('session_id', '=', childSession.id)
            .where('id', '=', childLoopResult.runId)
            .executeTakeFirstOrThrow()
          const childRunSteps = await runtimeDb
            .selectFrom('agent_session_step')
            .select(['id', 'tool_key', 'status', 'error_json', 'result_json'])
            .where('tenant_id', '=', parent.tenantId)
            .where('run_id', '=', childLoopResult.runId)
            .execute()
          expect(childRun).toMatchObject({
            finished_at: expect.any(Date),
            stop_reason: 'wait_for_dependency',
          })
          const childScope = childRun.tool_scope_snapshot_json as Record<string, unknown>
          const semanticSurface = childScope.semantic_broker_surface as
            | Record<string, unknown>
            | undefined
          const decodeStoredJson = (value: unknown): unknown => {
            if (typeof value !== 'string') return value
            try {
              return JSON.parse(value) as unknown
            } catch {
              return value
            }
          }
          const safeErrorDetails = (error: unknown) => {
            const decoded = decodeStoredJson(error)
            if (typeof decoded === 'string') return { message: decoded.slice(0, 600) }
            if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return {}
            const record = decoded as Record<string, unknown>
            return Object.fromEntries(
              [
                'name',
                'message',
                'code',
                'error_code',
                'reason_code',
                'error_type',
                'kind',
              ].flatMap((key) =>
                typeof record[key] === 'string'
                  ? [[key, (record[key] as string).slice(0, 600)]]
                  : []
              )
            )
          }
          const safeToolResultDetails = (result: unknown) => {
            const decoded = decodeStoredJson(result)
            if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return {}
            const resultJson = decoded as Record<string, unknown>
            const toolResult = decodeStoredJson(resultJson.tool_result)
            if (!toolResult || typeof toolResult !== 'object' || Array.isArray(toolResult))
              return {}
            const record = toolResult as Record<string, unknown>
            const details: Record<string, string | number | boolean> = {}
            for (const key of [
              'schema',
              'status',
              'outcome',
              'name',
              'code',
              'error_code',
              'reason_code',
              'failure_kind',
              'message',
              'error',
              'dispatch_id',
              'workplanner_run_id',
              'execution_strategy',
            ]) {
              const value = record[key]
              if (typeof value === 'string') details[key] = value.slice(0, 600)
              else if (typeof value === 'boolean' || typeof value === 'number') {
                details[key] = value
              }
            }
            return details
          }
          const childDiagnostics = JSON.stringify(
            {
              dispatch: {
                id: dispatch.id,
                parent_run_id: dispatch.parent_run_id,
                parent_step_id: dispatch.parent_step_id,
                parent_tool_call_id: dispatch.parent_tool_call_id,
                child_session_id: dispatch.child_session_id,
                allowed_tools_json: dispatch.allowed_tools_json,
              },
              child_session: {
                id: childSession.id,
                source_entity_type: childSession.source_entity_type,
                source_entity_id: childSession.source_entity_id,
              },
              run: {
                id: childRun.id,
                terminal: childRun.finished_at !== null,
                decision_state_after: childRun.decision_state_after,
                stop_reason: childRun.stop_reason,
                error: safeErrorDetails(childRun.error_json),
                error_present: childRun.error_json !== null,
              },
              steps: childRunSteps.map((step) => ({
                id: step.id,
                tool_key: step.tool_key,
                status: step.status,
                error: safeErrorDetails(step.error_json),
                error_present: step.error_json !== null,
                tool_result: safeToolResultDetails(step.result_json),
              })),
              scope: {
                source_type: childScope.source_type,
                tool_names: Array.isArray(childScope.tools)
                  ? childScope.tools.map((tool) => (tool as Record<string, unknown>).name)
                  : [],
                withheld_tool_names: Array.isArray(childScope.withheld_tools)
                  ? childScope.withheld_tools.map(
                      (tool) => (tool as Record<string, unknown>).tool_key
                    )
                  : [],
                semantic_broker_surface_status: semanticSurface?.status,
                semantic_preflight_error_codes: Array.isArray(semanticSurface?.preflight_errors)
                  ? semanticSurface.preflight_errors.map(safeErrorDetails)
                  : [],
                semantic_capability_refs: Array.isArray(semanticSurface?.capability_refs)
                  ? semanticSurface.capability_refs.map((ref) => {
                      const value = ref as Record<string, unknown>
                      return { id: value.id, version: value.version }
                    })
                  : [],
              },
            },
            null,
            2
          )
          expect(childLoopResult.status, childDiagnostics).toBe('yielded')
          expect(researchChildCalls, childDiagnostics).toBe(1)

          const childStep = await runtimeDb
            .selectFrom('agent_session_step')
            .select('result_json')
            .where('tenant_id', '=', parent.tenantId)
            .where('run_id', '=', childLoopResult.runId)
            .where('tool_key', '=', 'evidence_research_start')
            .executeTakeFirstOrThrow()
          const childHandoff = JSON.parse(
            String((childStep.result_json as Record<string, unknown>).tool_result)
          ) as Record<string, unknown>
          expect(childHandoff, childDiagnostics).toMatchObject({
            schema: 'sara.toolbroker.evidence-research-execution.v2',
            execution_strategy: 'workplanner_v2',
          })
          const childBrokerRun = await runtimeDb
            .selectFrom('tool_broker_run')
            .select(['agent_session_id', 'agent_session_run_id', 'execution_snapshot_json'])
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', childHandoff.broker_run_id as string)
            .executeTakeFirstOrThrow()
          expect(childBrokerRun).toMatchObject({
            agent_session_id: childSession.id,
            agent_session_run_id: childLoopResult.runId,
            execution_snapshot_json: {
              child_binding: {
                dispatch_id: dispatch.id,
                child_session_id: childSession.id,
                child_run_id: childLoopResult.runId,
              },
            },
          })
          const workPlannerRunId = String(childHandoff.workplanner_run_id)
          expect(workPlannerRunId).toEqual(expect.any(String))
          const plannerIngressProvenance = await runtimeDb
            .selectFrom('workplanner_run')
            .select(['ingress_environment', 'ingress_release_sha'])
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', workPlannerRunId)
            .executeTakeFirstOrThrow()
          expect(plannerIngressProvenance).toEqual({
            ingress_environment: 'dev',
            ingress_release_sha: testWorktreeBuildCommit,
          })
          const researchRun = await runtimeDb
            .selectFrom('evidence_research_run')
            .select(['id', 'status', 'execution_strategy', 'workplanner_run_id'])
            .where('tenant_id', '=', parent.tenantId)
            .where('workplanner_run_id', '=', workPlannerRunId)
            .executeTakeFirstOrThrow()
          expect(researchRun).toMatchObject({
            execution_strategy: 'workplanner_v2',
            workplanner_run_id: workPlannerRunId,
          })
          const queueIntent = await runtimeDb
            .selectFrom('workplanner_queue_intent')
            .select(['status', 'run_id'])
            .where('tenant_id', '=', parent.tenantId)
            .where('run_id', '=', workPlannerRunId)
            .executeTakeFirstOrThrow()
          expect(queueIntent).toMatchObject({
            status: 'pending_dependency',
            run_id: workPlannerRunId,
          })
          expect(queueAdd).not.toHaveBeenCalled()

          const openChildWaits = await runtimeDb
            .selectFrom('agent_session_wait')
            .selectAll()
            .where('tenant_id', '=', parent.tenantId)
            .where('session_id', '=', childSession.id)
            .where('run_id', '=', childLoopResult.runId)
            .where('kind', '=', 'dependency')
            .where('status', '=', 'open')
            .execute()
          expect(openChildWaits).toHaveLength(1)
          const childWait = openChildWaits[0]!
          const originalWaitPayload = childWait.payload_json
          const originalWaitPayloadRecord = originalWaitPayload as Record<string, unknown>
          const originalDependencyBinding =
            originalWaitPayloadRecord.workplanner_dependency as Record<string, unknown>
          expect(childWait).toMatchObject({
            tenant_id: parent.tenantId,
            session_id: childSession.id,
            run_id: childLoopResult.runId,
            kind: 'dependency',
            status: 'open',
            deadline_at: null,
            resolved_at: null,
            resolution_json: null,
            payload_json: {
              reason: 'workplanner_dependency',
              workplanner_dependency: {
                schema: 'sara.agent-session-wait.workplanner-dependency.v1',
                workplanner_run_id: workPlannerRunId,
                broker_run_id: childHandoff.broker_run_id,
                evidence_research_run_id: researchRun.id,
                dispatch_id: dispatch.id,
                child_session_id: childSession.id,
                child_run_id: childLoopResult.runId,
              },
            },
          })

          const outbox = new WorkPlannerQueueOutboxService(queue!, runtimeDb)
          queueAdd.mockImplementation(
            async (name: string, data: WorkPlannerJobData, options?: JobsOptions) => {
              const waitAtEnqueue = await runtimeDb
                .selectFrom('agent_session_wait')
                .selectAll()
                .where('tenant_id', '=', parent.tenantId)
                .where('request_id', '=', childWait.request_id)
                .executeTakeFirstOrThrow()
              recoveredQueueCalls.push({ name, data, options, waitAtEnqueue })
              return { id: (options as { jobId?: string } | undefined)?.jobId }
            }
          )

          await runtimeDb
            .updateTable('agent_session_wait')
            .set({
              payload_json: {
                ...originalWaitPayloadRecord,
                workplanner_dependency: {
                  ...originalDependencyBinding,
                  workplanner_run_id: randomUUID(),
                },
              },
            })
            .where('tenant_id', '=', parent.tenantId)
            .where('request_id', '=', childWait.request_id)
            .execute()
          await expect(outbox.recoverPending({ tenantId: parent.tenantId })).resolves.toEqual({
            scanned: 0,
            delivered: 0,
            pending: 0,
          })
          expect(queueAdd).not.toHaveBeenCalled()
          expect(
            await runtimeDb
              .selectFrom('workplanner_queue_intent')
              .select('status')
              .where('tenant_id', '=', parent.tenantId)
              .where('run_id', '=', workPlannerRunId)
              .executeTakeFirstOrThrow()
          ).toEqual({ status: 'pending_dependency' })

          await runtimeDb
            .updateTable('agent_session_wait')
            .set({ payload_json: originalWaitPayload })
            .where('tenant_id', '=', parent.tenantId)
            .where('request_id', '=', childWait.request_id)
            .execute()
          const plannerBeforeCancellationProbe = await runtimeDb
            .selectFrom('workplanner_run')
            .select(['status', 'cancel_requested_at'])
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', workPlannerRunId)
            .executeTakeFirstOrThrow()
          await runtimeDb
            .updateTable('workplanner_run')
            .set({ status: 'cancel_requested', cancel_requested_at: new Date() })
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', workPlannerRunId)
            .execute()
          await expect(outbox.recoverPending({ tenantId: parent.tenantId })).resolves.toEqual({
            scanned: 0,
            delivered: 0,
            pending: 0,
          })
          expect(queueAdd).not.toHaveBeenCalled()
          await runtimeDb
            .updateTable('workplanner_run')
            .set(plannerBeforeCancellationProbe)
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', workPlannerRunId)
            .execute()

          const initialRecovery = await outbox.recoverPending({ tenantId: parent.tenantId })
          expect(initialRecovery).toEqual({ scanned: 1, delivered: 1, pending: 0 })
          expect(queueAdd).toHaveBeenCalledTimes(1)
          const persistedInitialIntent = await runtimeDb
            .selectFrom('workplanner_queue_intent')
            .select([
              'id',
              'status',
              'run_id',
              'user_id',
              'trigger',
              'delivery_attempts',
              'delivered_at',
            ])
            .where('tenant_id', '=', parent.tenantId)
            .where('run_id', '=', workPlannerRunId)
            .executeTakeFirstOrThrow()
          expect(persistedInitialIntent).toMatchObject({
            status: 'delivered',
            run_id: workPlannerRunId,
            user_id: parent.requesterId,
            trigger: 'start',
            delivery_attempts: 1,
            delivered_at: expect.any(Date),
          })
          const expectedQueueJobId = buildWorkPlannerQueueJobId({
            tenantId: parent.tenantId,
            runId: workPlannerRunId,
            continuationSequence: Number(persistedInitialIntent.id),
          })
          expect(recoveredQueueCalls).toHaveLength(1)
          expect(recoveredQueueCalls[0]).toMatchObject({
            name: WORKPLANNER_QUEUE_JOB_NAME,
            data: {
              tenant_id: parent.tenantId,
              user_id: parent.requesterId,
              run_id: workPlannerRunId,
              trigger: 'start',
              continuation_sequence: Number(persistedInitialIntent.id),
              runtime_environment: 'dev',
              ingress_release_sha: testWorktreeBuildCommit,
            },
            options: {
              attempts: 1,
              delay: WORKPLANNER_DEFAULT_CONTINUATION_DELAY_MS,
              jobId: expectedQueueJobId,
            },
            waitAtEnqueue: {
              tenant_id: parent.tenantId,
              request_id: childWait.request_id,
              session_id: childSession.id,
              run_id: childLoopResult.runId,
              kind: 'dependency',
              status: 'open',
              deadline_at: null,
              resolved_at: null,
              resolution_json: null,
              payload_json: {
                reason: 'workplanner_dependency',
                workplanner_dependency: {
                  schema: 'sara.agent-session-wait.workplanner-dependency.v1',
                  workplanner_run_id: workPlannerRunId,
                  broker_run_id: childHandoff.broker_run_id,
                  evidence_research_run_id: researchRun.id,
                  dispatch_id: dispatch.id,
                  child_session_id: childSession.id,
                  child_run_id: childLoopResult.runId,
                },
              },
            },
          })

          queueGetJob = vi
            .spyOn(queue!, 'getJob')
            .mockImplementation(async (jobId) => ({ id: jobId }) as never)
          await expect(outbox.recoverPending({ tenantId: parent.tenantId })).resolves.toEqual({
            scanned: 1,
            delivered: 1,
            pending: 0,
          })
          expect(queueGetJob).toHaveBeenCalledWith(expectedQueueJobId)
          expect(queueAdd).toHaveBeenCalledTimes(1)
          expect(
            await runtimeDb
              .selectFrom('workplanner_queue_intent')
              .select('delivery_attempts')
              .where('tenant_id', '=', parent.tenantId)
              .where('run_id', '=', workPlannerRunId)
              .executeTakeFirstOrThrow()
          ).toEqual({ delivery_attempts: 1 })

          const planner = new WorkPlannerService(runtimeDb)
          let plannerResult: Awaited<ReturnType<typeof planner.processQueuedRun>> | null = null
          for (let invocation = 0; invocation < 8; invocation += 1) {
            plannerResult = await planner.processQueuedRun({
              tenantId: parent.tenantId,
              runId: workPlannerRunId,
              workerId: `isolated-1980-${randomUUID()}`,
              maxParallelism: 1,
              maxNodesPerInvocation: 16,
              leaseMs: 60_000,
              sliceMs: 60_000,
            })
            if (!plannerResult.shouldContinue) break
          }
          expect(plannerResult).not.toBeNull()
          expect(['completed', 'partial']).toContain(plannerResult?.run.status)
          const finalNode = await runtimeDb
            .selectFrom('workplanner_node')
            .select(['status', 'output_json'])
            .where('tenant_id', '=', parent.tenantId)
            .where('run_id', '=', workPlannerRunId)
            .where('node_type', '=', 'final_pack')
            .executeTakeFirstOrThrow()
          expect(finalNode.status).toBe('completed')
          expect(finalNode.output_json).toMatchObject({
            schema: 'sara.evidence-research.final-pack.v2',
            research_run_ref: `evidence_research_run:${researchRun.id}`,
          })

          const followupMessageId = randomUUID()
          await db
            .insertInto('chat_messages')
            .values({
              id: followupMessageId,
              thread_id: parent.threadId,
              role: 'user',
              content: 'Use the completed child result in your reply.',
              reasoning_content: null,
              used_snippets: [],
              sources: [],
              agent_session_id: parent.parentSessionId,
              agent_session_run_id: null,
              chat_turn_id: null,
              ai_context_enabled: true,
              ai_context_toggled_at: null,
              ai_context_toggled_by: null,
              created_at: new Date(),
            })
            .execute()
          const followupTurn = await new ChatTurnLifecycleService(runtimeDb).createOrGet({
            tenantId: parent.tenantId,
            threadId: parent.threadId,
            userMessageId: followupMessageId,
            requestedByUserId: parent.requesterId,
            agentId: parent.ownerEmployeeId,
            agentLoopVersion: 'canonical',
            agentSessionId: parent.parentSessionId,
          })

          const parentSessionBeforeBusy = await runtimeDb
            .selectFrom('agent_session')
            .select(['status', 'active_run_id', 'lock_status', 'session_version'])
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', parent.parentSessionId)
            .executeTakeFirstOrThrow()
          const parentTurnBeforeBusy = await runtimeDb
            .selectFrom('chat_turn')
            .select(['status', 'active_run_id', 'final_message_id'])
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', parent.turnId)
            .executeTakeFirstOrThrow()
          const handoffService = new WorkPlannerChatHandoffService(runtimeDb, planner)
          const busyHandoff = await handoffService.deliverForRun({
            tenantId: parent.tenantId,
            runId: workPlannerRunId,
          })
          expect(busyHandoff.kind).toBe('queued')
          const subprocessResult = await runtimeDb
            .selectFrom('agent_subprocess_result')
            .select([
              'id',
              'terminal_status',
              'outbox_state',
              'blocked_reason',
              'attempt',
              'lease_generation',
              'result_json',
            ])
            .where('tenant_id', '=', parent.tenantId)
            .where('subprocess_id', '=', dispatch.id)
            .executeTakeFirstOrThrow()
          expect(subprocessResult).toMatchObject({
            terminal_status: 'completed',
            outbox_state: 'pending',
            blocked_reason: null,
            result_json: { schema: 'sara.evidence-research.final-pack.v2' },
          })
          expect(
            await runtimeDb
              .selectFrom('workplanner_run')
              .select('status_message')
              .where('tenant_id', '=', parent.tenantId)
              .where('id', '=', workPlannerRunId)
              .executeTakeFirstOrThrow()
          ).toEqual({ status_message: 'waiting_for_chat_thread' })

          // Busy claims are not delivery attempts: they restore the pre-claim attempt value while
          // keeping the lease generation monotonic and the result eligible for a bounded sweep.
          for (let busySweep = 0; busySweep < 10; busySweep += 1) {
            const deferred = await processDueSubprocessResultDeliveries(runtimeDb, {
              tenantId: parent.tenantId,
              resultId: subprocessResult.id,
              now: new Date(Date.now() + 30_000 + busySweep * 2_000),
              leaseOwner: `1985-busy-${busySweep}-${randomUUID()}`,
              limit: 1,
            })
            expect(deferred).toMatchObject({
              deferred: 1,
              delivered: 0,
              deliveryBlocked: 0,
              errors: 0,
            })
          }
          const afterBusySweeps = await runtimeDb
            .selectFrom('agent_subprocess_result')
            .select(['outbox_state', 'blocked_reason', 'attempt', 'lease_generation'])
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', subprocessResult.id)
            .executeTakeFirstOrThrow()
          expect(afterBusySweeps.outbox_state).toBe('pending')
          expect(afterBusySweeps.blocked_reason).toBeNull()
          expect(Number(afterBusySweeps.attempt)).toBe(0)
          expect(Number(afterBusySweeps.lease_generation)).toBeGreaterThan(
            Number(subprocessResult.lease_generation)
          )
          expect(
            await runtimeDb
              .selectFrom('agent_session')
              .select(['status', 'active_run_id', 'lock_status', 'session_version'])
              .where('tenant_id', '=', parent.tenantId)
              .where('id', '=', parent.parentSessionId)
              .executeTakeFirstOrThrow()
          ).toEqual(parentSessionBeforeBusy)
          expect(
            await runtimeDb
              .selectFrom('chat_turn')
              .select(['status', 'active_run_id', 'final_message_id'])
              .where('tenant_id', '=', parent.tenantId)
              .where('id', '=', parent.turnId)
              .executeTakeFirstOrThrow()
          ).toEqual(parentTurnBeforeBusy)

          const terminalDeliveryNow = new Date(Date.now() + 60_000)
          const terminalDeliveryLease = await leaseNextSubprocessDelivery(runtimeDb, {
            tenantId: parent.tenantId,
            resultId: subprocessResult.id,
            leaseOwner: `1985-after-chat-${randomUUID()}`,
            now: terminalDeliveryNow,
            leaseDurationMs: 30_000,
          })
          expect(terminalDeliveryLease).not.toBeNull()
          const receiptRunId = terminalChatSubprocessReceiptRunId({
            tenantId: parent.tenantId,
            dispatchId: dispatch.id,
            resultId: subprocessResult.id,
          })
          const terminalPack = subprocessResult.result_json as Record<string, unknown>
          const terminalReviewIdentity = subprocessReviewedResultIdentity(terminalPack)
          const terminalContent =
            typeof terminalPack.answer === 'string'
              ? normalizeEvidenceResearchDeliveryText(terminalPack.answer)
              : null
          expect(terminalContent).toBeTruthy()
          const terminalSources = workPlannerChatHandoffInternals.messageSourcesFromEvidenceRefs(
            terminalPack.evidence_refs
          )
          const parentContextBlocks = async () =>
            runtimeDb
              .selectFrom('agent_session_context_block')
              .select(['id', 'block_type', 'generation', 'content', 'metadata', 'created_at'])
              .where('tenant_id', '=', parent.tenantId)
              .where('session_id', '=', parent.parentSessionId)
              .orderBy('id', 'asc')
              .execute()
          const parentContextBlocksBeforeReceiptProbes = await parentContextBlocks()
          const callTerminalReceipt = async (
            trx: Transaction<Database>,
            options: {
              now?: Date
              beforeAck?: () => Promise<void>
              resultKind?: string
              reviewRevisionHash?: string
              content?: string
            } = {}
          ) => {
            const currentParent = await trx
              .selectFrom('agent_session')
              .select(['decision_state', 'session_version', 'active_run_id'])
              .where('tenant_id', '=', parent.tenantId)
              .where('id', '=', parent.parentSessionId)
              .executeTakeFirstOrThrow()
            return new ChatTurnLifecycleService(trx).deliverTerminalSubprocessResultInTransaction({
              tenantId: parent.tenantId,
              threadId: parent.threadId,
              requesterUserId: parent.requesterId,
              sessionId: parent.parentSessionId,
              parentRunId: firstParentRun.runId,
              parentSessionVersion: Number(currentParent.session_version),
              expectedParentActiveRunId: currentParent.active_run_id,
              decisionStateBefore: currentParent.decision_state,
              dispatchId: dispatch.id,
              subprocessId: dispatch.id,
              resultId: subprocessResult.id,
              resultKind: options.resultKind ?? terminalReviewIdentity.result_kind,
              reviewRevisionHash:
                options.reviewRevisionHash ?? terminalReviewIdentity.review_revision_hash,
              terminalStatus: 'completed',
              businessDeliveryIdentity: terminalDeliveryLease!.businessDeliveryIdentity,
              deliveryLeaseOwner: terminalDeliveryLease!.lease.owner,
              deliveryLeaseGeneration: terminalDeliveryLease!.lease.generation,
              childSessionId: childSession.id,
              childRunId: childLoopResult.runId,
              brokerRunId: String(childHandoff.broker_run_id),
              evidenceResearchRunId: researchRun.id,
              workPlannerRunId,
              content: options.content ?? terminalContent!,
              sources: terminalSources,
              now: options.now ?? terminalDeliveryNow,
              ...(options.beforeAck ? { beforeAck: options.beforeAck } : {}),
            })
          }
          const expectReceiptProbeRolledBack = async () => {
            expect(
              await runtimeDb
                .selectFrom('agent_session_run')
                .select('id')
                .where('tenant_id', '=', parent.tenantId)
                .where('id', '=', receiptRunId)
                .executeTakeFirst()
            ).toBeUndefined()
            expect(
              await runtimeDb
                .selectFrom('chat_messages')
                .select('id')
                .where('agent_session_run_id', '=', receiptRunId)
                .execute()
            ).toHaveLength(0)
            expect(
              await runtimeDb
                .selectFrom('agent_session_pending_event')
                .select('id')
                .where('tenant_id', '=', parent.tenantId)
                .where('session_id', '=', parent.parentSessionId)
                .where('dedupe_key', '=', `subprocess.result:${subprocessResult.id}`)
                .executeTakeFirst()
            ).toBeUndefined()
            expect(
              await runtimeDb
                .selectFrom('evidence_research_run')
                .select('final_message_id')
                .where('tenant_id', '=', parent.tenantId)
                .where('id', '=', researchRun.id)
                .executeTakeFirstOrThrow()
            ).toEqual({ final_message_id: null })
            const unchangedOutbox = await runtimeDb
              .selectFrom('agent_subprocess_result')
              .select(['outbox_state', 'blocked_reason', 'lease_owner', 'lease_generation'])
              .where('tenant_id', '=', parent.tenantId)
              .where('id', '=', subprocessResult.id)
              .executeTakeFirstOrThrow()
            expect(unchangedOutbox).toMatchObject({
              outbox_state: 'delivering',
              blocked_reason: null,
              lease_owner: terminalDeliveryLease!.lease.owner,
            })
            expect(Number(unchangedOutbox.lease_generation)).toBe(
              terminalDeliveryLease!.lease.generation
            )
            expect(await parentContextBlocks()).toEqual(parentContextBlocksBeforeReceiptProbes)
          }
          const inaccessibleTenantId = randomUUID()
          await ensureTenant(db, inaccessibleTenantId)
          tenantIds.push(inaccessibleTenantId)
          await sql`
            UPDATE public.user_profiles
            SET tenant_id = ${inaccessibleTenantId}::uuid
            WHERE tenant_id = ${parent.tenantId}::uuid
              AND user_id = ${parent.requesterId}::uuid
          `.execute(db)
          let accessLossOutcome:
            | Awaited<
                ReturnType<ChatTurnLifecycleService['deliverTerminalSubprocessResultInTransaction']>
              >
            | undefined
          try {
            const rollbackAccessLoss = 'ROLLBACK_REQUESTER_ACCESS_LOSS_PROBE'
            await expect(
              runtimeDb.transaction().execute(async (trx) => {
                // An active queued turn must not prevent the inaccessible owner's durable inbox
                // receipt; this transaction is intentionally rolled back after observing it.
                await trx
                  .updateTable('chat_turn')
                  .set({ status: 'queued' })
                  .where('tenant_id', '=', parent.tenantId)
                  .where('id', '=', followupTurn.id)
                  .execute()
                accessLossOutcome = await callTerminalReceipt(trx)
                throw new Error(rollbackAccessLoss)
              })
            ).rejects.toThrow(rollbackAccessLoss)
            expect(accessLossOutcome).toMatchObject({
              kind: 'owner_inbox_only',
              receipt: { outcome: 'owner_inbox_only', reason: 'requester_access_unavailable' },
            })
          } finally {
            await sql`
              UPDATE public.user_profiles
              SET tenant_id = ${parent.tenantId}::uuid
              WHERE tenant_id = ${inaccessibleTenantId}::uuid
                AND user_id = ${parent.requesterId}::uuid
            `.execute(db)
          }
          await expectReceiptProbeRolledBack()

          const rollbackDeletedThread = 'ROLLBACK_DELETED_THREAD_PROBE'
          let deletedThreadOutcome:
            | Awaited<
                ReturnType<ChatTurnLifecycleService['deliverTerminalSubprocessResultInTransaction']>
              >
            | undefined
          await expect(
            runtimeDb.transaction().execute(async (trx) => {
              await trx
                .deleteFrom('chat_threads')
                .where('tenant_id', '=', parent.tenantId)
                .where('id', '=', parent.threadId)
                .execute()
              deletedThreadOutcome = await callTerminalReceipt(trx)
              throw new Error(rollbackDeletedThread)
            })
          ).rejects.toThrow(rollbackDeletedThread)
          expect(deletedThreadOutcome).toMatchObject({
            kind: 'owner_inbox_only',
            receipt: { outcome: 'owner_inbox_only', reason: 'thread_unavailable' },
          })
          await expectReceiptProbeRolledBack()

          let beforeAckReached = false
          await expect(
            runtimeDb.transaction().execute(async (trx) => {
              await trx
                .updateTable('chat_turn')
                .set({ status: 'completed' })
                .where('tenant_id', '=', parent.tenantId)
                .where('id', '=', followupTurn.id)
                .execute()
              return callTerminalReceipt(trx, {
                beforeAck: async () => {
                  beforeAckReached = true
                  throw new Error('TEST_BEFORE_ACK_CRASH_BOUNDARY')
                },
              })
            })
          ).rejects.toThrow('TEST_BEFORE_ACK_CRASH_BOUNDARY')
          expect(beforeAckReached).toBe(true)
          await expectReceiptProbeRolledBack()

          let staleLeaseBoundaryReached = false
          await expect(
            runtimeDb.transaction().execute(async (trx) => {
              await trx
                .updateTable('chat_turn')
                .set({ status: 'completed' })
                .where('tenant_id', '=', parent.tenantId)
                .where('id', '=', followupTurn.id)
                .execute()
              return callTerminalReceipt(trx, {
                beforeAck: async () => {
                  staleLeaseBoundaryReached = true
                  await trx
                    .updateTable('agent_session_run')
                    .set({
                      lease_expires_at: sql<Date>`statement_timestamp() - interval '1 second'`,
                    })
                    .where('tenant_id', '=', parent.tenantId)
                    .where('session_id', '=', parent.parentSessionId)
                    .where('id', '=', receiptRunId)
                    .executeTakeFirstOrThrow()
                },
              })
            })
          ).rejects.toMatchObject({
            name: 'RunLeaseLostError',
            code: 'RUN_LEASE_LOST',
          })
          expect(staleLeaseBoundaryReached).toBe(true)
          await expectReceiptProbeRolledBack()

          await runtimeDb.transaction().execute(async (trx) =>
            deferBusyChatSubprocessDeliveryInTransaction(trx, {
              tenantId: parent.tenantId,
              resultId: subprocessResult.id,
              leaseOwner: terminalDeliveryLease!.lease.owner,
              leaseGeneration: terminalDeliveryLease!.lease.generation,
              observedAt: terminalDeliveryNow,
            })
          )
          const attemptAfterLeaseDeferral = await runtimeDb
            .selectFrom('agent_subprocess_result')
            .select(['outbox_state', 'attempt'])
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', subprocessResult.id)
            .executeTakeFirstOrThrow()
          expect(attemptAfterLeaseDeferral).toMatchObject({ outbox_state: 'pending', attempt: 0 })

          // This is an explicit later owner turn, not a model follow-up for the child result.
          const followup = await executeCanonicalAgentLoop(
            {
              ...parentInput,
              chatTurnId: followupTurn.id,
              chatSourceMessageId: followupMessageId,
              reason: 'explicit isolated parent re-entry after child handoff',
            },
            runtimeDb
          )
          expect(followup.status).toBe('completed')
          expect(parentChatCalls).toBe(3)
          const parentSessionAfterFollowup = await runtimeDb
            .selectFrom('agent_session')
            .select(['status', 'active_run_id', 'lock_status', 'session_version'])
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', parent.parentSessionId)
            .executeTakeFirstOrThrow()
          expect(parentSessionAfterFollowup).toMatchObject({
            status: 'completed',
            active_run_id: null,
            lock_status: 'idle',
          })
          const modelCallsBeforeChildDelivery = parentChatCalls

          const transientFailureNow = new Date(terminalDeliveryNow.getTime() + 2_000)
          let transientBoundaryReached = false
          const failedSweep = await processDueSubprocessResultDeliveries(runtimeDb, {
            tenantId: parent.tenantId,
            resultId: subprocessResult.id,
            now: transientFailureNow,
            leaseOwner: `1985-transient-failure-${randomUUID()}`,
            limit: 1,
            killBoundary: {
              checkpoint: async ({ checkpoint }) => {
                if (checkpoint === 'after_business_delivery_before_outbox_ack') {
                  transientBoundaryReached = true
                  throw new Error('TEST_TRANSIENT_DELIVERY_FAILURE')
                }
              },
            },
          })
          expect(transientBoundaryReached).toBe(true)
          expect(failedSweep).toMatchObject({
            scanned: 1,
            leased: 1,
            delivered: 0,
            deliveryBlocked: 0,
            retried: 1,
            errors: 1,
          })
          const persistedTransientFailure = await runtimeDb
            .selectFrom('agent_subprocess_result')
            .select(['outbox_state', 'blocked_reason', 'attempt'])
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', subprocessResult.id)
            .executeTakeFirstOrThrow()
          expect(persistedTransientFailure).toMatchObject({
            outbox_state: 'pending',
            blocked_reason: null,
            attempt: 1,
          })

          const successfulDeliveryNow = new Date(transientFailureNow.getTime() + 2_000)
          const terminalDelivery = await processDueSubprocessResultDeliveries(runtimeDb, {
            tenantId: parent.tenantId,
            resultId: subprocessResult.id,
            now: successfulDeliveryNow,
            leaseOwner: `1985-after-transient-failure-${randomUUID()}`,
            limit: 1,
          })
          expect(terminalDelivery).toMatchObject({
            scanned: 1,
            leased: 1,
            delivered: 1,
            deliveryBlocked: 0,
            errors: 0,
          })
          const postDeliverySweep = await processDueSubprocessResultDeliveries(runtimeDb, {
            tenantId: parent.tenantId,
            resultId: subprocessResult.id,
            now: new Date(successfulDeliveryNow.getTime() + 60_000),
            leaseOwner: `1985-after-delivery-replay-${randomUUID()}`,
            limit: 1,
          })
          expect(postDeliverySweep).toMatchObject({ scanned: 0, delivered: 0, deliveryBlocked: 0 })
          expect(parentChatCalls).toBe(modelCallsBeforeChildDelivery)
          const handoff = await handoffService.deliverForRun({
            tenantId: parent.tenantId,
            runId: workPlannerRunId,
          })
          expect(handoff.kind).toBe('already_delivered')

          const persistedParentSession = await runtimeDb
            .selectFrom('agent_session')
            .select(['status', 'active_run_id', 'lock_status', 'session_version'])
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', parent.parentSessionId)
            .executeTakeFirstOrThrow()
          const persistedParentTurn = await runtimeDb
            .selectFrom('chat_turn')
            .select(['status', 'active_run_id', 'final_message_id'])
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', parent.turnId)
            .executeTakeFirstOrThrow()
          const deliveredResult = await runtimeDb
            .selectFrom('agent_subprocess_result')
            .select([
              'id',
              'terminal_status',
              'outbox_state',
              'blocked_reason',
              'attempt',
              'result_json',
            ])
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', subprocessResult.id)
            .executeTakeFirstOrThrow()
          expect(persistedParentSession).toEqual(parentSessionAfterFollowup)
          expect(persistedParentTurn).toEqual(parentTurnBeforeBusy)
          expect(deliveredResult).toMatchObject({
            terminal_status: 'completed',
            outbox_state: 'delivered',
            blocked_reason: null,
            result_json: { schema: 'sara.evidence-research.final-pack.v2' },
          })
          expect(Number(deliveredResult.attempt)).toBe(2)

          const receiptRows = await runtimeDb
            .selectFrom('agent_session_run')
            .select([
              'id',
              'stop_reason',
              'error_json',
              'model_id',
              'policy_id',
              'prompt_hash',
              'tool_scope_hash',
              'tool_scope_snapshot_json',
            ])
            .where('tenant_id', '=', parent.tenantId)
            .where('session_id', '=', parent.parentSessionId)
            .where(
              sql<boolean>`tool_scope_snapshot_json->'delivery_receipt'->>'result_id' = ${subprocessResult.id}`
            )
            .execute()
          expect(receiptRows).toHaveLength(1)
          const receiptRun = receiptRows[0]!
          const receiptScope = receiptRun.tool_scope_snapshot_json as Record<string, unknown>
          const receipt = chatSubprocessResultDeliveryReceiptSchema.parse(
            receiptScope.delivery_receipt
          )
          expect(receipt).toMatchObject({
            schema: 'sara.chat-subprocess-result-delivery-receipt.v1',
            outcome: 'assistant_message',
            reason: null,
            tenant_id: parent.tenantId,
            thread_id: parent.threadId,
            requester_user_id: parent.requesterId,
            dispatch_id: dispatch.id,
            result_id: subprocessResult.id,
            result_kind: terminalReviewIdentity.result_kind,
            review_revision_hash: terminalReviewIdentity.review_revision_hash,
            parent_session_id: parent.parentSessionId,
            parent_run_id: firstParentRun.runId,
            parent_active_run_id: null,
            child_session_id: childSession.id,
            child_run_id: childLoopResult.runId,
            evidence_research_run_id: researchRun.id,
            workplanner_run_id: workPlannerRunId,
            message_id: expect.any(String),
          })
          expect(receiptScope).toMatchObject({ source_type: 'chat', tools: [] })
          expect(receiptRun).toMatchObject({
            stop_reason: 'final',
            error_json: null,
            model_id: null,
            policy_id: null,
            prompt_hash: null,
          })
          const sameRevisionReplay = await runtimeDb
            .transaction()
            .execute((trx) => callTerminalReceipt(trx))
          expect(sameRevisionReplay).toMatchObject({
            kind: 'assistant_message',
            receipt,
            message: { id: receipt.message_id, content: terminalContent },
          })
          const changedText = `${terminalContent} changed`
          await expect(
            runtimeDb
              .transaction()
              .execute((trx) => callTerminalReceipt(trx, { content: changedText }))
          ).rejects.toThrow('CHAT_SUBPROCESS_DELIVERY_MESSAGE_CONFLICT')
          const changedRevisionIdentity = subprocessReviewedResultIdentity({
            ...terminalPack,
            evidence_refs: [...(terminalPack.evidence_refs as unknown[]), 'email:revision-2'],
          })
          await expect(
            runtimeDb.transaction().execute((trx) =>
              callTerminalReceipt(trx, {
                reviewRevisionHash: changedRevisionIdentity.review_revision_hash,
              })
            )
          ).rejects.toThrow('CHAT_SUBPROCESS_DELIVERY_RECEIPT_CONFLICT')
          await expect(
            runtimeDb.transaction().execute((trx) =>
              callTerminalReceipt(trx, {
                resultKind: `${terminalReviewIdentity.result_kind}.changed`,
              })
            )
          ).rejects.toThrow('CHAT_SUBPROCESS_DELIVERY_RECEIPT_CONFLICT')
          const receiptMessages = await runtimeDb
            .selectFrom('chat_messages')
            .select(['id', 'thread_id', 'role', 'agent_session_run_id', 'chat_turn_id'])
            .where('agent_session_run_id', '=', receiptRun.id)
            .execute()
          expect(receiptMessages).toEqual([
            expect.objectContaining({
              id: receipt.message_id,
              thread_id: parent.threadId,
              role: 'assistant',
              agent_session_run_id: receiptRun.id,
              chat_turn_id: null,
            }),
          ])
          const researchProjection = await runtimeDb
            .selectFrom('evidence_research_run')
            .select(['handoff_message_id', 'final_message_id'])
            .where('tenant_id', '=', parent.tenantId)
            .where('id', '=', researchRun.id)
            .executeTakeFirstOrThrow()
          expect(researchProjection.final_message_id).toBe(receipt.message_id)
          expect(researchProjection.handoff_message_id).toBeTruthy()
          expect(researchProjection.handoff_message_id).not.toBe(receipt.message_id)
          const runCardAttachments = await runtimeDb
            .selectFrom('chat_message_attachments as attachment')
            .innerJoin('chat_messages as message', 'message.id', 'attachment.message_id')
            .select([
              'attachment.message_id',
              'attachment.type',
              'attachment.ref_id',
              'message.thread_id',
              'message.role',
            ])
            .where('attachment.tenant_id', '=', parent.tenantId)
            .where('attachment.type', '=', 'evidence_research')
            .where('attachment.ref_id', '=', researchRun.id)
            .where('message.thread_id', '=', parent.threadId)
            .execute()
          expect(runCardAttachments).toEqual([
            {
              message_id: researchProjection.handoff_message_id,
              type: 'evidence_research',
              ref_id: researchRun.id,
              thread_id: parent.threadId,
              role: 'system',
            },
          ])

          const pendingEvent = await runtimeDb
            .selectFrom('agent_session_pending_event')
            .select(['processed_at', 'event_payload'])
            .where('tenant_id', '=', parent.tenantId)
            .where('session_id', '=', parent.parentSessionId)
            .where('event_type', '=', SUBPROCESS_RESULT_PENDING_EVENT_TYPE)
            .where('dedupe_key', '=', `subprocess.result:${subprocessResult.id}`)
            .executeTakeFirstOrThrow()
          expect(pendingEvent).toMatchObject({
            processed_at: expect.any(Date),
            event_payload: {
              subprocess_ref: { ref_kind: 'subprocess', ref_id: dispatch.id },
              result_ref: { ref_kind: 'subprocess_result', ref_id: subprocessResult.id },
              terminal_status: 'completed',
            },
          })
        }
      )
    } finally {
      profiledAiFactorySpy?.mockRestore()
      aiFactorySpy?.mockRestore()
      queueGetJob?.mockRestore()
      queueAdd?.mockRestore()
      if (queue) await queue.close().catch(() => undefined)
      await closeRedisConnection().catch(() => undefined)
      env.TOOL_BROKER_ENABLED = runtimeFlags.TOOL_BROKER_ENABLED
      env.TOOL_BROKER_CONNECTOR_READS_ENABLED = runtimeFlags.TOOL_BROKER_CONNECTOR_READS_ENABLED
      env.CHAT_TOOL_INTENT_RESOLVER_ENABLED = runtimeFlags.CHAT_TOOL_INTENT_RESOLVER_ENABLED
      env.TOOL_BROKER_SESSIONS_ENABLED = runtimeFlags.TOOL_BROKER_SESSIONS_ENABLED
      env.CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED =
        runtimeFlags.CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED
      env.WORKPLANNER_RESEARCH_ENABLED = runtimeFlags.WORKPLANNER_RESEARCH_ENABLED
      env.REDIS_URL = runtimeFlags.REDIS_URL
      if (priorApiKeyKeyringPath === undefined) {
        delete process.env.API_KEY_ENCRYPTION_KEYRING_FILE
      } else {
        process.env.API_KEY_ENCRYPTION_KEYRING_FILE = priorApiKeyKeyringPath
      }
      if (priorLegacyKeyringBridge === undefined) {
        delete process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE
      } else {
        process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE = priorLegacyKeyringBridge
      }
      if (keyringDirectory) rmSync(keyringDirectory, { recursive: true, force: true })
      await runtimeDb.destroy()
    }
  }, 240_000)

  describe('spawn port', () => {
    it('pins Chat spawn journals to the exact Chat write Hat order, never the employee Hat fallback', async () => {
      const parent = await seedEvidenceResearchChatParent(db)
      tenantIds.push(parent.tenantId)
      const command = {
        tenantId: parent.tenantId,
        ownerEmployeeId: parent.ownerEmployeeId,
        sessionId: parent.parentSessionId,
        expectedSessionVersion: 1,
        runId: parent.parentRunId,
        runLeaseOwner: parent.runLeaseOwner,
        runLeaseGeneration: parent.runLeaseGeneration,
        stepId: parent.parentStepId,
        toolCallId: parent.toolCallId,
        request: {} as never,
      }
      const load = () =>
        db
          .transaction()
          .execute((trx) => loadSubprocessParentServerOwnedStateInTransaction(trx, command))

      // Chat's persisted run has no server-pinned active_hat_id. With a null thread Hat, the
      // canonical Chat write path uses tenant Unassigned, even though the employee has a Hat.
      const unassignedState = await load()
      const unassigned = await db
        .selectFrom('hats')
        .select('id')
        .where('tenant_id', '=', parent.tenantId)
        .where('name', '=', 'Unassigned')
        .executeTakeFirstOrThrow()
      expect(unassignedState?.ownerHatId).toBe(unassigned.id)
      expect(unassignedState?.ownerHatId).not.toBe(parent.hatId)

      const threadHatId = randomUUID()
      const now = new Date()
      await db
        .insertInto('hats')
        .values({
          id: threadHatId,
          tenant_id: parent.tenantId,
          name: 'Chat thread scope',
          description: 'Thread-authoritative Chat Hat fixture.',
          links: {},
          icon: 'test',
          color: '#005f5b',
          sort_order: 2,
          prompt_fragment: null,
          is_default: false,
          is_system: false,
          created_at: now,
          updated_at: now,
        } as never)
        .execute()
      await db
        .updateTable('chat_threads')
        .set({ hat_id: threadHatId })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.threadId)
        .execute()
      expect((await load())?.ownerHatId).toBe(threadHatId)

      const foreignParent = await seedEvidenceResearchChatParent(db)
      tenantIds.push(foreignParent.tenantId)
      await db
        .updateTable('agent_session')
        .set({ source_entity_id: foreignParent.threadId })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.parentSessionId)
        .execute()
      expect(await load()).toBeNull()
    })

    it('refuses a Chat run whose requester is not the exact source-thread owner before Hat fallback', async () => {
      const parent = await seedEvidenceResearchChatParent(db)
      tenantIds.push(parent.tenantId)
      const otherRequester = await seedHumanActor(db, parent.tenantId)
      const before = await db
        .selectFrom('hats')
        .select('id')
        .where('tenant_id', '=', parent.tenantId)
        .where('name', '=', 'Unassigned')
        .execute()
      await db
        .updateTable('chat_turn')
        .set({ requested_by_user_id: otherRequester.userId })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.turnId)
        .execute()
      const state = await db.transaction().execute((trx) =>
        loadSubprocessParentServerOwnedStateInTransaction(trx, {
          tenantId: parent.tenantId,
          ownerEmployeeId: parent.ownerEmployeeId,
          sessionId: parent.parentSessionId,
          expectedSessionVersion: 1,
          runId: parent.parentRunId,
          runLeaseOwner: parent.runLeaseOwner,
          runLeaseGeneration: parent.runLeaseGeneration,
          stepId: parent.parentStepId,
          toolCallId: parent.toolCallId,
          request: {} as never,
        })
      )
      const after = await db
        .selectFrom('hats')
        .select('id')
        .where('tenant_id', '=', parent.tenantId)
        .where('name', '=', 'Unassigned')
        .execute()
      expect(state).toBeNull()
      expect(after).toHaveLength(before.length)
    })

    it('spawns a ready Chat child with immutable research DAG refs and rejects a foreign tenant or not-ready gate without writes', async () => {
      const parent = await seedEvidenceResearchChatParent(db)
      tenantIds.push(parent.tenantId)
      const contextPolicyId = randomUUID()
      const policyCreatedAt = new Date()
      await db
        .insertInto('ai_policy')
        .values({
          id: contextPolicyId,
          tenant_id: parent.tenantId,
          name: 'Chat task-create context fixture',
          description: 'Tenant-scoped policy required by the canonical agent context resolver.',
          allowed_tools: sql`${JSON.stringify(['task_create'])}::jsonb`,
          data_scope: {},
          approval_rules: {},
          rate_limits: {},
          type: 'custom',
          is_default: false,
          is_system: false,
          created_at: policyCreatedAt,
          updated_at: policyCreatedAt,
        } as never)
        .execute()
      await db
        .updateTable('agent')
        .set({ policy_id: contextPolicyId })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.ownerEmployeeId)
        .execute()
      const chatWrite = await runWithDatabaseTenantContext(
        {
          tenantId: parent.tenantId,
          userId: parent.requesterId,
          tenantRole: 'user',
          isPlatformAdmin: false,
        },
        async () => {
          const taskCreatePayload = { title: 'Canonical Chat task-create fixture' }
          const context = await resolveCoreContext({
            source: 'chat',
            lane: 'execution',
            tenant_id: parent.tenantId,
            actor: { type: 'agent', id: parent.ownerEmployeeId },
            principal_type: 'agent',
            principal_id: parent.ownerEmployeeId,
            active_hat_id: null,
            raw_intent: { intent: 'tasks.create', payload: taskCreatePayload },
          })
          const actionLogId = await createActionLogEntry({
            context,
            source: 'chat',
            trace_id: randomUUID(),
            idempotency_key: `chat-hat-parity-${randomUUID()}`,
            intent_json: {
              intent: 'tasks.create',
              payload: taskCreatePayload,
            },
            plan_json: null,
            result_json: { status: 'success', task_id: randomUUID() } as never,
            status: 'success',
          })
          return { actionLogId, hatId: context.hat_id }
        }
      )
      await db
        .insertInto('agent_session_step')
        .values({
          id: randomUUID(),
          session_id: parent.parentSessionId,
          run_id: parent.parentRunId,
          tenant_id: parent.tenantId,
          step_index: 0,
          tool_call_id: `task-create-${randomUUID()}`,
          tool_key: 'task_create',
          handler_kind: 'native',
          input_json: { title: 'Canonical Chat task-create fixture' },
          normalized_input_json: { title: 'Canonical Chat task-create fixture' },
          result_json: { task_id: randomUUID() },
          result_status: 'success',
          latency_ms: 0,
          token_usage_input: null,
          token_usage_output: null,
          action_log_id: chatWrite.actionLogId,
          error_json: null,
          created_at: new Date(),
        } as never)
        .execute()
      const command = {
        tenantId: parent.tenantId,
        ownerEmployeeId: parent.ownerEmployeeId,
        sessionId: parent.parentSessionId,
        expectedSessionVersion: 1,
        runId: parent.parentRunId,
        runLeaseOwner: parent.runLeaseOwner,
        runLeaseGeneration: parent.runLeaseGeneration,
        stepId: parent.parentStepId,
        toolCallId: parent.toolCallId,
        request: {
          objective: 'Bound research from the authenticated Chat parent.',
          expected_output_schema_json: { type: 'object' },
          context_refs: [EVIDENCE_RESEARCH_CHILD_SELECTOR_REF],
          evidence_refs: [],
          allowed_tools: ['evidence_research_start'],
          denied_tools: [],
          data_scopes: [],
          write_scopes: [],
          budget_requested: {
            input_tokens: 100,
            output_tokens: 100,
            tool_calls: 2,
            cost_micros: 100,
          },
          deadline_at: new Date(Date.now() + 600_000).toISOString(),
        },
      }
      const notReady = await subprocessAuthority({ creationReady: false }).execute({
        type: SUBPROCESS_SPAWN_INTENT,
        command,
      })
      expect(notReady.status).toBe('rejected')
      if (notReady.status === 'rejected') {
        expect(notReady.message).toContain(GUARD_MESSAGE_FRAGMENT)
      }
      const foreignTenantId = randomUUID()
      await ensureTenant(db, foreignTenantId)
      tenantIds.push(foreignTenantId)
      const ready = subprocessAuthority({ creationReady: true })
      const foreign = await ready.execute({
        type: SUBPROCESS_SPAWN_INTENT,
        command: { ...command, tenantId: foreignTenantId },
      })
      expect(foreign.status).toBe('rejected')
      const before = await db
        .selectFrom('agent_subprocess_dispatch')
        .select('id')
        .where('tenant_id', 'in', [parent.tenantId, foreignTenantId])
        .execute()
      expect(before).toEqual([])

      const spawned = await ready.execute({ type: SUBPROCESS_SPAWN_INTENT, command })
      expect(spawned.status).toBe('accepted')
      if (spawned.status !== 'accepted') return
      const [chatWriteJournal, spawnJournal] = await Promise.all([
        db
          .selectFrom('action_log')
          .select(['tenant_id', 'hat_id'])
          .where('tenant_id', '=', parent.tenantId)
          .where('id', '=', chatWrite.actionLogId)
          .executeTakeFirstOrThrow(),
        db
          .selectFrom('action_log')
          .select(['tenant_id', 'hat_id'])
          .where('tenant_id', '=', parent.tenantId)
          .where('id', '=', spawned.actionLogId)
          .executeTakeFirstOrThrow(),
      ])
      expect(chatWriteJournal.hat_id).toBe(chatWrite.hatId)
      expect(spawnJournal).toEqual(chatWriteJournal)
      const dispatch = await db
        .selectFrom('agent_subprocess_dispatch')
        .select(['parent_session_id', 'parent_run_id', 'child_session_id', 'context_refs_json'])
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', spawned.dispatchId)
        .executeTakeFirstOrThrow()
      expect(dispatch).toMatchObject({
        parent_session_id: parent.parentSessionId,
        parent_run_id: parent.parentRunId,
        child_session_id: spawned.childSessionId,
        context_refs_json: expect.arrayContaining([
          EVIDENCE_RESEARCH_CHILD_SELECTOR_REF,
          { ref_type: 'source_chat_turn', ref_id: parent.turnId },
          { ref_type: 'capability_graph_snapshot', ref_id: parent.graphSnapshotId },
        ]),
      })
      expect(command.request.context_refs).toEqual([EVIDENCE_RESEARCH_CHILD_SELECTOR_REF])
      const child = await db
        .selectFrom('agent_session')
        .select(['session_type', 'source_entity_type', 'source_entity_id', 'agent_id'])
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', spawned.childSessionId)
        .executeTakeFirstOrThrow()
      expect(child).toMatchObject({
        session_type: 'research',
        source_entity_type: 'agent_subprocess_dispatch',
        source_entity_id: spawned.dispatchId,
        agent_id: parent.ownerEmployeeId,
      })
    })

    it('pins an exact authenticated Chat requester, turn and graph into server-owned child refs only', async () => {
      const parent = await seedEvidenceResearchChatParent(db)
      tenantIds.push(parent.tenantId)
      const command = {
        tenantId: parent.tenantId,
        ownerEmployeeId: parent.ownerEmployeeId,
        sessionId: parent.parentSessionId,
        expectedSessionVersion: 1,
        runId: parent.parentRunId,
        runLeaseOwner: parent.runLeaseOwner,
        runLeaseGeneration: parent.runLeaseGeneration,
        stepId: parent.parentStepId,
        toolCallId: parent.toolCallId,
        request: {} as never,
      }
      const load = () =>
        db
          .transaction()
          .execute((trx) => loadSubprocessParentPolicyBudgetStateInTransaction(trx, command))

      const bound = await load()
      expect(bound?.evidenceResearchParentBinding).toEqual({
        sourceChatTurnId: parent.turnId,
        requestedByUserId: parent.requesterId,
        capabilityGraphSnapshotId: parent.graphSnapshotId,
      })
      expect(bound?.parentAuthority.allowed_tools).toContain('evidence_research_start')
      expect(bound?.parentContextRefs).toEqual(
        expect.arrayContaining([
          {
            ref_type: 'capability',
            ref_id: 'workspace.evidence-research',
            version_ref: '2.0.0',
          },
          { ref_type: 'source_chat_turn', ref_id: parent.turnId },
          { ref_type: 'capability_graph_snapshot', ref_id: parent.graphSnapshotId },
        ])
      )

      await db
        .updateTable('agent_session_run')
        .set({
          tool_scope_snapshot_json: {
            semantic_broker_surface: {
              capability_refs: [{ id: 'workspace.evidence-research', version: '2.0.0' }],
            },
          },
        })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.parentRunId)
        .execute()
      const missingGraph = await load()
      expect(missingGraph?.evidenceResearchParentBinding).toBeNull()
      expect(missingGraph?.parentContextRefs).not.toEqual(
        expect.arrayContaining([
          { ref_type: 'source_chat_turn', ref_id: parent.turnId },
          { ref_type: 'capability_graph_snapshot', ref_id: parent.graphSnapshotId },
        ])
      )

      await db
        .updateTable('agent_session_run')
        .set({
          tool_scope_snapshot_json: {
            semantic_broker_surface: {
              capability_graph_snapshot_id: parent.graphSnapshotId,
              capability_refs: [{ id: 'workspace.evidence-research', version: '2.0.0' }],
            },
          },
        })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.parentRunId)
        .execute()
      await db
        .updateTable('chat_turn')
        .set({ thread_id: parent.alternateThreadId })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.turnId)
        .execute()
      const mismatchedTurn = await load()
      expect(mismatchedTurn?.evidenceResearchParentBinding).toBeNull()
      expect(mismatchedTurn?.parentContextRefs).not.toEqual(
        expect.arrayContaining([
          { ref_type: 'source_chat_turn', ref_id: parent.turnId },
          { ref_type: 'capability_graph_snapshot', ref_id: parent.graphSnapshotId },
        ])
      )
    })

    it('uses only the assigned Task hat when the employee hat is absent', async () => {
      const parent = await seedParent(db)
      tenantIds.push(parent.tenantId)
      const taskId = randomUUID()
      await db
        .insertInto('task')
        .values({
          id: taskId,
          tenant_id: parent.tenantId,
          hat_id: parent.hatId,
          title: 'Subprocess Task hat authority',
          status: 'in_progress',
          priority: 'medium',
          assigned_agent_id: parent.ownerEmployeeId,
          agent_loop_version: 'canonical',
        } as never)
        .execute()
      await db
        .updateTable('agent_session')
        .set({ source_entity_id: taskId })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.parentSessionId)
        .execute()
      await db
        .updateTable('agent')
        .set({ hat_id: null })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.ownerEmployeeId)
        .execute()

      const command = {
        tenantId: parent.tenantId,
        ownerEmployeeId: parent.ownerEmployeeId,
        sessionId: parent.parentSessionId,
        expectedSessionVersion: 1,
        runId: parent.parentRunId,
        runLeaseOwner: parent.runLeaseOwner,
        runLeaseGeneration: parent.runLeaseGeneration,
        stepId: parent.parentStepId,
        toolCallId: parent.toolCallId,
        request: {} as never,
      }
      const load = () =>
        db
          .transaction()
          .execute((trx) => loadSubprocessParentServerOwnedStateInTransaction(trx, command))

      expect((await load())?.ownerHatId).toBe(parent.hatId)
      await db
        .updateTable('task')
        .set({ assigned_agent_id: null })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', taskId)
        .execute()
      expect(await load()).toBeNull()
      await db
        .updateTable('agent_session')
        .set({ source_entity_type: 'chat_thread' })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.parentSessionId)
        .execute()
      expect(await load()).toBeNull()
    })

    it('arm 1 (port-level): persists a real dispatch row, real child session, and correlates the parent step', async () => {
      const parent = await seedParent(db)
      tenantIds.push(parent.tenantId)

      const state = await db.transaction().execute((trx) =>
        loadSubprocessParentServerOwnedStateInTransaction(trx, {
          tenantId: parent.tenantId,
          ownerEmployeeId: parent.ownerEmployeeId,
          sessionId: parent.parentSessionId,
          expectedSessionVersion: 1,
          runId: parent.parentRunId,
          runLeaseOwner: parent.runLeaseOwner,
          runLeaseGeneration: parent.runLeaseGeneration,
          stepId: parent.parentStepId,
          toolCallId: parent.toolCallId,
          request: {} as never,
        })
      )
      expect(state).not.toBeNull()
      expect(state?.ownerHatId).toBe(parent.hatId)

      const dispatchId = randomUUID()
      const childSessionId = randomUUID()
      const actionLogId = randomUUID()
      const now = new Date()
      const action = {
        type: 'subprocess.spawn' as const,
        envelope: {
          schema_version: 'agent_subprocess.v1' as const,
          tenant_id: parent.tenantId,
          owner_employee_id: parent.ownerEmployeeId,
          principal: { principal_type: 'agent' as const, principal_id: parent.ownerEmployeeId },
          reporting_target: {
            target_type: 'owner_parent_session' as const,
            session_id: parent.parentSessionId,
          },
          lineage: {
            root_session_id: parent.parentSessionId,
            parent_session_id: parent.parentSessionId,
            parent_run_id: parent.parentRunId,
            parent_step_id: parent.parentStepId,
            parent_tool_call_id: parent.toolCallId,
            dispatch_id: dispatchId,
            subprocess_id: dispatchId,
            child_session_id: childSessionId,
          },
          objective: 'Prove the spawn port persists real rows.',
          expected_output_schema_json: { type: 'object' },
          context_refs: [],
          evidence_refs: [],
          authority: {
            allowed_tools: ['connected_system_read'],
            denied_tools: ['chat_message_create'],
            data_scopes: ['object:read'],
            write_scopes: [],
          },
          budget_reserved: { input_tokens: 10, output_tokens: 10, tool_calls: 1, cost_micros: 10 },
          policy_snapshot_ref: 'policy:subprocess:v1',
          idempotency_key: `${dispatchId}-idem`,
          correlation_id: `${parent.parentRunId}:${parent.parentStepId}:${parent.toolCallId}`,
          deadline_at: new Date(now.getTime() + 60_000).toISOString(),
        },
        idempotencyKey: `${dispatchId}-idem`,
        correlationId: `${parent.parentRunId}:${parent.parentStepId}:${parent.toolCallId}`,
      }

      const taskCountBefore = await db
        .selectFrom('task')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', parent.tenantId)
        .executeTakeFirstOrThrow()
      const agentCountBefore = await db
        .selectFrom('agent')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', parent.tenantId)
        .executeTakeFirstOrThrow()

      await db.transaction().execute((trx) =>
        persistSubprocessSpawnInTransaction(trx, {
          actionLogId,
          intent: {
            type: SUBPROCESS_SPAWN_INTENT,
            command: {
              tenantId: parent.tenantId,
              ownerEmployeeId: parent.ownerEmployeeId,
              sessionId: parent.parentSessionId,
              expectedSessionVersion: 1,
              runId: parent.parentRunId,
              runLeaseOwner: parent.runLeaseOwner,
              runLeaseGeneration: parent.runLeaseGeneration,
              stepId: parent.parentStepId,
              toolCallId: parent.toolCallId,
              request: {} as never,
            },
          },
          action: action as never,
          snapshot: { ...state!, ownerHatId: state!.ownerHatId } as never,
          policyEvidence: {
            decision: 'allow',
            policy_key: 'core.agent_coordination.subprocess.spawn.v1',
            authority: 'coreengine',
            owner_employee_id: parent.ownerEmployeeId,
            parent_run_id: parent.parentRunId,
            effective_budget: action.envelope.budget_reserved,
          },
        })
      )

      const dispatchRow = await db
        .selectFrom('agent_subprocess_dispatch')
        .selectAll()
        .where('id', '=', dispatchId)
        .executeTakeFirst()
      expect(dispatchRow?.tenant_id).toBe(parent.tenantId)
      expect(dispatchRow?.child_session_id).toBe(childSessionId)

      const childSessionRow = await db
        .selectFrom('agent_session')
        .selectAll()
        .where('id', '=', childSessionId)
        .executeTakeFirst()
      expect(childSessionRow?.tenant_id).toBe(parent.tenantId)
      expect(childSessionRow?.session_type).toBe('research')
      expect(childSessionRow?.source_entity_type).toBe('agent_subprocess_dispatch')
      expect(childSessionRow?.source_entity_id).toBe(dispatchId)
      expect(childSessionRow?.next_recheck_at).toEqual(childSessionRow?.created_at)

      const taskCountAfter = await db
        .selectFrom('task')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', parent.tenantId)
        .executeTakeFirstOrThrow()
      const agentCountAfter = await db
        .selectFrom('agent')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', parent.tenantId)
        .executeTakeFirstOrThrow()
      expect(taskCountAfter.count).toBe(taskCountBefore.count)
      expect(agentCountAfter.count).toBe(agentCountBefore.count)

      const journalRow = await db
        .selectFrom('action_log')
        .select(['id', 'tenant_id'])
        .where('id', '=', actionLogId)
        .executeTakeFirst()
      expect(journalRow?.tenant_id).toBe(parent.tenantId)

      const stepRow = await db
        .selectFrom('agent_session_step')
        .select(['action_log_id', 'core_engine_idempotency_key'])
        .where('id', '=', parent.parentStepId)
        .executeTakeFirst()
      expect(stepRow?.action_log_id).toBe(actionLogId)
      expect(stepRow?.core_engine_idempotency_key).toBe(`${dispatchId}-idem`)
    })

    it('arm 2 (authority guard): creationReady=false rejects before any transaction, zero writes, even with the real port bound', async () => {
      const parent = await seedParent(db)
      tenantIds.push(parent.tenantId)
      const authority = subprocessAuthority({ creationReady: false })

      const before = await db
        .selectFrom('agent_subprocess_dispatch')
        .select(({ fn }) => fn.count<number>('id').as('n'))
        .where('tenant_id', '=', parent.tenantId)
        .executeTakeFirst()
      expect(Number(before?.n ?? 0)).toBe(0)

      const result = await authority.execute({
        type: SUBPROCESS_SPAWN_INTENT,
        command: {
          tenantId: parent.tenantId,
          ownerEmployeeId: parent.ownerEmployeeId,
          sessionId: parent.parentSessionId,
          expectedSessionVersion: 1,
          runId: parent.parentRunId,
          runLeaseOwner: parent.runLeaseOwner,
          runLeaseGeneration: parent.runLeaseGeneration,
          stepId: parent.parentStepId,
          toolCallId: parent.toolCallId,
          request: {
            objective: 'Should never persist.',
            expected_output_schema_json: { type: 'object' },
            context_refs: [],
            evidence_refs: [],
            allowed_tools: [],
            denied_tools: [],
            data_scopes: [],
            write_scopes: [],
            budget_requested: { input_tokens: 1, output_tokens: 1, tool_calls: 1, cost_micros: 1 },
            deadline_at: new Date(Date.now() + 60_000).toISOString(),
          } as never,
        },
      })
      expect(result.status).toBe('rejected')
      if (result.status === 'rejected') {
        // The load-bearing assertion of this arm: the rejection must come from the readiness guard
        // itself, not merely be *some* rejection. Without this, deleting the `creationReady` term
        // lets execution fall through into the transaction and reject at the parent-snapshot seam
        // — same status, same code, zero rows — and this test would still pass.
        expect(result.message).toContain(GUARD_MESSAGE_FRAGMENT)
        expect(result.message).not.toContain(SEAM_MESSAGE_FRAGMENT)
      }

      const after = await db
        .selectFrom('agent_subprocess_dispatch')
        .select(({ fn }) => fn.count<number>('id').as('n'))
        .where('tenant_id', '=', parent.tenantId)
        .executeTakeFirst()
      expect(Number(after?.n ?? 0)).toBe(0)
    })

    it('arm 3 (gate 1 closed): creationReady=true with the real port bound and the governed budget policy applied persists a real dispatch', async () => {
      const parent = await seedParent(db)
      tenantIds.push(parent.tenantId)
      const authority = subprocessAuthority({ creationReady: true })

      // The platform row this migration seeds is the only budget authority in play here: the
      // fixture creates no tenant override, so what the envelope reserves must equal the platform
      // per-subprocess ceiling wherever the request asks for more.
      const platformPolicy = await db
        .selectFrom('agent_subprocess_budget_policy')
        .selectAll()
        .where('scope', '=', 'platform')
        .executeTakeFirst()
      expect(platformPolicy).toBeDefined()

      const result = await authority.execute({
        type: SUBPROCESS_SPAWN_INTENT,
        command: {
          tenantId: parent.tenantId,
          ownerEmployeeId: parent.ownerEmployeeId,
          sessionId: parent.parentSessionId,
          expectedSessionVersion: 1,
          runId: parent.parentRunId,
          runLeaseOwner: parent.runLeaseOwner,
          runLeaseGeneration: parent.runLeaseGeneration,
          stepId: parent.parentStepId,
          toolCallId: parent.toolCallId,
          request: {
            objective: 'Ready, real port, real governed parent policy and budget.',
            expected_output_schema_json: { type: 'object' },
            context_refs: [],
            evidence_refs: [],
            // `item_open_questions_read` is in the `task` surface the parent session runs under, so this is a
            // subset of the derived parent authority rather than a widening request.
            allowed_tools: ['item_open_questions_read'],
            denied_tools: [],
            data_scopes: [],
            write_scopes: [],
            // Deliberately above the seeded ceiling in every dimension: the reserved budget must
            // come out narrowed, which a loader returning the request unchanged would fail.
            budget_requested: {
              input_tokens: 999_999_999,
              output_tokens: 999_999_999,
              tool_calls: 999_999,
              cost_micros: 999_999_999,
            },
            deadline_at: new Date(Date.now() + 60_000).toISOString(),
          } as never,
        },
      })

      expect(result.status).toBe('accepted')
      if (result.status !== 'accepted') return

      const dispatch = await db
        .selectFrom('agent_subprocess_dispatch')
        .selectAll()
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', result.dispatchId)
        .executeTakeFirst()
      expect(dispatch).toBeDefined()
      // The persisted reservation is the governed ceiling, not the requested number — the single
      // assertion that separates a real budget source from a pass-through of the model payload.
      expect(dispatch?.budget_reserved_json).toEqual({
        input_tokens: platformPolicy?.per_subprocess_input_tokens,
        output_tokens: platformPolicy?.per_subprocess_output_tokens,
        tool_calls: platformPolicy?.per_subprocess_tool_calls,
        cost_micros: platformPolicy?.per_subprocess_cost_micros,
      })
      expect(dispatch?.allowed_tools_json).toEqual(['item_open_questions_read'])
      expect(dispatch?.child_session_id).toBe(result.childSessionId)
    })

    it('arm 4 (gate 1 still fails closed): an enabled=false tenant budget policy rejects at the seam with zero writes', async () => {
      const parent = await seedParent(db)
      tenantIds.push(parent.tenantId)
      // A tenant row overrides the platform default; disabled, it resolves to no budget authority
      // at all, which is the governed stop switch for new spawns.
      await db
        .insertInto('agent_subprocess_budget_policy')
        .values({
          scope: 'tenant',
          tenant_id: parent.tenantId,
          enabled: false,
          per_subprocess_input_tokens: 10,
          per_subprocess_output_tokens: 10,
          per_subprocess_tool_calls: 1,
          per_subprocess_cost_micros: 10,
          parent_session_input_tokens: 40,
          parent_session_output_tokens: 40,
          parent_session_tool_calls: 4,
          parent_session_cost_micros: 40,
          source_revision: 'act-03-gate-1-negative-arm',
          created_by: 'test:subprocessPersistencePorts.integration',
        } as never)
        .execute()
      const authority = subprocessAuthority({ creationReady: true })

      const result = await authority.execute({
        type: SUBPROCESS_SPAWN_INTENT,
        command: {
          tenantId: parent.tenantId,
          ownerEmployeeId: parent.ownerEmployeeId,
          sessionId: parent.parentSessionId,
          expectedSessionVersion: 1,
          runId: parent.parentRunId,
          runLeaseOwner: parent.runLeaseOwner,
          runLeaseGeneration: parent.runLeaseGeneration,
          stepId: parent.parentStepId,
          toolCallId: parent.toolCallId,
          request: {
            objective: 'Disabled tenant budget policy must not spawn.',
            expected_output_schema_json: { type: 'object' },
            context_refs: [],
            evidence_refs: [],
            allowed_tools: ['item_open_questions_read'],
            denied_tools: [],
            data_scopes: [],
            write_scopes: [],
            budget_requested: { input_tokens: 1, output_tokens: 1, tool_calls: 1, cost_micros: 1 },
            deadline_at: new Date(Date.now() + 60_000).toISOString(),
          } as never,
        },
      })

      expect(result.status).toBe('rejected')
      if (result.status === 'rejected') {
        expect(result.code).toBe('SUBPROCESS_STATE_CONFLICT')
        // The code alone does NOT discriminate — the readiness guard returns the identical code —
        // so the claim "the budget authority refused, not the readiness guard" rests on the
        // message. Both readiness and the port are bound in this arm.
        expect(result.message).toContain(SEAM_MESSAGE_FRAGMENT)
        expect(result.message).not.toContain(GUARD_MESSAGE_FRAGMENT)
      }

      const after = await db
        .selectFrom('agent_subprocess_dispatch')
        .select(({ fn }) => fn.count<number>('id').as('n'))
        .where('tenant_id', '=', parent.tenantId)
        .executeTakeFirst()
      expect(Number(after?.n ?? 0)).toBe(0)
    })

    it('serializes concurrent four-dimensional reservations so exactly one conflicting spawn commits', async () => {
      const parent = await seedParent(db)
      tenantIds.push(parent.tenantId)
      const secondStepId = randomUUID()
      const secondToolCallId = `spawn-tool-${randomUUID()}`
      await db
        .insertInto('agent_session_step')
        .values({
          id: secondStepId,
          session_id: parent.parentSessionId,
          run_id: parent.parentRunId,
          tenant_id: parent.tenantId,
          step_index: 2,
          tool_call_id: secondToolCallId,
          tool_key: 'helper_run_start',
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
          created_at: new Date(),
        } as never)
        .execute()

      const pool = {
        input_tokens: 80,
        output_tokens: 60,
        tool_calls: 4,
        cost_micros: 100,
      }
      await db
        .insertInto('agent_subprocess_budget_policy')
        .values({
          scope: 'tenant',
          tenant_id: parent.tenantId,
          enabled: true,
          per_subprocess_input_tokens: pool.input_tokens,
          per_subprocess_output_tokens: pool.output_tokens,
          per_subprocess_tool_calls: pool.tool_calls,
          per_subprocess_cost_micros: pool.cost_micros,
          parent_session_input_tokens: pool.input_tokens,
          parent_session_output_tokens: pool.output_tokens,
          parent_session_tool_calls: pool.tool_calls,
          parent_session_cost_micros: pool.cost_micros,
          source_revision: 'ar12-concurrent-four-dimensional-reservation',
          created_by: 'test:subprocessPersistencePorts.integration',
        } as never)
        .execute()

      // Independent pools force the two authority calls onto separate database connections. The
      // parent-session FOR UPDATE lock, rather than an in-process queue or test timing, must decide
      // the winner.
      const competitorDb = createTestDb()
      const firstAuthority = subprocessAuthority({ creationReady: true })
      const secondAuthority = subprocessAuthority({ creationReady: true }, competitorDb)
      const spawn = (
        authority: CoreEngineSubprocessAuthority,
        stepId: string,
        toolCallId: string
      ) =>
        authority.execute({
          type: SUBPROCESS_SPAWN_INTENT,
          command: {
            tenantId: parent.tenantId,
            ownerEmployeeId: parent.ownerEmployeeId,
            sessionId: parent.parentSessionId,
            expectedSessionVersion: 1,
            runId: parent.parentRunId,
            runLeaseOwner: parent.runLeaseOwner,
            runLeaseGeneration: parent.runLeaseGeneration,
            stepId,
            toolCallId,
            request: {
              objective: 'Compete for the same complete parent budget pool.',
              expected_output_schema_json: { type: 'object' },
              context_refs: [],
              evidence_refs: [],
              allowed_tools: ['item_open_questions_read'],
              denied_tools: [],
              data_scopes: [],
              write_scopes: [],
              budget_requested: pool,
              deadline_at: new Date(Date.now() + 60_000).toISOString(),
            } as never,
          },
        })

      let results: Awaited<ReturnType<CoreEngineSubprocessAuthority['execute']>>[]
      try {
        results = await Promise.all([
          spawn(firstAuthority, parent.parentStepId, parent.toolCallId),
          spawn(secondAuthority, secondStepId, secondToolCallId),
        ])
      } finally {
        await competitorDb.destroy()
      }

      expect(results.filter((result) => result.status === 'accepted')).toHaveLength(1)
      expect(results.filter((result) => result.status === 'rejected')).toEqual([
        expect.objectContaining({ code: 'SUBPROCESS_BUDGET_EXCEEDED' }),
      ])
      const dispatches = await db
        .selectFrom('agent_subprocess_dispatch')
        .select(['budget_reserved_json'])
        .where('tenant_id', '=', parent.tenantId)
        .where('parent_session_id', '=', parent.parentSessionId)
        .execute()
      expect(dispatches).toEqual([{ budget_reserved_json: pool }])
    })

    it('counts one active child as reserved and one terminal child as spent exactly once', async () => {
      const parent = await seedParent(db)
      tenantIds.push(parent.tenantId)
      const parentPool = {
        input_tokens: 100,
        output_tokens: 110,
        tool_calls: 20,
        cost_micros: 120,
      }
      await db
        .insertInto('agent_subprocess_budget_policy')
        .values({
          scope: 'tenant',
          tenant_id: parent.tenantId,
          enabled: true,
          per_subprocess_input_tokens: 50,
          per_subprocess_output_tokens: 55,
          per_subprocess_tool_calls: 10,
          per_subprocess_cost_micros: 60,
          parent_session_input_tokens: parentPool.input_tokens,
          parent_session_output_tokens: parentPool.output_tokens,
          parent_session_tool_calls: parentPool.tool_calls,
          parent_session_cost_micros: parentPool.cost_micros,
          source_revision: 'ar12-active-terminal-counting',
          created_by: 'test:subprocessPersistencePorts.integration',
        } as never)
        .execute()

      const activeBudget = {
        input_tokens: 11,
        output_tokens: 13,
        tool_calls: 2,
        cost_micros: 17,
      }
      const terminalBudget = {
        input_tokens: 19,
        output_tokens: 23,
        tool_calls: 3,
        cost_micros: 29,
      }
      await seedDispatch(db, parent, activeBudget)
      const terminalStepId = randomUUID()
      const terminalToolCallId = `spawn-tool-${randomUUID()}`
      await db
        .insertInto('agent_session_step')
        .values({
          id: terminalStepId,
          session_id: parent.parentSessionId,
          run_id: parent.parentRunId,
          tenant_id: parent.tenantId,
          step_index: 2,
          tool_call_id: terminalToolCallId,
          tool_key: 'helper_run_start',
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
          created_at: new Date(),
        } as never)
        .execute()
      const terminal = await seedDispatch(
        db,
        { ...parent, parentStepId: terminalStepId, toolCallId: terminalToolCallId },
        terminalBudget
      )
      await db
        .insertInto('agent_subprocess_result')
        .values({
          id: randomUUID(),
          tenant_id: parent.tenantId,
          subprocess_id: terminal.subprocessId,
          terminal_status: 'completed',
          result_json: sql`'{}'::jsonb`,
          evidence_refs_json: sql`'[]'::jsonb`,
          artifact_refs_json: sql`'[]'::jsonb`,
          created_refs_json: sql`'[]'::jsonb`,
          unresolved_json: sql`'[]'::jsonb`,
          next_actions_json: sql`'[]'::jsonb`,
          schema_valid: true,
          outbox_state: 'pending',
          lease_owner: null,
          lease_until: null,
          blocked_reason: null,
          delivered_at: null,
        } as never)
        .execute()

      const snapshot = await db.transaction().execute((trx) =>
        loadSubprocessParentSnapshotInTransaction(trx, {
          tenantId: parent.tenantId,
          ownerEmployeeId: parent.ownerEmployeeId,
          sessionId: parent.parentSessionId,
          expectedSessionVersion: 1,
          runId: parent.parentRunId,
          runLeaseOwner: parent.runLeaseOwner,
          runLeaseGeneration: parent.runLeaseGeneration,
          stepId: parent.parentStepId,
          toolCallId: parent.toolCallId,
          request: {} as never,
        })
      )

      expect(snapshot).not.toBeNull()
      expect(snapshot?.activeSiblingCount).toBe(1)
      expect(snapshot?.activeSiblingReservedBudget).toEqual(activeBudget)
      expect(snapshot?.parentPreReservationRemainingBudget).toEqual({
        input_tokens: parentPool.input_tokens - terminalBudget.input_tokens,
        output_tokens: parentPool.output_tokens - terminalBudget.output_tokens,
        tool_calls: parentPool.tool_calls - terminalBudget.tool_calls,
        cost_micros: parentPool.cost_micros - terminalBudget.cost_micros,
      })
    })
  })

  describe('cancellation port', () => {
    it('arm 1: cancellationReady=true with the real port bound persists a real cancelled result and journal row', async () => {
      const parent = await seedParent(db)
      tenantIds.push(parent.tenantId)
      const { subprocessId } = await seedDispatch(db, parent)
      await seedSpawnActionLog(db, parent, subprocessId, parent.hatId)
      await db
        .updateTable('agent')
        .set({ hat_id: null })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.ownerEmployeeId)
        .execute()
      const authority = subprocessAuthority({
        creationReady: false,
        cancellationReady: true,
      })

      const result = await authority.executeCancel({
        type: SUBPROCESS_CANCEL_INTENT,
        command: {
          tenantId: parent.tenantId,
          ownerEmployeeId: parent.ownerEmployeeId,
          sessionId: parent.parentSessionId,
          expectedSessionVersion: 1,
          runId: parent.parentRunId,
          runLeaseOwner: parent.runLeaseOwner,
          runLeaseGeneration: parent.runLeaseGeneration,
          stepId: parent.parentStepId,
          toolCallId: parent.toolCallId,
          subprocessId,
          reasonCode: 'owner_requested',
          expectedCancellationVersion: 0,
        },
      })

      expect(result.status).toBe('cancelled')

      const resultRow = await db
        .selectFrom('agent_subprocess_result')
        .selectAll()
        .where('subprocess_id', '=', subprocessId)
        .executeTakeFirst()
      expect(resultRow?.terminal_status).toBe('cancelled')
      expect(resultRow?.outbox_state).toBe('pending')
      expect(resultRow?.tenant_id).toBe(parent.tenantId)

      if (result.status === 'cancelled') {
        const journalRow = await db
          .selectFrom('action_log')
          .select(['id', 'tenant_id', 'hat_id'])
          .where('id', '=', result.actionLogId)
          .executeTakeFirst()
        expect(journalRow).toMatchObject({ tenant_id: parent.tenantId, hat_id: parent.hatId })
      }
    })

    it('arm 2: cancellationReady=false rejects before any transaction, zero writes, even with the real port bound', async () => {
      const parent = await seedParent(db)
      tenantIds.push(parent.tenantId)
      const { subprocessId } = await seedDispatch(db, parent)
      const authority = subprocessAuthority({
        creationReady: false,
        cancellationReady: false,
      })

      const result = await authority.executeCancel({
        type: SUBPROCESS_CANCEL_INTENT,
        command: {
          tenantId: parent.tenantId,
          ownerEmployeeId: parent.ownerEmployeeId,
          sessionId: parent.parentSessionId,
          expectedSessionVersion: 1,
          runId: parent.parentRunId,
          runLeaseOwner: parent.runLeaseOwner,
          runLeaseGeneration: parent.runLeaseGeneration,
          stepId: parent.parentStepId,
          toolCallId: parent.toolCallId,
          subprocessId,
          reasonCode: 'owner_requested',
          expectedCancellationVersion: 0,
        },
      })

      expect(result.status).toBe('rejected')

      const resultRow = await db
        .selectFrom('agent_subprocess_result')
        .select(({ fn }) => fn.count<number>('id').as('n'))
        .where('subprocess_id', '=', subprocessId)
        .executeTakeFirst()
      expect(Number(resultRow?.n ?? 0)).toBe(0)
    })

    it('port unbound: CoreEngineSubprocessAuthority rejects cancellation before any transaction (unit-level complement to the DB-backed arms above)', async () => {
      const authority = new CoreEngineSubprocessAuthority({
        creationReady: false,
        cancellationReady: true,
        // cancellationTransactionPort intentionally omitted.
      })
      const result = await authority.executeCancel({
        type: SUBPROCESS_CANCEL_INTENT,
        command: {
          tenantId: randomUUID(),
          ownerEmployeeId: randomUUID(),
          sessionId: randomUUID(),
          expectedSessionVersion: 1,
          runId: randomUUID(),
          runLeaseOwner: 'owner',
          runLeaseGeneration: 1,
          stepId: randomUUID(),
          toolCallId: 'tool-call',
          subprocessId: randomUUID(),
          reasonCode: 'owner_requested',
          expectedCancellationVersion: 0,
        },
      })
      expect(result.status).toBe('rejected')
    })
  })

  describe('human cancellation port', () => {
    it('allows the task creator after reassignment, denies other tenants/members, and atomically audits, cancels, supersedes, and replays', async () => {
      const parent = await seedParent(db)
      tenantIds.push(parent.tenantId)
      const foreignTenantId = randomUUID()
      await ensureTenant(db, foreignTenantId)
      tenantIds.push(foreignTenantId)

      const owner = await seedHumanActor(db, parent.tenantId)
      const currentAssignee = await seedHumanActor(db, parent.tenantId)
      const sameTenantOutsider = await seedHumanActor(db, parent.tenantId)
      const foreignActor = await seedHumanActor(db, foreignTenantId)
      const now = new Date()
      const taskId = randomUUID()
      await db
        .insertInto('task')
        .values({
          id: taskId,
          tenant_id: parent.tenantId,
          hat_id: parent.hatId,
          title: 'Human cancellation parent task',
          description: 'Task-backed subprocess human cancellation fixture.',
          status: 'in_progress',
          control_state: 'active',
          priority: 'medium',
          assigned_agent_id: parent.ownerEmployeeId,
          created_by_user_profile_id: owner.profileId,
          assignee_user_profile_id: currentAssignee.profileId,
          agent_loop_version: 'canonical',
          deleted_at: now,
          created_at: now,
          updated_at: now,
        } as never)
        .execute()
      await db
        .updateTable('agent_session')
        .set({ source_entity_id: taskId })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.parentSessionId)
        .execute()

      const { subprocessId, childSessionId } = await seedDispatch(db, parent)
      await seedSpawnActionLog(db, parent, subprocessId, parent.hatId)
      await db
        .updateTable('agent')
        .set({ hat_id: null })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', parent.ownerEmployeeId)
        .execute()
      const childRunId = randomUUID()
      const runLeaseOwner = `human-cancel-${randomUUID()}`
      const timerCauseId = randomUUID()
      const timerAt = new Date(now.getTime() + 60_000)
      await db
        .updateTable('agent_session')
        .set({
          source_entity_type: 'agent_subprocess_dispatch',
          source_entity_id: subprocessId,
          active_run_id: childRunId,
          lock_status: 'processing',
          lock_acquired_at: now,
          lock_expires_at: timerAt,
          session_version: 1,
        })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', childSessionId)
        .execute()
      await db
        .insertInto('agent_session_run')
        .values({
          id: childRunId,
          session_id: childSessionId,
          tenant_id: parent.tenantId,
          run_type: 'task_execution',
          execution_mode: 'live',
          agent_loop_version: 'canonical',
          cumulative_prompt_tokens: 0,
          cumulative_completion_tokens: 0,
          executed_action_count: 0,
          lease_owner: runLeaseOwner,
          lease_expires_at: timerAt,
          lease_generation: 1,
          started_at: now,
          created_at: now,
          updated_at: now,
        } as never)
        .execute()
      await db
        .insertInto('agent_session_pending_event')
        .values({
          id: timerCauseId,
          tenant_id: parent.tenantId,
          session_id: childSessionId,
          event_type: 'session.timer_wake',
          dedupe_key: `human-cancel-timer-${timerCauseId}`,
          merge_key: `human-cancel-timer-${timerCauseId}`,
          event_payload: withSessionWakeCause(
            {},
            {
              causeId: timerCauseId,
              tenantId: parent.tenantId,
              sessionId: childSessionId,
              sourceRunId: childRunId,
              reason: 'timer.recheck',
              availableAt: timerAt,
            }
          ),
          created_at: now,
          processed_at: null,
        })
        .execute()

      const lateOutputMarker = `held-research-output-${randomUUID()}`
      const researchStepId = randomUUID()
      const researchResultInput = {
        result_json: { finding: lateOutputMarker },
        evidence_refs: [],
        artifact_refs: [],
        created_refs: [],
        unresolved: [],
        next_actions: [],
      }
      await db
        .updateTable('agent_session')
        .set({ session_type: 'research' })
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', childSessionId)
        .execute()
      await db
        .insertInto('agent_session_step')
        .values({
          id: researchStepId,
          session_id: childSessionId,
          run_id: childRunId,
          tenant_id: parent.tenantId,
          step_index: 1,
          tool_call_id: `research-result-${researchStepId}`,
          tool_key: 'research_result_submit',
          handler_kind: 'canonical_agent_native',
          input_json: researchResultInput,
          normalized_input_json: researchResultInput,
          result_json: { accepted: true },
          result_status: 'success',
          latency_ms: 0,
          token_usage_input: 1,
          token_usage_output: 1,
          action_log_id: null,
          error_json: null,
          status: 'completed',
          started_at: now,
          completed_at: now,
          created_at: now,
        } as never)
        .execute()
      const persistedResearchStep = await db
        .selectFrom('agent_session_step')
        .select(['tool_key', 'input_json', 'result_status', 'status'])
        .where('tenant_id', '=', parent.tenantId)
        .where('session_id', '=', childSessionId)
        .where('id', '=', researchStepId)
        .executeTakeFirstOrThrow()
      expect(persistedResearchStep).toMatchObject({
        tool_key: 'research_result_submit',
        input_json: researchResultInput,
        result_status: 'success',
        status: 'completed',
      })

      const dispatch = await db
        .selectFrom('agent_subprocess_dispatch')
        .selectAll()
        .where('tenant_id', '=', parent.tenantId)
        .where('id', '=', subprocessId)
        .executeTakeFirstOrThrow()
      let releaseLateOutput!: () => void
      const lateOutputGate = new Promise<void>((resolve) => {
        releaseLateOutput = resolve
      })
      const heldLateTerminalization = lateOutputGate.then(() =>
        commitResearchChildTerminalResult({
          db,
          tenantId: parent.tenantId,
          sessionId: childSessionId,
          dispatch,
          terminalStatus: 'completed',
          resultJson: { finding: lateOutputMarker },
        })
      )

      const runtimeDb = createTenantContextTestDb()
      try {
        const humanPort = new CoreEngineSubprocessHumanCancellationPersistencePort(runtimeDb)
        const authority = new CoreEngineSubprocessAuthority({
          creationReady: false,
          humanCancellationTransactionPort: {
            transaction: (operation) => humanPort.transaction(operation),
            resolveSchemaReadiness: async () => SUBPROCESS_SCHEMA_READY,
          },
        })
        const command = {
          tenantId: parent.tenantId,
          actorUserId: owner.userId,
          subprocessId,
          reason: 'Please stop this subprocess.',
        }
        const cancelAs = (tenantId: string, actorUserId: string) =>
          runWithDatabaseTenantContext(
            { tenantId, userId: actorUserId, tenantRole: 'user', isPlatformAdmin: false },
            () =>
              authority.executeHumanCancel({
                type: COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
                command: { ...command, actorUserId },
              })
          )
        const runtimeSnapshot = async () => {
          const [session, run, timer] = await Promise.all([
            db
              .selectFrom('agent_session')
              .select([
                'status',
                'decision_state',
                'awaiting_input',
                'active_run_id',
                'lock_status',
                'lock_acquired_at',
                'lock_expires_at',
                'next_recheck_at',
                'session_version',
                'last_forced_yield_reason',
              ])
              .where('tenant_id', '=', parent.tenantId)
              .where('id', '=', childSessionId)
              .executeTakeFirstOrThrow(),
            db
              .selectFrom('agent_session_run')
              .select(['finished_at', 'decision_state_after', 'stop_reason', 'error_json'])
              .where('tenant_id', '=', parent.tenantId)
              .where('session_id', '=', childSessionId)
              .where('id', '=', childRunId)
              .executeTakeFirstOrThrow(),
            db
              .selectFrom('agent_session_pending_event')
              .select(['processed_at', 'event_payload'])
              .where('tenant_id', '=', parent.tenantId)
              .where('session_id', '=', childSessionId)
              .where('id', '=', timerCauseId)
              .executeTakeFirstOrThrow(),
          ])
          return { session, run, timer }
        }

        const beforeDenials = await runtimeSnapshot()
        const sameTenantDenied = await cancelAs(parent.tenantId, sameTenantOutsider.userId)
        expect(sameTenantDenied.status).toBe('rejected')
        if (sameTenantDenied.status === 'rejected') {
          expect(sameTenantDenied.code).toBe('SUBPROCESS_FORBIDDEN')
        }
        const foreignTenantDenied = await cancelAs(foreignTenantId, foreignActor.userId)
        expect(foreignTenantDenied.status).toBe('rejected')
        expect(await runtimeSnapshot()).toEqual(beforeDenials)
        const resultsBeforeOwner = await db
          .selectFrom('agent_subprocess_result')
          .select(({ fn }) => fn.count<number>('id').as('count'))
          .where('tenant_id', '=', parent.tenantId)
          .where('subprocess_id', '=', subprocessId)
          .executeTakeFirst()
        expect(Number(resultsBeforeOwner?.count ?? 0)).toBe(0)
        const auditsBeforeOwner = await db
          .selectFrom('action_log')
          .select(({ fn }) => fn.count<number>('id').as('count'))
          .where('tenant_id', '=', parent.tenantId)
          .where('actor_id', '=', owner.userId)
          .where('source', '=', 'ui')
          .executeTakeFirst()
        expect(Number(auditsBeforeOwner?.count ?? 0)).toBe(0)

        const result = await cancelAs(parent.tenantId, owner.userId)
        expect(result.status).toBe('cancelled')
        if (result.status !== 'cancelled') return
        expect(result.taskId).toBe(taskId)
        const cancelledState = await runtimeSnapshot()
        expect(cancelledState.session).toMatchObject({
          status: 'cancelled',
          decision_state: 'cancelled_by_user',
          awaiting_input: false,
          active_run_id: null,
          lock_status: 'idle',
          lock_acquired_at: null,
          lock_expires_at: null,
          next_recheck_at: null,
          session_version: 2,
          last_forced_yield_reason: 'cancelled_by_user',
        })
        expect(cancelledState.run).toMatchObject({
          decision_state_after: 'cancelled',
          stop_reason: 'cancelled_by_user',
          error_json: {
            code: 'AGENT_SUBPROCESS_CANCELLED_BY_HUMAN',
            reason: command.reason,
            actor_user_id: owner.userId,
          },
        })
        expect(cancelledState.run.finished_at).toBeInstanceOf(Date)
        expect(cancelledState.timer.processed_at).toBeInstanceOf(Date)
        expect(cancelledState.timer.event_payload).toMatchObject({
          [SESSION_WAKE_CAUSE_SUPERSESSION_KEY]: {
            run_id: childRunId,
            reason: 'terminal_subprocess_result',
          },
        })

        const persistedResult = await db
          .selectFrom('agent_subprocess_result')
          .selectAll()
          .where('tenant_id', '=', parent.tenantId)
          .where('subprocess_id', '=', subprocessId)
          .executeTakeFirstOrThrow()
        expect(persistedResult).toMatchObject({
          terminal_status: 'cancelled',
          outbox_state: 'pending',
          attempt: 0,
          lease_owner: null,
          lease_until: null,
          result_json: {
            reason_code: 'human_requested',
            reason: command.reason,
            actor_user_id: owner.userId,
          },
        })
        const audit = await db
          .selectFrom('action_log')
          .select([
            'id',
            'hat_id',
            'source',
            'actor_type',
            'actor_id',
            'idempotency_key',
            'intent_json',
            'plan_json',
            'result_json',
          ])
          .where('tenant_id', '=', parent.tenantId)
          .where('id', '=', result.actionLogId)
          .executeTakeFirstOrThrow()
        expect(audit).toMatchObject({
          id: result.actionLogId,
          hat_id: parent.hatId,
          source: 'ui',
          actor_type: 'user',
          actor_id: owner.userId,
          idempotency_key: result.idempotencyKey,
          intent_json: {
            intent: COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
            command,
          },
          plan_json: {
            action: COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
            policy_evidence: {
              decision: 'allow',
              policy_key: 'core.agent_coordination.subprocess.human_cancel.v1',
              authorization: 'task_owner',
            },
          },
        })
        expect((audit.result_json as any)?.subprocess_authority?.action).toMatchObject({
          type: COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
          actionLogId: result.actionLogId,
          idempotencyKey: result.idempotencyKey,
          actor: { userId: owner.userId },
          target: {
            tenantId: parent.tenantId,
            subprocessId,
            parentSessionId: parent.parentSessionId,
            childSessionId,
            taskId,
            ownerEmployeeId: parent.ownerEmployeeId,
            expectedCancellationVersion: 0,
            nextCancellationVersion: 1,
          },
          cancellationState: {
            resultId: result.cancellationResultId,
            terminalStatus: 'cancelled',
            outboxState: 'pending',
            reason: command.reason,
            actionLogRef: `action_log:${result.actionLogId}`,
          },
          policyEvidence: {
            authorization: 'task_owner',
            target_scope: 'parent_task_assigned_employee_subprocess_only',
          },
        })
        const replay = await cancelAs(parent.tenantId, owner.userId)
        expect(replay).toMatchObject({
          status: 'duplicate',
          actionLogId: result.actionLogId,
          cancellationResultId: result.cancellationResultId,
          idempotencyKey: result.idempotencyKey,
        })
        expect(await runtimeSnapshot()).toEqual(cancelledState)
        expect(
          await db
            .selectFrom('action_log')
            .select(({ fn }) => fn.count<number>('id').as('count'))
            .where('tenant_id', '=', parent.tenantId)
            .where('actor_id', '=', owner.userId)
            .where('idempotency_key', '=', result.idempotencyKey)
            .executeTakeFirst()
        ).toMatchObject({ count: '1' })

        // The completed Research step is durable, while its terminal submit stays behind a
        // test-side barrier. Release only after canonical human cancellation has committed.
        releaseLateOutput()
        await expect(heldLateTerminalization).resolves.toEqual({
          terminalStatus: 'cancelled',
          resultId: result.cancellationResultId,
        })
        expect(
          await db
            .selectFrom('agent_subprocess_result')
            .select(({ fn }) => fn.count<number>('id').as('count'))
            .where('tenant_id', '=', parent.tenantId)
            .where('subprocess_id', '=', subprocessId)
            .executeTakeFirst()
        ).toMatchObject({ count: '1' })

        const delivery = await processDueSubprocessResultDeliveries(db, {
          tenantId: parent.tenantId,
          resultId: result.cancellationResultId,
          now: new Date(Date.now() + 10_000),
          leaseOwner: `l03-cancel-race-${randomUUID()}`,
          limit: 1,
        })
        expect(delivery).toMatchObject({
          scanned: 1,
          leased: 1,
          delivered: 1,
          eventsPersisted: 0,
          errors: 0,
        })
        const parentResultInputs = await db
          .selectFrom('agent_session_pending_event')
          .select(['event_payload'])
          .where('tenant_id', '=', parent.tenantId)
          .where('session_id', '=', parent.parentSessionId)
          .where('event_type', '=', SUBPROCESS_RESULT_PENDING_EVENT_TYPE)
          .where('dedupe_key', '=', `subprocess.result:${result.cancellationResultId}`)
          .execute()
        expect(parentResultInputs).toEqual([
          {
            event_payload: {
              subprocess_ref: { ref_kind: 'subprocess', ref_id: subprocessId },
              result_ref: {
                ref_kind: 'subprocess_result',
                ref_id: result.cancellationResultId,
              },
              terminal_status: 'cancelled',
            },
          },
        ])
        expect(JSON.stringify(parentResultInputs)).not.toContain(lateOutputMarker)
      } finally {
        await runtimeDb.destroy()
      }
    })
  })
})
