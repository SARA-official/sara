import { env } from '../../config/env'
import { retireObsoletePreparedWork } from '../preparedWorkRetirement'
import { heartbeatJobOptions } from '../jobOptions'
import { resolvePreparedAdvanceQueuePlan } from '../../queues/runtimeQueueNames'
import { sql } from 'kysely'
import { parsePreparedAdvanceWorkLanes } from '../config'
import {
  readPreparedWorkTenantRolloutGate,
  resolveHeartbeatTenantGateForRuntime,
  readSemanticSourceBackfillRolloutGate,
} from '../rollout'
import {
  getCapturedRuntimeEnvironmentIfPresent,
  getCapturedRootManagedRuntimeIdentity,
  type RuntimeEnvironment,
} from '../../config/runtimeEnvironment'
import { resolveBackgroundProcessingCutoff } from '../../workers/processingCutoff'
import { PreparedLaneExecutionService } from '../../services/prepared-work/PreparedLaneExecutionService'
import { PreparedWorkLedgerService } from '../../services/prepared-work/PreparedWorkLedgerService'
import { LEASE_STARVATION_RECOVERY_TENANT_ID } from '../../services/prepared-work/PreparedLeaseStarvationRecovery'
import {
  PREPARATION_LANE_REGISTRY_HASH,
  resolvePreparationLane,
} from '../../services/prepared-work/PreparationLaneRegistry'
import { AtomicUnitSourceBackfillService } from '../../services/atomic-units/AtomicUnitSourceBackfillService'
import { AtomicUnitSourceDiscoveryRecoveryService } from '../../services/atomic-units/AtomicUnitSourceDiscoveryRecoveryService'
import {
  AtomicUnitSourceDiscoveryService,
  createDefaultAtomicUnitSourceDiscoveryAdapters,
} from '../../services/atomic-units/AtomicUnitSourceDiscoveryService'
import type { AtomicUnitSourceDiscoveryAdapter } from '../../services/atomic-units/AtomicUnitSourceDiscoveryAdapter'
import { createEmailSemanticSourceProductionAdapters } from '../../services/atomic-units/EmailSemanticSourceProductionFactory'
import { PreparedSemanticSourcePolicySchedule } from '../../services/prepared-work/PreparedSemanticSourcePolicySchedule'
import { KyselyObjectWikiRegenerationQueue } from '../../services/atomic-units/KyselyObjectWikiRegenerationQueue'
import { OBJECT_WIKI_SOURCE_ADMISSION_CONTRACT_REVISION } from '../../services/semantic-memory/wiki/ObjectWikiProjectionContracts'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import {
  PreparedObjectMetadataService,
  PREPARED_METADATA_POLICY_RECOVERY_BATCH_SIZE,
} from '../../services/prepared-metadata/PreparedObjectMetadataService'
import type { PreparedAdvanceWorkLane } from '../types'
import type {
  LaneClaimResult,
  LaneDiscoveryResult,
  LaneDispatchResult,
  LaneItem,
  LaneModule,
  LaneModuleOptions,
  PreparedAdvanceItem,
} from './types'

/**
 * Build once, on first use.
 *
 * The adapter set has to be shared by discovery and both claim paths — that they were composed
 * separately is the defect this replaces — but a lane whose services are all injected must not
 * construct production adapters at all, so it stays lazy.
 */
function memoize<T>(factory: () => T): () => T {
  let value: T
  let built = false
  return () => {
    if (!built) {
      value = factory()
      built = true
    }
    return value
  }
}

export class PreparedAdvanceLane implements LaneModule {
  readonly lane = 'prepared.advance' as const

  private readonly retirementScanCursors = new Map<string, string>()

  // The task fence serializes dispatches. Keep maintenance reachable once per real tick even
  // when its scheduled dispatch was coalesced with a refill, without repeating it per completion.
  private completedMaintenance: { tickNumber: number; hasMore: boolean } | undefined

  // The existing BullMQ task deduplication permits only one pending/active prepared.advance
  // dispatcher across workers. Keep its queue snapshot and un-dispatched reservations together:
  // all successful claims in this options object consume the same physical-input budget.
  private readonly claimCapacity = new WeakMap<
    LaneModuleOptions,
    Map<string, Promise<{ remaining: number; queueName: string }>>
  >()

  private readonly lastClaimedLane = new Map<string, PreparedAdvanceWorkLane>()
  private readonly lastClaimedTenant = new Map<string, string>()
  private lastMaintenanceTenant: string | undefined

  private executorInput(item: PreparedAdvanceItem, options: LaneModuleOptions) {
    const runtime = this.dependencies.runtimeEnvironment ?? getCapturedRuntimeEnvironmentIfPresent()
    if (!runtime) throw new Error('Prepared advance executor capacity requires a runtime identity.')
    const plan = resolvePreparedAdvanceQueuePlan(
      runtime,
      Number(process.env.HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY ?? 1)
    )
    const wiki = plan.isolated && item.prepared_lane === 'prepared.object_wiki'
    const input = plan.inputs.find((candidate) =>
      wiki ? candidate.kind === 'wiki' : candidate.kind !== 'wiki'
    )!
    const queue = wiki ? options.prepared_advance_wiki_queue : options.queue
    if (!queue) throw new Error('Prepared advance Wiki executor queue is missing.')
    return { input, queue }
  }

  private rotateClaimLanes(items: PreparedAdvanceItem[], options: LaneModuleOptions) {
    const groups = new Map<string, PreparedAdvanceItem[]>()
    for (const item of items) {
      const key = this.executorInput(item, options).input.queueName
      const rows = groups.get(key) ?? []
      rows.push(item)
      groups.set(key, rows)
    }
    for (const [key, rows] of groups) {
      const last = this.lastClaimedLane.get(key)
      const lanes = [...new Set(rows.map((row) => row.prepared_lane))]
      const index = last ? lanes.indexOf(last) : -1
      const order = index < 0 ? lanes : [...lanes.slice(index + 1), ...lanes.slice(0, index + 1)]
      const lanePositions = new Map<PreparedAdvanceWorkLane, number>()
      const laneRows = rows.map((row) => {
        const position = lanePositions.get(row.prepared_lane) ?? 0
        lanePositions.set(row.prepared_lane, position + 1)
        return { row, position }
      }).sort((a, b) => a.position - b.position ||
        order.indexOf(a.row.prepared_lane) - order.indexOf(b.row.prepared_lane))
        .map(({ row }) => row)
      // SQL limits apply per admitted tenant below. Rotate each physical input after a
      // successful claim, retaining lane FIFO within each tenant and Owner-first startup.
      const runtime = this.dependencies.runtimeEnvironment ?? getCapturedRuntimeEnvironmentIfPresent()
      const tenants = runtime === 'demo' ? [...new Set(rows.map((row) => row.tenant_id))] : []
      if (tenants.length < 2) {
        groups.set(key, laneRows)
        continue
      }
      const lastTenant = this.lastClaimedTenant.get(key)
      const tenantIndex = lastTenant ? tenants.indexOf(lastTenant) : -1
      const tenantOrder = tenantIndex < 0 ? tenants : [
        ...tenants.slice(tenantIndex + 1), ...tenants.slice(0, tenantIndex + 1),
      ]
      const tenantPositions = new Map<string, number>()
      groups.set(key, laneRows.map((row) => {
        const position = tenantPositions.get(row.tenant_id) ?? 0
        tenantPositions.set(row.tenant_id, position + 1)
        return { row, position }
      }).sort((a, b) => a.position - b.position ||
        tenantOrder.indexOf(a.row.tenant_id) - tenantOrder.indexOf(b.row.tenant_id))
        .map(({ row }) => row))
    }
    // Retain physical-input interleaving and FIFO within each work lane. At capacity one,
    // the first ordinary slot must rotate instead of always returning to contact refreshes.
    const offsets = new Map<string, number>()
    return items.map((item) => {
      const key = this.executorInput(item, options).input.queueName
      const index = offsets.get(key) ?? 0
      offsets.set(key, index + 1)
      return groups.get(key)![index]!
    })
  }

  private async executorCapacity(item: PreparedAdvanceItem, options: LaneModuleOptions) {
    const { input, queue } = this.executorInput(item, options)
    let budgets = this.claimCapacity.get(options)
    if (!budgets) {
      budgets = new Map()
      this.claimCapacity.set(options, budgets)
    }
    let budget = budgets.get(input.queueName)
    if (!budget) {
      budget = (async () => {
        if (await queue.isPaused()) return { remaining: 0, queueName: input.queueName }
        const counts = await queue.getJobCounts('active', 'wait', 'prioritized')
        const occupied = ['active', 'wait', 'prioritized'].reduce((total, state) => {
          const count = counts[state] ?? 0
          if (!Number.isSafeInteger(count) || count < 0)
            throw new Error('Prepared advance executor queue returned invalid occupancy.')
          return total + count
        }, 0)
        // A measured queued chunk waited 192s behind a long executor and lost its 120s lease.
        // Reserve only actual executor slots; completions wake this dispatcher again.
        // Delayed jobs are not ready executor work: counting future/deferred jobs here would
        // permanently block this input. BullMQ counts them once promoted to wait/prioritized.
        return { remaining: Math.max(0, input.concurrency - occupied), queueName: input.queueName }
      })()
      budgets.set(input.queueName, budget)
    }
    return await budget
  }

  constructor(
    private readonly dependencies: {
      ledger?: Pick<PreparedWorkLedgerService, 'recoverExpired'> &
        Partial<Pick<PreparedWorkLedgerService, 'recoverLeaseStarvedCohort' | 'retireObsolete' | 'listRetirementTenantIds' | 'repairMissingSkipReasons' | 'retireObsoleteSources'>>
      execution?: Pick<PreparedLaneExecutionService, 'discoverRunnable'>
      sourceDiscovery?: Pick<
        AtomicUnitSourceDiscoveryService,
        'recoverRegistered' | 'recoverFamily'
      >
      sourceBackfill?: Pick<AtomicUnitSourceBackfillService, 'claimPending'>
      sourcePolicyReprocess?: Pick<PreparedObjectMetadataService, 'recoverPolicyInvalidatedJobs'>
      sourceRecovery?: Pick<AtomicUnitSourceDiscoveryRecoveryService, 'claimStuck'>
      sourcePolicySchedule?: Pick<PreparedSemanticSourcePolicySchedule, 'recoverOutstanding'>
      wikiRefresh?: Pick<KyselyObjectWikiRegenerationQueue, 'enqueueInvalidated'>
      /** Test seam; production uses the immutable root-managed process identity. */
      runtimeEnvironment?: RuntimeEnvironment
    } = {}
  ) {}

  async discover(options: LaneModuleOptions): Promise<LaneDiscoveryResult> {
    const runtimeEnvironment =
      this.dependencies.runtimeEnvironment ?? getCapturedRuntimeEnvironmentIfPresent()
    const sourceCutoffAt = getPreparedAdvanceSourceCutoff({
      runtimeEnvironment,
      cutoff: process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
    })
    const sourceCutoff = sourceCutoffAt ? { sourceCutoffAt } : {}
    let scope = getPreparedAdvanceTenantScope(
      {
        HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST:
          process.env.HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST,
        HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS:
          process.env.HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS,
      },
      runtimeEnvironment
    )
    if (scope?.length === 0) {
      const retirement = await retireObsoletePreparedWork({
        ledger: this.dependencies.ledger ?? new PreparedWorkLedgerService(options.db),
        tenantIds: scope, limit: Math.max(1, options.batch_size),
        maxAgeDays: env.PREPARED_WORK_MAX_AGE_DAYS, scanCursors: this.retirementScanCursors, ...sourceCutoff,
      })
      return { items: [], has_more: retirement.hasMore }
    }
    // Reconcile stored settings into the existing append-only admission rules before discovery.
    // The regular worker scope remains authoritative; no tenant is added here.
    if (!this.dependencies.sourceDiscovery) {
      const { semanticMemorySettingsService } = await import('../../settings/semantic-memory/SemanticMemorySettingsService')
      const configured = scope ?? (await options.db.selectFrom('tenant_settings').select('tenant_id')
        .where('key', '=', 'semantic_memory.sources.v1').orderBy('tenant_id', 'asc').execute())
        .map(row => row.tenant_id)
      for (const tenantId of configured) await semanticMemorySettingsService.syncTenant(tenantId)
    }
    // Keep Owner-first candidate order independent of the maintenance turn cursor.
    const discoveryScope = scope
    const workLanes = resolvePreparedAdvanceWorkLanes(options)
    const allowedWorkLanes = new Set<string>(workLanes)
    const attributedTick = options.prepared_advance_dispatch?.tick_number
    const tickNumber = typeof attributedTick === 'number' &&
      Number.isSafeInteger(attributedTick) && attributedTick > 0 ? attributedTick : undefined
    const maintenanceCompleted = tickNumber !== undefined && this.completedMaintenance !== undefined &&
      this.completedMaintenance.tickNumber >= tickNumber
    // Maintenance also has a shared batch budget. Rotate its starting tenant on real
    // ticks, so a continuously dirty Owner cannot hide another explicitly admitted tenant.
    if (runtimeEnvironment === 'demo' && scope && scope.length > 1 && !maintenanceCompleted) {
      const last = this.lastMaintenanceTenant ? scope.indexOf(this.lastMaintenanceTenant) : -1
      if (last >= 0) scope = [...scope.slice(last + 1), ...scope.slice(0, last + 1)]
      this.lastMaintenanceTenant = scope[0]
    }
    // A refill of a new real tick carries maintenance debt even if that tick's scheduled
    // dispatcher was deduplicated. Missing attribution keeps the original full discovery path.
    let maintenanceHasMore = maintenanceCompleted ? this.completedMaintenance!.hasMore : false
    if (!maintenanceCompleted) {
      // One adapter set, composed once and handed to every service that reasons about families.
      // Discovery used to compose its own while backfill silently fell back to the default set, so
      // the three email families were scanned but invisible to every claim path.
      const adapters = memoize(() => [
        ...createDefaultAtomicUnitSourceDiscoveryAdapters(options.db),
        ...createEmailSemanticSourceProductionAdapters(options.db),
      ])
      const sourceDiscovery =
        this.dependencies.sourceDiscovery ??
        new AtomicUnitSourceDiscoveryService(options.db, { adapters: adapters() })
      // A rolling scan can clear source_discovery_pending without repairing metadata requirements.
      // Recover the narrowly authorized Demo cohort before that checkpoint transition.
      let backfillHasMore = sourceCutoffAt
        ? await this.drainSemanticSourceBackfill(
            scope,
            options,
            sourceDiscovery,
            adapters,
            sourceCutoff
          )
        : false
      const recoveryHasMore =
        sourceCutoffAt && backfillHasMore
          ? true
          : await this.drainSemanticSourceRecovery(
              scope,
              options,
              sourceDiscovery,
              adapters,
              sourceCutoff
            )
      const recoveredSources =
        sourceCutoffAt && (backfillHasMore || recoveryHasMore)
          ? // Keep its pending checkpoint available until the bounded metadata re-walk drains.
            { hasMore: true }
          : await sourceDiscovery.recoverRegistered({
              tenantIds: scope,
              chatBackfillTenantIds: intersectTenantScope(scope, getSemanticSourceBackfillTenantScope()),
              limit: Math.max(1, options.batch_size),
              ...sourceCutoff,
            })
      if (!sourceCutoffAt) {
        backfillHasMore = await this.drainSemanticSourceBackfill(
          scope,
          options,
          sourceDiscovery,
          adapters,
          sourceCutoff
        )
      }
      const sourcePolicySchedule =
        this.dependencies.sourcePolicySchedule ?? new PreparedSemanticSourcePolicySchedule(options.db)
      const recoveredPolicyJobs = await sourcePolicySchedule.recoverOutstanding({
        tenantIds: scope,
        limit: Math.max(1, options.batch_size),
        ...sourceCutoff,
      })
      const ledger = this.dependencies.ledger ?? new PreparedWorkLedgerService(options.db)
      const retirement = await retireObsoletePreparedWork({
        ledger, tenantIds: scope, limit: Math.max(1, options.batch_size),
        maxAgeDays: env.PREPARED_WORK_MAX_AGE_DAYS, scanCursors: this.retirementScanCursors, ...sourceCutoff,
      })
      if (runtimeEnvironment === 'demo' &&
        (scope === null || scope.includes(LEASE_STARVATION_RECOVERY_TENANT_ID)) &&
        ledger.recoverLeaseStarvedCohort) {
        const identity = getCapturedRootManagedRuntimeIdentity()
        if (identity.runtimeEnvironment === 'demo' && identity.processName === 'sara-core-worker-demo') {
          // This incident cohort is repaired once per job, inside the existing dispatcher loop.
          // The ledger proves every failed attempt and atomically persists the one-time marker.
          const recovery = await runWithDatabaseTenantContext({
            tenantId: LEASE_STARVATION_RECOVERY_TENANT_ID, userId: null,
            tenantRole: 'platform_worker', isPlatformAdmin: true,
          }, () => ledger.recoverLeaseStarvedCohort!({
            tenantId: LEASE_STARVATION_RECOVERY_TENANT_ID, queue: options.queue,
          }))
          if (recovery.recovered.length || recovery.denied.length)
            console.info('[prepared.advance] lease_starvation_recovery', recovery)
        }
      }
      const recoveryLimit = Math.max(1, options.batch_size)
      if (scope === null) {
        await ledger.recoverExpired({ limit: recoveryLimit, ...sourceCutoff })
      } else {
        let remaining = recoveryLimit
        for (const tenantId of scope) {
          if (remaining < 1) break
          const recovered = await ledger.recoverExpired({
            tenantId,
            limit: remaining,
            ...sourceCutoff,
          })
          remaining -= recovered.length
        }
      }

      const wikiRefresh = workLanes.includes('prepared.object_wiki')
        ? await this.discoverWikiRefresh(scope, options)
        : { scanned: 0, enqueued: 0 }
      const scheduledOverview = allowedWorkLanes.has('prepared.refresh')
        ? await new (await import('../../services/contacts/read/overview/ContactOverviewProjectionService'))
            .ContactOverviewProjectionService(options.db).schedulePending({
              tenantIds: scope ?? undefined,
              limit: Math.max(1, options.batch_size),
              ...sourceCutoff,
            })
        : 0
      maintenanceHasMore =
        retirement.hasMore ||
        recoveredSources.hasMore ||
        recoveryHasMore ||
        backfillHasMore ||
        recoveredPolicyJobs.length >= Math.max(1, options.batch_size) ||
        scheduledOverview >= Math.max(1, options.batch_size) ||
        wikiRefresh.scanned >= Math.max(1, Math.min(options.batch_size, 100))
    }
    const isAllowedWorkLane = (lane: string): lane is PreparedAdvanceWorkLane =>
      allowedWorkLanes.has(lane)
    const execution = this.dependencies.execution ?? new PreparedLaneExecutionService(options.db)
    // A shared SQL limit can hide a second tenant behind the Owner backlog. Reuse the
    // canonical scoped query per explicit tenant; run together so discovery adds no serial
    // tenant wait. Single-tenant and unrestricted runtimes retain their existing query.
    const discoveryScopes = runtimeEnvironment === 'demo' && discoveryScope && discoveryScope.length > 1
      ? discoveryScope.map((id) => [id]) : [discoveryScope]
    const rows = (await Promise.all(discoveryScopes.map((tenantIds) =>
      execution.discoverRunnable({
        tenantIds,
        limit: options.batch_size + 1,
        ...sourceCutoff,
        // Retain lane admission before every query limit.
        lanes: workLanes,
      })
    ))).flat()
    const items: PreparedAdvanceItem[] = rows.flatMap((row) => {
      // Defence in depth. The SQL filter above is the one that matters for throughput; this keeps
      // the item type honest for any caller that hands back an unfiltered row set.
      if (!isAllowedWorkLane(row.lane)) return []
      return [
        {
          tenant_id: row.tenantId,
          id: row.id,
          lane: this.lane,
          prepared_job_id: row.id,
          object_ref_id: row.objectRefId,
          prepared_lane: row.lane,
        },
      ]
    })
    const result = {
      // A refused lane must not cut an already discovered alternative out of this dispatch.
      items: this.rotateClaimLanes(items, options).slice(0, options.batch_size),
      has_more: maintenanceHasMore || items.length > options.batch_size,
    }
    // Never hide failed/incomplete full passes behind the marker. The next refill of the same
    // real tick retries maintenance; successful newer ticks also cover late older dispatches.
    if (!maintenanceCompleted && tickNumber !== undefined) {
      this.completedMaintenance = { tickNumber, hasMore: maintenanceHasMore }
    }
    return result
  }

  /** Reuse the canonical wiki queue for source changes, inside this lane's existing scope. */
  private async discoverWikiRefresh(
    scope: readonly string[] | null,
    options: LaneModuleOptions
  ): Promise<{ scanned: number; enqueued: number }> {
    // A null scope is reached only by the existing explicit allow-all worker configuration.
    // Platform context is used only to enumerate this derived tenant metadata; each enqueue
    // below runs under its explicit tenant, as the other prepared-work execution paths do.
    const tenants = scope ?? await runWithDatabaseTenantContext(
      { tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true },
      async () => (await sql<{ tenant_id: string }>`
        SELECT tenant_id::text
        FROM public.object_wiki_admission_dirty_tenants_v1(${OBJECT_WIKI_SOURCE_ADMISSION_CONTRACT_REVISION}, ${Math.max(1, Math.min(options.batch_size, 100))})
      `.execute(options.db)).rows.map((row) => row.tenant_id)
    )
    const queue = this.dependencies.wikiRefresh ?? new KyselyObjectWikiRegenerationQueue(options.db)
    const result = { scanned: 0, enqueued: 0 }
    const limit = Math.max(1, Math.min(options.batch_size, 100))
    for (const tenantId of tenants) {
      if (result.scanned >= limit) break
      const next = await runWithDatabaseTenantContext(
        { tenantId, userId: null, tenantRole: 'tenant_worker', isPlatformAdmin: false },
        () => queue.enqueueInvalidated({ tenantId, limit: limit - result.scanned })
      )
      result.scanned += next.scanned
      result.enqueued += next.enqueued
    }
    return result
  }

  /**
   * Claim checkpoints parked on historical discovery and drain the windows the claim widened.
   *
   * The claimed tenants are drained explicitly rather than left to the rolling scan: a tenant whose
   * only outstanding work is old has no activity inside the adapter's `lookbackMs`, so an unscoped
   * rolling scan would never list it and the reopened window would never close. The same is true
   * of a recovered one, which is why both claim paths drain through `drainClaimedFamilies`.
   */
  private async drainSemanticSourceBackfill(
    preparedWorkScope: string[] | null,
    options: LaneModuleOptions,
    sourceDiscovery: Pick<AtomicUnitSourceDiscoveryService, 'recoverFamily'>,
    adapters: () => readonly AtomicUnitSourceDiscoveryAdapter[],
    sourceCutoff: { sourceCutoffAt?: Date }
  ): Promise<boolean> {
    const limit = Math.max(1, options.batch_size)
    const backfill = this.dependencies.sourceBackfill ??
      new AtomicUnitSourceBackfillService(options.db, { adapters: adapters() })
    // A saved mail start date is explicit admission, unlike the separately opted-in chat sweep.
    const mailClaims = await backfill.claimPending({
      tenantIds: preparedWorkScope, limit, sourceFamilies: ['email_message', 'email_attachment'],
    })
    const mailHasMore = await this.drainClaimedFamilies(
      filterClaimsToTenantScope(mailClaims, preparedWorkScope)
        .filter(claim => claim.sourceFamily === 'email_message' || claim.sourceFamily === 'email_attachment'),
      options, sourceDiscovery, {}
    )
    const scope = intersectTenantScope(preparedWorkScope, getSemanticSourceBackfillTenantScope())
    if (scope?.length === 0) return mailHasMore

    if (sourceCutoff.sourceCutoffAt) {
      // Repair the authorized metadata cohort first. The regular Chat pass then reconciles
      // processing state under the same tenant rollout and the protected Demo cutoff.
      const reprocess =
        this.dependencies.sourcePolicyReprocess ?? new PreparedObjectMetadataService(options.db)
      const result = await reprocess.recoverPolicyInvalidatedJobs({
        tenantIds: scope,
        // This only reopens exact invalidated metadata; execution still claims under its own
        // unchanged concurrency/queue policy. Do not serialize 36 reactivations into batches of five per tick.
        limit: PREPARED_METADATA_POLICY_RECOVERY_BATCH_SIZE,
        sourceCutoffAt: sourceCutoff.sourceCutoffAt,
      })
      return mailHasMore || result.hasMore
    }
    const claims = await backfill.claimPending({
      tenantIds: scope, limit, ...sourceCutoff,
      sourceFamilies: adapters().filter(adapter => adapter.sourceFamily !== 'email_message' &&
        adapter.sourceFamily !== 'email_attachment').map(adapter => adapter.sourceFamily),
    })
    const historicalHasMore = await this.drainClaimedFamilies(
      filterClaimsToTenantScope(claims, preparedWorkScope),
      options,
      sourceDiscovery,
      sourceCutoff
    )
    return mailHasMore || historicalHasMore
  }

  /**
   * Free discovery checkpoints stuck on a cursor they cannot get past, and drain what that opened.
   *
   * This runs on the Prepared Work scope rather than the historical-backfill scope. The backfill
   * gate is default-denied because enabling Prepared Work for a tenant must not start a bounded
   * sweep over its past sources; recovery starts no sweep — it discards a cursor and leaves the
   * floor alone in App/Dev, while Demo clamps it to the configured cutoff — and gating it there
   * would mean the only exit from a poisoned cursor is off by default, which is the state the
   * `email_message` family spent four days in.
   */
  private async drainSemanticSourceRecovery(
    scope: string[] | null,
    options: LaneModuleOptions,
    sourceDiscovery: Pick<AtomicUnitSourceDiscoveryService, 'recoverFamily'>,
    adapters: () => readonly AtomicUnitSourceDiscoveryAdapter[],
    sourceCutoff: { sourceCutoffAt?: Date }
  ): Promise<boolean> {
    if (scope?.length === 0) return false

    const limit = Math.max(1, options.batch_size)
    const recovery =
      this.dependencies.sourceRecovery ??
      new AtomicUnitSourceDiscoveryRecoveryService(options.db, { adapters: adapters() })
    const claims = filterClaimsToTenantScope(
      await recovery.claimStuck({ tenantIds: scope, limit, ...sourceCutoff }),
      scope
    )
    if (sourceCutoff.sourceCutoffAt && claims.length > 0) {
      // A failed checkpoint was ineligible for the initial metadata pass. claimStuck has now
      // reopened it under its unchanged activation contract. Repair the same exact cohort before
      // a failed dispatch or finishScan can close that short eligible window again.
      const metadataHasMore = await this.drainSemanticSourceBackfill(
        scope, options, sourceDiscovery, adapters, sourceCutoff
      )
      if (metadataHasMore) return true
    }
    return this.drainClaimedFamilies(claims, options, sourceDiscovery, sourceCutoff)
  }

  private async drainClaimedFamilies(
    claims: readonly { readonly tenantId: string; readonly sourceFamily: string }[],
    options: LaneModuleOptions,
    sourceDiscovery: Pick<AtomicUnitSourceDiscoveryService, 'recoverFamily'>,
    sourceCutoff: { sourceCutoffAt?: Date }
  ): Promise<boolean> {
    if (claims.length === 0) return false
    const limit = Math.max(1, options.batch_size)

    const tenantsByFamily = new Map<string, string[]>()
    for (const claim of claims) {
      const tenants = tenantsByFamily.get(claim.sourceFamily) ?? []
      tenants.push(claim.tenantId)
      tenantsByFamily.set(claim.sourceFamily, tenants)
    }

    let hasMore = false
    for (const [sourceFamily, tenantIds] of tenantsByFamily) {
      const drained = await sourceDiscovery.recoverFamily(sourceFamily, {
        tenantIds,
        ...(sourceFamily === 'chat' ? {
          chatBackfillTenantIds: intersectTenantScope(tenantIds, getSemanticSourceBackfillTenantScope()),
        } : {}),
        limit,
        ...sourceCutoff,
      })
      // A window that did not drain in one bounded pass keeps the lane awake; the checkpoint stays
      // in `scanning` with its floor, so the next tick resumes from wherever the cursor now is.
      hasMore ||= drained.hasMore
    }
    return hasMore
  }

  async claim(item: PreparedAdvanceItem, options: LaneModuleOptions): Promise<LaneClaimResult> {
    // The same boundary discovery used: admission must not rank fenced jobs ahead of this one.
    const sourceCutoffAt = getPreparedAdvanceSourceCutoff({
      runtimeEnvironment:
        this.dependencies.runtimeEnvironment ?? getCapturedRuntimeEnvironmentIfPresent(),
      cutoff: process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
    })
    const tenantIds = getPreparedAdvanceTenantScope({
      HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: process.env.HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST,
      HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS: process.env.HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS,
    }, this.dependencies.runtimeEnvironment ?? getCapturedRuntimeEnvironmentIfPresent())
    const lanes = resolvePreparedAdvanceWorkLanes(options)
    const declaredLeaseSeconds =
      item.prepared_lane === 'prepared.object_wiki'
        ? resolvePreparationLane(item.prepared_lane)?.leaseSeconds
        : null
    const capacity = await this.executorCapacity(item, options)
    if (capacity.remaining < 1)
      return { claimed: false, item, reason: 'executor_capacity_exhausted' }
    // Reserve before awaiting the durable claim, including concurrent calls in this batch.
    capacity.remaining -= 1
    const ledger = new PreparedWorkLedgerService(options.db)
    let claim: Awaited<ReturnType<PreparedWorkLedgerService['claim']>>
    try {
      claim = await ledger.claim({
        tenantId: item.tenant_id,
        preparedJobId: item.prepared_job_id,
        tenantIds,
        lanes,
        workerId: options.worker_id,
        // Wiki generations measured 198-216 s here and declare a 900 s lease in the canonical lane
        // registry. The shared heartbeat's 120 s lease expires while a second Wiki job waits behind
        // the concurrency-one worker, before its own lease keeper can start.
        leaseSeconds: Math.max(options.lease_duration_seconds, declaredLeaseSeconds ?? 0),
        ...(sourceCutoffAt ? { sourceCutoffAt } : {}),
      })
    } catch (error) {
      capacity.remaining += 1
      throw error
    }
    if (!claim.claimed) capacity.remaining += 1
    else {
      this.lastClaimedLane.set(capacity.queueName, item.prepared_lane)
      this.lastClaimedTenant.set(capacity.queueName, item.tenant_id)
    }
    if (claim.claimed && claim.envelope) {
      const runtimeIdentity = getCapturedRootManagedRuntimeIdentity()
      if (
        runtimeIdentity.runtimeEnvironment === 'demo' &&
        runtimeIdentity.processName === 'sara-core-worker-demo' &&
        claim.envelope.lane === 'prepared.embedding' &&
        claim.envelope.requirementId &&
        claim.envelope.laneRegistryHash === PREPARATION_LANE_REGISTRY_HASH &&
        claim.envelope.jobVersion === 'prepared-embedding.v1'
      ) {
        // Source jobs can queue behind a ~73-second representation on the ordinary input.
        // Use their existing declared lease before dispatch, after the persisted claim proves
        // source identity; untracked representations keep their existing heartbeat lease.
        const leaseUntil = await ledger.extendLease({
          tenantId: item.tenant_id,
          preparedJobId: item.prepared_job_id,
          workerId: options.worker_id,
          leaseGeneration: claim.envelope.leaseGeneration,
          leaseSeconds: Math.max(
            options.lease_duration_seconds,
            resolvePreparationLane('prepared.embedding')!.leaseSeconds
          ),
        })
        if (!leaseUntil) return { claimed: false, item, reason: 'lease_lost' }
        claim.leaseUntil = leaseUntil
      }
      item.prepared_work_envelope = claim.envelope
      item.prepared_work_lease_generation = claim.envelope.leaseGeneration
      item.prepared_work_lease_until = claim.leaseUntil
    }
    return {
      claimed: claim.claimed,
      item,
      lease_until: claim.leaseUntil ?? undefined,
      ...(claim.claimed ? {} : { reason: claim.admissionReason ?? claim.reason }),
    }
  }

  async dispatch(items: LaneItem[], options: LaneModuleOptions): Promise<LaneDispatchResult> {
    const errors: Array<{ item_id: string; error: string }> = []
    let dispatched = 0
    for (const item of items as PreparedAdvanceItem[]) {
      let enqueueAttempted = false
      try {
        const leaseGeneration = item.prepared_work_lease_generation
        if (leaseGeneration == null) {
          throw new Error('Prepared work lease generation is missing.')
        }
        const leaseUntil = item.prepared_work_lease_until
        if (!(leaseUntil instanceof Date) || !Number.isFinite(leaseUntil.getTime())) {
          throw new Error('Prepared work lease expiry is missing.')
        }
        const queue =
          item.prepared_lane === 'prepared.object_wiki'
            ? (options.prepared_advance_wiki_queue ?? options.queue)
            : options.queue
        enqueueAttempted = true
        await queue.add(
          `${item.prepared_lane}:${item.prepared_job_id}`,
          {
            tenant_id: item.tenant_id,
            lane: this.lane,
            item_id: item.prepared_job_id,
            item_type: 'prepared_job',
            worker_id: options.worker_id,
            claimed_at: new Date().toISOString(),
            lease_until: leaseUntil.toISOString(),
            object_ref_id: item.object_ref_id ?? undefined,
            prepared_job_id: item.prepared_job_id,
            prepared_lane: item.prepared_lane,
            prepared_work_envelope: item.prepared_work_envelope ?? null,
            prepared_work_lease_generation: item.prepared_work_lease_generation ?? null,
          },
          heartbeatJobOptions({
            // BullMQ retains terminal jobs. A stable ID per prepared job would
            // silently return the previous failed job instead of dispatching
            // a recovered lease, so execution identity must include the fence.
            jobId: `prepared-advance-${item.prepared_job_id}-lease-${leaseGeneration}`,
          })
        )
        dispatched += 1
      } catch (error) {
        let message = error instanceof Error ? error.message : String(error)
        if (enqueueAttempted && item.prepared_work_lease_generation != null) {
          try {
            await new PreparedWorkLedgerService(options.db).releaseUnstartedClaim({
              tenantId: item.tenant_id,
              preparedJobId: item.prepared_job_id,
              workerId: options.worker_id,
              leaseGeneration: item.prepared_work_lease_generation,
              reason: 'dispatch_enqueue_failed',
              runAfter: new Date(Date.now() + 30_000),
            })
          } catch (releaseError) {
            message += `; release_failed: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`
          }
        }
        errors.push({ item_id: item.prepared_job_id, error: message })
      }
    }
    return {
      lane: this.lane,
      discovered: items.length,
      claimed: items.length,
      dispatched,
      errors,
    }
  }
}

export function getPreparedAdvanceTenantScope(
  envSource?: Partial<
    Pick<
      NodeJS.ProcessEnv,
      'HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST' | 'HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS'
    >
  >,
  runtimeEnvironment: RuntimeEnvironment | undefined = getCapturedRuntimeEnvironmentIfPresent()
): string[] | null {
  if (!runtimeEnvironment) return []
  const source = envSource ?? process.env
  const configuredGate = readPreparedWorkTenantRolloutGate({
    HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: source.HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST,
    HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS: source.HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS,
  })
  const gate = resolveHeartbeatTenantGateForRuntime(runtimeEnvironment, configuredGate)
  if (gate.defaultDenied) return []
  return gate.tenantAllowlist.size ? Array.from(gate.tenantAllowlist) : null
}

export function getPreparedAdvanceSourceCutoff(input: {
  runtimeEnvironment?: RuntimeEnvironment
  cutoff?: string
}): Date | undefined {
  if (input.runtimeEnvironment !== 'demo') return undefined
  return resolveBackgroundProcessingCutoff({ cutoff: input.cutoff, required: true })
}

export function getSemanticSourceBackfillTenantScope(
  envSource?: Partial<
    Pick<
      NodeJS.ProcessEnv,
      | 'HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_TENANT_ALLOWLIST'
      | 'HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_ALLOW_ALL_TENANTS'
    >
  >
): string[] | null {
  const source = envSource ?? process.env
  const gate = readSemanticSourceBackfillRolloutGate({
    HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_TENANT_ALLOWLIST:
      source.HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_TENANT_ALLOWLIST,
    HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_ALLOW_ALL_TENANTS:
      source.HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_ALLOW_ALL_TENANTS,
  })
  if (gate.defaultDenied) return []
  return gate.tenantAllowlist.size ? Array.from(gate.tenantAllowlist) : null
}

/**
 * Combine two tenant scopes, where `null` means every tenant and `[]` means none. Backfill needs
 * both its own gate and the Prepared Work gate to allow a tenant, so the narrower of the two wins.
 */
export function intersectTenantScope(
  left: string[] | null,
  right: string[] | null
): string[] | null {
  if (left === null) return right
  if (right === null) return left
  const allowed = new Set(right)
  return left.filter((tenantId) => allowed.has(tenantId))
}

function filterClaimsToTenantScope<Claim extends { readonly tenantId: string }>(
  claims: readonly Claim[],
  scope: string[] | null
): Claim[] {
  if (scope === null) return [...claims]
  const allowed = new Set(scope)
  return claims.filter((claim) => allowed.has(claim.tenantId))
}

/**
 * The effective `prepared_job.lane` set for this tick.
 *
 * The tick passes the parsed config through; a lane exercised directly (tests, one-off scripts)
 * falls back to its own environment so both paths answer the same question the same way.
 */
export function resolvePreparedAdvanceWorkLanes(
  options: Pick<LaneModuleOptions, 'prepared_advance_work_lanes'>,
  envSource?: Partial<Pick<NodeJS.ProcessEnv, 'HEARTBEAT_PREPARED_ADVANCE_WORK_LANES'>>
): PreparedAdvanceWorkLane[] {
  if (options.prepared_advance_work_lanes) return [...options.prepared_advance_work_lanes]
  const source = envSource ?? process.env
  return parsePreparedAdvanceWorkLanes(source.HEARTBEAT_PREPARED_ADVANCE_WORK_LANES)
}

let instance: PreparedAdvanceLane | null = null

export function getPreparedAdvanceLane(): PreparedAdvanceLane {
  instance ??= new PreparedAdvanceLane()
  return instance
}
