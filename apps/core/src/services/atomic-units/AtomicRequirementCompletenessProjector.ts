import { DOOR_REPRESENTATION_DELIVERY } from '../../db/repositories/atomicUnitPrepared'
import { MAX_COMPLETENESS_CANDIDATE_BATCH_SIZE, UNRECONCILED_CANDIDATE_STATUSES, readCandidateStatusCountsPage } from '../../db/repositories/atomicUnitCompleteness'
export { MAX_COMPLETENESS_CANDIDATE_BATCH_SIZE, atomicCandidateStatusCountsQuery } from '../../db/repositories/atomicUnitCompleteness'
import { readCompletenessHeads } from '../../db/repositories/atomicUnitCompleteness'
import { sql, type Kysely } from 'kysely'
import { currentStepDatabaseScopeProducer, timeStepAwait } from '../../ai-employees/canonical/runtime/stepTimings'
import type {
  AtomicUnitCandidateStatus,
  Database,
  PreparedObjectRequirementState,
} from '../../config/database'

/**
 * Exact requirement-DAG completeness projection (AU4.object-context, C4).
 *
 * Source status is a projection over the exact requirement DAG
 * (docs/atomic-units/three-wave-product-overlay.md, "Prepared Work dependency DAG and
 * completeness"): `complete` requires all six overlay conditions; partial, stale, blocked,
 * unavailable, retrying, cancelled, and failed remain explicit; zero valid proposals may be
 * complete. This projector is read-only, owns no durable state, and is the single definition point for
 * "source completeness" — Atomic Context and the source-status surface must both consume it
 * rather than keeping a second vocabulary (no second mutable status store).
 *
 * Fail-closed rules that the pure core enforces and tests pin:
 * - a truncated requirement page can never answer `complete`;
 * - an unknown current source identity can never answer `complete`;
 * - rows without recorded source/revision identity (`source_version IS NULL`,
 *   contract lineage_state `legacy_unversioned`) force `partial` — legacy rows cannot prove the
 *   current source complete and lineage is never fabricated;
 * - any repository read error yields `unavailable`, never `complete`.
 */

export type AtomicCompletenessState =
  | 'complete'
  | 'partial'
  | 'stale'
  | 'blocked'
  | 'unavailable'
  | 'retrying'
  | 'cancelled'
  | 'failed'

export interface AtomicCompletenessConditions {
  readonly planned_segments_terminal: boolean
  readonly proposals_reconciled: boolean
  readonly current_head_publication_complete: boolean
  readonly representations_current: boolean
  readonly embedding_index_revision_match: boolean
  readonly no_retryable_required_work: boolean
}

export interface AtomicCompletenessVerdict {
  readonly state: AtomicCompletenessState
  readonly conditions: AtomicCompletenessConditions
  readonly bounded: boolean
  readonly limitations: readonly string[]
}

export interface CompletenessRequirementRecord {
  readonly requirementKey: string
  readonly state: PreparedObjectRequirementState
  readonly freshnessStatus: 'unknown' | 'current' | 'stale' | 'expired'
  readonly readinessStatus:
    | 'unprepared'
    | 'preparing'
    | 'ready'
    | 'stale'
    | 'blocked'
    | 'error'
    | 'tombstoned'
  readonly policyStatus: string
  readonly retryStatus: 'not_applicable' | 'eligible' | 'scheduled' | 'exhausted'
  readonly failureRetryable: boolean | null
  readonly sourceHash: string
  readonly sourceVersion: number | null
}

export interface CompletenessInputs {
  /** Lowercased current source hash, or null when the source identity is unknown. */
  readonly currentSourceHash: string | null
  readonly requirements: {
    readonly records: readonly CompletenessRequirementRecord[]
    readonly totalCount: number
  }
  readonly candidateStatusCounts: Readonly<Partial<Record<AtomicUnitCandidateStatus, number>>>
  readonly heads: { readonly activeWithoutCurrentUnit: number }
  readonly pendingOutboxEvents: number
  readonly retrievalIndex: {
    readonly status: 'pending' | 'ready' | 'stale' | 'blocked' | 'failed'
    readonly sourceHashMatches: boolean
  } | null
  readonly retryableJobCount: number
}

/** One caller-owned read snapshot; never reused across assemblies or confirmation reads. */
export interface AtomicCompletenessBatch {
  readonly tenantId: string
  readonly objectRefIds: readonly string[]
}
type CandidateStatusCounts = Readonly<Partial<Record<AtomicUnitCandidateStatus, number>>>
type CandidateCountsBySubject = ReadonlyMap<string, CandidateStatusCounts>

async function readCandidateStatusCounts(db: Kysely<Database>, input: AtomicCompletenessBatch): Promise<CandidateCountsBySubject> {
  const ids = [...new Set(input.objectRefIds.map(id => id.toLowerCase()))]
  const counts = new Map<string, Partial<Record<AtomicUnitCandidateStatus, number>>>(ids.map(id => [id, {}]))
  for (let offset = 0; offset < ids.length; offset += MAX_COMPLETENESS_CANDIDATE_BATCH_SIZE) {
    let after: string | null = null
    do {
      const page = await readCandidateStatusCountsPage(db, input.tenantId,
        ids.slice(offset, offset + MAX_COMPLETENESS_CANDIDATE_BATCH_SIZE), after)
      for (const row of page.rows) {
        const subject = counts.get(row.subject_object_ref_id.toLowerCase())
        if (subject) subject[row.status] = Number(row.count)
      }
      after = page.next
    } while (after)
  }
  return counts
}

export interface AtomicRequirementCompletenessReader {
  projectObject(input: {
    tenantId: string
    objectRefId: string
    currentSourceHash: string | null
  }, batch?: AtomicCompletenessBatch): Promise<AtomicCompletenessVerdict>
}

interface AtomicRequirementCompletenessRepository {
  readInputs(input: {
    tenantId: string
    objectRefId: string
    currentSourceHash: string | null
  }, candidateStatusCounts?: CandidateStatusCounts): Promise<CompletenessInputs>
  readCandidateStatusCounts?(batch: AtomicCompletenessBatch): Promise<CandidateCountsBySubject>
}

/** Requirement pages larger than this are truncated and therefore never `complete`. */
export const MAX_COMPLETENESS_REQUIREMENTS = 200

const SEGMENT_REQUIREMENT_KEYS = new Set(['text', 'pages', 'tables'])
const REPRESENTATION_REQUIREMENT_KEYS = new Set(['chunks', 'atomic_units'])
const EMBEDDING_REQUIREMENT_KEYS = new Set(['embeddings', 'retrieval_index'])

const TERMINAL_REQUIREMENT_STATES: ReadonlySet<PreparedObjectRequirementState> = new Set([
  'satisfied',
  'permanent_error',
  'cancelled',
  'tombstoned',
])



function currentAndSatisfied(
  record: CompletenessRequirementRecord,
  currentSourceHash: string | null
): boolean {
  return (
    record.state === 'satisfied' &&
    record.freshnessStatus === 'current' &&
    record.readinessStatus === 'ready' &&
    currentSourceHash !== null &&
    record.sourceHash === currentSourceHash
  )
}

export function projectCompleteness(inputs: CompletenessInputs): AtomicCompletenessVerdict {
  const records = inputs.requirements.records
  const limitations: string[] = []
  const bounded = inputs.requirements.totalCount > records.length
  if (bounded) limitations.push('COMPLETENESS_READ_BOUNDED')

  const currentHash = inputs.currentSourceHash?.toLowerCase() ?? null
  if (currentHash === null) limitations.push('SOURCE_IDENTITY_UNKNOWN')

  const legacyUnversioned = records.some((record) => record.sourceVersion === null)
  if (legacyUnversioned) limitations.push('LEGACY_UNVERSIONED_LINEAGE')

  const segmentRecords = records.filter((record) =>
    SEGMENT_REQUIREMENT_KEYS.has(record.requirementKey)
  )
  const plannedSegmentsTerminal = segmentRecords.every((record) =>
    TERMINAL_REQUIREMENT_STATES.has(record.state)
  )
  if (!plannedSegmentsTerminal) limitations.push('PLANNED_SEGMENTS_NOT_TERMINAL')

  const unreconciled = UNRECONCILED_CANDIDATE_STATUSES.reduce(
    (sum, status) => sum + (inputs.candidateStatusCounts[status] ?? 0),
    0
  )
  const proposalsReconciled = unreconciled === 0
  if (!proposalsReconciled) limitations.push('PROPOSALS_UNRECONCILED')

  const headPublicationComplete =
    inputs.heads.activeWithoutCurrentUnit === 0 && inputs.pendingOutboxEvents === 0
  if (!headPublicationComplete) limitations.push('HEAD_PUBLICATION_INCOMPLETE')

  // A committed head can still be waiting for its representation consumer.
  const representationRecords = records.filter((record) =>
    REPRESENTATION_REQUIREMENT_KEYS.has(record.requirementKey)
  )
  const representationsCurrent = inputs.pendingOutboxEvents === 0 && representationRecords.every((record) =>
    currentAndSatisfied(record, currentHash)
  )
  if (!representationsCurrent) limitations.push('REPRESENTATION_NOT_CURRENT')

  const embeddingRecords = records.filter((record) =>
    EMBEDDING_REQUIREMENT_KEYS.has(record.requirementKey)
  )
  const embeddingRowsCurrent = embeddingRecords.every((record) =>
    currentAndSatisfied(record, currentHash)
  )
  const indexCurrent =
    inputs.retrievalIndex === null ||
    (inputs.retrievalIndex.status === 'ready' && inputs.retrievalIndex.sourceHashMatches)
  const embeddingIndexRevisionMatch = embeddingRowsCurrent && indexCurrent
  if (!embeddingIndexRevisionMatch) limitations.push('EMBEDDING_INDEX_REVISION_MISMATCH')

  const retryableRequirement = records.some(
    (record) =>
      (record.retryStatus === 'eligible' || record.retryStatus === 'scheduled') &&
      !TERMINAL_REQUIREMENT_STATES.has(record.state)
  )
  const retryableFailure = records.some(
    (record) => record.state === 'permanent_error' && record.failureRetryable === true
  )
  const noRetryableRequiredWork =
    !retryableRequirement && !retryableFailure && inputs.retryableJobCount === 0
  if (!noRetryableRequiredWork) limitations.push('RETRYABLE_WORK_REMAINING')

  const staleRow = records.some(
    (record) =>
      record.freshnessStatus === 'stale' ||
      record.freshnessStatus === 'expired' ||
      record.readinessStatus === 'stale' ||
      (currentHash !== null && record.sourceHash !== currentHash)
  )
  if (staleRow) limitations.push('SOURCE_HASH_DIVERGED')

  const conditions: AtomicCompletenessConditions = {
    planned_segments_terminal: plannedSegmentsTerminal,
    proposals_reconciled: proposalsReconciled,
    current_head_publication_complete: headPublicationComplete,
    representations_current: representationsCurrent,
    embedding_index_revision_match: embeddingIndexRevisionMatch,
    no_retryable_required_work: noRetryableRequiredWork,
  }

  const failed = records.some(
    (record) => record.state === 'permanent_error' && record.failureRetryable !== true
  )
  const blocked = records.some(
    (record) =>
      record.state === 'blocked_policy' ||
      record.state === 'blocked_unavailable' ||
      record.policyStatus !== 'allowed' ||
      record.readinessStatus === 'blocked'
  )
  const cancelled =
    records.length > 0 &&
    records.every((record) => record.state === 'cancelled' || record.state === 'tombstoned')
  const retrying = !noRetryableRequiredWork

  const allConditionsHold = Object.values(conditions).every(Boolean)
  const provableComplete =
    allConditionsHold && !bounded && !legacyUnversioned && currentHash !== null && !staleRow

  let state: AtomicCompletenessState
  if (failed) state = 'failed'
  else if (blocked) state = 'blocked'
  else if (cancelled) state = 'cancelled'
  else if (retrying) state = 'retrying'
  else if (staleRow) state = 'stale'
  else if (provableComplete) state = 'complete'
  else state = 'partial'

  return {
    state,
    conditions,
    bounded,
    limitations: [...new Set(limitations)].sort().slice(0, 50),
  }
}

const UNAVAILABLE_VERDICT: AtomicCompletenessVerdict = Object.freeze({
  state: 'unavailable',
  conditions: Object.freeze({
    planned_segments_terminal: false,
    proposals_reconciled: false,
    current_head_publication_complete: false,
    representations_current: false,
    embedding_index_revision_match: false,
    no_retryable_required_work: false,
  }),
  bounded: false,
  limitations: Object.freeze(['COMPLETENESS_UNAVAILABLE']) as readonly string[],
})

export class AtomicRequirementCompletenessProjector implements AtomicRequirementCompletenessReader {
  private readonly candidateBatches = new WeakMap<AtomicCompletenessBatch, Promise<CandidateCountsBySubject>>()

  constructor(private readonly repository: AtomicRequirementCompletenessRepository) {}

  async projectObject(input: {
    tenantId: string
    objectRefId: string
    currentSourceHash: string | null
  }, batch?: AtomicCompletenessBatch): Promise<AtomicCompletenessVerdict> {
    let inputs: CompletenessInputs
    try {
      let candidateCounts: CandidateStatusCounts | undefined
      if (batch?.tenantId === input.tenantId && batch.objectRefIds.some(id => id.toLowerCase() === input.objectRefId.toLowerCase())
        && this.repository.readCandidateStatusCounts) {
        let pending = this.candidateBatches.get(batch)
        if (!pending) {
          pending = this.repository.readCandidateStatusCounts(batch)
          this.candidateBatches.set(batch, pending)
        }
        candidateCounts = (await pending).get(input.objectRefId.toLowerCase())
        // Missing data is not an empty successful count; only the loader can establish zero.
        if (!candidateCounts) throw new Error('Candidate count subject missing from batch')
      }
      inputs = await this.repository.readInputs(input, candidateCounts)
    } catch {
      return UNAVAILABLE_VERDICT
    }
    return projectCompleteness(inputs)
  }
}

export function createAtomicRequirementCompletenessProjector(
  db: Kysely<Database>
): AtomicRequirementCompletenessProjector {
  return new AtomicRequirementCompletenessProjector({
    readCandidateStatusCounts: batch => readCandidateStatusCounts(db, batch),
    async readInputs(input, candidateStatusCounts) {
      const timingPrefix = currentStepDatabaseScopeProducer()
      const requirementQuery = db
        .selectFrom('prepared_object_requirement')
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', input.objectRefId)
        .where('is_current', '=', true)
      const [requirementRows, candidateRows, headRow, indexRow, jobRow] =
        await Promise.all([
          timeStepAwait(`${timingPrefix}.requirements`, () => requirementQuery
            .select([
              'requirement_key',
              'state',
              'freshness_status',
              'readiness_status',
              'policy_status',
              'retry_status',
              'failure_retryable',
              'source_hash',
              'source_version',
            ])
            .select(sql<string>`count(*) over ()`.as('total_count'))
            .orderBy('generation_number', 'desc')
            .orderBy('requirement_key', 'asc')
            .limit(MAX_COMPLETENESS_REQUIREMENTS)
            .execute()),
          timeStepAwait(`${timingPrefix}.candidates`, async () => candidateStatusCounts ??
            (await readCandidateStatusCounts(db, {tenantId: input.tenantId, objectRefIds: [input.objectRefId]}))
              .get(input.objectRefId.toLowerCase())!),
          timeStepAwait(`${timingPrefix}.heads`, () => readCompletenessHeads(db, input.tenantId, input.objectRefId)),
          timeStepAwait(`${timingPrefix}.retrieval_index`, () => db
            .selectFrom('prepared_retrieval_index_state')
            .where('tenant_id', '=', input.tenantId)
            .where('object_ref_id', '=', input.objectRefId)
            .select(['status', 'source_hash'])
            .orderBy('updated_at', 'desc')
            .limit(1)
            .executeTakeFirst()),
          timeStepAwait(`${timingPrefix}.retryable_jobs`, () => db
            .selectFrom('prepared_job')
            .where('tenant_id', '=', input.tenantId)
            .where('object_ref_id', '=', input.objectRefId)
            .where(eb => eb.or([
              eb('status', 'in', ['pending', 'running', 'retry_scheduled']),
              eb.and([eb('job_version', '=', DOOR_REPRESENTATION_DELIVERY), eb('status', '=', 'permanent_error')]),
            ]))
            .select([
              sql<string>`count(*) filter (where status <> 'permanent_error')`.as('count'),
              sql<string>`count(*) filter (where job_version = ${DOOR_REPRESENTATION_DELIVERY})`.as('pending_delivery'),
            ])
            .executeTakeFirst()),
        ])
      const currentHash = input.currentSourceHash?.toLowerCase() ?? null
      return {
        currentSourceHash: currentHash,
        requirements: {
          records: requirementRows.map((row) => ({
            requirementKey: row.requirement_key,
            state: row.state,
            freshnessStatus: row.freshness_status,
            readinessStatus: row.readiness_status,
            policyStatus: row.policy_status,
            retryStatus: row.retry_status,
            failureRetryable: row.failure_retryable,
            sourceHash: row.source_hash.toLowerCase(),
            sourceVersion: row.source_version,
          })),
          totalCount: Number(requirementRows[0]?.total_count ?? 0),
        },
        candidateStatusCounts: candidateRows,
        heads: {
          activeWithoutCurrentUnit: Number(headRow?.active_without_current_unit ?? 0),
        },
        // A failed consumer has not acknowledged the event, even when automatic retries ended.
        pendingOutboxEvents: Number(jobRow!.pending_delivery),
        retrievalIndex: indexRow
          ? {
              status: indexRow.status,
              sourceHashMatches:
                currentHash !== null && indexRow.source_hash.toLowerCase() === currentHash,
            }
          : null,
        retryableJobCount: Number(jobRow?.count ?? 0),
      }
    },
  })
}
