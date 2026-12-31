import { chatFileAccessPredicate } from '../../db/repositories/asset'
import { openObjectReference } from '../../db/repositories/privateCalendarEvents'
import { proposalChatReadable, proposalSourceAccess, proposalSourceId } from '../ProposalAccess'
import {
  preparedObjectMailboxAccessPredicate, preparedRelationCandidateTargetAccessPredicate,
  resolvePreparedObjectMailboxAccess, type PreparedObjectMailboxAccess,
} from '../prepared-metadata/PreparedObjectReadService'
import { auditLogService } from '../logging/AuditLogService'
import { createHash } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { redactSensitiveErrorMessage, redactSensitiveText } from '../logging/SensitiveLogRedaction'
import {
  AtomicUnitCandidateV1Schema,
  type AtomicUnitCandidateV1,
} from '../atomic-units/AtomicUnitTypes'
import type { AtomicUnitMemoryFirewallShadowResult } from '../atomic-units/AtomicUnitMemoryFirewallPilotService'

export const IDENTITY_CANDIDATE_SCHEMA = 'sara.identity-candidate.v1'
export const MEMORY_CANDIDATE_SCHEMA = 'sara.memory-candidate.v1'

export interface MemoryFirewallJobScope {
  /** Omitted preserves the service's existing platform-wide behavior. */
  tenantIds?: readonly string[]
  /** Only jobs and source candidates created after this immutable runtime cutoff qualify. */
  sourceCutoff?: Date
}

export type IdentityResolutionTier = 'deterministic' | 'structured_match' | 'contextual_link'

export type CandidateDisposition = 'auto_accept' | 'review' | 'reject'

export interface IdentityCandidateInput {
  tenant_id: string
  source_ref: string
  target_ref: string | null
  tier: IdentityResolutionTier
  score: number | null
  evidence_refs: string[]
  deterministic_key?: string | null
  conflict_flags?: string[]
  source_tenant_id?: string | null
}

export interface IdentityCandidateDecision {
  disposition: CandidateDisposition
  reason: string
  auto_accept: boolean
  provenance: {
    tier: IdentityResolutionTier
    evidence_refs: string[]
    deterministic_key: string | null
  }
}

export interface MemoryCandidateInput {
  tenant_id: string
  object_ref_id: string
  memory_type: string
  memory_text: string
  evidence_refs: string[]
  confidence_score: number | null
  contradiction_refs?: string[]
  sensitive_category?: 'health' | 'financial' | 'legal' | 'credential' | 'special_category' | null
  prompt_injection_suspected?: boolean
  secret_value_detected?: boolean
  source_tenant_ids?: string[]
  explicit_user_confirmation?: boolean
}

export interface MemoryCandidateDecision {
  disposition: CandidateDisposition
  reason: string
  requires_human_review: boolean
  promotion_allowed: boolean
}

const MAX_MEMORY_TEXT_LENGTH = 10_000

export function decideIdentityCandidate(input: IdentityCandidateInput): IdentityCandidateDecision {
  const evidence = [...new Set(input.evidence_refs.filter(Boolean))]
  const provenance = {
    tier: input.tier,
    evidence_refs: evidence,
    deterministic_key: input.deterministic_key ?? null,
  }

  if (!input.tenant_id || (input.source_tenant_id && input.source_tenant_id !== input.tenant_id)) {
    return {
      disposition: 'reject',
      reason: 'tenant_scope_mismatch',
      auto_accept: false,
      provenance,
    }
  }
  if (!input.target_ref) {
    return { disposition: 'reject', reason: 'target_unresolved', auto_accept: false, provenance }
  }
  if (input.conflict_flags && input.conflict_flags.length > 0) {
    return {
      disposition: 'review',
      reason: 'conflicting_identity_signals',
      auto_accept: false,
      provenance,
    }
  }
  if (input.tier === 'deterministic' && input.deterministic_key && evidence.length > 0) {
    return {
      disposition: 'auto_accept',
      reason: 'deterministic_scoped_match',
      auto_accept: true,
      provenance,
    }
  }
  return {
    disposition: 'review',
    reason: 'non_deterministic_match_requires_review',
    auto_accept: false,
    provenance,
  }
}

export function decideMemoryCandidate(input: MemoryCandidateInput): MemoryCandidateDecision {
  const evidence = [...new Set(input.evidence_refs.filter(Boolean))]
  const sourceTenants = [...new Set((input.source_tenant_ids ?? []).filter(Boolean))]

  if (!input.tenant_id || sourceTenants.some((tenant) => tenant !== input.tenant_id)) {
    return {
      disposition: 'reject',
      reason: 'tenant_scope_mismatch',
      requires_human_review: false,
      promotion_allowed: false,
    }
  }
  if (!input.object_ref_id || !input.memory_type || !input.memory_text.trim()) {
    return {
      disposition: 'reject',
      reason: 'incomplete_memory_candidate',
      requires_human_review: false,
      promotion_allowed: false,
    }
  }
  if (input.memory_text.length > MAX_MEMORY_TEXT_LENGTH) {
    return {
      disposition: 'reject',
      reason: 'memory_text_too_large',
      requires_human_review: false,
      promotion_allowed: false,
    }
  }
  if (input.prompt_injection_suspected) {
    return {
      disposition: 'reject',
      reason: 'prompt_injection_suspected',
      requires_human_review: true,
      promotion_allowed: false,
    }
  }
  if (input.secret_value_detected) {
    return {
      disposition: 'reject',
      reason: 'credential_secret_detected',
      requires_human_review: false,
      promotion_allowed: false,
    }
  }
  if (input.contradiction_refs && input.contradiction_refs.length > 0) {
    return {
      disposition: 'review',
      reason: 'contradicted_evidence',
      requires_human_review: true,
      promotion_allowed: false,
    }
  }
  if (evidence.length === 0) {
    return {
      disposition: 'reject',
      reason: 'no_evidence',
      requires_human_review: false,
      promotion_allowed: false,
    }
  }
  if (input.sensitive_category) {
    return {
      disposition: 'review',
      reason: input.explicit_user_confirmation
        ? 'sensitive_memory_confirmed_for_review'
        : 'sensitive_memory_requires_review',
      requires_human_review: true,
      promotion_allowed: false,
    }
  }
  return {
    disposition: 'review',
    reason: 'memory_firewall_review_required',
    requires_human_review: true,
    promotion_allowed: false,
  }
}

function jsonb(value: unknown) {
  return sql`CAST(${JSON.stringify(value ?? {})} AS jsonb)`
}

function stableHash(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(value ?? null))
    .digest('hex')
}

function uniqueStrings(values: readonly string[] | undefined): string[] {
  return [...new Set((values ?? []).map((value) => value.trim()).filter(Boolean))]
}

function parseSourceRef(ref: string): { type: string; id: string } {
  const separator = ref.indexOf(':')
  return separator > 0
    ? { type: ref.slice(0, separator), id: ref.slice(separator + 1) }
    : { type: 'source', id: ref }
}

function objectRefIdFromEvidence(ref: string): string | null {
  const parsed = parseSourceRef(ref)
  return parsed.type === 'object_ref' && parsed.id ? parsed.id : null
}

export interface ProposeIdentityCandidateInput {
  tenantId: string
  sourceObjectRefId: string
  targetObjectRefId: string
  relationType: string
  relationLabel: string
  resolutionTier: IdentityResolutionTier
  evidenceRefs: string[]
  confidenceScore?: number | null
  deterministicKey?: string | null
  candidateSource?:
    | 'system_rule'
    | 'sara_inferred'
    | 'manual_admin'
    | 'user_explicit'
    | 'deterministic'
    | 'prompt_1'
    | 'prompt_2'
    | 'semantic_search'
    | 'tool_lookup'
    | 'human'
  conflictFlags?: string[]
  reasoningSummary?: string | null
  evidenceMetadata?: Record<string, unknown>
  expiresAt?: Date | null
}

export interface ProposeMemoryCandidateInput {
  tenantId: string
  objectRefId: string
  memoryType: string
  memoryText: string
  evidenceRefs: string[]
  sourceObjectRefIds?: string[]
  confidenceScore?: number | null
  contradictionRefs?: string[]
  sensitiveCategory?: MemoryCandidateInput['sensitive_category']
  promptInjectionSuspected?: boolean
  candidateSource?:
    | 'system_rule'
    | 'sara_inferred'
    | 'manual_admin'
    | 'user_explicit'
    | 'deterministic'
    | 'prompt_1'
    | 'prompt_2'
    | 'semantic_search'
    | 'tool_lookup'
    | 'human'
  validFrom?: Date | null
  validUntil?: Date | null
  decayAfter?: Date | null
  atomicUnitSemanticProposal?: AtomicUnitCandidateV1 | null
  /**
   * Bounded provenance supplied by a governed caller. Canonical evidence/source
   * fields below always overwrite colliding keys.
   */
  evidenceMetadata?: Record<string, unknown>
}

export interface ProposeUnresolvedIdentityCandidateInput {
  tenantId: string
  sourceObjectRefId: string
  targetObjectType: string | null
  targetObjectId?: string | null
  targetLabel?: string | null
  relationType: string
  relationLabel: string
  resolutionTier: IdentityResolutionTier
  evidenceRefs?: string[]
  confidenceScore?: number | null
  candidateSource?: ProposeIdentityCandidateInput['candidateSource']
  conflictFlags?: string[]
  reasoningSummary?: string | null
  evidenceMetadata?: Record<string, unknown>
  verifiedSnippetIds?: string[]
  expiresAt?: Date | null
}

type FirewallJob = Database['memory_firewall_job']

export interface MemoryFirewallAtomicUnitCanonicalPromotion {
  readonly tenantId: string
  readonly candidateId: string
  readonly promotionIdempotencyKey: string
  readonly objectRefId: string
  readonly sourceHash: string
  readonly sourceRefs: readonly string[]
  readonly evidenceRefs: readonly string[]
  readonly reviewedBy: string
  readonly reviewedAt: Date
  readonly validUntil: Date | null
  readonly semanticProposal: AtomicUnitCandidateV1
}

export interface MemoryFirewallAtomicUnitShadowPromotion
  extends MemoryFirewallAtomicUnitCanonicalPromotion {
  readonly primary: {
    readonly knowledgeRecordId: string
    readonly completedAt: Date
  }
}

export interface MemoryFirewallAtomicUnitShadowHook {
  afterPrimaryPromotion(
    input: MemoryFirewallAtomicUnitShadowPromotion
  ): Promise<AtomicUnitMemoryFirewallShadowResult>
  /** Canonical reviewed-memory write. Optional only for old injected test doubles. */
  promoteCanonical?(
    input: MemoryFirewallAtomicUnitCanonicalPromotion
  ): Promise<AtomicUnitMemoryFirewallShadowResult>
}

export interface MemoryFirewallServiceOptions {
  readonly atomicUnitShadow?: MemoryFirewallAtomicUnitShadowHook
  readonly clock?: () => Date
}

type ReviewMemoryCandidateInput = {
  tenantId: string
  candidateId: string
  actorUserId: string
  action: 'accept' | 'reject'
  reason?: string | null
  explicitSensitiveConfirmation?: boolean
  expectedRevision?: number
  governedOperationId?: string
}

/** The object_ref alias is shared by the review queue and the AU7 action on the same sources. */
export function memoryObjectReadable(access: PreparedObjectMailboxAccess, sharedChat?: boolean) {
  const actor = access.mailboxOwnerUserId
  const refs = {
    tenantId: 'candidate_ref.tenant_id', objectType: 'candidate_ref.object_type',
    objectId: 'candidate_ref.object_id', objectRefId: 'candidate_ref.id',
    sourceProvider: 'candidate_ref.source_provider',
  }
  return sql<boolean>`(candidate_ref.deleted_at IS NULL AND NOT candidate_ref.no_ai_usage
    AND ${preparedObjectMailboxAccessPredicate(refs, access)}
    AND ${openObjectReference(refs)}
    AND (candidate_ref.object_type NOT IN ('asset', 'asset_version') OR EXISTS (
      SELECT 1 FROM public.assets candidate_file
      WHERE candidate_file.tenant_id = candidate_ref.tenant_id
        AND candidate_file.id = CASE WHEN candidate_ref.object_type = 'asset_version' THEN (
          SELECT version.asset_id FROM public.asset_versions version
          WHERE version.id = candidate_ref.object_id AND version.deleted_at IS NULL
        ) ELSE candidate_ref.object_id END
        AND candidate_file.deleted_at IS NULL AND NOT candidate_file.no_ai_usage
        AND (candidate_file.work_capture_id IS NULL OR candidate_file.owner_id = ${actor}::uuid)
        AND ${chatFileAccessPredicate('candidate_file', access.tenantId, actor)}))
    AND (candidate_ref.object_type NOT IN ('chat_message','chat_thread') OR ${proposalChatReadable(
      sql.ref(refs.tenantId), sql.ref(refs.objectType), sql.ref(refs.objectId), actor
    )})
    AND (candidate_ref.object_type <> 'ai_proposal' OR EXISTS (
      SELECT 1 FROM public.ai_proposal
      WHERE ai_proposal.tenant_id = candidate_ref.tenant_id AND ai_proposal.id = candidate_ref.object_id
        AND ${proposalSourceAccess(actor, { sharedChat })})))`
}

// The queue returns raw candidate evidence. Every cited object, including both ends
// of a relationship and the subject of a memory, has to be readable before LIMIT.
export function candidateSourcesReadable(
  kind: 'relation' | 'memory', access: PreparedObjectMailboxAccess, sharedChat?: boolean
) {
  const relation = kind === 'relation'
  const table = relation ? 'prepared_object_relation_candidate' : 'prepared_memory_candidate'
  const actor = access.mailboxOwnerUserId
  const sources = relation
    ? sql`jsonb_build_array('object_ref:' || source_object_ref_id, 'object_ref:' || target_object_ref_id)`
    : sql`jsonb_build_array('object_ref:' || object_ref_id) || source_refs || contradiction_refs`
  const target = relation
    ? sql`${preparedRelationCandidateTargetAccessPredicate(table, access)}
        AND (target_object_type IS NULL OR target_object_type NOT IN ('chat_thread', 'chat_message')
          OR ${proposalChatReadable(sql.ref(table + '.tenant_id'), sql`target_object_type`, sql`target_object_id`, actor)})`
    : sql`TRUE`
  return sql<boolean>`(${target}
    AND (evidence->>'origin_thread_id' IS NULL OR ${proposalChatReadable(
      sql.ref(table + '.tenant_id'), sql`'chat_thread'`, proposalSourceId(sql`evidence->>'origin_thread_id'`), actor
    )})
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(
        ${sources} || coalesce(evidence->'evidence_refs', '[]'::jsonb)
      ) AS cited(ref)
      WHERE cited.ref IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.object_ref candidate_ref
        WHERE candidate_ref.tenant_id = ${sql.ref(table + '.tenant_id')}
          AND candidate_ref.id = ${proposalSourceId(sql`substr(cited.ref, 12)`)}
          AND ${memoryObjectReadable(access, sharedChat)}
      )
    ))`
}

export class MemoryFirewallService {
  private atomicUnitShadow: MemoryFirewallAtomicUnitShadowHook | null
  private readonly clock: () => Date
  private readonly activeTransaction: Transaction<Database> | null

  constructor(
    private readonly db: Kysely<Database> | Transaction<Database> = getDatabase(),
    options: MemoryFirewallServiceOptions = {}
  ) {
    this.activeTransaction = db.isTransaction ? (db as Transaction<Database>) : null
    this.atomicUnitShadow = options.atomicUnitShadow ?? null
    this.clock = options.clock ?? (() => new Date())
  }

  /** Reuse an active lifecycle transaction; ordinary callers retain the existing transaction wrapper. */
  private runInTransaction<T>(work: (trx: Transaction<Database>) => Promise<T>): Promise<T> {
    if (this.activeTransaction) return work(this.activeTransaction)
    return (this.db as Kysely<Database>).transaction().execute(work)
  }

  async proposeIdentityCandidate(input: ProposeIdentityCandidateInput) {
    return this.runInTransaction(async (trx) => {
      const [source, target, definition] = await Promise.all([
        this.loadUsableObject(trx, input.tenantId, input.sourceObjectRefId),
        this.loadUsableObject(trx, input.tenantId, input.targetObjectRefId),
        trx
          .selectFrom('relationship_type_definition')
          .selectAll()
          .where('relationship_type', '=', input.relationType)
          .where('is_active', '=', true)
          .executeTakeFirst(),
      ])
      if (!source || !target)
        throw new Error('POLICY_BLOCKED: relation source or target is unavailable for AI use.')
      if (!definition)
        throw new Error(`VALIDATION_ERROR: unknown relationship type ${input.relationType}.`)
      if (
        definition.allowed_source_types.length &&
        !definition.allowed_source_types.includes(source.object_type)
      ) {
        throw new Error('POLICY_BLOCKED: source object type is not allowed for this relationship.')
      }
      if (
        definition.allowed_target_types.length &&
        !definition.allowed_target_types.includes(target.object_type)
      ) {
        throw new Error('POLICY_BLOCKED: target object type is not allowed for this relationship.')
      }

      const evidenceRefs = uniqueStrings([
        ...input.evidenceRefs,
        `object_ref:${source.id}`,
        `object_ref:${target.id}`,
      ])
      await this.loadUsableEvidenceObjects(trx, input.tenantId, evidenceRefs)
      const sourceHash = stableHash([source.source_hash, target.source_hash, input.relationType])
      const rejectionKey = stableHash([
        input.sourceObjectRefId,
        input.targetObjectRefId,
        input.relationType,
      ])
      const rejected = await trx
        .selectFrom('object_identity_rejection')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('rejection_key', '=', rejectionKey)
        .where('source_hash', '=', sourceHash)
        .where('active', '=', true)
        .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', new Date())]))
        .executeTakeFirst()
      if (rejected) {
        return {
          candidate: null,
          decision: {
            disposition: 'reject' as const,
            reason: 'previously_rejected_identity_pair',
            auto_accept: false,
          },
        }
      }

      const decision = decideIdentityCandidate({
        tenant_id: input.tenantId,
        source_tenant_id: source.tenant_id,
        source_ref: `object_ref:${source.id}`,
        target_ref: `object_ref:${target.id}`,
        tier: input.resolutionTier,
        score: input.confidenceScore ?? null,
        deterministic_key: input.deterministicKey ?? null,
        evidence_refs: evidenceRefs,
        conflict_flags: input.conflictFlags,
      })
      const policyAllowsAuto =
        definition.auto_confirm_policy === 'deterministic_only' ||
        definition.auto_confirm_policy === 'high_confidence'
      const autoAcceptEligible = decision.auto_accept && policyAllowsAuto
      const idempotencyKey = stableHash([
        IDENTITY_CANDIDATE_SCHEMA,
        input.tenantId,
        source.id,
        target.id,
        input.relationType,
        sourceHash,
        evidenceRefs,
        input.deterministicKey ?? null,
        uniqueStrings(input.conflictFlags),
        ...(input.evidenceMetadata?.origin_thread_id ? [input.evidenceMetadata.origin_thread_id] : []),
      ])
      const existing = await trx
        .selectFrom('prepared_object_relation_candidate')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('idempotency_key', '=', idempotencyKey)
        .where('invalidated_at', 'is', null)
        .executeTakeFirst()
      if (existing) return { candidate: existing, decision }

      const previous = await trx
        .selectFrom('prepared_object_relation_candidate')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('source_object_ref_id', '=', source.id)
        .where('target_object_ref_id', '=', target.id)
        .where('relation_type', '=', input.relationType)
        .where('candidate_status', 'in', ['pending', 'candidate', 'accepted', 'promoted'])
        .where('invalidated_at', 'is', null)
        .orderBy('created_at', 'desc')
        .executeTakeFirst()

      const candidate = await trx
        .insertInto('prepared_object_relation_candidate')
        .values({
          tenant_id: input.tenantId,
          source_object_ref_id: source.id,
          target_object_ref_id: target.id,
          target_object_type: target.object_type,
          target_object_id: target.object_id,
          target_label: null,
          relation_type: input.relationType,
          relation_label: input.relationLabel,
          confidence_score: input.confidenceScore ?? 0,
          candidate_status: 'candidate',
          candidate_source:
            input.candidateSource ??
            (input.resolutionTier === 'deterministic' ? 'deterministic' : 'sara_inferred'),
          evidence: jsonb({
            ...(input.evidenceMetadata ?? {}),
            evidence_refs: evidenceRefs,
            deterministic_key: input.deterministicKey ?? null,
            source_versions: {
              [source.id]: source.source_version,
              [target.id]: target.source_version,
            },
          }),
          promoted_relationship_id: null,
          verified_snippet_ids: [],
          conflict_flags: jsonb(input.conflictFlags ?? []),
          reasoning_summary: input.reasoningSummary ?? null,
          schema_version: IDENTITY_CANDIDATE_SCHEMA,
          resolution_tier: input.resolutionTier,
          source_hash: sourceHash,
          idempotency_key: idempotencyKey,
          policy_state: autoAcceptEligible
            ? 'auto_accept_eligible'
            : decision.disposition === 'reject'
              ? 'blocked'
              : 'review_required',
          reviewed_by: null,
          reviewed_at: null,
          rejection_reason: null,
          supersedes_candidate_id: previous?.id ?? null,
          invalidated_at: null,
          expires_at: input.expiresAt ?? null,
        } as any)
        .returningAll()
        .executeTakeFirstOrThrow()
      await auditLogService.logPrincipalMailProvenance(trx, {
        tenantId: input.tenantId, tableName: 'prepared_object_relation_candidate', recordPk: candidate.id,
      })
      await this.addReviewEvent(
        trx,
        input.tenantId,
        'relation',
        candidate.id,
        'proposed',
        null,
        decision.reason,
        decision
      )
      if (autoAcceptEligible)
        await this.enqueueJob(
          trx,
          input.tenantId,
          'relation',
          candidate.id,
          'promote_relation',
          `relation:${candidate.id}:${sourceHash}`
        )
      return { candidate, decision: { ...decision, auto_accept: autoAcceptEligible } }
    })
  }

  async proposeUnresolvedIdentityCandidate(input: ProposeUnresolvedIdentityCandidateInput) {
    return this.runInTransaction(async (trx) => {
      const [source, definition] = await Promise.all([
        this.loadUsableObject(trx, input.tenantId, input.sourceObjectRefId),
        trx
          .selectFrom('relationship_type_definition')
          .selectAll()
          .where('relationship_type', '=', input.relationType)
          .where('is_active', '=', true)
          .executeTakeFirst(),
      ])
      if (!source) {
        throw new Error('POLICY_BLOCKED: relation source is unavailable for AI use.')
      }
      if (!definition) {
        throw new Error(`VALIDATION_ERROR: unknown relationship type ${input.relationType}.`)
      }
      if (
        definition.allowed_source_types.length > 0 &&
        !definition.allowed_source_types.includes(source.object_type)
      ) {
        throw new Error('POLICY_BLOCKED: source object type is not allowed for this relationship.')
      }
      if (
        input.targetObjectType &&
        definition.allowed_target_types.length > 0 &&
        !definition.allowed_target_types.includes(input.targetObjectType)
      ) {
        throw new Error(
          'POLICY_BLOCKED: proposed target object type is not allowed for this relationship.'
        )
      }

      const evidenceRefs = uniqueStrings([...(input.evidenceRefs ?? []), `object_ref:${source.id}`])
      await this.loadUsableEvidenceObjects(trx, input.tenantId, evidenceRefs)
      const sourceHash = stableHash([
        source.source_hash,
        input.targetObjectType,
        input.targetObjectId ?? null,
        input.targetLabel ?? null,
        input.relationType,
      ])
      const idempotencyKey = stableHash([
        IDENTITY_CANDIDATE_SCHEMA,
        input.tenantId,
        source.id,
        input.targetObjectType,
        input.targetObjectId ?? null,
        input.targetLabel ?? null,
        input.relationType,
        sourceHash,
        evidenceRefs,
        uniqueStrings(input.conflictFlags),
      ])
      const existing = await trx
        .selectFrom('prepared_object_relation_candidate')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirst()
      if (existing) {
        return {
          candidate: existing,
          decision: {
            disposition: 'review' as const,
            reason: 'target_unresolved_requires_review',
            auto_accept: false,
          },
        }
      }

      const previous = await trx
        .selectFrom('prepared_object_relation_candidate')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('source_object_ref_id', '=', source.id)
        .where('relation_type', '=', input.relationType)
        .where('target_object_ref_id', 'is', null)
        .where('candidate_status', 'in', ['pending', 'candidate', 'accepted'])
        .where('invalidated_at', 'is', null)
        .orderBy('created_at', 'desc')
        .executeTakeFirst()
      const conflictFlags = uniqueStrings([...(input.conflictFlags ?? []), 'target_not_resolved'])
      const candidate = await trx
        .insertInto('prepared_object_relation_candidate')
        .values({
          tenant_id: input.tenantId,
          source_object_ref_id: source.id,
          target_object_ref_id: null,
          target_object_type: input.targetObjectType,
          target_object_id: input.targetObjectId ?? null,
          target_label: input.targetLabel ?? null,
          relation_type: input.relationType,
          relation_label: input.relationLabel,
          confidence_score: input.confidenceScore ?? 0,
          candidate_status: 'candidate',
          candidate_source: input.candidateSource ?? 'sara_inferred',
          evidence: jsonb({
            ...(input.evidenceMetadata ?? {}),
            evidence_refs: evidenceRefs,
            source_versions: { [source.id]: source.source_version },
          }),
          promoted_relationship_id: null,
          verified_snippet_ids: uniqueStrings(input.verifiedSnippetIds),
          conflict_flags: jsonb(conflictFlags),
          reasoning_summary:
            input.reasoningSummary ??
            'The proposed relationship target has not been resolved to a canonical object.',
          schema_version: IDENTITY_CANDIDATE_SCHEMA,
          resolution_tier: input.resolutionTier,
          source_hash: sourceHash,
          idempotency_key: idempotencyKey,
          policy_state: 'review_required',
          reviewed_by: null,
          reviewed_at: null,
          rejection_reason: null,
          supersedes_candidate_id: previous?.id ?? null,
          invalidated_at: null,
          expires_at: input.expiresAt ?? null,
        } as any)
        .returningAll()
        .executeTakeFirstOrThrow()
      const decision = {
        disposition: 'review' as const,
        reason: 'target_unresolved_requires_review',
        auto_accept: false,
      }
      await this.addReviewEvent(
        trx,
        input.tenantId,
        'relation',
        candidate.id,
        'proposed',
        null,
        decision.reason,
        decision
      )
      return { candidate, decision }
    })
  }

  async proposeMemoryCandidate(input: ProposeMemoryCandidateInput) {
    return this.runInTransaction((trx) => this.proposeMemoryCandidateInTransaction(trx, input))
  }

  /**
   * Composes candidate creation into an existing lifecycle transaction. This is
   * used when stale-head blocking and Memory Firewall proposal persistence must
   * commit atomically.
   */
  async proposeMemoryCandidateInTransaction(
    trx: Kysely<Database>,
    input: ProposeMemoryCandidateInput
  ) {
    const object = await this.loadUsableObject(trx, input.tenantId, input.objectRefId)
    if (!object) throw new Error('POLICY_BLOCKED: memory object is unavailable for AI use.')
    const evidenceRefs = uniqueStrings(input.evidenceRefs)
    const evidenceObjects = await this.loadUsableEvidenceObjects(trx, input.tenantId, evidenceRefs)
    const sourceIds = uniqueStrings([
      object.id,
      ...(input.sourceObjectRefIds ?? []),
      ...evidenceObjects.map((row) => row.id),
    ])
    const sourceObjects = await trx
      .selectFrom('object_ref')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', 'in', sourceIds)
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .execute()
    if (sourceObjects.length !== sourceIds.length) {
      throw new Error('POLICY_BLOCKED: one or more memory sources are unavailable.')
    }
    const contradictionRefs = uniqueStrings(input.contradictionRefs)
    if (contradictionRefs.length > 0) {
      await this.loadUsableEvidenceObjects(trx, input.tenantId, contradictionRefs)
    }
    const redactedMemoryText = redactSensitiveText(input.memoryText.trim())
    const secretValueDetected = redactedMemoryText !== input.memoryText.trim()
    const decision = decideMemoryCandidate({
      tenant_id: input.tenantId,
      object_ref_id: object.id,
      memory_type: input.memoryType,
      memory_text: input.memoryText,
      evidence_refs: evidenceRefs,
      confidence_score: input.confidenceScore ?? null,
      contradiction_refs: contradictionRefs,
      sensitive_category: input.sensitiveCategory ?? null,
      prompt_injection_suspected: input.promptInjectionSuspected,
      secret_value_detected: secretValueDetected,
      source_tenant_ids: sourceObjects.map((row) => row.tenant_id),
    })
    const storedMemoryText = secretValueDetected ? redactedMemoryText : input.memoryText.trim()
    const atomicUnitSemanticProposal = input.atomicUnitSemanticProposal
      ? AtomicUnitCandidateV1Schema.safeParse(input.atomicUnitSemanticProposal)
      : null
    const sourceHash = stableHash([
      object.source_hash,
      sourceObjects.map((row) => [row.id, row.source_hash]),
      input.memoryType,
      storedMemoryText,
      evidenceRefs,
    ])
    const idempotencyKey = stableHash([
      MEMORY_CANDIDATE_SCHEMA,
      input.tenantId,
      object.id,
      input.memoryType,
      sourceHash,
      ...(input.evidenceMetadata?.origin_thread_id ? [input.evidenceMetadata.origin_thread_id] : []),
    ])
    const existing = await trx
      .selectFrom('prepared_memory_candidate')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('idempotency_key', '=', idempotencyKey)
      .where('invalidated_at', 'is', null)
      .executeTakeFirst()
    if (existing) return { candidate: existing, decision }

    const previous = await trx
      .selectFrom('prepared_memory_candidate')
      .select(['id', 'ai_knowledge_record_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('object_ref_id', '=', object.id)
      .where('memory_type', '=', input.memoryType)
      .where('candidate_status', 'in', ['pending', 'accepted', 'promoted'])
      .where('invalidated_at', 'is', null)
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    const candidate = await trx
      .insertInto('prepared_memory_candidate')
      .values({
        tenant_id: input.tenantId,
        object_ref_id: object.id,
        memory_type: input.memoryType,
        memory_text: storedMemoryText,
        confidence_score: input.confidenceScore ?? 0,
        candidate_status: decision.disposition === 'reject' ? 'rejected' : 'pending',
        candidate_source: input.candidateSource ?? 'sara_inferred',
        evidence: jsonb({
          ...(input.evidenceMetadata ?? {}),
          evidence_refs: evidenceRefs,
          source_versions: Object.fromEntries(
            sourceObjects.map((row) => [row.id, row.source_version])
          ),
          prompt_injection_suspected: Boolean(input.promptInjectionSuspected),
          secret_value_detected: secretValueDetected,
          atomic_unit_semantic_proposal:
            atomicUnitSemanticProposal?.success === true ? atomicUnitSemanticProposal.data : null,
          atomic_unit_semantic_proposal_state:
            atomicUnitSemanticProposal === null
              ? 'missing'
              : atomicUnitSemanticProposal.success
                ? 'structured'
                : 'invalid',
        }),
        ai_knowledge_record_id: null,
        schema_version: MEMORY_CANDIDATE_SCHEMA,
        source_hash: sourceHash,
        idempotency_key: idempotencyKey,
        policy_state: decision.disposition === 'reject' ? 'blocked' : 'review_required',
        sensitive_category: input.sensitiveCategory ?? null,
        review_required: true,
        reviewed_by: null,
        reviewed_at: null,
        rejection_reason: decision.disposition === 'reject' ? decision.reason : null,
        contradiction_refs: jsonb(contradictionRefs),
        source_refs: jsonb(sourceObjects.map((row) => `object_ref:${row.id}`)),
        valid_from: input.validFrom ?? null,
        valid_until: input.validUntil ?? null,
        decay_after: input.decayAfter ?? null,
        supersedes_candidate_id: previous?.id ?? null,
        invalidated_at: null,
      } as any)
      .returningAll()
      .executeTakeFirstOrThrow()
    await auditLogService.logPrincipalMailProvenance(trx, {
      tenantId: input.tenantId, tableName: 'prepared_memory_candidate', recordPk: candidate.id,
    })
    await this.addReviewEvent(
      trx,
      input.tenantId,
      'memory',
      candidate.id,
      'proposed',
      null,
      decision.reason,
      decision
    )
    return { candidate, decision }
  }

  async reviewRelationCandidate(input: {
    tenantId: string
    candidateId: string
    actorUserId: string
    action: 'accept' | 'reject'
    reason?: string | null
    resolvedTargetObjectRefId?: string | null
    expectedRevision?: number
    governedOperationId?: string
  }) {
    return this.runInTransaction(async (trx) => {
      let candidate = await trx
        .selectFrom('prepared_object_relation_candidate')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.candidateId)
        .forUpdate()
        .executeTakeFirst()
      if (!candidate) return null
      const governedRetry = input.governedOperationId
        ? await this.findGovernedReviewEvent(
            trx,
            input.tenantId,
            'relation',
            candidate.id,
            input.governedOperationId
          )
        : null
      if (governedRetry) {
        const expectedAction = input.action === 'accept' ? 'accepted' : 'rejected'
        if (
          governedRetry.action !== expectedAction ||
          !reviewedCandidateMatches(candidate.candidate_status, input.action)
        ) {
          throw new Error('CONFLICT: governed candidate review operation was reused.')
        }
        return {
          candidate,
          job:
            input.action === 'accept'
              ? await this.findPromotionJob(trx, input.tenantId, 'relation', candidate.id)
              : null,
          reviewEvent: governedRetry,
          candidateRevision: await this.readCandidateReviewRevision(
            trx,
            input.tenantId,
            'relation',
            candidate.id
          ),
          exactRetry: true,
        }
      }
      const candidateRevision = await this.readCandidateReviewRevision(
        trx,
        input.tenantId,
        'relation',
        candidate.id
      )
      if (input.expectedRevision !== undefined && input.expectedRevision !== candidateRevision) {
        throw new Error('STALE_REVISION: relation candidate review revision changed.')
      }
      if (
        candidate.invalidated_at ||
        !['pending', 'candidate'].includes(candidate.candidate_status) ||
        candidate.policy_state === 'blocked' ||
        !candidate.source_hash
      ) {
        throw new Error('CONFLICT: relation candidate is no longer reviewable.')
      }
      if (input.action === 'accept' && !candidate.target_object_ref_id) {
        if (!input.resolvedTargetObjectRefId) {
          throw new Error(
            'CONFIRMATION_REQUIRED: unresolved relation acceptance requires a resolved target object.'
          )
        }
        const [source, target, definition] = await Promise.all([
          this.loadUsableObject(trx, input.tenantId, candidate.source_object_ref_id),
          this.loadUsableObject(trx, input.tenantId, input.resolvedTargetObjectRefId),
          trx
            .selectFrom('relationship_type_definition')
            .selectAll()
            .where('relationship_type', '=', candidate.relation_type)
            .where('is_active', '=', true)
            .executeTakeFirst(),
        ])
        if (!source || !target || !definition) {
          throw new Error(
            'POLICY_BLOCKED: resolved relation source, target, or policy is unavailable.'
          )
        }
        if (
          definition.allowed_target_types.length > 0 &&
          !definition.allowed_target_types.includes(target.object_type)
        ) {
          throw new Error(
            'POLICY_BLOCKED: resolved target object type is not allowed for this relationship.'
          )
        }
        const evidenceRefs = uniqueStrings([
          ...this.evidenceRefs(candidate.evidence),
          `object_ref:${source.id}`,
          `object_ref:${target.id}`,
        ])
        const sourceHash = stableHash([
          source.source_hash,
          target.source_hash,
          candidate.relation_type,
        ])
        const rejectionKey = stableHash([source.id, target.id, candidate.relation_type])
        const rejected = await trx
          .selectFrom('object_identity_rejection')
          .select('id')
          .where('tenant_id', '=', input.tenantId)
          .where('rejection_key', '=', rejectionKey)
          .where('source_hash', '=', sourceHash)
          .where('active', '=', true)
          .executeTakeFirst()
        if (rejected) {
          throw new Error(
            'POLICY_BLOCKED: this resolved identity pair was previously rejected for the current sources.'
          )
        }
        candidate = await trx
          .updateTable('prepared_object_relation_candidate')
          .set({
            target_object_ref_id: target.id,
            target_object_type: target.object_type,
            target_object_id: target.object_id,
            evidence: jsonb({
              ...candidate.evidence,
              evidence_refs: evidenceRefs,
              source_versions: {
                [source.id]: source.source_version,
                [target.id]: target.source_version,
              },
            }),
            source_hash: sourceHash,
            conflict_flags: jsonb([]),
            updated_at: new Date(),
          } as any)
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', candidate.id)
          .returningAll()
          .executeTakeFirstOrThrow()
      }
      await this.assertCurrentSources(
        trx,
        input.tenantId,
        candidate.evidence,
        uniqueStrings([candidate.source_object_ref_id, candidate.target_object_ref_id ?? ''])
      )
      const now = new Date()
      if (input.action === 'reject') {
        if (candidate.target_object_ref_id) {
          const rejectionKey = stableHash([
            candidate.source_object_ref_id,
            candidate.target_object_ref_id,
            candidate.relation_type,
          ])
          await trx
            .insertInto('object_identity_rejection')
            .values({
              tenant_id: input.tenantId,
              source_object_ref_id: candidate.source_object_ref_id,
              target_object_ref_id: candidate.target_object_ref_id,
              relation_type: candidate.relation_type,
              rejection_key: rejectionKey,
              reason: input.reason ?? null,
              rejected_by: input.actorUserId,
              source_hash: candidate.source_hash,
              active: true,
              expires_at: null,
            } as any)
            .onConflict((oc) =>
              oc.columns(['tenant_id', 'rejection_key']).doUpdateSet({
                reason: input.reason ?? null,
                rejected_by: input.actorUserId,
                source_hash: candidate.source_hash,
                active: true,
                updated_at: now,
              } as any)
            )
            .execute()
        }
        const updated = await trx
          .updateTable('prepared_object_relation_candidate')
          .set({
            candidate_status: 'rejected',
            policy_state: 'rejected',
            reviewed_by: input.actorUserId,
            reviewed_at: now,
            rejection_reason: input.reason ?? null,
            updated_at: now,
          } as any)
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', candidate.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        const reviewEvent = await this.addReviewEvent(
          trx,
          input.tenantId,
          'relation',
          candidate.id,
          'rejected',
          input.actorUserId,
          input.reason ?? null,
          governedReviewDecision(input)
        )
        return {
          candidate: updated,
          job: null,
          reviewEvent,
          candidateRevision: candidateRevision + 1,
          exactRetry: false,
        }
      }
      const updated = await trx
        .updateTable('prepared_object_relation_candidate')
        .set({
          candidate_status: 'accepted',
          policy_state: 'accepted',
          reviewed_by: input.actorUserId,
          reviewed_at: now,
          rejection_reason: null,
          updated_at: now,
        } as any)
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', candidate.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      const reviewEvent = await this.addReviewEvent(
        trx,
        input.tenantId,
        'relation',
        candidate.id,
        'accepted',
        input.actorUserId,
        input.reason ?? null,
        governedReviewDecision(input)
      )
      const job = await this.enqueueJob(
        trx,
        input.tenantId,
        'relation',
        candidate.id,
        'promote_relation',
        `relation:${candidate.id}:${candidate.source_hash}`
      )
      return {
        candidate: updated,
        job,
        reviewEvent,
        candidateRevision: candidateRevision + 1,
        exactRetry: false,
      }
    })
  }

  async reviewMemoryCandidate(input: ReviewMemoryCandidateInput) {
    return this.runInTransaction(async (trx) => {
      const candidate = await trx
        .selectFrom('prepared_memory_candidate')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.candidateId)
        .forUpdate()
        .executeTakeFirst()
      if (!candidate) return null
      const governedRetry = input.governedOperationId
        ? await this.findGovernedReviewEvent(
            trx,
            input.tenantId,
            'memory',
            candidate.id,
            input.governedOperationId
          )
        : null
      if (governedRetry) {
        const expectedAction = input.action === 'accept' ? 'accepted' : 'rejected'
        if (
          governedRetry.action !== expectedAction ||
          !reviewedCandidateMatches(candidate.candidate_status, input.action)
        ) {
          throw new Error('CONFLICT: governed candidate review operation was reused.')
        }
        return {
          candidate,
          job:
            input.action === 'accept'
              ? await this.findPromotionJob(trx, input.tenantId, 'memory', candidate.id)
              : null,
          reviewEvent: governedRetry,
          candidateRevision: await this.readCandidateReviewRevision(
            trx,
            input.tenantId,
            'memory',
            candidate.id
          ),
          exactRetry: true,
        }
      }
      const candidateRevision = await this.readCandidateReviewRevision(
        trx,
        input.tenantId,
        'memory',
        candidate.id
      )
      if (input.expectedRevision !== undefined && input.expectedRevision !== candidateRevision) {
        throw new Error('STALE_REVISION: memory candidate review revision changed.')
      }
      if (
        candidate.invalidated_at ||
        candidate.candidate_status !== 'pending' ||
        candidate.policy_state !== 'review_required' ||
        !candidate.source_hash
      ) {
        throw new Error('CONFLICT: memory candidate is no longer reviewable.')
      }
      await this.assertCurrentSources(
        trx,
        input.tenantId,
        candidate.evidence,
        this.objectRefIds(candidate.source_refs)
      )
      if (
        input.action === 'accept' &&
        Array.isArray(candidate.contradiction_refs) &&
        candidate.contradiction_refs.length > 0
      ) {
        throw new Error('POLICY_BLOCKED: contradicted memory cannot be accepted.')
      }
      if (
        input.action === 'accept' &&
        candidate.sensitive_category &&
        !input.explicitSensitiveConfirmation
      ) {
        throw new Error('CONFIRMATION_REQUIRED: sensitive memory requires explicit confirmation.')
      }
      const now = new Date()
      const accepted = input.action === 'accept'
      const updated = await trx
        .updateTable('prepared_memory_candidate')
        .set({
          candidate_status: accepted ? 'accepted' : 'rejected',
          policy_state: accepted ? 'accepted' : 'rejected',
          reviewed_by: input.actorUserId,
          reviewed_at: now,
          rejection_reason: accepted ? null : (input.reason ?? null),
          updated_at: now,
        } as any)
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', candidate.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      const reviewEvent = await this.addReviewEvent(
        trx,
        input.tenantId,
        'memory',
        candidate.id,
        accepted ? 'accepted' : 'rejected',
        input.actorUserId,
        input.reason ?? null,
        {
          explicit_sensitive_confirmation: Boolean(input.explicitSensitiveConfirmation),
          ...governedReviewDecision(input),
        },
        now
      )
      const job = accepted
        ? await this.enqueueJob(
            trx,
            input.tenantId,
            'memory',
            candidate.id,
            'promote_memory',
            `memory:${candidate.id}:${candidate.source_hash}`,
            candidate.valid_from && candidate.valid_from > now ? candidate.valid_from : now
          )
        : null
      return {
        candidate: updated,
        job,
        reviewEvent,
        candidateRevision: candidateRevision + 1,
        exactRetry: false,
      }
    })
  }

  async listReviewQueue(input: {
    tenantId: string
    kind?: 'relation' | 'memory'
    limit?: number
    audience?: 'human' | 'agent'
    userId?: string
    sharedChat?: boolean
  }) {
    await this.invalidateStaleCandidates(input.tenantId)
    const access = input.audience === 'agent'
      ? await resolvePreparedObjectMailboxAccess(this.db, { tenantId: input.tenantId, userId: input.userId, use: 'reading' })
      : null
    if (access && input.sharedChat) access.hasActiveMailbox = false
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200)
    const [relations, memories] = await Promise.all([
      input.kind === 'memory'
        ? []
        : this.db
            .selectFrom('prepared_object_relation_candidate')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('candidate_status', 'in', ['pending', 'candidate'])
            .where('policy_state', 'in', ['review_required', 'blocked'])
            .where('invalidated_at', 'is', null)
            .$if(Boolean(access), query => query.where(candidateSourcesReadable('relation', access!, input.sharedChat)))
            .orderBy('created_at', 'asc')
            .limit(limit)
            .execute(),
      input.kind === 'relation'
        ? []
        : this.db
            .selectFrom('prepared_memory_candidate')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('candidate_status', '=', 'pending')
            .where('policy_state', '=', 'review_required')
            .where('invalidated_at', 'is', null)
            .$if(Boolean(access), query => query.where(candidateSourcesReadable('memory', access!, input.sharedChat)))
            .orderBy('created_at', 'asc')
            .limit(limit)
            .execute(),
    ])
    const visibleMemories =
      input.audience === 'agent'
        ? memories.map((candidate) => ({
            ...candidate,
            memory_text: candidate.sensitive_category
              ? '[sensitive memory pending human review]'
              : redactSensitiveText(candidate.memory_text),
          }))
        : memories
    return {
      schema: 'sara.memory-firewall-review-queue.v1',
      relations,
      memories: visibleMemories,
      total: relations.length + visibleMemories.length,
    }
  }

  /** Explicit operator recovery only; promotion stays behind the normal worker's policy checks. */
  async retryFailedRelationJobs(input: { tenantId: string; jobIds: readonly string[] }) {
    if (
      !input.tenantId ||
      input.jobIds.length === 0 ||
      input.jobIds.length > 500 ||
      new Set(input.jobIds).size !== input.jobIds.length
    ) {
      throw new Error('VALIDATION_ERROR: provide 1–500 distinct job IDs and a tenant.')
    }
    return this.runInTransaction(async (trx) => {
      const scheduled_job_ids: string[] = []
      await sql`SET LOCAL lock_timeout = '2s'`.execute(trx)
      const refused: Array<{ job_id: string; reason: string }> = []
      const pairs = new Set<string>()
      for (const jobId of [...input.jobIds].sort()) {
        const refuse = (reason: string) => refused.push({ job_id: jobId, reason })
        const job = await trx
          .selectFrom('memory_firewall_job')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', jobId)
          .forUpdate()
          .executeTakeFirst()
        if (!job || job.status !== 'failed') {
          refuse('NOT_FOUND_OR_NOT_FAILED')
          continue
        }
        if (job.candidate_kind !== 'relation' || job.action !== 'promote_relation') {
          refuse('NOT_RELATION_PROMOTION')
          continue
        }
        const candidate = await trx
          .selectFrom('prepared_object_relation_candidate')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', job.candidate_id)
          .forUpdate()
          .executeTakeFirst()
        if (
          !candidate ||
          !candidate.target_object_ref_id ||
          candidate.invalidated_at ||
          !candidate.source_hash ||
          ['stale', 'rejected', 'promoted'].includes(candidate.candidate_status)
        ) {
          refuse('UNRESOLVED_OR_STALE')
          continue
        }
        if (
          candidate.candidate_status !== 'accepted' &&
          candidate.policy_state !== 'auto_accept_eligible'
        ) {
          refuse('NOT_ACCEPTED')
          continue
        }
        const pair = JSON.stringify([
          candidate.source_object_ref_id,
          candidate.relation_type,
          candidate.target_object_ref_id,
        ])
        if (pairs.has(pair)) {
          refuse('DUPLICATE_PAIR')
          continue
        }
        const existing = await trx
          .selectFrom('object_relationship')
          .select('id')
          .where('tenant_id', '=', input.tenantId)
          .where('source_object_ref_id', '=', candidate.source_object_ref_id)
          .where('target_object_ref_id', '=', candidate.target_object_ref_id)
          .where('relationship_type', '=', candidate.relation_type)
          .where('entity_field_definition_id', 'is', null)
          .executeTakeFirst()
        if (existing) {
          refuse('RELATION_EXISTS')
          continue
        }
        pairs.add(pair)
        await trx
          .updateTable('memory_firewall_job')
          .set({
            status: 'retry_scheduled',
            run_after: new Date(),
            updated_at: new Date(),
            lease_owner: null,
            lease_until: null,
            // Retain attempt/max_attempts: this authorizes one further claim, not a fresh retry budget.
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', job.id)
          .where('status', '=', 'failed')
          .execute()
        scheduled_job_ids.push(job.id)
      }
      return { scheduled_job_ids, refused }
    })
  }

  async discoverJobs(limit = 25, scope: MemoryFirewallJobScope = {}): Promise<FirewallJob[]> {
    if (scope.tenantIds?.length === 0) return []

    await this.recoverExpiredJobs(scope)
    await this.sweepDueLifecycle(50, scope)
    let query = this.db
      .selectFrom('memory_firewall_job')
      .selectAll()
      .where('status', 'in', ['pending', 'retry_scheduled'])
      .where('run_after', '<=', new Date())
    if (scope.tenantIds) query = query.where('tenant_id', 'in', [...scope.tenantIds])
    if (scope.sourceCutoff) query = query.where('created_at', '>', scope.sourceCutoff)
    return query.orderBy('run_after', 'asc').orderBy('created_at', 'asc').limit(limit).execute()
  }

  async sweepDueLifecycle(tenantLimit = 50, scope: MemoryFirewallJobScope = {}): Promise<number> {
    if (scope.tenantIds?.length === 0) return 0

    const tenantFilter = scope.tenantIds
      ? sql`WHERE tenant_id IN (${sql.join(scope.tenantIds.map((tenantId) => sql`${tenantId}::uuid`))})`
      : sql``
    const relationCutoff = scope.sourceCutoff ? sql`AND created_at > ${scope.sourceCutoff}` : sql``
    const memoryCutoff = scope.sourceCutoff ? sql`AND created_at > ${scope.sourceCutoff}` : sql``
    const rows = await sql<{ tenant_id: string }>`
      SELECT tenant_id FROM (
        SELECT tenant_id
        FROM prepared_object_relation_candidate
        WHERE invalidated_at IS NULL
          AND expires_at IS NOT NULL
          AND expires_at <= NOW()
          ${relationCutoff}
        UNION
        SELECT tenant_id
        FROM prepared_memory_candidate
        WHERE invalidated_at IS NULL
          AND (
            (valid_until IS NOT NULL AND valid_until <= NOW())
            OR (decay_after IS NOT NULL AND decay_after <= NOW())
          )
          ${memoryCutoff}
      ) AS due
      ${tenantFilter}
      ORDER BY tenant_id
      LIMIT ${Math.min(Math.max(tenantLimit, 1), 500)}
    `.execute(this.db)
    let invalidated = 0
    for (const row of rows.rows) {
      const result = await this.invalidateStaleCandidates(row.tenant_id)
      invalidated += result.relations + result.memories
    }
    return invalidated
  }

  async recoverExpiredJobs(scope: MemoryFirewallJobScope = {}): Promise<number> {
    if (scope.tenantIds?.length === 0) return 0

    const tenantFilter = scope.tenantIds
      ? sql`AND tenant_id IN (${sql.join(scope.tenantIds.map((tenantId) => sql`${tenantId}::uuid`))})`
      : sql``
    const sourceCutoff = scope.sourceCutoff ? sql`AND created_at > ${scope.sourceCutoff}` : sql``
    const result = await sql`
      UPDATE memory_firewall_job
      SET
        status = CASE WHEN attempt >= max_attempts THEN 'failed' ELSE 'retry_scheduled' END,
        run_after = CASE WHEN attempt >= max_attempts THEN run_after ELSE NOW() END,
        lease_owner = NULL,
        lease_until = NULL,
        error_json = jsonb_build_object(
          'code', 'LEASE_EXPIRED',
          'message', 'The previous Memory Firewall worker lease expired before completion.'
        ),
        updated_at = NOW()
      WHERE status = 'running'
        AND (lease_until IS NULL OR lease_until < NOW())
        ${tenantFilter}
        ${sourceCutoff}
    `.execute(this.db)
    return Number(result.numAffectedRows ?? 0)
  }

  async claimJob(input: {
    tenantId: string
    jobId: string
    workerId: string
    leaseSeconds: number
    sourceCutoff?: Date
  }) {
    const sourceCutoff = input.sourceCutoff ? sql`AND created_at > ${input.sourceCutoff}` : sql``
    const result = await sql<FirewallJob>`
      UPDATE memory_firewall_job SET
        status = 'running', attempt = attempt + 1, lease_owner = ${input.workerId},
        lease_until = NOW() + (${input.leaseSeconds}::text || ' seconds')::interval,
        lease_generation = lease_generation + 1, updated_at = NOW()
      WHERE tenant_id = ${input.tenantId}::uuid AND id = ${input.jobId}::uuid
        AND status IN ('pending', 'retry_scheduled') AND run_after <= NOW()
        AND (lease_until IS NULL OR lease_until < NOW())
        ${sourceCutoff}
      RETURNING *
    `.execute(this.db)
    return result.rows[0] ?? null
  }

  async executeClaimedJob(input: {
    tenantId: string
    jobId: string
    workerId: string
    leaseGeneration: number
    beforeExecution?: () => Promise<void>
  }) {
    const job = await this.db
      .selectFrom('memory_firewall_job')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.jobId)
      .where('status', '=', 'running')
      .where('lease_owner', '=', input.workerId)
      .where('lease_generation', '=', String(input.leaseGeneration))
      .executeTakeFirst()
    if (!job) throw new Error('LEASE_LOST: Memory Firewall job lease is no longer owned.')
    try {
      await input.beforeExecution?.()
      const result =
        job.action === 'promote_relation'
          ? await this.promoteRelation(job)
          : job.action === 'promote_memory'
            ? await this.promoteMemory(job)
            : await this.invalidateCandidate(job)
      await this.db
        .updateTable('memory_firewall_job')
        .set({
          status: 'completed',
          result_json: jsonb(result),
          completed_at: new Date(),
          lease_owner: null,
          lease_until: null,
          updated_at: new Date(),
        } as any)
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', job.id)
        .where('lease_generation', '=', String(input.leaseGeneration))
        .execute()
      return result
    } catch (error) {
      const message = redactSensitiveErrorMessage(error)
      const nonRetryable =
        /^(POLICY_BLOCKED|STALE_SOURCE|CONFLICT|VALIDATION_ERROR|CONFIRMATION_REQUIRED):/.test(
          message
        )
      if (message.startsWith('STALE_SOURCE:')) {
        await this.invalidateStaleCandidates(input.tenantId)
      }
      const retry = !nonRetryable && job.attempt < job.max_attempts
      await this.db
        .updateTable('memory_firewall_job')
        .set({
          status: retry ? 'retry_scheduled' : nonRetryable ? 'skipped' : 'failed',
          error_json: jsonb({ message }),
          run_after: retry
            ? new Date(Date.now() + 60_000 * Math.max(job.attempt, 1))
            : job.run_after,
          lease_owner: null,
          lease_until: null,
          updated_at: new Date(),
        } as any)
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', job.id)
        .where('lease_generation', '=', String(input.leaseGeneration))
        .execute()
      throw error
    }
  }

  async invalidateStaleCandidates(
    tenantId: string,
    objectRefId?: string
  ): Promise<{ relations: number; memories: number }> {
    const now = new Date()
    let relationQuery = this.db
      .selectFrom('prepared_object_relation_candidate')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('invalidated_at', 'is', null)
      .where('candidate_status', 'not in', ['rejected', 'superseded', 'stale'])
    if (objectRefId) {
      relationQuery = relationQuery.where((eb) =>
        eb.or([
          eb('source_object_ref_id', '=', objectRefId),
          eb('target_object_ref_id', '=', objectRefId),
        ])
      )
    }
    const relationCandidates = await relationQuery.execute()
    let relationCount = 0
    for (const candidate of relationCandidates) {
      const versions = this.sourceVersions(candidate.evidence)
      const refs = uniqueStrings([
        candidate.source_object_ref_id,
        candidate.target_object_ref_id ?? '',
      ])
      const sources = refs.length
        ? await this.db
            .selectFrom('object_ref')
            .select(['id', 'source_version', 'deleted_at', 'no_ai_usage'])
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', refs)
            .execute()
        : []
      const stale =
        sources.length !== refs.length ||
        sources.some(
          (source) =>
            source.deleted_at !== null ||
            source.no_ai_usage ||
            (versions[source.id] !== undefined && versions[source.id] !== source.source_version)
        ) ||
        Boolean(candidate.expires_at && candidate.expires_at <= now)
      if (!stale) continue
      await this.runInTransaction(async (trx) => {
        await trx
          .updateTable('prepared_object_relation_candidate')
          .set({
            candidate_status: 'stale',
            policy_state: 'stale',
            invalidated_at: now,
            updated_at: now,
          } as any)
          .where('tenant_id', '=', tenantId)
          .where('id', '=', candidate.id)
          .execute()
        if (candidate.promoted_relationship_id) {
          await trx
            .updateTable('object_relationship')
            .set({ is_active: false, valid_to: now, updated_at: now })
            .where('tenant_id', '=', tenantId)
            .where('id', '=', candidate.promoted_relationship_id)
            .execute()
        }
        await this.addReviewEvent(
          trx,
          tenantId,
          'relation',
          candidate.id,
          'invalidated',
          null,
          'source_or_lifecycle_invalidated',
          {}
        )
      })
      relationCount++
    }

    let memoryQuery = this.db
      .selectFrom('prepared_memory_candidate')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('invalidated_at', 'is', null)
      .where('candidate_status', 'not in', ['rejected', 'superseded', 'stale'])
    if (objectRefId) {
      memoryQuery = memoryQuery.where((eb) =>
        eb.or([
          eb('object_ref_id', '=', objectRefId),
          sql<boolean>`source_refs @> ${JSON.stringify([`object_ref:${objectRefId}`])}::jsonb`,
        ])
      )
    }
    const memoryCandidates = await memoryQuery.execute()
    let memoryCount = 0
    for (const row of memoryCandidates) {
      const versions = this.sourceVersions(row.evidence)
      const refs = uniqueStrings(
        (row.source_refs as unknown[])
          .filter((value): value is string => typeof value === 'string')
          .map((value) =>
            value.startsWith('object_ref:') ? value.slice('object_ref:'.length) : ''
          )
      )
      const sources = refs.length
        ? await this.db
            .selectFrom('object_ref')
            .select(['id', 'source_version', 'deleted_at', 'no_ai_usage'])
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', refs)
            .execute()
        : []
      const stale =
        sources.length !== refs.length ||
        sources.some(
          (source) =>
            source.deleted_at !== null ||
            source.no_ai_usage ||
            (versions[source.id] !== undefined && versions[source.id] !== source.source_version)
        ) ||
        Boolean(row.valid_until && row.valid_until <= now) ||
        Boolean(row.decay_after && row.decay_after <= now)
      if (!stale) continue
      await this.runInTransaction(async (trx) => {
        await trx
          .updateTable('prepared_memory_candidate')
          .set({
            candidate_status: 'stale',
            policy_state: 'stale',
            invalidated_at: now,
            updated_at: now,
          } as any)
          .where('tenant_id', '=', tenantId)
          .where('id', '=', row.id)
          .execute()
        if (row.ai_knowledge_record_id)
          await trx
            .updateTable('ai_knowledge_record')
            .set({ is_current: false, invalidated_at: now, updated_at: now })
            .where('tenant_id', '=', tenantId)
            .where('id', '=', row.ai_knowledge_record_id)
            .execute()
        await this.addReviewEvent(
          trx,
          tenantId,
          'memory',
          row.id,
          'invalidated',
          null,
          'source_or_lifecycle_invalidated',
          {}
        )
      })
      memoryCount++
    }
    return { relations: relationCount, memories: memoryCount }
  }

  private async promoteRelation(job: FirewallJob) {
    return this.runInTransaction(async (trx) => {
      const candidate = await trx
        .selectFrom('prepared_object_relation_candidate')
        .selectAll()
        .where('tenant_id', '=', job.tenant_id)
        .where('id', '=', job.candidate_id)
        .forUpdate()
        .executeTakeFirstOrThrow()
      if (!candidate.target_object_ref_id || candidate.invalidated_at || !candidate.source_hash)
        throw new Error('POLICY_BLOCKED: relation candidate is not promotable.')
      if (
        candidate.candidate_status !== 'accepted' &&
        candidate.policy_state !== 'auto_accept_eligible'
      )
        throw new Error('POLICY_BLOCKED: relation candidate has not been accepted.')
      const [source, target, definition] = await Promise.all([
        this.loadUsableObject(trx, job.tenant_id, candidate.source_object_ref_id),
        this.loadUsableObject(trx, job.tenant_id, candidate.target_object_ref_id),
        trx
          .selectFrom('relationship_type_definition')
          .selectAll()
          .where('relationship_type', '=', candidate.relation_type)
          .where('is_active', '=', true)
          .executeTakeFirst(),
      ])
      if (!source || !target || !definition)
        throw new Error('POLICY_BLOCKED: relation source, target, or policy is unavailable.')
      await this.assertCurrentSources(trx, job.tenant_id, candidate.evidence, [
        source.id,
        target.id,
      ])
      await this.loadUsableEvidenceObjects(
        trx,
        job.tenant_id,
        this.evidenceRefs(candidate.evidence)
      )
      if (!candidate.reviewed_by) {
        const policyAllowsDeterministic =
          candidate.resolution_tier === 'deterministic' &&
          ['deterministic_only', 'high_confidence'].includes(definition.auto_confirm_policy)
        if (!policyAllowsDeterministic) {
          throw new Error(
            'POLICY_BLOCKED: relation requires human review under the current policy.'
          )
        }
      }
      const now = new Date()
      const relationship = await trx
        .insertInto('object_relationship')
        .values({
          tenant_id: job.tenant_id,
          source_object_ref_id: source.id,
          target_object_ref_id: target.id,
          relationship_type: candidate.relation_type,
          relationship_label: candidate.relation_label,
          direction: 'outbound',
          source_method: candidate.reviewed_by ? 'human_reviewed' : 'system_confirmed',
          confidence:
            Number(candidate.confidence_score) >= 80
              ? 'high'
              : Number(candidate.confidence_score) >= 50
                ? 'medium'
                : 'low',
          confidence_score: candidate.confidence_score,
          evidence_refs: jsonb(this.evidenceRefs(candidate.evidence)),
          verified_snippet_ids: candidate.verified_snippet_ids,
          is_active: true,
          valid_from: now,
          valid_to: null,
        } as any)
        .onConflict((oc) =>
          oc
            .columns([
              'tenant_id',
              'source_object_ref_id',
              'target_object_ref_id',
              'relationship_type',
            ])
            .where('entity_field_definition_id', 'is', null)
            .doUpdateSet({
              relationship_label: candidate.relation_label,
              source_method: candidate.reviewed_by ? 'human_reviewed' : 'system_confirmed',
              confidence_score: candidate.confidence_score,
              evidence_refs: jsonb(this.evidenceRefs(candidate.evidence)),
              is_active: true,
              updated_at: now,
            } as any)
        )
        .returningAll()
        .executeTakeFirstOrThrow()
      await trx
        .updateTable('prepared_object_relation_candidate')
        .set({
          candidate_status: 'promoted',
          policy_state: 'promoted',
          promoted_relationship_id: relationship.id,
          updated_at: now,
        } as any)
        .where('tenant_id', '=', job.tenant_id)
        .where('id', '=', candidate.id)
        .execute()
      if (candidate.supersedes_candidate_id) {
        await trx
          .updateTable('prepared_object_relation_candidate')
          .set({
            candidate_status: 'superseded',
            policy_state: 'stale',
            invalidated_at: now,
            updated_at: now,
          } as any)
          .where('tenant_id', '=', job.tenant_id)
          .where('id', '=', candidate.supersedes_candidate_id)
          .where('id', '!=', candidate.id)
          .execute()
        await this.addReviewEvent(
          trx,
          job.tenant_id,
          'relation',
          candidate.supersedes_candidate_id,
          'superseded',
          candidate.reviewed_by,
          null,
          { superseded_by: candidate.id }
        )
      }
      await this.addReviewEvent(
        trx,
        job.tenant_id,
        'relation',
        candidate.id,
        'promoted',
        candidate.reviewed_by,
        null,
        { relationship_id: relationship.id }
      )
      return { candidate_id: candidate.id, relationship_id: relationship.id }
    })
  }

  private async promoteMemory(job: FirewallJob) {
    const candidate = await this.db
      .selectFrom('prepared_memory_candidate')
      .selectAll()
      .where('tenant_id', '=', job.tenant_id)
      .where('id', '=', job.candidate_id)
      .executeTakeFirstOrThrow()
    const now = this.clock()
    const retryingCompletedPrimary = candidate.candidate_status === 'promoted'
    this.assertMemoryPromotionEligible(candidate, now, retryingCompletedPrimary)
    if (Array.isArray(candidate.contradiction_refs) && candidate.contradiction_refs.length)
      throw new Error('POLICY_BLOCKED: contradicted memory cannot be promoted.')
    if (!(await this.loadUsableObject(this.db, job.tenant_id, candidate.object_ref_id))) {
      throw new Error('POLICY_BLOCKED: memory object is unavailable for AI use.')
    }
    await this.assertCurrentSources(
      this.db,
      job.tenant_id,
      candidate.evidence,
      this.objectRefIds(candidate.source_refs)
    )
    const evidenceRefs = this.evidenceRefs(candidate.evidence)
    if (!evidenceRefs.length)
      throw new Error('POLICY_BLOCKED: memory has no current source references.')
    await this.loadUsableEvidenceObjects(this.db, job.tenant_id, evidenceRefs)
    if (retryingCompletedPrimary && candidate.ai_knowledge_record_id) {
      const record = await this.loadCompletedPrimaryMemoryRecord(candidate, job.tenant_id)
      return {
        candidate_id: candidate.id,
        knowledge_record_id: record.id,
        primary_reused: true,
        atomic_unit: null,
      }
    }

    const materialization = await this.runCanonicalMemoryAtomicUnit({
      candidate,
      evidenceRefs,
    })
    await this.completeCanonicalMemoryPromotion(candidate, now, {
      operationId: materialization.materialization_operation_id,
      unitId: materialization.atomic_unit_id,
    })
    return {
      candidate_id: candidate.id,
      knowledge_record_id: null,
      primary_reused: retryingCompletedPrimary,
      atomic_unit: {
        operation_id: materialization.materialization_operation_id,
        unit_id: materialization.atomic_unit_id,
      },
    }
  }

  private assertMemoryPromotionEligible(
    candidate: Database['prepared_memory_candidate'],
    now: Date,
    retryingCompletedPrimary: boolean
  ): void {
    const expectedStatus = retryingCompletedPrimary ? 'promoted' : 'accepted'
    const expectedPolicy = retryingCompletedPrimary ? 'promoted' : 'accepted'
    if (
      candidate.candidate_status !== expectedStatus ||
      candidate.policy_state !== expectedPolicy ||
      !candidate.review_required ||
      !candidate.reviewed_by ||
      !candidate.reviewed_at ||
      candidate.reviewed_at.getTime() > now.getTime() ||
      candidate.invalidated_at ||
      !candidate.source_hash ||
      !candidate.idempotency_key ||
      (candidate.valid_until && candidate.valid_until.getTime() <= now.getTime()) ||
      (candidate.decay_after && candidate.decay_after.getTime() <= now.getTime()) ||
      (!retryingCompletedPrimary && Boolean(candidate.ai_knowledge_record_id))
    ) {
      throw new Error('POLICY_BLOCKED: memory candidate has not passed current human review.')
    }
  }

  private async loadCompletedPrimaryMemoryRecord(
    candidate: Database['prepared_memory_candidate'],
    tenantId: string
  ): Promise<Database['ai_knowledge_record']> {
    const record = await this.db
      .selectFrom('ai_knowledge_record')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', candidate.ai_knowledge_record_id!)
      .where('source_hash', '=', candidate.source_hash)
      .where('is_current', '=', true)
      .where('invalidated_at', 'is', null)
      .executeTakeFirst()
    if (!record) {
      throw new Error(
        'CONFLICT: promoted memory candidate has no current authoritative compatibility record.'
      )
    }
    return record
  }

  private async completeCanonicalMemoryPromotion(
    candidate: Database['prepared_memory_candidate'],
    now: Date,
    materialization: { readonly operationId: string; readonly unitId: string }
  ): Promise<void> {
    if (candidate.candidate_status === 'promoted' && !candidate.ai_knowledge_record_id) return
    await this.runInTransaction(async (trx) => {
      const promoted = await trx
        .updateTable('prepared_memory_candidate')
        .set({
          candidate_status: 'promoted',
          policy_state: 'promoted',
          ai_knowledge_record_id: null,
          valid_from: candidate.valid_from ?? now,
          updated_at: now,
        } as any)
        .where('tenant_id', '=', candidate.tenant_id)
        .where('id', '=', candidate.id)
        .where('candidate_status', '=', 'accepted')
        .where('policy_state', '=', 'accepted')
        .where('invalidated_at', 'is', null)
        .where('source_hash', '=', candidate.source_hash)
        .where('idempotency_key', '=', candidate.idempotency_key!)
        .where('reviewed_by', '=', candidate.reviewed_by!)
        .where('reviewed_at', '=', candidate.reviewed_at!)
        .where((eb) =>
          eb.or([eb('valid_until', 'is', null), eb('valid_until', '>', now)])
        )
        .where((eb) => eb.or([eb('decay_after', 'is', null), eb('decay_after', '>', now)]))
        .returning('id')
        .executeTakeFirst()
      if (!promoted) {
        throw new Error('CONFLICT: reviewed memory promotion lost its source fence.')
      }
      if (candidate.supersedes_candidate_id) {
        await trx
          .updateTable('prepared_memory_candidate')
          .set({
            candidate_status: 'superseded',
            policy_state: 'stale',
            invalidated_at: now,
            updated_at: now,
          } as any)
          .where('tenant_id', '=', candidate.tenant_id)
          .where('id', '=', candidate.supersedes_candidate_id)
          .execute()
        await this.addReviewEvent(
          trx,
          candidate.tenant_id,
          'memory',
          candidate.supersedes_candidate_id,
          'superseded',
          candidate.reviewed_by,
          null,
          { superseded_by: candidate.id }
        )
      }
      await this.addReviewEvent(
        trx,
        candidate.tenant_id,
        'memory',
        candidate.id,
        'promoted',
        candidate.reviewed_by,
        null,
        {
          atomic_unit_id: materialization.unitId,
          materialization_operation_id: materialization.operationId,
        }
      )
    })
  }

  private async runCanonicalMemoryAtomicUnit(input: {
    readonly candidate: Database['prepared_memory_candidate']
    readonly evidenceRefs: readonly string[]
  }): Promise<{
    readonly materialization_operation_id: string
    readonly atomic_unit_id: string
  }> {
    const proposalState = input.candidate.evidence?.atomic_unit_semantic_proposal_state
    const rawProposal = input.candidate.evidence?.atomic_unit_semantic_proposal
    if (proposalState === 'invalid') {
      throw new Error('VALIDATION_ERROR: reviewed memory has an invalid Atomic Unit proposal.')
    }
    if (!rawProposal) {
      throw new Error('POLICY_BLOCKED: reviewed memory has no structured Atomic Unit proposal.')
    }
    const parsed = AtomicUnitCandidateV1Schema.safeParse(rawProposal)
    if (!parsed.success) {
      throw new Error('VALIDATION_ERROR: reviewed memory has an invalid Atomic Unit proposal.')
    }
    const hook = await this.getAtomicUnitPromotionHook()
    if (!hook.promoteCanonical) {
      throw new Error('CONFLICT: canonical Atomic Unit promotion runtime is unavailable.')
    }
    const result = await hook.promoteCanonical({
      tenantId: input.candidate.tenant_id,
      candidateId: input.candidate.id,
      promotionIdempotencyKey: input.candidate.idempotency_key!,
      objectRefId: input.candidate.object_ref_id,
      sourceHash: input.candidate.source_hash,
      sourceRefs: uniqueStrings(
        Array.isArray(input.candidate.source_refs) ? input.candidate.source_refs : []
      ),
      evidenceRefs: [...input.evidenceRefs],
      reviewedBy: input.candidate.reviewed_by!,
      reviewedAt: input.candidate.reviewed_at!,
      validUntil: input.candidate.valid_until,
      semanticProposal: parsed.data,
    })
    if (
      result.status === 'persisted' &&
      result.materialization_operation_id &&
      result.atomic_unit_id
    ) {
      return {
        materialization_operation_id: result.materialization_operation_id,
        atomic_unit_id: result.atomic_unit_id,
      }
    }
    if (result.status === 'failed') {
      throw result.error instanceof Error
        ? result.error
        : new Error(`Atomic Unit promotion failed during ${result.phase}.`)
    }
    if (result.status === 'blocked' && result.reason === 'source_invalidated') {
      throw new Error('STALE_SOURCE: reviewed memory source policy changed before promotion.')
    }
    if (result.status === 'blocked') {
      throw new Error(`VALIDATION_ERROR: Atomic Unit promotion was blocked (${result.reason}).`)
    }
    throw new Error(`POLICY_BLOCKED: Atomic Unit promotion is unavailable (${result.reason}).`)
  }

  private async getAtomicUnitPromotionHook(): Promise<MemoryFirewallAtomicUnitShadowHook> {
    if (this.atomicUnitShadow) return this.atomicUnitShadow
    const { createMemoryFirewallAtomicUnitShadowHook } = await import(
      './MemoryFirewallAtomicUnitShadowRuntime'
    )
    this.atomicUnitShadow = createMemoryFirewallAtomicUnitShadowHook(
      this.db as Kysely<Database>
    )
    return this.atomicUnitShadow
  }

  private async invalidateCandidate(job: FirewallJob) {
    const table =
      job.candidate_kind === 'relation'
        ? 'prepared_object_relation_candidate'
        : 'prepared_memory_candidate'
    await (this.db.updateTable(table as any) as any)
      .set({
        candidate_status: 'stale',
        policy_state: 'stale',
        invalidated_at: new Date(),
        updated_at: new Date(),
      })
      .where('tenant_id', '=', job.tenant_id)
      .where('id', '=', job.candidate_id)
      .execute()
    return { candidate_id: job.candidate_id, invalidated: true }
  }

  private loadUsableObject(db: Kysely<Database>, tenantId: string, objectRefId: string) {
    return db
      .selectFrom('object_ref')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', objectRefId)
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .executeTakeFirst()
  }

  private evidenceRefs(evidence: Record<string, any> | null | undefined): string[] {
    const value = evidence?.evidence_refs
    return Array.isArray(value)
      ? uniqueStrings(value.filter((item): item is string => typeof item === 'string'))
      : []
  }

  private objectRefIds(sourceRefs: unknown): string[] {
    if (!Array.isArray(sourceRefs)) return []
    return uniqueStrings(
      sourceRefs
        .filter((item): item is string => typeof item === 'string')
        .map((ref) => objectRefIdFromEvidence(ref) ?? '')
    )
  }

  private async loadUsableEvidenceObjects(
    db: Kysely<Database>,
    tenantId: string,
    evidenceRefs: string[]
  ) {
    const refs = uniqueStrings(evidenceRefs)
    const objectRefIds = refs.map(objectRefIdFromEvidence)
    if (
      refs.length === 0 ||
      objectRefIds.some((value) => !value) ||
      new Set(objectRefIds).size !== refs.length
    ) {
      throw new Error(
        'POLICY_BLOCKED: evidence must contain unique tenant-scoped object_ref references.'
      )
    }
    const ids = objectRefIds.filter((value): value is string => Boolean(value))
    const rows = await db
      .selectFrom('object_ref')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', ids)
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .execute()
    if (rows.length !== ids.length) {
      throw new Error(
        'POLICY_BLOCKED: one or more evidence references are missing, cross-tenant, deleted, or excluded from AI use.'
      )
    }
    return rows
  }

  private async assertCurrentSources(
    db: Kysely<Database>,
    tenantId: string,
    evidence: Record<string, any>,
    sourceObjectRefIds: string[]
  ): Promise<void> {
    const refs = uniqueStrings(sourceObjectRefIds)
    if (refs.length === 0) {
      throw new Error('STALE_SOURCE: candidate has no current source object references.')
    }
    const sources = await db
      .selectFrom('object_ref')
      .select(['id', 'source_version', 'deleted_at', 'no_ai_usage'])
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', refs)
      .execute()
    const versions = this.sourceVersions(evidence)
    const stale =
      sources.length !== refs.length ||
      sources.some(
        (source) =>
          source.deleted_at !== null ||
          source.no_ai_usage ||
          (versions[source.id] !== undefined && versions[source.id] !== source.source_version)
      )
    if (stale) {
      throw new Error(
        'STALE_SOURCE: candidate source changed, was deleted, or is no longer available for AI use.'
      )
    }
  }

  private sourceVersions(evidence: Record<string, any>): Record<string, number> {
    const value = evidence?.source_versions
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, number] => Number.isInteger(entry[1]))
    )
  }

  private async addReviewEvent(
    db: Kysely<Database>,
    tenantId: string,
    kind: 'relation' | 'memory',
    candidateId: string,
    action: Database['prepared_candidate_review_event']['action'],
    actor: string | null,
    reason: string | null,
    decision: unknown,
    createdAt?: Date
  ) {
    return db
      .insertInto('prepared_candidate_review_event')
      .values({
        tenant_id: tenantId,
        candidate_kind: kind,
        candidate_id: candidateId,
        action,
        actor_user_id: actor,
        reason,
        decision_json: jsonb(decision),
        ...(createdAt ? { created_at: createdAt } : {}),
      } as any)
      .returningAll()
      .executeTakeFirstOrThrow()
  }

  private async findGovernedReviewEvent(
    db: Kysely<Database>,
    tenantId: string,
    kind: 'relation' | 'memory',
    candidateId: string,
    operationId: string
  ) {
    const result = await sql<Database['prepared_candidate_review_event']>`
      SELECT *
      FROM public.prepared_candidate_review_event
      WHERE tenant_id = ${tenantId}::uuid
        AND candidate_kind = ${kind}
        AND candidate_id = ${candidateId}::uuid
        AND decision_json ->> 'governed_operation_id' = ${operationId}
      ORDER BY created_at ASC, id ASC
      LIMIT 2
    `.execute(db)
    if (result.rows.length > 1) {
      throw new Error('CONFLICT: governed candidate review evidence is duplicated.')
    }
    return result.rows[0] ?? null
  }

  private async readCandidateReviewRevision(
    db: Kysely<Database>,
    tenantId: string,
    kind: 'relation' | 'memory',
    candidateId: string
  ): Promise<number> {
    const result = await sql<{ readonly revision: string }>`
      SELECT count(*)::text AS revision
      FROM public.prepared_candidate_review_event
      WHERE tenant_id = ${tenantId}::uuid
        AND candidate_kind = ${kind}
        AND candidate_id = ${candidateId}::uuid
        AND action IN ('accepted', 'rejected')
    `.execute(db)
    const revision = Number(result.rows[0]?.revision ?? -1)
    if (!Number.isSafeInteger(revision) || revision < 0 || revision > 1) {
      throw new Error('CONFLICT: canonical candidate review history is invalid.')
    }
    return revision
  }

  private async findPromotionJob(
    db: Kysely<Database>,
    tenantId: string,
    kind: 'relation' | 'memory',
    candidateId: string
  ) {
    return db
      .selectFrom('memory_firewall_job')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('candidate_kind', '=', kind)
      .where('candidate_id', '=', candidateId)
      .where('action', '=', kind === 'relation' ? 'promote_relation' : 'promote_memory')
      .orderBy('created_at', 'asc')
      .executeTakeFirst()
  }

  private async enqueueJob(
    db: Kysely<Database>,
    tenantId: string,
    kind: 'relation' | 'memory',
    candidateId: string,
    action: FirewallJob['action'],
    idempotencyKey: string,
    runAfter = new Date()
  ) {
    return db
      .insertInto('memory_firewall_job')
      .values({
        tenant_id: tenantId,
        candidate_kind: kind,
        candidate_id: candidateId,
        action,
        idempotency_key: idempotencyKey,
        run_after: runAfter,
      } as any)
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'idempotency_key'])
          .doUpdateSet({ run_after: runAfter, updated_at: new Date() } as any)
      )
      .returningAll()
      .executeTakeFirstOrThrow()
  }
}

function governedReviewDecision(input: {
  readonly governedOperationId?: string
  readonly expectedRevision?: number
}): Record<string, unknown> {
  return input.governedOperationId
    ? {
        governed_operation_id: input.governedOperationId,
        expected_revision: input.expectedRevision ?? null,
      }
    : {}
}

function reviewedCandidateMatches(
  status: Database['prepared_memory_candidate']['candidate_status'],
  action: 'accept' | 'reject'
): boolean {
  return action === 'accept'
    ? status === 'accepted' || status === 'promoted'
    : status === 'rejected'
}
