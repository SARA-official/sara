import { ObjectWikiRestoreError } from '../semantic-memory/wiki/ObjectWikiProjectionRestore'
import { ObjectWikiGenerationPreservedError } from '../semantic-memory/wiki/ObjectWikiGenerationRun'
import { ObjectWikiSourceWithdrawnError } from '../semantic-memory/wiki/ObjectWikiProjectionGenerator'
import type { Kysely } from 'kysely'
import { z } from 'zod'

import { OBJECT_WIKI_OBJECT_TYPES, type ObjectWikiPage } from '@sara/contracts'

import type { Database } from '../../config/database'
import {
  configuredPreparedLeaseSeconds,
  createChatMaterializationLeaseKeeper,
} from '../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
import { ObjectWikiPersistenceError } from '../semantic-memory/wiki/ObjectWikiProjectionPersistence'
import type { ObjectWikiProjectionService } from '../semantic-memory/wiki/ObjectWikiProjectionService'
import {
  OBJECT_WIKI_REGENERATION_JOB_SCHEMA,
  OBJECT_WIKI_REGENERATION_JOB_VERSION,
  OBJECT_WIKI_REGENERATION_LANE,
  OBJECT_WIKI_REGENERATION_LEASE_MS,
  OBJECT_WIKI_REGENERATION_SOURCE_JOB_TABLE,
  type ObjectWikiRegenerationJobMetadata,
  type ObjectWikiRegenerationQueuePort,
} from '../semantic-memory/wiki/ObjectWikiRegenerationQueue'

/**
 * The worker half of the object wiki regeneration queue: it drains what a read enqueues.
 *
 * Owner ruling moved the provider call out
 * of the read path. This class is where it went: the production caller of
 * `ObjectWikiProjectionService.regenerate`, with the operator verification script as the only other
 * one. It calls neither `read` nor `readOrGenerate` -- generating from the path a request uses is
 * exactly what the ruling removed.
 *
 * Everything it touches is injected. A worker runner that reaches for a singleton cannot be tested
 * without a database and a provider, and this one must be testable without either.
 */

const ObjectWikiRegenerationJobMetadataSchema = z
  .object({
    schema: z.literal(OBJECT_WIKI_REGENERATION_JOB_SCHEMA),
    object_ref_id: z.string().uuid(),
    object_type: z.enum(OBJECT_WIKI_OBJECT_TYPES),
    object_id: z.string().min(1),
    language: z.enum(['de', 'en']),
    requested_by_user_id: z.string().uuid(),
    requested_fingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    origin: z.enum(['read', 'item_action', 'followup', 'change', 'manual', 'restore']),
    restore: z.object({ projection_id: z.string().uuid(), request_id: z.string().min(1).max(127) }).strict().optional(),
    enqueued_at: z.string().min(1),
  })
  .strict()

export interface ObjectWikiRegenerationLedgerPort {
  complete(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    metrics?: Record<string, unknown>
  }): Promise<boolean>
  fail(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    error: Record<string, unknown>
    /** `null` settles permanently instead of entering the ledger's retry ladder. */
    retryAt?: Date | null
  }): Promise<unknown>
  /**
   * Optional for the same reason the sibling pipelines declare it optional: a narrow test double
   * composes without it, and the keeper degrades to a no-op rather than failing the job.
   */
  extendLease?(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    leaseSeconds: number
  }): Promise<Date | null>
}

export interface ObjectWikiRegenerationRunnerDependencies {
  readonly db: Kysely<Database>
  readonly ledger: ObjectWikiRegenerationLedgerPort
  /**
   * Deliberately `regenerate` only. Handing the runner the whole service would let a later edit
   * reach for `read`, which is the synchronous path the ruling removed.
   */
  readonly wiki: Pick<ObjectWikiProjectionService, 'regenerate'>
  readonly restore?: ObjectWikiProjectionService['regenerate']
  readonly queue: ObjectWikiRegenerationQueuePort
  readonly clock?: () => Date
}

export interface ObjectWikiRegenerationRunResult {
  readonly preparedJobId: string
  readonly lane: typeof OBJECT_WIKI_REGENERATION_LANE
  readonly completed: boolean
  /**
   * Always null. The follow-up enqueue goes through the queue port, whose contract returns page
   * state rather than a `prepared_job` id -- on purpose, since the queue may coalesce the follow-up
   * into a row that already exists. `metrics.followup_enqueued` is what actually records it.
   */
  readonly nextPreparedJobId: null
  readonly metrics: Record<string, unknown>
}

interface ClaimedJobRow {
  lane: string
  job_version: string
  source_job_table: string | null
  source_job_id: string | null
  metrics_json: Record<string, unknown>
}

export class ObjectWikiRegenerationRunner {
  private readonly clock: () => Date

  constructor(private readonly deps: ObjectWikiRegenerationRunnerDependencies) {
    this.clock = deps.clock ?? (() => new Date())
  }

  async executeClaimed(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
  }): Promise<ObjectWikiRegenerationRunResult> {
    const job = await this.readClaimedJob(input)
    // Renew the lease for the whole generation. The registry declares `leaseSeconds: 900` for this
    // lane, but nothing reads that: the heartbeat lane claims with `HEARTBEAT_LEASE_SECONDS`
    // (default 120 s, `heartbeat/lanes/preparedAdvanceLane.ts:158`), which is shorter than the
    // 103-162 s a generation measures. Without renewal the fence moves under the running job, a
    // second worker recovers the same page, and this one's `complete` is rejected.
    const lease = createChatMaterializationLeaseKeeper({
      ledger: this.deps.ledger,
      job: input,
      leaseSeconds: configuredPreparedLeaseSeconds(),
      label: 'object wiki regeneration job',
    })
    const startedAt = this.clock().getTime()
    try {
      await lease.renewed
      const metadata = this.parseMetadata(job)
      const wikiInput = {
        tenantId: input.tenantId,
        // The page belongs to the tenant; this is the AI-usage actor the enqueuing read recorded,
        // not whoever happens to run the worker.
        userId: metadata.requested_by_user_id,
        objectType: metadata.object_type,
        objectId: metadata.object_id,
        language: metadata.language,
      } as const
      // Every queued rewrite gets one immutable assessment revision. This is also the manual-click
      // boundary when the queue coalesces that click into an already pending read/change job: the
      // row's prepared id still differs from the page currently being served. Retries of that SAME
      // row reuse the id, while the next queued rewrite gets a new one.
      if (metadata.origin === 'restore' && !metadata.restore || metadata.restore && metadata.origin !== 'restore') {
        throw new Error('OBJECT_WIKI_RESTORE_METADATA_INVALID')
      }
      if (metadata.restore) {
        // The restore's SERIALIZABLE snapshot also reads its assessment fence. A periodic
        // heartbeat would update that very row after the snapshot and abort every restore.
        // Use the existing bounded Wiki lease once; normal generations keep their heartbeat.
        lease.stop()
        if (!this.deps.ledger.extendLease) throw new Error('OBJECT_WIKI_RESTORE_LEASE_UNAVAILABLE')
        const extended = await this.deps.ledger.extendLease({ ...input,
          leaseSeconds: OBJECT_WIKI_REGENERATION_LEASE_MS / 1000 })
        if (!extended) throw new Error('OBJECT_WIKI_ASSESSMENT_FENCE_MOVED')
      }
      const regenerate = metadata.restore ? this.deps.restore : this.deps.wiki.regenerate.bind(this.deps.wiki)
      if (!regenerate) throw new Error('OBJECT_WIKI_RESTORE_RUNNER_UNAVAILABLE')
      const page = await regenerate(wikiInput, {
        assessmentRevision: input.preparedJobId,
        assessmentGeneration: input.leaseGeneration,
        ...(metadata.restore ? { restore: metadata.restore } : {}),
      })
      const elapsedMs = this.clock().getTime() - startedAt
      if (page.generation.state !== 'current') {
        return await this.failed(input, page, metadata, elapsedMs)
      }
      return await this.completed(input, page, metadata, elapsedMs)
    } catch (error) {
      // A page that cannot be STORED fails the same way every time, and each retry buys another
      // 45-160 s provider call for a rejection that is already decided (measured
      // 2026-09-06, a 44 s completion whose commit the 256 KiB CHECK rejected, three times over).
      // `retryAt: null` settles it on the spot, which is also what makes it VISIBLE: the queue only
      // reports `regeneration.status = 'failed'` for a `permanent_error` row, so a page whose
      // rewrite is impossible would otherwise read as "a rewrite is coming" until the ladder ran
      // out. The reason code and the byte count travel with it; the page's text never does.
      const persistence = error instanceof ObjectWikiPersistenceError ? error : null
      const restoreFailure = error instanceof ObjectWikiRestoreError ? error : null
      const preserved = error instanceof ObjectWikiGenerationPreservedError ? error : null
      const withdrawn = error instanceof ObjectWikiSourceWithdrawnError
      await this.deps.ledger.fail({
        ...input,
        error: {
          code: persistence
            ? `OBJECT_WIKI_REGENERATION_${persistence.code}`
            : restoreFailure?.code ?? preserved?.code ??
              (withdrawn ? 'OBJECT_WIKI_REGENERATION_SOURCE_WITHDRAWN' : 'OBJECT_WIKI_REGENERATION_EXECUTION_FAILED'),
          message: error instanceof Error ? error.message : String(error),
          ...(persistence?.detail ?? {}),
          ...(preserved ? { validator_feedback: preserved.feedback } : {}),
        },
        ...(withdrawn || persistence || preserved?.terminal || restoreFailure && restoreFailure.code !== 'WIKI_RESTORE_CONCURRENT_CHANGE'
          ? { retryAt: null } : {}),
      })
      if (persistence) {
        console.error(
          `object wiki regeneration settled permanently: prepared_job=${input.preparedJobId} ` +
            `reason=${persistence.code} ` +
            `bytes=${persistence.detail?.bytes ?? 'unknown'} ` +
            `bound=${persistence.detail?.bound ?? 'unknown'}`
        )
      }
      throw error
    } finally {
      lease.stop()
    }
  }

  private async completed(
    input: { tenantId: string; preparedJobId: string; workerId: string; leaseGeneration: number },
    page: ObjectWikiPage,
    metadata: ObjectWikiRegenerationJobMetadata,
    elapsedMs: number
  ): Promise<ObjectWikiRegenerationRunResult> {
    const followupRequested = this.followupRequired(page, metadata)
    const metrics = {
      outcome: metadata.restore ? 'restored' : 'regenerated',
      ...(metadata.restore ? { restored_from_projection_id: metadata.restore.projection_id, restore_request_id: metadata.restore.request_id } : {}),
      produced_fingerprint: page.generation.fingerprint,
      requested_fingerprint: metadata.requested_fingerprint,
      model: metadata.restore ? null : page.generation.model,
      ...(metadata.restore ? { provider_calls: 0, restored_content_model: page.generation.model } : {}),
      prompt_version: page.generation.prompt_version,
      origin: metadata.origin,
      elapsed_ms: elapsedMs,
      followup_requested: followupRequested,
    }
    const completed = await this.deps.ledger.complete({ ...input, metrics })
    if (!completed) {
      // The generation is already committed and the page IS rewritten -- only the ledger fence
      // moved, which since the job carries `object_ref_id` happens when `object_ref.source_hash`
      // changed under it (the subject record was edited mid-run). Retrying would buy a second
      // 100-300 s provider call for work that is done, so this settles permanently on the spot:
      // `retryAt: null` makes `fail` skip its retry ladder.
      await this.deps.ledger.fail({
        ...input,
        error: {
          code: 'OBJECT_WIKI_REGENERATION_FENCE_MOVED',
          message:
            'The page was regenerated and committed, but the prepared-work fence moved during the run; not retried.',
        },
        retryAt: null,
      })
      return this.result(input.preparedJobId, false, { ...metrics, outcome: 'fence_moved' })
    }
    // Strictly after `complete`, and that ordering is the whole trick: the queue coalesces per page
    // and refuses to create a second row while one is active, so a follow-up enqueued while this
    // job still counted as `running` would be swallowed by this very job.
    const followupEnqueued = followupRequested
      ? await this.enqueueFollowup(input.tenantId, page, metadata)
      : false
    return this.result(input.preparedJobId, true, {
      ...metrics,
      followup_enqueued: followupEnqueued,
    })
  }

  /**
   * A page that came back anything but `current` is a failure, not a quiet success.
   *
   * The generator falls back to a deterministic rendering when the model output is rejected, and
   * the rollout can deny generation outright. Completing either would leave the reader looking at a
   * stale page with `regeneration.status = 'none'` -- the page would claim nobody is behind on it.
   * Failing instead surfaces `status = 'failed'` with the generator's own reason.
   */
  private async failed(
    input: { tenantId: string; preparedJobId: string; workerId: string; leaseGeneration: number },
    page: ObjectWikiPage,
    metadata: ObjectWikiRegenerationJobMetadata,
    elapsedMs: number
  ): Promise<ObjectWikiRegenerationRunResult> {
    const reason = page.generation.reason ?? 'GENERATION_NOT_CURRENT'
    await this.deps.ledger.fail({
      ...input,
      error: {
        code: `OBJECT_WIKI_REGENERATION_${reason}`,
        message: `Object wiki regeneration produced a ${page.generation.state} page: ${reason}`,
      },
    })
    return this.result(input.preparedJobId, false, {
      outcome: 'not_current',
      state: page.generation.state,
      reason,
      origin: metadata.origin,
      elapsed_ms: elapsedMs,
      followup_requested: false,
      followup_enqueued: false,
    })
  }

  /**
   * Re-enqueue exactly once when the units moved between enqueue and run.
   *
   * The produced fingerprint is the input fingerprint at generation time, so a mismatch with the
   * one the reader recorded means the page is already behind again the moment it was written. One
   * follow-up closes that gap; the `origin: 'followup'` guard is what stops it becoming a loop, and
   * it is a guard rather than a counter because the queue coalesces per page and would otherwise
   * have nowhere to keep the count. A job enqueued without a fingerprint (an item action, which
   * knows the page changed without having assembled the input) never triggers one: "no fingerprint"
   * is not evidence that anything moved.
   */
  private followupRequired(
    page: ObjectWikiPage,
    metadata: ObjectWikiRegenerationJobMetadata
  ): boolean {
    if (metadata.origin === 'followup' || metadata.origin === 'restore') return false
    if (metadata.requested_fingerprint === null) return false
    return page.generation.fingerprint !== metadata.requested_fingerprint
  }

  /**
   * A queue failure here must not undo a durable generation: the page IS rewritten, and the next
   * read will enqueue again the moment it notices the units are ahead. Same reasoning as the read
   * path, which swallows its own enqueue errors rather than turning a served page into an error.
   */
  private async enqueueFollowup(
    tenantId: string,
    page: ObjectWikiPage,
    metadata: ObjectWikiRegenerationJobMetadata
  ): Promise<boolean> {
    try {
      await this.deps.queue.enqueue({
        tenantId,
        objectRefId: metadata.object_ref_id,
        objectType: metadata.object_type,
        objectId: metadata.object_id,
        language: metadata.language,
        userId: metadata.requested_by_user_id,
        fingerprint: page.generation.fingerprint,
        origin: 'followup',
      })
      return true
    } catch (error) {
      console.warn(
        `Object wiki regeneration follow-up could not be enqueued for ${metadata.object_ref_id}:${metadata.language}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
      return false
    }
  }

  private async readClaimedJob(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
  }): Promise<ClaimedJobRow> {
    return (
      this.deps.db
        .selectFrom('prepared_job')
        .select(['lane', 'job_version', 'source_job_table', 'source_job_id', 'metrics_json'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.preparedJobId)
        // The lease fence, not decoration: it is what makes a recovered job refuse to run twice.
        .where('status', '=', 'running')
        .where('lease_owner', '=', input.workerId)
        .where('lease_generation', '=', String(input.leaseGeneration))
        .executeTakeFirstOrThrow()
    )
  }

  private parseMetadata(job: ClaimedJobRow): ObjectWikiRegenerationJobMetadata {
    if (
      job.lane !== OBJECT_WIKI_REGENERATION_LANE ||
      job.job_version !== OBJECT_WIKI_REGENERATION_JOB_VERSION ||
      // Validated, never dereferenced: the subject travels in the payload below, and the ledger's
      // own `object_ref_id` / `source_hash` pair is what fences completion. The check exists so a
      // job of another shape under this lane fails here, before a 103-162 s provider call, and is
      // settled permanently by the classifier's `unsupported` class rather than retried.
      job.source_job_table !== OBJECT_WIKI_REGENERATION_SOURCE_JOB_TABLE
    ) {
      throw new Error('UNSUPPORTED_OBJECT_WIKI_REGENERATION_JOB')
    }
    const parsed = ObjectWikiRegenerationJobMetadataSchema.safeParse(
      job.metrics_json?.object_wiki_regeneration
    )
    if (!parsed.success) throw new Error('OBJECT_WIKI_REGENERATION_JOB_METADATA_INVALID')
    const metadata: ObjectWikiRegenerationJobMetadata = parsed.data
    // The queue writes the page key into `source_job_id`; a payload that disagrees with the column
    // is not the job the ledger thinks it claimed.
    if (job.source_job_id !== `${metadata.object_ref_id}:${metadata.language}`) {
      throw new Error('OBJECT_WIKI_REGENERATION_JOB_METADATA_INVALID')
    }
    return metadata
  }

  private result(
    preparedJobId: string,
    completed: boolean,
    metrics: Record<string, unknown>
  ): ObjectWikiRegenerationRunResult {
    return {
      preparedJobId,
      lane: OBJECT_WIKI_REGENERATION_LANE,
      completed,
      nextPreparedJobId: null,
      metrics,
    }
  }
}
