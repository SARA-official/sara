import { CHAT_MEMORY_APPLY_VERSION, chatMemoryApplySourceAfterCutoff } from '../../services/prepared-work/PreparedChatMemoryApply'
import {
  CONTACT_OVERVIEW_REFRESH_VERSION,
  preparedContactOverviewAfterCutoff,
} from '../../services/prepared-work/PreparedContactOverviewRefresh'
import {
  ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION, preparedExplicitCorrection,
} from '../../services/prepared-work/PreparedAtomicUnitCorrectionRepresentation'
import { DelayedError, type Job } from 'bullmq'
import { sql } from 'kysely'
import { chatMemoryPassSourceAfterCutoff } from '../../services/chat/memory-pass/ChatMemoryPassSource'
import { getDatabase } from '../../config/database'
import { getExecutionFence } from '../../db/repositories/preparedJob'
import { createPreparedAtomicUnitEmailProductionPipeline } from '../../services/prepared-work/PreparedAtomicUnitEmailProductionFactory'
import { PreparedLaneExecutionService } from '../../services/prepared-work/PreparedLaneExecutionService'
import {
  preparedSourceArrivedAfter,
  preparedMailKnowledgeWork,
  preparedChatSourceIndexWork,
  preparedMailKnowledgeCurrentSettings,
  preparedPolicyCheckpointAfterCutoff,
} from '../../services/prepared-work/PreparedWorkAdmissionService'
import { createObjectWikiRegenerationRunner } from '../../services/atomic-units/ObjectWikiProjectionRuntime'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { assertLaneExecutionSucceeded } from '../../workers/laneResult'
import {
  isAfterBackgroundProcessingCutoff,
  resolveBackgroundProcessingCutoff,
} from '../../workers/processingCutoff'
import { parsePreparedAdvanceWorkLanes } from '../config'
import {
  getPreparedAdvanceSourceCutoff,
  getPreparedAdvanceTenantScope,
} from '../lanes/preparedAdvanceLane'
import type { LaneExecutorJobData } from '../lanes/types'
import type { PreparedAdvanceInputKind } from '../../queues/runtimeQueueNames'

export interface PreparedAdvanceExecutorResult {
  success: boolean
  item_id: string
  lane?: string
  next_prepared_job_id?: string | null
  error?: string
  defer?: boolean
}

function hasValidPreparedLease(data: LaneExecutorJobData): boolean {
  return (
    typeof data.item_id === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(data.item_id) &&
    typeof data.worker_id === 'string' &&
    data.worker_id.trim().length > 0 &&
    typeof data.prepared_work_lease_generation === 'number' &&
    Number.isSafeInteger(data.prepared_work_lease_generation) &&
    data.prepared_work_lease_generation > 0
  )
}

/**
 * The prepared-work lanes the Demo worker may execute at all. A lane runs only when it is BOTH in
 * this list and in the rendered `HEARTBEAT_PREPARED_ADVANCE_WORK_LANES`, so neither the env alone
 * nor this list alone opens anything.
 *
 * `prepared.atomic_unit` joined by owner decision
 * (2026-10-08, extraction for all senders of the owner tenant). It does NOT get the Wiki lane's
 * request-arrival rule below: an Atomic Unit job still runs only when its SOURCE object arrived
 * after the processing cutoff, so mail older than the cutoff stays fenced. Refresh, chunk,
 * retrieval-index and embedding work use that same source-arrival boundary. Objectless canonical
 * policy refreshes prove that boundary through their checkpoint scan floor instead.
 */
const DEMO_PREPARED_ADVANCE_ADMITTED_LANES: readonly string[] = [
  'prepared.object_wiki',
  'prepared.atomic_unit',
  'prepared.refresh',
  'prepared.chunk',
  'prepared.retrieval_index',
  'prepared.embedding',
]
/** Only this lane's job row counts as the arrival (a reader's request about an older subject). */
const DEMO_REQUEST_ARRIVAL_LANE = 'prepared.object_wiki'

function isDemoAdmittedPreparedLane(lane: unknown): lane is string {
  if (typeof lane !== 'string' || !DEMO_PREPARED_ADVANCE_ADMITTED_LANES.includes(lane)) {
    return false
  }
  const rendered: readonly string[] = parsePreparedAdvanceWorkLanes(
    process.env.HEARTBEAT_PREPARED_ADVANCE_WORK_LANES
  )
  return rendered.includes(lane)
}

export function getDemoPreparedAdvanceQueueDenial(
  job: Job<LaneExecutorJobData>,
  inputKind: PreparedAdvanceInputKind = 'shared'
): { reason: string; releaseClaim: boolean } | null {
  if (process.env.SARA_RUNTIME_ENVIRONMENT !== 'demo') return null
  if (!job.data || typeof job.data !== 'object') {
    return { reason: 'DEMO_PREPARED_ADVANCE_LEASE_DENIED', releaseClaim: false }
  }
  if (
    process.env.SARA_PROCESS_NAME !== 'sara-core-worker-demo' ||
    process.env.SARA_WORKER_PROCESS_ENABLED !== 'true' ||
    process.env.SARA_WORKER_RELEASE_CHANNEL !== 'demo' ||
    process.env.SARA_WORKTREE_KEY !== 'demo'
  ) {
    return { reason: 'DEMO_PREPARED_ADVANCE_WORKER_CONTEXT_DENIED', releaseClaim: false }
  }
  try {
    const tenantScope = getPreparedAdvanceTenantScope(undefined, 'demo')
    if (!tenantScope?.includes(job.data.tenant_id)) {
      return { reason: 'DEMO_PREPARED_ADVANCE_SCOPE_DENIED', releaseClaim: false }
    }
    if (
      !parsePreparedAdvanceWorkLanes(process.env.HEARTBEAT_PREPARED_ADVANCE_WORK_LANES).includes(
        'prepared.object_wiki'
      )
    ) {
      return { reason: 'DEMO_PREPARED_ADVANCE_WORK_LANE_DENIED', releaseClaim: false }
    }
    if (!isDemoAdmittedPreparedLane(job.data.prepared_lane)) {
      return {
        reason: 'DEMO_PREPARED_ADVANCE_SCOPE_DENIED',
        releaseClaim: hasValidPreparedLease(job.data),
      }
    }
  } catch {
    return { reason: 'DEMO_PREPARED_ADVANCE_SCOPE_DENIED', releaseClaim: false }
  }
  if (!hasValidPreparedLease(job.data)) {
    return { reason: 'DEMO_PREPARED_ADVANCE_LEASE_DENIED', releaseClaim: false }
  }
  const isWiki = job.data.prepared_lane === 'prepared.object_wiki'
  if ((inputKind === 'wiki' && !isWiki) || (inputKind === 'ordinary' && isWiki)) {
    return { reason: 'DEMO_PREPARED_ADVANCE_INPUT_KIND_DENIED', releaseClaim: true }
  }
  return null
}

/** Shared canonical callback for both Demo prepared physical inputs. */
export async function processDemoPreparedAdvanceQueueJob(
  job: Job<LaneExecutorJobData>,
  options: {
    cutoff?: string
    intervalSeconds: number
    leaseSeconds: number
    inputKind?: PreparedAdvanceInputKind
  }
): Promise<{ item_id: string }> {
  const releaseUnstartedClaim = async (reason: string): Promise<boolean> => {
    const { PreparedWorkLedgerService } =
      await import('../../services/prepared-work/PreparedWorkLedgerService')
    return runWithDatabaseTenantContext(
      {
        tenantId: job.data.tenant_id,
        userId: null,
        tenantRole: 'worker',
        isPlatformAdmin: false,
      },
      () =>
        new PreparedWorkLedgerService(getDatabase()).releaseUnstartedClaim({
          tenantId: job.data.tenant_id,
          preparedJobId: job.data.item_id,
          workerId: job.data.worker_id,
          leaseGeneration: job.data.prepared_work_lease_generation!,
          reason,
        })
    )
  }
  const defer = async (reason: string, shouldReleaseClaim = false): Promise<never> => {
    const delaySeconds = Math.max(1, Math.min(options.intervalSeconds, options.leaseSeconds / 2))
    await job.moveToDelayed(Date.now() + delaySeconds * 1000, job.token!)
    if (shouldReleaseClaim) {
      try {
        const released = await releaseUnstartedClaim(reason)
        if (!released)
          console.warn(`Prepared advance deferred job ${job.id} claim was not released`)
      } catch (error) {
        console.error(`Prepared advance deferred job ${job.id} claim release failed:`, error)
      }
    }
    throw new DelayedError()
  }

  const retireUnstartedTransport = async (reason: string): Promise<{ item_id: string }> => {
    try {
      const released = await releaseUnstartedClaim(reason)
      if (!released) {
        console.warn(`Prepared advance unstarted job ${job.id} carried a stale claim fence`)
      }
      // The durable ledger is either ready for the next tick or has already advanced beyond this
      // envelope. Completing only this transport prevents an endless delayed replay after a
      // prestart refusal; any newly eligible claim gets a new fence and transport identity.
      return { item_id: job.data.item_id }
    } catch (error) {
      console.error(`Prepared advance unstarted job ${job.id} claim release failed:`, error)
      return defer(reason)
    }
  }

  if (process.env.SARA_RUNTIME_ENVIRONMENT !== 'demo') {
    return defer('DEMO_PREPARED_ADVANCE_WORKER_CONTEXT_DENIED')
  }
  const inputKind = options.inputKind ?? 'shared'
  const denial = getDemoPreparedAdvanceQueueDenial(job, inputKind)
  if (denial?.reason === 'DEMO_PREPARED_ADVANCE_INPUT_KIND_DENIED' && denial.releaseClaim) {
    return retireUnstartedTransport(denial.reason)
  }
  if (denial) return defer(denial.reason, denial.releaseClaim)
  try {
    resolveBackgroundProcessingCutoff({ cutoff: options.cutoff, required: true })
  } catch {
    return defer('DEMO_PREPARED_ADVANCE_QUEUE_CUTOFF_DENIED')
  }
  if (!isAfterBackgroundProcessingCutoff(job.timestamp, options.cutoff)) {
    return defer('DEMO_PREPARED_ADVANCE_QUEUE_CUTOFF_DENIED')
  }
  return runWithDatabaseTenantContext(
    {
      tenantId: job.data.tenant_id,
      userId: null,
      tenantRole: 'worker',
      isPlatformAdmin: false,
    },
    async () => {
      const result = await executePreparedAdvance(job, inputKind)
      if (result.defer) {
        if (
          result.error === 'DEMO_PREPARED_ADVANCE_INPUT_KIND_DENIED' ||
          result.error === 'DEMO_PREPARED_ADVANCE_PERSISTED_LANE_DENIED' ||
          result.error === 'DEMO_PREPARED_ADVANCE_SOURCE_CUTOFF_DENIED'
        ) {
          // No source-side work started. Return the fenced claim (if still current) and retire
          // its transport; replaying the released generation cannot make it executable again.
          return retireUnstartedTransport(result.error)
        }
        return defer(result.error ?? 'DEMO_PREPARED_ADVANCE_SCOPE_DENIED')
      }
      return assertLaneExecutionSucceeded({
        success: result.success,
        item_id: job.data.item_id,
        error: result.error,
      })
    }
  )
}

export async function executePreparedAdvance(
  job: Job<LaneExecutorJobData>,
  inputKind: PreparedAdvanceInputKind = 'shared'
): Promise<PreparedAdvanceExecutorResult> {
  const leaseGeneration = job.data.prepared_work_lease_generation
  if (leaseGeneration == null) {
    return {
      success: false,
      item_id: job.data.item_id,
      error: 'Prepared work lease generation is missing.',
    }
  }
  try {
    const queueDenial = getDemoPreparedAdvanceQueueDenial(job, inputKind)
    if (queueDenial) throw new Error(queueDenial.reason)
    const db = getDatabase()
    // Settings remain authoritative after claim too; this uses the persisted job and visible
    // source, not client/queue source metadata, and applies in every environment.
    const currentMailSettings = await db.selectFrom('prepared_job as current_mail_job')
      .innerJoin('object_ref as current_mail_ref', join => join
        .onRef('current_mail_ref.tenant_id', '=', 'current_mail_job.tenant_id')
        .onRef('current_mail_ref.id', '=', 'current_mail_job.object_ref_id'))
      .select(preparedMailKnowledgeCurrentSettings('current_mail_job', 'current_mail_ref').as('allowed'))
      .where('current_mail_job.tenant_id', '=', job.data.tenant_id)
      .where('current_mail_job.id', '=', job.data.item_id).executeTakeFirst()
    if (currentMailSettings?.allowed === false) throw new Error('SEMANTIC_MEMORY_SETTINGS_SOURCE_DENIED')
    if (process.env.SARA_RUNTIME_ENVIRONMENT === 'demo') {
      // The queued lane is untrusted metadata. The persisted row must carry the SAME lane, and
      // that lane must be admitted on Demo, before the generic prepared-work dispatcher can
      // select any of its other adapters.
      const preparedJob = await getExecutionFence({ tenantId: job.data.tenant_id }, job.data.item_id)
      const persistedLaneIsWiki = preparedJob?.lane === 'prepared.object_wiki'
      if (
        preparedJob &&
        ((inputKind === 'wiki' && !persistedLaneIsWiki) ||
          (inputKind === 'ordinary' && persistedLaneIsWiki))
      ) {
        throw new Error('DEMO_PREPARED_ADVANCE_INPUT_KIND_DENIED')
      }
      if (
        !preparedJob ||
        preparedJob.lane !== job.data.prepared_lane ||
        !isDemoAdmittedPreparedLane(preparedJob.lane)
      ) {
        throw new Error('DEMO_PREPARED_ADVANCE_PERSISTED_LANE_DENIED')
      }
      // Reuse discovery's exact persisted history exceptions. Chat source indexing does
      // not authorize historical knowledge extraction or unit representations (1.16).
      // The queue lane and owner scope have already been checked against this same row.
      const configuredSource = preparedJob.object_ref_id
        ? await db.selectFrom('object_ref as configured_ref')
            .innerJoin('prepared_job as configured_job', join => join
              .onRef('configured_job.tenant_id', '=', 'configured_ref.tenant_id')
              .onRef('configured_job.object_ref_id', '=', 'configured_ref.id'))
            .select(sql<boolean>`(
              ${preparedMailKnowledgeWork('configured_job', 'configured_ref')}
              OR ${preparedChatSourceIndexWork('configured_job', 'configured_ref')}
            )`.as('eligible'))
            .where('configured_job.tenant_id', '=', job.data.tenant_id)
            .where('configured_job.id', '=', job.data.item_id).executeTakeFirst()
        : await db.selectFrom('prepared_job')
            .select(preparedPolicyCheckpointAfterCutoff(undefined).as('eligible'))
            .where('tenant_id', '=', job.data.tenant_id)
            .where('id', '=', job.data.item_id).executeTakeFirst()
      if (configuredSource?.eligible !== true) {
        let sourceCutoff: Date | undefined
        try {
          sourceCutoff = getPreparedAdvanceSourceCutoff({
            runtimeEnvironment: 'demo',
            cutoff: process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
          })
        } catch {
          throw new Error('DEMO_PREPARED_ADVANCE_SOURCE_CUTOFF_DENIED')
        }
        if (!sourceCutoff) {
          throw new Error('DEMO_PREPARED_ADVANCE_SOURCE_CUTOFF_DENIED')
        }
        // A policy checkpoint controls a fenced scan, rather than identifying a source object.
        const policyCheckpoint = !preparedJob.object_ref_id
          ? await db
              .selectFrom('prepared_job')
              .select(preparedPolicyCheckpointAfterCutoff(sourceCutoff).as('eligible'))
              .where('tenant_id', '=', job.data.tenant_id)
              .where('id', '=', job.data.item_id)
              .executeTakeFirst()
          : null
        const contactOverview =
          !preparedJob.object_ref_id &&
          preparedJob.lane === 'prepared.refresh' &&
          preparedJob.job_version === CONTACT_OVERVIEW_REFRESH_VERSION
            ? await db
                .selectFrom('prepared_job')
                .select(preparedContactOverviewAfterCutoff(sourceCutoff).as('eligible'))
                .where('tenant_id', '=', job.data.tenant_id)
                .where('id', '=', job.data.item_id)
                .executeTakeFirst()
            : null
        const memoryPass = !preparedJob.object_ref_id &&
          preparedJob.lane === 'prepared.atomic_unit' && preparedJob.job_version === 'chat_memory_pass'
          ? await db.selectFrom('prepared_job')
            .select(chatMemoryPassSourceAfterCutoff(sourceCutoff).as('eligible'))
            .where('tenant_id', '=', job.data.tenant_id)
            .where('id', '=', job.data.item_id).executeTakeFirst()
          : null
        const memoryApply = preparedJob.lane === 'prepared.atomic_unit' &&
          preparedJob.job_version === CHAT_MEMORY_APPLY_VERSION
          ? await db.selectFrom('prepared_job')
            .select(chatMemoryApplySourceAfterCutoff(sourceCutoff).as('eligible'))
            .where('tenant_id', '=', job.data.tenant_id)
            .where('id', '=', job.data.item_id).executeTakeFirst()
          : null
        const source = preparedJob.object_ref_id
          ? await db
              .selectFrom('object_ref as ref')
              .select(['ref.deleted_at'])
              .select(preparedSourceArrivedAfter(sourceCutoff, 'ref').as('source_after_cutoff'))
              .where('ref.tenant_id', '=', job.data.tenant_id)
              .where('ref.id', '=', preparedJob.object_ref_id)
              .executeTakeFirst()
          : null
        const isCorrection = preparedJob.job_version === ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION
        const correction = isCorrection ? await db.selectFrom('prepared_job')
          .select(preparedExplicitCorrection('prepared_job', sourceCutoff).as('eligible'))
          .where('tenant_id', '=', job.data.tenant_id).where('id', '=', job.data.item_id).executeTakeFirst()
          : null
        // The same arrival rule as the discovery that claimed this row
        // (`PreparedLaneExecutionService.discoverRunnable`, `PreparedWorkLedgerService.recoverExpired`):
        // for Wiki work the `object_ref` is the page SUBJECT, and what arrives is the reader's
        // request -- the job row. Other lanes use the same original-source predicate as discovery:
        // a new ref/job for an old email never changes that email's original arrival.
        // Comparing the subject alone here, after discovery
        // had been corrected, claimed every page about a contact older than the cutoff and then
        // refused to run it: measured on Demo 2026-10-08, 13 jobs, 216 refusals in 14 minutes, no
        // model call, each lease left to expire until the attempts were gone.
        const isAfterCutoff = (value: unknown): boolean =>
          value instanceof Date && Number.isFinite(value.getTime()) && value > sourceCutoff
        if (
          (isCorrection && correction?.eligible !== true) ||
          (!isCorrection && policyCheckpoint?.eligible !== true &&
          contactOverview?.eligible !== true &&
          memoryPass?.eligible !== true &&
          memoryApply?.eligible !== true &&
          (!source ||
            !(
              source.source_after_cutoff === true ||
              (preparedJob.lane === DEMO_REQUEST_ARRIVAL_LANE &&
                isAfterCutoff(preparedJob.created_at) &&
                source.deleted_at == null)
            )))
        ) {
          throw new Error('DEMO_PREPARED_ADVANCE_SOURCE_CUTOFF_DENIED')
        }
      }
    }
    const result = await new PreparedLaneExecutionService(db, {
      emailAtomicUnitMaterialization: createPreparedAtomicUnitEmailProductionPipeline(db),
      objectWikiRegeneration: {
        // Composed on demand rather than alongside the dependencies object. The wiki composition
        // builds the Atomic Unit payload adapter, which reaches for the payload cipher key at
        // construction; building it eagerly would make a `prepared.chunk` job fail on a credential
        // only the wiki needs. Measured: it throws `AUTH_JSON_KEY_UNAVAILABLE` without that key.
        executeClaimed: (claim) => createObjectWikiRegenerationRunner(db).executeClaimed(claim),
      },
    }).executeClaimed({
      tenantId: job.data.tenant_id,
      preparedJobId: job.data.item_id,
      workerId: job.data.worker_id,
      leaseGeneration,
    })
    return {
      success: result.completed || result.metrics?.worker_drain_yield === true,
      item_id: result.preparedJobId,
      lane: result.lane,
      next_prepared_job_id: result.nextPreparedJobId,
    }
  } catch (error) {
    return {
      success: false,
      item_id: job.data.item_id,
      error: error instanceof Error ? error.message : String(error),
      ...(process.env.SARA_RUNTIME_ENVIRONMENT === 'demo' &&
      error instanceof Error &&
      error.message.startsWith('DEMO_PREPARED_ADVANCE_')
        ? { defer: true }
        : {}),
    }
  }
}
