import { semanticSourceInfrastructureCode } from '../semantic-memory/admission/SemanticSourceFailure'
import {
  SemanticSourceOutcomeStore,
  STRANDED_MAIL_GAP_CODE,
  STRANDED_MAIL_OUTCOME_REASON,
  type StrandedMailGeneration,
} from '../semantic-memory/admission/SemanticSourceOutcomeStore'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { emailSemanticSourceWorkIsStranded, readEmailSemanticSourceWorkState } from './EmailSemanticSourceProductionFactory'
import { redactSensitiveForLog } from '../logging/SensitiveLogRedaction'
import {
  HISTORICAL_DISCOVERY_INCOMPLETE_GAP_CODE,
  SOURCE_DISCOVERY_CURSOR_RESET_GAP_CODE,
  SOURCE_DISCOVERY_FAILED_GAP_CODE,
  SOURCE_DISCOVERY_PENDING_GAP_CODE,
  TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
} from './AtomicUnitSourceAdmissionCheckpointContract'
import type {
  AtomicUnitSourceAdmissionPolicySnapshot,
  AtomicUnitSourceDiscoveryAdapter,
  AtomicUnitSourceDiscoveryCandidate,
} from './AtomicUnitSourceDiscoveryAdapter'
import {
  ChatAtomicUnitSourceDiscoveryAdapter,
  type ChatAdmissionPort,
} from './ChatAtomicUnitSourceDiscoveryAdapter'

const MAX_DISCOVERY_TENANTS = 25

function laterDate(value: Date, boundary?: Date): Date {
  return boundary && boundary.getTime() > value.getTime() ? boundary : value
}

/** Registered discovery behavior, seen by the executor without its family-specific candidate type. */
type RegisteredDiscoveryAdapter =
  AtomicUnitSourceDiscoveryAdapter<AtomicUnitSourceDiscoveryCandidate>
type ScanPolicy = AtomicUnitSourceAdmissionPolicySnapshot & { readonly leaseGeneration?: string }
type DiscoveryDispatch = Awaited<ReturnType<RegisteredDiscoveryAdapter['dispatch']>>

/**
 * The discovery adapters this executor runs by default.
 *
 * `AtomicUnitSourceDiscoveryRegistration.test.ts` binds this set to
 * `SemanticSourceAdapterRegistry`: the compatibility adapter appears here, while the email
 * production factory supplies the three `registered` adapters. No `reserved_disabled` family may
 * execute. The binding is asserted in a test rather than read
 * at runtime so the registry stays declarative and production code keeps no dependency on the
 * Semantic Memory module.
 */
export function createDefaultAtomicUnitSourceDiscoveryAdapters(
  db: Kysely<Database>,
  dependencies: {
    admission?: ChatAdmissionPort
  } = {}
): readonly RegisteredDiscoveryAdapter[] {
  return [
    new ChatAtomicUnitSourceDiscoveryAdapter(db, {
      ...(dependencies.admission ? { admission: dependencies.admission } : {}),
    }),
  ]
}

export interface AtomicUnitChatSourceDiscoveryResult {
  examined: number
  admitted: number
  idempotent: number
  skipped: number
  failed: number
  hasMore: boolean
}

export interface AtomicUnitRegisteredSourceDiscoveryResult extends AtomicUnitChatSourceDiscoveryResult {
  readonly families: Readonly<Record<string, AtomicUnitChatSourceDiscoveryResult>>
}

/**
 * Heartbeat-owned bounded discovery. It only finds and admits missing work; Prepared Work remains
 * the single execution and retry authority.
 *
 * The scan loop, cursor, and capacity budget live here. Everything family-specific lives behind
 * `AtomicUnitSourceDiscoveryAdapter`, so adding a source family means adding an adapter rather than
 * editing this executor.
 */
export class AtomicUnitSourceDiscoveryService {
  // An opportunistic new-mail pass has its own cursor; durable catch-up still owns the checkpoint.
  // This cursor survives service recomposition between ticks, never grants admission, and can be
  // lost safely on restart because the bounded recent window is then walked again idempotently.
  private static readonly freshMailCursors = new Map<string, {
    policyHash: string; at: Date; id: string
  }>()
  private readonly adapters: readonly RegisteredDiscoveryAdapter[]
  private readonly outcomeProvenance?: { origin: string; testActor: string }

  constructor(
    private readonly db: Kysely<Database>,
    dependencies: {
      /** Explicit provenance for a governed acceptance invocation, never a model parameter. */
      outcomeProvenance?: { origin: string; testActor: string }
      /** Overrides the chat adapter's admission port. Retained for existing callers and tests. */
      admission?: ChatAdmissionPort
      /** Explicit adapter set. Defaults to the chat adapter, the only active registration. */
      adapters?: readonly RegisteredDiscoveryAdapter[]
    } = {}
  ) {
    this.outcomeProvenance = dependencies.outcomeProvenance
    this.adapters =
      dependencies.adapters ??
      createDefaultAtomicUnitSourceDiscoveryAdapters(db, {
        admission: dependencies.admission,
      })
  }

  /**
   * Bounded recovery for the `chat` family.
   *
   * Kept as a named entry point because the Heartbeat lane and the AU4.source-processing
   * integration evidence both call it directly.
   */
  async recoverChat(input: {
    tenantIds: string[] | null
    limit: number
    now?: Date
    sourceCutoffAt?: Date
  }): Promise<AtomicUnitChatSourceDiscoveryResult> {
    return this.recoverFamily('chat', { ...input, chatBackfillTenantIds: input.tenantIds ?? [] })
  }

  /**
   * Recovers every production adapter under one aggregate capacity budget. Each remaining family
   * receives a fair bounded share; capacity not consumed by an earlier family flows forward.
   */
  async recoverRegistered(input: {
    tenantIds: string[] | null
    limit: number
    now?: Date
    sourceCutoffAt?: Date
    chatBackfillTenantIds?: string[] | null
  }): Promise<AtomicUnitRegisteredSourceDiscoveryResult> {
    const result: AtomicUnitRegisteredSourceDiscoveryResult = {
      examined: 0,
      admitted: 0,
      idempotent: 0,
      skipped: 0,
      failed: 0,
      hasMore: false,
      families: {},
    }
    let remaining = Math.max(1, Math.min(input.limit, 100))
    for (const [index, adapter] of this.adapters.entries()) {
      if (remaining < 1) {
        result.hasMore = true
        break
      }
      const familiesLeft = this.adapters.length - index
      const familyLimit = Math.max(1, Math.ceil(remaining / familiesLeft))
      let recovered: AtomicUnitChatSourceDiscoveryResult
      try {
        recovered = await this.recoverFamily(adapter.sourceFamily, {
          ...input,
          limit: familyLimit,
        })
      } catch {
        // Keep a hard boundary around every family even if a future adapter or checkpoint path
        // escapes `recoverFamily`'s own fail-closed result handling. A source-family outage must
        // never starve healthy families, and an unexamined failure must not consume their budget.
        recovered = { ...EMPTY_DISCOVERY_RESULT, failed: 1, hasMore: true }
      }
      ;(result.families as Record<string, AtomicUnitChatSourceDiscoveryResult>)[
        adapter.sourceFamily
      ] = recovered
      result.examined += recovered.examined
      result.admitted += recovered.admitted
      result.idempotent += recovered.idempotent
      result.skipped += recovered.skipped
      result.failed += recovered.failed
      result.hasMore ||= recovered.hasMore
      remaining -= recovered.examined
    }
    return result
  }

  private async dispatchCandidate(
    adapter: RegisteredDiscoveryAdapter,
    tenantId: string,
    candidate: AtomicUnitSourceDiscoveryCandidate,
    policy: ScanPolicy,
    hasStrandedMailGap: boolean
  ): Promise<DiscoveryDispatch | null> {
    if (adapter.sourceFamily === 'email_message' || adapter.sourceFamily === 'email_attachment') {
      if (candidate.tenantId !== tenantId) throw new Error('SOURCE_OUTCOME_TENANT_MISMATCH')
    }
    if (adapter.sourceFamily === 'email_message' && 'admissionPolicyHash' in candidate &&
        candidate.admissionPolicyHash !== policy.hash) {
      return { status: 'failed', idempotent: false, reason: 'EMAIL_MESSAGE_ADMISSION_POLICY_CHANGED' }
    }
    const generation = adapter.sourceFamily === 'email_message' && hasStrandedMailGap
      ? mailGeneration(candidate) : null
    if (generation && await new SemanticSourceOutcomeStore(this.db).hasOpenStrandedMail({
      tenantId, policyHash: policy.hash, ...generation,
    })) {
      return null // The exact generation already has a durable gap; there is no dispatch to record.
    }
    return adapter.dispatch(candidate)
  }

  private async recordMailOutcome(
    family: string,
    checkpointId: string,
    tenantId: string,
    candidate: AtomicUnitSourceDiscoveryCandidate,
    policy: ScanPolicy,
    dispatched: DiscoveryDispatch,
    now: Date
  ): Promise<boolean> {
    if (family !== 'email_message' && family !== 'email_attachment') return false
    if (dispatched.status === 'failed') return false
    if (family === 'email_message' && dispatched.idempotent &&
        await isStrandedMail(this.db, candidate)) {
      const generation = mailGeneration(candidate)
      if (!generation) throw new Error('SOURCE_OUTCOME_GENERATION_REQUIRED')
      const recorded = await this.withMailAdmissionLock(tenantId, async (db) => {
        // Serialize with the settings writer and sealed recovery. Recheck the proof after
        // taking their lock so a concurrent repair is never overwritten by a stale observation.
        const currentRef = await db.selectFrom('object_ref').select('id')
          .where('tenant_id', '=', tenantId).where('object_type', '=', 'email_message')
          .where('object_id', '=', generation.sourceId).where('deleted_at', 'is', null)
          .where('no_ai_usage', '=', false).where('source_hash', '=', generation.sourceHash)
          .where(sql<boolean>`source_version::text = ${generation.sourceVersion}`)
          .forShare().executeTakeFirst()
        if (!currentRef) throw new Error('SOURCE_DISCOVERY_MAIL_GENERATION_CHANGED')
        if (!await isStrandedMail(db, candidate)) return false
        const gaps = sql<string[]>`ARRAY(
          SELECT DISTINCT code FROM unnest(gap_codes || ARRAY[${STRANDED_MAIL_GAP_CODE}]::text[]) AS gap(code)
          ORDER BY code
        )`
        const marked = await this.writableCheckpoint(db, checkpointId, tenantId, policy)
          .set({ coverage_state: 'partial', gap_codes: gaps, gap_count: sql<string>`cardinality(${gaps})`,
            updated_at: now })
          .executeTakeFirst()
        if (marked.numUpdatedRows !== 1n) throw new Error('SOURCE_DISCOVERY_CHECKPOINT_CHANGED')
        await new SemanticSourceOutcomeStore(db).record({
          tenantId, sourceFamily: 'email_message', ...generation, cursorAt: candidate.cursorAt,
          policyHash: policy.hash, outcome: 'superseded', reason: STRANDED_MAIL_OUTCOME_REASON,
          origin: this.outcomeProvenance?.origin, testActor: this.outcomeProvenance?.testActor,
        })
        return true
      })
      if (recorded) return true
    }
    const reason = dispatched.status === 'queued' ? 'SOURCE_QUEUED' : dispatched.reason ?? 'SOURCE_ALREADY_SCHEDULED'
    if (reason === STRANDED_MAIL_OUTCOME_REASON) throw new Error('SOURCE_DISCOVERY_UNVERIFIED_MAIL_GAP')
    const queued = dispatched.status === 'queued' || dispatched.idempotent || reason === 'SOURCE_ALREADY_SCHEDULED'
    await new SemanticSourceOutcomeStore(this.db).record({
      tenantId, sourceFamily: family, sourceId: candidate.sourceId, cursorAt: candidate.cursorAt,
      policyHash: policy.hash, sourceHash: candidate.sourceHash, sourceVersion: candidate.sourceVersion,
      origin: this.outcomeProvenance?.origin, testActor: this.outcomeProvenance?.testActor,
      preserveFinal: dispatched.idempotent, outcome: queued ? 'queued' :
        reason === 'SOURCE_STATE_CHANGED' ? 'superseded' : 'unavailable', reason,
    })
    return false
  }

  private async withMailAdmissionLock<T>(
    tenantId: string, operation: (db: Kysely<Database>) => Promise<T>
  ): Promise<T> {
    const context = getDatabaseTenantContext()
    if (context?.tenantId && context.tenantId !== tenantId) throw new Error('SOURCE_OUTCOME_TENANT_MISMATCH')
    const locked = async (db: Kysely<Database>) => {
      await sql`SET LOCAL lock_timeout = '2s'`.execute(db)
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(
        ${`semantic-source-admission-control:${tenantId}`}, 0))`.execute(db)
      return operation(db)
    }
    return runWithDatabaseTenantContext({
      tenantId, userId: context?.userId ?? null,
      tenantRole: context?.tenantRole ?? 'platform_worker', isPlatformAdmin: false,
    }, () => this.db.isTransaction ? locked(this.db) : this.db.transaction().execute(locked))
  }

  private writableCheckpoint(
    db: Kysely<Database>, checkpointId: string, tenantId: string,
    policy: ScanPolicy
  ) {
    const query = db.updateTable('semantic_source_admission_checkpoint')
      .where('id', '=', checkpointId)
      .where('tenant_id', '=', tenantId)
      .where('control_state', '=', 'active')
      .where('admission_policy_revision', '=', policy.revision)
      .where('admission_policy_hash', '=', policy.hash)
      .where('coverage_state', 'not in', ['invalidating', 'coverage_expanding', 'stale_reprocess_required'])
    return policy.leaseGeneration === undefined ? query : query.where('lease_generation', '=', policy.leaseGeneration)
  }

  /** Bounded recovery for one registered source family. */
  async recoverFamily(
    sourceFamily: string,
    input: { tenantIds: string[] | null; limit: number; now?: Date; sourceCutoffAt?: Date; chatBackfillTenantIds?: string[] | null }
  ): Promise<AtomicUnitChatSourceDiscoveryResult> {
    const result: AtomicUnitChatSourceDiscoveryResult = {
      examined: 0,
      admitted: 0,
      idempotent: 0,
      skipped: 0,
      failed: 0,
      hasMore: false,
    }
    // Mail history is owned by the stored settings/rules, never by Demo's DAM cutoff.
    if (sourceFamily === 'email_message' || sourceFamily === 'email_attachment') {
      input = { ...input, sourceCutoffAt: undefined }
    }
    const adapter = this.adapters.find((entry) => entry.sourceFamily === sourceFamily)
    // No adapter means no discovery coverage is claimed for the family, which is the correct
    // outcome for a reserved-disabled registration. It is not an error.
    if (!adapter) return result

    const now = input.now ?? new Date()
    let activeTenantId: string | null = null
    let activePolicy: ScanPolicy | null = null
    try {
      const limit = Math.max(1, Math.min(input.limit, 100))
      const tenantIds = await this.resolveTenantIds(
        adapter,
        input.tenantIds,
        now,
        input.sourceCutoffAt,
        input.chatBackfillTenantIds
      )
      const statefulChat = adapter instanceof ChatAtomicUnitSourceDiscoveryAdapter
      if (statefulChat && tenantIds.length > MAX_DISCOVERY_TENANTS) result.hasMore = true

      let remaining = limit
      for (const tenantId of statefulChat ? tenantIds.slice(0, MAX_DISCOVERY_TENANTS) : tenantIds) {
        activeTenantId = tenantId
        activePolicy = null
        if (remaining < 1) {
          result.hasMore = true
          break
        }
        let policy: ScanPolicy | null = await this.readAdmissionPolicy(adapter, tenantId)
        // A rule may disappear after tenant discovery. Do not create or advance a checkpoint for
        // a policy generation that is no longer enabled.
        if (!policy) continue
        activePolicy = policy

        let checkpoint = await this.ensureCheckpoint(
          adapter,
          tenantId,
          policy,
          now,
          input.sourceCutoffAt
        )
        if (checkpoint.control_state !== 'active') {
          // A user hold is not runnable discovery debt for an immediate refill.
          continue
        }
        if (isPolicyLifecycleOwnedCoverageState(checkpoint.coverage_state)) {
          // The Prepared semantic-source policy lifecycle owns these transitions. Discovery runs
          // before the lifecycle scheduler in the lane, so mutating or scanning this checkpoint
          // here could erase the generation before its policy job is scheduled.
          result.hasMore = true
          continue
        }
        if (checkpoint.admission_policy_revision !== policy.revision ||
            checkpoint.admission_policy_hash !== policy.hash) continue
        if (checkpoint.coverage_state === 'failed' && checkpoint.next_retry_at && checkpoint.next_retry_at > now) {
          continue
        }
        const includeHistory = input.chatBackfillTenantIds === null ||
          input.chatBackfillTenantIds?.includes(tenantId) === true
        if (statefulChat) {
          const revision = await adapter.discoveryRevision(tenantId, input.sourceCutoffAt)
          if (checkpoint.chat_discovery_revision !== revision) {
            const gaps = sql<string[]>`ARRAY(SELECT DISTINCT code FROM unnest(
              gap_codes || ARRAY[${SOURCE_DISCOVERY_PENDING_GAP_CODE}]::text[]) AS g(code) ORDER BY code)`
            const updated = await this.writableCheckpoint(this.db, checkpoint.id, tenantId,
              { ...policy, leaseGeneration: checkpoint.lease_generation })
              .set({ chat_discovery_revision: revision,
                coverage_state: 'partial', gap_codes: gaps, gap_count: sql<string>`cardinality(${gaps})`,
                cursor_completed_at: null, cursor_source_id: null, last_scanned_at: now,
                lease_generation: sql<string>`lease_generation + 1` })
              .returningAll().executeTakeFirst()
            if (!updated) continue
            checkpoint = updated
          }
          if (revision.startsWith('disabled:')) continue
          if (checkpoint.coverage_state === 'current') {
            // Tenant selection found a new mark. Even a wholly excluded first page may
            // have eligible work behind it. A restart can also finish a drained scanning page.
            const opened = await this.writableCheckpoint(this.db, checkpoint.id, tenantId,
              { ...policy, leaseGeneration: checkpoint.lease_generation })
              .where('coverage_state', '=', 'current')
              .set({ coverage_state: 'scanning', last_scanned_at: now })
              .returningAll().executeTakeFirst()
            if (!opened) { result.hasMore = true; continue }
            checkpoint = opened
          }
          if (includeHistory && checkpoint.coverage_state === 'partial' &&
              checkpoint.gap_codes.includes(SOURCE_DISCOVERY_PENDING_GAP_CODE)) {
            const claimed = await adapter.claimHistory(tenantId, checkpoint.id, revision, input.sourceCutoffAt, now)
            if (!claimed) { result.hasMore = true; continue }
            checkpoint = await this.db.selectFrom('semantic_source_admission_checkpoint')
              .selectAll().where('id', '=', checkpoint.id).where('tenant_id', '=', tenantId).executeTakeFirstOrThrow()
            if (checkpoint.control_state !== 'active' || checkpoint.chat_discovery_revision !== revision ||
                checkpoint.admission_policy_hash !== policy.hash ||
                isPolicyLifecycleOwnedCoverageState(checkpoint.coverage_state)) continue
          }
        }
        if (adapter.sourceFamily === 'chat') {
          // Unarchiving can reopen a window while this page is in flight, even when its old cursor
          // was null. Do not let an earlier page advance or finish the restored generation.
          policy = { ...policy, leaseGeneration: checkpoint.lease_generation }
          activePolicy = policy
        }
        let hasStrandedMailGap = checkpoint.gap_codes?.includes(STRANDED_MAIL_GAP_CODE) ?? false
        if (adapter.reconcileExistingJobs && remaining > 0) {
          const resolved = await adapter.reconcileExistingJobs({ tenantId, limit: Math.min(remaining,25) })
          result.examined += resolved.examined
          result.skipped += resolved.resolved
          remaining -= resolved.examined
          if (remaining <= 0) { result.hasMore = true; break }
        }
        // Reserve part of the same bounded budget for new mail while historical catch-up runs.
        // This pass never advances the historical cursor, so no old source is skipped.
        const freshFloor = adapter.lookbackMs === undefined ? now : new Date(now.getTime() - adapter.lookbackMs)
        if (adapter.sourceFamily === 'email_message' && remaining > 1 &&
            checkpoint.scan_floor_at.getTime() < freshFloor.getTime()) {
          const freshLimit = Math.max(1, Math.floor(remaining / 2))
          const saved = AtomicUnitSourceDiscoveryService.freshMailCursors.get(tenantId)
          const cursor = saved?.policyHash === policy.hash && saved.at >= freshFloor ? saved : null
          const fresh = await adapter.readCandidates({ tenantId, scanFloorAt: freshFloor,
            cursorAt: cursor?.at ?? null, cursorSourceId: cursor?.id ?? null, limit: freshLimit })
          for (const candidate of fresh) {
            let dispatched: DiscoveryDispatch | null
            try { dispatched = await this.dispatchCandidate(adapter, tenantId, candidate, policy, hasStrandedMailGap) }
            catch (error) { dispatched = { status: 'failed', idempotent: false, reason: discoveryDispatchErrorCode(error) } }
            result.examined += 1
            remaining -= 1
            if (dispatched?.status === 'failed') {
              result.failed += 1
              result.hasMore = true
              await this.recordCheckpointFailure(checkpoint.id, tenantId,
                normalizeDiscoveryErrorCode(dispatched.reason), policy, now)
              break
            }
            const stranded = dispatched === null || await this.recordMailOutcome(adapter.sourceFamily, checkpoint.id,
              tenantId, candidate, policy, dispatched, now)
            hasStrandedMailGap ||= stranded
            if (stranded || dispatched?.status === 'skipped') result.skipped += 1
            else if (dispatched?.idempotent) result.idempotent += 1
            else result.admitted += 1
            AtomicUnitSourceDiscoveryService.freshMailCursors.set(tenantId, {
              policyHash: policy.hash, at: candidate.cursorAt, id: candidate.sourceId,
            })
          }
          if (result.failed > 0) break
        }
        const tenantCapacity = remaining
        const scanFloorAt = laterDate(checkpoint.scan_floor_at, input.sourceCutoffAt)
        const candidates = await adapter.readCandidates({
          tenantId,
          scanFloorAt,
          cursorAt: checkpoint.cursor_completed_at,
          cursorSourceId: checkpoint.cursor_source_id,
          limit: tenantCapacity + 1,
          ...(statefulChat ? { pendingChat: { includeHistory, sourceCutoffAt: input.sourceCutoffAt } } : {}),
        })
        if (candidates.length > tenantCapacity) result.hasMore = true

        for (const candidate of candidates.slice(0, tenantCapacity)) {
          result.examined += 1
          remaining -= 1
          if (
            input.sourceCutoffAt &&
            candidate.cursorAt.getTime() <= input.sourceCutoffAt.getTime() &&
            // The same instant at JS precision can be strictly later in PostgreSQL.
            !(statefulChat && candidate.afterCutoff === true &&
              candidate.cursorAt.getTime() === input.sourceCutoffAt.getTime())
          ) {
            // Most adapters use scanFloorAt in SQL. Keep a second boundary here so a future or
            // test adapter that widens its query cannot dispatch a pre-cutoff source row.
            result.skipped += 1
            await this.advanceCheckpoint(checkpoint.id, tenantId, candidate, policy, now)
            continue
          }
          let dispatched: DiscoveryDispatch | null
          try {
            dispatched = await this.dispatchCandidate(adapter, tenantId, candidate, policy, hasStrandedMailGap)
          } catch (error) {
            const reason = discoveryDispatchErrorCode(error)
            console.error(`[${new Date().toISOString()}] [AtomicUnitSourceDiscovery] Source dispatch failed`, {
              tenantId,
              sourceFamily: adapter.sourceFamily,
              sourceId: candidate.sourceId,
              reason,
              error: redactSensitiveForLog(error),
            })
            result.failed += 1
            result.hasMore = true
            await this.recordCheckpointFailure(checkpoint.id, tenantId, reason, policy, now)
            break
          }
          if (dispatched?.status === 'failed') {
            const reason = normalizeDiscoveryErrorCode(dispatched.reason)
            console.error(`[${new Date().toISOString()}] [AtomicUnitSourceDiscovery] Source dispatch failed`, {
              tenantId,
              sourceFamily: adapter.sourceFamily,
              sourceId: candidate.sourceId,
              reason,
            })
            result.failed += 1
            result.hasMore = true
            await this.recordCheckpointFailure(
              checkpoint.id,
              tenantId,
              reason,
              policy,
              now
            )
            break
          }
          const stranded = dispatched === null || await this.recordMailOutcome(adapter.sourceFamily, checkpoint.id,
            tenantId, candidate, policy, dispatched, now)
          hasStrandedMailGap ||= stranded
          if (stranded) result.skipped += 1
          else if (dispatched?.status === 'queued') {
            if (dispatched.idempotent) result.idempotent += 1
            else result.admitted += 1
          } else {
            if (dispatched?.reason) console.info('[AtomicUnitSourceDiscovery] Intentional skip', {
              tenantId, sourceFamily: adapter.sourceFamily, sourceId: candidate.sourceId,
              reason: dispatched.reason,
            })
            result.skipped += 1
          }
          await this.advanceCheckpoint(checkpoint.id, tenantId, candidate, policy, now)
        }

        if (result.failed > 0) break
        if (candidates.length <= tenantCapacity) {
          if (statefulChat) {
            // A filtered page can be empty while a later mark is still outstanding. A denied
            // historical rollout must neither spin nor erase the pending checkpoint.
            const debt = await sql<{ runnable: boolean; blocked: boolean }>`
              SELECT EXISTS (SELECT 1 FROM public.chat_discovery_pending
                WHERE tenant_id = ${tenantId}::uuid
                ${input.sourceCutoffAt ? sql`AND completed_at > ${input.sourceCutoffAt}::timestamptz` : sql``}
                ${includeHistory ? sql`` : sql`AND NOT history_only`}) AS runnable,
                ${includeHistory ? sql`false` : sql`EXISTS (SELECT 1 FROM public.chat_discovery_pending
                  WHERE tenant_id = ${tenantId}::uuid AND history_only
                  ${input.sourceCutoffAt ? sql`AND completed_at > ${input.sourceCutoffAt}::timestamptz` : sql``})`} AS blocked
            `.execute(this.db)
            if (debt.rows[0]?.runnable) {
              if (!candidates.length) await this.writableCheckpoint(this.db, checkpoint.id, tenantId, policy)
                .set({ last_scanned_at: now }).execute()
              result.hasMore = true
              continue
            }
            if (debt.rows[0]?.blocked || checkpoint.gap_codes.includes(SOURCE_DISCOVERY_PENDING_GAP_CODE)) {
              if (debt.rows[0]?.blocked) await this.writableCheckpoint(this.db, checkpoint.id, tenantId, policy)
                .set({ coverage_state: 'partial', last_scanned_at: now }).execute()
              continue
            }
          }
          if (!await this.finishScan(checkpoint.id, tenantId, scanFloorAt, policy, now, statefulChat, input.sourceCutoffAt)) result.hasMore = true
        }
      }
    } catch (error) {
      console.error('[AtomicUnitSourceDiscovery] Source family discovery failed', {
        tenantId: activeTenantId,
        sourceFamily: adapter.sourceFamily,
        reason: normalizeFamilyDiscoveryErrorCode(error),
      })
      // Return a bounded, explicit family failure. Callers can continue other registered families
      // and subtract the candidates already examined from the one aggregate budget.
      if (result.failed === 0) result.failed = 1
      result.hasMore = true
      if (activeTenantId && activePolicy) {
        try {
          await this.recordFamilyCheckpointFailure(
            adapter.sourceFamily,
            activeTenantId,
            activePolicy,
            normalizeFamilyDiscoveryErrorCode(error),
            now
          )
        } catch {
          // A database-wide checkpoint outage cannot be made durable by the same failed store.
        }
      }
    }
    return result
  }

  private async readAdmissionPolicy(
    adapter: RegisteredDiscoveryAdapter,
    tenantId: string
  ): Promise<AtomicUnitSourceAdmissionPolicySnapshot | null> {
    if (adapter.readAdmissionPolicy) return adapter.readAdmissionPolicy({ tenantId })
    return {
      revision: adapter.admissionPolicyRevision,
      hash: adapter.admissionPolicyHash,
      historyStartAt: null,
      historyEndAt: null,
      unboundedHistory: false,
    }
  }

  private async resolveTenantIds(
    adapter: RegisteredDiscoveryAdapter,
    tenantIds: string[] | null,
    now: Date,
    sourceCutoffAt?: Date,
    chatBackfillTenantIds?: string[] | null
  ): Promise<readonly string[]> {
    return adapter.listTenantIds({
      scanFloorAt: laterDate(adapter.lookbackMs === undefined ? now : new Date(now.getTime() - adapter.lookbackMs), sourceCutoffAt),
      limit: MAX_DISCOVERY_TENANTS,
      tenantIds,
      ...(adapter instanceof ChatAtomicUnitSourceDiscoveryAdapter ? { sourceCutoffAt, chatBackfillTenantIds } : {}),
    })
  }

  private async ensureCheckpoint(
    adapter: RegisteredDiscoveryAdapter,
    tenantId: string,
    policy: ScanPolicy,
    now: Date,
    sourceCutoffAt?: Date
  ) {
    let recentScanFloor = laterDate(adapter.lookbackMs === undefined ? now : new Date(now.getTime() - adapter.lookbackMs), sourceCutoffAt)
    if (adapter.sourceFamily === 'email_message' || adapter.sourceFamily === 'email_attachment') {
      let earliest = policy.historyStartAt
      if (earliest == null) {
        const { findEarliestEmailIngestion } = await import('../../db/repositories/emailMessage')
        earliest = (await findEarliestEmailIngestion({ tenantId, trx: this.db }))?.at ?? null
      }
      if (earliest) recentScanFloor = earliest
    }
    await this.db
      .insertInto('semantic_source_admission_checkpoint')
      .values({
        tenant_id: tenantId,
        workspace_key: TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
        scope_kind: 'tenant',
        owner_user_id: null,
        source_family: adapter.sourceFamily,
        source_account_id: null,
        external_container_id: null,
        admission_policy_revision: policy.revision,
        admission_policy_hash: policy.hash,
        scan_floor_at: recentScanFloor,
        cursor_completed_at: null,
        cursor_source_id: null,
        last_scanned_at: null,
        created_at: now,
        updated_at: now,
      })
      .onConflict((conflict) =>
        conflict.constraint('semantic_source_admission_checkpoint_partition_unique').doNothing()
      )
      .execute()
    let checkpoint = await this.db
      .selectFrom('semantic_source_admission_checkpoint')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('workspace_key', '=', TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
      .where('owner_user_id', 'is', null)
      .where('source_family', '=', adapter.sourceFamily)
      .where('source_account_id', 'is', null)
      .where('external_container_id', 'is', null)
      .executeTakeFirstOrThrow()

    if (
      !isPolicyLifecycleOwnedCoverageState(checkpoint.coverage_state) &&
      (checkpoint.admission_policy_revision !== policy.revision ||
        checkpoint.admission_policy_hash !== policy.hash)
    ) {
      const pendingGapCodes = sql<string[]>`ARRAY(
        SELECT DISTINCT code
        FROM unnest(gap_codes || ARRAY[${SOURCE_DISCOVERY_PENDING_GAP_CODE}]::text[]) AS gap(code)
        ORDER BY code
      )`
      await this.db
        .updateTable('semantic_source_admission_checkpoint')
        .set({
          admission_policy_revision: policy.revision,
          admission_policy_hash: policy.hash,
          scan_floor_at: recentScanFloor,
          cursor_completed_at: null,
          cursor_source_id: null,
          history_start_at: null,
          history_end_at: null,
          coverage_state: 'partial',
          policy_change_kind: 'profile_change',
          gap_codes: pendingGapCodes,
          gap_count: sql<string>`cardinality(${pendingGapCodes})`,
          last_error_code: null,
          last_error_retryable: null,
          next_retry_at: null,
          retry_count: 0,
          updated_at: now,
        })
        .where('id', '=', checkpoint.id)
        .where('tenant_id', '=', tenantId)
        .where('control_state', '=', 'active')
        .where('admission_policy_revision', '=', checkpoint.admission_policy_revision)
        .where(sql<boolean>`admission_policy_hash IS NOT DISTINCT FROM ${checkpoint.admission_policy_hash}`)
        .where('coverage_state', 'not in', [
          'invalidating',
          'coverage_expanding',
          'stale_reprocess_required',
        ])
        .execute()
      checkpoint = await this.db
        .selectFrom('semantic_source_admission_checkpoint')
        .selectAll()
        .where('id', '=', checkpoint.id)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow()
    }
    return checkpoint
  }

  private async advanceCheckpoint(
    checkpointId: string,
    tenantId: string,
    candidate: AtomicUnitSourceDiscoveryCandidate,
    policy: ScanPolicy,
    now: Date
  ): Promise<void> {
    await this.writableCheckpoint(this.db, checkpointId, tenantId, policy)
      .set({
        cursor_completed_at: candidate.cursorAt,
        cursor_source_id: candidate.sourceId,
        last_scanned_at: now,
        last_successful_discovery_at: now,
        last_error_code: null,
        last_error_retryable: null,
        next_retry_at: null,
        // An advancing page is running (partial until scan completion). Keep unrelated
        // coverage/invalidation states and gaps; clear only this recovered discovery failure.
        coverage_state: sql`CASE WHEN coverage_state = 'failed' OR ${STRANDED_MAIL_GAP_CODE} = ANY(gap_codes)
          THEN 'partial' ELSE coverage_state END`,
        gap_codes: sql<string[]>`array_remove(gap_codes, ${SOURCE_DISCOVERY_FAILED_GAP_CODE})`,
        gap_count: sql<string>`cardinality(array_remove(gap_codes, ${SOURCE_DISCOVERY_FAILED_GAP_CODE}))`,
        // A dispatched candidate is the proof the cursor is not stuck, so the consecutive-failure
        // count restarts here. Without this reset `retry_count` is a lifetime total and cannot
        // tell a page that raises three times from the same position apart from a checkpoint that
        // has simply been alive for a long time.
        retry_count: 0,
      })
      .where(
        sql<boolean>`(
          cursor_completed_at IS NULL
          OR (cursor_completed_at, cursor_source_id) <=
             (${candidate.cursorAt}, ${candidate.sourceId}::uuid)
        )`
      )
      .execute()
  }

  private async recordCheckpointFailure(
    checkpointId: string,
    tenantId: string,
    errorCode: string,
    policy: ScanPolicy,
    now: Date
  ): Promise<void> {
    await this.writableCheckpoint(this.db, checkpointId, tenantId, policy)
      .set(checkpointFailureValues(errorCode, now, true))
      .execute()
  }

  private async recordFamilyCheckpointFailure(
    sourceFamily: string,
    tenantId: string,
    policy: ScanPolicy,
    errorCode: string,
    now: Date
  ): Promise<void> {
    const query = this.db
      .updateTable('semantic_source_admission_checkpoint')
      .set(checkpointFailureValues(errorCode, now, isRetryableFamilyDiscoveryError(errorCode)))
      .where('tenant_id', '=', tenantId)
      .where('workspace_key', '=', TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
      .where('owner_user_id', 'is', null)
      .where('source_family', '=', sourceFamily)
      .where('source_account_id', 'is', null)
      .where('external_container_id', 'is', null)
      .where('admission_policy_revision', '=', policy.revision)
      .where('admission_policy_hash', '=', policy.hash)
      .where('control_state', '=', 'active')
      .where('coverage_state', 'not in', ['invalidating', 'coverage_expanding', 'stale_reprocess_required'])
    await (policy.leaseGeneration === undefined ? query : query.where('lease_generation', '=', policy.leaseGeneration))
      .execute()
  }

  /**
   * A drained window is the moment coverage is truthful, so it is where the covered history is
   * recorded. `history_end_at` advances to the drain instant and `history_start_at` records the
   * oldest floor actually swept. `AtomicUnitSourceBackfillService` may widen that floor first for
   * a policy-driven backfill; discovery never widens it on its own.
   *
   * `current` is claimed only for an active checkpoint with no outstanding gap. A paused or
   * cancelled control state, or a gap the scan did not address — a contraction still awaiting
   * durable Atomic Unit invalidation, say — keeps the state it already had rather than being
   * overwritten with a completeness claim discovery cannot make.
   */
  private async finishScan(
    checkpointId: string,
    tenantId: string,
    scanFloorAt: Date,
    policy: ScanPolicy,
    now: Date,
    statefulChat: boolean,
    cutoff?: Date
  ): Promise<boolean> {
    const previous = await this.db.selectFrom('semantic_source_admission_checkpoint')
      .select(['history_start_at', 'source_family', 'gap_codes']).where('id', '=', checkpointId)
      .where('tenant_id', '=', tenantId).executeTakeFirst()
    const coveredStart = previous?.history_start_at && previous.history_start_at < scanFloorAt
      ? previous.history_start_at : scanFloorAt
    let requiredStart = policy.historyStartAt
    const isMail = previous?.source_family === 'email_message' || previous?.source_family === 'email_attachment'
    if (!requiredStart && policy.unboundedHistory && isMail) {
      const { findEarliestEmailIngestion } = await import('../../db/repositories/emailMessage')
      requiredStart = (await findEarliestEmailIngestion({ tenantId, trx: this.db }))?.at ?? null
    }
    const historicalCoverageIncomplete = requiredStart
      ? requiredStart.getTime() < coveredStart.getTime() : policy.unboundedHistory
    const finish = async (db: Kysely<Database>, clearStrandedMailGap: boolean) => {
      const completedGapCodes = sql<string[]>`ARRAY(
        SELECT DISTINCT code
        FROM unnest(
          gap_codes
          || CASE WHEN ${historicalCoverageIncomplete}
            THEN ARRAY[${HISTORICAL_DISCOVERY_INCOMPLETE_GAP_CODE}]::text[]
            ELSE ARRAY[]::text[]
          END
        ) AS gap(code)
        WHERE code NOT IN (
          ${SOURCE_DISCOVERY_PENDING_GAP_CODE},
          ${statefulChat || historicalCoverageIncomplete ? '' : HISTORICAL_DISCOVERY_INCOMPLETE_GAP_CODE},
          ${SOURCE_DISCOVERY_FAILED_GAP_CODE},
          ${SOURCE_DISCOVERY_CURSOR_RESET_GAP_CODE},
          ${clearStrandedMailGap ? STRANDED_MAIL_GAP_CODE : ''}
        )
        ORDER BY code
      )`
      const gapRemains = clearStrandedMailGap ? sql<boolean>`FALSE`
        : sql<boolean>`${STRANDED_MAIL_GAP_CODE} = ANY(gap_codes)`
      const writable = this.writableCheckpoint(db, checkpointId, tenantId, policy)
      const [updated] = await (statefulChat ? writable
          .where(sql<boolean>`NOT (${SOURCE_DISCOVERY_PENDING_GAP_CODE} = ANY(gap_codes))`)
          .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM public.chat_discovery_pending
            WHERE tenant_id = ${tenantId}::uuid ${cutoff ? sql`AND completed_at > ${cutoff}::timestamptz` : sql``})`) : writable)
        .set({
          scan_floor_at: statefulChat ? scanFloorAt : now,
          cursor_completed_at: null,
          cursor_source_id: null,
          last_scanned_at: now,
          last_successful_discovery_at: now,
          history_start_at: sql<Date>`LEAST(COALESCE(history_start_at, ${scanFloorAt}), ${scanFloorAt})`,
          history_end_at: sql<Date>`CASE WHEN ${gapRemains} THEN history_end_at ELSE ${now} END`,
          gap_codes: completedGapCodes,
          gap_count: sql<string>`cardinality(${completedGapCodes})`,
          last_error_code: null,
          last_error_retryable: null,
          next_retry_at: null,
          retry_count: 0,
          coverage_state: historicalCoverageIncomplete
            ? 'partial'
            : sql`CASE
                WHEN ${gapRemains} THEN 'partial'
                WHEN cardinality(${completedGapCodes}) = 0 THEN 'current'
                WHEN ${statefulChat} THEN 'partial'
                ELSE coverage_state
              END`,
        })
        .execute()
      return policy.leaseGeneration === undefined || updated?.numUpdatedRows !== 0n
    }
    if (previous?.source_family === 'email_message' && previous.gap_codes?.includes(STRANDED_MAIL_GAP_CODE)) {
      await this.withMailAdmissionLock(tenantId, async (db) => {
        const open = await new SemanticSourceOutcomeStore(db).countOpenStrandedMail({ tenantId, policyHash: policy.hash })
        await finish(db, open === 0)
      })
      return true
    }
    return finish(this.db, false)
  }
}

function mailGeneration(candidate: AtomicUnitSourceDiscoveryCandidate): StrandedMailGeneration | null {
  return candidate.sourceHash && candidate.sourceVersion
    ? { sourceId: candidate.sourceId, sourceHash: candidate.sourceHash, sourceVersion: candidate.sourceVersion }
    : null
}

async function isStrandedMail(db: Kysely<Database>, candidate: AtomicUnitSourceDiscoveryCandidate): Promise<boolean> {
  const state = await readEmailSemanticSourceWorkState(db, {
    tenantId: candidate.tenantId, sourceId: candidate.sourceId,
  })
  // An old skipped job for another source generation cannot stop the current source.
  return emailSemanticSourceWorkIsStranded({
    ...state,
    jobs: state.jobs.filter(job => job.source_hash === candidate.sourceHash &&
      job.source_version != null && String(job.source_version) === candidate.sourceVersion),
  })
}

function checkpointFailureValues(errorCode: string, now: Date, retryable: boolean) {
  const failedGapCodes = sql<string[]>`ARRAY(
    SELECT DISTINCT code
    FROM unnest(gap_codes || ARRAY[${SOURCE_DISCOVERY_FAILED_GAP_CODE}]::text[]) AS gap(code)
    ORDER BY code
  )`
  // A policy writer may install the new identity before discovery sees it. Its partial state
  // starts a new retry sequence even if the counters still describe the previous failed policy.
  const retries = sql<number>`CASE WHEN source_family = 'email_message' AND coverage_state <> 'failed'
    THEN 0 ELSE retry_count END`
  return {
    coverage_state: 'failed' as const,
    failed_count: sql<string>`failed_count + 1`,
    gap_count: sql<string>`cardinality(${failedGapCodes})`,
    gap_codes: failedGapCodes,
    retry_count: sql<number>`(${retries}) + 1`,
    last_error_code: errorCode,
    last_error_retryable: retryable,
    next_retry_at: retryable ? sql<Date | null>`CASE WHEN source_family = 'email_message' THEN
      ${now}::timestamptz + LEAST(15, 1 << LEAST((${retries}), 4)) * interval '1 minute' ELSE NULL END` : null,
    last_scanned_at: now,
    updated_at: now,
  }
}

function isPolicyLifecycleOwnedCoverageState(state: string): boolean {
  return (
    state === 'invalidating' ||
    state === 'coverage_expanding' ||
    state === 'stale_reprocess_required'
  )
}

const EMPTY_DISCOVERY_RESULT: AtomicUnitChatSourceDiscoveryResult = {
  examined: 0,
  admitted: 0,
  idempotent: 0,
  skipped: 0,
  failed: 0,
  hasMore: false,
}

function normalizeDiscoveryErrorCode(reason: unknown): string {
  if (reason === 'source_not_registered') return 'SOURCE_NOT_REGISTERED'
  if (typeof reason !== 'string') return 'SOURCE_DISCOVERY_DISPATCH_FAILED'
  const normalized = reason.trim()
  return SAFE_FAMILY_DISCOVERY_ERROR_CODE.test(normalized)
    ? normalized
    : 'SOURCE_DISCOVERY_DISPATCH_FAILED'
}

/** Persist only an internal code; exception messages can contain source/provider content. */
function discoveryDispatchErrorCode(error: unknown): string {
  if (semanticSourceInfrastructureCode(error)) return 'SOURCE_INFRASTRUCTURE_UNAVAILABLE'
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  if (typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code)) {
    return `SOURCE_DISCOVERY_DISPATCH_${code}`
  }
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{0,127}$/.test(error.message)) {
    return error.message
  }
  return 'SOURCE_DISCOVERY_DISPATCH_FAILED'
}

const SAFE_FAMILY_DISCOVERY_ERROR_CODE =
  /^(?:CHAT|EMAIL_MESSAGE|EMAIL_THREAD|EMAIL_ATTACHMENT|SOURCE)_[A-Z0-9_]{1,111}$/u

/**
 * Family discovery failures that a further attempt cannot change.
 *
 * `last_error_retryable` is the only place the checkpoint says whether waiting will help, and a
 * code recorded as retryable makes a dead family read as a busy one: the counter climbs once a
 * minute and nothing distinguishes progress from a loop. `EMAIL_MESSAGE_DISCOVERY_REPOSITORY_
 * CONTRACT_INVALID` is raised when the repository hands the adapter a page that breaks the read
 * contract, which is a property of the page, not of the moment — the same page is read again from
 * the same cursor on the next tick and raises again, as it did 5,000+ times before the cursor
 * defect behind it was found.
 *
 * The set is deliberately one code long. Every other code here would need the same proof that a
 * repeat attempt is pointless, and classifying failures wholesale is a wider decision than this
 * one; an unproven code stays retryable.
 */
const NON_RETRYABLE_FAMILY_DISCOVERY_ERROR_CODES: ReadonlySet<string> = new Set([
  'EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID',
])

function isRetryableFamilyDiscoveryError(errorCode: string): boolean {
  return !NON_RETRYABLE_FAMILY_DISCOVERY_ERROR_CODES.has(errorCode)
}

function normalizeFamilyDiscoveryErrorCode(error: unknown): string {
  if (semanticSourceInfrastructureCode(error)) return 'SOURCE_INFRASTRUCTURE_UNAVAILABLE'
  if (!error || typeof error !== 'object' || !('code' in error) || typeof error.code !== 'string') {
    return 'SOURCE_DISCOVERY_FAMILY_FAILED'
  }
  const normalized = error.code.trim().toUpperCase()
  return SAFE_FAMILY_DISCOVERY_ERROR_CODE.test(normalized)
    ? normalized
    : 'SOURCE_DISCOVERY_FAMILY_FAILED'
}

export type { ChatAdmissionPort }
