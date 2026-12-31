import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { withDatabaseConnectionScope } from '../../../config/database-connection-scope'
import {
  runWithDatabaseTenantContext,
  type DatabaseTenantContext,
} from '../../../services/DatabaseTenantContext'
import { AIBudgetReservationService, aiBudgetRecoveryCandidate } from './AIBudgetReservationService'
import type { AIBudgetReservationBoundary } from './types'

export const AI_BUDGET_STALE_RESERVATION_AGE_MS = 60 * 60 * 1_000
export const AI_BUDGET_EXPIRY_MAX_TENANTS_PER_TICK = 25
export const AI_BUDGET_EXPIRY_MAX_RESERVATIONS_PER_TENANT = 100

export const AI_BUDGET_RECOVERY_EVENT_PAGE_SIZE = 1_000

interface AIBudgetRecoveryCursor {
  v: 1
  h: string | null
  b: string | null
}

interface AIBudgetDiscoveryCandidate {
  branch: 'fresh' | 'history' | 'recent'
  event_sequence: string
  tenant_id: string
  attempt_id: string
}

interface AIBudgetDiscoveryPage {
  fresh_count: number
  fresh_min: string | null
  fresh_max: string | null
  history_count: number
  history_min: string | null
  recent_count: number
  probe_count: number
  candidates: AIBudgetDiscoveryCandidate[] | null
}

interface AIBudgetCandidateBatch {
  tenantIds: string[]
  attemptIdsByTenant: Record<string, string[]>
  nextCursor: string | null
  scanExamined: number
  scanRecentExamined: number
  scanProbeCount: number
  scanHasMore: boolean
  tenantLimitReached: boolean
  limitedTenantIds: string[]
}

function parseRecoveryCursor(value: string | null | undefined): AIBudgetRecoveryCursor {
  if (value == null) return { v: 1, h: null, b: null }
  const parsed: unknown = JSON.parse(value)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid budget recovery cursor')
  const cursor = parsed as Record<string, unknown>
  const sequence = (item: unknown): item is string | null => item === null ||
    (typeof item === 'string' && /^(0|[1-9][0-9]*)$/.test(item) && item.length <= 19 &&
      BigInt(item) <= 9_223_372_036_854_775_807n)
  if (cursor.v !== 1 || Object.keys(cursor).sort().join(',') !== 'b,h,v' ||
      !sequence(cursor.h) || !sequence(cursor.b) || (cursor.h === null && cursor.b !== null)) {
    throw new Error('Invalid budget recovery cursor')
  }
  return { v: 1, h: cursor.h, b: cursor.b }
}

/** Index pages are materialized before any lifecycle/cost/reconciliation predicates.
 * The latest-tail replay rechecks recent deadlines even when no new event was written;
 * older events retain the complete, durable backfill path rather than a time-window cutoff.
 */
export function aiBudgetRecoveryDiscoveryQuery(input: {
  reservedBefore: Date
  observedAt: Date
  cursor?: string | null
}) {
  const cursor = parseRecoveryCursor(input.cursor)
  const freshWhere = cursor.h === null ? sql`` : sql`WHERE e.event_sequence > ${cursor.h}::bigint`
  const freshOrder = cursor.h === null ? sql`DESC` : sql`ASC`
  const before = cursor.b ?? cursor.h
  const historyWhere = before === null ? sql`WHERE false` : sql`WHERE e.event_sequence < ${before}::bigint`
  return sql<{ discovery: AIBudgetDiscoveryPage }>`
    WITH fresh_page AS MATERIALIZED (
      SELECT e.tenant_id, e.reservation_id, e.attempt_id, e.event_sequence, e.lifecycle_state
      FROM public.ai_budget_reservation_event e ${freshWhere}
      ORDER BY e.event_sequence ${freshOrder} LIMIT ${AI_BUDGET_RECOVERY_EVENT_PAGE_SIZE}
    ), history_page AS MATERIALIZED (
      SELECT e.tenant_id, e.reservation_id, e.attempt_id, e.event_sequence, e.lifecycle_state
      FROM public.ai_budget_reservation_event e ${historyWhere}
      ORDER BY e.event_sequence DESC LIMIT ${AI_BUDGET_RECOVERY_EVENT_PAGE_SIZE}
    ), recent_page AS MATERIALIZED (
      SELECT e.tenant_id, e.reservation_id, e.attempt_id, e.event_sequence, e.lifecycle_state
      FROM public.ai_budget_reservation_event e
      ORDER BY e.event_sequence DESC LIMIT ${AI_BUDGET_RECOVERY_EVENT_PAGE_SIZE}
    ), event_page_rows AS MATERIALIZED (
      SELECT 'fresh'::text AS branch, f.* FROM fresh_page f
      UNION ALL SELECT 'history'::text AS branch, h.* FROM history_page h
      UNION ALL SELECT 'recent'::text AS branch, r.* FROM recent_page r
    ), distinct_events AS MATERIALIZED (
      SELECT p.tenant_id, p.reservation_id, p.attempt_id, p.event_sequence, p.lifecycle_state,
        array_agg(DISTINCT p.branch) AS branches
      FROM event_page_rows p
      GROUP BY p.tenant_id, p.reservation_id, p.attempt_id, p.event_sequence, p.lifecycle_state
    ), event_page AS MATERIALIZED (
      -- Older events already superseded inside these pages cannot be current. Keep branch
      -- membership on the newest event so fresh/history cursor admission remains unchanged.
      SELECT DISTINCT ON (p.tenant_id, p.reservation_id) p.* FROM distinct_events p
      ORDER BY p.tenant_id, p.reservation_id, p.event_sequence DESC
    ), current_events AS MATERIALIZED (
      SELECT p.* FROM event_page p
      JOIN LATERAL (
        SELECT current_event.event_sequence FROM public.ai_budget_reservation_event current_event
        WHERE current_event.tenant_id=p.tenant_id AND current_event.reservation_id=p.reservation_id
        ORDER BY current_event.event_sequence DESC LIMIT 1
      ) latest ON latest.event_sequence=p.event_sequence
      WHERE p.lifecycle_state IN ('reserve', 'expire', 'unknown-liability')
    ), b AS MATERIALIZED (
      SELECT r.*, p.branches, p.event_sequence, p.lifecycle_state FROM current_events p
      JOIN public.ai_budget_reservation r ON r.tenant_id=p.tenant_id AND r.id=p.reservation_id
    ), candidates AS (
      SELECT DISTINCT branch.name AS branch, b.event_sequence::text AS event_sequence, b.tenant_id, b.attempt_id
      FROM b
      JOIN public.ai_provider_attempt a ON a.tenant_id=b.tenant_id AND a.id=b.attempt_id
      LEFT JOIN public.ai_provider_attempt_outcome o ON o.tenant_id=a.tenant_id AND o.attempt_id=a.id
      CROSS JOIN LATERAL unnest(b.branches) AS branch(name)
      WHERE ${aiBudgetRecoveryCandidate(input)}
    )
    SELECT json_build_object(
      'fresh_count', (SELECT count(*)::integer FROM fresh_page),
      'fresh_min', (SELECT min(event_sequence)::text FROM fresh_page),
      'fresh_max', (SELECT max(event_sequence)::text FROM fresh_page),
      'history_count', (SELECT count(*)::integer FROM history_page),
      'history_min', (SELECT min(event_sequence)::text FROM history_page),
      'recent_count', (SELECT count(*)::integer FROM recent_page),
      'probe_count', (SELECT count(*)::integer FROM event_page WHERE lifecycle_state IN ('reserve', 'expire', 'unknown-liability')),
      'candidates', (SELECT json_agg(c) FROM candidates c)
    ) AS discovery
  `
}

interface StaleReservationTenantRepository {
  listTenantIds(input: { reservedBefore: Date; observedAt: Date; limit: number }): Promise<string[]>
  listCandidates?(input: {
    reservedBefore: Date; observedAt: Date; cursor?: string | null; limit: number; attemptsPerTenant: number
  }): Promise<AIBudgetCandidateBatch>
}

class KyselyStaleReservationTenantRepository implements StaleReservationTenantRepository {
  constructor(private readonly db: Kysely<Database>) {}

  async listTenantIds(input: { reservedBefore: Date; observedAt: Date; limit: number }): Promise<string[]> {
    return (await this.listCandidates({ ...input, attemptsPerTenant: AI_BUDGET_EXPIRY_MAX_RESERVATIONS_PER_TENANT })).tenantIds
  }

  async listCandidates(input: {
    reservedBefore: Date; observedAt: Date; cursor?: string | null; limit: number; attemptsPerTenant: number
  }): Promise<AIBudgetCandidateBatch> {
    const cursor = parseRecoveryCursor(input.cursor)
    const result = await aiBudgetRecoveryDiscoveryQuery(input).execute(this.db)
    const page = result.rows[0]?.discovery
    if (!page) throw new Error('Budget recovery discovery returned no page')
    const selected = new Map<string, Set<string>>()
    const limitedTenants = new Set<string>()
    let tenantLimitReached = false
    const admit = (rows: AIBudgetDiscoveryCandidate[], ascending: boolean): string | null => {
      rows.sort((left, right) => {
        const order = BigInt(left.event_sequence) < BigInt(right.event_sequence) ? -1
          : BigInt(left.event_sequence) > BigInt(right.event_sequence) ? 1 : 0
        return ascending ? order : -order
      })
      for (const row of rows) {
        let attempts = selected.get(row.tenant_id)
        if (!attempts && selected.size >= input.limit) {
          tenantLimitReached = true
          return row.event_sequence
        }
        if (!attempts) {
          attempts = new Set<string>()
          selected.set(row.tenant_id, attempts)
        }
        if (!attempts.has(row.attempt_id) && attempts.size >= input.attemptsPerTenant) {
          limitedTenants.add(row.tenant_id)
          return row.event_sequence
        }
        attempts.add(row.attempt_id)
      }
      return null
    }
    const candidates = page.candidates ?? []
    const freshBlocked = admit(candidates.filter(row => row.branch === 'fresh'), cursor.h !== null)
    const historyBlocked = admit(candidates.filter(row => row.branch === 'history'), false)
    // Replayed tail uses only remaining batch budget and never steals frontier progress.
    const recentBlocked = admit(candidates.filter(row => row.branch === 'recent'), false)
    let highWater = cursor.h
    let backfill = cursor.b
    if (cursor.h === null) {
      highWater = page.fresh_max
      backfill = freshBlocked === null ? page.fresh_min : (BigInt(freshBlocked) + 1n).toString()
    } else {
      highWater = freshBlocked === null ? (page.fresh_max ?? cursor.h) : (BigInt(freshBlocked) - 1n).toString()
      backfill = historyBlocked !== null ? (BigInt(historyBlocked) + 1n).toString()
        : page.history_count > 0 ? page.history_min : cursor.h
    }
    const nextCursor = highWater === null ? null : JSON.stringify({ v: 1, h: highWater, b: backfill })
    return {
      tenantIds: [...selected.keys()],
      attemptIdsByTenant: Object.fromEntries([...selected].map(([tenantId, attempts]) => [tenantId, [...attempts]])),
      nextCursor,
      scanExamined: page.fresh_count + page.history_count + page.recent_count,
      scanRecentExamined: page.recent_count,
      scanProbeCount: page.probe_count,
      scanHasMore: freshBlocked !== null || historyBlocked !== null || recentBlocked !== null ||
        page.fresh_count === AI_BUDGET_RECOVERY_EVENT_PAGE_SIZE || page.history_count === AI_BUDGET_RECOVERY_EVENT_PAGE_SIZE,
      tenantLimitReached,
      limitedTenantIds: [...limitedTenants],
    }
  }
}

type TenantContextRunner = <T>(context: DatabaseTenantContext, fn: () => T) => T

export interface AIBudgetReservationMaintenanceResult {
  status: 'success' | 'partial_failure' | 'failure'
  candidateTenantCount: number
  processedTenantCount: number
  failedTenantCount: number
  expiredReservationCount: number
  reservationLimitReachedTenantCount: number
  tenantLimitReached: boolean
  scanFailed: boolean
  reservedBefore: Date
  observedAt: Date
  nextCursor?: string | null
  scanExamined?: number
  scanRecentExamined?: number
  scanProbeCount?: number
  scanHasMore?: boolean
}

/**
 * Bounded maintenance invoked only by the sole Heartbeat worker lane. Candidate
 * discovery is explicitly platform-scoped; every mutation is then re-entered
 * with a concrete tenant context required by the database authority.
 */
export class AIBudgetReservationMaintenanceService {
  private readonly repository: StaleReservationTenantRepository
  private readonly boundary: AIBudgetReservationBoundary
  private readonly now: () => Date
  private readonly runWithTenantContext: TenantContextRunner
  private readonly staleAfterMs: number
  private readonly maxTenants: number
  private readonly maxReservationsPerTenant: number

  constructor(
    db: Kysely<Database>,
    dependencies: {
      repository?: StaleReservationTenantRepository
      boundary?: AIBudgetReservationBoundary
      now?: () => Date
      runWithTenantContext?: TenantContextRunner
      staleAfterMs?: number
      maxTenants?: number
      maxReservationsPerTenant?: number
    } = {}
  ) {
    this.repository = dependencies.repository ?? new KyselyStaleReservationTenantRepository(db)
    this.boundary = dependencies.boundary ?? new AIBudgetReservationService(db)
    this.now = dependencies.now ?? (() => new Date())
    this.runWithTenantContext = dependencies.runWithTenantContext ?? runWithDatabaseTenantContext
    this.staleAfterMs = Math.max(
      60_000,
      Math.min(
        dependencies.staleAfterMs ?? AI_BUDGET_STALE_RESERVATION_AGE_MS,
        24 * 60 * 60 * 1_000
      )
    )
    this.maxTenants = Math.max(
      1,
      Math.min(dependencies.maxTenants ?? AI_BUDGET_EXPIRY_MAX_TENANTS_PER_TICK, 100)
    )
    this.maxReservationsPerTenant = Math.max(
      1,
      Math.min(
        dependencies.maxReservationsPerTenant ?? AI_BUDGET_EXPIRY_MAX_RESERVATIONS_PER_TENANT,
        500
      )
    )
  }

  async runOnce(input: { observedAt?: Date; cursor?: string | null } = {}): Promise<AIBudgetReservationMaintenanceResult> {
    const startedAt = performance.now()
    let orphanedCount = 0
    let releasedCount = 0
    let settledCount = 0
    let skippedCount = 0
    let scanDurationMs = 0
    let recoveryStartedAt: number | null = null
    const finish = (result: AIBudgetReservationMaintenanceResult): AIBudgetReservationMaintenanceResult => {
      // Reservation transitions are counted separately from attempts without a new release/settle.
      // This content-free stdout event is observable even when the tick has no candidates.
      console.info(JSON.stringify({
        event: 'ai_budget.reservation_expiry',
        status: result.status,
        released: releasedCount,
        settled: settledCount,
        skipped: skippedCount,
        orphaned: orphanedCount,
        duration_ms: Math.round(performance.now() - startedAt),
        tenant_count: result.processedTenantCount,
        candidate_tenant_count: result.candidateTenantCount,
        failed_tenant_count: result.failedTenantCount,
        scan_failed: result.scanFailed,
        scan_examined: result.scanExamined ?? 0,
        scan_recent_examined: result.scanRecentExamined ?? 0,
        scan_probe_count: result.scanProbeCount ?? 0,
        scan_duration_ms: Math.round(scanDurationMs),
        recovery_duration_ms: recoveryStartedAt === null ? 0 : Math.round(performance.now() - recoveryStartedAt),
        scan_has_more: result.scanHasMore ?? false,
      }))
      return result
    }
    const observedAt = input.observedAt ?? this.now()
    const reservedBefore = new Date(observedAt.getTime() - this.staleAfterMs)
    let candidates: string[]
    let discovery: AIBudgetCandidateBatch | undefined
    let validCursor = true

    try {
      try { parseRecoveryCursor(input.cursor) } catch (error) { validCursor = false; throw error }
      const selected = await this.runWithTenantContext(
        {
          tenantId: null,
          userId: null,
          tenantRole: 'platform_worker',
          isPlatformAdmin: true,
        },
        async () => {
          if (this.repository.listCandidates) {
            const batch = await this.repository.listCandidates({ reservedBefore, observedAt,
              cursor: input.cursor, limit: this.maxTenants, attemptsPerTenant: this.maxReservationsPerTenant })
            return { tenantIds: batch.tenantIds, discovery: batch }
          }
          return { tenantIds: await this.repository.listTenantIds({ reservedBefore, observedAt,
            limit: this.maxTenants + 1 }), discovery: undefined }
        }
      )
      scanDurationMs = performance.now() - startedAt
      candidates = selected.tenantIds
      discovery = selected.discovery
    } catch {
      scanDurationMs = performance.now() - startedAt
      return finish({
        status: 'failure',
        candidateTenantCount: 0,
        processedTenantCount: 0,
        failedTenantCount: 0,
        expiredReservationCount: 0,
        reservationLimitReachedTenantCount: 0,
        tenantLimitReached: false,
        scanFailed: true,
        reservedBefore,
        observedAt,
        nextCursor: validCursor ? input.cursor ?? null : null, scanExamined: 0, scanRecentExamined: 0, scanHasMore: true,
      })
    }

    const tenantLimitReached = (discovery?.tenantLimitReached ?? false) || candidates.length > this.maxTenants
    candidates = candidates.slice(0, this.maxTenants)
    let processedTenantCount = 0
    let failedTenantCount = 0
    let expiredReservationCount = 0
    let reservationLimitReachedTenantCount = 0
    const expiryWindow = Math.floor(reservedBefore.getTime() / 60_000)

    recoveryStartedAt = performance.now()
    for (const tenantId of candidates) {
      try {
        const recovered = await this.runWithTenantContext(
          {
            tenantId,
            userId: null,
            tenantRole: 'worker',
            isPlatformAdmin: false,
          },
          // This bounded DB-only batch ends before leaving the tenant; no provider/job
          // wait or transaction is held. Reuse the existing connection scope instead
          // of checking a client out again for each evidence/settlement statement.
          () => withDatabaseConnectionScope(async () => {
            if (this.boundary.recoverTerminalReservations) {
              return this.boundary.recoverTerminalReservations({ tenantId, reservedBefore,
                observedAt, limit: this.maxReservationsPerTenant,
                attemptIds: discovery?.attemptIdsByTenant[tenantId] })
            }
            // Legacy injected boundaries retain their contract. The production boundary uses
            // deadline/lease-aware recovery rather than age-only expiry.
            const expired = await this.boundary.expireStale({ tenantId, reservedBefore, observedAt,
              idempotencyKey: `ai-budget-expiry.${expiryWindow}`, limit: this.maxReservationsPerTenant })
            return { recoveredCount: expired, failedCount: 0,
              releasedCount: 0, settledCount: 0, skippedCount: 0, orphanedCount: 0,
              limitReached: expired === this.maxReservationsPerTenant }
          })
        )
        orphanedCount += recovered.orphanedCount ?? 0
        releasedCount += recovered.releasedCount ?? 0
        settledCount += recovered.settledCount ?? 0
        skippedCount += recovered.skippedCount ?? 0
        const expired = recovered.recoveredCount
        if (recovered.failedCount > 0) failedTenantCount += 1
        processedTenantCount += 1
        expiredReservationCount += expired
        if (recovered.limitReached || discovery?.limitedTenantIds.includes(tenantId)) {
          reservationLimitReachedTenantCount += 1
        }
      } catch {
        failedTenantCount += 1
      }
    }

    return finish({
      status: failedTenantCount > 0 ? 'partial_failure' : 'success',
      candidateTenantCount: candidates.length,
      processedTenantCount,
      failedTenantCount,
      expiredReservationCount,
      reservationLimitReachedTenantCount,
      tenantLimitReached,
      scanFailed: false,
      reservedBefore,
      observedAt,
      nextCursor: discovery ? discovery.nextCursor : input.cursor ?? null,
      scanExamined: discovery?.scanExamined ?? 0,
      scanRecentExamined: discovery?.scanRecentExamined ?? 0,
      scanProbeCount: discovery?.scanProbeCount ?? 0,
      scanHasMore: discovery?.scanHasMore ?? tenantLimitReached,
    })
  }
}
