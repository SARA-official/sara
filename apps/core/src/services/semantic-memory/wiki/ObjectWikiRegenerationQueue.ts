import type { ObjectWikiObjectType, WikiLanguage } from '@sara/contracts'

/**
 * The regeneration queue seen from the read path.
 *
 * Owner ruling: object wiki regeneration
 * is a background job end to end, never synchronous inside a read. A read therefore does exactly
 * two things with this port -- it says "this page is behind" (`enqueue`) and it asks "is anyone
 * rewriting it" (`peek`) -- and nothing here can generate. The provider call lives in the worker
 * runner, on the other side of the queue.
 *
 * The queue is keyed by (tenant_id, object_ref_id, language): one page, at most one active row.
 * That key IS the coalescing rule -- an enqueue for a page that already has an active job returns
 * that job and adds nothing -- so a harvest burst of 175 emails against one contact cannot become
 * 175 generations, no matter how many reads notice.
 */

/**
 * The prepared-work lane this job runs on: a sibling of `prepared.atomic_unit`, registered in
 * `PreparationLaneRegistry` and drained by the existing `prepared.advance` heartbeat worker.
 *
 * Named `prepared.object_wiki` rather than the `semantic_memory.*` the brief sketched: every lane
 * in that registry is `prepared.*`, `PreparationLaneId` is a closed union, and the heartbeat lane
 * env enum (`HEARTBEAT_PREPARED_ADVANCE_WORK_LANES`) reads the same ids. A second namespace inside
 * one registry would be a name nobody could predict from the others.
 */
export const OBJECT_WIKI_REGENERATION_LANE = 'prepared.object_wiki' as const

/** `job_version` / untracked lane variant. Bumped when the job's own contract changes. */
export const OBJECT_WIKI_REGENERATION_JOB_VERSION = 'object-wiki-regeneration.v1' as const

/** Discriminator of `metrics_json.object_wiki_regeneration`, the job's whole payload. */
export const OBJECT_WIKI_REGENERATION_JOB_SCHEMA = 'sara.object-wiki-regeneration-job.v1' as const

export const OBJECT_WIKI_REGENERATION_IDEMPOTENCY_PREFIX = 'object-wiki-regenerate:' as const

/**
 * `prepared_job.source_job_table` for this lane, and the ONE place it is spelled.
 *
 * The queue writes it and the runner refuses any job that does not carry it, so the two sides used
 * to name it independently -- and shipped disagreeing (the queue wrote
 * `object_ref`, the runner accepted only `object_projection_head`, and every job settled
 * `permanent_error` on its first attempt with `UNSUPPORTED_OBJECT_WIKI_REGENERATION_JOB`).
 *
 * `object_ref` because that IS the job's source in the ledger's own terms: `prepared_job.
 * object_ref_id` names the row, `prepared_job.source_hash` is that row's `source_hash`, and
 * `PreparedWorkLedgerService.complete` fences on the two staying equal. `object_projection_head`
 * was the source of an earlier shape of this job -- `object_ref_id` NULL and the wiki fingerprint
 * as the hash -- that no longer exists. `source_job_id` stays the page key (`<object_ref_id>:
 * <language>`), the finer grain the ledger has no column for. No index or constraint reads this
 * column for the lane; what does read it is `ensure`'s identity check, which refuses a re-enqueue
 * under a known idempotency key whose row spells it differently -- so a rename here is a data
 * change, not a constant change.
 */
export const OBJECT_WIKI_REGENERATION_SOURCE_JOB_TABLE = 'object_ref' as const

/**
 * The job payload, carried in `prepared_job.metrics_json` under `object_wiki_regeneration`.
 *
 * `prepared_job.object_ref_id` DOES carry the subject, and `prepared_job.source_hash` carries that
 * subject's `object_ref.source_hash` rather than the wiki fingerprint. The column is set because it
 * is what makes the page lookup affordable -- `idx_prepared_job_object` is the only index on this
 * 1.1M-row table that can answer "is a job queued for this page?" -- and setting it turns on
 * `PreparedWorkLedgerService.complete`'s fence, which refuses to complete unless the column still
 * equals `object_ref.source_hash`. Putting the WIKI fingerprint in that hash instead would enqueue,
 * run, and then never be completable, which is why the two hashes are kept apart. What lives here
 * is the rest of the request: everything the runner needs that the ledger has no column for.
 */
export interface ObjectWikiRestoreRequest {
  readonly projection_id: string
  readonly request_id: string
}

export interface ObjectWikiRegenerationJobMetadata {
  readonly schema: typeof OBJECT_WIKI_REGENERATION_JOB_SCHEMA
  readonly object_ref_id: string
  readonly object_type: ObjectWikiObjectType
  readonly object_id: string
  readonly language: WikiLanguage
  /** Who the generation runs as; the tenant owns the page, this is the AI-usage actor. */
  readonly requested_by_user_id: string
  /** The fingerprint the reader found stale, or null when the caller had none. */
  readonly requested_fingerprint: string | null
  readonly origin: ObjectWikiRegenerationOrigin
  readonly enqueued_at: string
  readonly restore?: ObjectWikiRestoreRequest
}

/**
 * Claim lease. A generation measured 103-162 s at the 64,000-token budget and is bounded by the
 * 600 s provider timeout, so 20 minutes is well past the worst case: a lease that expires while
 * the job is still running would hand the same page to a second worker.
 */
export const OBJECT_WIKI_REGENERATION_LEASE_MS = 20 * 60_000

/** Attempts before a page's job stops retrying on its own and stays visible as `failed`. */
export const OBJECT_WIKI_REGENERATION_MAX_ATTEMPTS = 3

export type ObjectWikiRegenerationOrigin = 'read' | 'item_action' | 'followup' | 'change' | 'manual' | 'restore'

/**
 * What the page reports about its own regeneration. Mirrors the contract's
 * `ObjectWikiRegenerationState` minus `units_newer_than_page`, which is not queue state: the read
 * path computes it from the units it just assembled.
 */
export interface ObjectWikiRegenerationJobState {
  readonly status: 'none' | 'queued' | 'running' | 'failed'
  readonly queued_at: string | null
  readonly started_at: string | null
  readonly last_error_at: string | null
  readonly last_error_reason: string | null
}

export const OBJECT_WIKI_REGENERATION_IDLE: ObjectWikiRegenerationJobState = {
  status: 'none',
  queued_at: null,
  started_at: null,
  last_error_at: null,
  last_error_reason: null,
}

export interface ObjectWikiRegenerationRequest {
  readonly tenantId: string
  readonly objectRefId: string
  readonly objectType: ObjectWikiObjectType
  readonly objectId: string
  readonly language: WikiLanguage
  /** Who the job runs as. A page belongs to the tenant, not to the reader who noticed it was old. */
  readonly userId: string
  /**
   * The fingerprint the reader found stale, or null when the caller has none (an item action knows
   * the page changed without having assembled the input). Null means "regenerate regardless".
   */
  readonly fingerprint: string | null
  readonly origin: ObjectWikiRegenerationOrigin
  readonly restore?: ObjectWikiRestoreRequest
}

export interface ObjectWikiRegenerationQueuePort {
  /**
   * Records that this page needs rewriting and returns what the queue now says about it.
   *
   * Enqueue-if-absent, and nothing else. Coalescing happens here rather than in the caller: a page
   * that already has an active job -- pending, retrying or running -- gets that job's state back
   * and no second row. It deliberately does NOT move an existing job's start. Every caller is a
   * read (a page view, a chat turn, an applied item action), and a read that pushed the start out
   * would be delaying the very rewrite it is waiting for: the page would say "being rewritten" for
   * as long as someone kept looking at it, with nothing running.
   */
  enqueue(request: ObjectWikiRegenerationRequest): Promise<ObjectWikiRegenerationJobState>
  /** Read-only: what the queue says about this page, for a read that enqueues nothing. */
  peek(input: {
    readonly tenantId: string
    readonly objectRefId: string
    readonly language: WikiLanguage
    readonly userId?: string
  }): Promise<ObjectWikiRegenerationJobState>
}
