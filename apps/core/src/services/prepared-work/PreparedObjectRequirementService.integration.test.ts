import type { Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { PreparedObjectMetadataService } from '../prepared-metadata/PreparedObjectMetadataService'
import { PREPARATION_LANE_REGISTRY_HASH } from './PreparationLaneRegistry'
import {
  PreparedObjectRequirementService,
  type MarkPreparedSemanticProcessingOutcomeInput,
  type PreparedSemanticProcessingOutcome,
} from './PreparedObjectRequirementService'
import { PreparedObjectReadinessService } from './PreparedObjectReadinessService'
import { PreparedWorkAdmissionService } from './PreparedWorkAdmissionService'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'

describe('Prepared object requirement generations', () => {
  let db: Kysely<Database>
  let tenantId: string

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    await ensureTenant(db, tenantId)
  })

  afterEach(async () => {
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  async function createObject(
    sourcePayload: Record<string, unknown>,
    noAiUsage = false,
    objectType = 'contact'
  ) {
    return new PreparedObjectMetadataService(db).registerObjectRef({
      tenantId,
      objectType,
      objectId: id(),
      sourceKind: 'provider_synced',
      sourceProvider: 'fixture',
      sourcePayload,
      noAiUsage,
    })
  }

  it('preserves superseded history and rejects completion from an old generation', async () => {
    const objectRef = await createObject({ revision: 1 })
    const ledger = new PreparedWorkLedgerService(db)
    const first = await ledger.ensure({
      tenantId,
      objectRefId: objectRef.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'deterministic@1',
      sourceHash: objectRef.source_hash,
      jobVersion: 'deterministic@1',
      idempotencyKey: `generation-one:${id()}`,
    })
    const claim = await ledger.claim({
      tenantId,
      preparedJobId: first.id,
      workerId: 'old-generation-worker',
      leaseSeconds: 60,
    })

    await db
      .updateTable('object_ref')
      .set({ source_hash: 'source-v2', source_version: 2 })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', objectRef.id)
      .execute()
    const second = await ledger.ensure({
      tenantId,
      objectRefId: objectRef.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'deterministic@1',
      sourceHash: 'source-v2',
      jobVersion: 'deterministic@1',
      idempotencyKey: `generation-two:${id()}`,
    })

    expect(second.requirementId).not.toBe(first.requirementId)
    expect(
      await ledger.complete({
        tenantId,
        preparedJobId: first.id,
        workerId: 'old-generation-worker',
        leaseGeneration: claim.envelope!.leaseGeneration,
      })
    ).toBe(false)

    const requirements = await db
      .selectFrom('prepared_object_requirement')
      .select(['id', 'generation_number', 'is_current', 'state', 'source_hash', 'superseded_at'])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRef.id)
      .orderBy('generation_number', 'asc')
      .execute()

    expect(requirements).toHaveLength(2)
    expect(requirements[0]).toMatchObject({
      id: first.requirementId,
      generation_number: 1,
      is_current: false,
      state: 'stale',
      source_hash: objectRef.source_hash,
    })
    expect(requirements[0].superseded_at).toBeInstanceOf(Date)
    expect(requirements[1]).toMatchObject({
      id: second.requirementId,
      generation_number: 2,
      is_current: true,
      state: 'pending',
      source_hash: 'source-v2',
    })
  })

  it('marks a generation satisfied only after its canonical artifact probe passes', async () => {
    const objectRef = await createObject({ revision: 1 })
    const ledger = new PreparedWorkLedgerService(db)
    const work = await ledger.ensure({
      tenantId,
      objectRefId: objectRef.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'deterministic@1',
      sourceHash: objectRef.source_hash,
      jobVersion: 'deterministic@1',
      idempotencyKey: `probe-success:${id()}`,
    })
    const claim = await ledger.claim({
      tenantId,
      preparedJobId: work.id,
      workerId: 'probe-worker',
      leaseSeconds: 60,
    })
    await db
      .insertInto('prepared_object_metadata')
      .values({
        tenant_id: tenantId,
        object_ref_id: objectRef.id,
        object_type: objectRef.object_type,
        object_id: objectRef.object_id,
        source_hash: objectRef.source_hash,
        processing_status: 'completed',
        enrichment_level: 'deterministic',
      } as any)
      .execute()

    await ledger.complete({
      tenantId,
      preparedJobId: work.id,
      workerId: 'probe-worker',
      leaseGeneration: claim.envelope!.leaseGeneration,
    })
    const requirement = await db
      .selectFrom('prepared_object_requirement')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', work.requirementId!)
      .executeTakeFirstOrThrow()

    expect(requirement).toMatchObject({
      is_current: true,
      state: 'satisfied',
      freshness_status: 'current',
      readiness_status: 'ready',
      registry_hash: PREPARATION_LANE_REGISTRY_HASH,
    })
    expect(requirement.output_fingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(requirement.output_verified_at).toBeInstanceOf(Date)
    expect(
      await new PreparedObjectReadinessService(db).evaluate({
        tenantId,
        objectRefId: objectRef.id,
        profile: 'metadata',
      })
    ).toMatchObject({ status: 'ready', tracked: true, missing: [] })
  })

  it('persists every typed email semantic processing outcome with truthful existing states', async () => {
    const requirements = new PreparedObjectRequirementService(db)
    const ledger = new PreparedWorkLedgerService(db)
    const cases: Array<{
      outcome: PreparedSemanticProcessingOutcome
      input?: Pick<
        MarkPreparedSemanticProcessingOutcomeInput,
        'processedUnitCount' | 'continuation' | 'failure'
      >
      noAiUsage?: boolean
      expected: Record<string, unknown>
    }> = [
      {
        outcome: 'eligible_unprocessed',
        expected: {
          state: 'pending',
          freshness_status: 'unknown',
          retry_status: 'eligible',
          readiness_status: 'unprepared',
        },
      },
      {
        outcome: 'queued',
        expected: {
          state: 'pending',
          freshness_status: 'unknown',
          retry_status: 'eligible',
          readiness_status: 'preparing',
        },
      },
      {
        outcome: 'processing',
        expected: {
          state: 'running',
          freshness_status: 'unknown',
          retry_status: 'eligible',
          readiness_status: 'preparing',
        },
      },
      {
        outcome: 'processed_zero_units',
        input: { processedUnitCount: 0 },
        expected: {
          state: 'satisfied',
          freshness_status: 'current',
          retry_status: 'not_applicable',
          readiness_status: 'ready',
        },
      },
      {
        outcome: 'processed_with_units',
        input: { processedUnitCount: 3 },
        expected: {
          state: 'satisfied',
          freshness_status: 'current',
          retry_status: 'not_applicable',
          readiness_status: 'ready',
        },
      },
      {
        outcome: 'partial',
        input: {
          processedUnitCount: 2,
          continuation: { remainingUnitCount: 5, nextBatchSize: 2 },
        },
        expected: {
          state: 'retry_scheduled',
          freshness_status: 'unknown',
          retry_status: 'scheduled',
          readiness_status: 'preparing',
          blocker_code: 'PARTIAL_CONTINUATION_SCHEDULED',
        },
      },
      {
        outcome: 'failed_retryable',
        input: { failure: { code: 'provider_timeout', class: 'timeout' } },
        expected: {
          state: 'retry_scheduled',
          retry_status: 'scheduled',
          readiness_status: 'preparing',
          failure_code: 'PROVIDER_TIMEOUT',
          failure_class: 'timeout',
          failure_retryable: true,
        },
      },
      {
        outcome: 'failed_terminal',
        input: { failure: { code: 'unsupported_payload', class: 'validation' } },
        expected: {
          state: 'permanent_error',
          retry_status: 'exhausted',
          readiness_status: 'error',
          failure_code: 'UNSUPPORTED_PAYLOAD',
          failure_class: 'validation',
          failure_retryable: false,
        },
      },
      {
        outcome: 'blocked_policy',
        noAiUsage: true,
        expected: {
          state: 'blocked_policy',
          policy_status: 'blocked_policy',
          retry_status: 'not_applicable',
          readiness_status: 'blocked',
          blocker_code: 'POLICY_BLOCKED',
        },
      },
      {
        outcome: 'stale_reprocess_required',
        expected: {
          state: 'stale',
          freshness_status: 'stale',
          retry_status: 'eligible',
          readiness_status: 'stale',
          blocker_code: 'STALE_REPROCESS_REQUIRED',
        },
      },
    ]

    for (const [index, testCase] of cases.entries()) {
      const objectRef = await createObject(
        { revision: index + 1 },
        testCase.noAiUsage,
        'email_message'
      )
      const work = await ledger.ensure({
        tenantId,
        objectRefId: objectRef.id,
        lane: 'prepared.atomic_unit',
        requirementKey: 'atomic_units',
        requirementVariant: 'initiative-shadow.v1',
        sourceHash: objectRef.source_hash,
        sourceVersion: objectRef.source_version,
        processingRevision: 'email-semantic.v1',
        jobVersion: 'email-semantic.v1',
        idempotencyKey: `email-semantic-${index}:${id()}`,
      })

      expect(
        await requirements.markSemanticProcessingOutcome({
          tenantId,
          preparedJobId: work.id,
          outcome: testCase.outcome,
          ...testCase.input,
        })
      ).toBe(true)

      const row = await db
        .selectFrom('prepared_object_requirement')
        .select([
          'state',
          'freshness_status',
          'policy_status',
          'retry_status',
          'readiness_status',
          'blocker_code',
          'failure_code',
          'failure_class',
          'failure_retryable',
          'state_details_json',
          'output_fingerprint',
          'output_verified_at',
          'satisfied_at',
        ])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', work.requirementId!)
        .executeTakeFirstOrThrow()

      expect(row).toMatchObject(testCase.expected)
      expect(row.state_details_json).toMatchObject({
        lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
        transition: 'semantic_processing_outcome',
        processing_outcome: testCase.outcome,
      })
      if (
        testCase.outcome === 'processed_zero_units' ||
        testCase.outcome === 'processed_with_units'
      ) {
        expect(row.output_fingerprint).toMatch(/^[a-f0-9]{64}$/)
        expect(row.output_verified_at).toBeInstanceOf(Date)
        expect(row.satisfied_at).toBeInstanceOf(Date)
      } else {
        expect(row.output_fingerprint).toBeNull()
        expect(row.output_verified_at).toBeNull()
        expect(row.satisfied_at).toBeNull()
      }
    }
  })

  it('keeps semantic outcome metadata bounded and preserves tenant, source, and email fences', async () => {
    const requirements = new PreparedObjectRequirementService(db)
    const ledger = new PreparedWorkLedgerService(db)
    const emailRef = await createObject({ revision: 1 }, false, 'email_thread')
    const emailWork = await ledger.ensure({
      tenantId,
      objectRefId: emailRef.id,
      lane: 'prepared.atomic_unit',
      requirementKey: 'atomic_units',
      requirementVariant: 'initiative-shadow.v1',
      sourceHash: emailRef.source_hash,
      sourceVersion: emailRef.source_version,
      processingRevision: 'email-semantic.v1',
      jobVersion: 'email-semantic.v1',
      idempotencyKey: `email-semantic-fences:${id()}`,
    })

    await expect(
      requirements.markSemanticProcessingOutcome({
        tenantId,
        preparedJobId: emailWork.id,
        outcome: 'partial',
      })
    ).rejects.toThrow('PREPARED_SEMANTIC_PROCESSING_CONTINUATION_REQUIRED')
    await expect(
      requirements.markSemanticProcessingOutcome({
        tenantId,
        preparedJobId: emailWork.id,
        outcome: 'failed_terminal',
        failure: { code: 'mailbox user@example.com failed', class: 'provider' },
      })
    ).rejects.toThrow('PREPARED_SEMANTIC_PROCESSING_FAILURE_CODE_INVALID')
    await expect(
      requirements.markSemanticProcessingOutcome({
        tenantId,
        preparedJobId: emailWork.id,
        outcome: 'processed_zero_units',
        processedUnitCount: 1,
      })
    ).rejects.toThrow('PREPARED_SEMANTIC_PROCESSING_OUTCOME_COUNT_MISMATCH')
    await expect(
      requirements.markSemanticProcessingOutcome({
        tenantId,
        preparedJobId: emailWork.id,
        outcome: 'queued',
        failure: { code: 'PROVIDER_TIMEOUT', class: 'timeout' },
      })
    ).rejects.toThrow('PREPARED_SEMANTIC_PROCESSING_FAILURE_NOT_ALLOWED')
    expect(
      await requirements.markSemanticProcessingOutcome({
        tenantId: id(),
        preparedJobId: emailWork.id,
        outcome: 'queued',
      })
    ).toBe(false)

    const nonEmailRef = await createObject({ revision: 1 })
    const nonEmailWork = await ledger.ensure({
      tenantId,
      objectRefId: nonEmailRef.id,
      lane: 'prepared.atomic_unit',
      requirementKey: 'atomic_units',
      requirementVariant: 'initiative-shadow.v1',
      sourceHash: nonEmailRef.source_hash,
      sourceVersion: nonEmailRef.source_version,
      processingRevision: 'contact-semantic.v1',
      jobVersion: 'contact-semantic.v1',
      idempotencyKey: `contact-semantic-fence:${id()}`,
    })
    expect(
      await requirements.markSemanticProcessingOutcome({
        tenantId,
        preparedJobId: nonEmailWork.id,
        outcome: 'queued',
      })
    ).toBe(false)

    await db
      .updateTable('object_ref')
      .set({ source_hash: 'email-source-v2', source_version: 2 })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', emailRef.id)
      .execute()
    expect(
      await requirements.markSemanticProcessingOutcome({
        tenantId,
        preparedJobId: emailWork.id,
        outcome: 'processing',
      })
    ).toBe(false)
  })

  it('keeps no_ai_usage content requirements policy-blocked', async () => {
    const objectRef = await createObject({ revision: 1 }, true)
    const work = await new PreparedWorkLedgerService(db).ensure({
      tenantId,
      objectRefId: objectRef.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'deterministic@1',
      sourceHash: objectRef.source_hash,
      jobVersion: 'deterministic@1',
      idempotencyKey: `policy-blocked:${id()}`,
    })
    const requirement = await db
      .selectFrom('prepared_object_requirement')
      .select(['state', 'policy_status', 'readiness_status', 'blocker_code'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', work.requirementId!)
      .executeTakeFirstOrThrow()

    expect(requirement).toEqual({
      state: 'blocked_policy',
      policy_status: 'blocked_no_ai_usage',
      readiness_status: 'blocked',
      blocker_code: 'NO_AI_USAGE',
    })
  })

  it('does not clear an existing no_ai_usage policy when re-registration omits it', async () => {
    const metadata = new PreparedObjectMetadataService(db)
    const objectId = id()
    await metadata.registerObjectRef({
      tenantId,
      objectType: 'contact',
      objectId,
      sourcePayload: { revision: 1 },
      noAiUsage: true,
    })
    const refreshed = await metadata.registerObjectRef({
      tenantId,
      objectType: 'contact',
      objectId,
      sourcePayload: { revision: 2 },
    })

    expect(refreshed.no_ai_usage).toBe(true)
    expect(refreshed.ai_enrichment_state).toBe('blocked_by_policy')
  })

  it('rejects an idempotency key reused for different work', async () => {
    const ledger = new PreparedWorkLedgerService(db)
    const objectRef = await createObject({ revision: 1 })
    const key = `idempotency-conflict:${id()}`
    await ledger.ensure({
      tenantId,
      objectRefId: objectRef.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'deterministic@1',
      sourceHash: objectRef.source_hash,
      jobVersion: 'deterministic@1',
      idempotencyKey: key,
    })
    await db
      .updateTable('object_ref')
      .set({ source_hash: 'source-two', source_version: 2 })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', objectRef.id)
      .execute()

    await expect(
      ledger.ensure({
        tenantId,
        objectRefId: objectRef.id,
        lane: 'object.enrich',
        requirementKey: 'metadata',
        requirementVariant: 'deterministic@1',
        sourceHash: 'source-two',
        jobVersion: 'deterministic@1',
        idempotencyKey: key,
      })
    ).rejects.toThrow('PREPARED_WORK_IDEMPOTENCY_CONFLICT')
    expect(
      await db
        .selectFrom('prepared_job')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('idempotency_key', '=', key)
        .executeTakeFirstOrThrow()
    ).toEqual({ count: '1' })
    expect(
      await db
        .selectFrom('prepared_object_requirement')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('object_ref_id', '=', objectRef.id)
        .executeTakeFirstOrThrow()
    ).toEqual({ count: '1' })
  })

  it('keeps native extraction and OCR as distinct current requirement variants', async () => {
    const objectRef = await createObject({ revision: 1 })
    const ledger = new PreparedWorkLedgerService(db)
    await ledger.ensure({
      tenantId,
      objectRefId: objectRef.id,
      lane: 'prepared.asset_extract',
      requirementKey: 'text',
      requirementVariant: 'native',
      sourceHash: objectRef.source_hash,
      jobVersion: 'asset-extract:text_extract@1',
      idempotencyKey: `native:${id()}`,
    })
    await ledger.ensure({
      tenantId,
      objectRefId: objectRef.id,
      lane: 'prepared.ocr',
      requirementKey: 'text',
      requirementVariant: 'ocr',
      sourceHash: objectRef.source_hash,
      jobVersion: 'asset-extract:ocr@1',
      idempotencyKey: `ocr:${id()}`,
    })

    const rows = await db
      .selectFrom('prepared_object_requirement')
      .select(['lane_id', 'lane_variant', 'is_current'])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRef.id)
      .where('requirement_key', '=', 'text')
      .orderBy('lane_id', 'asc')
      .execute()
    expect(rows).toEqual([
      { lane_id: 'prepared.asset_extract', lane_variant: 'native', is_current: true },
      { lane_id: 'prepared.ocr', lane_variant: 'ocr', is_current: true },
    ])
  })

  it('does not report readiness when the canonical output probe is missing', async () => {
    const objectRef = await createObject({ revision: 1 })
    const ledger = new PreparedWorkLedgerService(db)
    const work = await ledger.ensure({
      tenantId,
      objectRefId: objectRef.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'deterministic@1',
      sourceHash: objectRef.source_hash,
      jobVersion: 'deterministic@1',
      idempotencyKey: `probe-missing:${id()}`,
    })
    const claim = await ledger.claim({
      tenantId,
      preparedJobId: work.id,
      workerId: 'missing-probe-worker',
      leaseSeconds: 60,
    })
    await ledger.complete({
      tenantId,
      preparedJobId: work.id,
      workerId: 'missing-probe-worker',
      leaseGeneration: claim.envelope!.leaseGeneration,
    })

    const requirement = await db
      .selectFrom('prepared_object_requirement')
      .select(['state', 'readiness_status', 'failure_code', 'output_fingerprint'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', work.requirementId!)
      .executeTakeFirstOrThrow()
    expect(requirement).toEqual({
      state: 'blocked_unavailable',
      readiness_status: 'blocked',
      failure_code: 'OUTPUT_MISSING',
      output_fingerprint: null,
    })
    expect(
      await new PreparedObjectReadinessService(db).evaluate({
        tenantId,
        objectRefId: objectRef.id,
        profile: 'metadata',
      })
    ).toMatchObject({ status: 'not_ready', tracked: true, blocked: ['metadata'] })
  })

  it('reserves capacity for interactive work and enforces per-lane concurrency', async () => {
    const objectRef = await createObject({ revision: 1 })
    const ledger = new PreparedWorkLedgerService(db)
    const interactive = await ledger.ensure({
      tenantId,
      objectRefId: objectRef.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'interactive',
      sourceHash: objectRef.source_hash,
      jobVersion: 'interactive@1',
      idempotencyKey: `interactive:${id()}`,
      priorityClass: 'p0',
    })
    const background = await ledger.ensure({
      tenantId,
      objectRefId: objectRef.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'background',
      sourceHash: objectRef.source_hash,
      jobVersion: 'background@1',
      idempotencyKey: `background:${id()}`,
      priorityClass: 'p5',
    })

    expect(
      await ledger.claim({
        tenantId,
        preparedJobId: background.id,
        workerId: 'background-worker',
        leaseSeconds: 60,
      })
    ).toMatchObject({ claimed: false, reason: 'interactive_reserved' })

    const agedBackground = await ledger.ensure({
      tenantId,
      objectRefId: objectRef.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'aged-background',
      sourceHash: objectRef.source_hash,
      jobVersion: 'aged-background@1',
      idempotencyKey: `aged-background:${id()}`,
      priorityClass: 'p5',
    })
    await db
      .updateTable('prepared_job')
      .set({ created_at: new Date(Date.now() - 72 * 60 * 60 * 1000) })
      .where('id', '=', agedBackground.id)
      .execute()
    expect(
      await ledger.claim({
        tenantId,
        preparedJobId: agedBackground.id,
        workerId: 'aged-background-worker',
        leaseSeconds: 60,
      })
    ).toMatchObject({ claimed: true, reason: 'claimed' })
    await ledger.cancel({
      tenantId,
      preparedJobId: agedBackground.id,
      reason: 'fixture_cleanup',
    })

    expect(
      await ledger.claim({
        tenantId,
        preparedJobId: interactive.id,
        workerId: 'interactive-worker',
        leaseSeconds: 60,
      })
    ).toMatchObject({ claimed: true, reason: 'claimed' })

    const secondInteractive = await ledger.ensure({
      tenantId,
      objectRefId: objectRef.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'interactive-two',
      sourceHash: objectRef.source_hash,
      jobVersion: 'interactive-two@1',
      idempotencyKey: `interactive-two:${id()}`,
      priorityClass: 'p0',
    })
    expect(
      await ledger.claim({
        tenantId,
        preparedJobId: secondInteractive.id,
        workerId: 'interactive-worker-two',
        leaseSeconds: 60,
      })
    ).toMatchObject({ claimed: false, reason: 'capacity' })
  })

  it('enforces a hard per-tenant admission limit without hiding durable jobs', async () => {
    const objectRef = await createObject({ revision: 1 })
    const ledger = new PreparedWorkLedgerService(db)
    const jobs = []
    for (let index = 0; index < 11; index += 1) {
      jobs.push(
        await ledger.ensure({
          tenantId,
          objectRefId: objectRef.id,
          lane: 'object.enrich',
          requirementKey: 'metadata',
          requirementVariant: `queued-${index}`,
          sourceHash: objectRef.source_hash,
          jobVersion: `queued-${index}@1`,
          idempotencyKey: `queued-${index}:${id()}`,
          priorityClass: 'p3',
        })
      )
    }

    expect(
      await new PreparedWorkAdmissionService(db).evaluate({
        tenantId,
        preparedJobId: jobs[10].id,
        enforceQueueLimits: true,
      })
    ).toMatchObject({ admitted: false, reason: 'tenant_queue_limit' })

    const interactive = await ledger.ensure({
      tenantId,
      objectRefId: objectRef.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'queue-reserved-interactive',
      sourceHash: objectRef.source_hash,
      jobVersion: 'queue-reserved-interactive@1',
      idempotencyKey: `queue-reserved-interactive:${id()}`,
      priorityClass: 'p0',
    })
    expect(
      await ledger.claim({
        tenantId,
        preparedJobId: interactive.id,
        workerId: 'queue-reserved-interactive-worker',
        leaseSeconds: 60,
      })
    ).toMatchObject({ claimed: true, reason: 'claimed' })
  })

  it('ignores not-yet-due jobs when enforcing admission queue limits', async () => {
    // 150 seven-day re-scan jobs (pending, run_after a week out) aged past the
    // 12h priority promotion, were counted as "ahead" of every runnable job, and starved the
    // whole lane for a week. A job that is not due is not ahead of anything.
    const objectRef = await createObject({ revision: 1 })
    const ledger = new PreparedWorkLedgerService(db)
    const nextWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    const lastWeek = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    for (let index = 0; index < 10; index += 1) {
      const scheduled = await ledger.ensure({
        tenantId,
        objectRefId: objectRef.id,
        lane: 'object.enrich',
        requirementKey: 'metadata',
        requirementVariant: `rescan-${index}`,
        sourceHash: objectRef.source_hash,
        jobVersion: `rescan-${index}@1`,
        idempotencyKey: `rescan-${index}:${id()}`,
        priorityClass: 'p2',
        runAfter: nextWeek,
      })
      // Age the scheduled rows past the priority promotion threshold, the state that starved the
      // live lane: old enough to outrank fresh work, not due for another week.
      await db
        .updateTable('prepared_job')
        .set({ created_at: lastWeek })
        .where('id', '=', scheduled.id)
        .where('tenant_id', '=', tenantId)
        .execute()
    }

    const due = await ledger.ensure({
      tenantId,
      objectRefId: objectRef.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'due-now',
      sourceHash: objectRef.source_hash,
      jobVersion: 'due-now@1',
      idempotencyKey: `due-now:${id()}`,
      priorityClass: 'p2',
    })
    const decision = await new PreparedWorkAdmissionService(db).evaluate({
      tenantId,
      preparedJobId: due.id,
      enforceQueueLimits: true,
    })
    expect(decision).toMatchObject({ admitted: true, reason: 'admitted' })
    expect(decision.counts.tenantAhead).toBe(0)
  })

  it('uses the ledger as the retry owner and rejects completion after cancellation', async () => {
    const objectRef = await createObject({ revision: 1 })
    const ledger = new PreparedWorkLedgerService(db)
    const retryWork = await ledger.ensure({
      tenantId,
      objectRefId: objectRef.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'retry',
      sourceHash: objectRef.source_hash,
      jobVersion: 'retry@1',
      idempotencyKey: `retry:${id()}`,
    })
    const retryClaim = await ledger.claim({
      tenantId,
      preparedJobId: retryWork.id,
      workerId: 'retry-worker',
      leaseSeconds: 60,
    })
    expect(
      await ledger.fail({
        tenantId,
        preparedJobId: retryWork.id,
        workerId: 'retry-worker',
        leaseGeneration: retryClaim.envelope!.leaseGeneration,
        error: { code: 'PROVIDER_TIMEOUT' },
      })
    ).toBe('retry_scheduled')
    expect(
      await db
        .selectFrom('prepared_job')
        .select(['status', 'error_json'])
        .where('id', '=', retryWork.id)
        .executeTakeFirstOrThrow()
    ).toMatchObject({
      status: 'retry_scheduled',
      error_json: { class: 'timeout', retryable: true },
    })

    const cancelIdempotencyKey = `cancel:${id()}`
    const cancelWorkInput = {
      tenantId,
      objectRefId: objectRef.id,
      lane: 'object.enrich',
      requirementKey: 'metadata',
      requirementVariant: 'cancel',
      sourceHash: objectRef.source_hash,
      jobVersion: 'cancel@1',
      idempotencyKey: cancelIdempotencyKey,
      priorityClass: 'p0',
    } as const
    const cancelWork = await ledger.ensure(cancelWorkInput)
    const cancelClaim = await ledger.claim({
      tenantId,
      preparedJobId: cancelWork.id,
      workerId: 'cancel-worker',
      leaseSeconds: 60,
    })
    expect(
      await ledger.cancel({ tenantId, preparedJobId: cancelWork.id, reason: 'user_stop' })
    ).toBe(true)
    expect(
      await ledger.hasActiveLease({
        tenantId,
        preparedJobId: cancelWork.id,
        workerId: 'cancel-worker',
        leaseGeneration: cancelClaim.envelope!.leaseGeneration,
      })
    ).toBe(false)
    expect(
      await ledger.complete({
        tenantId,
        preparedJobId: cancelWork.id,
        workerId: 'cancel-worker',
        leaseGeneration: cancelClaim.envelope!.leaseGeneration,
      })
    ).toBe(false)
    expect(
      await db
        .selectFrom('prepared_object_requirement')
        .select(['state', 'readiness_status'])
        .where('id', '=', cancelWork.requirementId!)
        .executeTakeFirstOrThrow()
    ).toEqual({ state: 'cancelled', readiness_status: 'blocked' })

    await ledger.ensure(cancelWorkInput)
    expect(
      await db
        .selectFrom('prepared_job')
        .select('status')
        .where('id', '=', cancelWork.id)
        .executeTakeFirstOrThrow()
    ).toEqual({ status: 'cancelled' })
    await ledger.ensure({
      ...cancelWorkInput,
      reactivateCancelled: true,
    })
    expect(
      await db
        .selectFrom('prepared_job')
        .select('status')
        .where('id', '=', cancelWork.id)
        .executeTakeFirstOrThrow()
    ).toEqual({ status: 'pending' })
  })
})
