import { readKnowledge } from '../../db/repositories/knowledgeRead'
import type { Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { decideKnowledgeReplacement } from '../atomic-units/KnowledgeReplacementVerdict'
import {
  AtomicUnitCandidateRecordFactory,
  type ResolvedAtomicUnitSourceContext,
} from '../atomic-units/AtomicUnitCandidateRecordFactory'
import {
  validateAtomicUnitCandidate,
  type EvidenceValidationContext,
} from '../atomic-units/AtomicUnitCandidateValidator'
import {
  AtomicUnitReconciler,
  type CommitValidationResult,
  type AtomicUnitRegistryResolution,
} from '../atomic-units/AtomicUnitReconciler'
import { createAtomicUnitFingerprintRuntime } from '../atomic-units/AtomicUnitRuntimeFactory'
import {
  AtomicUnitStore,
  KyselyAtomicUnitPersistenceAdapter,
  TENANT_WORKSPACE_KEY,
  stableOperationId,
  type AtomicUnitCandidateRecord,
  type AtomicUnitTransaction,
} from '../atomic-units/AtomicUnitStore'
import {
  AtomicUnitCandidateV1Schema,
  evidenceRefAddress,
  type AtomicEvidenceRefV1,
  type AtomicUnitCandidateV1,
  type ObjectRef,
} from '../atomic-units/AtomicUnitTypes'
import {
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from '../semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'
import type {
  EmailExtractionCandidate,
  EmailSemanticSourceFamily,
} from '../semantic-memory/sources/EmailSemanticSourceContracts'
import {
  assertNormalizedEmailVisualCandidate,
  assertSemanticEmailCandidate,
  contentSafeEmailGovernanceReason,
  createEmailSemanticRegistryResolution,
  mergeEmailSameAsRecord,
  normalizeEmailUpdateCandidate,
  type EmailSemanticReplacement,
  createEmailVisualRegistryResolution,
  EMAIL_SEMANTIC_PRODUCER_KEY,
  EMAIL_SEMANTIC_LABEL_KEYS,
  EMAIL_VISUAL_PRODUCER_KEY,
  EMAIL_VISUAL_PRODUCER_VERSION,
  exactEmailEvidenceRef,
  knownEmailCandidateRefs,
  requiredEmailCandidateObservedAt,
  resolveEmailSemanticAuthority,
  resolveEmailVisualAuthority,
  validateEmailSemanticAtCommit,
  validateEmailVisualAtCommit,
  validateGovernedEmailSemanticContract,
  validateGovernedEmailVisualContract,
} from './GovernedEmailAtomicUnitPolicy'
import { KyselyGovernedEmailAtomicUnitContextRepository } from './KyselyGovernedEmailAtomicUnitContextRepository'
import {
  EMAIL_SEMANTIC_ROLLOUT_DISABLED,
  type EmailAtomicUnitCandidateRecordPort,
  type EmailAtomicUnitCandidateStorePort,
  type EmailAtomicUnitCandidateValidatorPort,
  type EmailAtomicUnitReconcilerPort,
  type EmailReplacementExitCode,
  type PreparedAtomicUnitEmailMaterializationClaim,
  type PreparedEmailMaterializationSource,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'

const RETENTION_MS = 365 * 24 * 60 * 60 * 1_000
type AtomicPersistenceDatabase = ConstructorParameters<typeof KyselyAtomicUnitPersistenceAdapter>[0]

interface RuntimeComponents {
  readonly fingerprints: ReturnType<typeof createAtomicUnitFingerprintRuntime>['fingerprints']
  readonly factory: AtomicUnitCandidateRecordFactory
  readonly store: AtomicUnitStore
  ensureTenantKey(tenantId: string): Promise<void>
}

interface CandidateRegistryContext {
  readonly sourceFamily: EmailSemanticSourceFamily
  readonly resolution: AtomicUnitRegistryResolution
  readonly replacement?: EmailSemanticReplacement
  readonly replacementExit?: EmailReplacementExitCode
}

type EmailReplacementRead =
  | { readonly replacement: EmailSemanticReplacement; readonly exit?: EmailReplacementExitCode }
  | { readonly replacement?: undefined; readonly exit: EmailReplacementExitCode }

/** Governed production boundary for deterministic visual and model-derived email cells. */
export class GovernedEmailAtomicUnitRuntime
  implements
    EmailAtomicUnitCandidateValidatorPort,
    EmailAtomicUnitCandidateRecordPort,
    EmailAtomicUnitCandidateStorePort,
    EmailAtomicUnitReconcilerPort
{
  private components: RuntimeComponents | null = null
  private readonly contexts: KyselyGovernedEmailAtomicUnitContextRepository
  private readonly registry = new Map<string, CandidateRegistryContext>()

  constructor(private readonly db: Kysely<Database>) {
    this.contexts = new KyselyGovernedEmailAtomicUnitContextRepository(db)
  }

  async validate(input: {
    readonly claim: PreparedAtomicUnitEmailMaterializationClaim
    readonly envelope: EmailExtractionCandidate
    readonly preparedSource: PreparedEmailMaterializationSource
    readonly candidate: AtomicUnitCandidateV1
  }): Promise<
    | { readonly ok: true; readonly candidate: AtomicUnitCandidateV1 }
    | { readonly ok: false; readonly reason: string }
  > {
    try {
      const semantic =
        governedEmailAtomicUnitCell(input.claim.sourceGeneration.sourceFamily) === 'semantic'
      const contract = semantic
        ? validateGovernedEmailSemanticContract(input)
        : validateGovernedEmailVisualContract(input)
      if (!contract.ok) throw new Error(contract.reason)
      const components = await this.getComponents(input.claim.tenantId)
      const normalized = await this.normalizeCandidate(input.claim, input.envelope, input.candidate)
      const fingerprint = await components.fingerprints.semanticFingerprint({
        tenantId: input.claim.tenantId,
        workspaceKey: TENANT_WORKSPACE_KEY,
        primaryScope: normalized.scopes.primary,
        meaning: normalized.meaning,
      })
      const candidate = AtomicUnitCandidateV1Schema.parse({
        ...normalized,
        semantic_fingerprint: fingerprint.value,
      })
      const validation = await this.validateCurrent(candidate, input.envelope)
      return validation.ok
        ? { ok: true, candidate: validation.candidate }
        : { ok: false, reason: validation.reason }
    } catch (error) {
      return { ok: false, reason: contentSafeEmailGovernanceReason(error) }
    }
  }

  async create(input: {
    readonly claim: PreparedAtomicUnitEmailMaterializationClaim
    readonly envelope: EmailExtractionCandidate
    readonly candidate: AtomicUnitCandidateV1
  }): Promise<AtomicUnitCandidateRecord> {
    const components = await this.getComponents(input.claim.tenantId)
    const semantic =
      governedEmailAtomicUnitCell(input.claim.sourceGeneration.sourceFamily) === 'semantic'
    if (semantic) {
      assertSemanticEmailCandidate(input.claim, input.envelope, input.candidate)
    } else {
      assertNormalizedEmailVisualCandidate(input.claim, input.envelope, input.candidate)
    }
    const validation = await this.validateCurrent(input.candidate, input.envelope)
    if (!validation.ok) throw new Error(validation.reason)
    const originFence = semantic
      ? await this.contexts.resolveTerminalProvenance(validation.candidate)
      : undefined
    if (semantic && !originFence) throw new Error('EMAIL_ATOMIC_UNIT_TERMINAL_FENCE_MISSING')
    const createdAt = new Date(requiredEmailCandidateObservedAt(input.candidate))
    const createRecord = (validated: typeof validation) => components.factory.create({
      candidate: validated.candidate,
      tenantId: input.claim.tenantId,
      workspaceKey: TENANT_WORKSPACE_KEY,
      createdAt,
      expiresAt: new Date(createdAt.getTime() + RETENTION_MS),
      inheritedPolicy: {
        schema: 'sara.email-atomic-unit-materialization-policy.v1',
        prepared_job_id: input.claim.preparedJobId,
        source_object_ref_id: input.claim.sourceGeneration.objectRefId,
        source_hash: input.claim.sourceGeneration.sourceHash,
        source_version: input.claim.sourceGeneration.sourceVersion,
        admission_policy_revision: input.claim.sourceGeneration.admissionPolicyRevision,
        admission_policy_hash: input.claim.sourceGeneration.admissionPolicyHash,
        source_family: input.claim.sourceGeneration.sourceFamily,
        producer_key: semantic ? EMAIL_SEMANTIC_PRODUCER_KEY : EMAIL_VISUAL_PRODUCER_KEY,
        producer_version: semantic
          ? validation.candidate.origin.version
          : EMAIL_VISUAL_PRODUCER_VERSION,
        ...(semantic
          ? {
              extraction_confidence: validation.candidate.confidence,
              origin_fence: originFence,
            }
          : {}),
      },
      originFence,
      validationContext: validated.context,
      resolveObjectRef: (ref) => this.contexts.resolveObjectRef(ref),
      resolveSourceContext: (ref, kind) =>
        this.contexts.resolveSourceContext(ref, kind, input.claim.sourceGeneration),
    })
    let created = await createRecord(validation)
    const replacementRead = semantic
      ? await this.readReplacement(input.claim, input.envelope, created, components)
      : undefined
    let replacement = replacementRead?.replacement
    let replacementExit = input.envelope.relation && input.envelope.relation !== 'new'
      ? replacementRead?.exit
      : input.envelope.replacement_diagnostic?.code
    if (
      replacement?.verdict.action === 'confirm' &&
      validation.candidate.limitations.some((limitation) => limitation.code === 'date_uncertain') &&
      (created.validFrom?.getTime() !== replacement.target.validFrom?.getTime() ||
        created.validUntil?.getTime() !== replacement.target.validUntil?.getTime())
    ) {
      replacement = undefined
      replacementExit = 'target_incompatible'
    } else if (replacement && !replacement.crossHead && input.envelope.relation === 'updates') {
      const normalized = normalizeEmailUpdateCandidate(validation.candidate, replacement)
      const checked = normalized ? await this.validateCurrent(normalized, input.envelope) : undefined
      if (checked?.ok) {
        const fingerprint = await components.fingerprints.semanticFingerprint({
          tenantId: input.claim.tenantId, workspaceKey: TENANT_WORKSPACE_KEY,
          primaryScope: checked.candidate.scopes.primary, meaning: checked.candidate.meaning,
        })
        created = await createRecord({ ...checked, candidate: {
          ...checked.candidate, semantic_fingerprint: fingerprint.value,
        } })
      } else {
        // The original statement was valid: an incompatible target must not discard it.
        replacement = undefined
        replacementExit = 'target_incompatible'
      }
    }
    const record = mergeEmailSameAsRecord(created, replacement)
    this.registry.set(record.id, {
      replacement,
      replacementExit,
      sourceFamily: input.claim.sourceGeneration.sourceFamily,
      resolution: semantic
        ? await createEmailSemanticRegistryResolution(components.fingerprints, record, replacement)
        : await createEmailVisualRegistryResolution(components.fingerprints, record),
    })
    return record
  }

  async intakeCandidate(record: AtomicUnitCandidateRecord): Promise<AtomicUnitCandidateRecord> {
    return (await this.getComponents(record.tenantId)).store.intakeCandidate(record)
  }

  async reconcile(candidateId: string): ReturnType<EmailAtomicUnitReconcilerPort['reconcile']> {
    const resolution = this.registry.get(candidateId)
    if (!resolution) throw new Error('EMAIL_ATOMIC_UNIT_REGISTRY_CONTEXT_MISSING')
    const components = this.components
    if (!components) throw new Error('EMAIL_ATOMIC_UNIT_RUNTIME_UNINITIALIZED')
    try {
      const reconciler = new AtomicUnitReconciler(
        components.store,
        {
          resolve: (candidate) => {
            if (candidate.id !== candidateId) {
              throw new Error('EMAIL_ATOMIC_UNIT_REGISTRY_CANDIDATE_MISMATCH')
            }
            return resolution.resolution
          },
        },
        {
          revalidateForCommit: async ({ transaction, candidate, registry }) => {
            const rolloutValidation = await revalidateGovernedEmailRolloutAtCommit({
              transaction,
              tenantId: candidate.tenantId,
              sourceFamily: resolution.sourceFamily,
            })
            if (rolloutValidation) return rolloutValidation
            return governedEmailAtomicUnitCell(resolution.sourceFamily) === 'semantic'
              ? validateEmailSemanticAtCommit(candidate, registry)
              : validateEmailVisualAtCommit(candidate, registry)
          },
        },
        {
          resolve: async ({ candidate }) =>
            governedEmailAtomicUnitCell(resolution.sourceFamily) === 'semantic'
              ? resolveEmailSemanticAuthority(candidate, resolution.replacement)
              : resolveEmailVisualAuthority(candidate),
        },
        {
          fingerprints: components.fingerprints,
          ...(this.db.isTransaction ? { maxTransactionAttempts: 1 } : {}),
        }
      )
      const result = await reconciler.reconcile(candidateId)
      if (
        result.outcome === 'activated' ||
        result.outcome === 'duplicate_merged' ||
        result.outcome === 'no_head' ||
        result.outcome === 'historical_only' ||
        result.outcome === 'contested'
      ) {
        const superseded = result.reasonCode === 'source_update' ||
          (result.duplicateMerged && resolution.replacement?.verdict.transition === 'source_update' &&
            result.head?.winningOperationId === result.operationId &&
            result.unitId !== resolution.replacement.target.id)
        const replacementOutcome = superseded ? 'superseded'
          : result.outcome === 'contested' ? 'contested'
          : resolution.replacementExit ?? (result.duplicateMerged ? 'merged' : 'new')
        return {
          status: 'materialized',
          ...(result.unitId ? { unitId: result.unitId } : {}),
          operationId: result.operationId,
          replacementOutcome,
        }
      }
      return { status: 'rejected', operationId: result.operationId, reason: result.reasonCode }
    } finally {
      this.registry.delete(candidateId)
    }
  }

  private async readReplacement(
    claim: PreparedAtomicUnitEmailMaterializationClaim,
    envelope: EmailExtractionCandidate,
    candidate: AtomicUnitCandidateRecord,
    components: RuntimeComponents
  ): Promise<EmailReplacementRead> {
    const targetId = envelope.target_unit_id
    if (!targetId || !envelope.relation || envelope.relation === 'new') return { exit: 'no_target' }
    if (!envelope.offered_unit_ids?.includes(targetId)) return { exit: 'target_not_offered' }
    // The lock must survive intake and reconciliation. Production owns this transaction;
    // never authorize replacement from a detached read that could race a withdrawal.
    if (!this.db.isTransaction) throw new Error('EMAIL_REPLACEMENT_WRITE_TRANSACTION_REQUIRED')
    const locked = await readKnowledge('head').select(this.db)
      .select(['head_key_hash', 'subject_object_ref_id', 'primary_scope_object_ref_id'])
      .where('tenant_id', '=', claim.tenantId)
      .where('workspace_key', '=', candidate.workspaceKey)
      .where('current_unit_id', '=', targetId)
      .$if(envelope.relation !== 'updates', query =>
        query.where('subject_object_ref_id', '=', candidate.subject.objectRefId))
      .where('exposure_state', '=', 'active')
      .forUpdate().executeTakeFirst()
    if (!locked) return { exit: 'head_not_active' }
    const target = await components.store.transaction(tx => tx.getUnit(targetId))
    if (!target || target.subject.objectRefId !== locked.subject_object_ref_id) return { exit: 'target_read_empty' }
    const crossHead = envelope.relation === 'updates' && (
      target.subject.objectRefId !== candidate.subject.objectRefId ||
      locked.primary_scope_object_ref_id !== candidate.primaryScope.objectRefId
    )
    // The existing reader rechecks source policy, lifecycle and evidence, including tombstones.
    const rows = await components.store.adapter.readCurrentContext({
      tenantId: claim.tenantId, workspaceKey: candidate.workspaceKey,
      subjects: [target.subject], exactUnitIds: [targetId],
      linkedScope: { unitIds: [], groupIds: [] },
      profileSelection: { profile: 'email-replacement-commit', exposureStates: ['active'], requiresEvidence: true },
      limit: 1,
    })
    const current = rows.find(row => row.unit?.id === targetId &&
      row.head.key.headKeyHash === locked.head_key_hash.toString('hex'))
    if (!current?.unit || !current.assessment || !current.sources.length) return { exit: 'target_read_empty' }
    const { unit } = current
    if (unit.tenantId !== claim.tenantId || unit.workspaceKey !== candidate.workspaceKey) return { exit: 'foreign_source' }
    if (current.head.currentUnitId !== targetId || current.head.exposureState !== 'active') return { exit: 'head_not_active' }
    if (!EMAIL_SEMANTIC_LABEL_KEYS.some(key => key === unit.labelKey)) return { exit: 'target_label_ineligible' }
    if (unit.assertionGroupId || unit.conditionGroupId) return { exit: 'target_grouped' }
    if (current.sources.some(source => source.noAiUsage || source.object.objectType !== 'email_message')) {
      return { exit: 'foreign_source' }
    }
    const generation = claim.sourceGeneration
    if (generation.sourceFamily === 'email_attachment') return { exit: 'attachment_source' }
    const threadId = generation.sourceFamily === 'email_message' ? generation.threadObjectId : generation.sourceObjectId
    const sourceIds = [...new Set(current.sources.map(source => source.object.objectId))]
    const priorMails = await this.db.selectFrom('email_message').select('id')
      .where('tenant_id', '=', claim.tenantId).where('id', 'in', sourceIds)
      .where('source_account_id', '=', generation.sourceAccountId)
      .where('thread_id', '=', threadId).where('deleted_at', 'is', null).execute()
    if (priorMails.length !== sourceIds.length) return { exit: 'different_thread' }
    // Use the contributing mail's date, never the job time or object_ref update time.
    const evidenceIds = [...new Set(candidate.evidence.map(evidence => evidence.object.objectId))]
    const incomingMails = await this.db.selectFrom('email_message').select(['id', 'sent_at', 'received_at'])
      .where('tenant_id', '=', claim.tenantId).where('id', 'in', evidenceIds)
      .where('source_account_id', '=', generation.sourceAccountId)
      .where('thread_id', '=', threadId).where('deleted_at', 'is', null).execute()
    if (incomingMails.length !== evidenceIds.length) return { exit: 'different_thread' }
    const dates = incomingMails.map(mail => mail.sent_at ?? mail.received_at)
    const incomingSourceAt = dates.length && dates.every(date => date && Number.isFinite(date.getTime()))
      ? new Date(Math.max(...dates.map(date => date!.getTime()))) : undefined
    const verdict = decideKnowledgeReplacement({ relation: envelope.relation,
      incomingAuthority: 'source_explicit', targetAuthority: current.assessment.authorityClass,
      incomingSourceAt, targetSourceAt: unit.observedAt,
      validFrom: candidate.validFrom?.toISOString(), validUntil: candidate.validUntil?.toISOString(),
      ...(crossHead ? { reference: `atomic_unit:${targetId}` } : {}),
    })
    return {
      replacement: { target: unit, head: current.head, verdict, incomingSourceAt, crossHead },
      ...(verdict.reasonCode === 'POSSIBLY_OUTDATED' ? { exit: 'mail_date_not_newer' } : {}),
    }
  }

  private async getComponents(tenantId: string): Promise<RuntimeComponents> {
    if (!this.components) {
      const fingerprintRuntime = createAtomicUnitFingerprintRuntime(this.db)
      const adapter = new KyselyAtomicUnitPersistenceAdapter(
        this.db as unknown as AtomicPersistenceDatabase,
        {
          readSourcePolicy: ({ db, tenantId: boundaryTenantId, source }) =>
            this.contexts.readSourcePolicy({ db, tenantId: boundaryTenantId, source }),
          readDuplicateSourcePolicy: async input => {
            const { createAtomicContextLineagePolicyReader } = await import('../atomic-units/AtomicContextService')
            return createAtomicContextLineagePolicyReader(input.db as unknown as Kysely<Database>)(input)
          },
          readOriginFence: async ({ candidate }) => this.contexts.readOriginFence(candidate),
        }
      )
      this.components = {
        fingerprints: fingerprintRuntime.fingerprints,
        factory: new AtomicUnitCandidateRecordFactory(fingerprintRuntime.fingerprints),
        store: new AtomicUnitStore(adapter),
        ensureTenantKey: (boundaryTenantId) => fingerprintRuntime.ensureTenantKey(boundaryTenantId),
      }
    }
    await this.components.ensureTenantKey(tenantId)
    return this.components
  }

  private async normalizeCandidate(
    claim: PreparedAtomicUnitEmailMaterializationClaim,
    envelope: EmailExtractionCandidate,
    candidate: AtomicUnitCandidateV1
  ): Promise<AtomicUnitCandidateV1> {
    const generation = claim.sourceGeneration
    if (generation.sourceFamily !== 'email_attachment') {
      const sourceContexts = await Promise.all(
        candidate.source_refs.map((ref) =>
          this.contexts.resolveSourceContext(ref, 'source', claim.sourceGeneration)
        )
      )
      const evidenceContexts = await Promise.all(
        candidate.evidence_refs.map((ref) =>
          this.contexts.resolveSourceContext(ref, 'evidence', claim.sourceGeneration)
        )
      )
      if ([...sourceContexts, ...evidenceContexts].some((context) => !context)) {
        throw new Error('EMAIL_ATOMIC_UNIT_CURRENT_EVIDENCE_MISSING')
      }
      const exactSources = candidate.source_refs.map((ref, index) =>
        exactEmailEvidenceRef(ref, sourceContexts[index]!, 'contextual')
      )
      const exactEvidence = candidate.evidence_refs.map((ref, index) =>
        exactEmailEvidenceRef(ref, evidenceContexts[index]!, 'supporting')
      )
      const identity = {
        prepared_job_id: claim.preparedJobId,
        source_hash: generation.sourceHash,
        subject: candidate.meaning.subject,
        scope: candidate.scopes.primary,
        label: candidate.meaning.label,
        value: candidate.meaning.value,
        evidence: exactEvidence.map(evidenceRefAddress),
      }
      return AtomicUnitCandidateV1Schema.parse({
        ...candidate,
        id: stableOperationId('email-atomic-unit-semantic-candidate-v1', identity),
        state: 'pending',
        source_refs: exactSources,
        evidence_refs: exactEvidence,
        contradiction_refs: [],
        semantic_fingerprint: '0'.repeat(64),
        idempotency_key: `email-semantic:${stableOperationId(
          'email-semantic-idempotency-v1',
          identity
        )}`,
      })
    }
    const source = candidate.source_refs[0]!
    const evidence = candidate.evidence_refs[0]!
    const [sourceContext, evidenceContext] = await Promise.all([
      this.contexts.resolveSourceContext(source, 'source', claim.sourceGeneration),
      this.contexts.resolveSourceContext(evidence, 'evidence', claim.sourceGeneration),
    ])
    if (!sourceContext || !evidenceContext) {
      throw new Error('EMAIL_ATOMIC_UNIT_CURRENT_EVIDENCE_MISSING')
    }
    const exactSource = exactEmailEvidenceRef(source, sourceContext, 'contextual')
    const exactEvidence = exactEmailEvidenceRef(evidence, evidenceContext, 'visual_confirmation')
    const visualValue = candidate.meaning.value
    const identity = {
      prepared_job_id: claim.preparedJobId,
      source_hash: claim.sourceGeneration.sourceHash,
      label: candidate.meaning.label,
      value: visualValue,
      evidence: evidenceRefAddress(exactEvidence),
    }
    const assetVersion: ObjectRef = {
      tenant_id: claim.tenantId,
      object_type: 'asset_version',
      object_id: generation.assetVersionObjectId,
    }
    return {
      ...candidate,
      id: stableOperationId('email-atomic-unit-visual-candidate-v1', identity),
      state: 'pending',
      meaning: {
        subject: assetVersion,
        label: candidate.meaning.label,
        unit_type: 'observation',
        value: visualValue,
        qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
        observed_at: evidenceContext.observedAt.toISOString(),
      },
      scopes: { primary: { class: 'object', ref: assetVersion }, additional: [] },
      source_refs: [exactSource],
      evidence_refs: [exactEvidence],
      contradiction_refs: [],
      proposed_support: 'supported',
      confidence: { kind: 'deterministic' },
      persistence_intent: 'object_scoped',
      origin: {
        kind: 'deterministic',
        key: EMAIL_VISUAL_PRODUCER_KEY,
        version: EMAIL_VISUAL_PRODUCER_VERSION,
      },
      origin_run: undefined,
      origin_turn: undefined,
      terminal_artifact: undefined,
      semantic_fingerprint: '0'.repeat(64),
      idempotency_key: `email-attachment-visual:${stableOperationId('email-visual-idempotency-v1', identity)}`,
      reason_code: 'deterministic_extraction',
      limitations: [],
    }
  }

  private async validateCurrent(
    candidate: AtomicUnitCandidateV1,
    envelope: EmailExtractionCandidate
  ) {
    const contexts = await Promise.all([
      ...candidate.source_refs.map((ref) =>
        this.contexts.resolveSourceContext(ref, 'source', envelope.sourceGeneration)
      ),
      ...candidate.evidence_refs.map((ref) =>
        this.contexts.resolveSourceContext(ref, 'evidence', envelope.sourceGeneration)
      ),
    ])
    if (contexts.some((context) => !context)) {
      return { ok: false as const, reason: 'EMAIL_ATOMIC_UNIT_CURRENT_CONTEXT_MISSING' }
    }
    const refs = [...candidate.source_refs, ...candidate.evidence_refs]
    const currentContexts = contexts.flatMap((context) => (context ? [context] : []))
    const terminalFence =
      candidate.origin.kind === 'model'
        ? await this.contexts.resolveTerminalProvenance(candidate)
        : undefined
    if (candidate.origin.kind === 'model' && !terminalFence) {
      return { ok: false as const, reason: 'EMAIL_ATOMIC_UNIT_TERMINAL_FENCE_MISSING' }
    }
    const validationContext = {
      subject_resolution: 'resolved' as const,
      scope_resolution: 'resolved' as const,
      known_refs: await knownEmailCandidateRefs(this.contexts, candidate),
      evidence:
        candidate.origin.kind === 'model'
          ? createGovernedEmailSemanticEvidenceValidationContext(refs, currentContexts)
          : createGovernedEmailVisualEvidenceValidationContext(refs, currentContexts),
      ...(terminalFence ? { origin_terminal_state: 'successful' as const } : {}),
      coverage: 'complete' as const,
      confirmation: 'system_confirmed' as const,
      temporal_applicability: 'current' as const,
      actor_competent: true,
      policy_gate_satisfied: true,
      authority_tied: false,
      canonical_state_current: false,
    }
    const result = validateAtomicUnitCandidate(candidate, {
      ...validationContext,
      expected_tenant_id: envelope.sourceGeneration.tenantId,
      mode: 'activation',
    })
    return result.ok
      ? { ok: true as const, candidate: result.candidate, context: validationContext }
      : { ok: false as const, reason: `EMAIL_ATOMIC_UNIT_VALIDATION:${result.reasons[0]?.toUpperCase()}` }
  }
}

export function createGovernedEmailVisualEvidenceValidationContext(
  refs: readonly AtomicEvidenceRefV1[],
  contexts: readonly Pick<ResolvedAtomicUnitSourceContext, 'sourceHash' | 'noAiUsage'>[]
): Readonly<Record<string, EvidenceValidationContext>> {
  if (refs.length !== contexts.length) {
    throw new Error('EMAIL_ATOMIC_UNIT_CURRENT_CONTEXT_MISSING')
  }
  return Object.fromEntries(
    refs.map((ref, index) => [
      evidenceRefAddress(ref),
      {
        source_class: 'source_explicit',
        freshness: 'current',
        source_lineage: contexts[index]!.sourceHash,
        no_ai_usage: contexts[index]!.noAiUsage,
        locator_valid: true,
        // The governed contract and both resolved contexts bind the complete lineage set to the
        // same current inspected page; the visual label policy validates every ref.
        visual_inspection_complete: true,
      },
    ])
  )
}

export function createGovernedEmailSemanticEvidenceValidationContext(
  refs: readonly AtomicEvidenceRefV1[],
  contexts: readonly Pick<ResolvedAtomicUnitSourceContext, 'sourceHash' | 'noAiUsage'>[]
): Readonly<Record<string, EvidenceValidationContext>> {
  if (refs.length !== contexts.length) {
    throw new Error('EMAIL_ATOMIC_UNIT_CURRENT_CONTEXT_MISSING')
  }
  return Object.fromEntries(
    refs.map((ref, index) => [
      evidenceRefAddress(ref),
      {
        source_class: 'source_explicit',
        freshness: 'current',
        source_lineage: contexts[index]!.sourceHash,
        no_ai_usage: contexts[index]!.noAiUsage,
        locator_valid: true,
      },
    ])
  )
}

export function governedEmailAtomicUnitCell(
  sourceFamily: EmailExtractionCandidate['sourceGeneration']['sourceFamily']
): 'visual' | 'semantic' {
  return sourceFamily === 'email_attachment' ? 'visual' : 'semantic'
}

/**
 * Rechecks semantic materialization under the Atomic Unit commit transaction. The transaction
 * owns the shared rollout lock; throwing from its canonical decision read must abort reconciliation.
 * Deterministic attachment visual materialization intentionally does not consult this semantic
 * rollout callback and continues through its existing commit validator unchanged.
 */
export async function revalidateGovernedEmailRolloutAtCommit(input: {
  readonly transaction: Pick<AtomicUnitTransaction, 'lockAndReadMaterializationAllowed'>
  readonly tenantId: string
  readonly sourceFamily: EmailSemanticSourceFamily
}): Promise<CommitValidationResult | null> {
  if (governedEmailAtomicUnitCell(input.sourceFamily) === 'visual') return null
  const rollout = await input.transaction.lockAndReadMaterializationAllowed({
    tenant_id: input.tenantId,
    capability_id: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[input.sourceFamily],
    capability_version: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
  })
  return rollout.materialization_enabled
    ? null
    : {
        eligible: false,
        disposition: 'abstained',
        reasonCode: EMAIL_SEMANTIC_ROLLOUT_DISABLED,
      }
}

export { validateGovernedEmailVisualContract } from './GovernedEmailAtomicUnitPolicy'
