import type { Kysely as KyselyType } from 'kysely'
import { Kysely, PostgresDialect, sql, type LogEvent } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import {
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
  id,
} from '../../tests/heartbeat/test-fixtures'
import { TENANT_WIDE_SEMANTIC_WORKSPACE_KEY } from '../atomic-units/AtomicUnitSourceAdmissionCheckpointContract'
import { PreparedObjectMetadataService } from '../prepared-metadata/PreparedObjectMetadataService'
import { PreparedSemanticSourcePolicyLifecycleService } from './PreparedSemanticSourcePolicyLifecycleService'
import { PreparedSemanticSourcePolicySchedule } from './PreparedSemanticSourcePolicySchedule'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'

const actorId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const oldPolicyHash = 'a'.repeat(64)
const newPolicyHash = 'b'.repeat(64)
const oldPolicyRevision = `rules.sha256:${oldPolicyHash}`
const newPolicyRevision = `rules.sha256:${newPolicyHash}`

describe('Prepared semantic source policy lifecycle', () => {
  let db: KyselyType<Database>
  let tenantA: string
  let tenantB: string
  let accountA: string
  let accountASecond: string
  let accountB: string

  beforeAll(async () => {
    db = createTestDb()
    tenantA = id()
    tenantB = id()
    await ensureTenant(db, tenantA)
    await ensureTenant(db, tenantB)
    await sql`
      INSERT INTO public.user_roles (user_id, tenant_id, role)
      VALUES
        (${actorId}::uuid, ${tenantA}::uuid, 'admin'),
        (${actorId}::uuid, ${tenantB}::uuid, 'admin')
      ON CONFLICT (user_id, tenant_id) DO NOTHING
    `.execute(db)
    accountA = await createIntegrationAccount(db, {
      tenantId: tenantA,
      userId: actorId,
      provider: 'google',
    })
    accountASecond = await createIntegrationAccount(db, {
      tenantId: tenantA,
      userId: actorId,
      provider: 'google',
    })
    accountB = await createIntegrationAccount(db, {
      tenantId: tenantB,
      userId: actorId,
      provider: 'google',
    })
  })

  afterAll(async () => {
    if (!db) return
    await db.deleteFrom('tenant').where('id', 'in', [tenantA, tenantB]).execute()
    await db.destroy()
  })

  async function createEmailObject(input: { tenantId: string; accountId: string; label: string }) {
    return new PreparedObjectMetadataService(db).registerObjectRef({
      tenantId: input.tenantId,
      objectType: 'email_message',
      objectId: id(),
      sourceKind: 'provider_synced',
      sourceProvider: 'google',
      sourceAccountId: input.accountId,
      sourcePayload: { fixture: input.label },
    })
  }

  async function insertCheckpoint(input: {
    tenantId: string
    sourceFamily: 'email_message' | 'email_thread' | 'email_attachment'
    accountId: string
    changeKind: 'contraction' | 'expansion' | 'profile_change'
    coverageState: 'invalidating' | 'coverage_expanding' | 'stale_reprocess_required'
    controlState?: 'active' | 'paused' | 'cancel_requested'
    policyRevision?: string
    policyHash?: string
  }): Promise<string> {
    const result = await sql<{ id: string }>`
      INSERT INTO public.semantic_source_admission_checkpoint (
        tenant_id,
        workspace_key,
        scope_kind,
        owner_user_id,
        source_family,
        source_account_id,
        admission_policy_revision,
        admission_policy_hash,
        scan_floor_at,
        coverage_state,
        policy_change_kind,
        control_state
      ) VALUES (
        ${input.tenantId}::uuid,
        ${TENANT_WIDE_SEMANTIC_WORKSPACE_KEY}::uuid,
        'tenant',
        NULL,
        ${input.sourceFamily},
        ${input.accountId}::uuid,
        ${input.policyRevision ?? newPolicyRevision},
        ${input.policyHash ?? newPolicyHash},
        '2026-08-01T00:00:00.000Z'::timestamptz,
        ${input.coverageState},
        ${input.changeKind},
        ${input.controlState ?? 'active'}
      )
      RETURNING id::text
    `.execute(db)
    return result.rows[0]!.id
  }

  async function scheduleAndClaim(input: {
    tenantId: string
    checkpointId: string
    sourceFamily: 'email_message' | 'email_thread' | 'email_attachment'
    changeKind: 'contraction' | 'expansion' | 'profile_change'
    policyRevision?: string
    policyHash?: string
  }) {
    const job = await new PreparedSemanticSourcePolicySchedule(db).ensureCheckpoint({
      tenantId: input.tenantId,
      checkpointId: input.checkpointId,
      sourceFamily: input.sourceFamily,
      policyRevision: input.policyRevision ?? newPolicyRevision,
      policyHash: input.policyHash ?? newPolicyHash,
      changeKind: input.changeKind,
    })
    const workerId = `semantic-policy-${id()}`
    const claim = await new PreparedWorkLedgerService(db).claim({
      tenantId: input.tenantId,
      preparedJobId: job.id,
      workerId,
      leaseSeconds: 60,
    })
    expect(claim.claimed).toBe(true)
    expect(claim.envelope).not.toBeNull()
    return { job, workerId, leaseGeneration: claim.envelope!.leaseGeneration }
  }

  it('invalidates only the affected tenant generation and completes with an honest partial gap', async () => {
    const objectA = await createEmailObject({
      tenantId: tenantA,
      accountId: accountA,
      label: 'tenant-a',
    })
    const objectB = await createEmailObject({
      tenantId: tenantB,
      accountId: accountB,
      label: 'tenant-b',
    })
    const ledger = new PreparedWorkLedgerService(db)
    const oldA = await ledger.ensure({
      tenantId: tenantA,
      objectRefId: objectA.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      sourceHash: objectA.source_hash,
      admissionPolicyRevision: oldPolicyRevision,
      admissionPolicyHash: oldPolicyHash,
      jobVersion: 'semantic-policy-fixture.v1',
      idempotencyKey: `semantic-policy-old-a:${id()}`,
    })
    const oldB = await ledger.ensure({
      tenantId: tenantB,
      objectRefId: objectB.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      sourceHash: objectB.source_hash,
      admissionPolicyRevision: oldPolicyRevision,
      admissionPolicyHash: oldPolicyHash,
      jobVersion: 'semantic-policy-fixture.v1',
      idempotencyKey: `semantic-policy-old-b:${id()}`,
    })
    const checkpointId = await insertCheckpoint({
      tenantId: tenantA,
      sourceFamily: 'email_message',
      accountId: accountA,
      changeKind: 'contraction',
      coverageState: 'invalidating',
    })
    const claimed = await scheduleAndClaim({
      tenantId: tenantA,
      checkpointId,
      sourceFamily: 'email_message',
      changeKind: 'contraction',
    })

    const result = await new PreparedSemanticSourcePolicyLifecycleService(db).executeClaimed({
      tenantId: tenantA,
      preparedJobId: claimed.job.id,
      workerId: claimed.workerId,
      leaseGeneration: claimed.leaseGeneration,
    })

    expect(result).toMatchObject({ completed: true, nextPreparedJobId: null })
    expect(result.metrics).toMatchObject({
      outcome: 'prepared_generations_invalidated',
      invalidated_requirement_count: 1,
      cancelled_job_count: 1,
      has_more: false,
    })
    await expect(
      db
        .selectFrom('prepared_object_requirement')
        .select(['is_current', 'state', 'policy_status', 'readiness_status', 'blocker_code'])
        .where('tenant_id', '=', tenantA)
        .where('id', '=', oldA.requirementId!)
        .executeTakeFirstOrThrow()
    ).resolves.toMatchObject({
      is_current: false,
      state: 'stale',
      policy_status: 'blocked_policy',
      readiness_status: 'blocked',
      blocker_code: 'SOURCE_POLICY_CONTRACTED',
    })
    await expect(
      db
        .selectFrom('prepared_job')
        .select('status')
        .where('tenant_id', '=', tenantA)
        .where('id', '=', oldA.id)
        .executeTakeFirstOrThrow()
    ).resolves.toEqual({ status: 'cancelled' })
    await expect(
      db
        .selectFrom('prepared_object_requirement')
        .select(['is_current', 'state'])
        .where('tenant_id', '=', tenantB)
        .where('id', '=', oldB.requirementId!)
        .executeTakeFirstOrThrow()
    ).resolves.toMatchObject({ is_current: true, state: 'pending' })
    await expect(
      db
        .selectFrom('semantic_source_admission_checkpoint')
        .select(['coverage_state', 'gap_count', 'gap_codes'])
        .where('tenant_id', '=', tenantA)
        .where('id', '=', checkpointId)
        .executeTakeFirstOrThrow()
    ).resolves.toMatchObject({
      coverage_state: 'partial',
      gap_count: '1',
      gap_codes: ['durable_au_invalidation_pending'],
    })

    const retry = await new PreparedSemanticSourcePolicySchedule(db).ensureCheckpoint({
      tenantId: tenantA,
      checkpointId,
      sourceFamily: 'email_message',
      policyRevision: newPolicyRevision,
      policyHash: newPolicyHash,
      changeKind: 'contraction',
    })
    expect(retry.id).toBe(claimed.job.id)
    await expect(
      new PreparedSemanticSourcePolicySchedule(db).recoverOutstanding({
        tenantIds: [tenantA],
        limit: 10,
      })
    ).resolves.toEqual([])
  })

  it('releases paused work and cancels requested work without consuming another retry owner', async () => {
    const pausedCheckpointId = await insertCheckpoint({
      tenantId: tenantA,
      sourceFamily: 'email_thread',
      accountId: accountA,
      changeKind: 'expansion',
      coverageState: 'coverage_expanding',
      controlState: 'paused',
    })
    const paused = await scheduleAndClaim({
      tenantId: tenantA,
      checkpointId: pausedCheckpointId,
      sourceFamily: 'email_thread',
      changeKind: 'expansion',
    })
    await expect(
      new PreparedSemanticSourcePolicyLifecycleService(db).executeClaimed({
        tenantId: tenantA,
        preparedJobId: paused.job.id,
        workerId: paused.workerId,
        leaseGeneration: paused.leaseGeneration,
      })
    ).resolves.toMatchObject({ completed: true, metrics: { outcome: 'paused' } })
    await expect(
      db
        .selectFrom('prepared_job')
        .select(['status', 'attempt'])
        .where('tenant_id', '=', tenantA)
        .where('id', '=', paused.job.id)
        .executeTakeFirstOrThrow()
    ).resolves.toMatchObject({ status: 'pending', attempt: 0 })

    const cancelledCheckpointId = await insertCheckpoint({
      tenantId: tenantA,
      sourceFamily: 'email_attachment',
      accountId: accountA,
      changeKind: 'profile_change',
      coverageState: 'stale_reprocess_required',
      controlState: 'cancel_requested',
    })
    const cancelled = await scheduleAndClaim({
      tenantId: tenantA,
      checkpointId: cancelledCheckpointId,
      sourceFamily: 'email_attachment',
      changeKind: 'profile_change',
    })
    await expect(
      new PreparedSemanticSourcePolicyLifecycleService(db).executeClaimed({
        tenantId: tenantA,
        preparedJobId: cancelled.job.id,
        workerId: cancelled.workerId,
        leaseGeneration: cancelled.leaseGeneration,
      })
    ).resolves.toMatchObject({ completed: true, metrics: { outcome: 'cancelled' } })
    await expect(
      db
        .selectFrom('prepared_job')
        .select('status')
        .where('tenant_id', '=', tenantA)
        .where('id', '=', cancelled.job.id)
        .executeTakeFirstOrThrow()
    ).resolves.toEqual({ status: 'cancelled' })
    await expect(
      db
        .selectFrom('semantic_source_admission_checkpoint')
        .select('coverage_state')
        .where('tenant_id', '=', tenantA)
        .where('id', '=', cancelledCheckpointId)
        .executeTakeFirstOrThrow()
    ).resolves.toEqual({ coverage_state: 'cancelled' })
  })

  it('skips a superseded policy job and rejects partial policy identities at the database fence', async () => {
    const checkpointId = await insertCheckpoint({
      tenantId: tenantA,
      sourceFamily: 'email_message',
      accountId: accountASecond,
      changeKind: 'contraction',
      coverageState: 'invalidating',
      policyRevision: oldPolicyRevision,
      policyHash: oldPolicyHash,
    })
    const stale = await scheduleAndClaim({
      tenantId: tenantA,
      checkpointId,
      sourceFamily: 'email_message',
      changeKind: 'contraction',
      policyRevision: oldPolicyRevision,
      policyHash: oldPolicyHash,
    })
    await db
      .updateTable('semantic_source_admission_checkpoint')
      .set({
        admission_policy_revision: newPolicyRevision,
        admission_policy_hash: newPolicyHash,
        policy_change_kind: 'expansion',
        coverage_state: 'coverage_expanding',
      })
      .where('tenant_id', '=', tenantA)
      .where('id', '=', checkpointId)
      .execute()
    await expect(
      new PreparedSemanticSourcePolicyLifecycleService(db).executeClaimed({
        tenantId: tenantA,
        preparedJobId: stale.job.id,
        workerId: stale.workerId,
        leaseGeneration: stale.leaseGeneration,
      })
    ).resolves.toMatchObject({ completed: true, metrics: { outcome: 'superseded' } })

    const object = await createEmailObject({
      tenantId: tenantA,
      accountId: accountA,
      label: 'partial-policy-rejected',
    })
    const ordinary = await new PreparedWorkLedgerService(db).ensure({
      tenantId: tenantA,
      objectRefId: object.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      sourceHash: object.source_hash,
      jobVersion: 'partial-policy-fixture.v1',
      idempotencyKey: `partial-policy:${id()}`,
    })
    await expect(
      db
        .updateTable('prepared_job')
        .set({ admission_policy_revision: newPolicyRevision, admission_policy_hash: null })
        .where('tenant_id', '=', tenantA)
        .where('id', '=', ordinary.id)
        .execute()
    ).rejects.toMatchObject({ code: '23514' })
  })

  /**
   * — the lock must be TAKEN, and taken FIRST.
   *
   * This asserts statement order against a real database, not an end state, because the end state
   * is identical with and without the lock. The first version of this fix shipped with tests that
   * only compared two identity-string generators: deleting the production
   * `pg_advisory_xact_lock` line left them 6/6 green. A test that cannot fail when the thing it
   * describes is deleted is measuring its own fixture.
   *
   * Order is a correctness property here, not tidiness. `invalidatePreparedEmailSignals` takes this
   * same advisory key as the first statement in its transaction. If the lifecycle service took it
   * AFTER `lockCurrentCheckpoint`, the two paths would acquire their locks in opposite orders and
   * manufacture exactly the deadlock the lock exists to remove — strictly worse than no lock. So
   * both the presence and the position are asserted.
   */
  it('takes the tenant advisory lock before the checkpoint row lock', async () => {
    const statements: string[] = []
    // Built here rather than by extending the shared `createTestDb` fixture. Widening that
    // fixture's signature makes every suite importing it a typecheck reverse-dependent, which
    // pulled an unrelated pre-existing error in another lane's file into this PR's checked set.
    // A local instance keeps the blast radius inside this test.
    const loggedDb = new Kysely<Database>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({
          connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL,
          max: 2,
        }),
      }),
      log: (event: LogEvent) => {
        if (event.level === 'query') statements.push(event.query.sql)
      },
    })

    try {
      // Its own account: checkpoints are unique per (tenant, source family, account) partition, so
      // reusing another test's account collides on that constraint.
      const lockTestAccount = await createIntegrationAccount(db, {
        tenantId: tenantA,
        userId: actorId,
        provider: 'google',
      })
      const checkpointId = await insertCheckpoint({
        tenantId: tenantA,
        sourceFamily: 'email_message',
        accountId: lockTestAccount,
        changeKind: 'contraction',
        coverageState: 'invalidating',
      })
      const claimed = await scheduleAndClaim({
        tenantId: tenantA,
        checkpointId,
        sourceFamily: 'email_message',
        changeKind: 'contraction',
      })

      statements.length = 0
      await new PreparedSemanticSourcePolicyLifecycleService(loggedDb).executeClaimed({
        tenantId: tenantA,
        preparedJobId: claimed.job.id,
        workerId: claimed.workerId,
        leaseGeneration: claimed.leaseGeneration,
      })

      const lockIndex = statements.findIndex((statement) =>
        statement.includes('pg_advisory_xact_lock')
      )
      const checkpointLockIndex = statements.findIndex(
        (statement) =>
          statement.includes('semantic_source_admission_checkpoint') &&
          statement.toLowerCase().includes('for update')
      )

      // Fails if the production lock statement is removed.
      expect(lockIndex).toBeGreaterThanOrEqual(0)
      expect(checkpointLockIndex).toBeGreaterThanOrEqual(0)
      // Fails if it is reordered after the checkpoint row lock.
      expect(lockIndex).toBeLessThan(checkpointLockIndex)
    } finally {
      await loggedDb.destroy()
    }
  })
})
