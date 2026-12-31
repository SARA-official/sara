import { Kysely, type Transaction } from 'kysely'
import type { AssetProcessingJobStatus, Database } from '../../config/database'
import { AssetService } from '../AssetService'
import {
  PreparedWorkEnvelopeV1,
  PreparedWorkLedgerService,
  PreparedWorkStatus,
  priorityClassFromNumeric,
} from './PreparedWorkLedgerService'
import {
  PreparedAssetReadinessService,
  requirementForAssetJobType,
} from './PreparedAssetReadinessService'

const NO_AI_USAGE_SKIP_REASON = 'blocked_by_policy:no_ai_usage'
const ASSET_JOB_CANCELLED_BY_USER = 'ASSET_JOB_CANCELLED_BY_USER'

interface AssetExtractionSourceJob {
  id: string
  tenant_id: string
  asset_id: string
  asset_version_id: string
  object_ref_id: string | null
  object_ref_source_hash: string | null
  prepared_job_id: string | null
  job_type: 'text_extract' | 'ocr'
  status: AssetProcessingJobStatus
  priority: number
  attempts: number
  max_attempts: number
  not_before: Date
  checksum: string | null
  version_number: number
  no_ai_usage: boolean
  payload: Record<string, unknown>
  last_error: unknown
}

export interface PreparedAssetWorkEnsureResult {
  source: AssetExtractionSourceJob
  envelope: PreparedWorkEnvelopeV1
  policyBlocked: boolean
  cancelledByUser: boolean
}

export interface PreparedAssetWorkClaim {
  claimed: boolean
  reason:
    | 'claimed'
    | 'policy_blocked'
    | 'prepared_not_due'
    | 'prepared_terminal'
    | 'prepared_leased'
    | 'source_unavailable'
    | 'source_completed'
    | 'source_permanent_error'
  preparedJobId: string
  envelope: PreparedWorkEnvelopeV1 | null
  leaseUntil: Date | null
}

function hasOwnerCancellationCode(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    (value as { code?: unknown }).code === ASSET_JOB_CANCELLED_BY_USER
  )
}

function sourceHash(
  source: Pick<AssetExtractionSourceJob, 'checksum' | 'asset_version_id' | 'version_number'>
) {
  return (
    source.checksum?.trim() || `asset-version:${source.asset_version_id}:${source.version_number}`
  )
}

function jobVersion(jobType: AssetExtractionSourceJob['job_type']): string {
  return `asset-extract:${jobType}@1`
}

function idempotencyKey(input: {
  sourceJobId: string
  lane: string
  objectSourceHash: string
  executionSourceHash: string
  jobVersion: string
}): string {
  return `prepared:${input.lane}:${input.sourceJobId}:${input.objectSourceHash}:${input.executionSourceHash}:${input.jobVersion}`
}

/**
 * Adds M4 orchestration semantics around the existing asset text/OCR queue.
 * `asset_processing_jobs` remains the canonical processor and storage writer;
 * the prepared ledger is only the cross-lane provenance and lifecycle owner.
 */
export class PreparedAssetWorkBridgeService {
  private readonly ledger: PreparedWorkLedgerService
  private readonly assets: AssetService

  constructor(
    private readonly db: Kysely<Database>,
    options: { ledger?: PreparedWorkLedgerService; assets?: AssetService } = {}
  ) {
    this.ledger = options.ledger ?? new PreparedWorkLedgerService(db)
    this.assets = options.assets ?? new AssetService(db)
  }

  async ensureForSourceJob(input: {
    tenantId: string
    assetProcessingJobId: string
    createdAfter?: Date
    parentBrokerRunId?: string | null
    traceId?: string | null
  }): Promise<PreparedAssetWorkEnsureResult | null> {
    const ensure = async (trx: Kysely<Database>): Promise<PreparedAssetWorkEnsureResult | null> => {
      const locked = await this.loadSourceJob(input, trx)
      if (!locked) return null
      // A lock wait can outlive withdrawal even when a completed source row stays unchanged.
      // Re-read eligibility in a new statement after the source lock has been acquired.
      const source = await this.loadSourceJob(input, trx)
      if (!source || hasOwnerCancellationCode(source.last_error)) return null
      if (
        source.status === 'dead_letter' ||
        (source.status === 'failed' && source.attempts >= source.max_attempts)
      )
        return null
      const ledger = new PreparedWorkLedgerService(trx)
      const lane = source.job_type === 'ocr' ? 'prepared.ocr' : 'prepared.asset_extract'
      const currentAssetVersionHash = sourceHash(source)
      const currentSourceHash = source.object_ref_source_hash ?? currentAssetVersionHash
      const currentJobVersion = jobVersion(source.job_type)

      const envelope = await ledger.ensure({
        tenantId: source.tenant_id,
        objectRefId: source.object_ref_id,
        sourceJobTable: 'asset_processing_jobs',
        sourceJobId: source.id,
        parentBrokerRunId: input.parentBrokerRunId ?? null,
        lane,
        requirementKey: 'text',
        requirementVariant: source.job_type === 'ocr' ? 'ocr' : 'native',
        configVersion: currentJobVersion,
        sourceHash: currentSourceHash,
        jobVersion: currentJobVersion,
        idempotencyKey: idempotencyKey({
          sourceJobId: source.id,
          lane,
          objectSourceHash: currentSourceHash,
          executionSourceHash: currentAssetVersionHash,
          jobVersion: currentJobVersion,
        }),
        priorityClass: priorityClassFromNumeric(source.priority),
        maxAttempts: source.max_attempts,
        runAfter: source.not_before,
        traceId: input.traceId ?? null,
        metrics: {
          asset_processing_job_id: source.id,
          asset_id: source.asset_id,
          asset_version_id: source.asset_version_id,
          asset_job_type: source.job_type,
          asset_version_source_hash: currentAssetVersionHash,
        },
      })

      await trx
        .updateTable('asset_processing_jobs')
        .set({ prepared_job_id: envelope.id })
        .where('id', '=', source.id)
        .where('tenant_id', '=', source.tenant_id)
        .where('prepared_job_id', 'is', null)
        .execute()

      const currentState = await new AssetService(trx).getProcessingJobState({
        jobId: source.id,
        tenantId: source.tenant_id,
      })
      if (
        hasOwnerCancellationCode(currentState?.last_error) ||
        hasOwnerCancellationCode(source.last_error)
      ) {
        await ledger.cancel({
          tenantId: source.tenant_id,
          preparedJobId: envelope.id,
          reason: ASSET_JOB_CANCELLED_BY_USER,
        })
        return { source, envelope, policyBlocked: false, cancelledByUser: true }
      }

      if (source.no_ai_usage) {
        await ledger.skip({
          tenantId: source.tenant_id,
          preparedJobId: envelope.id,
          reason: NO_AI_USAGE_SKIP_REASON,
        })
        return { source, envelope, policyBlocked: true, cancelledByUser: false }
      }

      await ledger.reactivatePolicySkip({
        tenantId: source.tenant_id,
        preparedJobId: envelope.id,
        reason: NO_AI_USAGE_SKIP_REASON,
        runAfter: source.not_before,
      })

      return { source, envelope, policyBlocked: false, cancelledByUser: false }
    }
    return this.db.isTransaction ? ensure(this.db) : this.db.transaction().execute(ensure)
  }

  async claim(input: {
    tenantId: string
    assetProcessingJobId: string
    workerId: string
    leaseSeconds: number
    createdAfter?: Date
  }): Promise<PreparedAssetWorkClaim> {
    const ensured = await this.ensureForSourceJob({
      tenantId: input.tenantId,
      assetProcessingJobId: input.assetProcessingJobId,
      createdAfter: input.createdAfter,
    })
    if (!ensured) {
      return {
        claimed: false,
        reason: 'source_unavailable',
        preparedJobId: '',
        envelope: null,
        leaseUntil: null,
      }
    }

    if (ensured.cancelledByUser) {
      return {
        claimed: false,
        reason: 'prepared_terminal',
        preparedJobId: ensured.envelope.id,
        envelope: ensured.envelope,
        leaseUntil: null,
      }
    }

    if (ensured.policyBlocked) {
      return {
        claimed: false,
        reason: 'policy_blocked',
        preparedJobId: ensured.envelope.id,
        envelope: ensured.envelope,
        leaseUntil: null,
      }
    }

    const preparedClaim = await this.ledger.claim({
      tenantId: input.tenantId,
      preparedJobId: ensured.envelope.id,
      workerId: input.workerId,
      leaseSeconds: input.leaseSeconds,
    })
    if (!preparedClaim.claimed || !preparedClaim.envelope) {
      return {
        claimed: false,
        reason:
          preparedClaim.reason === 'not_due' ||
          preparedClaim.reason === 'capacity' ||
          preparedClaim.reason === 'interactive_reserved'
            ? 'prepared_not_due'
            : preparedClaim.reason === 'leased'
              ? 'prepared_leased'
              : 'prepared_terminal',
        preparedJobId: ensured.envelope.id,
        envelope: preparedClaim.envelope,
        leaseUntil: preparedClaim.leaseUntil,
      }
    }

    const sourceClaim = await this.assets.claimProcessingJob({
      jobId: ensured.source.id,
      tenantId: input.tenantId,
      workerId: input.workerId,
      createdAfter: input.createdAfter,
    })
    if (sourceClaim.claimed) {
      const readiness = await new PreparedAssetReadinessService(this.db).resolve({
        tenantId: ensured.source.tenant_id,
        assetId: ensured.source.asset_id,
        assetVersionId: ensured.source.asset_version_id,
        requirement: requirementForAssetJobType(ensured.source.job_type),
        explicitOcr:
          ensured.source.payload.force === true ||
          ensured.source.payload.force_ocr === true ||
          ensured.source.payload.forceOcr === true,
      })
      const forceRefresh =
        ensured.source.payload.force === true ||
        ensured.source.payload.force_ocr === true ||
        ensured.source.payload.forceOcr === true
      if (
        !forceRefresh &&
        (readiness.state === 'ready_reusable' ||
          readiness.reason === 'ocr_not_required_native_usable')
      ) {
        const sourceCompleted = await this.assets.completeClaimedProcessingJobAsReusable({
          tenantId: input.tenantId,
          jobId: ensured.source.id,
          workerId: input.workerId,
          readinessFingerprint: readiness.identity.inputFingerprint,
        })
        if (!sourceCompleted) {
          await this.ledger.releaseUnstartedClaim({
            tenantId: input.tenantId,
            preparedJobId: ensured.envelope.id,
            workerId: input.workerId,
            leaseGeneration: preparedClaim.envelope.leaseGeneration,
            reason: 'asset_readiness_reuse_source_fence_lost',
            runAfter: new Date(Date.now() + 5_000),
          })
          return {
            claimed: false,
            reason: 'source_unavailable',
            preparedJobId: ensured.envelope.id,
            envelope: preparedClaim.envelope,
            leaseUntil: null,
          }
        }
        const settled =
          readiness.state === 'ready_reusable'
            ? await this.ledger.complete({
                tenantId: input.tenantId,
                preparedJobId: ensured.envelope.id,
                workerId: input.workerId,
                leaseGeneration: preparedClaim.envelope.leaseGeneration,
                metrics: {
                  readiness_reused: true,
                  readiness_fingerprint: readiness.identity.inputFingerprint,
                  artifact_fingerprint: readiness.artifactFingerprint,
                },
              })
            : await this.skipClaimedPreparedJob({
                tenantId: input.tenantId,
                preparedJobId: ensured.envelope.id,
                workerId: input.workerId,
                leaseGeneration: preparedClaim.envelope.leaseGeneration,
                reason: readiness.reason,
              })
        return {
          claimed: false,
          reason: settled ? 'source_completed' : 'source_permanent_error',
          preparedJobId: ensured.envelope.id,
          envelope: preparedClaim.envelope,
          leaseUntil: null,
        }
      }
      return {
        claimed: true,
        reason: 'claimed',
        preparedJobId: ensured.envelope.id,
        envelope: preparedClaim.envelope,
        leaseUntil: preparedClaim.leaseUntil,
      }
    }

    const sourceState = await this.assets.getProcessingJobState({
      jobId: ensured.source.id,
      tenantId: input.tenantId,
    })
    if (sourceState?.status === 'completed') {
      const completed = await this.ledger.complete({
        tenantId: input.tenantId,
        preparedJobId: ensured.envelope.id,
        workerId: input.workerId,
        leaseGeneration: preparedClaim.envelope.leaseGeneration,
        metrics: { source_status_reconciled: 'completed' },
      })
      return {
        claimed: false,
        reason: completed ? 'source_completed' : 'source_permanent_error',
        preparedJobId: ensured.envelope.id,
        envelope: preparedClaim.envelope,
        leaseUntil: null,
      }
    }

    if (sourceState?.status === 'dead_letter') {
      await this.ledger.fail({
        tenantId: input.tenantId,
        preparedJobId: ensured.envelope.id,
        workerId: input.workerId,
        leaseGeneration: preparedClaim.envelope.leaseGeneration,
        error: {
          code: 'ASSET_SOURCE_DEAD_LETTER',
          source_error: sourceState.last_error ?? null,
        },
        retryAt: null,
      })
      return {
        claimed: false,
        reason: 'source_permanent_error',
        preparedJobId: ensured.envelope.id,
        envelope: preparedClaim.envelope,
        leaseUntil: null,
      }
    }

    await this.ledger.releaseUnstartedClaim({
      tenantId: input.tenantId,
      preparedJobId: ensured.envelope.id,
      workerId: input.workerId,
      leaseGeneration: preparedClaim.envelope.leaseGeneration,
      reason: 'asset_processing_job_not_claimable',
      runAfter: new Date(Date.now() + 5_000),
    })
    return {
      claimed: false,
      reason: 'source_unavailable',
      preparedJobId: ensured.envelope.id,
      envelope: preparedClaim.envelope,
      leaseUntil: null,
    }
  }

  async extendLease(input: {
    tenantId: string
    assetProcessingJobId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    leaseSeconds: number
  }): Promise<Date | null> {
    const sourceExtended = await this.assets.extendProcessingJobLease({
      tenantId: input.tenantId,
      jobId: input.assetProcessingJobId,
      workerId: input.workerId,
    })
    if (!sourceExtended) return null

    return this.ledger.extendLease({
      tenantId: input.tenantId,
      preparedJobId: input.preparedJobId,
      workerId: input.workerId,
      leaseGeneration: input.leaseGeneration,
      leaseSeconds: input.leaseSeconds,
    })
  }

  async assertActiveLease(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    executor?: Kysely<Database> | Transaction<Database>
  }): Promise<void> {
    const active = await this.ledger.hasActiveLease({
      ...input,
      lockForPersistence: Boolean(input.executor),
    })
    if (!active) {
      throw new Error('Prepared asset work was cancelled or its lease is no longer active.')
    }
  }

  private async skipClaimedPreparedJob(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    reason: string
  }): Promise<boolean> {
    return this.ledger.skipClaimed(input)
  }

  async complete(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    metrics?: Record<string, unknown>
  }): Promise<boolean> {
    return this.ledger.complete(input)
  }

  async fail(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    error: Record<string, unknown>
    retryAt?: Date | null
  }): Promise<PreparedWorkStatus | null> {
    return this.ledger.fail(input)
  }

  async reconcilePolicyBlockedJobs(input: {
    tenantIds: string[] | null
    limit: number
    createdAfter?: Date
  }): Promise<number> {
    if (input.tenantIds?.length === 0) return 0

    let query = this.db
      .selectFrom('asset_processing_jobs as job')
      .innerJoin('assets as asset', 'asset.id', 'job.asset_id')
      .select(['job.id', 'job.tenant_id'])
      .where('job.job_type', 'in', ['text_extract', 'ocr'])
      .where('job.status', 'in', ['pending', 'failed', 'running'])
      .where('asset.no_ai_usage', '=', true)
      .orderBy('job.updated_at', 'asc')
      .limit(Math.max(1, Math.min(input.limit, 100)))

    if (input.tenantIds?.length) {
      query = query.where('job.tenant_id', 'in', input.tenantIds)
    }
    if (input.createdAfter) {
      query = query.where('job.created_at', '>', input.createdAfter)
    }

    const rows = await query.execute()
    for (const row of rows) {
      await this.ensureForSourceJob({
        tenantId: row.tenant_id,
        assetProcessingJobId: row.id,
        createdAfter: input.createdAfter,
      })
    }
    return rows.length
  }

  async getSourceState(input: { tenantId: string; assetProcessingJobId: string }) {
    return this.assets.getProcessingJobState({
      tenantId: input.tenantId,
      jobId: input.assetProcessingJobId,
    })
  }

  private async loadSourceJob(
    input: {
      tenantId: string
      assetProcessingJobId: string
      createdAfter?: Date
    },
    executor: Kysely<Database> = this.db
  ): Promise<AssetExtractionSourceJob | null> {
    let query = executor
      .selectFrom('asset_processing_jobs as job')
      .innerJoin('assets as asset', 'asset.id', 'job.asset_id')
      .innerJoin('asset_versions as version', 'version.id', 'job.asset_version_id')
      .leftJoin('object_ref as ref', (join) =>
        join
          .onRef('ref.tenant_id', '=', 'job.tenant_id')
          .onRef('ref.object_id', '=', 'job.asset_id')
          .on('ref.object_type', '=', 'asset')
          .on('ref.deleted_at', 'is', null)
      )
      .select([
        'job.id',
        'job.tenant_id',
        'job.asset_id',
        'job.asset_version_id',
        'ref.id as object_ref_id',
        'ref.source_hash as object_ref_source_hash',
        'job.prepared_job_id',
        'job.job_type',
        'job.status',
        'job.priority',
        'job.attempts',
        'job.max_attempts',
        'job.not_before',
        'version.checksum',
        'version.version_number',
        'asset.no_ai_usage',
        'job.payload',
        'job.last_error',
      ])
      .where('job.id', '=', input.assetProcessingJobId)
      .where('job.tenant_id', '=', input.tenantId)
      .where('job.job_type', 'in', ['text_extract', 'ocr'])
      .where('asset.deleted_at', 'is', null)
      .where('version.deleted_at', 'is', null)
      .where((eb) =>
        eb.or([
          eb('asset.work_capture_id', 'is', null),
          eb.and([
            eb('asset.processing_authorized_at', 'is not', null),
            eb('asset.no_ai_usage', 'is not', true),
          ]),
        ])
      )

    if (input.createdAfter) {
      query = query.where('job.created_at', '>', input.createdAfter)
    }

    // Only lock the source side of the nullable object-ref join. Owner cancellation takes
    // the same lock, so eligibility, envelope creation and linkage commit together.
    const row = await query.forUpdate('job').executeTakeFirst()

    return (row as AssetExtractionSourceJob | undefined) ?? null
  }
}

export { NO_AI_USAGE_SKIP_REASON as PREPARED_ASSET_NO_AI_USAGE_SKIP_REASON }
