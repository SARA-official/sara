import { readPreferenceHead, readPreferenceHeads } from '../../db/repositories/atomicUnitSmallLists'
import type { ChatMemoryPassAuthority } from '../chat/memory-pass/ChatMemoryPassAuthority'
import type { Kysely } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import { TenantAccessService } from '../TenantAccessService'
import { readOncePerSnapshot, snapshotReadKey } from './snapshotReadOnce'

import {
  ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS,
} from './policies/AtomicUnitAuthorityPolicy'

export const KNOWLEDGE_PREFERENCE_PRECEDENCE = Object.freeze([
  'safety_and_permissions', 'owner_sara_settings', 'user_preferences',
  'weekly_priorities', 'chat_defaults', 'sara_working_notes',
] as const)

export type KnowledgePreferenceDimension = 'communication' | 'terminology' | 'scheduling'

export interface RememberUserPreferenceInput {
  readonly memoryPass?: ChatMemoryPassAuthority
  readonly memoryTargetUnitId?: string
  readonly tenantId: string
  readonly userId: string
  readonly threadId: string
  readonly turnId: string
  readonly runId: string
  readonly sourceMessageId: string
  readonly currentUserMessageId?: string
  readonly sourceQuote: string
  readonly sourceStart?: number
  readonly dimension: KnowledgePreferenceDimension
  readonly weeklyPriority?: boolean
}

export interface CurrentKnowledgePreferenceItem {
  readonly unit_id: string
  readonly label_key: string
  readonly sentence: string
  readonly observed_at: string
  readonly valid_until: string | null
  readonly lineage: unknown
}

export interface CurrentKnowledgePreferenceRead {
  readonly preferences: readonly CurrentKnowledgePreferenceItem[]
  readonly weekly_priorities: readonly CurrentKnowledgePreferenceItem[]
  readonly complete: boolean
  readonly omitted_count: number
  readonly inactive_count?: number
  readonly limitations: readonly string[]
  /** Readable history only; never an applied response instruction. */
  readonly last_expired_weekly_priority?: CurrentKnowledgePreferenceItem | null
  readonly expired_weekly_priorities?: readonly CurrentKnowledgePreferenceItem[]
}

/** Per-turn DATA projection. The governed read remains the complete source-of-record prefix. */
export function activeUserResponseInstructions(input: CurrentKnowledgePreferenceRead) {
  const instruction = ({ unit_id, label_key, sentence, observed_at, valid_until }: CurrentKnowledgePreferenceItem) => ({
    unit_id, label_key, instruction: sentence, observed_at, valid_until,
  })
  return {
    type: 'active_user_response_instructions' as const,
    status: input.complete && input.omitted_count === 0 ? 'available' as const : 'partial' as const,
    authority: 'user_explicit' as const,
    apply_to: 'response_organization_and_style' as const,
    precedence: {
      below: ['safety_and_permissions', 'owner_sara_settings'] as const,
      above: ['chat_defaults', 'sara_working_notes'] as const,
    },
    permission_effect: 'never_grants_permissions_or_changes_safety' as const,
    preferences: input.preferences.map(instruction),
    weekly_priorities: {
      effect: 'rank_and_order_valid_suggestions_only' as const,
      items: input.weekly_priorities.map(instruction),
    },
    completeness: {
      complete: input.complete,
      omitted_count: input.omitted_count,
      limitations: [...input.limitations],
    },
  }
}

export function renderActiveUserResponseInstructionTail(
  activeInstructions: Record<string, unknown>,
  currentMemoryContext: Record<string, unknown>
): string {
  if (currentMemoryContext.format === 'compact_memory_v1') {
    const items = currentMemoryContext.items as { ref: string; part: string }[] | undefined
    const selected = new Set((items ?? []).filter(item => ['preferences', 'priorities'].includes(item.part)).map(item => item.ref))
    const compact = (values: unknown) => (Array.isArray(values) ? values : [])
      .filter(item => selected.has(item.unit_id)).map(item => ({ unit_id: item.unit_id, label_key: item.label_key,
        instruction: String(item.instruction) }))
    const preferences = compact(activeInstructions.preferences)
    const weekly = activeInstructions.weekly_priorities as { items?: unknown } | undefined
    const instructions = { type: 'active_user_response_instructions', authority: 'user_explicit',
      apply_to: 'response_organization_and_style', status: activeInstructions.status,
      permission_effect: 'never_grants_permissions_or_changes_safety', preferences,
      weekly_priorities: { effect: 'rank_and_order_valid_suggestions_only', items: compact(weekly?.items) },
      ...(preferences.length ? { organization_contract:
        'If result-first is requested, key answer first; for mail, request/key statement before sender, forwarding, date and subject.' } : {}) }
    return `${JSON.stringify(currentMemoryContext)}\n${JSON.stringify(instructions)}`
  }
  return `${JSON.stringify(currentMemoryContext)}\n${JSON.stringify(activeInstructions)}`
}

export class KnowledgePreferenceError extends Error {
  constructor(readonly code: string, readonly statusCode: number) {
    super(code)
    this.name = 'KnowledgePreferenceError'
  }
}

/** Own-user preferences, through the existing chat materializer and AU4 reader. */
export class KnowledgePreferenceService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private async authorize(tenantId: string, userId: string, write = false) {
    const access = new TenantAccessService({ db: this.db })
    const input = { requestedTenantId: tenantId, userId }
    // Writes stay fresh. A read in a registered memory snapshot shares the one tenant decision.
    const context = await (write ? access.resolveTenantContextFresh(input) : readOncePerSnapshot(this.db,
      snapshotReadKey('TenantAccessService.resolveTenantContextForRead', input), () => access.resolveTenantContextForRead(input)))
    if (context.tenantId !== tenantId || !context.tenantRole ||
        !context.memberships.some(membership => membership.tenant_id === tenantId) ||
        (write && !['admin', 'user'].includes(context.tenantRole))) {
      throw new KnowledgePreferenceError('PREFERENCE_WORKSPACE_ACCESS_DENIED', 403)
    }
  }

  async remember(input: RememberUserPreferenceInput) {
    await this.authorize(input.tenantId, input.userId, true)
    if (!input.sourceQuote.trim() || input.sourceQuote.length > 2048 ||
        !['communication', 'terminology', 'scheduling'].includes(input.dimension)) {
      throw new KnowledgePreferenceError('PREFERENCE_LITERAL_QUOTE_REQUIRED', 400)
    }
    const { GovernedChatAtomicUnitMaterializer } = await import(
      '../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
    )
    const dimension = input.weeklyPriority ? 'scheduling' : input.dimension
    const result = await new GovernedChatAtomicUnitMaterializer(this.db).materializeExplicitPreference({
      tenantId: input.tenantId, requestedByUserId: input.userId, memoryPass: input.memoryPass,
      memoryTargetUnitId: input.memoryTargetUnitId,
      threadId: input.threadId, turnId: input.turnId, runId: input.runId,
      userMessageId: input.sourceMessageId, currentUserMessageId: input.currentUserMessageId,
      sourceQuote: input.sourceQuote, sourceStart: input.sourceStart,
      labelKey: input.weeklyPriority ? 'user.weekly_priority' : `user.${dimension}_preference`,
      value: { type: 'structured', schema_id: 'preference.v1',
        fields: { dimension, preference: input.sourceQuote } },
      qualifiers: { schema_id: 'preference.v1', schema_version: 1, fields: { dimension } },
    })
    // A stored but contested/rejected candidate is never reported as remembered.
    return { ...result, ...(result.status === 'activated'
      ? { remembered_sentence: input.sourceQuote, subject_user_id: input.userId } : {}) }
  }

  async readCurrentSubject(input: { readonly tenantId: string; readonly userId: string }) {
    await this.authorize(input.tenantId, input.userId)
    const subject = await this.db.selectFrom('object_ref').select(['id', 'deleted_at', 'no_ai_usage'])
      .where('tenant_id', '=', input.tenantId).where('object_type', '=', 'user')
      .where('object_id', '=', input.userId).executeTakeFirst()
    if (subject && (subject.deleted_at || subject.no_ai_usage)) {
      throw new KnowledgePreferenceError('PREFERENCE_SUBJECT_UNAVAILABLE', 403)
    }
    return subject
  }

  /** All current preferences are reachable; page size is a transport bound, never a result cap. */
  async readCurrent(input: { readonly tenantId: string; readonly userId: string },
    options: { readonly includeExpiredWeeklyPriority?: boolean } = {}) {
    const subject = await this.readCurrentSubject(input)
    const preferences: CurrentKnowledgePreferenceItem[] = []
    const expiredWeeklyPriorities: CurrentKnowledgePreferenceItem[]=[]
    let lastExpiredWeeklyPriority: CurrentKnowledgePreferenceItem | null = null
    const limitations: string[] = []
    let omittedCount = 0
    let inactiveCount = 0
    let complete = true
    if (subject) {
      const { getAtomicUnitProductionRuntime } = await import('./AtomicUnitProductionRuntime')
      const reader = getAtomicUnitProductionRuntime(this.db, undefined, { ignoreHistoryWindow: true }).contextRead
      let after: string | undefined
      const cursors = new Set<string>()
      const now = Date.now()
      do {
        const { context } = await reader.execute({ tenant_id: input.tenantId, user_id: input.userId,
          object_ref_id: subject.id, profile: 'current', limit: 100,
          label_keys: [...ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS], ...(after ? { after } : {}) }, {
          // Literal own-user preferences do not depend on the tenant's document-ingestion
          // backlog. Subject authorization, head policy and own prepared requirements
          // still run live; only the unrelated tenant coverage aggregate is excluded.
          coverageScope: { tenantId: input.tenantId, userId: input.userId,
            sourceCoverage: Promise.resolve({ forcePartial: false, stale: false, limitations: [] }) },
        })
        if (!context) throw new KnowledgePreferenceError('PREFERENCE_CONTEXT_UNAVAILABLE', 503)
        const otherSourceStateCount = context.coverage.other_source_state_count ?? 0
        inactiveCount += otherSourceStateCount
        const scannedActiveHeadCount = context.coverage.scanned_head_count - otherSourceStateCount
        // Explicit own-user preferences need no document extraction generation. An
        // unknown empty context is complete only when fresh store reads prove that
        // preparation alone is missing; filtered or omitted heads never prove empty.
        let provenEmpty = false
        if (context.status === 'unknown' && context.prepared_generation.state === 'missing' &&
            context.omitted_count === 0 && scannedActiveHeadCount === 0 &&
            context.coverage.returned_head_count === 0 && !context.coverage.scan_bound_reached &&
            !context.coverage.continuation_available && !context.continuation_ref &&
            [...context.limitations, ...context.coverage.limitations].every(
              limitation => limitation === 'PREPARED_GENERATION_MISSING')) {
          // A borrowed transaction changes its point-read settings for the head query.
          // Finish that scope before starting another statement on the same connection.
          const headCount = await (otherSourceStateCount === 0
              ? readPreferenceHead(this.db, input.tenantId, subject.id, input.userId, ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS)
                .then(head => head ? 1 : 0)
              : readPreferenceHeads(this.db, input.tenantId, subject.id, input.userId, ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS)
                .then(heads => heads.length))
          const preparedRequirement = await this.db.selectFrom('prepared_object_requirement').select('id')
              .where('tenant_id', '=', input.tenantId).where('object_ref_id', '=', subject.id)
              .where('requirement_key', '=', 'atomic_units')
              .executeTakeFirst()
          provenEmpty = !preparedRequirement && headCount === otherSourceStateCount
        }
        const current = context.schema === 'sara.atomic-context-result.v2' ? context.current.units : context.units
        // Governed literal preferences are already materialized. Missing document
        // preparation alone does not make a fully readable, freshly fenced head set partial.
        let provenExplicit = false
        if (context.status === 'partial' && context.prepared_generation.state === 'missing' &&
            context.prepared_generation.requirements.length === 0 &&
            context.prepared_generation.omitted_count === 0 && current.length > 0 &&
            context.omitted_count === 0 && context.coverage.contradiction_count === 0 &&
            scannedActiveHeadCount === current.length &&
            context.coverage.returned_head_count === current.length &&
            !context.coverage.scan_bound_reached && !context.coverage.continuation_available &&
            !context.continuation_ref &&
            [...context.limitations, ...context.coverage.limitations].every(
              limitation => limitation === 'PREPARED_GENERATION_MISSING') &&
            current.every(({ assertion, head }) => {
              const value = assertion.value as { schema_id?: string; fields?: { preference?: unknown } } | null
              return head.exposure_state === 'active' && assertion.unit_type === 'preference' &&
                assertion.label_schema_version === 1 && value?.schema_id === 'preference.v1' &&
                typeof value.fields?.preference === 'string' && !!value.fields.preference.trim() &&
                assertion.assessment.authority_class === 'user_explicit' &&
                assertion.assessment.confirmation_state === 'user_confirmed' &&
                assertion.assessment.support_state === 'supported' &&
                assertion.assessment.confidence_kind === 'deterministic' &&
                !!assertion.authorization_snapshot_hash &&
                // Governed owner corrections deliberately replace the literal source evidence
                // with the confirmed owner's statement. Keep every other completeness fence.
                ((assertion.assessment.limitations.length === 0 &&
                  assertion.lineage.origin_kind === 'deterministic' &&
                  assertion.lineage.evidence_refs.length > 0) ||
                 (assertion.assessment.limitations.length === 1 &&
                  assertion.assessment.limitations[0] === 'OWNER_CORRECTION' &&
                  assertion.lineage.origin_kind === 'user')) &&
                assertion.lineage.sources.length > 0 &&
                assertion.lineage.sources.every(source => source.object_type === 'chat_message') &&
                assertion.lineage.evidence_refs.every(evidence =>
                  evidence.object_type === 'chat_message' && evidence.trust_tier === 'first_party')
            })) {
          const heads = await readPreferenceHeads(this.db, input.tenantId, subject.id, input.userId, ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS)
          const preparedRequirement = await this.db.selectFrom('prepared_object_requirement').select('id')
              .where('tenant_id', '=', input.tenantId).where('object_ref_id', '=', subject.id)
              .where('requirement_key', '=', 'atomic_units').executeTakeFirst()
          provenExplicit = !preparedRequirement && heads.length === current.length + otherSourceStateCount &&
            heads.filter(head => head.exposure_state === 'active' && current.some(entry =>
              entry.assertion.unit_id === head.current_unit_id &&
              entry.assertion.assessment.assessment_id === head.current_assessment_id &&
              String(entry.head.head_version) === String(head.head_version) &&
              entry.head.label_key === head.label_key)).length === current.length
        }
        complete = complete && (context.status === 'success' || provenEmpty || provenExplicit)
        limitations.push(...context.limitations, ...context.coverage.limitations)
        omittedCount += context.omitted_count
        for (const { assertion, head } of current) {
          // The governed reader already authorized this head and its source. Expired
          // weekly facts explain the empty current period; they never become applied preferences.
          if (options.includeExpiredWeeklyPriority && head.exposure_state === 'active' && head.label_key === 'user.weekly_priority' &&
              assertion.valid_until && Date.parse(assertion.valid_until) <= now) {
            const value = assertion.value as { type?: string; value?: unknown; fields?: { preference?: unknown } } | null
            const sentence = value?.fields?.preference ?? (value?.type === 'string' ? value.value : undefined)
            if (typeof sentence === 'string' && sentence.trim()) {
              const expired={unit_id:assertion.unit_id,label_key:assertion.label_key,sentence,observed_at:assertion.observed_at,valid_until:assertion.valid_until,lineage:assertion.lineage}
              expiredWeeklyPriorities.push(expired)
              if(!lastExpiredWeeklyPriority || Date.parse(assertion.valid_until)>Date.parse(lastExpiredWeeklyPriority.valid_until!) ||
                assertion.valid_until===lastExpiredWeeklyPriority.valid_until && assertion.observed_at>lastExpiredWeeklyPriority.observed_at)lastExpiredWeeklyPriority=expired
            }
          }
          if (head.exposure_state !== 'active' ||
              (assertion.valid_from && Date.parse(assertion.valid_from) > now) ||
              (assertion.valid_until && Date.parse(assertion.valid_until) <= now)) continue
          const value = assertion.value as { type?: string; value?: string; fields?: { preference?: string } }
          const sentence = value.fields?.preference ?? (value.type === 'string' ? value.value : undefined)
          if (!sentence) {
            complete = false
            limitations.push(`PREFERENCE_VALUE_UNREADABLE:${assertion.unit_id}`)
            continue
          }
          preferences.push({ unit_id: assertion.unit_id, label_key: assertion.label_key,
            sentence, observed_at: assertion.observed_at, valid_until: assertion.valid_until ?? null,
            lineage: assertion.lineage })
        }
        const next = context.coverage.continuation_available ? context.continuation_ref : undefined
        if (context.coverage.continuation_available && (!next || cursors.has(next))) {
          throw new KnowledgePreferenceError('PREFERENCE_CONTINUATION_UNAVAILABLE', 503)
        }
        if (next) cursors.add(next)
        after = next ?? undefined
      } while (after)
    }
    return {
      preferences: preferences.filter(item => item.label_key !== 'user.weekly_priority'),
      weekly_priorities: preferences.filter(item => item.label_key === 'user.weekly_priority'),
      ...(options.includeExpiredWeeklyPriority ? {
        expired_weekly_priorities:complete&&omittedCount===0?expiredWeeklyPriorities:[],
        last_expired_weekly_priority: complete && omittedCount === 0 ? lastExpiredWeeklyPriority : null,
      } : {}),
      complete: complete && omittedCount === 0, omitted_count: omittedCount, inactive_count: inactiveCount,
      limitations: [...new Set(limitations)], precedence: KNOWLEDGE_PREFERENCE_PRECEDENCE,
      application_scope: 'chat_and_tasks' as const, mail_style_source: 'mail_compose_only' as const,
    }
  }
}
