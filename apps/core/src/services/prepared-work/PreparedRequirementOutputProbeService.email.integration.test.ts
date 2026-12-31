import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { PreparedObjectMetadataService } from '../prepared-metadata/PreparedObjectMetadataService'
import { PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS } from './PreparationLaneRegistry'
import {
  PreparedObjectRequirementService,
  type MarkPreparedSemanticProcessingOutcomeInput,
  type PreparedSemanticProcessingOutcome,
} from './PreparedObjectRequirementService'
import {
  PREPARED_SEMANTIC_PROCESSING_OUTCOME_SCHEMA,
  PreparedRequirementOutputProbeService,
} from './PreparedRequirementOutputProbeService'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'

const PROCESSING_REVISION = 'a'.repeat(64)
const POLICY_HASH = 'b'.repeat(64)
const POLICY_REVISION = `rules.sha256:${POLICY_HASH}`
const WORKER_ID = 'email-materialization-worker'

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

describe('PreparedRequirementOutputProbeService email outcomes', () => {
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

  async function createWork(
    variant: (typeof PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS)[number]
  ) {
    const objectType = variant.startsWith('email-message')
      ? 'email_message'
      : variant.startsWith('email-thread')
        ? 'email_thread'
        : 'email_attachment'
    const objectRef = await new PreparedObjectMetadataService(db).registerObjectRef({
      tenantId,
      objectType,
      objectId: id(),
      sourceKind: 'provider_synced',
      sourceProvider: 'fixture',
      sourcePayload: { variant, revision: id() },
      noAiUsage: false,
    })
    const work = await new PreparedWorkLedgerService(db).ensure({
      tenantId,
      objectRefId: objectRef.id,
      sourceJobTable: objectType,
      sourceJobId: objectRef.object_id,
      lane: 'prepared.atomic_unit',
      requirementKey: 'atomic_units',
      requirementProfileKey: 'email',
      requirementVariant: variant,
      requirementDependencyKeys: [],
      sourceHash: objectRef.source_hash,
      sourceVersion: objectRef.source_version,
      processingRevision: PROCESSING_REVISION,
      admissionPolicyRevision: POLICY_REVISION,
      admissionPolicyHash: POLICY_HASH,
      jobVersion: variant,
      idempotencyKey: `${variant}:${id()}`,
    })
    return { objectRef, work }
  }

  async function mark(
    preparedJobId: string,
    outcome: PreparedSemanticProcessingOutcome,
    extra: Pick<
      MarkPreparedSemanticProcessingOutcomeInput,
      'processedUnitCount' | 'continuation' | 'failure'
    > = {}
  ) {
    expect(
      await new PreparedObjectRequirementService(db).markSemanticProcessingOutcome({
        tenantId,
        preparedJobId,
        outcome,
        ...extra,
      })
    ).toBe(true)
  }

  async function claim(preparedJobId: string) {
    const claimed = await new PreparedWorkLedgerService(db).claim({
      tenantId,
      preparedJobId,
      workerId: WORKER_ID,
      leaseSeconds: 180,
    })
    expect(claimed).toMatchObject({ claimed: true, reason: 'claimed' })
    expect(claimed.envelope).not.toBeNull()
    return claimed.envelope!
  }

  it('verifies only exact zero-unit and with-units terminal outcomes for all email variants', async () => {
    const cases = [
      {
        variant: PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS[0],
        outcome: 'processed_zero_units' as const,
        count: 0,
      },
      {
        variant: PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS[1],
        outcome: 'processed_with_units' as const,
        count: 2,
      },
      {
        variant: PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS[2],
        outcome: 'processed_with_units' as const,
        count: 1,
      },
    ]

    for (const testCase of cases) {
      const { work } = await createWork(testCase.variant)
      const lease = await claim(work.id)
      await mark(work.id, testCase.outcome, { processedUnitCount: testCase.count })

      expect(
        await new PreparedWorkLedgerService(db).complete({
          tenantId,
          preparedJobId: work.id,
          workerId: WORKER_ID,
          leaseGeneration: lease.leaseGeneration,
        })
      ).toBe(true)

      await expect(
        new PreparedRequirementOutputProbeService(db).verify({
          tenantId,
          preparedJobId: work.id,
        })
      ).resolves.toMatchObject({
        verified: true,
        code: 'OUTPUT_VERIFIED',
        outputFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        metadata: {
          schema: PREPARED_SEMANTIC_PROCESSING_OUTCOME_SCHEMA,
          profile: testCase.variant,
          source_version: work.sourceVersion,
          processing_revision: PROCESSING_REVISION,
          admission_policy_revision: POLICY_REVISION,
          admission_policy_hash: POLICY_HASH,
          processing_outcome: testCase.outcome,
          processed_unit_count: testCase.count,
        },
      })

      await expect(
        db
          .selectFrom('prepared_job')
          .select(['status', 'lease_owner', 'lease_until'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', work.id)
          .executeTakeFirstOrThrow()
      ).resolves.toMatchObject({ status: 'completed', lease_owner: null, lease_until: null })
    }
  })

  it('refuses completion by the wrong worker or lease generation', async () => {
    const { work } = await createWork(PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS[0])
    const lease = await claim(work.id)
    await mark(work.id, 'processed_zero_units', { processedUnitCount: 0 })
    const ledger = new PreparedWorkLedgerService(db)

    await expect(
      ledger.complete({
        tenantId,
        preparedJobId: work.id,
        workerId: 'wrong-worker',
        leaseGeneration: lease.leaseGeneration,
      })
    ).resolves.toBe(false)
    await expect(
      ledger.complete({
        tenantId,
        preparedJobId: work.id,
        workerId: WORKER_ID,
        leaseGeneration: lease.leaseGeneration + 1,
      })
    ).resolves.toBe(false)
    await expect(
      db
        .selectFrom('prepared_job')
        .select(['status', 'lease_owner', 'lease_generation'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', work.id)
        .executeTakeFirstOrThrow()
    ).resolves.toMatchObject({
      status: 'running',
      lease_owner: WORKER_ID,
      lease_generation: String(lease.leaseGeneration),
    })

    await expect(
      ledger.complete({
        tenantId,
        preparedJobId: work.id,
        workerId: WORKER_ID,
        leaseGeneration: lease.leaseGeneration,
      })
    ).resolves.toBe(true)
  })

  it('rejects a completed outcome whose persisted probe profile is not exact', async () => {
    const { work } = await createWork(PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS[0])
    const lease = await claim(work.id)
    await mark(work.id, 'processed_zero_units', { processedUnitCount: 0 })
    await expect(
      new PreparedWorkLedgerService(db).complete({
        tenantId,
        preparedJobId: work.id,
        workerId: WORKER_ID,
        leaseGeneration: lease.leaseGeneration,
      })
    ).resolves.toBe(true)
    await db
      .updateTable('prepared_object_requirement')
      .set({
        state_details_json: sql`jsonb_set(
          state_details_json,
          '{probe,profile}',
          ${JSON.stringify('email-message-materialization.stale.v1')}::jsonb
        )`,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', work.requirementId!)
      .execute()

    await expect(
      new PreparedRequirementOutputProbeService(db).verify({
        tenantId,
        preparedJobId: work.id,
      })
    ).resolves.toMatchObject({
      verified: false,
      code: 'OUTPUT_STALE',
      outputFingerprint: null,
    })
  })

  it('rejects every non-terminal, partial, failed, blocked, and stale semantic outcome', async () => {
    const cases: Array<{
      outcome: Exclude<
        PreparedSemanticProcessingOutcome,
        'processed_zero_units' | 'processed_with_units'
      >
      extra?: Pick<
        MarkPreparedSemanticProcessingOutcomeInput,
        'processedUnitCount' | 'continuation' | 'failure'
      >
    }> = [
      { outcome: 'eligible_unprocessed' },
      { outcome: 'queued' },
      { outcome: 'processing' },
      {
        outcome: 'partial',
        extra: {
          processedUnitCount: 1,
          continuation: { remainingUnitCount: 2, nextBatchSize: 1 },
        },
      },
      {
        outcome: 'failed_retryable',
        extra: { failure: { code: 'PROVIDER_TIMEOUT', class: 'timeout' } },
      },
      {
        outcome: 'failed_terminal',
        extra: { failure: { code: 'SOURCE_INVALID', class: 'validation' } },
      },
      { outcome: 'blocked_policy' },
      { outcome: 'stale_reprocess_required' },
    ]

    for (const testCase of cases) {
      const { work } = await createWork(PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS[0])
      await mark(work.id, testCase.outcome, testCase.extra)
      const result = await new PreparedRequirementOutputProbeService(db).verify({
        tenantId,
        preparedJobId: work.id,
      })

      expect(result.verified).toBe(false)
      expect(result.outputFingerprint).toBeNull()
    }
  })

  it('rejects job/requirement source, processing, and admission identity drift', async () => {
    const mutations = [
      { source_version: 2 },
      { processing_revision: 'c'.repeat(64) },
      { admission_policy_revision: 'rules.sha256:stale' },
      { admission_policy_hash: 'd'.repeat(64) },
    ]

    for (const mutation of mutations) {
      const { work } = await createWork(PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS[1])
      await mark(work.id, 'processed_with_units', { processedUnitCount: 2 })
      await db
        .updateTable('prepared_object_requirement')
        .set(mutation)
        .where('tenant_id', '=', tenantId)
        .where('id', '=', work.requirementId!)
        .execute()

      await expect(
        new PreparedRequirementOutputProbeService(db).verify({
          tenantId,
          preparedJobId: work.id,
        })
      ).resolves.toMatchObject({
        verified: false,
        code: 'OUTPUT_STALE',
        outputFingerprint: null,
      })
    }
  })

  it('rejects superseded requirements and wrong object or lane ownership', async () => {
    const wrongObjectRef = await new PreparedObjectMetadataService(db).registerObjectRef({
      tenantId,
      objectType: 'email_message',
      objectId: id(),
      sourceKind: 'provider_synced',
      sourceProvider: 'fixture',
      sourcePayload: { revision: id() },
      noAiUsage: false,
    })
    const mutations = [
      { is_current: false },
      { object_ref_id: wrongObjectRef.id },
      { lane_id: 'prepared.signal' },
    ]

    for (const mutation of mutations) {
      const { work } = await createWork(PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS[0])
      await mark(work.id, 'processed_zero_units', { processedUnitCount: 0 })
      await db
        .updateTable('prepared_object_requirement')
        .set(mutation)
        .where('tenant_id', '=', tenantId)
        .where('id', '=', work.requirementId!)
        .execute()

      await expect(
        new PreparedRequirementOutputProbeService(db).verify({
          tenantId,
          preparedJobId: work.id,
        })
      ).resolves.toMatchObject({
        verified: false,
        code: 'OUTPUT_STALE',
        outputFingerprint: null,
      })
    }
  })

  it('rejects terminal count and deterministic output-fingerprint mismatches', async () => {
    const countMismatch = await createWork(PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS[2])
    await mark(countMismatch.work.id, 'processed_with_units', { processedUnitCount: 2 })
    await db
      .updateTable('prepared_object_requirement')
      .set({
        state_details_json: jsonb({
          transition: 'semantic_processing_outcome',
          processing_outcome: 'processed_with_units',
          processed_unit_count: 0,
        }),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', countMismatch.work.requirementId!)
      .execute()
    await expect(
      new PreparedRequirementOutputProbeService(db).verify({
        tenantId,
        preparedJobId: countMismatch.work.id,
      })
    ).resolves.toMatchObject({
      verified: false,
      code: 'OUTPUT_QUALITY_INSUFFICIENT',
      outputFingerprint: null,
    })

    const fingerprintMismatch = await createWork(
      PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS[0]
    )
    await mark(fingerprintMismatch.work.id, 'processed_zero_units', { processedUnitCount: 0 })
    await db
      .updateTable('prepared_object_requirement')
      .set({ output_fingerprint: 'f'.repeat(64) })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fingerprintMismatch.work.requirementId!)
      .execute()
    await expect(
      new PreparedRequirementOutputProbeService(db).verify({
        tenantId,
        preparedJobId: fingerprintMismatch.work.id,
      })
    ).resolves.toMatchObject({
      verified: false,
      code: 'OUTPUT_STALE',
      outputFingerprint: null,
    })
  })

  it.each([
    ['string', '0'],
    ['null', null],
    ['boolean', false],
    ['object', { value: 0 }],
  ])('rejects a %s processed count before a stale fingerprint', async (_type, invalidCount) => {
    const { work } = await createWork(PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS[0])
    await mark(work.id, 'processed_zero_units', { processedUnitCount: 0 })
    await db
      .updateTable('prepared_object_requirement')
      .set({
        state_details_json: jsonb({
          transition: 'semantic_processing_outcome',
          processing_outcome: 'processed_zero_units',
          processed_unit_count: invalidCount,
        }),
        output_fingerprint: 'f'.repeat(64),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', work.requirementId!)
      .execute()

    await expect(
      new PreparedRequirementOutputProbeService(db).verify({
        tenantId,
        preparedJobId: work.id,
      })
    ).resolves.toMatchObject({
      verified: false,
      code: 'OUTPUT_QUALITY_INSUFFICIENT',
      outputFingerprint: null,
    })
  })
})
