import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { createTestDb, id } from '../../tests/heartbeat/test-fixtures'
import {
  CHAT_ATOMIC_UNIT_MATERIALIZATION_ARTIFACT_SCHEMA,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
  CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
} from '../chat/ChatAtomicUnitMaterializationContract'
import { ChatAtomicUnitMaterializationTriggerService } from '../chat/ChatAtomicUnitMaterializationTrigger'
import { createChatAtomicUnitSourceRegistrationService } from '../chat/ChatAtomicUnitSourceRegistrationService'
import { PreparedRequirementOutputProbeService } from '../prepared-work/PreparedRequirementOutputProbeService'
import { PreparedWorkLedgerService } from '../prepared-work/PreparedWorkLedgerService'
import { AtomicUnitSourceDiscoveryService } from './AtomicUnitSourceDiscoveryService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const AGENT_ID = '11111111-bbbb-4111-8111-111111111111'

describe('Atomic Unit exact source processing', () => {
  let db: Kysely<Database>
  const chat = {
    threadId: id(),
    userMessageId: id(),
    turnId: id(),
    sessionId: id(),
    runId: id(),
    finalMessageId: id(),
  }
  const completedAt = new Date('2026-07-24T08:00:00.000Z')

  beforeAll(async () => {
    db = createTestDb()
    await sql`
      INSERT INTO public.chat_threads (
        id, tenant_id, owner_user_id, visibility, title, context_type
      ) VALUES (
        ${chat.threadId}::uuid,
        ${TENANT_ID}::uuid,
        ${USER_ID}::uuid,
        'private',
        'Atomic source recovery fixture',
        'none'
      )
    `.execute(db)
    await sql`
      INSERT INTO public.chat_messages (id, thread_id, role, content, created_at)
      VALUES (
        ${chat.userMessageId}::uuid,
        ${chat.threadId}::uuid,
        'user',
        'The launch decision is Friday.',
        ${new Date(completedAt.getTime() - 10_000)}
      )
    `.execute(db)
    await sql`
      INSERT INTO public.chat_turn (
        id,
        tenant_id,
        thread_id,
        user_message_id,
        requested_by_user_id,
        agent_id,
        status
      ) VALUES (
        ${chat.turnId}::uuid,
        ${TENANT_ID}::uuid,
        ${chat.threadId}::uuid,
        ${chat.userMessageId}::uuid,
        ${USER_ID}::uuid,
        ${AGENT_ID}::uuid,
        'running'
      )
    `.execute(db)
    await sql`
      INSERT INTO public.agent_session (
        id,
        tenant_id,
        session_type,
        source_entity_type,
        source_entity_id,
        agent_id
      ) VALUES (
        ${chat.sessionId}::uuid,
        ${TENANT_ID}::uuid,
        'chat',
        'chat_thread',
        ${chat.threadId}::uuid,
        ${AGENT_ID}::uuid
      )
    `.execute(db)
    await sql`
      INSERT INTO public.agent_session_run (
        id,
        session_id,
        tenant_id,
        run_type,
        execution_mode,
        stop_reason,
        finished_at,
        chat_turn_id
      ) VALUES (
        ${chat.runId}::uuid,
        ${chat.sessionId}::uuid,
        ${TENANT_ID}::uuid,
        'manual',
        'canonical',
        'assistant_reply_persisted',
        ${completedAt},
        ${chat.turnId}::uuid
      )
    `.execute(db)
    await sql`
      INSERT INTO public.chat_messages (
        id,
        thread_id,
        role,
        content,
        created_at,
        agent_session_id,
        agent_session_run_id,
        chat_turn_id
      ) VALUES (
        ${chat.finalMessageId}::uuid,
        ${chat.threadId}::uuid,
        'assistant',
        'Understood.',
        ${completedAt},
        ${chat.sessionId}::uuid,
        ${chat.runId}::uuid,
        ${chat.turnId}::uuid
      )
    `.execute(db)
    await sql`
      UPDATE public.chat_turn
      SET
        agent_session_id = ${chat.sessionId}::uuid,
        active_run_id = ${chat.runId}::uuid,
        final_message_id = ${chat.finalMessageId}::uuid,
        status = 'completed',
        terminal_reason = 'assistant_reply_persisted',
        completed_at = ${completedAt},
        updated_at = ${completedAt}
      WHERE id = ${chat.turnId}::uuid
    `.execute(db)
    await sql`
      UPDATE public.chat_messages
      SET chat_turn_id = ${chat.turnId}::uuid
      WHERE id = ${chat.userMessageId}::uuid
    `.execute(db)
  })

  afterAll(async () => {
    await db
      .deleteFrom('object_ref')
      .where('tenant_id', '=', TENANT_ID)
      .where('object_id', 'in', [chat.threadId, chat.userMessageId, chat.turnId, chat.runId])
      .execute()
    await db
      .deleteFrom('semantic_source_admission_checkpoint')
      .where('tenant_id', '=', TENANT_ID)
      .where('source_family', '=', 'chat')
      .execute()
    await db.deleteFrom('chat_threads').where('id', '=', chat.threadId).execute()
    await db.deleteFrom('agent_session').where('id', '=', chat.sessionId).execute()
    await db.destroy()
  })

  it('recovers a missed post-commit hook exactly once through tracked Prepared Work', async () => {
    const ledger = new PreparedWorkLedgerService(db)
    const admission = new ChatAtomicUnitMaterializationTriggerService(db, {
      sourceRegistration: createChatAtomicUnitSourceRegistrationService(db),
      ledger,
      shouldEnqueue: async () => true,
    })
    const discovery = new AtomicUnitSourceDiscoveryService(db, { admission })
    const recovered = await discovery.recoverChat({
      tenantIds: [TENANT_ID],
      limit: 5,
      now: new Date(completedAt.getTime() + 60_000),
    })

    expect(recovered).toMatchObject({
      examined: 1,
      admitted: 1,
      idempotent: 0,
      failed: 0,
    })
    const job = await db
      .selectFrom('prepared_job')
      .innerJoin(
        'prepared_object_requirement as requirement',
        'requirement.id',
        'prepared_job.requirement_id'
      )
      .select([
        'prepared_job.id',
        'prepared_job.object_ref_id',
        'prepared_job.source_version',
        'prepared_job.processing_revision',
        'prepared_job.idempotency_key',
        'requirement.requirement_key',
        'requirement.source_version as requirement_source_version',
        'requirement.processing_revision as requirement_processing_revision',
        'requirement.state as requirement_state',
      ])
      .where('prepared_job.tenant_id', '=', TENANT_ID)
      .where('prepared_job.source_job_id', '=', chat.turnId)
      .executeTakeFirstOrThrow()

    expect(job).toMatchObject({
      source_version: 1,
      processing_revision: CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
      requirement_key: 'atomic_units',
      requirement_source_version: 1,
      requirement_processing_revision: CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
      requirement_state: 'pending',
    })
    expect(job.idempotency_key).toContain(`${job.object_ref_id}:1:`)

    const checkpoint = await db
      .selectFrom('semantic_source_admission_checkpoint')
      .select([
        'admission_policy_revision',
        'admission_policy_hash',
        'coverage_state',
        'cursor_completed_at',
        'cursor_occurred_at',
        'last_successful_discovery_at',
      ])
      .where('tenant_id', '=', TENANT_ID)
      .where('source_family', '=', 'chat')
      .executeTakeFirstOrThrow()
    expect(checkpoint).toMatchObject({
      admission_policy_revision: 'chat-explicit-user-only.v1',
      admission_policy_hash: '0674407106a63ef37d4711ddf1105e6af85dc2530b5892745fdcf34711e99985',
      coverage_state: 'current',
      cursor_completed_at: null,
      cursor_occurred_at: null,
      last_successful_discovery_at: expect.any(Date),
    })

    await expect(
      discovery.recoverChat({
        tenantIds: [TENANT_ID],
        limit: 5,
        now: new Date(completedAt.getTime() + 120_000),
      })
    ).resolves.toMatchObject({ examined: 0, admitted: 0, idempotent: 0 })
  })

  it('keeps A-to-B-to-A distinct, rejects stale completion, and accepts zero proposals', async () => {
    const sourceId = id()
    const sourceHashA = 'a'.repeat(64)
    const sourceHashB = 'b'.repeat(64)
    await db
      .insertInto('object_ref')
      .values({
        id: sourceId,
        tenant_id: TENANT_ID,
        workspace_id: null,
        object_type: 'chat_message',
        object_id: id(),
        source_kind: 'user_created',
        source_hash: sourceHashA,
        source_version: 1,
        creator_user_id: USER_ID,
        owner_user_id: USER_ID,
        visibility_scope: 'scope',
        privacy_flags: {},
        no_ai_usage: false,
        ai_enrichment_state: 'pending',
      })
      .execute()
    const ledger = new PreparedWorkLedgerService(db)
    const ensure = (sourceVersion: number, sourceHash: string) =>
      ledger.ensure({
        tenantId: TENANT_ID,
        objectRefId: sourceId,
        lane: 'prepared.atomic_unit',
        requirementKey: 'atomic_units',
        requirementProfileKey: 'chat',
        requirementVariant: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
        requirementDependencyKeys: [],
        sourceHash,
        sourceVersion,
        processingRevision: CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
        jobVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
        idempotencyKey: `source-processing:${sourceId}:${sourceVersion}:${CHAT_ATOMIC_UNIT_PROCESSING_REVISION}`,
      })

    try {
      const versionOne = await ensure(1, sourceHashA)
      const versionOneAgain = await new PreparedWorkLedgerService(db).ensure({
        tenantId: TENANT_ID,
        objectRefId: sourceId,
        lane: 'prepared.atomic_unit',
        requirementKey: 'atomic_units',
        requirementProfileKey: 'chat',
        requirementVariant: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
        requirementDependencyKeys: [],
        sourceHash: sourceHashA,
        sourceVersion: 1,
        processingRevision: CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
        jobVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
        idempotencyKey: `source-processing:${sourceId}:1:${CHAT_ATOMIC_UNIT_PROCESSING_REVISION}`,
      })
      expect(versionOneAgain.id).toBe(versionOne.id)

      const oldClaim = await ledger.claim({
        tenantId: TENANT_ID,
        preparedJobId: versionOne.id,
        workerId: 'old-generation-worker',
        leaseSeconds: 60,
      })
      await db
        .updateTable('object_ref')
        .set({ source_hash: sourceHashB, source_version: 2 })
        .where('tenant_id', '=', TENANT_ID)
        .where('id', '=', sourceId)
        .execute()
      const versionTwo = await ensure(2, sourceHashB)
      await db
        .updateTable('object_ref')
        .set({ source_hash: sourceHashA, source_version: 3 })
        .where('tenant_id', '=', TENANT_ID)
        .where('id', '=', sourceId)
        .execute()
      const versionThree = await ensure(3, sourceHashA)

      expect(
        new Set([versionOne.requirementId, versionTwo.requirementId, versionThree.requirementId])
          .size
      ).toBe(3)
      await expect(
        ledger.complete({
          tenantId: TENANT_ID,
          preparedJobId: versionOne.id,
          workerId: 'old-generation-worker',
          leaseGeneration: oldClaim.envelope!.leaseGeneration,
        })
      ).resolves.toBe(false)
      const recoveryNow = new Date(Date.now() + 120_000)
      await db
        .updateTable('prepared_job')
        .set({ lease_until: new Date(recoveryNow.getTime() - 1_000) })
        .where('tenant_id', '=', TENANT_ID)
        .where('id', '=', versionOne.id)
        .execute()
      await expect(
        ledger.recoverExpired({
          tenantId: TENANT_ID,
          lanes: ['prepared.atomic_unit'],
          limit: 1,
          now: recoveryNow,
        })
      ).resolves.toEqual([
        expect.objectContaining({ id: versionOne.id, status: 'retry_scheduled' }),
      ])

      const currentClaim = await ledger.claim({
        tenantId: TENANT_ID,
        preparedJobId: versionThree.id,
        workerId: 'current-generation-worker',
        leaseSeconds: 60,
      })
      expect(currentClaim.claimed).toBe(true)
      await db
        .updateTable('prepared_job')
        .set({
          metrics_json: {
            schema: CHAT_ATOMIC_UNIT_MATERIALIZATION_ARTIFACT_SCHEMA,
            profile: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
            status: 'abstained',
            source_hash: sourceHashA,
            source_version: 3,
            processing_revision: CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
            processed: 0,
            activated: 0,
            abstained: 1,
            rejected: 0,
            unit_ids: [],
            operation_ids: [],
            reasons: ['NO_ELIGIBLE_PROPOSAL'],
            extractor: null,
          },
        })
        .where('tenant_id', '=', TENANT_ID)
        .where('id', '=', versionThree.id)
        .execute()
      await expect(
        new PreparedRequirementOutputProbeService(db).verify({
          tenantId: TENANT_ID,
          preparedJobId: versionThree.id,
        })
      ).resolves.toEqual(expect.objectContaining({ verified: true, code: 'OUTPUT_VERIFIED' }))
      await expect(
        ledger.complete({
          tenantId: TENANT_ID,
          preparedJobId: versionThree.id,
          workerId: 'current-generation-worker',
          leaseGeneration: currentClaim.envelope!.leaseGeneration,
        })
      ).resolves.toBe(true)

      const generations = await db
        .selectFrom('prepared_object_requirement')
        .select(['source_version', 'source_hash', 'state', 'is_current'])
        .where('tenant_id', '=', TENANT_ID)
        .where('object_ref_id', '=', sourceId)
        .orderBy('generation_number', 'asc')
        .execute()
      expect(generations).toEqual([
        expect.objectContaining({ source_version: 1, source_hash: sourceHashA, is_current: false }),
        expect.objectContaining({ source_version: 2, source_hash: sourceHashB, is_current: false }),
        expect.objectContaining({
          source_version: 3,
          source_hash: sourceHashA,
          state: 'satisfied',
          is_current: true,
        }),
      ])
    } finally {
      await db
        .deleteFrom('object_ref')
        .where('tenant_id', '=', TENANT_ID)
        .where('id', '=', sourceId)
        .execute()
    }
  })
})
