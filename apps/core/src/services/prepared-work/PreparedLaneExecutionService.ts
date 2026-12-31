import { providerCredentialNames } from '../../ai-runtime/capabilities/providerCapabilities'
import { MEMORY_WRITE_REJUDGMENT_VERSION } from './PreparedWorkLedgerService'
import { chatMemoryPassReady } from '../../db/repositories/chatQueuedMemory'
import { CHAT_MEMORY_APPLY_VERSION, chatMemoryApplySourceAfterCutoff, type ChatMemoryApplyLease } from './PreparedChatMemoryApply'
import { preparedAtomicRelinkMergeAfterCutoff } from '../atomic-units/AtomicUnitRelinkService'
import { preparedContactOverviewAfterCutoff } from './PreparedContactOverviewRefresh'
import { chatMemoryPassSourceAfterCutoff } from '../chat/memory-pass/ChatMemoryPassSource'
import {
  ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION, preparedExplicitCorrection,
} from './PreparedAtomicUnitCorrectionRepresentation'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { Kysely, sql } from 'kysely'
import type { Database } from '../../config/database'
import { readPreparedSourceFamilyQueue } from '../../db/repositories/objectRef'
import { getPreparationRuntimeAdapter } from './PreparationLaneRegistry'
import {
  preparedSourceArrivedAfter,
  preparedMailKnowledgeWork,
  preparedMailKnowledgeRetryAllowed,
  preparedMailVerdictAllowsWork,
  preparedMailKnowledgeCurrentSettings,
  preparedTrackedWorkEligibility,
  preparedSourceFamilyQueue,
  preparedWorkEffectiveRank,
  preparedPolicyCheckpointAfterCutoff,
} from './PreparedWorkAdmissionService'
import {
  PreparedEmailSignalPipelineService,
  type PreparedEmailSignalExecutionResult,
} from './PreparedEmailSignalPipelineService'
import {
  PreparedEmailSignalRefreshService,
  type PreparedEmailSignalRefreshExecutionResult,
} from './PreparedEmailSignalRefreshService'
import {
  PreparedRetrievalPipelineService,
  type PreparedRetrievalPipelineExecutionResult,
} from './PreparedRetrievalPipelineService'
import {
  PreparedAtomicUnitShadowPipelineService,
  type PreparedAtomicUnitShadowPipelineExecutionResult,
} from './PreparedAtomicUnitShadowPipelineService'
import {
  PreparedAtomicUnitChatMaterializationPipelineService,
  type PreparedAtomicUnitChatMaterializationExecutionResult,
} from './PreparedAtomicUnitChatMaterializationPipelineService'
import type {
  PreparedAtomicUnitEmailMaterializationExecutionResult,
  PreparedAtomicUnitEmailMaterializationLease,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'
import {
  PreparedSemanticSourcePolicyLifecycleService,
  type PreparedSemanticSourcePolicyLifecycleResult,
} from './PreparedSemanticSourcePolicyLifecycleService'
import {
  ChatMemoryPassExecutor,
  type ChatMemoryPassExecutionResult,
} from '../chat/memory-pass/ChatMemoryPassExecutor'

/**
 * The untracked lane whose arrival time is the request, not its subject (see `discoverRunnable`).
 * Spelled here rather than imported: `semantic-memory` is a reviewed import boundary and
 * prepared-work is not one of its consumers; `PreparationLaneRegistry` owns the id.
 */
const REQUEST_ARRIVAL_LANE = 'prepared.object_wiki' as const

export type PreparedLaneExecutionResult =
  | PreparedEmailSignalExecutionResult
  | PreparedEmailSignalRefreshExecutionResult
  | PreparedRetrievalPipelineExecutionResult
  | PreparedAtomicUnitShadowPipelineExecutionResult
  | PreparedAtomicUnitChatMaterializationExecutionResult
  | (PreparedAtomicUnitEmailMaterializationExecutionResult & {
      readonly nextPreparedJobId: null
    })
  | PreparedSemanticSourcePolicyLifecycleResult
  | ChatMemoryPassExecutionResult
  | ObjectWikiRegenerationRunResult

export interface PreparedAtomicUnitEmailMaterializationPipelinePort {
  executeClaimed(
    input: PreparedAtomicUnitEmailMaterializationLease
  ): Promise<PreparedAtomicUnitEmailMaterializationExecutionResult>
}

/**
 * The object wiki regeneration result, declared here rather than imported.
 *
 * `semantic-memory` is a reviewed import boundary (`SemanticMemoryF0Architecture.test.ts`) and
 * prepared-work is not one of its reviewed consumers. A type-only import would still be a crossing,
 * and this dispatcher does not need the runner -- it needs the shape a lane handler returns. The
 * runner satisfies it structurally; `createObjectWikiRegenerationRunner` in the Atomic Unit
 * composition root is the one module that actually reaches across.
 */
export interface ObjectWikiRegenerationRunResult {
  readonly preparedJobId: string
  readonly lane: string
  readonly completed: boolean
  readonly nextPreparedJobId: null
  readonly metrics: Record<string, unknown>
}

export interface ObjectWikiRegenerationPort {
  executeClaimed(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
  }): Promise<ObjectWikiRegenerationRunResult>
}

export interface PreparedLaneExecutionDependencies {
  /** Wissen supplies the journal-only executor after X5; absence fails closed. */
  readonly chatMemoryApply?: {
    executeClaimed(input: ChatMemoryApplyLease): Promise<{
      preparedJobId: string; lane: 'prepared.atomic_unit'; completed: boolean
      nextPreparedJobId: null; metrics: Record<string, unknown>
    }>
  }
  readonly emailAtomicUnitMaterialization?: PreparedAtomicUnitEmailMaterializationPipelinePort
  /**
   * Injected rather than constructed here for the same reason as the sibling above: the runner owns
   * a provider-backed generator, and this service must stay constructible in a test that has
   * neither a database nor a model.
   */
  readonly objectWikiRegeneration?: ObjectWikiRegenerationPort
}

export class PreparedLaneExecutionService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly dependencies: PreparedLaneExecutionDependencies = {}
  ) {}

  /**
   * List prepared jobs the `prepared.advance` heartbeat lane may claim.
   *
   * `lanes` restricts `prepared_job.lane` **in SQL**. That placement is the point: both queries sort
   * by `priority_class, created_at` and cut at a fixed limit, so a lane filter applied in TypeScript
   * after the fetch cannot see past the window. Measured 2026-08-28 on the owner tenant, the whole
   * 300-row tracked window was `prepared.object_enrich` (a lane this heartbeat lane never executes)
   * and every row was discarded after the fetch, leaving the tracked path permanently empty while
   * `prepared.atomic_unit` rows waited behind it. Omitting `lanes` keeps the previous behaviour.
   */
  async discoverRunnable(input: {
    tenantIds?: string[] | null
    limit: number
    now?: Date
    lanes?: readonly string[] | null
    /** Demo's source arrival boundary. Omitted in App/Dev to preserve their existing scope. */
    sourceCutoffAt?: Date
  }): Promise<Array<{ id: string; tenantId: string; objectRefId: string | null; lane: string }>> {
    if (input.tenantIds?.length === 0) return []
    if (input.lanes?.length === 0) return []
    const now = input.now ?? new Date()
    // Native source lanes retain their shared configured-priority/family order. Other
    // lanes must expose admission's aged head before LIMIT, including retries whose
    // run_after is later than younger pending work in the same configured priority.
    const discoveryPriority = sql<string>`CASE
      WHEN job.lane IN ('prepared.chunk', 'prepared.embedding') THEN job.priority_class
      ELSE 'p' || (${preparedWorkEffectiveRank(now, 'job')})::text
    END`
    const familyLanes = (['prepared.chunk', 'prepared.embedding'] as const).filter(
      (lane) => !input.lanes || input.lanes.includes(lane)
    )
    const rows = await readPreparedSourceFamilyQueue(this.db, {
      tenantIds: input.tenantIds,
      lanes: input.lanes,
      now,
      limit: Math.max(1, Math.min(input.limit * 3, 300)),
      sourceFamilyQueue: familyLanes.length
        ? preparedSourceFamilyQueue({
            eligibleSource: 'discovery_eligible',
            lanes: familyLanes,
            tenantIds: input.tenantIds,
            now,
            sourceCutoffAt: input.sourceCutoffAt,
          })
        : null,
      discoveryPriority,
      eligibility: preparedTrackedWorkEligibility({
        jobAlias: 'job', requirementAlias: 'requirement', refAlias: 'object_ref',
        sourceCutoffAt: input.sourceCutoffAt, tenantIds: input.tenantIds, lanes: input.lanes,
      }),
    })
    const untrackedLimit = Math.max(1, Math.min(input.limit, 100))
    // A parked chat pass cannot resume until every bound representation settles.
    // Give just those jobs the same dispatch rank as foreground indexing, including
    // jobs already queued before the pass attached. Keep their original FIFO ties.
    const rank = preparedWorkEffectiveRank(now)
    const untrackedRank = input.lanes && !input.lanes.includes('prepared.embedding') ? rank : sql<number>`
      CASE WHEN prepared_job.lane = 'prepared.embedding' AND (prepared_job.tenant_id, prepared_job.id) IN (
        SELECT pass.tenant_id, jsonb_array_elements_text(pass.metrics_json #> '{neighbor_wait,jobs}')::uuid
        FROM prepared_job AS pass
        WHERE pass.requirement_id IS NULL AND pass.lane = 'prepared.atomic_unit'
          AND pass.job_version = 'chat_memory_pass' AND pass.status = 'pending'
          ${input.tenantIds?.length ? sql`AND pass.tenant_id IN (${sql.join(input.tenantIds)})` : sql``}
      ) THEN 0 ELSE ${rank} END`
    const untrackedBase = () => {
      let base = this.db
        .selectFrom('prepared_job')
        .select([
          'prepared_job.id',
          'prepared_job.tenant_id',
          'prepared_job.object_ref_id',
          'prepared_job.lane',
          'prepared_job.job_version',
          'prepared_job.priority_class',
          'prepared_job.run_after',
          'prepared_job.created_at',
        ])
        .select(untrackedRank.as('effective_rank'))
        // Give every untracked lane/variant a share before the SQL limit. A global p2
        // backlog otherwise hides p3 atomic representations before the merge can see them.
        .select(sql<number>`ROW_NUMBER() OVER (
          PARTITION BY prepared_job.lane, prepared_job.job_version
          ORDER BY ${untrackedRank}, prepared_job.run_after,
            prepared_job.created_at, prepared_job.id
        )`.as('untracked_round'))
        .where('prepared_job.requirement_id', 'is', null)
        .where('prepared_job.status', 'in', ['pending', 'retry_scheduled'])
        .where('prepared_job.run_after', '<=', now)
        // Keep unjudged writes queued without spending attempts while the optional key is absent.
        .where(sql<boolean>`(
          prepared_job.job_version <> ${MEMORY_WRITE_REJUDGMENT_VERSION} OR EXISTS (
            SELECT 1 FROM tenant_api_keys credential WHERE credential.tenant_id = prepared_job.tenant_id
              AND credential.is_active AND credential.auth_mode = 'api_key'
              AND credential.provider_name = ANY(${providerCredentialNames('typesafe')}::text[])
          ))`)
        // The existing dispatcher sees a parked pass only after all bound jobs have settled.
        .where(sql<boolean>`not exists (
          select 1 from jsonb_array_elements_text(prepared_job.metrics_json #> '{neighbor_wait,jobs}') dep(id)
          join prepared_job representation on representation.tenant_id = prepared_job.tenant_id
            and representation.id = dep.id::uuid
          where representation.status in ('pending','running','retry_scheduled'))`)
        .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM public.object_ref AS retry_ref
          WHERE retry_ref.tenant_id = prepared_job.tenant_id AND retry_ref.id = prepared_job.object_ref_id
            AND (NOT ${preparedMailKnowledgeRetryAllowed('prepared_job', 'retry_ref')}
              OR NOT ${preparedMailKnowledgeCurrentSettings('prepared_job', 'retry_ref')}
              OR NOT ${preparedMailVerdictAllowsWork('prepared_job', 'retry_ref')}))`)
        .orderBy('untracked_round', 'asc')
        .orderBy('effective_rank', 'asc')
        .orderBy('prepared_job.run_after', 'asc')
        .orderBy('prepared_job.created_at', 'asc')
        .orderBy('prepared_job.id', 'asc')
        .limit(untrackedLimit)
      if (input.tenantIds?.length) {
        base = base.where('prepared_job.tenant_id', 'in', input.tenantIds)
      }
      if (input.lanes?.length) base = base.where('prepared_job.lane', 'in', [...input.lanes])
      return base
    }
    const cutoff = input.sourceCutoffAt
    // A nullable/missing source reference cannot prove it belongs to the post-cutoff window.
    const refreshQuery = untrackedBase()
      // With a cutoff, memory passes have their own source-bound query below.
      // Other job families do not need to inspect chat steps.
      .$if(!cutoff, query => query.where(chatMemoryPassReady()))
      .leftJoin('object_ref as source_object_ref', (join) =>
        join
          .onRef('source_object_ref.tenant_id', '=', 'prepared_job.tenant_id')
          .onRef('source_object_ref.id', '=', 'prepared_job.object_ref_id')
      )
      .$if(Boolean(cutoff), (query) =>
        query.where(sql<boolean>`(${preparedSourceArrivedAfter(cutoff!, 'source_object_ref')}
          OR ${preparedMailKnowledgeWork('prepared_job', 'source_object_ref')})`)
          .where('prepared_job.job_version', '!=', ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION)
      )
    // The object-wiki lane is the one exception, and only in WHICH timestamp is the arrival: its
    // `object_ref` is the page SUBJECT (a contact, an initiative), not an ingested source, and
    // the thing that arrives is the reader's request -- the job row itself. Measured on Demo
    // 2026-10-08: every `prepared.object_wiki` job whose subject was created before the cutoff
    // (13 rows, oldest two days) sat at attempt 0 with no lease while the three whose subject
    // happened to be new completed within a minute, so a page a user opened today was never
    // written because the person on it was added in May. The subject must still exist; the
    // fence itself is unchanged for every other lane.
    //
    // A query of its own, not an `OR` on the one above. As an `OR` across both tables the
    // predicate left the planner nothing to drive from but a sequential scan of `prepared_job`:
    // measured on Demo 2026-10-08, the fenced query alone 0.12 s, the same query with the `OR`
    // 5.8 s warm and 20-117 s inside the worker, once per heartbeat tick. Alone, this half is an
    // index scan on the due index (0.9 s).
    const requestArrivalQuery =
      cutoff && (!input.lanes?.length || input.lanes.includes(REQUEST_ARRIVAL_LANE))
        ? untrackedBase()
            .innerJoin('object_ref as source_object_ref', (join) =>
              join
                .onRef('source_object_ref.tenant_id', '=', 'prepared_job.tenant_id')
                .onRef('source_object_ref.id', '=', 'prepared_job.object_ref_id')
            )
            .where('prepared_job.lane', '=', REQUEST_ARRIVAL_LANE)
            .where('prepared_job.created_at', '>', cutoff)
            .where('source_object_ref.deleted_at', 'is', null)
        : null
    // Keep the checkpoint alternative separate too: an OR across source and job relations would
    // reintroduce the measured slow discovery plan described above.
    const policyCheckpointQuery =
      cutoff && (!input.lanes?.length || input.lanes.includes('prepared.refresh'))
        ? untrackedBase()
            .where('prepared_job.lane', '=', 'prepared.refresh')
            .where(preparedPolicyCheckpointAfterCutoff(cutoff))
        : null
    // Keep cache-request arrival separate from historical source arrival, without a
    // cross-table OR on the source query. Each query uses the same class-round ordering.
    const contactOverviewQuery =
      cutoff && (!input.lanes?.length || input.lanes.includes('prepared.refresh'))
        ? untrackedBase()
            .where('prepared_job.lane', '=', 'prepared.refresh')
            .where('prepared_job.job_version', '=', 'contact-overview.v1')
            .where(preparedContactOverviewAfterCutoff(cutoff))
        : null
    const relinkMergeRows = cutoff && (!input.lanes?.length || input.lanes.includes('prepared.refresh'))
      ? await untrackedBase().where(preparedAtomicRelinkMergeAfterCutoff(cutoff)).execute() : []
    const fencedRows = await refreshQuery.execute()
    const requestArrivalRows = requestArrivalQuery ? await requestArrivalQuery.execute() : []
    const policyCheckpointRows = policyCheckpointQuery ? await policyCheckpointQuery.execute() : []
    const contactOverviewRows = contactOverviewQuery ? await contactOverviewQuery.execute() : []
    const memoryPassRows = cutoff && (!input.lanes?.length || input.lanes.includes('prepared.atomic_unit'))
      ? await untrackedBase().where('prepared_job.lane', '=', 'prepared.atomic_unit')
        .where('prepared_job.job_version', '=', 'chat_memory_pass')
        .where(chatMemoryPassSourceAfterCutoff(cutoff))
        .where(chatMemoryPassReady()).execute()
      : []
    const memoryApplyRows = cutoff && (!input.lanes?.length || input.lanes.includes('prepared.atomic_unit'))
      ? await untrackedBase().where('prepared_job.lane', '=', 'prepared.atomic_unit')
        .where('prepared_job.job_version', '=', CHAT_MEMORY_APPLY_VERSION)
        .where(chatMemoryApplySourceAfterCutoff(cutoff)).execute()
      : []
    const correctionRows: Awaited<ReturnType<typeof refreshQuery.execute>> = []
    if (cutoff && (!input.lanes?.length || input.lanes.includes('prepared.embedding'))) {
      const context = getDatabaseTenantContext()
      // Atomic-unit RLS requires the actual tenant GUC, including for platform workers.
      // Reuse the worker's existing tenant scope; this is never a new tenant enumeration.
      const tenants = input.tenantIds ?? (context?.tenantId ? [context.tenantId] : [])
      for (const tenantId of tenants) {
        if (context?.userId && context.tenantId !== tenantId)
          throw new Error('POLICY_TENANT_MISMATCH')
        if (context?.tenantId && context.tenantId !== tenantId)
          throw new Error('POLICY_TENANT_MISMATCH')
        const rows = await runWithDatabaseTenantContext({ ...context, tenantId }, () =>
          untrackedBase().where('prepared_job.tenant_id', '=', tenantId)
            .where('prepared_job.lane', '=', 'prepared.embedding')
            .where(preparedExplicitCorrection('prepared_job', cutoff)).execute())
        correctionRows.push(...rows)
      }
    }
    const refreshRows = mergeUntrackedRows(
      fencedRows,
      [...requestArrivalRows, ...policyCheckpointRows, ...contactOverviewRows, ...correctionRows, ...memoryPassRows, ...memoryApplyRows, ...relinkMergeRows],
      untrackedLimit
    )
    const tracked = rows
      .filter((row) => {
        const lane = row.lane as Parameters<typeof getPreparationRuntimeAdapter>[0]
        const requirementKey = row.requirement_key as Parameters<
          typeof getPreparationRuntimeAdapter
        >[1]
        return (
          Boolean(row.object_ref_id) &&
          getPreparationRuntimeAdapter(lane, requirementKey, row.lane_variant)?.heartbeatLaneId ===
            'prepared.advance'
        )
      })
      .map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        objectRefId: row.object_ref_id!,
        lane: row.lane,
      }))
    const untracked = refreshRows
      .filter(
        (row) =>
          getPreparationRuntimeAdapter(
            row.lane as Parameters<typeof getPreparationRuntimeAdapter>[0],
            undefined,
            row.job_version
          )?.heartbeatLaneId === 'prepared.advance'
      )
      .map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        objectRefId: row.object_ref_id,
        lane: row.lane,
      }))
    return mergeRunnableWindow(tracked, untracked, input.limit)
  }

  async executeClaimed(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
  }): Promise<PreparedLaneExecutionResult> {
    const row = await this.db
      .selectFrom('prepared_job as job')
      .leftJoin('prepared_object_requirement as requirement', (join) =>
        join
          .onRef('requirement.tenant_id', '=', 'job.tenant_id')
          .onRef('requirement.id', '=', 'job.requirement_id')
      )
      .select([
        'job.lane',
        'job.job_version',
        'requirement.requirement_key',
        'requirement.lane_variant',
      ])
      .where('job.tenant_id', '=', input.tenantId)
      .where('job.id', '=', input.preparedJobId)
      .executeTakeFirstOrThrow()
    const adapter = getPreparationRuntimeAdapter(
      row.lane as Parameters<typeof getPreparationRuntimeAdapter>[0],
      (row.requirement_key ?? undefined) as Parameters<typeof getPreparationRuntimeAdapter>[1],
      row.lane_variant ?? row.job_version
    )
    if (adapter?.heartbeatLaneId !== 'prepared.advance') {
      throw new Error(`UNSUPPORTED_PREPARED_ADVANCE_LANE:${row.lane}:${row.requirement_key}`)
    }
    if (adapter.discriminator === 'email_intelligence') {
      return new PreparedEmailSignalPipelineService(this.db).executeClaimed(input)
    }
    if (adapter.discriminator === 'atomic_unit_relink') {
      const { AtomicUnitRelinkService } = await import('../atomic-units/AtomicUnitRelinkService')
      return new AtomicUnitRelinkService(this.db).executeClaimed(input)
    }
    if (adapter.discriminator === 'contact_overview_refresh') {
      const { ContactOverviewProjectionService } =
        await import('../contacts/read/overview/ContactOverviewProjectionService')
      return new ContactOverviewProjectionService(this.db).executeClaimed(input)
    }
    if (adapter.discriminator === 'email_signal_refresh') {
      return new PreparedEmailSignalRefreshService(this.db).executeClaimed(input)
    }
    if (adapter.discriminator === 'atomic_unit_shadow') {
      return new PreparedAtomicUnitShadowPipelineService(this.db).executeClaimed(input)
    }
    if (adapter.discriminator === 'atomic_unit_materialization') {
      return new PreparedAtomicUnitChatMaterializationPipelineService(this.db).executeClaimed(input)
    }
    if (adapter.discriminator === 'email_atomic_unit_materialization') {
      if (!this.dependencies.emailAtomicUnitMaterialization) {
        throw new Error('EMAIL_ATOMIC_UNIT_MATERIALIZATION_PIPELINE_UNAVAILABLE')
      }
      const result = await this.dependencies.emailAtomicUnitMaterialization.executeClaimed(input)
      return { ...result, nextPreparedJobId: null }
    }
    if (adapter.discriminator === 'chat_memory_apply') {
      if (!this.dependencies.chatMemoryApply) throw new Error('CHAT_MEMORY_APPLY_EXECUTOR_UNAVAILABLE')
      const result = await this.dependencies.chatMemoryApply.executeClaimed(input)
      return { ...result, lane: 'prepared.atomic_unit', nextPreparedJobId: null }
    }
    if (adapter.discriminator === 'chat_memory_pass') {
      return new ChatMemoryPassExecutor(this.db).executeClaimed(input)
    }
    if (adapter.discriminator === 'memory_write_rejudgment') {
      const { MemoryWriteRejudgmentExecutor } = await import('../atomic-units/MemoryWriteRejudgment')
      return new MemoryWriteRejudgmentExecutor(this.db).executeClaimed(input)
    }
    if (adapter.discriminator === 'semantic_source_policy') {
      return new PreparedSemanticSourcePolicyLifecycleService(this.db).executeClaimed(input)
    }
    if (adapter.discriminator === 'object_wiki_regenerate') {
      if (!this.dependencies.objectWikiRegeneration) {
        throw new Error('OBJECT_WIKI_REGENERATION_RUNNER_UNAVAILABLE')
      }
      return this.dependencies.objectWikiRegeneration.executeClaimed(input)
    }
    return new PreparedRetrievalPipelineService(this.db).executeClaimed(input)
  }
}

/**
 * One discovery window shared between the two halves of the queue, instead of given to whichever
 * half is listed first.
 *
 * `[...tracked, ...untracked].slice(0, limit)` reads like a concatenation and behaves like a
 * priority: the tracked query fetches up to `limit * 3` rows, so whenever the tracked backlog is
 * at least `limit` rows deep the slice never reaches an untracked row at all. Measured 2026-09-06
 * on the owner tenant with the heartbeat's own `limit` of 6 (`batch_size + 1`): 112 tracked-
 * eligible rows across `prepared.atomic_unit` and `prepared.signal`, and the two
 * `prepared.object_wiki` jobs — a lane whose rows carry no `requirement_id` by construction, so
 * every one of them is untracked — sat `pending` at `attempt = 0` since the lane shipped. Not one
 * had ever been leased. The lane's `p2` priority class could not help: it orders rows WITHIN the
 * untracked query, and the concatenation discards that ordering entirely.
 *
 * Half the window (rounded down, at least one row) is reserved for untracked rows whenever any
 * exist. Tracked rows keep the rest and keep their order, so a cycle with nothing untracked due
 * still fills the whole batch exactly as before. The heartbeat's `limit` is `batch_size + 1` and
 * therefore at least 2, so neither half can be starved by the reservation itself.
 */
export function mergeRunnableWindow<T>(
  tracked: readonly T[],
  untracked: readonly T[],
  limit: number
): T[] {
  if (untracked.length === 0) return tracked.slice(0, limit)
  const reserved = Math.min(untracked.length, Math.max(1, Math.floor(limit / 2)))
  // The reserved rows go FIRST. `prepared.advance` asks for `batch_size + 1` rows only to learn
  // whether there is more, then keeps `slice(0, batch_size)` -- with the reserve at the tail, that
  // slice cut exactly the reserved untracked row whenever the tracked backlog filled the window.
  // Measured on Demo 2026-10-16: 194 due `prepared.atomic_unit` rows, batch 5, window 6 = 5 tracked
  // + 1 object-wiki job, and the object-wiki job (bcffdb6a, a user's page rebuild) sat at attempt
  // 0 for 30+ minutes while atomic units completed every tick.
  return [...untracked.slice(0, reserved), ...tracked.slice(0, Math.max(0, limit - reserved))]
}

interface UntrackedOrderKey {
  readonly id: string
  readonly lane: string
  readonly job_version: string | null
  readonly effective_rank: number
  readonly run_after: Date
  readonly created_at: Date
}

/**
 * Deduplicate overlapping cutoff paths and share the bounded window between lane/variant
 * classes. Priority and FIFO still order each class. A contact-overview p2 backlog must not
 * erase p3 representations here after the source-fenced query has made them visible.
 */
export function mergeUntrackedRows<T extends UntrackedOrderKey>(
  left: readonly T[],
  right: readonly T[],
  limit: number
): T[] {
  const byId = new Map<string, T>()
  for (const row of [...left, ...right]) if (!byId.has(row.id)) byId.set(row.id, row)
  const time = (value: Date) => new Date(value).getTime()
  const ordered = [...byId.values()]
    .sort(
      (a, b) =>
        a.effective_rank - b.effective_rank ||
        time(a.run_after) - time(b.run_after) ||
        time(a.created_at) - time(b.created_at) ||
        a.id.localeCompare(b.id)
    )
  const classCounts = new Map<string, number>()
  return ordered
    .map((row, index) => {
      const key = JSON.stringify([row.lane, row.job_version])
      const round = classCounts.get(key) ?? 0
      classCounts.set(key, round + 1)
      return { row, round, index }
    })
    .sort((a, b) => a.round - b.round || a.index - b.index)
    .slice(0, limit)
    .map(({ row }) => row)
}
