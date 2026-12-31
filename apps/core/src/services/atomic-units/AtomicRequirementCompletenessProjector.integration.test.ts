import { randomUUID } from 'node:crypto'

import { sql, type Insertable, type Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type {
  Database,
  PreparedJobStatus,
  PreparedObjectRequirementTable,
} from '../../config/database'
import {
  cleanupTenant,
  createTenantContextTestDb,
  createTestDb,
  ensureTenant,
  id,
} from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  bytes,
  cleanupAtomicObjectContextFixture,
  emptyJsonObject,
  hex,
  insertFencedHead,
  jsonText,
  requirementRow,
  seedObjectRef,
} from './__tests__/atomicObjectContextIntegrationFixtures'
import {
  createAtomicRequirementCompletenessProjector,
  MAX_COMPLETENESS_REQUIREMENTS,
  type AtomicCompletenessVerdict,
} from './AtomicRequirementCompletenessProjector'

/**
 * First real execution of the completeness projector's repository reads.
 *
 * The pure core is covered by unit tests; what only a database can prove is that the four
 * aggregate shapes the Kysely adapter builds — candidate GROUP BY, head CASE count, prepared_job
 * status filter, retrieval-index single-row read — are valid SQL against the live schema. The
 * projector turns any repository throw into `unavailable`, so a broken query would otherwise look
 * like a fail-closed answer instead of a defect: every test here pins a concrete state, and the
 * query-shape test asserts `unavailable` never appears.
 */

const SEGMENT_KEYS = ['text', 'pages', 'tables'] as const
const REPRESENTATION_KEYS = ['chunks', 'atomic_units'] as const
const EMBEDDING_KEYS = ['embeddings', 'retrieval_index'] as const
const COMPLETE_KEYS = [...SEGMENT_KEYS, ...REPRESENTATION_KEYS, ...EMBEDDING_KEYS]
/**
 * Skips instead of failing when the isolated integration harness is absent: these suites need the
 * provisioned test database, and the runner is the only place that env exists.
 */
const integration =
  process.env.SARA_INTEGRATION_TESTS === '1' && process.env.SARA_TEST_ADMIN_DATABASE_URL
    ? describe.sequential
    : describe.skip

integration('Atomic requirement completeness projection over a real requirement DAG', () => {
  let db: Kysely<Database>
  // Candidate intake reaches SECURITY DEFINER triggers that forced RLS applies to, so it needs
  // Core's tenant-context connection rather than the plain admin pool. See insertCandidate.
  let tenantContextDb: Kysely<Database>
  let tenantId: string
  let objectRefId: string
  let sourceHash: string

  beforeEach(async () => {
    db = createTestDb()
    tenantContextDb = createTenantContextTestDb()
    tenantId = id()
    await ensureTenant(db, tenantId)
    const seeded = await seedObjectRef(db, { tenantId })
    objectRefId = seeded.objectRefId
    sourceHash = seeded.sourceHash
  })

  afterEach(async () => {
    await cleanupAtomicObjectContextFixture(db, tenantId)
    await cleanupTenant(db, tenantId)
    await tenantContextDb.destroy()
    await db.destroy()
  })

  function row(
    overrides: Partial<Insertable<PreparedObjectRequirementTable>> & { requirement_key: string }
  ): Insertable<PreparedObjectRequirementTable> {
    return requirementRow({ tenantId, objectRefId, sourceHash }, overrides)
  }

  async function seedCompleteDag(): Promise<void> {
    await db
      .insertInto('prepared_object_requirement')
      .values(COMPLETE_KEYS.map((requirement_key) => row({ requirement_key })))
      .execute()
    await db
      .insertInto('prepared_retrieval_index_state')
      .values({
        tenant_id: tenantId,
        object_ref_id: objectRefId,
        source_hash: sourceHash,
        registry_hash: hex(),
        index_version: 'au4-integration-v1',
        status: 'ready',
        sparse_chunk_count: 3,
        dense_embedding_count: 3,
        embedding_provider: null,
        embedding_model: null,
        artifact_fingerprint: null,
        indexed_at: new Date(),
        invalidated_at: null,
      })
      .execute()
    // An inactive head carries no current unit by design, so it must not read as unpublished.
    await insertFencedHead(db, {
      tenantId,
      objectRefId,
      exposureState: 'inactive',
      cardinalityKey: 'singleton-inactive',
    })
    // A decided candidate proves the GROUP BY runs without holding the object back.
    await insertCandidate(tenantContextDb, { tenantId, objectRefId, status: 'accepted' })
  }

  async function project(): Promise<AtomicCompletenessVerdict> {
    return createAtomicRequirementCompletenessProjector(db).projectObject({
      tenantId,
      objectRefId,
      currentSourceHash: sourceHash,
    })
  }

  it('answers complete only when every persisted dimension is satisfied and versioned', async () => {
    await seedCompleteDag()

    const verdict = await project()

    expect(verdict.state).toBe('complete')
    expect(verdict.conditions).toEqual({
      planned_segments_terminal: true,
      proposals_reconciled: true,
      current_head_publication_complete: true,
      representations_current: true,
      embedding_index_revision_match: true,
      no_retryable_required_work: true,
    })
    expect(verdict.bounded).toBe(false)
    expect(verdict.limitations).toEqual([])
  })

  it('reports a diverged source hash as stale rather than complete', async () => {
    await seedCompleteDag()
    await db
      .updateTable('prepared_object_requirement')
      .set({ source_hash: `diverged-${hex()}` })
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .where('requirement_key', '=', 'chunks')
      .execute()

    const verdict = await project()

    expect(verdict.state).toBe('stale')
    expect(verdict.limitations).toContain('SOURCE_HASH_DIVERGED')
    expect(verdict.conditions.representations_current).toBe(false)
  })

  it('reports a retry-scheduled prepared job as retrying', async () => {
    await seedCompleteDag()
    await insertJob(db, { tenantId, objectRefId, status: 'retry_scheduled', sourceHash })

    const verdict = await project()

    expect(verdict.state).toBe('retrying')
    expect(verdict.conditions.no_retryable_required_work).toBe(false)
    expect(verdict.limitations).toContain('RETRYABLE_WORK_REMAINING')
  })

  it('refuses complete for a requirement row without recorded source identity', async () => {
    await seedCompleteDag()
    await db
      .updateTable('prepared_object_requirement')
      .set({ source_version: null })
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .where('requirement_key', '=', 'text')
      .execute()

    const verdict = await project()

    expect(verdict.state).toBe('partial')
    expect(verdict.limitations).toContain('LEGACY_UNVERSIONED_LINEAGE')
    // Lineage is never fabricated: every condition still holds, yet the answer is not complete.
    expect(Object.values(verdict.conditions).every(Boolean)).toBe(true)
  })

  it('refuses complete when the requirement page is truncated', async () => {
    await seedCompleteDag()
    const fillerCount = MAX_COMPLETENESS_REQUIREMENTS + 1 - COMPLETE_KEYS.length
    await db
      .insertInto('prepared_object_requirement')
      .values(
        Array.from({ length: fillerCount }, (_, index) =>
          // The 'zz_' prefix keeps the seven meaningful rows inside the bounded page, so this
          // isolates truncation alone flipping complete to partial.
          row({ requirement_key: `zz_filler_${String(index).padStart(4, '0')}` })
        )
      )
      .execute()

    const verdict = await project()

    expect(verdict.bounded).toBe(true)
    expect(verdict.state).toBe('partial')
    expect(verdict.limitations).toContain('COMPLETENESS_READ_BOUNDED')
    expect(Object.values(verdict.conditions).every(Boolean)).toBe(true)
  })

  it('treats a contested head as published: contradiction is not incompleteness', async () => {
    // atomic_unit_head_pointer_shape_check REQUIRES current_unit_id IS NULL on contested heads,
    // so counting them as unpublished would force partial forever on any contested subject.
    await seedCompleteDag()
    await insertFencedHead(db, {
      tenantId,
      objectRefId,
      exposureState: 'contested',
      cardinalityKey: 'singleton-contested',
    })

    const verdict = await project()

    expect(verdict.conditions.current_head_publication_complete).toBe(true)
    expect(verdict.limitations).not.toContain('HEAD_PUBLICATION_INCOMPLETE')
    expect(verdict.state).toBe('complete')
  })

  it('executes every aggregate shape against the live schema without falling back to unavailable', async () => {
    await seedCompleteDag()
    // Candidate GROUP BY across several statuses, only two of which block reconciliation.
    await insertCandidate(tenantContextDb, { tenantId, objectRefId, status: 'pending' })
    await insertCandidate(tenantContextDb, { tenantId, objectRefId, status: 'needs_review' })
    await insertCandidate(tenantContextDb, { tenantId, objectRefId, status: 'rejected' })
    // Head CASE count across a published active head and an exposure state it must ignore.
    await insertFencedHead(db, {
      tenantId,
      objectRefId,
      exposureState: 'active',
      cardinalityKey: 'singleton-active',
    })
    await insertFencedHead(db, {
      tenantId,
      objectRefId,
      exposureState: 'hidden',
      cardinalityKey: 'singleton-hidden',
    })
    // prepared_job status filter: only pending, running and retry_scheduled may count.
    await insertJob(db, { tenantId, objectRefId, status: 'running', sourceHash })
    await insertJob(db, { tenantId, objectRefId, status: 'completed', sourceHash })
    await insertJob(db, { tenantId, objectRefId, status: 'cancelled', sourceHash })

    const verdict = await project()

    // A SQL defect surfaces as `unavailable`; a concrete answer proves all four reads executed.
    expect(verdict.state).not.toBe('unavailable')
    expect(verdict.limitations).not.toContain('COMPLETENESS_UNAVAILABLE')
    expect(verdict.conditions.proposals_reconciled).toBe(false)
    expect(verdict.limitations).toContain('PROPOSALS_UNRECONCILED')
    expect(verdict.conditions.no_retryable_required_work).toBe(false)
    expect(verdict.state).toBe('retrying')
    // A published active head is excluded by the CASE, so publication still reads complete.
    expect(verdict.conditions.current_head_publication_complete).toBe(true)

    const groupedStatuses = await db
      .selectFrom('atomic_unit_candidate')
      .select(({ fn }) => ['status', fn.countAll<string>().as('count')])
      .where('tenant_id', '=', tenantId)
      .where('subject_object_ref_id', '=', objectRefId)
      .groupBy('status')
      .execute()
    expect(groupedStatuses.map((entry) => entry.status).sort()).toEqual([
      'accepted',
      'needs_review',
      'pending',
      'rejected',
    ])
  })

  it('never lets another tenant work in progress reach this object verdict', async () => {
    await seedCompleteDag()
    const otherTenantId = id()
    await ensureTenant(db, otherTenantId)
    try {
      const other = await seedObjectRef(db, { tenantId: otherTenantId })
      await db
        .insertInto('prepared_object_requirement')
        .values(
          requirementRow(
            {
              tenantId: otherTenantId,
              objectRefId: other.objectRefId,
              sourceHash: other.sourceHash,
            },
            { requirement_key: 'text', state: 'running', freshness_status: 'unknown' }
          )
        )
        .execute()

      expect((await project()).state).toBe('complete')

      const otherVerdict = await createAtomicRequirementCompletenessProjector(db).projectObject({
        tenantId: otherTenantId,
        objectRefId: other.objectRefId,
        currentSourceHash: other.sourceHash,
      })
      expect(otherVerdict.state).toBe('partial')
      expect(otherVerdict.limitations).toContain('PLANNED_SEGMENTS_NOT_TERMINAL')
    } finally {
      await cleanupAtomicObjectContextFixture(db, otherTenantId)
      await cleanupTenant(db, otherTenantId)
    }
  })
})

/**
 * Candidate intake is fenced in five layers, so the fixture follows the store's protocol exactly
 * rather than writing a decided row:
 *
 * - `atomic_unit_fence_candidate_status_v1` accepts an INSERT only in the unfenced pending shape
 *   (status 'pending', status_version 0, no decision fields, no seal, intake_transaction_id left
 *   at its `txid_current()` default);
 * - `atomic_unit_fence_candidate_child_v1` accepts a source row only while the candidate is still
 *   pending and unsealed **inside the same transaction**;
 * - sealing must set nothing but `sealed_at`, to exactly `transaction_timestamp()`, in that same
 *   transaction;
 * - the deferred constraint trigger `atomic_unit_candidate_complete_at_commit_v1` then requires,
 *   at COMMIT, a sealed candidate whose expected child counts match the rows actually written;
 * - and `atomic_unit_reserve_candidate_key_v1` writes a reservation into
 *   `atomic_unit_candidate_key_registry`, which is FORCE ROW LEVEL SECURITY with a single INSERT
 *   policy `WITH CHECK (app_current_tenant_id() = tenant_id)` granted to the trigger's
 *   SECURITY DEFINER owner. That owner is neither superuser nor BYPASSRLS, so the outer admin
 *   session's RLS bypass does not reach it: this write only succeeds when the `app.tenant_id`
 *   GUC is set, which is why intake runs on Core's tenant-context connection inside
 *   `runWithDatabaseTenantContext` while every other fixture write stays on the plain admin pool.
 *   The deferred trigger and the child fence are SECURITY DEFINER readers of the same forced-RLS
 *   tables, so the context has to span the whole transaction through COMMIT.
 *
 * `expected_source_count` must be > 0, so one source row is mandatory; `expected_evidence_count`
 * may be zero, so no evidence child is needed. The decided status is a separate statement that
 * bumps status_version by one and touches only the five decision columns the fence permits, with
 * the fields `atomic_unit_candidate_decision_shape_check` requires for a terminal status.
 *
 * `created_at` is supplied explicitly and reused verbatim as the children's
 * `candidate_created_at`, exactly as the store does, because the child fence joins on
 * `candidate_record.created_at = NEW.candidate_created_at`. Letting the column default to
 * `now()` and reading it back cannot satisfy that join: PostgreSQL stores timestamptz at
 * microsecond resolution while node-postgres parses it into a millisecond-precision JS Date, so
 * the value sent back differs from the stored one whenever the microseconds are not a whole
 * millisecond. It is also the partition key for both tables.
 */
async function insertCandidate(
  db: Kysely<Database>,
  input: {
    tenantId: string
    objectRefId: string
    status: 'pending' | 'needs_review' | 'accepted' | 'rejected'
  }
): Promise<void> {
  const candidateId = randomUUID()
  // Kept a few seconds behind the server clock so the seal's `transaction_timestamp()` always
  // satisfies `sealed_at >= created_at` without depending on client/server clock alignment.
  const candidateCreatedAt = new Date(Date.now() - 5_000)
  await runWithDatabaseTenantContext(
    { tenantId: input.tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
    async () => {
      await db.transaction().execute(async (trx) => {
        const inserted = await trx
          .insertInto('atomic_unit_candidate')
          .values({
            id: candidateId,
            tenant_id: input.tenantId,
            subject_object_ref_id: input.objectRefId,
            primary_scope_object_ref_id: input.objectRefId,
            unit_type: 'observation',
            label_key: 'initiative.integration_probe',
            label_schema_version: 1,
            value_type: 'string',
            value_json: jsonText('integration probe') as never,
            qualifier_schema_version: 1,
            qualifiers_json: emptyJsonObject as never,
            extractor_kind: 'deterministic',
            extractor_version: 'au4-integration-v1',
            support_proposal: 'supported',
            persistence_intent: 'object_scoped',
            proposal_reason_code: 'AU4_COMPLETENESS_INTEGRATION',
            sensitivity: 'internal',
            trust_tier: 'source_explicit',
            semantic_fingerprint: bytes(),
            canonical_meaning_hash: bytes(),
            fingerprint_contract_version: 1,
            producer_idempotency_key: bytes(),
            source_set_hash: bytes(),
            evidence_set_hash: bytes(),
            expected_source_count: 1,
            expected_evidence_count: 0,
            expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
            created_at: candidateCreatedAt,
          })
          .returning(['id', 'created_at'])
          .executeTakeFirst()
        // atomic_unit_reserve_candidate_key_v1 returns NULL on a registry conflict, which skips the
        // row silently; without this the fixture would look seeded while the table stayed empty.
        expect(inserted?.id, 'candidate insert was skipped by the key reservation trigger').toBe(
          candidateId
        )
        // The child fence joins on this exact value, so a lossy round trip would break intake.
        expect(
          inserted?.created_at?.getTime(),
          'candidate created_at did not round-trip exactly'
        ).toBe(candidateCreatedAt.getTime())

        await trx
          .insertInto('atomic_unit_candidate_source')
          .values({
            tenant_id: input.tenantId,
            candidate_id: candidateId,
            candidate_created_at: candidateCreatedAt,
            source_object_ref_id: input.objectRefId,
            source_version: '1',
            source_hash: bytes(),
            source_role: 'origin',
            observed_at: candidateCreatedAt,
            policy_snapshot_json: emptyJsonObject as never,
            sensitivity: 'internal',
            canonical_address_hash: bytes(),
          })
          .execute()

        await trx
          .updateTable('atomic_unit_candidate')
          .set({ sealed_at: sql`transaction_timestamp()` as never })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', candidateId)
          .execute()
      })
      if (input.status === 'pending') return

      const terminal = input.status !== 'needs_review'
      await db
        .updateTable('atomic_unit_candidate')
        .set({
          status: input.status,
          status_version: 1,
          decided_at: terminal ? new Date() : null,
          decision_reason: terminal ? 'AU4_OBJECT_CONTEXT_FIXTURE' : null,
          decision_operation_id: terminal ? randomUUID() : null,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', candidateId)
        .execute()
    }
  )
}

async function insertJob(
  db: Kysely<Database>,
  input: {
    tenantId: string
    objectRefId: string
    status: PreparedJobStatus
    sourceHash: string
  }
): Promise<void> {
  const now = new Date()
  await db
    .insertInto('prepared_job')
    .values({
      id: randomUUID(),
      tenant_id: input.tenantId,
      object_ref_id: input.objectRefId,
      parent_broker_run_id: null,
      source_job_table: null,
      source_job_id: null,
      envelope_version: 'prepared-work.v1',
      lane: 'object.enrich',
      lane_registry_version: 'au4-integration-v1',
      lane_registry_hash: hex(),
      lane_definition_version: 'v1',
      requirement_id: null,
      source_hash: input.sourceHash,
      source_version: 1,
      processing_revision: null,
      admission_policy_revision: null,
      admission_policy_hash: null,
      job_version: 'deterministic@1',
      idempotency_key: `au4-completeness:${randomUUID()}`,
      priority_class: 'p3',
      status: input.status,
      attempt: 0,
      max_attempts: 3,
      run_after: now,
      lease_owner: null,
      lease_until: null,
      lease_generation: '0',
      trace_id: null,
      queue_job_id: null,
      error_json: null,
      metrics_json: emptyJsonObject as never,
      created_at: now,
      updated_at: now,
    })
    .execute()
}
