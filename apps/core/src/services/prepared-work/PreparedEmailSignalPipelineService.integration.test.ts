import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import {
  cleanupTenant,
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
  scopedFixtureWrite,
  id,
} from '../../tests/heartbeat/test-fixtures'
import { PreparedObjectRequirementService } from './PreparedObjectRequirementService'
import { PreparedObjectReadinessService } from './PreparedObjectReadinessService'
import { PreparedEmailSignalPipelineService } from './PreparedEmailSignalPipelineService'
import { PreparedLaneExecutionService } from './PreparedLaneExecutionService'
import {
  ensurePreparedEmailSignalRefresh,
  invalidatePreparedEmailSignals,
  preparedEmailSignalInvalidationLockIdentity,
} from './PreparedEmailSignalRefreshSchedule'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'

// Integration runs carry no root-managed runtime identity (unit runs default it in
// test/unit-guard.ts). The prepared-work ledger resolves its runtime adapter from that identity,
// so select the Dev identity before the service modules capture it at import.
vi.hoisted(() => {
  process.env.SARA_RUNTIME_ENVIRONMENT ??= 'dev'
})

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

describe('Prepared email signal pipeline', () => {
  let db: Kysely<Database>
  let tenantId: string
  let userId: string
  let accountId: string
  let threadId: string
  const now = new Date('2026-07-12T09:00:00.000Z')

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    userId = id()
    threadId = id()
    await ensureTenant(db, tenantId)
    accountId = await createIntegrationAccount(db, {
      tenantId,
      userId,
      provider: 'imap',
    })
    await db
      .updateTable('integration_account')
      .set({
        account_email: 'owner@example.test',
        last_full_sync_at: new Date('2026-07-12T10:00:00.000Z'),
      })
      .where('id', '=', accountId)
      .execute()
    await scopedFixtureWrite(db, tenantId, (trx) =>
      trx
        .insertInto('email_thread')
        .values({
          id: threadId,
          tenant_id: tenantId,
          user_id: userId,
          source_provider: 'imap',
          source_account_id: accountId,
          source_object_id: `thread-${threadId}`,
          provider_thread_id: `provider-${threadId}`,
          subject_norm: 'project request',
          subject_canonical: 'Project request',
          last_message_at: now,
          thread_kind: 'single_message',
          message_count: 1,
          inbound_count: 1,
          outbound_count: 0,
          external_domains: jsonb([]),
          participant_count: 2,
          thread_confidence: 'provider',
          thread_status: 'active',
          thread_reasoning_json: jsonb({}),
          last_direction: 'inbound',
          waiting_on: 'us',
          thread_state: 'waiting_on_us',
          ingested_at: now,
          created_at: now,
          updated_at: now,
          sync_state: 'active',
          raw: jsonb({}),
          ai_processing_state: 'completed',
        } as any)
        .execute()
    )
  })

  afterEach(async () => {
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  async function seedMessage(input: {
    direction: 'inbound' | 'outbound'
    messageId?: string
    inReplyTo?: string | null
  }): Promise<{ messageId: string; objectRefId: string; messageHeader: string }> {
    const messageId = input.messageId ?? id()
    const objectRefId = id()
    const messageHeader = `<${messageId}@example.test>`
    const sourceHash = (input.direction === 'inbound' ? 'a' : 'b').repeat(64)
    await scopedFixtureWrite(db, tenantId, (trx) =>
      trx
        .insertInto('email_message')
        .values({
          id: messageId,
          tenant_id: tenantId,
          user_id: userId,
          thread_id: threadId,
          source_provider: 'imap',
          source_account_id: accountId,
          source_object_id: `message-${messageId}`,
          internet_message_id: messageHeader,
          message_id_header: messageHeader,
          in_reply_to: input.inReplyTo ?? null,
          references: input.inReplyTo ? [input.inReplyTo] : null,
          from_addr: jsonb(
            input.direction === 'inbound'
              ? { email: 'buyer@example.test', name: 'Buyer' }
              : { email: 'owner@example.test', name: 'Owner' }
          ),
          from_email_norm:
            input.direction === 'inbound' ? 'buyer@example.test' : 'owner@example.test',
          to_addrs: jsonb(
            input.direction === 'inbound'
              ? [{ email: 'owner@example.test' }]
              : [{ email: 'buyer@example.test' }]
          ),
          to_emails_norm: jsonb(
            input.direction === 'inbound' ? ['owner@example.test'] : ['buyer@example.test']
          ),
          cc_addrs: jsonb([]),
          cc_emails_norm: jsonb([]),
          bcc_addrs: jsonb([]),
          bcc_emails_norm: jsonb([]),
          subject: 'Project request',
          snippet: 'Can you deliver this project?',
          body_clean_text: 'Can you deliver this project?',
          sent_at: input.direction === 'outbound' ? new Date(now.getTime() + 60_000) : now,
          received_at: input.direction === 'inbound' ? now : new Date(now.getTime() + 60_000),
          direction: input.direction,
          raw_headers: jsonb({}),
          raw: jsonb({}),
          ingested_at: now,
          updated_at: now,
          sync_state: 'active',
          spam_state: 'done',
          ai_processing_state: 'completed',
          feed_state: 'done',
        } as any)
        .execute()
    )
    await db
      .insertInto('object_ref')
      .values({
        id: objectRefId,
        tenant_id: tenantId,
        object_type: 'email_message',
        object_id: messageId,
        source_kind: 'provider_synced',
        source_provider: 'imap',
        source_account_id: accountId,
        source_hash: sourceHash,
        no_ai_usage: false,
      })
      .execute()
    const metadata = await new PreparedObjectRequirementService(db).ensureGeneration({
      tenantId,
      objectRefId,
      requirementKey: 'metadata',
      laneId: 'prepared.object_enrich',
      laneVariant: 'default',
      reason: 'fixture_metadata_ready',
      configVersion: 'fixture-metadata-v1',
    })
    await db
      .updateTable('prepared_object_requirement')
      .set({
        state: 'satisfied',
        freshness_status: 'current',
        dependency_status: 'ready',
        retry_status: 'not_applicable',
        readiness_status: 'ready',
        output_fingerprint: 'c'.repeat(64),
        output_verified_at: now,
        satisfied_at: now,
      })
      .where('id', '=', metadata.id)
      .execute()
    return { messageId, objectRefId, messageHeader }
  }

  it('materializes exact versioned signals and rematerializes inbound reply state', async () => {
    const inbound = await seedMessage({ direction: 'inbound' })
    const pipeline = new PreparedEmailSignalPipelineService(db)
    const first = await pipeline.ensureForObject({
      tenantId,
      objectRefId: inbound.objectRefId,
      priorityClass: 'p0',
    })
    expect(first?.lane).toBe('prepared.signal')
    await pipeline.execute({
      tenantId,
      preparedJobId: first!.id,
      workerId: `email-signal-${id()}`,
    })

    const readiness = await new PreparedObjectReadinessService(db).evaluate({
      tenantId,
      objectRefId: inbound.objectRefId,
      profile: 'email_intelligence',
    })
    expect(readiness).toMatchObject({ status: 'ready', missing: [] })
    expect(readiness.satisfied).toEqual(['metadata', 'email_signals'])

    const outbound = await seedMessage({
      direction: 'outbound',
      inReplyTo: inbound.messageHeader,
    })
    await scopedFixtureWrite(db, tenantId, (trx) =>
      trx
        .updateTable('email_thread')
        .set({
          last_message_id: outbound.messageId,
          last_message_at: new Date(now.getTime() + 60_000),
          thread_kind: 'multi_message',
          message_count: 2,
          outbound_count: 1,
          last_direction: 'outbound',
          waiting_on: 'them',
          thread_state: 'waiting_on_them',
          updated_at: new Date(now.getTime() + 60_000),
        })
        .where('id', '=', threadId)
        .execute()
    )
    const outboundJob = await pipeline.ensureForObject({
      tenantId,
      objectRefId: outbound.objectRefId,
      priorityClass: 'p0',
    })
    await pipeline.execute({
      tenantId,
      preparedJobId: outboundJob!.id,
      workerId: `email-signal-${id()}`,
    })

    const refreshedInboundJob = await db
      .selectFrom('prepared_job')
      .select(['id', 'status'])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', inbound.objectRefId)
      .where('lane', '=', 'prepared.signal')
      .where('status', '=', 'pending')
      .orderBy('created_at', 'desc')
      .executeTakeFirstOrThrow()
    await pipeline.execute({
      tenantId,
      preparedJobId: refreshedInboundJob.id,
      workerId: `email-signal-${id()}`,
    })

    const reply = await db
      .selectFrom('prepared_object_signal')
      .select(['value_json', 'coverage_json'])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', inbound.objectRefId)
      .where('signal_key', '=', 'email.reply_state')
      .where('status', '=', 'active')
      .executeTakeFirstOrThrow()
    expect(reply.value_json).toMatchObject({
      state: 'replied_after_confirmed',
      negative_claim_allowed: false,
    })
    expect(reply.coverage_json).toMatchObject({
      all_owned_identities_covered: false,
      outbound_probe_returned_count: 1,
      outbound_probe_truncated: false,
      prepared_coverage_status: 'unknown_insufficient_coverage',
    })
  })

  it('projects tenant coverage and fans refresh work into the canonical prepared lane', async () => {
    const inbound = await seedMessage({ direction: 'inbound' })
    const refresh = await ensurePreparedEmailSignalRefresh({
      db,
      tenantId,
      reason: 'integration_fixture',
      dependencyRevision: 'fixture-sync-revision',
      priorityClass: 'p0',
    })
    const dispatcher = new PreparedLaneExecutionService(db)
    const discovered = await dispatcher.discoverRunnable({ tenantIds: [tenantId], limit: 10 })
    expect(discovered).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: refresh.id, lane: 'prepared.refresh', objectRefId: null }),
      ])
    )

    const workerId = `email-refresh-${id()}`
    const claim = await new PreparedWorkLedgerService(db).claim({
      tenantId,
      preparedJobId: refresh.id,
      workerId,
      leaseSeconds: 60,
    })
    expect(claim.claimed).toBe(true)
    const result = await dispatcher.executeClaimed({
      tenantId,
      preparedJobId: refresh.id,
      workerId,
      leaseGeneration: claim.envelope!.leaseGeneration,
    })
    expect(result).toMatchObject({
      lane: 'prepared.refresh',
      completed: true,
      metrics: { scanned_object_count: 1, scheduled_signal_job_count: 1, has_more: false },
    })

    const projection = await sql<{
      scope_key: string
      coverage_status: string
      negative_claim_scope: string
    }>`
      SELECT scope_key, coverage_status, negative_claim_scope
      FROM public.prepared_email_coverage_state
      WHERE tenant_id = ${tenantId}::uuid
    `.execute(db)
    expect(projection.rows[0]?.negative_claim_scope).toBe('none')

    const signalJob = await db
      .selectFrom('prepared_job')
      .select(['id', 'lane', 'status'])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', inbound.objectRefId)
      .where('lane', '=', 'prepared.signal')
      .where('status', '=', 'pending')
      .executeTakeFirstOrThrow()
    expect(signalJob.lane).toBe('prepared.signal')
  })

  it('invalidates current signals, requirements and pending jobs against the real database', async () => {
    // Regression: the prepared_job cancellation statement builds error_json via
    // jsonb_build_object with bind parameters; without explicit ::text casts Postgres
    // rejects the whole statement (`could not determine data type of parameter $1`),
    // which broke every mail sync run's completion path (measured 2026-08-13:
    // ~1,950 looping google mail runs/day). Only a real-database round trip can pin
    // this — the failure happens at bind time, not in TypeScript.
    const inbound = await seedMessage({ direction: 'inbound' })
    const pipeline = new PreparedEmailSignalPipelineService(db)
    const pendingJob = await pipeline.ensureForObject({
      tenantId,
      objectRefId: inbound.objectRefId,
      priorityClass: 'p0',
    })
    expect(pendingJob?.id).toBeTruthy()

    const result = await invalidatePreparedEmailSignals({
      db,
      tenantId,
      reason: 'MAIL_SYNC_COVERAGE_CHANGED',
      signalKeys: ['email.reply_state'],
    })
    expect(result.requirements).toBeGreaterThan(0)
    expect(result.jobs).toBeGreaterThan(0)

    const cancelled = await db
      .selectFrom('prepared_job')
      .select(['status', 'error_json'])
      .where('id', '=', pendingJob!.id)
      .executeTakeFirstOrThrow()
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.error_json).toMatchObject({
      code: 'PREPARED_EMAIL_SIGNAL_INVALIDATED',
      reason: 'MAIL_SYNC_COVERAGE_CHANGED',
    })

    const requirement = await db
      .selectFrom('prepared_object_requirement')
      .select(['state', 'freshness_status', 'blocker_code'])
      .where('tenant_id', '=', tenantId)
      .where('requirement_key', '=', 'email_signals')
      .orderBy('evaluated_at', 'desc')
      .executeTakeFirstOrThrow()
    expect(requirement).toMatchObject({
      state: 'stale',
      freshness_status: 'stale',
      blocker_code: 'MAIL_SYNC_COVERAGE_CHANGED',
    })
  })

  it('completes two concurrent tenant invalidations without failing either one', async () => {
    // Regression: completeSyncRun invalidates for every mail run, so google and microsoft
    // finishing a sync at the same moment run two of these transactions against the same
    // tenant. Both seq-scan prepared_object_requirement, Postgres synchronizes concurrent
    // sequential scans on a table that size, and the two transactions therefore locked the
    // same rows in rotated order — 316 sync runs failed on `deadlock detected` in 24h
    // (measured dev 2026-08-13).
    //
    // Honest limit of this test: the fixture tenant holds a couple of requirement rows on a
    // near-empty table, far below the shared_buffers/4 size at which scan synchronization
    // switches on, so it cannot reproduce the deadlock against unpatched code. What it does
    // prove is the observable contract — two truly concurrent calls on two pooled connections
    // both settle successfully, exactly one of them does the work, and the tenant ends fully
    // invalidated. The serialization mechanism itself is pinned by the next test.
    const pipeline = new PreparedEmailSignalPipelineService(db)
    for (const direction of ['inbound', 'outbound'] as const) {
      const seeded = await seedMessage({ direction })
      await pipeline.ensureForObject({
        tenantId,
        objectRefId: seeded.objectRefId,
        priorityClass: 'p0',
      })
    }
    const before = await db
      .selectFrom('prepared_object_requirement')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('requirement_key', '=', 'email_signals')
      .where('is_current', '=', true)
      .execute()
    expect(before.length).toBeGreaterThan(1)

    const invalidate = () =>
      invalidatePreparedEmailSignals({
        db,
        tenantId,
        reason: 'MAIL_SYNC_COVERAGE_CHANGED',
        signalKeys: ['email.reply_state'],
      })
    const results = await Promise.all([invalidate(), invalidate()])

    expect(results[0].requirements + results[1].requirements).toBe(before.length)
    expect(results.some((result) => result.requirements === 0)).toBe(true)
    const remaining = await db
      .selectFrom('prepared_object_requirement')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('requirement_key', '=', 'email_signals')
      .where('is_current', '=', true)
      .execute()
    expect(remaining).toEqual([])
  })

  it('serializes invalidation on a per-tenant advisory lock', async () => {
    // Mechanism pin for the deadlock fix: invalidation must take
    // pg_advisory_xact_lock(hashtextextended(<identity>, 0)) as its first statement, and the
    // identity must be per tenant. Holding that exact key from an independent transaction has
    // to block the tenant's own invalidation and must not block another tenant's.
    const inbound = await seedMessage({ direction: 'inbound' })
    await new PreparedEmailSignalPipelineService(db).ensureForObject({
      tenantId,
      objectRefId: inbound.objectRefId,
      priorityClass: 'p0',
    })
    const otherTenantId = id()
    await ensureTenant(db, otherTenantId)

    let announceHolder = () => {}
    const holderHasLock = new Promise<void>((resolve) => {
      announceHolder = resolve
    })
    let releaseHolder = () => {}
    const holderReleased = new Promise<void>((resolve) => {
      releaseHolder = resolve
    })
    const holder = db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${preparedEmailSignalInvalidationLockIdentity(
        tenantId
      )}, 0))`.execute(trx)
      announceHolder()
      await holderReleased
    })

    try {
      await holderHasLock
      let settled = false
      const contender = invalidatePreparedEmailSignals({
        db,
        tenantId,
        reason: 'MAIL_SYNC_COVERAGE_CHANGED',
        signalKeys: ['email.reply_state'],
      }).then(
        (value) => {
          settled = true
          return { ok: true as const, value }
        },
        (error) => {
          settled = true
          return { ok: false as const, error }
        }
      )
      await new Promise((resolve) => setTimeout(resolve, 750))
      expect(settled).toBe(false)

      // pg_locks splits the single-bigint advisory key into classid (high 32 bits) and objid
      // (low 32 bits) with objsubid = 1. Asserting the granted row as well as the waiting one
      // keeps a wrong key decomposition from passing this test silently.
      const locks = await sql<{ granted: boolean }>`
        SELECT granted
        FROM pg_locks,
             (SELECT hashtextextended(${preparedEmailSignalInvalidationLockIdentity(
               tenantId
             )}, 0) AS key) AS advisory
        WHERE locktype = 'advisory'
          AND objsubid = 1
          AND classid = ((advisory.key >> 32) & 4294967295)::oid
          AND objid = (advisory.key & 4294967295)::oid
      `.execute(db)
      expect(locks.rows.filter((row) => row.granted)).toHaveLength(1)
      expect(locks.rows.filter((row) => !row.granted)).toHaveLength(1)

      // A different tenant hashes to a different key and must not queue behind this one.
      await expect(
        invalidatePreparedEmailSignals({
          db,
          tenantId: otherTenantId,
          reason: 'MAIL_SYNC_COVERAGE_CHANGED',
          signalKeys: ['email.reply_state'],
        })
      ).resolves.toMatchObject({ requirements: 0, jobs: 0 })

      releaseHolder()
      await holder
      const outcome = await contender
      expect(outcome).toMatchObject({ ok: true })
      expect(outcome.ok && outcome.value.requirements).toBeGreaterThan(0)
    } finally {
      releaseHolder()
      await holder.catch(() => {})
      await cleanupTenant(db, otherTenantId)
    }
  })
})
