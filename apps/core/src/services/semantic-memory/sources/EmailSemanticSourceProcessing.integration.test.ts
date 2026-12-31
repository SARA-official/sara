import { randomBytes, randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Database } from '../../../config/database'
import { createTenantContextTestDb, ensureTenant } from '../../../tests/heartbeat/test-fixtures'
import { AtomicUnitCandidateV1Schema } from '../../atomic-units/AtomicUnitTypes'
import { AtomicUnitSourceDiscoveryService } from '../../atomic-units/AtomicUnitSourceDiscoveryService'
import { createEmailSemanticSourceProductionAdapters } from '../../atomic-units/EmailSemanticSourceProductionFactory'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { ObjectIdentityResolverService } from '../../memory/ObjectIdentityResolverService'
import { PreparedObjectMetadataService } from '../../prepared-metadata/PreparedObjectMetadataService'
import { EmailContactAttributionService } from './EmailContactAttributionService'
import {
  EmailExtractionCandidateSchema,
  type EmailSemanticSourceFamily,
} from './EmailSemanticSourceContracts'
import { EmailSemanticSourceRegistrationService } from './EmailSemanticSourceRegistrationService'
import { KyselyEmailAttachmentSemanticSourceRepository } from './KyselyEmailAttachmentSemanticSourceRepository'
import { KyselyEmailSemanticSourceRegistrationRepository } from './KyselyEmailSemanticSourceRegistrationRepository'
import {
  normalizeSemanticSourceAdmissionOverrides,
  normalizeSemanticSourceSelector,
} from '../admission/SemanticSourceAdmissionContracts'
import type { SemanticSourceAdmissionDatabase } from '../admission/SemanticSourceAdmissionRuleContracts'
import { SemanticSourceAdmissionRuleService } from '../admission/SemanticSourceAdmissionRuleService'
import { GovernedEmailAtomicUnitRuntime } from '../../prepared-work/GovernedEmailAtomicUnitRuntime'
import { KyselyPreparedAtomicUnitEmailExecutionRepository } from '../../prepared-work/KyselyPreparedAtomicUnitEmailExecutionRepository'
import { KyselyPreparedAtomicUnitEmailSourceRepository } from '../../prepared-work/KyselyPreparedAtomicUnitEmailSourceRepository'
import {
  PREPARED_ASSET_ALGORITHM_VERSIONS,
  PREPARED_ASSET_CONFIG_VERSIONS,
} from '../../prepared-work/PreparedAssetReadinessService'
import {
  PreparedAtomicUnitEmailMaterializationPipelineService,
  type EmailAtomicUnitExtractorPort,
  type PreparedAtomicUnitEmailMaterializationLease,
} from '../../prepared-work/PreparedAtomicUnitEmailMaterializationPipelineService'
import {
  createPreparedAtomicUnitEmailProductionPipeline,
  createPreparedAtomicUnitEmailProductionPipelineForDeterministicTest,
} from '../../prepared-work/PreparedAtomicUnitEmailProductionFactory'
import { PreparedLaneExecutionService } from '../../prepared-work/PreparedLaneExecutionService'
import { PREPARATION_LANE_REGISTRY_HASH } from '../../prepared-work/PreparationLaneRegistry'
import { PreparedWorkLedgerService } from '../../prepared-work/PreparedWorkLedgerService'

const managedV2 =
  process.env.SARA_INTEGRATION_TESTS === '1' &&
  process.env.SARA_TEST_DATABASE_IDENTITY === 'sara-local-postgres-test-v1'
    ? describe.sequential
    : describe.skip

const ACTOR_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_C = 'c'.repeat(64)
const claimFenceIdentity = Object.freeze({
  laneRegistryHash: PREPARATION_LANE_REGISTRY_HASH,
})

interface Fixture {
  readonly tenantId: string
  readonly accountId: string
  readonly containerId: string
  readonly threadId: string
  readonly messageId: string
  readonly attachmentId: string
  readonly assetId: string
  readonly assetVersionId: string
  readonly segmentId: string
  readonly pageId: string
  readonly now: Date
}

managedV2('email semantic source production processing', () => {
  let db: Kysely<Database>
  let fixture: Fixture
  let cleanupTenantId: string | null = null
  let priorFingerprintWrappingKey: string | undefined

  beforeEach(async () => {
    priorFingerprintWrappingKey = process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
    process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = randomBytes(32).toString('base64url')
    db = createTenantContextTestDb()
    cleanupTenantId = randomUUID()
    fixture = await seedFixture(db, cleanupTenantId)
  })

  afterEach(async () => {
    try {
      if (db && cleanupTenantId) await terminalizeFixturePreparedWork(db, cleanupTenantId)
    } finally {
      try {
        if (db) await db.destroy()
      } finally {
        if (priorFingerprintWrappingKey === undefined) {
          delete process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
        } else {
          process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = priorFingerprintWrappingKey
        }
      }
    }
  })

  it('crosses the production factory seam only for exact enabled work under one total budget', async () => {
    const service = productionDiscovery(db)

    await expect(
      service.recoverRegistered({ tenantIds: [fixture.tenantId], limit: 3, now: fixture.now })
    ).resolves.toMatchObject({ examined: 0, admitted: 0, failed: 0, hasMore: false })
    await expect(readEmailProcessingCounts(db, fixture.tenantId)).resolves.toEqual({
      checkpoints: 0,
      objectRefs: 0,
      requirements: 0,
      jobs: 0,
    })

    await persistAllIncludeRules(db, fixture)
    const firstRecovery = await service.recoverRegistered({
      tenantIds: [fixture.tenantId],
      limit: 2,
      now: new Date(fixture.now.getTime() + 10_000),
    })
    await assertDiscoverySucceeded(db, fixture.tenantId, firstRecovery, 2)

    expect(firstRecovery).toMatchObject({ examined: 2, admitted: 2, failed: 0, hasMore: true })
    expect(firstRecovery.families).toEqual({
      email_message: {
        examined: 1,
        admitted: 1,
        idempotent: 0,
        skipped: 0,
        failed: 0,
        hasMore: false,
      },
      email_thread: {
        examined: 1,
        admitted: 1,
        idempotent: 0,
        skipped: 0,
        failed: 0,
        hasMore: false,
      },
    })

    const secondRecovery = await service.recoverRegistered({
      tenantIds: [fixture.tenantId],
      limit: 1,
      now: new Date(fixture.now.getTime() + 20_000),
    })
    await assertDiscoverySucceeded(db, fixture.tenantId, secondRecovery, 1)

    expect(secondRecovery).toMatchObject({
      examined: 1,
      admitted: 1,
      failed: 0,
      hasMore: false,
    })
    expect(secondRecovery.families).toEqual({
      email_message: {
        examined: 0,
        admitted: 0,
        idempotent: 0,
        skipped: 0,
        failed: 0,
        hasMore: false,
      },
      email_thread: {
        examined: 0,
        admitted: 0,
        idempotent: 0,
        skipped: 0,
        failed: 0,
        hasMore: false,
      },
      email_attachment: {
        examined: 1,
        admitted: 1,
        idempotent: 0,
        skipped: 0,
        failed: 0,
        hasMore: false,
      },
    })
    await expect(readEmailProcessingCounts(db, fixture.tenantId)).resolves.toEqual({
      checkpoints: 3,
      objectRefs: 3,
      requirements: 3,
      jobs: 3,
    })

    const rows = await readEmailWorkRows(db, fixture.tenantId)
    expect(rows.map((row) => row.object_type)).toEqual([
      'email_attachment',
      'email_message',
      'email_thread',
    ])
    for (const row of rows) {
      expect(row).toMatchObject({
        requirement_key: 'atomic_units',
        requirement_state: 'pending',
        requirement_is_current: true,
        job_lane: 'prepared.atomic_unit',
        job_status: 'pending',
        source_job_table: row.object_type,
        source_job_id: row.object_id,
        job_source_hash: row.object_source_hash,
        job_source_version: row.object_source_version,
        requirement_source_hash: row.object_source_hash,
        requirement_source_version: row.object_source_version,
      })
      expect(row.requirement_admission_policy_revision).toBe(row.job_admission_policy_revision)
      expect(row.requirement_admission_policy_hash).toBe(row.job_admission_policy_hash)
    }
  })

  it('routes a claimed job through the canonical lane and settles the unavailable capability before preparation', async () => {
    await discoverAll(db, fixture)
    const work = await readEmailWork(db, fixture.tenantId, 'email_message')
    const lease = await claim(db, fixture.tenantId, work.job_id)

    await expect(
      db
        .selectFrom('source_text_segment')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', fixture.tenantId)
        .executeTakeFirstOrThrow()
    ).resolves.toEqual({ count: '0' })

    const result = await new PreparedLaneExecutionService(db, {
      emailAtomicUnitMaterialization: createPreparedAtomicUnitEmailProductionPipeline(db),
    }).executeClaimed(lease)

    expect(result).toMatchObject({
      outcome: 'failed_terminal',
      completed: true,
      processedUnitCount: 0,
      nextPreparedJobId: null,
    })
    await expect(readSettlement(db, fixture.tenantId, work.job_id)).resolves.toMatchObject({
      job_status: 'permanent_error',
      job_lease_owner: null,
      requirement_state: 'permanent_error',
      requirement_failure_code: 'EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE',
      requirement_failure_retryable: false,
      job_error: {
        code: 'EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE',
        class: 'execution',
        retryable: false,
      },
      job_metrics: { processing_outcome: 'failed_terminal', processed_unit_count: 0 },
    })
  })

  it('revalidates an exact source generation after intake and settles stale before reconciliation', async () => {
    await discoverAll(db, fixture)
    const work = await readEmailWork(db, fixture.tenantId, 'email_attachment')
    const lease = await claim(db, fixture.tenantId, work.job_id)
    const sources = new KyselyPreparedAtomicUnitEmailSourceRepository(db)
    const governed = new GovernedEmailAtomicUnitRuntime(db)
    let reconciliationCalls = 0
    const pipeline = new PreparedAtomicUnitEmailMaterializationPipelineService({
      claims: sources,
      laneBridge: sources,
      assetReadiness: sources,
      extractor: deterministicVisualExtractor(),
      contactAttribution: new EmailContactAttributionService(new ObjectIdentityResolverService(db)),
      candidateValidator: governed,
      candidateRecords: governed,
      candidateStore: {
        intakeCandidate: async (record) => {
          const intaken = await governed.intakeCandidate(record)
          const changedAt = new Date(fixture.now.getTime() + 20_000)
          await db
            .updateTable('asset_text')
            .set({ content_hash: HASH_C, updated_at: changedAt })
            .where('asset_version_id', '=', fixture.assetVersionId)
            .executeTakeFirstOrThrow()
          const attachmentRegistrationSources = new KyselyEmailAttachmentSemanticSourceRepository(
            db
          )
          const registration = await new EmailSemanticSourceRegistrationService(
            {
              readCurrent: async (input) =>
                input.sourceFamily === 'email_attachment'
                  ? attachmentRegistrationSources.readRegistrationSource({
                      tenantId: input.tenantId,
                      sourceObjectId: input.sourceObjectId,
                    })
                  : undefined,
            },
            new KyselyEmailSemanticSourceRegistrationRepository(db, claimFenceIdentity)
          ).register({
            tenantId: fixture.tenantId,
            sourceFamily: 'email_attachment',
            sourceObjectId: fixture.attachmentId,
          })
          if (registration.status !== 'registered' || !registration.objectRef.sourceChanged) {
            throw new Error('CROSS_SEAM_SOURCE_REREGISTRATION_FAILED')
          }
          await expect(readWorkSnapshot(db, fixture.tenantId, work.job_id)).resolves.toMatchObject({
            status: 'running',
            lease_owner: lease.workerId,
            lease_generation: String(lease.leaseGeneration),
            error_json: null,
            is_current: false,
          })
          return intaken
        },
      },
      reconciler: {
        reconcile: async (candidateId) => {
          reconciliationCalls += 1
          return governed.reconcile(candidateId)
        },
      },
      completion: new KyselyPreparedAtomicUnitEmailExecutionRepository(db),
    })

    await expect(
      runWithDatabaseTenantContext(
        {
          tenantId: fixture.tenantId,
          userId: null,
          tenantRole: 'worker',
          isPlatformAdmin: false,
        },
        () => pipeline.executeClaimed(lease)
      )
    ).resolves.toMatchObject({
      outcome: 'stale_reprocess_required',
      completed: true,
      processedUnitCount: 0,
    })
    expect(reconciliationCalls).toBe(0)
    await expect(readSettlement(db, fixture.tenantId, work.job_id)).resolves.toMatchObject({
      job_status: 'skipped',
      job_lease_owner: null,
      requirement_state: 'stale',
      job_metrics: { processing_outcome: 'stale_reprocess_required' },
    })
    await expect(readAtomicCurrentCounts(db, fixture.tenantId)).resolves.toEqual({
      units: 0,
      heads: 0,
    })
  })

  it.each(['no_ai_usage', 'deleted'] as const)(
    'does not preserve a running claim across mixed source-hash and %s invalidation',
    async (invalidation) => {
      await discoverAll(db, fixture)
      const work = await readEmailWork(db, fixture.tenantId, 'email_attachment')
      const lease = await claim(db, fixture.tenantId, work.job_id)
      const sources = new KyselyEmailAttachmentSemanticSourceRepository(db)
      const source = await sources.readRegistrationSource({
        tenantId: fixture.tenantId,
        sourceObjectId: fixture.attachmentId,
      })
      if (!source) throw new Error('CROSS_SEAM_ATTACHMENT_REGISTRATION_SOURCE_MISSING')
      const changedAt = new Date(fixture.now.getTime() + 20_000)
      const registration = await runWithDatabaseTenantContext(
        {
          tenantId: fixture.tenantId,
          userId: null,
          tenantRole: 'worker',
          isPlatformAdmin: false,
        },
        () =>
          new KyselyEmailSemanticSourceRegistrationRepository(db, claimFenceIdentity).upsertExact({
            ...source,
            sourceHash: HASH_C,
            observedAt: changedAt,
            noAiUsage: invalidation === 'no_ai_usage',
            deletedAt: invalidation === 'deleted' ? changedAt : null,
          })
      )

      expect(registration).toMatchObject({
        sourceHash: HASH_C,
        sourceVersion: Number(work.object_source_version) + 1,
        sourceChanged: true,
      })
      await expect(readSettlement(db, fixture.tenantId, work.job_id)).resolves.toMatchObject({
        job_status: 'cancelled',
        job_lease_owner: null,
        job_lease_until: null,
        job_error: {
          code: invalidation === 'no_ai_usage' ? 'NO_AI_USAGE' : 'SOURCE_DELETED',
        },
        requirement_state: invalidation === 'no_ai_usage' ? 'blocked_policy' : 'tombstoned',
      })
      await expect(
        new KyselyPreparedAtomicUnitEmailExecutionRepository(db).complete({
          ...lease,
          outcome: 'stale_reprocess_required',
          metrics: { scenario: `mixed-source-hash-${invalidation}` },
        })
      ).resolves.toEqual({ accepted: false })
    }
  )

  it('leaves an expired running claim cancelled during source-hash invalidation', async () => {
    await discoverAll(db, fixture)
    const work = await readEmailWork(db, fixture.tenantId, 'email_attachment')
    const lease = await claim(db, fixture.tenantId, work.job_id)
    await db
      .updateTable('prepared_job')
      .set({ lease_until: new Date(0) })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', work.job_id)
      .executeTakeFirstOrThrow()
    const sources = new KyselyEmailAttachmentSemanticSourceRepository(db)
    const source = await sources.readRegistrationSource({
      tenantId: fixture.tenantId,
      sourceObjectId: fixture.attachmentId,
    })
    if (!source) throw new Error('CROSS_SEAM_ATTACHMENT_REGISTRATION_SOURCE_MISSING')
    const registration = await runWithDatabaseTenantContext(
      {
        tenantId: fixture.tenantId,
        userId: null,
        tenantRole: 'worker',
        isPlatformAdmin: false,
      },
      () =>
        new KyselyEmailSemanticSourceRegistrationRepository(db, claimFenceIdentity).upsertExact({
          ...source,
          sourceHash: HASH_C,
          observedAt: new Date(fixture.now.getTime() + 20_000),
        })
    )

    expect(registration).toMatchObject({
      sourceHash: HASH_C,
      sourceVersion: Number(work.object_source_version) + 1,
      sourceChanged: true,
    })
    await expect(readSettlement(db, fixture.tenantId, work.job_id)).resolves.toMatchObject({
      job_status: 'cancelled',
      job_lease_owner: null,
      job_lease_until: null,
      job_error: { code: 'SOURCE_HASH_CHANGED' },
      requirement_state: 'stale',
    })
    await expect(
      new KyselyPreparedAtomicUnitEmailExecutionRepository(db).complete({
        ...lease,
        outcome: 'stale_reprocess_required',
        metrics: { scenario: 'expired-source-hash-change' },
      })
    ).resolves.toEqual({ accepted: false })
  })

  it('persists a non-exhausted retry and keeps attachment partial work independent of its parent', async () => {
    await discoverAll(db, fixture)
    const attachment = await readEmailWork(db, fixture.tenantId, 'email_attachment')
    const parent = await readEmailWork(db, fixture.tenantId, 'email_message')
    const attachmentGenerationBefore = await readRequirementGeneration(
      db,
      fixture.tenantId,
      attachment.job_id
    )
    expect(attachmentGenerationBefore.is_current).toBe(true)
    const parentBefore = await readWorkSnapshot(db, fixture.tenantId, parent.job_id)
    const firstLease = await claim(db, fixture.tenantId, attachment.job_id)
    const retryingExtractor: EmailAtomicUnitExtractorPort = {
      async preflight() {
        return { available: true }
      },
      async extract() {
        return {
          status: 'failed_retryable',
          code: 'PROVIDER_TIMEOUT',
          failureClass: 'timeout',
        }
      },
    }
    const pipeline = createPreparedAtomicUnitEmailProductionPipelineForDeterministicTest(
      db,
      retryingExtractor
    )

    await expect(pipeline.executeClaimed(firstLease)).resolves.toMatchObject({
      outcome: 'failed_retryable',
      completed: false,
      processedUnitCount: 0,
    })
    const retry = await readSettlement(db, fixture.tenantId, attachment.job_id)
    expect(retry).toMatchObject({
      job_status: 'retry_scheduled',
      job_lease_owner: null,
      job_lease_until: null,
      requirement_state: 'retry_scheduled',
      requirement_retry_status: 'scheduled',
      requirement_failure_code: 'PROVIDER_TIMEOUT',
      requirement_failure_retryable: true,
      job_error: { code: 'PROVIDER_TIMEOUT', class: 'timeout', retryable: true },
      job_metrics: { processing_outcome: 'failed_retryable' },
    })
    await expect(
      readRequirementGeneration(db, fixture.tenantId, attachment.job_id)
    ).resolves.toEqual(attachmentGenerationBefore)

    await db
      .updateTable('prepared_job')
      .set({ run_after: new Date(0) })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', attachment.job_id)
      .executeTakeFirstOrThrow()
    await db.deleteFrom('asset_text_segment').where('id', '=', fixture.segmentId).execute()
    const secondLease = await claim(db, fixture.tenantId, attachment.job_id)

    const partialResult = await pipeline.executeClaimed(secondLease)
    expect(partialResult).toEqual({
      preparedJobId: attachment.job_id,
      lane: 'prepared.atomic_unit',
      outcome: 'partial',
      completed: false,
      processedUnitCount: 0,
      continuation: {
        schema: 'sara.email-source-continuation.v1',
        tenantId: fixture.tenantId,
        sourceFamily: 'email_attachment',
        admissionPolicyRevision: attachment.job_admission_policy_revision,
        admissionPolicyHash: attachment.job_admission_policy_hash,
        processingRevision: expect.any(String),
        cursor: {
          observedAt: expect.any(String),
          sourceObjectId: fixture.attachmentId,
        },
        limit: 1,
      },
    })
    expect(partialResult.continuation).not.toHaveProperty('remainingUnitCount')
    expect(partialResult.continuation).not.toHaveProperty('nextBatchSize')
    const partialSettlement = await readSettlement(db, fixture.tenantId, attachment.job_id)
    expect(partialSettlement).toMatchObject({
      job_status: 'retry_scheduled',
      requirement_state: 'retry_scheduled',
      job_metrics: {
        processing_outcome: 'partial',
        processed_unit_count: 0,
        continuation: {
          schema: 'sara.email-source-continuation.v1',
          sourceFamily: 'email_attachment',
        },
      },
      requirement_state_details: {
        processing_outcome: 'partial',
        processed_unit_count: 0,
        continuation: { remaining_unit_count: 1, next_batch_size: 1 },
      },
    })
    expect(partialSettlement.job_metrics.continuation).toEqual(partialResult.continuation)
    expect(partialSettlement.job_metrics.continuation).not.toHaveProperty('remainingUnitCount')
    expect(partialSettlement.job_metrics.continuation).not.toHaveProperty('nextBatchSize')
    expect(partialSettlement.requirement_state_details.continuation).toEqual({
      remaining_unit_count: 1,
      next_batch_size: 1,
    })
    await expect(readWorkSnapshot(db, fixture.tenantId, parent.job_id)).resolves.toEqual(
      parentBefore
    )
    await expect(
      db
        .selectFrom('asset_processing_jobs')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', fixture.tenantId)
        .executeTakeFirstOrThrow()
    ).resolves.toEqual({ count: '0' })
  })
})

function productionDiscovery(db: Kysely<Database>) {
  return new AtomicUnitSourceDiscoveryService(db, {
    adapters: createEmailSemanticSourceProductionAdapters(db),
  })
}

async function discoverAll(db: Kysely<Database>, fixture: Fixture) {
  await persistAllIncludeRules(db, fixture)
  const result = await productionDiscovery(db).recoverRegistered({
    tenantIds: [fixture.tenantId],
    limit: 3,
    now: new Date(fixture.now.getTime() + 10_000),
  })
  await assertDiscoverySucceeded(db, fixture.tenantId, result, 3)
  expect(result).toMatchObject({ examined: 3, admitted: 3, failed: 0 })
  return result
}

async function assertDiscoverySucceeded(
  db: Kysely<Database>,
  tenantId: string,
  result: Awaited<ReturnType<AtomicUnitSourceDiscoveryService['recoverRegistered']>>,
  expectedExamined: number
): Promise<void> {
  if (
    result.failed === 0 &&
    result.examined === expectedExamined &&
    result.admitted === expectedExamined
  ) {
    return
  }
  const checkpoints = await db
    .selectFrom('semantic_source_admission_checkpoint')
    .select([
      'source_family',
      'coverage_state',
      'last_error_code',
      'last_error_retryable',
      'gap_codes',
    ])
    .where('tenant_id', '=', tenantId)
    .where('source_family', 'in', ['email_message', 'email_thread', 'email_attachment'])
    .orderBy('source_family', 'asc')
    .execute()
  throw new Error(
    `CROSS_SEAM_DISCOVERY_FAILED:${JSON.stringify({
      expectedExamined,
      aggregate: {
        examined: result.examined,
        admitted: result.admitted,
        idempotent: result.idempotent,
        skipped: result.skipped,
        failed: result.failed,
        hasMore: result.hasMore,
      },
      families: result.families,
      checkpoints,
    })}`
  )
}

async function persistAllIncludeRules(db: Kysely<Database>, fixture: Fixture) {
  for (const family of [
    'email_message',
    'email_thread',
    'email_attachment',
  ] satisfies readonly EmailSemanticSourceFamily[]) {
    await new SemanticSourceAdmissionRuleService(
      db as unknown as Kysely<SemanticSourceAdmissionDatabase>
    ).persistRevision(
      { tenantId: fixture.tenantId, createdBy: ACTOR_ID },
      {
        operationId: randomUUID(),
        expectedRevision: 0,
        selector: normalizeSemanticSourceSelector({
          sourceFamily: family,
          sourceObjectRefId: null,
          sourceAccountId: fixture.accountId,
          externalContainerId: null,
          partyRole: 'any',
          partyMatchType: null,
          partyMatchValue: null,
          direction: 'any',
        }),
        overrides: normalizeSemanticSourceAdmissionOverrides({
          enabled: true,
          admissionAction: 'include',
          processingPolicy: 'local_only',
          historyStartAt: new Date(fixture.now.getTime() - 60_000).toISOString(),
          historyEndAt: new Date(fixture.now.getTime() + 60_000).toISOString(),
          includeThreadContext: true,
          includeAttachments: true,
          attachmentMimeAllowlist: ['application/pdf'],
          maxAttachmentBytes: 10_000_000,
          priority: 1,
        }),
      }
    )
  }
}

async function seedFixture(db: Kysely<Database>, tenantId: string): Promise<Fixture> {
  const fixture: Fixture = {
    tenantId,
    accountId: randomUUID(),
    containerId: randomUUID(),
    threadId: randomUUID(),
    messageId: randomUUID(),
    attachmentId: randomUUID(),
    assetId: randomUUID(),
    assetVersionId: randomUUID(),
    segmentId: randomUUID(),
    pageId: randomUUID(),
    now: new Date(),
  }
  await ensureTenant(db, fixture.tenantId)
  await sql`
    INSERT INTO public.user_roles (user_id, tenant_id, role)
    VALUES (${ACTOR_ID}::uuid, ${fixture.tenantId}::uuid, 'admin')
    ON CONFLICT (user_id, tenant_id) DO NOTHING
  `.execute(db)
  await db
    .insertInto('integration_account')
    .values({
      id: fixture.accountId,
      tenant_id: fixture.tenantId,
      user_id: ACTOR_ID,
      provider: 'imap',
      account_label: 'AU4 cross-seam fixture',
      provider_account_id: `account-${fixture.accountId}`,
      status: 'active',
      enabled_products: {},
      capabilities: {},
      delta_cursor: {},
      heartbeat_sync_enabled: false,
      next_sync_at: fixture.now,
      processing_attempts: 0,
    })
    .execute()
  await db
    .insertInto('external_container')
    .values({
      id: fixture.containerId,
      tenant_id: fixture.tenantId,
      user_id: ACTOR_ID,
      source_provider: 'imap',
      source_account_id: fixture.accountId,
      product: 'mail',
      container_type: 'folder',
      source_container_id: 'inbox',
      name: 'Inbox',
    })
    .execute()
  await db
    .insertInto('email_thread')
    .values({
      id: fixture.threadId,
      tenant_id: fixture.tenantId,
      user_id: ACTOR_ID,
      source_provider: 'imap',
      source_account_id: fixture.accountId,
      source_object_id: `thread-${fixture.threadId}`,
      provider_thread_id: `provider-thread-${fixture.threadId}`,
      subject_norm: 'au4 cross seam',
      subject_canonical: 'AU4 cross seam',
      last_message_at: fixture.now,
      thread_kind: 'single_message',
      message_count: 1,
      inbound_count: 1,
      outbound_count: 0,
      external_domains: sql`'["example.test"]'::jsonb`,
      participant_count: 2,
      thread_confidence: 'provider',
      thread_status: 'active',
      thread_reasoning_json: sql`'{}'::jsonb`,
      last_direction: 'inbound',
      waiting_on: 'us',
      thread_state: 'waiting_on_us',
      ingested_at: fixture.now,
      created_at: fixture.now,
      updated_at: fixture.now,
      sync_state: 'active',
      raw: sql`'{}'::jsonb`,
      ai_processing_state: 'pending',
    } as never)
    .execute()
  await db
    .insertInto('email_message')
    .values({
      id: fixture.messageId,
      tenant_id: fixture.tenantId,
      user_id: ACTOR_ID,
      thread_id: fixture.threadId,
      source_provider: 'imap',
      source_account_id: fixture.accountId,
      source_object_id: `message-${fixture.messageId}`,
      provider_message_id: `provider-message-${fixture.messageId}`,
      from_addr: sql`'{"email":"sender@example.test"}'::jsonb`,
      from_email_norm: 'sender@example.test',
      to_addrs: sql`'[{"email":"owner@example.test"}]'::jsonb`,
      to_emails_norm: sql`'["owner@example.test"]'::jsonb`,
      cc_addrs: sql`'[]'::jsonb`,
      cc_emails_norm: sql`'[]'::jsonb`,
      bcc_addrs: sql`'[]'::jsonb`,
      bcc_emails_norm: sql`'[]'::jsonb`,
      subject: 'AU4 cross seam',
      body_hash: HASH_A,
      received_at: fixture.now,
      sent_at: fixture.now,
      direction: 'inbound',
      raw_headers: sql`'{}'::jsonb`,
      ingested_at: fixture.now,
      updated_at: fixture.now,
      sync_state: 'active',
      raw: sql`'{}'::jsonb`,
      spam_state: 'done',
      ai_processing_state: 'pending',
    } as never)
    .execute()
  await db
    .insertInto('email_message_container')
    .values({
      email_message_id: fixture.messageId,
      external_container_id: fixture.containerId,
      created_at: fixture.now,
    })
    .execute()
  await seedPreparedAttachment(db, fixture)
  return fixture
}

async function seedPreparedAttachment(db: Kysely<Database>, fixture: Fixture) {
  const text = 'Signed AU4 cross-seam contract'
  await db
    .insertInto('assets')
    .values({
      id: fixture.assetId,
      tenant_id: fixture.tenantId,
      owner_id: ACTOR_ID,
      title: 'AU4 cross-seam contract',
      original_filename: 'contract.pdf',
      mime: 'application/pdf',
      size_bytes: text.length,
      read_only: true,
      no_ai_usage: false,
      current_version: 1,
      status: 'ready',
      deleted_at: null,
      created_at: fixture.now,
      updated_at: fixture.now,
    } as never)
    .execute()
  await db
    .insertInto('asset_versions')
    .values({
      id: fixture.assetVersionId,
      asset_id: fixture.assetId,
      version_number: 1,
      storage_bucket: 'managed-v2-fixture',
      storage_path: `fixtures/${fixture.assetVersionId}.pdf`,
      filename: 'contract.pdf',
      mime: 'application/pdf',
      size_bytes: text.length,
      checksum: HASH_B,
      metadata: {},
      status: 'ready',
      created_by: ACTOR_ID,
      deleted_at: null,
      created_at: fixture.now,
      updated_at: fixture.now,
    })
    .execute()
  await db
    .insertInto('asset_text')
    .values({
      asset_version_id: fixture.assetVersionId,
      text_plain: text,
      text_source: 'pdf_native',
      confidence: 1,
      char_count: text.length,
      content_hash: HASH_A,
      coverage_status: 'complete',
      extraction_version: 'asset_text.v1',
      metadata_json: {},
    })
    .execute()
  await db
    .insertInto('asset_text_segment')
    .values({
      id: fixture.segmentId,
      tenant_id: fixture.tenantId,
      asset_id: fixture.assetId,
      asset_version_id: fixture.assetVersionId,
      segment_index: 0,
      segment_kind: 'text',
      text_exact: text,
      text_search: text,
      char_start: 0,
      char_end: text.length,
      page_number: 1,
      sheet_name: null,
      row_start: null,
      row_end: null,
      extraction_version: PREPARED_ASSET_ALGORITHM_VERSIONS.segments,
      content_hash: HASH_A,
      metadata_json: { readiness_config_version: PREPARED_ASSET_CONFIG_VERSIONS.segments },
      created_at: fixture.now,
      updated_at: fixture.now,
    })
    .execute()
  await db
    .insertInto('email_attachment')
    .values({
      id: fixture.attachmentId,
      tenant_id: fixture.tenantId,
      user_id: ACTOR_ID,
      email_message_id: fixture.messageId,
      source_provider: 'imap',
      source_account_id: fixture.accountId,
      source_object_id: `attachment-${fixture.attachmentId}`,
      filename: 'contract.pdf',
      mime_type: 'application/pdf',
      size_bytes: text.length,
      asset_id: fixture.assetId,
      asset_version_id: fixture.assetVersionId,
      dam_ingest_status: 'ready',
      dam_error: null,
      is_inline: false,
      content_id: null,
      disposition: 'attachment',
      provider_part_id: 'part-1',
      source_etag: HASH_A,
      source_last_modified_at: fixture.now,
      created_at: fixture.now,
      ingested_at: fixture.now,
      updated_at: fixture.now,
      deleted_at: null,
      sync_state: 'active',
      raw: {},
    })
    .execute()
  await db
    .insertInto('email_attachment_source')
    .values({
      id: randomUUID(),
      tenant_id: fixture.tenantId,
      user_id: ACTOR_ID,
      email_attachment_id: fixture.attachmentId,
      source_provider: 'imap',
      source_account_id: fixture.accountId,
      provider_message_id: `provider-message-${fixture.messageId}`,
      provider_attachment_id: `provider-attachment-${fixture.attachmentId}`,
      fetch_hint: {},
      created_at: fixture.now,
    })
    .execute()

  const metadata = new PreparedObjectMetadataService(db)
  const versionRef = await metadata.registerObjectRef({
    tenantId: fixture.tenantId,
    objectType: 'asset_version',
    objectId: fixture.assetVersionId,
    sourceKind: 'system_created',
    sourceProvider: 'sara',
    sourcePayload: { asset_id: fixture.assetId, checksum: HASH_B },
    noAiUsage: false,
  })
  await db
    .insertInto('prepared_visual_evidence_page')
    .values({
      id: fixture.pageId,
      tenant_id: fixture.tenantId,
      asset_id: fixture.assetId,
      asset_version_id: fixture.assetVersionId,
      page_number: 1,
      render_profile_version: 'managed-v2-fixture.v1',
      status: 'available',
      derivative_id: null,
      source_hash: versionRef.source_hash,
      reason_code: null,
      metadata_json: {
        signature_visual_inspection: {
          schema: 'sara.signature-visual-inspection.v1',
          performed: true,
          status: 'visibly_signed',
          scope: 'page',
        },
      },
      prepared_at: fixture.now,
      invalidated_at: null,
      created_at: fixture.now,
      updated_at: fixture.now,
    })
    .execute()
  await metadata.registerObjectRef({
    tenantId: fixture.tenantId,
    objectType: 'prepared_document_page',
    objectId: fixture.pageId,
    sourceKind: 'system_created',
    sourceProvider: 'sara',
    sourcePayload: { asset_version_id: fixture.assetVersionId, page_id: fixture.pageId },
    noAiUsage: false,
  })
}

function deterministicVisualExtractor(): EmailAtomicUnitExtractorPort {
  return {
    async preflight() {
      return { available: true }
    },
    async extract({ claim, preparedSource }) {
      const basis = preparedSource.evidenceBases[0]
      if (!basis || basis.evidence.kind !== 'page') {
        throw new Error('CROSS_SEAM_CURRENT_PAGE_EVIDENCE_MISSING')
      }
      const evidence = basis.evidence
      const assetVersionSourceVersion = basis.sourceVersions.find(
        (version) => version.object.object_type === 'asset_version'
      )?.sourceVersion
      if (!assetVersionSourceVersion) {
        throw new Error('CROSS_SEAM_ASSET_VERSION_SOURCE_VERSION_MISSING')
      }
      const candidate = AtomicUnitCandidateV1Schema.parse({
        id: randomUUID(),
        tenant_id: claim.tenantId,
        state: 'pending',
        meaning: {
          subject: evidence.assetVersionRef,
          label: { key: 'document.signature_state', version: 1 },
          unit_type: 'observation',
          value: { type: 'enum', value: 'visibly_signed' },
          qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
        },
        scopes: { primary: { class: 'object', ref: evidence.assetVersionRef }, additional: [] },
        source_refs: [
          {
            object: evidence.attachmentRef,
            source_version: claim.sourceGeneration.sourceVersion,
            source_hash: claim.sourceGeneration.sourceHash,
            locator: { type: 'whole_object' },
            role: 'contextual',
            observed_at: claim.sourceGeneration.observedAt,
            visibility_scope: 'tenant',
            sensitivity: 'normal',
            trust_tier: 'connected_provider',
            allowed_use: ['candidate_generation', 'audit'],
          },
        ],
        evidence_refs: [
          {
            object: evidence.assetVersionRef,
            source_version: assetVersionSourceVersion,
            source_hash: evidence.textHash,
            locator: { type: 'document_page', page_ref: evidence.pageRef },
            role: 'supporting',
            observed_at: basis.observedAt,
            visibility_scope: 'tenant',
            sensitivity: 'normal',
            trust_tier: 'connected_provider',
            allowed_use: ['candidate_generation', 'audit'],
          },
        ],
        contradiction_refs: [],
        proposed_support: 'supported',
        confidence: { kind: 'deterministic' },
        persistence_intent: 'object_scoped',
        origin: { kind: 'deterministic', key: 'email.attachment.visual-state', version: '1' },
        semantic_fingerprint: '0'.repeat(64),
        idempotency_key: `cross-seam-${evidence.pageRef.object_id}`,
        reason_code: 'deterministic_extraction',
        limitations: [],
      })
      return {
        status: 'completed',
        candidates: [
          EmailExtractionCandidateSchema.parse({
            schema: 'sara.email-extraction-candidate.v1',
            candidate,
            sourceGeneration: claim.sourceGeneration,
            evidence: [evidence],
            authorship: basis.authorship,
            subjectResolution: null,
            independenceGroupId: preparedSource.expectedIndependenceGroupId,
            admissionPolicyRevision: claim.sourceGeneration.admissionPolicyRevision,
            admissionPolicyHash: claim.sourceGeneration.admissionPolicyHash,
          }),
        ],
      }
    },
  }
}

async function claim(
  db: Kysely<Database>,
  tenantId: string,
  preparedJobId: string
): Promise<PreparedAtomicUnitEmailMaterializationLease> {
  const workerId = `au4-cross-seam-${randomUUID()}`
  const result = await new PreparedWorkLedgerService(db).claim({
    tenantId,
    preparedJobId,
    workerId,
    leaseSeconds: 180,
  })
  if (!result.claimed || !result.envelope) throw new Error('CROSS_SEAM_CLAIM_FAILED')
  return {
    tenantId,
    preparedJobId,
    workerId,
    leaseGeneration: result.envelope.leaseGeneration,
  }
}

async function terminalizeFixturePreparedWork(
  db: Kysely<Database>,
  tenantId: string
): Promise<void> {
  const active = await db
    .selectFrom('prepared_job')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('status', 'in', ['pending', 'retry_scheduled', 'running'])
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute()
  const ledger = new PreparedWorkLedgerService(db)
  for (const job of active) {
    await ledger.cancel({
      tenantId,
      preparedJobId: job.id,
      reason: 'managed_v2_fixture_teardown',
    })
  }
  const remaining = await db
    .selectFrom('prepared_job')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('status', 'in', ['pending', 'retry_scheduled', 'running'])
    .executeTakeFirst()
  if (remaining) throw new Error('CROSS_SEAM_FIXTURE_ACTIVE_PREPARED_WORK_REMAINS')
}

async function readEmailProcessingCounts(db: Kysely<Database>, tenantId: string) {
  const [checkpoints, objectRefs, requirements, jobs] = await Promise.all([
    db
      .selectFrom('semantic_source_admission_checkpoint')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('source_family', 'in', ['email_message', 'email_thread', 'email_attachment'])
      .executeTakeFirstOrThrow(),
    db
      .selectFrom('object_ref')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('object_type', 'in', ['email_message', 'email_thread', 'email_attachment'])
      .executeTakeFirstOrThrow(),
    db
      .selectFrom('prepared_object_requirement')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('requirement_key', '=', 'atomic_units')
      .executeTakeFirstOrThrow(),
    db
      .selectFrom('prepared_job')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('lane', '=', 'prepared.atomic_unit')
      .executeTakeFirstOrThrow(),
  ])
  return {
    checkpoints: Number(checkpoints.count),
    objectRefs: Number(objectRefs.count),
    requirements: Number(requirements.count),
    jobs: Number(jobs.count),
  }
}

function readEmailWorkRows(db: Kysely<Database>, tenantId: string) {
  return db
    .selectFrom('prepared_job as job')
    .innerJoin('prepared_object_requirement as requirement', (join) =>
      join
        .onRef('requirement.tenant_id', '=', 'job.tenant_id')
        .onRef('requirement.id', '=', 'job.requirement_id')
    )
    .innerJoin('object_ref as object', (join) =>
      join
        .onRef('object.tenant_id', '=', 'job.tenant_id')
        .onRef('object.id', '=', 'job.object_ref_id')
    )
    .select([
      'object.id as object_ref_id',
      'object.object_type',
      'object.object_id',
      'object.source_hash as object_source_hash',
      'object.source_version as object_source_version',
      'requirement.requirement_key',
      'requirement.state as requirement_state',
      'requirement.is_current as requirement_is_current',
      'requirement.source_hash as requirement_source_hash',
      'requirement.source_version as requirement_source_version',
      'requirement.admission_policy_revision as requirement_admission_policy_revision',
      'requirement.admission_policy_hash as requirement_admission_policy_hash',
      'job.id as job_id',
      'job.lane as job_lane',
      'job.status as job_status',
      'job.source_job_table',
      'job.source_job_id',
      'job.source_hash as job_source_hash',
      'job.source_version as job_source_version',
      'job.admission_policy_revision as job_admission_policy_revision',
      'job.admission_policy_hash as job_admission_policy_hash',
    ])
    .where('job.tenant_id', '=', tenantId)
    .where('job.lane', '=', 'prepared.atomic_unit')
    .where('object.object_type', 'in', ['email_message', 'email_thread', 'email_attachment'])
    .orderBy('object.object_type', 'asc')
    .execute()
}

async function readEmailWork(
  db: Kysely<Database>,
  tenantId: string,
  family: EmailSemanticSourceFamily
) {
  const row = (await readEmailWorkRows(db, tenantId)).find(
    (candidate) => candidate.object_type === family
  )
  if (!row) throw new Error(`CROSS_SEAM_WORK_MISSING:${family}`)
  return row
}

function readSettlement(db: Kysely<Database>, tenantId: string, preparedJobId: string) {
  return db
    .selectFrom('prepared_job as job')
    .innerJoin('prepared_object_requirement as requirement', (join) =>
      join
        .onRef('requirement.tenant_id', '=', 'job.tenant_id')
        .onRef('requirement.id', '=', 'job.requirement_id')
    )
    .select([
      'job.status as job_status',
      'job.lease_owner as job_lease_owner',
      'job.lease_until as job_lease_until',
      'job.error_json as job_error',
      'job.metrics_json as job_metrics',
      'requirement.state as requirement_state',
      'requirement.retry_status as requirement_retry_status',
      'requirement.failure_code as requirement_failure_code',
      'requirement.failure_retryable as requirement_failure_retryable',
      'requirement.state_details_json as requirement_state_details',
    ])
    .where('job.tenant_id', '=', tenantId)
    .where('job.id', '=', preparedJobId)
    .executeTakeFirstOrThrow()
}

function readRequirementGeneration(db: Kysely<Database>, tenantId: string, preparedJobId: string) {
  return db
    .selectFrom('prepared_job as job')
    .innerJoin('prepared_object_requirement as requirement', (join) =>
      join
        .onRef('requirement.tenant_id', '=', 'job.tenant_id')
        .onRef('requirement.id', '=', 'job.requirement_id')
    )
    .select([
      'requirement.source_hash',
      'requirement.source_version',
      'requirement.processing_revision',
      'requirement.admission_policy_revision',
      'requirement.admission_policy_hash',
      'requirement.is_current',
    ])
    .where('job.tenant_id', '=', tenantId)
    .where('job.id', '=', preparedJobId)
    .executeTakeFirstOrThrow()
}

function readWorkSnapshot(db: Kysely<Database>, tenantId: string, preparedJobId: string) {
  return db
    .selectFrom('prepared_job as job')
    .innerJoin('prepared_object_requirement as requirement', (join) =>
      join
        .onRef('requirement.tenant_id', '=', 'job.tenant_id')
        .onRef('requirement.id', '=', 'job.requirement_id')
    )
    .select([
      'job.status',
      'job.attempt',
      'job.lease_owner',
      'job.lease_generation',
      'job.run_after',
      'job.error_json',
      'job.metrics_json',
      'requirement.state',
      'requirement.retry_status',
      'requirement.failure_code',
      'requirement.failure_retryable',
      'requirement.source_hash',
      'requirement.source_version',
      'requirement.processing_revision',
      'requirement.admission_policy_revision',
      'requirement.admission_policy_hash',
      'requirement.is_current',
    ])
    .where('job.tenant_id', '=', tenantId)
    .where('job.id', '=', preparedJobId)
    .executeTakeFirstOrThrow()
}

async function readAtomicCurrentCounts(db: Kysely<Database>, tenantId: string) {
  const [units, heads] = await Promise.all([
    db
      .selectFrom('atomic_unit')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow(),
    db
      .selectFrom('atomic_unit_head')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow(),
  ])
  return { units: Number(units.count), heads: Number(heads.count) }
}
