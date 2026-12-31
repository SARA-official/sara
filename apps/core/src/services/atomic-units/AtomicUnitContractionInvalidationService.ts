import { appendContractionOutbox } from '../../db/repositories/atomicUnitContraction'
import { readContractionSourcesPage } from '../../db/repositories/atomicUnitContraction'
import { createHash } from 'node:crypto'

import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { TENANT_WIDE_SEMANTIC_WORKSPACE_KEY } from './AtomicUnitSourceAdmissionCheckpointContract'
import type { AtomicUnitLifecycleService } from './AtomicUnitLifecycleService'
import { stableOperationId } from './AtomicUnitStore'

/** Written by the policy lifecycle owner when a contraction still needs durable invalidation. */
const DURABLE_AU_INVALIDATION_PENDING = 'durable_au_invalidation_pending' as const

/** Canonical object type per registered source family. */
const SOURCE_OBJECT_TYPE: Readonly<Record<string, string>> = Object.freeze({
  chat: 'chat_message',
  email_message: 'email_message',
  email_thread: 'email_thread',
  email_attachment: 'email_attachment',
})

/**
 * Every existing `readSourcePolicy` reports policy version 1, and the lifecycle revalidation fence
 * requires an exact match, so an event carrying anything else fences out before the evaluator runs.
 */
const SOURCE_POLICY_VERSION = 1

const MAX_SOURCES_PER_RUN = 200
const MAX_UNITS_PER_SOURCE_PASS = 200

export interface AtomicUnitContractionRunResult {
  checkpointsExamined: number
  checkpointsCleared: number
  sourcesExamined: number
  sourcesInvalidated: number
  unitsChanged: number
  hasMore: boolean
}

interface ParkedCheckpointRow {
  id: string
  tenant_id: string
  source_family: string
  admission_policy_hash: string
}

export interface CandidateSourceRow {
  id: string
  object_id: string
  source_version: string
  source_hash: string
}

/** Answers whether a source is still admitted under the tenant's current rules. */
export type SemanticSourceAdmissionProbe = (input: {
  tenantId: string
  objectRefId: string
}) => Promise<boolean>

/**
 * Turns a policy contraction into durable Atomic Unit reassessment.
 *
 * This is the consumer of `durable_au_invalidation_pending`, the gap code the Prepared Work policy
 * owner writes when it has invalidated prepared generations and the remaining work is durable
 * semantic reassessment. It is the executor the discovery side never needed: backfill only had to
 * widen a window for a loop that already ran, whereas nothing drives `invalidateSource`.
 *
 * It emits events only for sources that genuinely became ineligible. Firing for a still-admitted
 * source would drop it from the recomputed lineage and downgrade support for knowledge that never
 * lost its backing, so admission is probed per source rather than inferred from the checkpoint's
 * policy-hash stamp.
 *
 * Recovery is idempotent replay rather than a durable cursor. Every event id is derived from
 * `(checkpoint, policy hash, source)` and each unit's assessment from `(event, unit)`, so a run
 * interrupted midway re-processes from the start and skips everything already committed. The gap
 * code is cleared only when a full pass completes with nothing left, so a crash can never report
 * completion it did not reach.
 */
export class AtomicUnitContractionInvalidationService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly lifecycle: AtomicUnitLifecycleService,
    private readonly isAdmitted: SemanticSourceAdmissionProbe
  ) {}

  async runPending(input: {
    tenantIds: string[] | null
    limit?: number
    now?: Date
  }): Promise<AtomicUnitContractionRunResult> {
    const result: AtomicUnitContractionRunResult = {
      checkpointsExamined: 0,
      checkpointsCleared: 0,
      sourcesExamined: 0,
      sourcesInvalidated: 0,
      unitsChanged: 0,
      hasMore: false,
    }
    if (input.tenantIds?.length === 0) return result

    const now = input.now ?? new Date()
    const sourceBudget = Math.max(
      1,
      Math.min(input.limit ?? MAX_SOURCES_PER_RUN, MAX_SOURCES_PER_RUN)
    )
    const checkpoints = await this.readParkedCheckpoints(input.tenantIds)

    let remaining = sourceBudget
    for (const checkpoint of checkpoints) {
      result.checkpointsExamined += 1
      if (remaining < 1) {
        result.hasMore = true
        break
      }
      const objectType = SOURCE_OBJECT_TYPE[checkpoint.source_family]
      // A family with no canonical object type cannot be reassessed. Leaving the gap visible is
      // truthful; clearing it would claim work that never happened.
      if (!objectType) continue

      const sources = await this.readCandidateSources(checkpoint.tenant_id, objectType)
      let completed = true
      for (const source of sources) {
        if (remaining < 1) {
          completed = false
          result.hasMore = true
          break
        }
        result.sourcesExamined += 1
        remaining -= 1
        if (await this.isAdmitted({ tenantId: checkpoint.tenant_id, objectRefId: source.id })) {
          continue
        }
        const changed = await this.invalidateSource(checkpoint, source, now)
        if (changed > 0) {
          result.sourcesInvalidated += 1
          result.unitsChanged += changed
        }
      }

      if (completed) {
        await this.publishOutboxEvent(checkpoint, sources, now)
        if (await this.clearGapCode(checkpoint)) result.checkpointsCleared += 1
      }
    }
    return result
  }

  private async readParkedCheckpoints(
    tenantIds: string[] | null
  ): Promise<readonly ParkedCheckpointRow[]> {
    let query = this.db
      .selectFrom('semantic_source_admission_checkpoint')
      .select(['id', 'tenant_id', 'source_family', 'admission_policy_hash'])
      .where('scope_kind', '=', 'tenant')
      .where('workspace_key', '=', TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
      .where('owner_user_id', 'is', null)
      .where('control_state', '=', 'active')
      .where('coverage_state', '=', 'partial')
      .where(sql<boolean>`${DURABLE_AU_INVALIDATION_PENDING} = ANY(gap_codes)`)
      .orderBy('updated_at', 'asc')
      .orderBy('id', 'asc')
      .limit(25)
    if (tenantIds !== null) query = query.where('tenant_id', 'in', [...new Set(tenantIds)])
    return query.execute()
  }

  /**
   * Sources of this family that actually carry durable lineage. A source with no Atomic Units has
   * nothing to reassess, so paging the tenant's whole corpus would be pure waste.
   */
  private async readCandidateSources(
    tenantId: string,
    objectType: string
  ): Promise<readonly CandidateSourceRow[]> {
    const result = await collectRepositoryPages(after => readContractionSourcesPage(this.db, tenantId, objectType, MAX_SOURCES_PER_RUN + 1, after))
    return result.rows
  }

  private async invalidateSource(
    checkpoint: ParkedCheckpointRow,
    source: CandidateSourceRow,
    now: Date
  ): Promise<number> {
    const operationId = stableOperationId('atomic-unit-contraction-invalidation-v1', {
      checkpointId: checkpoint.id,
      policyHash: checkpoint.admission_policy_hash,
      sourceObjectRefId: source.id,
    })
    const objectType = SOURCE_OBJECT_TYPE[checkpoint.source_family]
    let afterUnitId: string | undefined
    let changed = 0
    for (;;) {
      const batch = await this.lifecycle.invalidateSource(
        {
          operationId,
          tenantId: checkpoint.tenant_id,
          workspaceKey: TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
          source: {
            objectRefId: source.id,
            objectType: objectType as never,
            objectId: source.object_id,
          },
          sourceVersion: source.source_version,
          sourceHash: source.source_hash.toLowerCase(),
          policyVersion: SOURCE_POLICY_VERSION,
          type: 'admission_policy_contracted',
          occurredAt: now,
        },
        { afterUnitId, limit: MAX_UNITS_PER_SOURCE_PASS }
      )
      changed += batch.changed
      if (!batch.hasMore || !batch.lastUnitId) break
      afterUnitId = batch.lastUnitId
    }
    return changed
  }

  /** AU0 §10 step 2: one durable event per completed source-lifecycle operation. */
  private async publishOutboxEvent(
    checkpoint: ParkedCheckpointRow,
    sources: readonly CandidateSourceRow[],
    now: Date
  ): Promise<void> {
    const operationId = stableOperationId('atomic-unit-contraction-outbox-v1', {
      checkpointId: checkpoint.id,
      policyHash: checkpoint.admission_policy_hash,
    })
    const sourceIds = sources.slice(0, 4096).map((source) => source.id)
    const eventHash = createHash('sha256')
      .update(JSON.stringify({ operationId, sourceIds }))
      .digest()
    await appendContractionOutbox(this.db, checkpoint.tenant_id, TENANT_WIDE_SEMANTIC_WORKSPACE_KEY, operationId, sourceIds, eventHash, now)
  }

  /**
   * Drop the gap code under a fence re-asserting everything the read relied on. `coverage_state`
   * returns to `current` only when no other gap remains, so this can never claim completeness the
   * contraction did not deliver.
   *
   * It also requires a `last_successful_discovery_at`. `markAwaitingAdapter` parks this gap without
   * setting one, so a policy contracted before discovery ever succeeded reaches here with no
   * discovery on record; `semantic_source_admission_checkpoint_current_check` forbids calling that
   * `current`, and it is the right answer either way — closing the invalidation gap says the
   * durable knowledge was reassessed, not that the source set was ever enumerated. Such a
   * checkpoint ends gapless but still `partial`, which the gap constraint permits.
   */
  private async clearGapCode(checkpoint: ParkedCheckpointRow): Promise<boolean> {
    const remaining = sql<string[]>`ARRAY(
      SELECT code
      FROM unnest(gap_codes) AS gap(code)
      WHERE code <> ${DURABLE_AU_INVALIDATION_PENDING}
      ORDER BY code
    )`
    const result = await this.db
      .updateTable('semantic_source_admission_checkpoint')
      .set({
        gap_codes: remaining,
        gap_count: sql<string>`CASE WHEN cardinality(${remaining}) = 0 THEN 0 ELSE gap_count END`,
        coverage_state: sql`CASE
          WHEN cardinality(${remaining}) > 0 THEN 'partial'
          WHEN last_successful_discovery_at IS NULL THEN 'partial'
          ELSE 'current'
        END`,
      })
      .where('id', '=', checkpoint.id)
      .where('tenant_id', '=', checkpoint.tenant_id)
      .where('control_state', '=', 'active')
      .where('coverage_state', '=', 'partial')
      .where(sql<boolean>`${DURABLE_AU_INVALIDATION_PENDING} = ANY(gap_codes)`)
      .executeTakeFirst()
    return (result.numUpdatedRows ?? 0n) === 1n
  }
}

async function collectRepositoryPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>) {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return { rows }
}
