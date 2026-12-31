import {
  INBOUND_EMAIL_RULES_SCHEMA,
  INBOUND_EMAIL_SIMULATION_SCHEMA,
  INBOUND_EMAIL_SIMULATE_DEFAULT_SAMPLE,
  INBOUND_EMAIL_SIMULATE_MAX_SAMPLE,
  inboundEmailAutonomyValuesSchema,
  inboundEmailBlockingValuesSchema,
  inboundEmailImportanceValuesSchema,
  inboundEmailLeanValuesSchema,
  inboundEmailRelevanceValuesSchema,
  inboundEmailRoutingValuesSchema,
  inboundEmailRulesPatchSchema,
  inboundEmailSimulationDraftSettingsSchema,
  type InboundEmailBand,
  type InboundEmailConfidence,
  type InboundEmailNamedRef,
  type InboundEmailRuleGroupId,
  type InboundEmailRules,
  type InboundEmailRulesPatch,
  type InboundEmailSender,
  type InboundEmailSimulation,
  type InboundEmailSimulationDraftSettings,
  type InboundEmailSimulationFacts,
  type InboundEmailSimulationOutcome,
  type InboundEmailSimulationRow,
  type InboundEmailVerdict,
  type InboundEmailWindow,
} from '@sara/contracts'
import { createHash } from 'crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { countMessagesForInboundRulesRerating } from '../db/repositories/emailMessage'
import { OperationError, ValidationError } from '../utils/errors'
import {
  emailGateLaneAService,
  type EmailGateLaneAService,
  type EmailGateLaneASettings,
  type EmailGateQualificationResult,
} from './EmailGateLaneAService'
import {
  emailGateLaneBService,
  type EmailGateLaneBService,
  type EmailGateLaneBResult,
  type EmailGateLaneBSettings,
} from './EmailGateLaneBService'
import {
  emailGateLaneDService,
  type EmailGateLaneDService,
  type EmailGateLaneDResult,
  type EmailGateLaneDSettings,
} from './EmailGateLaneDService'
import {
  emailGateScopeService,
  type EmailGateScopeService,
  type EmailGateScopeSettings,
} from './EmailGateScopeService'
import { hatService, type HatService } from './HatService'

/**
 * Canonical inbound-email **rules** service.
 *
 * Backs `GET/PATCH /api/users/settings/inbound-email/rules` and
 * `POST …/rules/simulate` (spec: `docs/email-inbound/specs/ui/inbound-email-rating.md` §6, §7;
 * contract: `@sara/contracts` `inbound-email.ts`).
 *
 * What this service is:
 *
 * - a **grouping and guard layer** over the three existing gate stage services. It owns no
 *   settings of its own, writes nothing outside their `saveSettings`, and recomputes no decision.
 * - the place where the six UI groups of §6.2 are mapped onto the three `user_settings`
 *   namespaces (`email_gate_lane_a` / `_b` / `_d`) and back.
 *
 * Settings are per `(tenant_id, user_id)` and resolved from the mailbox owner (§6.4, §10.4).
 * There is no tenant-wide layer and no admin override; do not add one without a new decision.
 */

/* ------------------------------------------------------------------------------------------- *
 * Stage / group topology
 * ------------------------------------------------------------------------------------------- */

/** Contract-facing stage names. Lane names never cross this boundary (spec §3). */
export type InboundEmailStage = 'intake' | 'topic' | 'rating'

/** Which stage owns each editable group — i.e. which service persists it. */
const GROUP_STAGE: Record<InboundEmailRuleGroupId, InboundEmailStage> = {
  blocking: 'intake',
  importance: 'intake',
  relevance: 'intake',
  routing: 'topic',
  autonomy: 'rating',
  lean: 'rating',
}

/**
 * The keys each group owns, derived from the frozen contract rather than restated here, so a
 * contract change cannot silently desync the patch router or the read-only projection.
 */
const GROUP_KEYS: Record<InboundEmailRuleGroupId, readonly string[]> = {
  blocking: Object.keys(inboundEmailBlockingValuesSchema.shape),
  importance: Object.keys(inboundEmailImportanceValuesSchema.shape),
  relevance: Object.keys(inboundEmailRelevanceValuesSchema.shape),
  routing: Object.keys(inboundEmailRoutingValuesSchema.shape),
  autonomy: Object.keys(inboundEmailAutonomyValuesSchema.shape),
  lean: Object.keys(inboundEmailLeanValuesSchema.shape),
}

/** Every editable key per stage, used to work out what is left over as read-only. */
const STAGE_EDITABLE_KEYS: Record<InboundEmailStage, ReadonlySet<string>> = (() => {
  const byStage: Record<InboundEmailStage, Set<string>> = {
    intake: new Set<string>(),
    topic: new Set<string>(),
    rating: new Set<string>(),
  }
  for (const group of Object.keys(GROUP_KEYS) as InboundEmailRuleGroupId[]) {
    for (const key of GROUP_KEYS[group]) byStage[GROUP_STAGE[group]].add(key)
  }
  return byStage
})()

/* ------------------------------------------------------------------------------------------- *
 * Dependencies
 * ------------------------------------------------------------------------------------------- */

type LaneADependency = Pick<
  EmailGateLaneAService,
  | 'getSettings'
  | 'saveSettings'
  | 'getEffectiveSettings'
  | 'getDefaultSettings'
  | 'getConfigVersion'
  | 'getConfigHash'
  | 'normalizeSettings'
  | 'qualifyMessage'
>

type LaneBDependency = Pick<
  EmailGateLaneBService,
  | 'getSettings'
  | 'saveSettings'
  | 'getEffectiveSettings'
  | 'getDefaultSettings'
  | 'getConfigVersion'
  | 'getConfigHash'
  | 'normalizeSettings'
  | 'previewSemantic'
  | 'previewPrototypeEmbeddings'
>

type LaneDDependency = Pick<
  EmailGateLaneDService,
  | 'getSettings'
  | 'saveSettings'
  | 'getEffectiveSettings'
  | 'getDefaultSettings'
  | 'getConfigVersion'
  | 'getConfigHash'
  | 'normalizeSettings'
  | 'previewDecision'
>

type ScopeDependency = Pick<
  EmailGateScopeService,
  'getScope' | 'getScopeSince' | 'getScopedMessages' | 'listMailboxes'
>

type HatDependency = Pick<HatService, 'list'>

export interface InboundEmailRulesServiceDependencies {
  db: Kysely<Database>
  laneA: LaneADependency
  laneB: LaneBDependency
  laneD: LaneDDependency
  scope: ScopeDependency
  hats: HatDependency
}

export interface InboundEmailRulesIdentity {
  tenantId: string
  userId: string
}

/**
 * Raised when a save applied to some stages and then failed. Cross-stage writes cannot be one
 * transaction here — see `patchRules` — so the caller is told exactly what landed.
 */
export class InboundEmailRulesPartialWriteError extends OperationError {
  constructor(
    message: string,
    readonly appliedStages: InboundEmailStage[],
    readonly failedStage: InboundEmailStage,
    /** Not named `cause`: that would shadow the ES2022 `Error.cause` this class inherits. */
    readonly writeError: unknown
  ) {
    super(message, 'INBOUND_EMAIL_RULES_PARTIAL_WRITE', 500)
    this.name = 'InboundEmailRulesPartialWriteError'
  }
}

export class InboundEmailSimulationCursorError extends OperationError {
  constructor(message = 'The simulation pagination cursor is not valid') {
    super(message, 'INBOUND_EMAIL_INVALID_CURSOR', 400)
    this.name = 'InboundEmailSimulationCursorError'
  }
}

function encodeSimulationCursor(receivedAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ v: 1, r: receivedAt.toISOString(), i: id }), 'utf8').toString(
    'base64url'
  )
}

function decodeSimulationCursor(raw: string): { receivedAt: Date; id: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw new InboundEmailSimulationCursorError()
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InboundEmailSimulationCursorError()
  }
  const record = parsed as Record<string, unknown>
  const id = normalizeText(record.i)
  const receivedAt = new Date(String(record.r ?? ''))
  if (record.v !== 1 || !id || Number.isNaN(receivedAt.getTime())) {
    throw new InboundEmailSimulationCursorError()
  }
  return { receivedAt, id }
}

type ScopedMessage = Awaited<ReturnType<ScopeDependency['getScopedMessages']>>[number]

type StoredQualification = {
  email_id: string
  gate_decision: string | null
  trust_score?: number | null
  relevance_hint_score?: number | null
  reason_codes_json?: unknown
  trust_components_json?: unknown
  relevance_components_json?: unknown
  processed_at: Date | null
}

type StoredSemantic = {
  email_id: string
  semantic_status?: string | null
  semantic_relevance_score?: number | null
  semantic_relevance_components_json?: unknown
  best_hat_id?: string | null
  best_hat_score?: number | null
  hat_scores_json?: unknown
  route_decision?: string | null
  processed_at: Date | null
}

type StoredRating = {
  email_id: string
  decision_status: string | null
  importance_band: string | null
  urgency_band: string | null
  final_hat_id: string | null
  final_hat_score?: number | null
  importance_score?: number | null
  urgency_score?: number | null
  takeover_status?: string | null
  takeover_confidence?: number | null
  recommended_agent_id?: string | null
  takeover_reasons_json?: unknown
  decision_trace_json?: unknown
  error_json?: unknown
  processed_at: Date | null
}

/* ------------------------------------------------------------------------------------------- *
 * Pure helpers
 * ------------------------------------------------------------------------------------------- */

const WINDOW_DAYS: Record<InboundEmailWindow, number> = { '7d': 7, '30d': 30, '90d': 90 }

/**
 * `email_qualification.gate_decision` -> the one verdict plus its qualifier (spec §3).
 * A missing row is `unrated`; it is never defaulted to one of the real verdicts.
 */
export function verdictFromGateDecision(decision: string | null | undefined): {
  verdict: InboundEmailVerdict
  confidence: InboundEmailConfidence | null
} {
  switch (decision) {
    case 'keep_high':
      return { verdict: 'accepted', confidence: 'high' }
    case 'keep_normal':
      return { verdict: 'accepted', confidence: 'normal' }
    case 'keep_low':
      return { verdict: 'accepted', confidence: 'low' }
    case 'drop':
      return { verdict: 'blocked', confidence: null }
    case 'quarantine':
      return { verdict: 'held_back', confidence: null }
    case 'review_fallback':
      return { verdict: 'needs_review', confidence: null }
    default:
      return { verdict: 'unrated', confidence: null }
  }
}

function toBand(value: unknown): InboundEmailBand | null {
  return value === 'high' || value === 'normal' || value === 'low' ? value : null
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function toSender(message: ScopedMessage): InboundEmailSender {
  const raw = (message.from_addr ?? null) as Record<string, unknown> | null
  return {
    address:
      normalizeText(message.from_email_norm) ||
      normalizeText(raw?.email) ||
      normalizeText(raw?.address),
    name: normalizeText(raw?.name),
  }
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function sameOutcome(a: InboundEmailSimulationOutcome, b: InboundEmailSimulationOutcome): boolean {
  return (
    a.verdict === b.verdict &&
    a.confidence === b.confidence &&
    a.importance === b.importance &&
    a.urgency === b.urgency &&
    (a.handled_by?.id ?? null) === (b.handled_by?.id ?? null)
  )
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function objects(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is Record<string, unknown> =>
          Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
      )
    : []
}

function factors(value: unknown): Array<{ code: string; value: number | null }> {
  if (Array.isArray(value)) {
    return objects(value)
      .map((entry) => ({
        code: normalizeText(entry.code) ?? '',
        value: numberOrNull(entry.weight ?? entry.delta ?? entry.value),
      }))
      .filter((entry) => entry.code.length > 0)
  }
  if (!value || typeof value !== 'object') return []
  return Object.entries(value as Record<string, unknown>).map(([code, contribution]) => ({
    code,
    value: numberOrNull(contribution),
  }))
}

function reasonCodes(value: unknown): string[] {
  return objects(value)
    .map((entry) => normalizeText(entry.code))
    .filter((value): value is string => Boolean(value))
}

/** Bounded-parallel map. Simulation runs real stage code per message; keep the fan-out small. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++
      if (index >= items.length) return
      results[index] = await run(items[index] as T)
    }
  })
  await Promise.all(workers)
  return results
}

/* ------------------------------------------------------------------------------------------- *
 * Service
 * ------------------------------------------------------------------------------------------- */

export class InboundEmailRulesService {
  private readonly db: Kysely<Database>
  private readonly laneA: LaneADependency
  private readonly laneB: LaneBDependency
  private readonly laneD: LaneDDependency
  private readonly scope: ScopeDependency
  private readonly hats: HatDependency

  constructor(dependencies: Partial<InboundEmailRulesServiceDependencies> = {}) {
    this.db = dependencies.db ?? getDatabase()
    this.laneA = dependencies.laneA ?? emailGateLaneAService
    this.laneB = dependencies.laneB ?? emailGateLaneBService
    this.laneD = dependencies.laneD ?? emailGateLaneDService
    this.scope = dependencies.scope ?? emailGateScopeService
    this.hats = dependencies.hats ?? hatService
  }

  /* ----------------------------------------------------------------------------------------- *
   * GET /rules
   * ----------------------------------------------------------------------------------------- */

  private async assertClassificationMember(identity: InboundEmailRulesIdentity) {
    const result = await sql<{ allowed: boolean }>`SELECT EXISTS (
      SELECT 1 FROM public.user_profiles WHERE tenant_id = ${identity.tenantId}::uuid
        AND user_id = ${identity.userId}::uuid
    ) AS allowed`.execute(this.db)
    if (!result.rows[0]?.allowed) throw new OperationError('Workspace not found', 'NOT_FOUND', 404)
  }

  private async lockClassificationReasons(trx: Kysely<Database>, tenantId: string) {
    // Members can read their tenant but cannot lock it FOR UPDATE under RLS.
    // Serialize first use and appends on the same tenant without requesting write access to it.
    await trx
      .selectFrom('tenant')
      .select(sql`pg_advisory_xact_lock(hashtextextended('email_classification_reason:' || id::text, 0))`.as('locked'))
      .where('id', '=', tenantId)
      .executeTakeFirstOrThrow()
  }

  async getClassificationReasons(
    identity: InboundEmailRulesIdentity & { includeArchived?: boolean }
  ) {
    await this.assertClassificationMember(identity)
    await this.db.transaction().execute(async (trx) => {
      // Archived reasons still prevent reseeding.
      await this.lockClassificationReasons(trx, identity.tenantId)
      const existing = await trx
        .selectFrom('email_classification_reason')
        .select('id')
        .where('tenant_id', '=', identity.tenantId)
        .executeTakeFirst()
      if (existing) return
      const preferences = await trx
        .selectFrom('user_preferences')
        .select('ui_locale')
        .where('user_id', '=', identity.userId)
        .executeTakeFirst()
      const language = (preferences?.ui_locale ?? 'en').split(/[-_]/)[0]
      const translations: Record<string, string[]> = {
        de: ['Newsletter', 'Kein Interesse', 'Kunde', 'hat Frist', 'kenne ich nicht'],
        en: ['Newsletter', 'Not interested', 'Customer', 'Has a deadline', "I don't know them"],
        fr: ['Newsletter', 'Pas intéressé', 'Client', 'A une échéance', 'Je ne connais pas'],
        es: ['Newsletter', 'Sin interés', 'Cliente', 'Tiene plazo', 'No lo conozco'],
        it: ['Newsletter', 'Non mi interessa', 'Cliente', 'Ha una scadenza', 'Non lo conosco'],
      }
      await trx
        .insertInto('email_classification_reason')
        .values(
          (translations[language] ?? translations.en).map((label, index) => ({
            tenant_id: identity.tenantId,
            created_by_user_id: identity.userId,
            label,
            sort_order: index,
            archived_at: null,
          }))
        )
        .execute()
    })
    let query = this.db
      .selectFrom('email_classification_reason')
      .select(['id', 'label', 'sort_order', 'archived_at', 'created_at', 'updated_at'])
      .where('tenant_id', '=', identity.tenantId)
    if (!identity.includeArchived) query = query.where('archived_at', 'is', null)
    return {
      can_write: true,
      rows: await query.orderBy('sort_order', 'asc').orderBy('id', 'asc').execute(),
    }
  }

  async addClassificationReason(identity: InboundEmailRulesIdentity & { label: string }) {
    await this.getClassificationReasons(identity)
    await this.db.transaction().execute(async (trx) => {
      await this.lockClassificationReasons(trx, identity.tenantId)
      const last = await trx
        .selectFrom('email_classification_reason')
        .select('sort_order')
        .where('tenant_id', '=', identity.tenantId)
        .orderBy('sort_order', 'desc')
        .executeTakeFirst()
      await trx
        .insertInto('email_classification_reason')
        .values({
          tenant_id: identity.tenantId,
          created_by_user_id: identity.userId,
          label: identity.label.trim(),
          sort_order: (last?.sort_order ?? -1) + 1,
          archived_at: null,
        })
        .execute()
    })
    return this.getClassificationReasons({ ...identity, includeArchived: true })
  }

  async patchClassificationReason(
    identity: InboundEmailRulesIdentity & {
      reasonId: string
      patch: { label?: string; sort_order?: number; archived?: boolean }
    }
  ) {
    await this.assertClassificationMember(identity)
    const updated = await this.db
      .updateTable('email_classification_reason')
      .set({
        ...(identity.patch.label !== undefined ? { label: identity.patch.label.trim() } : {}),
        ...(identity.patch.sort_order !== undefined
          ? { sort_order: identity.patch.sort_order }
          : {}),
        ...(identity.patch.archived !== undefined
          ? { archived_at: identity.patch.archived ? new Date() : null }
          : {}),
        updated_at: new Date(),
      })
      .where('tenant_id', '=', identity.tenantId)
      .where('id', '=', identity.reasonId)
      .returning('id')
      .executeTakeFirst()
    if (!updated) throw new OperationError('Reason not found', 'NOT_FOUND', 404)
    return this.getClassificationReasons({ ...identity, includeArchived: true })
  }

  async listClassificationRules(
    identity: InboundEmailRulesIdentity & { limit: number; offset: number }
  ) {
    await this.assertClassificationMember(identity)
    const query = this.db
      .selectFrom('email_classification_rule')
      .where('tenant_id', '=', identity.tenantId)
      .where('user_id', '=', identity.userId)
      .where('status', 'in', ['active', 'revoked'])
    const [rows, count] = await Promise.all([
      query
        .selectAll()
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(identity.limit)
        .offset(identity.offset)
        .execute(),
      query.select(this.db.fn.countAll<string>().as('total')).executeTakeFirstOrThrow(),
    ])
    const total = Number(count.total)
    return {
      can_write: true,
      rows,
      total,
      limit: identity.limit,
      offset: identity.offset,
      has_more: identity.offset + rows.length < total,
    }
  }

  async undoClassificationRule(identity: InboundEmailRulesIdentity & { ruleId: string }) {
    await this.assertClassificationMember(identity)
    const rule = await this.db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom('email_classification_rule')
        .selectAll()
        .where('tenant_id', '=', identity.tenantId)
        .where('user_id', '=', identity.userId)
        .where('id', '=', identity.ruleId)
        .where('status', 'in', ['active', 'revoked'])
        .forUpdate()
        .executeTakeFirst()
      if (!current) throw new OperationError('Rule not found', 'NOT_FOUND', 404)
      if (current.status === 'revoked') return current
      return trx
        .updateTable('email_classification_rule')
        .set({ status: 'revoked', revoked_at: new Date(), actor_user_id: identity.userId })
        .where('tenant_id', '=', identity.tenantId)
        .where('user_id', '=', identity.userId)
        .where('id', '=', identity.ruleId)
        .returningAll()
        .executeTakeFirstOrThrow()
    })
    return { can_write: true, rule }
  }

  async getRules(identity: InboundEmailRulesIdentity): Promise<InboundEmailRules> {
    const [intake, topic, rating] = await this.readEffectiveSettings(identity)
    const [mailboxes, rerateEstimate] = await Promise.all([
      this.scope.listMailboxes(identity),
      this.countMessagesASaveWouldRerate(identity),
    ])

    return {
      schema: INBOUND_EMAIL_RULES_SCHEMA,
      values: this.toGroups(intake, topic, rating),
      defaults: this.toGroups(
        this.laneA.getDefaultSettings(),
        this.laneB.getDefaultSettings(),
        this.laneD.getDefaultSettings()
      ),
      read_only: this.toReadOnly(intake, topic, rating),
      configuration: [
        {
          stage: 'intake',
          config_hash: this.laneA.getConfigHash(intake),
          config_version: this.laneA.getConfigVersion(),
        },
        {
          stage: 'topic',
          config_hash: this.laneB.getConfigHash(topic),
          config_version: this.laneB.getConfigVersion(),
        },
        {
          stage: 'rating',
          config_hash: this.laneD.getConfigHash(rating),
          config_version: this.laneD.getConfigVersion(),
        },
      ],
      rerate_estimate: rerateEstimate,
      mailbox: { connected: mailboxes.length > 0, count: mailboxes.length },
    }
  }

  /* ----------------------------------------------------------------------------------------- *
   * PATCH /rules
   * ----------------------------------------------------------------------------------------- */

  /**
   * Partial per group, strict per key. Everything is validated before anything is written.
   *
   * **Partial-write decision.** A patch spanning groups owned by different stages needs two or
   * three `saveSettings` calls, one per `user_settings` namespace, and there is no cross-service
   * transaction to wrap them in (each lane service owns its own writes; reaching into
   * `user_settings` here to make one transaction is exactly the coupling this surface must not
   * introduce). The window is therefore closed as far as it can be and then disclosed:
   *
   * 1. the whole patch is parsed and range-checked first, so a rejected value never writes
   *    anything at all — the only remaining failure mode is an infrastructure failure mid-write;
   * 2. writes are sequenced `intake -> topic -> rating` and abort on the first failure, so the
   *    state left behind is always a prefix of the requested change, never an interleaving;
   * 3. every stage's namespace is written atomically by its own service, so no single stage is
   *    left half-applied, and each stage stamps its own `config_hash` and is re-claimed
   *    independently by the runtime — a prefix is a coherent runtime state, not a corrupt one;
   * 4. if a write fails, `InboundEmailRulesPartialWriteError` names the stages that were applied
   *    and the stage that failed, so the caller can tell the user what was saved.
   */
  async patchRules(
    input: InboundEmailRulesIdentity & { patch: unknown }
  ): Promise<InboundEmailRules> {
    const patch = this.parsePatch(input.patch)
    const identity = { tenantId: input.tenantId, userId: input.userId }
    const [intake, topic, rating] = await this.readEffectiveSettings(identity)

    const stagePatches = this.splitPatchByStage(patch)
    this.assertWithinLaneBounds(
      'intake',
      this.laneA.normalizeSettings({ ...intake, ...stagePatches.intake }),
      stagePatches.intake
    )
    this.assertWithinLaneBounds(
      'topic',
      this.laneB.normalizeSettings({ ...topic, ...stagePatches.topic }),
      stagePatches.topic
    )
    this.assertWithinLaneBounds(
      'rating',
      this.laneD.normalizeSettings({ ...rating, ...stagePatches.rating }),
      stagePatches.rating
    )

    const applied: InboundEmailStage[] = []
    const writes: Array<{ stage: InboundEmailStage; write: () => Promise<unknown> }> = [
      {
        stage: 'intake',
        write: () =>
          this.laneA.saveSettings({
            ...identity,
            settings: stagePatches.intake as Partial<EmailGateLaneASettings>,
          }),
      },
      {
        stage: 'topic',
        write: () =>
          this.laneB.saveSettings({
            ...identity,
            settings: stagePatches.topic as Partial<EmailGateLaneBSettings>,
          }),
      },
      {
        stage: 'rating',
        write: () =>
          this.laneD.saveSettings({
            ...identity,
            settings: stagePatches.rating as Partial<EmailGateLaneDSettings>,
          }),
      },
    ]

    for (const { stage, write } of writes) {
      if (Object.keys(stagePatches[stage]).length === 0) continue
      try {
        await write()
      } catch (error) {
        throw new InboundEmailRulesPartialWriteError(
          `Inbound email rules were only partially saved: ${
            applied.length > 0 ? applied.join(', ') : 'no stage'
          } applied, ${stage} failed`,
          applied,
          stage,
          error
        )
      }
      applied.push(stage)
    }

    return this.getRules(identity)
  }

  /* ----------------------------------------------------------------------------------------- *
   * POST /rules/simulate
   * ----------------------------------------------------------------------------------------- */

  /**
   * Non-persisting before/after over a sample of recent inbound mail (§6.3).
   *
   * `before` comes from the stored rows — what the runtime actually decided. `after` comes from
   * the non-persisting stage previews under the patched settings. Each message runs through the
   * canonical Intake -> Topic -> Rating implementations in memory: Topic receives the new Intake
   * result, and Rating receives both upstream results. Topic prototype embeddings are prepared
   * once per page without writing their lazy cache. A failed row remains in the response with a
   * stable content-safe availability code and no `after` value; it is never dropped or guessed.
   */
  async simulate(
    input: InboundEmailRulesIdentity & {
      patch?: unknown
      draftSettings?: unknown
      window?: InboundEmailWindow
      sampleSize?: number
      cursor?: string
      draftFingerprint?: string
    }
  ): Promise<InboundEmailSimulation> {
    const draft = input.draftSettings === undefined ? null : this.parseDraft(input.draftSettings)
    const patch = draft ? ({} as InboundEmailRulesPatch) : this.parsePatch(input.patch ?? {})
    const identity = { tenantId: input.tenantId, userId: input.userId }
    const windowKey: InboundEmailWindow = input.window ?? '7d'
    const sampleSize = Math.min(
      Math.max(Math.trunc(input.sampleSize ?? INBOUND_EMAIL_SIMULATE_DEFAULT_SAMPLE), 1),
      INBOUND_EMAIL_SIMULATE_MAX_SAMPLE
    )

    const requested = draft ? this.requestedGroupsForDraft(draft) : this.requestedGroups(patch)
    const stagePatches = this.splitPatchByStage(patch)
    if (draft?.intake) Object.assign(stagePatches.intake, draft.intake)
    if (draft?.topic) Object.assign(stagePatches.topic, draft.topic)
    if (draft?.rating) Object.assign(stagePatches.rating, draft.rating)
    const [intake, topic, rating] = await this.readEffectiveSettings(identity)
    this.assertWithinLaneBounds(
      'intake',
      this.laneA.normalizeSettings({ ...intake, ...stagePatches.intake }),
      stagePatches.intake
    )
    this.assertWithinLaneBounds(
      'topic',
      this.laneB.normalizeSettings({ ...topic, ...stagePatches.topic }),
      stagePatches.topic
    )
    this.assertWithinLaneBounds(
      'rating',
      this.laneD.normalizeSettings({ ...rating, ...stagePatches.rating }),
      stagePatches.rating
    )

    const patchedIntake = this.laneA.getEffectiveSettings(
      this.laneA.normalizeSettings({ ...intake, ...stagePatches.intake })
    )
    const patchedTopic = this.laneB.getEffectiveSettings(
      this.laneB.normalizeSettings({ ...topic, ...stagePatches.topic })
    )
    const patchedRating = this.laneD.getEffectiveSettings(
      this.laneD.normalizeSettings({ ...rating, ...stagePatches.rating })
    )
    const draftFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          window: windowKey,
          intake: patchedIntake,
          topic: patchedTopic,
          rating: patchedRating,
        })
      )
      .digest('hex')
    if (input.cursor && input.draftFingerprint !== draftFingerprint) {
      throw new InboundEmailSimulationCursorError(
        'The simulation cursor does not match the current draft'
      )
    }

    const scope = await this.buildSampleScope(identity, windowKey)
    const since = this.scope.getScopeSince(scope)
    const resolvedWindow = {
      key: windowKey,
      from: (since ?? new Date(Date.now() - WINDOW_DAYS[windowKey] * 86_400_000)).toISOString(),
      to: new Date().toISOString(),
    }

    const allMessages = await this.scope.getScopedMessages({ ...identity, scope })
    let pageStart = 0
    if (input.cursor) {
      const decoded = decodeSimulationCursor(input.cursor)
      const index = allMessages.findIndex(
        (message) =>
          message.id === decoded.id &&
          message.received_at instanceof Date &&
          message.received_at.getTime() === decoded.receivedAt.getTime()
      )
      if (index < 0) throw new InboundEmailSimulationCursorError()
      pageStart = index + 1
    }
    const sample = allMessages.slice(pageStart, pageStart + sampleSize)
    const hasMore = pageStart + sample.length < allMessages.length
    const last = sample[sample.length - 1]
    const nextCursor =
      hasMore && last?.received_at instanceof Date
        ? encodeSimulationCursor(last.received_at, last.id)
        : null
    if (sample.length === 0) {
      return {
        schema: INBOUND_EMAIL_SIMULATION_SCHEMA,
        window: resolvedWindow,
        sample_size: 0,
        changed_count: 0,
        rows: [],
        next_cursor: null,
        draft_fingerprint: draftFingerprint,
        simulated_groups: [],
        unsupported_groups: requested.map((group) => ({ group, reason: 'no_sample' as const })),
      }
    }

    const ids = sample.map((message) => message.id)
    const [qualifications, semantics, ratings, hats] = await Promise.all([
      this.loadStoredQualifications(identity.tenantId, ids),
      this.loadStoredSemantics(identity.tenantId, ids),
      this.loadStoredRatings(identity.tenantId, ids),
      this.hats.list(identity.tenantId),
    ])
    const hatNames = new Map(hats.map((hat) => [hat.id, hat.name]))
    const prototypeState = await this.laneB
      .previewPrototypeEmbeddings({
        tenantId: identity.tenantId,
        settings: patchedTopic,
      })
      .catch(() => null)

    const simulated = await mapWithConcurrency(sample, 4, async (message) => {
      const before = this.toStoredOutcome(
        qualifications.get(message.id),
        ratings.get(message.id),
        hatNames
      )
      const beforeFacts = this.toSimulationFacts(
        qualifications.get(message.id),
        semantics.get(message.id),
        ratings.get(message.id),
        hatNames
      )
      let activeStage: 'intake' | 'topic' | 'rating' = 'intake'
      try {
        const qualified = await this.laneA.qualifyMessage({
          ...identity,
          messageId: message.id,
          settings: patchedIntake,
        })
        activeStage = 'topic'
        if (!prototypeState) throw new Error('topic preview unavailable')
        const semantic = await this.laneB.previewSemantic({
          ...identity,
          messageId: message.id,
          settings: patchedTopic,
          laneAOverride: qualified,
          allowPrototypeWrites: false,
          prototypeStateOverride: prototypeState,
        })
        if (!['complete', 'skipped'].includes(semantic.semantic_status)) {
          throw new Error('topic preview unavailable')
        }
        activeStage = 'rating'
        const decided = await this.laneD.previewDecision({
          ...identity,
          messageId: message.id,
          settings: patchedRating,
          scope,
          laneAOverride: qualified,
          laneBOverride: semantic,
        })
        const mapped = verdictFromGateDecision(qualified.gate_decision)
        const after: InboundEmailSimulationOutcome = {
          verdict: mapped.verdict,
          confidence: mapped.confidence,
          importance:
            decided.decision_status === 'complete' ? toBand(decided.importance_band) : null,
          urgency: decided.decision_status === 'complete' ? toBand(decided.urgency_band) : null,
          handled_by:
            decided.decision_status === 'complete'
              ? this.toHandledBy(decided.final_hat_id, hatNames)
              : null,
        }

        const row: InboundEmailSimulationRow = {
          id: message.id,
          received_at: toIso(message.received_at),
          sender: toSender(message),
          subject: normalizeText(message.subject),
          before,
          after,
          before_facts: beforeFacts,
          after_facts: this.toSimulationFacts(qualified, semantic, decided, hatNames),
          availability: { status: 'complete', stage: null, reason: null },
          changed: !sameOutcome(before, after),
        }
        return row
      } catch {
        // Detailed provider/parser errors stay server-side; the settings response exposes only a
        // stable content-safe code and never a raw exception message.
        return {
          id: message.id,
          received_at: toIso(message.received_at),
          sender: toSender(message),
          subject: normalizeText(message.subject),
          before,
          after: null,
          before_facts: beforeFacts,
          after_facts: null,
          availability: {
            status: 'unavailable' as const,
            stage: activeStage,
            reason: 'stage_unavailable' as const,
          },
          changed: false,
        }
      }
    })
    const rows: InboundEmailSimulationRow[] = simulated
    const anyComplete = rows.some((row) => row.availability.status === 'complete')

    return {
      schema: INBOUND_EMAIL_SIMULATION_SCHEMA,
      window: resolvedWindow,
      sample_size: rows.length,
      changed_count: rows.filter((row) => row.changed).length,
      rows,
      next_cursor: nextCursor,
      draft_fingerprint: draftFingerprint,
      simulated_groups: anyComplete ? requested : [],
      unsupported_groups: anyComplete
        ? []
        : requested.map((group) => ({ group, reason: 'stage_unavailable' as const })),
    }
  }

  /* ----------------------------------------------------------------------------------------- *
   * Internals
   * ----------------------------------------------------------------------------------------- */

  private async readEffectiveSettings(
    identity: InboundEmailRulesIdentity
  ): Promise<[EmailGateLaneASettings, EmailGateLaneBSettings, EmailGateLaneDSettings]> {
    const [intake, topic, rating] = await Promise.all([
      this.laneA.getSettings(identity),
      this.laneB.getSettings(identity),
      this.laneD.getSettings(identity),
    ])
    return [
      this.laneA.getEffectiveSettings(intake),
      this.laneB.getEffectiveSettings(topic),
      this.laneD.getEffectiveSettings(rating),
    ]
  }

  private toGroups(
    intake: EmailGateLaneASettings,
    topic: EmailGateLaneBSettings,
    rating: EmailGateLaneDSettings
  ): InboundEmailRules['values'] {
    return {
      blocking: {
        trust_drop_threshold: intake.trust_drop_threshold,
        trust_quarantine_threshold: intake.trust_quarantine_threshold,
        rspamd_score_multiplier: intake.rspamd_score_multiplier,
        rspamd_soft_reject_penalty: intake.rspamd_soft_reject_penalty,
        rspamd_add_header_penalty: intake.rspamd_add_header_penalty,
        rspamd_reject_penalty: intake.rspamd_reject_penalty,
      },
      importance: {
        relevance_keep_high_threshold: intake.relevance_keep_high_threshold,
        relevance_keep_normal_threshold: intake.relevance_keep_normal_threshold,
      },
      relevance: {
        reply_thread_relevance_bonus: intake.reply_thread_relevance_bonus,
        known_correspondent_trust_bonus: intake.known_correspondent_trust_bonus,
      },
      routing: {
        route_priority_threshold: topic.route_priority_threshold,
        route_normal_threshold: topic.route_normal_threshold,
        route_hold_threshold: topic.route_hold_threshold,
      },
      autonomy: {
        ai_takeover_enabled: rating.ai_takeover_enabled,
        ai_takeover_min_confidence: rating.ai_takeover_min_confidence,
      },
      lean: {
        lane_a_trust_weight: rating.lane_a_trust_weight,
        lane_a_relevance_weight: rating.lane_a_relevance_weight,
        lane_b_semantic_weight: rating.lane_b_semantic_weight,
        relationship_weight: rating.relationship_weight,
        sent_volume_weight: rating.sent_volume_weight,
        thread_reciprocity_weight: rating.thread_reciprocity_weight,
      },
    }
  }

  /**
   * Everything a stage stores that this surface does not offer to change (§6.2). Keys are
   * prefixed with the stage because three namespaces each carry `preview_limit` and `enabled`.
   *
   * Deliberate superset: the spec lists the read-only keys by name, but this projection emits
   * *every* non-editable key of each namespace instead of that literal list. A key that is
   * neither editable nor shown would be a value the runtime uses and the user cannot see, which
   * is the one thing §1 forbids; and a new lane setting then appears here instead of vanishing.
   */
  private toReadOnly(
    intake: EmailGateLaneASettings,
    topic: EmailGateLaneBSettings,
    rating: EmailGateLaneDSettings
  ): Record<string, unknown> {
    const readOnly: Record<string, unknown> = {}
    const collect = (stage: InboundEmailStage, settings: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(settings)) {
        if (STAGE_EDITABLE_KEYS[stage].has(key)) continue
        readOnly[`${stage}.${key}`] = value
      }
    }
    collect('intake', intake as unknown as Record<string, unknown>)
    collect('topic', topic as unknown as Record<string, unknown>)
    collect('rating', rating as unknown as Record<string, unknown>)
    return readOnly
  }

  /**
   * Strict parse against the frozen contract. Unknown keys are **rejected**, not ignored: that
   * rejection is what keeps the operational keys of §6.2 unwritable through this surface, so it
   * is a security property, not input hygiene. It applies to `simulate` as well — otherwise the
   * simulate body would be an unguarded second door into the same settings.
   */
  private parsePatch(patch: unknown): InboundEmailRulesPatch {
    const parsed = inboundEmailRulesPatchSchema.safeParse(patch)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new ValidationError(
        `Invalid inbound email rules patch: ${issue?.path.join('.') || '(root)'} ${
          issue?.message || 'is not accepted'
        }`,
        issue?.path.join('.')
      )
    }
    return parsed.data
  }

  private parseDraft(draft: unknown): InboundEmailSimulationDraftSettings {
    const parsed = inboundEmailSimulationDraftSettingsSchema.safeParse(draft)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new ValidationError(
        `Invalid inbound email simulation draft: ${issue?.path.join('.') || '(root)'} ${
          issue?.message || 'is not accepted'
        }`,
        issue?.path.join('.')
      )
    }
    return parsed.data
  }

  private requestedGroupsForDraft(
    draft: InboundEmailSimulationDraftSettings
  ): InboundEmailRuleGroupId[] {
    const groups: InboundEmailRuleGroupId[] = []
    if (draft.intake) groups.push('blocking', 'importance', 'relevance')
    if (draft.topic) groups.push('routing')
    if (draft.rating) groups.push('autonomy', 'lean')
    return groups
  }

  private requestedGroups(patch: InboundEmailRulesPatch): InboundEmailRuleGroupId[] {
    return (Object.keys(GROUP_STAGE) as InboundEmailRuleGroupId[]).filter((group) => {
      const values = patch[group]
      return Boolean(values) && Object.keys(values as object).length > 0
    })
  }

  private splitPatchByStage(
    patch: InboundEmailRulesPatch
  ): Record<InboundEmailStage, Record<string, unknown>> {
    const byStage: Record<InboundEmailStage, Record<string, unknown>> = {
      intake: {},
      topic: {},
      rating: {},
    }
    for (const group of Object.keys(GROUP_STAGE) as InboundEmailRuleGroupId[]) {
      const values = patch[group]
      if (!values) continue
      Object.assign(byStage[GROUP_STAGE[group]], values)
    }
    return byStage
  }

  /**
   * Range check by round-trip through the owning lane's own `normalizeSettings`, rather than a
   * second copy of the bounds. Every numeric key in these namespaces is `clamp`ed there to the
   * same range `laneASettingsSchema` / `laneBSettingsSchema` / `laneDSettingsSchema` in
   * `routes/settings-email-gate.ts` enforce (those consts are not exported, so they cannot be
   * imported without editing that file). If normalization moved the value, it was out of range.
   */
  private assertWithinLaneBounds(
    stage: InboundEmailStage,
    // `object`, not `Record<string, unknown>`: the lane settings are declared as interfaces, and
    // an interface has no implicit index signature.
    normalized: object,
    requested: Record<string, unknown>
  ): void {
    const effective = normalized as Record<string, unknown>
    for (const [key, value] of Object.entries(requested)) {
      if (effective[key] !== value) {
        throw new ValidationError(
          `Value out of range for ${stage} rule "${key}": ${String(value)} is not accepted`,
          key
        )
      }
    }
  }

  /**
   * The re-rating count of §6.3, measured against the mechanism that actually causes it:
   * `heartbeat_claim_gate_lease` re-claims a message when `gate_config_hash IS DISTINCT FROM` the
   * combined hash, restricted to `direction='inbound' AND spam_state='done'`; discovery adds
   * `deleted_at IS NULL AND sync_state='active'` (`heartbeat/lanes/emailGateLane.ts`). Any save
   * changes the combined hash, so every already-processed message — one that carries a
   * `gate_config_hash` — is re-claimed. One indexed count; `null` on any failure, because the
   * contract says the UI then discloses re-rating without a number and must never show a wrong
   * one (or a zero) in its place.
   */
  private async countMessagesASaveWouldRerate(
    identity: InboundEmailRulesIdentity
  ): Promise<number | null> {
    try {
      const row = await countMessagesForInboundRulesRerating(
        { tenantId: identity.tenantId, trx: this.db }, identity.userId
      )

      const count = Number(row?.count ?? Number.NaN)
      return Number.isFinite(count) && count >= 0 ? Math.trunc(count) : null
    } catch {
      return null
    }
  }

  /**
   * Recent inbound mail for this user in the window. The user's own gate scope supplies provider,
   * mailbox and spam-state filters so the sample matches what they already look at; the window,
   * direction and freshness filter are fixed by this surface. `getScopedMessages` clamps
   * `max_emails` to a minimum of 100, so the sample is sliced by the caller afterwards.
   */
  private async buildSampleScope(
    identity: InboundEmailRulesIdentity,
    window: InboundEmailWindow
  ): Promise<EmailGateScopeSettings> {
    const scope = await this.scope.getScope(identity)
    return {
      ...scope,
      window,
      direction: 'inbound',
      only_stale: false,
      // The API still returns at most 50 rows per page. This bounded read supplies cursor pages
      // without changing the scope service's canonical query or persistence behavior.
      max_emails: 1000,
    }
  }

  private async loadStoredQualifications(
    tenantId: string,
    ids: string[]
  ): Promise<Map<string, StoredQualification>> {
    if (ids.length === 0) return new Map()
    const rows = await this.db
      .selectFrom('email_qualification')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('email_id', 'in', ids)
      .orderBy('processed_at', 'desc')
      .execute()
    return this.latestByEmailId(rows as unknown as StoredQualification[])
  }

  private async loadStoredSemantics(
    tenantId: string,
    ids: string[]
  ): Promise<Map<string, StoredSemantic>> {
    if (ids.length === 0) return new Map()
    const rows = await this.db
      .selectFrom('email_semantic')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('email_id', 'in', ids)
      .orderBy('processed_at', 'desc')
      .execute()
    return this.latestByEmailId(rows as unknown as StoredSemantic[])
  }

  private async loadStoredRatings(
    tenantId: string,
    ids: string[]
  ): Promise<Map<string, StoredRating>> {
    if (ids.length === 0) return new Map()
    const rows = await this.db
      .selectFrom('email_lane_d_result')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('email_id', 'in', ids)
      .orderBy('processed_at', 'desc')
      .execute()
    return this.latestByEmailId(rows as unknown as StoredRating[])
  }

  private latestByEmailId<T extends { email_id: string }>(rows: T[]): Map<string, T> {
    const latest = new Map<string, T>()
    for (const row of rows) if (!latest.has(row.email_id)) latest.set(row.email_id, row)
    return latest
  }

  private toSimulationFacts(
    qualification: StoredQualification | EmailGateQualificationResult | undefined,
    semantic: StoredSemantic | EmailGateLaneBResult | undefined,
    rating: StoredRating | EmailGateLaneDResult | undefined,
    hatNames: Map<string, string>
  ): InboundEmailSimulationFacts {
    const gateDecision = qualification?.gate_decision
    const intakeOutcome = verdictFromGateDecision(gateDecision)
    const semanticStatus = normalizeText(semantic?.semantic_status)
    const ratingStatus = normalizeText(rating?.decision_status)
    const hatScores = objects(semantic?.hat_scores_json)
    const topicCandidates = hatScores.flatMap((candidate) => {
      const id = normalizeText(candidate.hat_id)
      if (!id) return []
      const name = normalizeText(candidate.hat_name) ?? hatNames.get(id)
      return name ? [{ hat: { id, name }, score: numberOrNull(candidate.score) }] : []
    })
    const bestHatId = normalizeText(semantic?.best_hat_id)
    const bestHatName = bestHatId
      ? (hatNames.get(bestHatId) ??
        topicCandidates.find((item) => item.hat.id === bestHatId)?.hat.name)
      : null
    const routeComponents =
      semantic?.semantic_relevance_components_json &&
      typeof semantic.semantic_relevance_components_json === 'object'
        ? (semantic.semantic_relevance_components_json as Record<string, unknown>).route_components
        : null
    const takeoverReasons = reasonCodes(rating?.takeover_reasons_json)
    const ratingComplete = ratingStatus === 'complete'

    return {
      intake: {
        status: qualification ? 'complete' : 'missing',
        trust_score: numberOrNull(qualification?.trust_score),
        relevance_score: numberOrNull(qualification?.relevance_hint_score),
        verdict: intakeOutcome.verdict,
        confidence: intakeOutcome.confidence,
        reasons: reasonCodes(qualification?.reason_codes_json),
        trust_factors: factors(qualification?.trust_components_json),
        relevance_factors: factors(qualification?.relevance_components_json),
      },
      topic: {
        status: !semantic
          ? 'missing'
          : semanticStatus === 'complete'
            ? 'complete'
            : semanticStatus === 'skipped'
              ? 'skipped'
              : semanticStatus === 'unavailable' || semanticStatus === 'pending_retry'
                ? 'unavailable'
                : 'incomplete',
        score: numberOrNull(semantic?.semantic_relevance_score),
        best_match: bestHatId && bestHatName ? { id: bestHatId, name: bestHatName } : null,
        candidates: topicCandidates,
        route_decision: normalizeText(semantic?.route_decision),
        reasons: factors(routeComponents),
      },
      rating: {
        status: !rating
          ? 'missing'
          : ratingComplete
            ? 'complete'
            : ratingStatus === 'skipped'
              ? 'skipped'
              : ratingStatus === 'unavailable'
                ? 'unavailable'
                : rating?.error_json
                  ? 'failed'
                  : 'incomplete',
        importance: {
          band: ratingComplete ? toBand(rating?.importance_band) : null,
          score: ratingComplete ? numberOrNull(rating?.importance_score) : null,
        },
        urgency: {
          band: ratingComplete ? toBand(rating?.urgency_band) : null,
          score: ratingComplete ? numberOrNull(rating?.urgency_score) : null,
        },
        handled_by: ratingComplete ? this.toHandledBy(rating?.final_hat_id, hatNames) : null,
        handled_by_score: ratingComplete ? numberOrNull(rating?.final_hat_score) : null,
        takeover: rating
          ? {
              status: normalizeText(rating.takeover_status) ?? 'none',
              confidence: numberOrNull(rating.takeover_confidence),
              agent_id: normalizeText(rating.recommended_agent_id),
              reasons: takeoverReasons,
            }
          : null,
        reasons: takeoverReasons,
      },
    }
  }

  /** `before`: what the runtime actually decided, read from the stored rows only. */
  private toStoredOutcome(
    qualification: StoredQualification | undefined,
    rating: StoredRating | undefined,
    hatNames: Map<string, string>
  ): InboundEmailSimulationOutcome {
    const { verdict, confidence } = verdictFromGateDecision(qualification?.gate_decision)
    const rated = rating && rating.decision_status === 'complete' ? rating : undefined
    return {
      verdict,
      confidence,
      importance: toBand(rated?.importance_band),
      urgency: toBand(rated?.urgency_band),
      handled_by: rated ? this.toHandledBy(rated.final_hat_id, hatNames) : null,
    }
  }

  /**
   * Ids are resolved to display names server-side (§7). An id whose hat no longer exists resolves
   * to `null` rather than to the raw id: machine values are never display text, and
   * `inboundEmailNamedRefSchema` has no way to carry "id present, name unresolvable".
   */
  private toHandledBy(
    hatId: string | null | undefined,
    hatNames: Map<string, string>
  ): InboundEmailNamedRef | null {
    if (!hatId) return null
    const name = hatNames.get(hatId)
    return name ? { id: hatId, name } : null
  }
}

export const inboundEmailRulesService = new InboundEmailRulesService()
