import { contextPageBundle, bindContextTransitions, type ContextTransition } from './knowledgePageBundle'
import { isRegisteredReadSnapshot, readOncePerSnapshot, snapshotReadKey } from '../../services/atomic-units/snapshotReadOnce'
import { ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS } from '../../services/atomic-units/policies/AtomicUnitAuthorityPolicy'
import { readKnowledge, knowledgeHistoryTable, withPointParents } from './knowledgeRead'
import { notSaraHiddenUnit } from './atomicUnitSaraVisibility'
import { readDerivedNoteExclusions } from '../operations/derivedNotes'
import { insertAtomicRelationHistory } from './atomicUnitObjectLinks'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import { ATOMIC_UNIT_SUBJECT_LINK_ROLES, type Database } from '../../config/database'
import { executeReadOnlyDatabaseTransaction } from '../../config/database-query-access'
import { exactMailUnitPredicate } from './atomicUnitExactMail'
import { AtomicUnitPayloadRowCodec } from '../../services/atomic-units/AtomicUnitPayloadRowCodec'
import { AtomicUnitPayloadCipherAdapter } from '../../services/atomic-units/AtomicUnitPayloadCipherAdapter'
import { redactSensitiveText } from '../../services/logging/SensitiveLogRedaction'
import type {
  ConfidenceValue,
  ConfirmationState,
  ObjectRef,
  SourceClass,
  SupportState,
} from '../../services/atomic-units/AtomicUnitTypes'
import type {
  AtomicUnitEffectiveRollout,
  AtomicUnitRolloutKey,
} from '../../services/atomic-units/AtomicUnitRolloutService'
import {
  currentStepDatabaseScopeProducer,
  timeStepAwait,
} from '../../ai-employees/canonical/runtime/stepTimings'
import {
  getDatabaseTenantContext,
  runWithDatabaseTenantContext,
} from '../../services/DatabaseTenantContext'
import { resolveTenantConnection } from '../connection'
import { defineColumns } from '../base'
import { keysetPage, MAX_PAGE_SIZE } from '../paging'
import {
  TENANT_WORKSPACE_KEY,
  AtomicUnitConflictError,
  AtomicUnitFenceError,
  atomicSnapshotRead,
  atomicUnitSourceState,
  sourceReadState,
  unavailableSourceMatchesIncomingOwner,
  type SourceMailboxOwner,
  type AtomicSourceReadState,
  type AtomicContextSourceState,
  canonicalJson,
  stableOperationId,
  stableHash,
  serializeHeadKey,
  type CandidateStatus,
  type UnitLifecycleState,
  type HeadExposureState,
  type AtomicObjectRef,
  type AtomicUnitHeadKey,
  type AtomicUnitOriginFence,
  type AtomicUnitSourceAddress,
  type AtomicUnitEvidenceAddress,
  type AtomicUnitCandidateRecord,
  type AtomicUnitRecord,
  type AtomicUnitAssessmentRecord,
  type AtomicUnitTransitionRecord,
  type AtomicUnitHeadRecord,
  type AtomicUnitMaterializationResult,
  type SourcePolicySnapshot,
  type AtomicUnitHydratedAssertion,
  type CurrentContextRow,
  type CurrentContextOmissionReason,
  type CurrentContextPageEntry,
  type LinkedHeadScope,
  type CurrentContextPage,
  type HistoricalContextRow,
  type HistoricalContextPageEntry,
  type HistoricalContextPage,
  type CurrentContextQuery,
  type HistoricalContextQuery,
  type AtomicUnitLineageEntry,
  type AtomicUnitLatestTransition,
  type AtomicUnitTransaction,
  type AtomicUnitPersistenceAdapter,
} from '../../services/atomic-units/AtomicUnitStoreDomain'

export const ATOMIC_UNIT_COLUMNS = Object.freeze({
  atomic_unit_candidate: defineColumns('atomic_unit_candidate', {
    list: [
      'id',
      'tenant_id',
      'workspace_key',
      'schema_version',
      'subject_object_ref_id',
      'primary_scope_object_ref_id',
      'unit_type',
      'label_key',
      'label_schema_version',
      'value_type',
      'value_json',
      'value_ciphertext',
      'value_nonce',
      'value_tag',
      'value_key_version',
      'value_object_ref_id',
      'qualifier_schema_version',
      'qualifiers_json',
      'qualifiers_ciphertext',
      'qualifiers_nonce',
      'qualifiers_tag',
      'qualifiers_key_version',
      'assertion_group_id',
      'condition_group_id',
      'observed_at',
      'valid_from',
      'valid_until',
      'extractor_kind',
      'extractor_version',
      'model_provider',
      'model_name',
      'prompt_version',
      'origin_run_id',
      'origin_turn_id',
      'terminal_artifact_object_ref_id',
      'support_proposal',
      'persistence_intent',
      'proposal_reason_code',
      'limitations_json',
      'sensitivity',
      'trust_tier',
      'semantic_fingerprint',
      'canonical_meaning_hash',
      'fingerprint_contract_version',
      'producer_idempotency_key',
      'source_set_hash',
      'evidence_set_hash',
      'expected_source_count',
      'expected_evidence_count',
      'intake_transaction_id',
      'sealed_at',
      'status',
      'status_version',
      'expires_at',
      'created_at',
      'decided_at',
      'decision_reason',
      'decision_operation_id',
    ],
    detail: [
      'id',
      'tenant_id',
      'workspace_key',
      'schema_version',
      'subject_object_ref_id',
      'primary_scope_object_ref_id',
      'unit_type',
      'label_key',
      'label_schema_version',
      'value_type',
      'value_json',
      'value_ciphertext',
      'value_nonce',
      'value_tag',
      'value_key_version',
      'value_object_ref_id',
      'qualifier_schema_version',
      'qualifiers_json',
      'qualifiers_ciphertext',
      'qualifiers_nonce',
      'qualifiers_tag',
      'qualifiers_key_version',
      'assertion_group_id',
      'condition_group_id',
      'observed_at',
      'valid_from',
      'valid_until',
      'extractor_kind',
      'extractor_version',
      'model_provider',
      'model_name',
      'prompt_version',
      'origin_run_id',
      'origin_turn_id',
      'terminal_artifact_object_ref_id',
      'support_proposal',
      'persistence_intent',
      'proposal_reason_code',
      'limitations_json',
      'sensitivity',
      'inherited_policy_json',
      'trust_tier',
      'semantic_fingerprint',
      'canonical_meaning_hash',
      'fingerprint_contract_version',
      'producer_idempotency_key',
      'source_set_hash',
      'evidence_set_hash',
      'expected_source_count',
      'expected_evidence_count',
      'intake_transaction_id',
      'sealed_at',
      'status',
      'status_version',
      'expires_at',
      'created_at',
      'decided_at',
      'decision_reason',
      'decision_operation_id',
    ],
  }),
  atomic_unit_candidate_source: defineColumns('atomic_unit_candidate_source', {
    list: [
      'id',
      'tenant_id',
      'workspace_key',
      'candidate_id',
      'candidate_created_at',
      'source_object_ref_id',
      'source_version',
      'source_hash',
      'source_role',
      'observed_at',
      'sensitivity',
      'canonical_address_hash',
      'schema_version',
      'created_at',
    ],
    detail: [
      'id',
      'tenant_id',
      'workspace_key',
      'candidate_id',
      'candidate_created_at',
      'source_object_ref_id',
      'source_version',
      'source_hash',
      'source_role',
      'observed_at',
      'policy_snapshot_json',
      'sensitivity',
      'canonical_address_hash',
      'schema_version',
      'created_at',
    ],
  }),
  atomic_unit_candidate_evidence: defineColumns('atomic_unit_candidate_evidence', {
    list: [
      'id',
      'tenant_id',
      'workspace_key',
      'candidate_id',
      'candidate_created_at',
      'evidence_object_ref_id',
      'source_version',
      'source_hash',
      'locator_type',
      'locator_json',
      'locator_ciphertext',
      'locator_nonce',
      'locator_tag',
      'locator_key_version',
      'evidence_role',
      'visibility_scope',
      'sensitivity',
      'trust_tier',
      'observed_at',
      'canonical_address_hash',
      'schema_version',
      'created_at',
    ],
    detail: [
      'id',
      'tenant_id',
      'workspace_key',
      'candidate_id',
      'candidate_created_at',
      'evidence_object_ref_id',
      'source_version',
      'source_hash',
      'locator_type',
      'quote_text',
      'locator_json',
      'locator_ciphertext',
      'locator_nonce',
      'locator_tag',
      'locator_key_version',
      'evidence_role',
      'visibility_scope',
      'sensitivity',
      'trust_tier',
      'observed_at',
      'policy_snapshot_json',
      'canonical_address_hash',
      'schema_version',
      'created_at',
    ],
  }),
  atomic_unit: defineColumns('atomic_unit', {
    list: [
      'id',
      'tenant_id',
      'workspace_key',
      'schema_version',
      'subject_object_ref_id',
      'primary_scope_object_ref_id',
      'unit_type',
      'label_key',
      'label_schema_version',
      'value_type',
      'value_json',
      'value_ciphertext',
      'value_nonce',
      'value_tag',
      'value_key_version',
      'value_object_ref_id',
      'qualifier_schema_version',
      'qualifiers_json',
      'qualifiers_ciphertext',
      'qualifiers_nonce',
      'qualifiers_tag',
      'qualifiers_key_version',
      'assertion_group_id',
      'condition_group_id',
      'observed_at',
      'valid_from',
      'valid_until',
      'semantic_fingerprint',
      'canonical_meaning_hash',
      'fingerprint_contract_version',
      'creation_origin_kind',
      'creation_origin_ref',
      'creation_operation_id',
      'sensitivity',
      'retention_class',
      'created_at',
    ],
    detail: [
      'id',
      'tenant_id',
      'workspace_key',
      'schema_version',
      'subject_object_ref_id',
      'primary_scope_object_ref_id',
      'unit_type',
      'label_key',
      'label_schema_version',
      'value_type',
      'value_json',
      'value_ciphertext',
      'value_nonce',
      'value_tag',
      'value_key_version',
      'value_object_ref_id',
      'qualifier_schema_version',
      'qualifiers_json',
      'qualifiers_ciphertext',
      'qualifiers_nonce',
      'qualifiers_tag',
      'qualifiers_key_version',
      'assertion_group_id',
      'condition_group_id',
      'observed_at',
      'valid_from',
      'valid_until',
      'semantic_fingerprint',
      'canonical_meaning_hash',
      'fingerprint_contract_version',
      'creation_origin_kind',
      'creation_origin_ref',
      'creation_operation_id',
      'sensitivity',
      'retention_class',
      'created_at',
    ],
    // Exactly the columns decodeUnit and the payload codec read.
    read: [
      'id',
      'tenant_id',
      'workspace_key',
      'schema_version',
      'subject_object_ref_id',
      'primary_scope_object_ref_id',
      'unit_type',
      'label_key',
      'label_schema_version',
      'value_type',
      'value_json',
      'value_ciphertext',
      'value_nonce',
      'value_tag',
      'value_key_version',
      'value_object_ref_id',
      'qualifier_schema_version',
      'qualifiers_json',
      'qualifiers_ciphertext',
      'qualifiers_nonce',
      'qualifiers_tag',
      'qualifiers_key_version',
      'assertion_group_id',
      'condition_group_id',
      'observed_at',
      'valid_from',
      'valid_until',
      'semantic_fingerprint',
      'canonical_meaning_hash',
      'fingerprint_contract_version',
      'creation_origin_kind',
      'creation_origin_ref',
      'creation_operation_id',
      'sensitivity',
      'retention_class',
      'created_at',
    ],
  }),
  atomic_unit_derivation_source: defineColumns('atomic_unit_derivation_source', {
    list: [
      'id',
      'tenant_id',
      'workspace_key',
      'unit_id',
      'source_object_ref_id',
      'source_version',
      'source_hash',
      'canonical_address_hash',
      'consumption_role',
      'observed_at',
      'sensitivity',
      'origin_operation_id',
      'schema_version',
      'created_at',
    ],
    detail: [
      'id',
      'tenant_id',
      'workspace_key',
      'unit_id',
      'source_object_ref_id',
      'source_version',
      'source_hash',
      'canonical_address_hash',
      'consumption_role',
      'observed_at',
      'policy_snapshot_json',
      'sensitivity',
      'origin_operation_id',
      'schema_version',
      'created_at',
    ],
    // Exactly the columns decodeSource reads plus the unit_id grouping key.
    read: [
      'id',
      'tenant_id',
      'unit_id',
      'source_object_ref_id',
      'source_version',
      'source_hash',
      'canonical_address_hash',
      'consumption_role',
      'policy_snapshot_json',
      'sensitivity',
      'observed_at',
      'created_at',
    ],
  }),
  atomic_unit_evidence: defineColumns('atomic_unit_evidence', {
    list: [
      'id',
      'tenant_id',
      'workspace_key',
      'unit_id',
      'evidence_object_ref_id',
      'source_version',
      'source_hash',
      'locator_type',
      'locator_json',
      'locator_ciphertext',
      'locator_nonce',
      'locator_tag',
      'locator_key_version',
      'evidence_role',
      'visibility_scope',
      'sensitivity',
      'trust_tier',
      'observed_at',
      'canonical_address_hash',
      'origin_operation_id',
      'schema_version',
      'created_at',
    ],
    detail: [
      'id',
      'tenant_id',
      'workspace_key',
      'unit_id',
      'evidence_object_ref_id',
      'source_version',
      'source_hash',
      'locator_type',
      'quote_text',
      'locator_json',
      'locator_ciphertext',
      'locator_nonce',
      'locator_tag',
      'locator_key_version',
      'evidence_role',
      'visibility_scope',
      'sensitivity',
      'trust_tier',
      'observed_at',
      'policy_snapshot_json',
      'canonical_address_hash',
      'origin_operation_id',
      'schema_version',
      'created_at',
    ],
    // Exactly the columns decodeEvidence and its locator codec read plus the unit_id key.
    read: [
      'id',
      'tenant_id',
      'workspace_key',
      'unit_id',
      'evidence_object_ref_id',
      'source_version',
      'source_hash',
      'locator_type',
      'quote_text',
      'locator_json',
      'locator_ciphertext',
      'locator_nonce',
      'locator_tag',
      'locator_key_version',
      'evidence_role',
      'visibility_scope',
      'sensitivity',
      'trust_tier',
      'observed_at',
      'policy_snapshot_json',
      'canonical_address_hash',
    ],
  }),
  atomic_unit_assessment: defineColumns('atomic_unit_assessment', {
    list: [
      'id',
      'tenant_id',
      'workspace_key',
      'unit_id',
      'support_state',
      'confirmation_state',
      'resolved_authority_class',
      'confidence_kind',
      'calibrated_score',
      'limitations_json',
      'source_set_hash',
      'evidence_set_hash',
      'authority_policy_version',
      'label_policy_version',
      'assessor_kind',
      'assessor_version',
      'assessment_operation_id',
      'schema_version',
      'created_at',
    ],
    detail: [
      'id',
      'tenant_id',
      'workspace_key',
      'unit_id',
      'support_state',
      'confirmation_state',
      'resolved_authority_class',
      'confidence_kind',
      'calibrated_score',
      'limitations_json',
      'source_set_hash',
      'evidence_set_hash',
      'authority_policy_version',
      'label_policy_version',
      'assessor_kind',
      'assessor_version',
      'assessment_operation_id',
      'schema_version',
      'created_at',
    ],
  }),
  atomic_unit_transition: defineColumns('atomic_unit_transition', {
    list: [
      'id',
      'tenant_id',
      'workspace_key',
      'unit_id',
      'unit_sequence',
      'previous_state',
      'next_state',
      'transition_type',
      'reason_code',
      'actor_type',
      'actor_object_ref_id',
      'superseding_unit_id',
      'contradiction_group_id',
      'affected_head_key',
      'prior_head_unit_id',
      'new_head_unit_id',
      'prior_head_assessment_id',
      'new_head_assessment_id',
      'prior_head_contradiction_group_id',
      'new_head_contradiction_group_id',
      'prior_head_exposure_state',
      'new_head_exposure_state',
      'expected_head_version',
      'resulting_head_version',
      'origin_run_id',
      'origin_turn_id',
      'transition_operation_id',
      'schema_version',
      'transaction_at',
      'effective_at',
      'created_at',
    ],
    detail: [
      'id',
      'tenant_id',
      'workspace_key',
      'unit_id',
      'unit_sequence',
      'previous_state',
      'next_state',
      'transition_type',
      'reason_code',
      'reason_text',
      'actor_type',
      'actor_object_ref_id',
      'superseding_unit_id',
      'contradiction_group_id',
      'affected_head_key',
      'prior_head_unit_id',
      'new_head_unit_id',
      'prior_head_assessment_id',
      'new_head_assessment_id',
      'prior_head_contradiction_group_id',
      'new_head_contradiction_group_id',
      'prior_head_exposure_state',
      'new_head_exposure_state',
      'expected_head_version',
      'resulting_head_version',
      'origin_run_id',
      'origin_turn_id',
      'transition_operation_id',
      'schema_version',
      'transaction_at',
      'effective_at',
      'created_at',
    ],
  }),
  atomic_unit_materialization_operation: defineColumns('atomic_unit_materialization_operation', {
    list: [
      'id',
      'tenant_id',
      'workspace_key',
      'candidate_id',
      'candidate_created_at',
      'reconciliation_policy_version',
      'target_head_key',
      'outcome',
      'reason_code',
      'unit_id',
      'assessment_id',
      'operation_id',
      'outcome_hash',
      'schema_version',
      'created_at',
    ],
    detail: [
      'id',
      'tenant_id',
      'workspace_key',
      'candidate_id',
      'candidate_created_at',
      'reconciliation_policy_version',
      'target_head_key',
      'outcome',
      'reason_code',
      'unit_id',
      'assessment_id',
      'operation_id',
      'outcome_hash',
      'schema_version',
      'created_at',
    ],
  }),
  atomic_unit_outbox: defineColumns('atomic_unit_outbox', {
    list: [
      'id',
      'tenant_id',
      'workspace_key',
      'operation_id',
      'event_type',
      'changed_head_keys',
      'source_object_ref_ids',
      'projection_dependency_keys',
      'event_hash',
      'schema_version',
      'created_at',
    ],
    detail: [
      'id',
      'tenant_id',
      'workspace_key',
      'operation_id',
      'event_type',
      'changed_head_keys',
      'source_object_ref_ids',
      'projection_dependency_keys',
      'event_hash',
      'schema_version',
      'created_at',
    ],
  }),
  atomic_unit_object_link: defineColumns('atomic_unit_object_link', {
    list: [
      'id',
      'tenant_id',
      'workspace_key',
      'unit_id',
      'object_ref_id',
      'participant_email_norm',
      'role',
      'origin',
      'operation_id',
      'created_at',
    ],
    detail: [
      'id',
      'tenant_id',
      'workspace_key',
      'unit_id',
      'object_ref_id',
      'participant_email_norm',
      'role',
      'origin',
      'operation_id',
      'created_at',
    ],
  }),
  atomic_unit_head: defineColumns('atomic_unit_head', {
    list: [
      'id',
      'tenant_id',
      'workspace_key',
      'subject_object_ref_id',
      'primary_scope_object_ref_id',
      'label_key',
      'label_semantic_major_version',
      'cardinality_key',
      'head_key_hash',
      'current_unit_id',
      'current_assessment_id',
      'contradiction_group_id',
      'exposure_state',
      'head_version',
      'winning_operation_id',
      'owning_run_id',
      'owning_terminal_sequence',
      'owning_epoch',
      'schema_version',
      'created_at',
      'updated_at',
    ],
    detail: [
      'id',
      'tenant_id',
      'workspace_key',
      'subject_object_ref_id',
      'primary_scope_object_ref_id',
      'label_key',
      'label_semantic_major_version',
      'cardinality_key',
      'head_key_hash',
      'current_unit_id',
      'current_assessment_id',
      'contradiction_group_id',
      'exposure_state',
      'head_version',
      'winning_operation_id',
      'owning_run_id',
      'owning_terminal_sequence',
      'owning_epoch',
      'schema_version',
      'created_at',
      'updated_at',
    ],
  }),
})

/** AU7 scope-only replacement: preserve original evidence and re-encrypt locators for the new IDs.
 * Caller owns the transaction and must have fenced the original unit and every source first. */
export async function copyAtomicUnitLineage(
  db: Transaction<Database>,
  input: {
    tenantId: string
    priorUnitId: string
    nextUnitId: string
    operationId: string
    createdAt: Date
  }
) {
  return withAtomicTenant(input.tenantId, async () => {
    const unit = await readKnowledge('unit').select(db)
      .select('schema_version')
      .where('tenant_id', '=', input.tenantId)
      .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
      .where('id', '=', input.priorUnitId)
      .executeTakeFirstOrThrow()
    const sources = await readAtomicLineageDetails(db as unknown as AtomicKysely, {
      table: 'atomic_unit_derivation_source',
      tenantId: input.tenantId,
      workspaceKey: TENANT_WORKSPACE_KEY,
      unitIds: [input.priorUnitId],
    })
    const evidence = await readAtomicLineageDetails(db as unknown as AtomicKysely, {
      table: 'atomic_unit_evidence',
      tenantId: input.tenantId,
      workspaceKey: TENANT_WORKSPACE_KEY,
      unitIds: [input.priorUnitId],
    })
    const codec = new AtomicUnitPayloadRowCodec(new AtomicUnitPayloadCipherAdapter())
    const adapter = new AtomicUnitRepository(
      db as never,
      {
        readSourcePolicy: async () => undefined,
        readOriginFence: async () => undefined,
      },
      codec
    )
    return adapter.transaction(async (store) => {
      for (const row of sources)
        await store.appendDerivation({
          tenantId: input.tenantId,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: input.nextUnitId,
          source: await decodeSource(db as never, row),
          operationId: input.operationId,
          createdAt: input.createdAt,
        })
      for (const row of evidence)
        await store.appendEvidence({
          tenantId: input.tenantId,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: input.nextUnitId,
          evidence: await decodeEvidence(
            db as never,
            row,
            codec,
            'unit_evidence',
            String(unit.schema_version)
          ),
          operationId: input.operationId,
          createdAt: input.createdAt,
        })
    })
  })
}

export type AtomicUnitDatabase = Record<
  | 'object_ref'
  | 'atomic_unit_candidate'
  | 'atomic_unit_candidate_source'
  | 'atomic_unit_candidate_evidence'
  | 'atomic_unit'
  | 'atomic_unit_derivation_source'
  | 'atomic_unit_evidence'
  | 'atomic_unit_assessment'
  | 'atomic_unit_transition'
  | 'atomic_unit_materialization_operation'
  | 'atomic_unit_outbox'
  | 'atomic_unit_object_link'
  | 'atomic_unit_head',
  Record<string, unknown>
>

type AtomicKysely = Kysely<AtomicUnitDatabase> | Transaction<AtomicUnitDatabase>
type AtomicObjectRefReader = (tenantId: string, objectRefId: string) => Promise<AtomicObjectRef>
interface PageAssertion {
  assertion?: AtomicUnitHydratedAssertion
  omissionReason: CurrentContextOmissionReason
}

interface HydratedPage {
  readonly readRef: AtomicObjectRefReader
  readonly contested: ContextHydrationBatch['contested']
  assertion(unitId: string, assessmentId?: string): PageAssertion
}

type WakeEvidence = { evidence: AtomicUnitEvidenceAddress[]; quotes: Map<string, string[]> }

interface ContextHydrationBatch {
  getUnit(unitId: string): Promise<AtomicUnitRecord | undefined>
  readonly assessments: ReadonlyMap<string, Record<string, unknown>>
  readonly latestAssessments: ReadonlyMap<string, Record<string, unknown>>
  readonly sources: ReadonlyMap<string, readonly Record<string, unknown>[]>
  readonly evidence: ReadonlyMap<string, readonly Record<string, unknown>[]>
  readonly trashed: ReadonlySet<string>
  readonly contested: ReadonlyMap<string, readonly { unit_id: string }[]>
  readonly readRef: AtomicObjectRefReader
  readonly userId?: string
  readonly wakeEvidence: ReadonlyMap<string, WakeEvidence>
  readonly derivedWithheldNoteIds?: ReadonlySet<string>
  /** Page-scoped policy reader over this batch's whole lineage, when the runtime provides one. */
  readonly readSourcePolicy?: (
    source: AtomicUnitSourceAddress,
    wakeQuotes?: readonly string[]
  ) => Promise<SourcePolicySnapshot | undefined>
}

const MAX_CONTESTED_ASSERTIONS = 20
const MAX_ASSERTION_LINEAGE_REFS = 100
const MAX_CONTEXT_HYDRATION_CONCURRENCY = 8

export interface KyselyAtomicUnitRuntimeReaders {
  readSourcePolicy(input: {
    db: AtomicKysely
    tenantId: string
    workspaceKey: string
    source: AtomicUnitSourceAddress
    userId?: string
  }): Promise<SourcePolicySnapshot | undefined>
  /** Effective admission for stored lineage during deduplication. Never validates a new source. */
  readDuplicateSourcePolicy?: KyselyAtomicUnitRuntimeReaders['readSourcePolicy']
  readOriginFence(input: {
    db: AtomicKysely
    candidate: AtomicUnitCandidateRecord
  }): Promise<AtomicUnitOriginFence | undefined>
  /**
   * Optional. One context page knows the complete lineage of its heads up front; a runtime that can
   * read those sources' policies together returns a reader scoped to exactly that population
   * (same answers as `readSourcePolicy`, one batched read instead of several queries per source).
   */
  beginSourcePolicyBatch?(input: {
    db: AtomicKysely
    tenantId: string
    workspaceKey: string
    objectRefIds: readonly string[]
    wakeMessageIds: readonly string[]
    programLineage: readonly unknown[]
    userId?: string
  }): NonNullable<ContextHydrationBatch['readSourcePolicy']>
}

// A sparse preference read can walk the entire ordered head index for a handful of
// matches. Keep the planner's choice for this exact shape, including continuations.
export function isPreferenceHeadRead(query: Pick<CurrentContextQuery, 'subjects' | 'labelKeys' | 'scope' | 'exactMailSources'>) {
  const keys = query.labelKeys
  return query.subjects.length === 1 && !query.scope && !query.exactMailSources &&
    keys?.length === ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS.length &&
    ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS.every(label => keys.includes(label))
}

// Exact IDs affect source admission only for chat.source_fact wake quotes.
// An absent or empty label filter can include those facts.
function wakeQuoteTargets(query: CurrentContextQuery) {
  return query.labelKeys?.length && !query.labelKeys.includes('chat.source_fact') ? undefined : query.exactUnitIds
}

/** One subject cursor of a grouped current-context read. */
export interface SubjectPageRequest {
  readonly query: CurrentContextQuery
  readonly position: number
  readonly linkedScope: LinkedHeadScope
}

const NO_LINKED_SCOPE: LinkedHeadScope = { unitIds: [], groupIds: [] }

/**
 * Group key for the lateral subject-page read (`atomic_unit_head_subject_pages_v2`).
 * A `null` keeps the request in a `UNION ALL` arm of its own (`atomic_unit_head_subject_pages_v1`):
 * several subjects, a linked unit or group scope, a head filter, a continuation or a non-positive
 * limit all keep the arm semantics. Requests with the same key share one lateral statement, so a
 * page limit is never reused for a subject that asked for another one.
 */
export function subjectPageLateralGroupKey(request: SubjectPageRequest): string | null {
  const { query, linkedScope } = request
  if (query.subjects.length !== 1 || query.limit <= 0) return null
  if (query.exactUnitIds || query.exactMailSources || query.scope || query.after) return null
  if (query.profileSelection?.updatedSince) return null
  if (linkedScope.unitIds.length > 0 || linkedScope.groupIds.length > 0) return null
  return JSON.stringify([query.tenantId, query.workspaceKey, query.limit,
    query.labelKeys ?? [], query.profileSelection?.exposureStates ?? []])
}

/** Canonical SQL implementation behind the existing Atomic Unit persistence port.
 * Scope-less transaction-port methods use the verified tenant of their enclosing operation. */
export class AtomicUnitRepository implements Omit<
  AtomicUnitPersistenceAdapter,
  'readCurrentContext' | 'listDependentUnitIds'
> {
  constructor(
    private readonly suppliedDb: AtomicKysely,
    private readonly runtimeReaders: KyselyAtomicUnitRuntimeReaders,
    private readonly payloadCodec: AtomicUnitPayloadRowCodec = new AtomicUnitPayloadRowCodec()
  ) {}

  private get db(): AtomicKysely {
    const tenantId = currentAtomicTenantId()
    return this.suppliedDb.isTransaction
      ? this.suppliedDb
      : (resolveTenantConnection(tenantId) as unknown as AtomicKysely)
  }

  async transaction<T>(work: (transaction: AtomicUnitTransaction) => Promise<T>): Promise<T> {
    // A source pipeline may already own the transaction that also commits its checkpoint.
    // Preserve the canonical SQL limits and let failures abort that outer transaction.
    const execute = async (transaction: AtomicKysely) => {
      await sql.raw("set local lock_timeout = '250ms'").execute(transaction)
      await sql.raw("set local statement_timeout = '1500ms'").execute(transaction)
      return work(
        new KyselyAtomicUnitTransaction(transaction, this.runtimeReaders, this.payloadCodec)
      )
    }
    const outer = this.db
    if (!outer.isTransaction) return outer.transaction().execute(execute)
    // SET LOCAL holds until the transaction ends. The caller keeps its own limits after this write.
    const { rows: [caller] } = await sql<{ lock_timeout: string; statement_timeout: string }>`
      SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout
    `.execute(outer)
    const restore = () => sql`SELECT set_config('lock_timeout', ${caller?.lock_timeout}, true),
      set_config('statement_timeout', ${caller?.statement_timeout}, true)`.execute(outer)
    let result: T
    try {
      result = await execute(outer)
    } catch (error) {
      // After a database error the transaction takes no statement; its rollback, also to a savepoint,
      // brings the caller's limits back by itself. A refusal of our own leaves the transaction usable.
      if (!isDatabaseError(error)) await restore()
      throw error
    }
    await restore()
    return result
  }

  async readCurrentContextPage(
    query: CurrentContextQuery
  ): Promise<CurrentContextPage & { next: string | null }> {
    return withAtomicTenant(query.tenantId, () => {
      const { snapshot, labelKeys } = query
      if (snapshot && this.db.isTransaction && query.subjects.length > 0 && query.limit > 0 &&
          labelKeys?.length && labelKeys.every(label => snapshot.labelKeys.includes(label)) &&
          !query.exactUnitIds && !query.exactMailSources && !query.scope && !query.profileSelection?.updatedSince) {
        return this.readCurrentContextSnapshotPage({ ...query, snapshot, labelKeys })
      }
      return readOncePerSnapshot(this.db, snapshotReadKey('atomic.current', {
        ...query, snapshot: snapshot?.labelKeys,
      }), () => this.readCurrentContextPageScoped(query))
    })
  }

  private async readCurrentContextSnapshotPage(
    query: CurrentContextQuery & Required<Pick<CurrentContextQuery, 'snapshot' | 'labelKeys'>>
  ): Promise<CurrentContextPage & { next: string | null }> {
    const { snapshot, labelKeys, limit, after, ...shared } = query
    const key = snapshotReadKey('atomic.heads', {
      ...shared, linkedScope: undefined, labelKeys: snapshot.labelKeys,
    })
    const load = async () => {
      const entries: CurrentContextPageEntry[] = []
      let linkedScope = query.linkedScope
      let cursor: string | undefined
      do {
        const page = await this.readCurrentContextPageScoped({
          ...shared, labelKeys: snapshot.labelKeys, after: cursor, linkedScope,
          // The measured 1,048-head notebook fits three physical keyset pages.
          // Keep fetching further groups until there is no continuation.
          limit: snapshot.labelKeys.length === 1 && snapshot.labelKeys[0] === 'sara.chat_note'
            ? 3 * MAX_PAGE_SIZE : MAX_PAGE_SIZE,
        }, true)
        entries.push(...page.entries)
        linkedScope = page.linkedScope
        cursor = page.next ?? undefined
      } while (cursor)
      return { entries, linkedScope }
    }
    const all = await (isRegisteredReadSnapshot(this.db)
      ? readOncePerSnapshot(this.db, key, load)
      : atomicSnapshotRead(snapshot, key, load))

    // Partition omissions as well as readable rows by the original head's label.
    const cursor = after?.toLowerCase()
    const entries = all.entries
      .filter(entry => entry.labelKey !== undefined && labelKeys.includes(entry.labelKey) &&
        (!cursor || entry.cursor > cursor))
      .slice(0, limit)
    const exhausted = entries.length < limit
    return { entries, linkedScope: all.linkedScope, exhausted, next: exhausted ? null : entries.at(-1)!.cursor }
  }

  private async readCurrentContextPageScoped(
    query: CurrentContextQuery,
    collectingSnapshot = false
  ): Promise<CurrentContextPage & { next: string | null }> {
    if (query.subjects.length === 0 || query.limit <= 0) {
      return {
        entries: [],
        exhausted: true,
        linkedScope: query.linkedScope ?? { unitIds: [], groupIds: [] },
        next: null,
      }
    }
    const db = this.db
    if (!db.isTransaction) {
      return executeReadOnlyDatabaseTransaction(db, (transaction) => {
        const reader = new AtomicUnitRepository(transaction, this.runtimeReaders, this.payloadCodec)
        return reader.readCurrentContextPageScoped(query, collectingSnapshot)
      }, 'repeatable read')
    }

    const timingPrefix = `${currentStepDatabaseScopeProducer()}.atomic_store`
    // A user has links to the whole notebook. For instructions, probe only the indexed
    // head candidates. A thread normally has no links, so its subject index wins instead.
    const instructionHeads = query.subjects.length === 1 && query.subjects[0]?.objectType === 'user' &&
      !query.scope && !query.exactUnitIds && !query.exactMailSources &&
      (isPreferenceHeadRead(query) || (query.labelKeys?.length === 1 && query.labelKeys[0] === 'chat.stable_constraint'))
    const linkedScope = query.linkedScope ?? (instructionHeads ? undefined :
      await readOncePerSnapshot(db, snapshotReadKey('atomic.links', {
        tenantId: query.tenantId, workspaceKey: query.workspaceKey,
        subjects: query.subjects.map(subject => subject.objectRefId),
      }), () => timeStepAwait(`${timingPrefix}.links`, () =>
        withPointParents(db, reader => this.readLinkedHeadScope(query, reader)))))
    const heads = await this.readContextHeads(timingPrefix, collectingSnapshot, async (db) => {
      const builder = this.currentContextHeadQuery(db, query, linkedScope)
        .modifyFront(sql`/* atomic_unit_head_page_v2 */`)
      const size = Math.min(query.limit, MAX_PAGE_SIZE)
      const page = await keysetPage({ query: builder, key: 'head_key_hash', size })
      while (page.next && page.rows.length < query.limit) {
        const part = await keysetPage({ query: builder, key: 'head_key_hash', after: page.next,
          size: Math.min(MAX_PAGE_SIZE, query.limit - page.rows.length) })
        page.rows.push(...part.rows)
        page.next = part.next
      }
      return page.rows
    }, instructionHeads || Boolean(query.exactUnitIds) || isPreferenceHeadRead(query), Boolean(query.labelKeys?.length))
    return {
      linkedScope,
      next: heads.length < query.limit ? null : hashHex(heads[heads.length - 1]!.head_key_hash),
      entries: await this.hydrateCurrentContextHeads(query, heads, timingPrefix, collectingSnapshot),
      exhausted: heads.length < query.limit,
    }
  }

  /** Read independent subject cursors together while retaining each subject's head population. */
  async readCurrentContextPages(
    queries: readonly CurrentContextQuery[]
  ): Promise<readonly CurrentContextPage[]> {
    const first = queries[0]
    if (!first) return []
    if (queries.length === 1) return [await this.readCurrentContextPage(first)]
    // Hydration shares one actor and source policy across the heads in this batch.
    if (queries.some(query => query.tenantId !== first.tenantId || query.userId !== first.userId ||
      query.workspaceKey !== first.workspaceKey || query.sourceState !== first.sourceState)) {
      throw new AtomicUnitFenceError('Atomic Unit context pages must share the same read scope.')
    }
    // Each SQL arm keeps its own exact targets. Only chat.source_fact can use
    // exact IDs to admit wake quotes, including in a contested group. Never share
    // different exact sets for queries that can return that label.
    const groups = new Map<string, number[]>()
    queries.forEach((query, i) => {
      const key = snapshotReadKey('scope', [Boolean(query.exactUnitIds), wakeQuoteTargets(query),
        query.exactMailSources, query.scope,
        query.profileSelection, query.snapshot?.labelKeys])
      const indices = groups.get(key) ?? []
      indices.push(i)
      groups.set(key, indices)
    })
    if (groups.size > 1) {
      const pages: CurrentContextPage[] = []
      for (const indices of groups.values()) {
        const group = await this.readCurrentContextPages(indices.map(i => queries[i]!))
        indices.forEach((i, j) => { pages[i] = group[j]! })
      }
      return pages
    }
    return withAtomicTenant(first.tenantId, () => readOncePerSnapshot(this.db,
      snapshotReadKey('atomic.subjects', queries.map(q => ({ ...q, snapshot: q.snapshot?.labelKeys }))),
      () => this.readSubjectPages(queries, first)))
  }

  private async readSubjectPages(queries: readonly CurrentContextQuery[], first: CurrentContextQuery) {
    const timingPrefix = `${currentStepDatabaseScopeProducer()}.atomic_store`
    const missingSubjectIds = [...new Set(queries.flatMap(query => query.linkedScope || query.limit <= 0
      ? []
      : query.subjects.map(subject => subject.objectRefId)))]
    const subjectLinks = missingSubjectIds.length
      ? await timeStepAwait(`${timingPrefix}.links`, () => this.readLinkedHeadScopes(first, missingSubjectIds))
      : undefined
    const linkedScopes = queries.map(query => query.linkedScope ?? this.mergeLinkedHeadScopes(
      query.subjects.flatMap(subject => subjectLinks?.get(subject.objectRefId.toLowerCase()) ?? [])
    ))
    const cursorLists = queries.map(() => [] as string[])
    const uniqueHeads = new Map<string, Record<string, unknown>>()
    const requests: SubjectPageRequest[] = queries.flatMap((query, position) =>
      query.subjects.length && query.limit > 0
        ? [{ query, position, linkedScope: linkedScopes[position]! }]
        : [])
    if (requests.length) {
      type SubjectPageRow = Record<string, unknown> & { context_subject_position: number }
      const lateralGroups = new Map<string, SubjectPageRequest[]>()
      const armRequests: SubjectPageRequest[] = []
      for (const request of requests) {
        const key = subjectPageLateralGroupKey(request)
        if (!key) {
          armRequests.push(request)
          continue
        }
        const group = lateralGroups.get(key) ?? []
        group.push(request)
        lateralGroups.set(key, group)
      }
      const rows: SubjectPageRow[] = []
      if (lateralGroups.size > 0) {
        // One lateral arm per subject sorts only that subject's head range and stops after its
        // ordered limit. This read keeps the planner's sort (`enable_sort` untouched); the arm
        // read below still walks the index order and turns the sort off.
        rows.push(...await this.readContextHeads<SubjectPageRow[]>(timingPrefix, false, async (db) => {
          const pages: SubjectPageRow[] = []
          for (const group of lateralGroups.values()) {
            const template = group[0]!.query
            const subjectIds = group.map(request => request.query.subjects[0]!.objectRefId)
            // Group-local ordinality cannot address the original request among other groups and UNION arms.
            const positions = group.map(request => request.position)
            const lateral = this.currentContextHeadQuery(db, template, NO_LINKED_SCOPE,
              'subject_request.subject_object_ref_id')
              .select(sql<number>`subject_request.context_subject_position::integer`
                .as('context_subject_position'))
              .limit(template.limit)
            const page = await sql<SubjectPageRow>`
              /* atomic_unit_head_subject_pages_v2 */
              SELECT heads.*
              FROM unnest(${subjectIds}::uuid[], ${positions}::integer[])
                AS subject_request(subject_object_ref_id, context_subject_position)
              CROSS JOIN LATERAL (${lateral}) AS heads
            `.execute(db)
            pages.push(...page.rows)
          }
          return pages
        }, true, Boolean(first.labelKeys?.length)))
      }
      if (armRequests.length > 0) {
        const arms = await this.readContextHeads(timingPrefix, false, (db) => {
          const branches = armRequests.map(({ query, position, linkedScope }) =>
            sql`(${this.currentContextHeadQuery(db, query, linkedScope)
              .select(sql<number>`${position}::integer`.as('context_subject_position'))
              .limit(query.limit)})`)
          return sql<SubjectPageRow>`
            /* atomic_unit_head_subject_pages_v1 */
            ${sql.join(branches, sql` UNION ALL `)}
          `.execute(db)
        }, Boolean(first.exactUnitIds), Boolean(first.labelKeys?.length))
        rows.push(...arms.rows)
      }
      for (const { context_subject_position: position, ...head } of rows) {
        const cursor = hashHex(head.head_key_hash)
        cursorLists[position]!.push(cursor)
        uniqueHeads.set(cursor, head)
      }
    }
    const entries = await this.hydrateCurrentContextHeads(
      { ...first, exactUnitIds: wakeQuoteTargets(first) }, [...uniqueHeads.values()], timingPrefix)
    const entryByCursor = new Map(entries.map(entry => [entry.cursor, entry]))
    return queries.map((query, position) => {
      // The UNION's arms have independent ordered limits. Restore their order when regrouping.
      const cursors = cursorLists[position]!.sort()
      return {
        linkedScope: linkedScopes[position],
        entries: cursors.map(cursor => entryByCursor.get(cursor)!),
        exhausted: cursors.length === 0 || cursors.length < query.limit,
      }
    })
  }

  private currentContextHeadQuery(
    db: AtomicKysely,
    query: CurrentContextQuery,
    linkedScope: LinkedHeadScope | undefined,
    // A lateral subject arm binds its own subject instead of the request's subject id list.
    lateralSubjectRef?: string
  ) {
    const subjectIds = query.subjects.map(subject => subject.objectRefId)
    let filteredHeads = readKnowledge('head').select(db)
      .select(ATOMIC_UNIT_COLUMNS.atomic_unit_head.detail)
      .where('tenant_id', '=', query.tenantId)
      .where('workspace_key', '=', query.workspaceKey)
      .where(
        'exposure_state',
        'in',
        query.profileSelection?.exposureStates.length
          ? [...query.profileSelection.exposureStates]
          : ['active', 'contested']
      )
    if (query.scope) {
      filteredHeads = filteredHeads.where(
        'primary_scope_object_ref_id',
        '=',
        query.scope.objectRefId
      )
    }
    if (query.exactUnitIds) {
      filteredHeads = filteredHeads.where(sql<boolean>`(
        atomic_unit_head.current_unit_id = ANY(${query.exactUnitIds}::uuid[])
        OR (atomic_unit_head.exposure_state = 'contested' AND EXISTS (
          SELECT 1 ${readKnowledge('transition').from} member
          WHERE member.tenant_id = atomic_unit_head.tenant_id
            AND member.workspace_key = atomic_unit_head.workspace_key
            AND member.contradiction_group_id = atomic_unit_head.contradiction_group_id
            AND member.unit_id = ANY(${query.exactUnitIds}::uuid[])
        ))
      )`)
    }
    if (query.after)
      filteredHeads = filteredHeads.where('head_key_hash', '>', hashBytes(query.after))
    if (query.labelKeys?.length)
      filteredHeads = filteredHeads.where('label_key', 'in', [...query.labelKeys])
    filteredHeads = filteredHeads.where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM public.atomic_unit_sara_hidden_v1 sara_hidden
      WHERE sara_hidden.tenant_id = atomic_unit_head.tenant_id
        AND sara_hidden.workspace_key = atomic_unit_head.workspace_key
        AND sara_hidden.unit_id = atomic_unit_head.current_unit_id
    )`)
    if (query.profileSelection?.updatedSince) {
      filteredHeads = filteredHeads.where('updated_at', '>=', query.profileSelection.updatedSince)
    }

    if (query.exactMailSources) {
      filteredHeads = filteredHeads.where(sql<boolean>`(
        (atomic_unit_head.current_unit_id IS NOT NULL AND ${exactMailUnitPredicate(sql.ref('atomic_unit_head.current_unit_id'), query.exactMailSources, sql.ref('atomic_unit_head.tenant_id'), sql.ref('atomic_unit_head.workspace_key'))})
        OR (atomic_unit_head.exposure_state = 'contested' AND EXISTS (
          SELECT 1 ${readKnowledge('transition', 'local').from} t WHERE t.tenant_id = atomic_unit_head.tenant_id AND t.workspace_key = atomic_unit_head.workspace_key
            AND t.contradiction_group_id = atomic_unit_head.contradiction_group_id
        ) AND NOT EXISTS (
          SELECT 1 ${readKnowledge('transition', 'local').from} t WHERE t.tenant_id = atomic_unit_head.tenant_id AND t.workspace_key = atomic_unit_head.workspace_key
            AND t.contradiction_group_id = atomic_unit_head.contradiction_group_id
            AND NOT (${exactMailUnitPredicate(sql.ref('t.unit_id'), query.exactMailSources, sql.ref('atomic_unit_head.tenant_id'), sql.ref('atomic_unit_head.workspace_key'))})
        ))
      )`)
    }
    return filteredHeads
      .where(
        lateralSubjectRef
          ? sql<boolean>`atomic_unit_head.subject_object_ref_id = ${sql.ref(lateralSubjectRef)}`
          : !linkedScope ? this.instructionHeadSubject(query, subjectIds)
          : sql<boolean>`(
        subject_object_ref_id = ANY(${subjectIds}::uuid[])
        OR current_unit_id = ANY(${linkedScope.unitIds}::uuid[])
        OR (contradiction_group_id IS NOT NULL AND contradiction_group_id = ANY(${linkedScope.groupIds}::uuid[]))
      )`
      )
      .orderBy('head_key_hash', 'asc')
  }

  private readContextHeads<T>(
    timingPrefix: string,
    collectingSnapshot: boolean,
    readHeads: (db: AtomicKysely) => Promise<T>,
    // A read of exact Units lets the planner sort: forcing `enable_sort=off` walks the tenant's
    // whole key index for one head (measured 21.658 blocks against 833). The index sort stays for
    // the `UNION ALL` arms of `readSubjectPages`; its lateral subject arms read with the planner's
    // own sort, because each subject's ordered limit replaces that walk.
    keepPlannerSort = false,
    // A label filter leaves a few hundred heads. Each asks for its own unit: the bulk branch of the
    // row policy first collects every visible unit of the workspace (measured 23.211 blocks against 3.619).
    pointParents = false
  ): Promise<T> {
    const forceIndexOrder = !collectingSnapshot && !keepPlannerSort
    const read = async (db: AtomicKysely) => {
      const previous = forceIndexOrder && this.db.isTransaction
        ? await sql<{ value: string }>`SELECT current_setting('enable_sort') AS value`.execute(db)
        : undefined
      if (forceIndexOrder) await sql`SELECT set_config('enable_sort', 'off', true)`.execute(db)
      const heads = pointParents ? await withPointParents(db, readHeads) : await readHeads(db)
      // On a query failure PostgreSQL aborts the transaction; rollback restores its settings.
      // A successful read in a caller-owned transaction must restore the caller's planner value.
      if (previous) {
        await sql`SELECT set_config('enable_sort', ${previous.rows[0]!.value}, true)`.execute(db)
      }
      return heads
    }
    return timeStepAwait(`${timingPrefix}.heads`, () =>
      this.db.isTransaction ? read(this.db) : this.db.transaction().execute(read)
    )
  }

  private async hydrateCurrentContextHeads(
    query: CurrentContextQuery,
    heads: readonly Record<string, unknown>[],
    timingPrefix: string,
    collectingSnapshot = false
  ): Promise<CurrentContextPageEntry[]> {
    const load = () => this.readHydrationBatch(query.tenantId, query.workspaceKey, heads, [], query.userId, query.exactUnitIds)
    const batch = await timeStepAwait(`${timingPrefix}.hydration_batch`, () => {
      if (!isRegisteredReadSnapshot(this.db)) return load()
      return readOncePerSnapshot(this.db, snapshotReadKey('atomic.hydration', {
        tenantId: query.tenantId, workspaceKey: query.workspaceKey, userId: query.userId,
        subjects: query.subjects, scope: query.scope, sourceState: query.sourceState,
        exactUnitIds: query.exactUnitIds, exactMailSources: query.exactMailSources,
        versions: heads.map(head => [head.id, head.head_version, head.current_unit_id, head.current_assessment_id,
          head.exposure_state, head.contradiction_group_id]),
      }), load)
    })
    return timeStepAwait(`${timingPrefix}.hydration_entries`, () =>
      mapWithConcurrency(heads, MAX_CONTEXT_HYDRATION_CONCURRENCY, async (row) => {
        const entry = await this.hydrateContextPageEntry(row, batch, query.sourceState ?? 'active')
        return collectingSnapshot ? { ...entry, labelKey: String(row.label_key) } : entry
      })
    )
  }

  async readLinkedHeadScope(query: CurrentContextQuery, db = this.db): Promise<LinkedHeadScope> {
    return withAtomicTenant(query.tenantId, () => this.readLinkedHeadScopeScoped(query, db))
  }

  private mergeLinkedHeadScopes(scopes: readonly LinkedHeadScope[]): LinkedHeadScope {
    return {
      unitIds: [...new Set(scopes.flatMap(scope => scope.unitIds))],
      groupIds: [...new Set(scopes.flatMap(scope => scope.groupIds))],
    }
  }

  private linkedSubjectUnits(
    query: Pick<CurrentContextQuery, 'tenantId' | 'workspaceKey'>,
    subjectIds: readonly string[],
    includeSubject: boolean
  ) {
    return sql`
      SELECT DISTINCT ${includeSubject ? sql`object_link.object_ref_id AS subject_id,` : sql``} object_link.unit_id
      ${readKnowledge('link', 'local').from} object_link
      JOIN object_ref linked_object ON linked_object.tenant_id = object_link.tenant_id
        AND linked_object.id = object_link.object_ref_id
        AND linked_object.deleted_at IS NULL AND linked_object.no_ai_usage = false
      WHERE object_link.tenant_id = ${query.tenantId}::uuid
        AND object_link.workspace_key = ${query.workspaceKey}::uuid
        AND object_link.role IN (${sql.join(ATOMIC_UNIT_SUBJECT_LINK_ROLES)})
        AND object_link.object_ref_id = ANY(${subjectIds}::uuid[])
    `
  }

  private instructionHeadSubject(query: CurrentContextQuery, subjectIds: readonly string[]) {
    const links = this.linkedSubjectUnits(query, subjectIds, false)
    // A group can be linked through any member, including one with a different label.
    // These are the same invoker-RLS relations and predicates as the broad subject read.
    return sql<boolean>`(
      atomic_unit_head.subject_object_ref_id = ANY(${subjectIds}::uuid[])
      OR EXISTS (${links} AND object_link.unit_id = atomic_unit_head.current_unit_id)
      OR (atomic_unit_head.contradiction_group_id IS NOT NULL AND EXISTS (
        SELECT 1 ${readKnowledge('transition', 'local').from} linked_transition
        WHERE ${this.linkedHeadTransitionScope(query)}
          AND linked_transition.contradiction_group_id = atomic_unit_head.contradiction_group_id
          AND EXISTS (${links} AND object_link.unit_id = linked_transition.unit_id)
      ))
    )`
  }

  private linkedHeadTransitionScope(query: CurrentContextQuery) {
    return sql`
      linked_transition.tenant_id = ${query.tenantId}::uuid
      AND linked_transition.workspace_key = ${query.workspaceKey}::uuid
      AND linked_transition.contradiction_group_id IS NOT NULL
    `
  }

  private async readLinkedHeadScopeScoped(query: CurrentContextQuery, db = this.db): Promise<LinkedHeadScope> {
    const result = await sql<{ unit_id: string | null; group_id: string | null }>`
      /* atomic_unit_head_links_v2 */
      WITH linked_units AS MATERIALIZED (
        ${this.linkedSubjectUnits(query, query.subjects.map(subject => subject.objectRefId), false)}
      )
      SELECT unit_id, NULL::uuid AS group_id FROM linked_units
      UNION ALL
      SELECT NULL::uuid AS unit_id, linked_transition.contradiction_group_id AS group_id
      ${readKnowledge('transition', 'local').from} linked_transition
      WHERE ${this.linkedHeadTransitionScope(query)}
        AND linked_transition.unit_id IN (SELECT unit_id FROM linked_units)
    `.execute(db)
    return {
      unitIds: [...new Set(result.rows.flatMap((row) => (row.unit_id ? [row.unit_id] : [])))],
      groupIds: [...new Set(result.rows.flatMap((row) => (row.group_id ? [row.group_id] : [])))],
    }
  }

  private async readLinkedHeadScopes(
    query: CurrentContextQuery,
    subjectIds: readonly string[]
  ): Promise<ReadonlyMap<string, LinkedHeadScope>> {
    const result = await sql<{ subject_id: string; unit_id: string | null; group_id: string | null }>`
      /* atomic_unit_head_subject_links_v1 */
      WITH linked_units AS MATERIALIZED (
        ${this.linkedSubjectUnits(query, subjectIds, true)}
      )
      SELECT subject_id, unit_id, NULL::uuid AS group_id FROM linked_units
      UNION ALL
      SELECT linked_units.subject_id, NULL::uuid AS unit_id, linked_transition.contradiction_group_id AS group_id
      ${readKnowledge('transition', 'local').from} linked_transition
      JOIN linked_units ON linked_units.unit_id = linked_transition.unit_id
      WHERE ${this.linkedHeadTransitionScope(query)}
    `.execute(this.db)
    const scopes = new Map<string, { unitIds: Set<string>; groupIds: Set<string> }>()
    for (const { subject_id, unit_id, group_id } of result.rows) {
      let scope = scopes.get(subject_id)
      if (!scope) {
        scope = { unitIds: new Set(), groupIds: new Set() }
        scopes.set(subject_id, scope)
      }
      if (unit_id) scope.unitIds.add(unit_id)
      if (group_id) scope.groupIds.add(group_id)
    }
    return new Map([...scopes].map(([subjectId, { unitIds, groupIds }]) =>
      [subjectId, { unitIds: [...unitIds], groupIds: [...groupIds] }]))
  }

  async readHistoricalContextPage(
    query: HistoricalContextQuery
  ): Promise<HistoricalContextPage & { next: string | null }> {
    return withAtomicTenant(query.tenantId, () => readOncePerSnapshot(this.db,
      snapshotReadKey('atomic.history', query), () => this.readHistoricalContextPageScoped(query)))
  }

  private async readHistoricalContextPageScoped(
    query: HistoricalContextQuery
  ): Promise<HistoricalContextPage & { next: string | null }> {
    if (query.subjects.length === 0 || query.limit <= 0) {
      return { entries: [], exhausted: true, next: null }
    }

    const subjectIds = query.subjects.map((subject) => subject.objectRefId)
    let builder = readKnowledge('unit').select(this.db)
      .select(['id', 'observed_at'])
      .where('tenant_id', '=', query.tenantId)
      .where('workspace_key', '=', query.workspaceKey)
      // Resolve visible links once so both sides of the OR can use indexes before
      // row-level visibility checks. Keep ordering and pagination on the combined set.
      .where(
        sql<boolean>`(
          atomic_unit.subject_object_ref_id = ANY(${subjectIds}::uuid[])
          OR atomic_unit.id = ANY(ARRAY(${this.linkedSubjectUnits(query, subjectIds, false)}))
        )`
      )
      .where(
        sql<boolean>`NOT EXISTS (SELECT 1 ${readKnowledge('trash').from} trash
        WHERE trash.tenant_id=atomic_unit.tenant_id AND trash.workspace_key=atomic_unit.workspace_key
          AND trash.unit_id=atomic_unit.id AND trash.deleted_at IS NOT NULL)`
      )
      .where(sql<boolean>`${notSaraHiddenUnit('atomic_unit')}`)
      // A corrected historical assertion has no head to remove. Select its replacement
      // before pagination; the immutable old unit remains available to explicit detail/lineage.
      .where(
        sql<boolean>`NOT EXISTS (
        SELECT 1 ${readKnowledge('transition', 'local').from} replaced
        ${readKnowledge('unit', 'local').join} replacement ON replacement.id = replaced.superseding_unit_id
          AND replacement.tenant_id = atomic_unit.tenant_id
          AND replacement.workspace_key = atomic_unit.workspace_key
        WHERE replaced.tenant_id = atomic_unit.tenant_id
          AND replaced.workspace_key = atomic_unit.workspace_key
          AND replaced.unit_id = atomic_unit.id
          AND replacement.id <> atomic_unit.id
          AND replaced.next_state IN ('superseded', 'invalidated')
          AND NOT EXISTS (
            SELECT 1 ${readKnowledge('transition', 'local').from} newer
            WHERE newer.tenant_id = replaced.tenant_id
              AND newer.workspace_key = replaced.workspace_key
              AND newer.unit_id = replaced.unit_id
              AND newer.unit_sequence > replaced.unit_sequence
              AND newer.next_state NOT IN ('superseded', 'invalidated', 'archived')
          )
      )`
      )
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom(readKnowledge('head').table)
              .select('id')
              .whereRef('atomic_unit_head.tenant_id', '=', 'atomic_unit.tenant_id')
              .whereRef('current_unit_id', '=', 'atomic_unit.id')
          )
        )
      )
      .orderBy('observed_at', 'desc')
      .orderBy('id', 'desc')

    if (query.exactUnitIds) builder = builder.where('atomic_unit.id', 'in', [...query.exactUnitIds])
    if (query.exactMailSources)
      builder = builder.where(
        exactMailUnitPredicate(
          sql.ref('atomic_unit.id'),
          query.exactMailSources,
          sql.ref('atomic_unit.tenant_id'),
          sql.ref('atomic_unit.workspace_key')
        )
      )
    if (query.labelKeys?.length) builder = builder.where('label_key', 'in', [...query.labelKeys])
    if (query.after) {
      const cursor = decodeHistoricalCursor(query.after)
      builder = builder.where(({ eb, or, and }) =>
        or([
          eb('observed_at', '<', cursor.observedAt),
          and([eb('observed_at', '=', cursor.observedAt), eb('id', '<', cursor.id)]),
        ])
      )
    }

    const page = await keysetPage({
      query: builder,
      key: [
        { column: 'observed_at', direction: 'desc' },
        { column: 'id', direction: 'desc' },
      ],
      size: query.limit,
    })
    const rows = page.rows
    const batch = await this.readHydrationBatch(
      query.tenantId,
      query.workspaceKey,
      [],
      rows.map((row) => String(row.id)),
      query.userId,
      query.exactUnitIds
    )
    const entries: HistoricalContextPageEntry[] = []
    for (const row of rows) {
      const hydrated = batch.assertion(String(row.id))
      const cursor = encodeHistoricalCursor(requiredDate(row.observed_at), String(row.id))
      const sourceState = query.sourceState ?? 'active'
      if (!hydrated.assertion) {
        entries.push({ cursor, omissionReason: hydrated.omissionReason })
      } else if (sourceState !== 'all' && hydrated.assertion.sourceState !== sourceState) {
        entries.push({ cursor, omissionReason: 'OTHER_SOURCE_STATE' })
      } else {
        entries.push({ cursor, row: { assertion: hydrated.assertion } })
      }
    }
    return {
      entries,
      exhausted: rows.length < query.limit,
      next: rows.length < query.limit ? null : entries[entries.length - 1]!.cursor,
    }
  }

  async listDependentUnitIdsPage(input: {
    tenantId: string
    workspaceKey: string
    source: AtomicObjectRef
    afterUnitId?: string
    limit: number
    after?: string | null
  }): Promise<{ rows: string[]; next: string | null }> {
    return withAtomicTenant(input.tenantId, async () => {
      if (input.limit <= 0) return { rows: [], next: null }
      const derivationQuery = readKnowledge('source').select(this.db)
        .where('tenant_id', '=', input.tenantId)
        .where('workspace_key', '=', input.workspaceKey)
        .where('source_object_ref_id', '=', input.source.objectRefId)
        .select('unit_id')
      const evidenceQuery = readKnowledge('evidence').select(this.db)
        .where('tenant_id', '=', input.tenantId)
        .where('workspace_key', '=', input.workspaceKey)
        .where('evidence_object_ref_id', '=', input.source.objectRefId)
        .select('unit_id')
      let query = this.db
        .selectFrom(derivationQuery.union(evidenceQuery).as('dependencies'))
        .select('unit_id')
      if (input.afterUnitId) query = query.where('unit_id', '>', input.afterUnitId)
      const page = await keysetPage({
        query,
        key: 'unit_id',
        after: input.after,
        size: Math.min(500, input.limit),
      })
      return { rows: page.rows.map((row) => String(row.unit_id)), next: page.next }
    })
  }

  async readSourcePolicy(
    tenantId: string,
    workspaceKey: string,
    source: AtomicUnitSourceAddress
  ): Promise<SourcePolicySnapshot | undefined> {
    return withAtomicTenant(tenantId, () =>
      this.transaction((transaction) => transaction.getSourcePolicy(tenantId, workspaceKey, source))
    )
  }

  /** Read-local batching only: every table and resolver keeps its existing row policy. */
  private async readHydrationBatch(
    tenantId: string,
    workspaceKey: string,
    heads: readonly Record<string, unknown>[],
    historicalIds: readonly string[] = [],
    userId?: string,
    exactUnitIds?: readonly string[]
  ): Promise<HydratedPage> {
    const headIds = heads.flatMap(head => typeof head.id === 'string' ? [head.id] : [])
    const groupIds = [
      ...new Set(
        heads.flatMap((head) =>
          head.exposure_state === 'contested' && typeof head.contradiction_group_id === 'string'
            ? [head.contradiction_group_id]
            : []
        )
      ),
    ]
    const unitIds = [
      ...new Set([
        ...historicalIds,
        ...heads.flatMap((head) =>
          typeof head.current_unit_id === 'string' ? [head.current_unit_id] : []
        ),
      ]),
    ]
    const exactAssessments = [
      ...new Set(
        heads.flatMap((head) =>
          typeof head.current_assessment_id === 'string' ? [head.current_assessment_id] : []
        )
      ),
    ]
    const headRefIds = heads.flatMap((head) => [
      head.subject_object_ref_id,
      head.primary_scope_object_ref_id,
      head.value_object_ref_id,
    ]).filter((id): id is string => typeof id === 'string')
    const bundled = isRegisteredReadSnapshot(this.db)
    const { units, assessments, sources, evidence, trash, resolved, members, transitions } =
      await readContextRows(this.db, tenantId, workspaceKey, unitIds, [...historicalIds], exactAssessments,
        headIds, groupIds, bundled)
    const contested = new Map<string, { unit_id: string }[]>()
    for (const member of members) {
      const key = String(member.contradiction_group_id)
      const group = contested.get(key) ?? []
      group.push({ unit_id: String(member.unit_id) })
      contested.set(key, group)
    }
    for (const group of contested.values()) group.sort((a,b) => a.unit_id.localeCompare(b.unit_id))
    const edges = new Map<string, ContextTransition[]>()
    for (const row of transitions) {
      const edge: ContextTransition = {
        id: String(row.id), unitId: String(row.unit_id), sequence: String(row.unit_sequence),
        nextState: String(row.next_state), transitionType: String(row.transition_type),
        reasonCode: String(row.reason_code), createdAt: requiredDate(row.created_at),
        supersedingUnitId: row.superseding_unit_id == null ? null : String(row.superseding_unit_id),
      }
      for (const id of [edge.unitId, edge.supersedingUnitId]) {
        if (!id) continue
        const list = edges.get(id) ?? []
        list.push(edge)
        edges.set(id, list)
      }
    }
    // Source policy needs the original requests, including IDs withheld by the resolver.
    const refIds = [...new Set([
      ...headRefIds,
      ...units.flatMap((row) => [row.subject_object_ref_id, row.primary_scope_object_ref_id, row.value_object_ref_id]),
      ...sources.map((row) => row.source_object_ref_id),
      ...evidence.map((row) => row.evidence_object_ref_id),
    ].filter((id): id is string => typeof id === 'string'))]
    const refs = new Map(
      resolved.map((row) => [
        String(row.object_ref_id),
        {
          objectRefId: String(row.object_ref_id),
          objectType: String(row.object_type) as ObjectRef['object_type'],
          objectId: String(row.object_id),
        },
      ])
    )
    const readRef: AtomicObjectRefReader = async (requestedTenant, id) => {
      const ref = requestedTenant === tenantId ? refs.get(id) : undefined
      if (!ref) throw new AtomicUnitConflictError('Atomic Unit object reference is unavailable.')
      return ref
    }
    const group = (rows: readonly Record<string, unknown>[]) => {
      const result = new Map<string, Record<string, unknown>[]>()
      for (const row of rows) {
        const key = String(row.unit_id),
          entries = result.get(key) ?? []
        entries.push(row)
        result.set(key, entries)
      }
      return result
    }
    const rawUnits = new Map(units.map((row) => [String(row.id), row]))
    const decoded = new Map<string, Promise<AtomicUnitRecord | undefined>>()
    const wakeEvidence = new Map<string, WakeEvidence>()
    const lineage: ContextHydrationBatch = {
      wakeEvidence,
      getUnit: (id) => {
        let pending = decoded.get(id)
        if (!pending) {
          const row = rawUnits.get(id)
          pending = row
            ? decodeUnit(this.db, row, this.payloadCodec, readRef).then(unit => {
                if (bundled) bindContextTransitions(unit, edges.get(id) ?? [])
                return unit
              })
            : Promise.resolve(undefined)
          decoded.set(id, pending)
        }
        return pending
      },
      assessments: new Map(assessments.map((row) => [String(row.id), row])),
      latestAssessments: new Map(
        assessments
          .filter((row) => row.__sara_latest === true)
          .map((row) => [String(row.unit_id), row])
      ),
      sources: group(sources),
      evidence: group(evidence),
      trashed: new Set(trash.map((row) => String(row.unit_id))),
      contested,
      readRef,
      userId,
    }
    // Authorize every distinct version against this page's source reader before
    // projecting any entries. A historical/latest assessment and a fenced one
    // are separate requests even when their unit ids coincide.
    const targets = new Map<string, { unitId: string; assessmentId?: string }>()
    const add = (unitId: string, assessmentId?: string) =>
      targets.set(`${unitId}:${assessmentId ?? ''}`, { unitId, assessmentId })
    for (const id of historicalIds) add(id)
    for (const member of members) add(String(member.unit_id))
    for (const head of heads) {
      if (head.exposure_state === 'active' && head.current_unit_id && head.current_assessment_id)
        add(String(head.current_unit_id), String(head.current_assessment_id))
    }
    const wakeMessageIds = new Set<string>()
    // Finish selecting carriers before the first policy read starts the shared disclosure query.
    if (exactUnitIds?.length && userId) {
      const exact = new Set(exactUnitIds)
      for (const { unitId, assessmentId } of targets.values()) {
        if (!exact.has(unitId) || rawUnits.get(unitId)?.label_key !== 'chat.source_fact' ||
            lineage.trashed.has(unitId) || !lineage.sources.has(unitId) || wakeEvidence.has(unitId)) continue
        const assessment = assessmentId ? lineage.assessments.get(assessmentId) : lineage.latestAssessments.get(unitId)
        if (assessment?.unit_id !== unitId) continue
        const unit = await lineage.getUnit(unitId)
        if (!unit || unit.tenantId !== tenantId || unit.workspaceKey !== workspaceKey) continue
        const items = await this.decodeContextEvidence(lineage.evidence.get(unitId) ?? [], unit, readRef)
        const quotes = storedWakeQuotes(items)
        wakeEvidence.set(unitId, { evidence: items, quotes })
        for (const item of items) {
          if (quotes.has(item.object.objectRefId)) wakeMessageIds.add(item.object.objectId)
        }
      }
    }
    const derivedWithheldNoteIds = await readDerivedNoteExclusions(this.db, {
      tenantId, candidates: rawUnits.values(),
    })
    const batch: ContextHydrationBatch = {
      ...lineage,
      derivedWithheldNoteIds,
      readSourcePolicy: this.runtimeReaders.beginSourcePolicyBatch?.({
        db: this.db,
        tenantId,
        workspaceKey,
        objectRefIds: refIds,
        wakeMessageIds: [...wakeMessageIds],
        programLineage: [...sources, ...evidence].flatMap(row => {
          const program = row.policy_snapshot_json && decodeJsonColumn<Record<string, unknown>>(row, 'policy_snapshot_json').chat_program
          return program ? [program] : []
        }),
        userId,
      }),
    }

    const policyCache = new Map<string, Promise<SourcePolicySnapshot | undefined>>()
    const assertions = new Map(await mapWithConcurrency([...targets], MAX_CONTEXT_HYDRATION_CONCURRENCY,
      async ([key, target]) => [key, await this.hydrateReadableAssertion({
        ...target, tenantId, workspaceKey, batch, policyCache,
      })] as const))
    return { readRef, contested, assertion: (unitId, assessmentId) =>
      assertions.get(`${unitId}:${assessmentId ?? ''}`)! }
  }

  private async hydrateContextPageEntry(
    row: Record<string, unknown>,
    batch: HydratedPage,
    sourceState: AtomicContextSourceState
  ): Promise<CurrentContextPageEntry> {
    const head = await decodeHead(this.db, row, batch.readRef)
    const cursor = head.key.headKeyHash

    if (head.exposureState === 'active') {
      if (!head.currentUnitId || !head.currentAssessmentId) {
        return { cursor, omissionReason: 'INCOMPLETE_HEAD' }
      }
      const assertion = batch.assertion(head.currentUnitId, head.currentAssessmentId)
      if (!assertion.assertion) {
        return { cursor, omissionReason: assertion.omissionReason }
      }
      if (sourceState !== 'all' && assertion.assertion.sourceState !== sourceState) {
        return { cursor, omissionReason: 'OTHER_SOURCE_STATE' }
      }
      return {
        cursor,
        row: {
          head,
          sourceState: assertion.assertion.sourceState,
          sourcesAvailable: assertion.assertion.sourcesAvailable,
          sourcesTotal: assertion.assertion.sourcesTotal,
          unit: assertion.assertion.unit,
          assessment: assertion.assertion.assessment,
          authorizationSnapshotHash: assertion.assertion.authorizationSnapshotHash,
          sources: assertion.assertion.sources,
          evidence: assertion.assertion.evidence,
          contestedUnits: [],
          lineagePolicyState: 'current',
        },
      }
    }

    if (head.exposureState !== 'contested' || !head.contradictionGroupId) {
      return { cursor, omissionReason: 'INVALID_CONTRADICTION' }
    }

    const contested = this.hydrateContestedAssertions(head, head.contradictionGroupId, batch)
    if (contested.assertions.length < 2) {
      return {
        cursor,
        omissionReason:
          contested.policyFiltered > 0 ? 'SOURCE_POLICY_FILTERED' : 'INVALID_CONTRADICTION',
      }
    }
    const matching = sourceState === 'all' ? contested.assertions
      : contested.assertions.filter(assertion => assertion.sourceState === sourceState)
    if (!matching.length) return { cursor, omissionReason: 'OTHER_SOURCE_STATE' }
    const selected = sourceState === 'all' ? matching : matching.slice(0, MAX_CONTESTED_ASSERTIONS)
    return {
      cursor,
      row: {
        head,
        sources: [],
        evidence: [],
        contestedAssertions: selected,
        contestedUnits: selected.map((assertion) => assertion.unit),
        contestedOmittedCount: contested.omittedCount + matching.length - selected.length,
        inactiveAssertionCount: sourceState === 'active' ? contested.assertions.length - matching.length : 0,
        activeAssertionCount: sourceState === 'inactive' ? contested.assertions.length - matching.length : 0,
        lineagePolicyState: 'current',
      },
    }
  }

  private decodeContextEvidence(
    rows: readonly Record<string, unknown>[], unit: AtomicUnitRecord, readRef: AtomicObjectRefReader
  ) {
    return Promise.all(rows.map(row => decodeEvidence(
      this.db, row, this.payloadCodec, 'unit_evidence', String(unit.schemaVersion), readRef
    )))
  }

  private async hydrateReadableAssertion(input: {
    tenantId: string
    workspaceKey: string
    unitId: string
    assessmentId?: string
    policyCache: Map<string, Promise<SourcePolicySnapshot | undefined>>
    batch: ContextHydrationBatch
  }): Promise<PageAssertion> {
    if (input.batch.trashed.has(input.unitId)) return { omissionReason: 'INCOMPLETE_HEAD' }
    const unit = await input.batch.getUnit(input.unitId)
    if (!unit || unit.tenantId !== input.tenantId || unit.workspaceKey !== input.workspaceKey) {
      return { omissionReason: 'INCOMPLETE_HEAD' }
    }
    if (input.batch.derivedWithheldNoteIds?.has(unit.id)) return { omissionReason: 'SOURCE_POLICY_FILTERED' }
    const assessmentRow = input.assessmentId
      ? input.batch.assessments.get(input.assessmentId)
      : input.batch.latestAssessments.get(unit.id)
    if (!assessmentRow || String(assessmentRow.unit_id) !== unit.id)
      return { omissionReason: 'INCOMPLETE_HEAD' }

    const sourceRows = input.batch.sources.get(unit.id) ?? []
    const evidenceRows = input.batch.evidence.get(unit.id) ?? []
    if (sourceRows.length === 0) return { omissionReason: 'MISSING_LINEAGE' }
    const wake = input.batch.wakeEvidence.get(unit.id)
    const [sources, evidence] = await Promise.all([
      Promise.all(sourceRows.map((source) => decodeSource(this.db, source, input.batch.readRef))),
      wake?.evidence ?? this.decodeContextEvidence(evidenceRows, unit, input.batch.readRef),
    ])
    const lineage = [...sources, ...evidence]
    // Sharing source rows across notebook pages must never share an admission
    // decision between notes, even when both refer to the same wake.
    const policyInput = unit.labelKey === 'sara.chat_note'
      ? { ...input, policyCache: new Map<string, Promise<SourcePolicySnapshot | undefined>>() }
      : input
    const policyStates = await mapWithConcurrency(
      lineage,
      MAX_CONTEXT_HYDRATION_CONCURRENCY,
      async (source) => ({
        source,
        policy: await this.readCachedSourcePolicy(policyInput, source, wake?.quotes.get(source.object.objectRefId)),
      })
    )
    const states = new Map<string, AtomicSourceReadState>()
    const classified = policyStates.map(({ source, policy }) => {
      const state = sourceReadState(source, policy)
      const id = source.object.objectRefId
      const previous = states.get(id)
      states.set(id, previous && previous !== state ? 'blocked' : state)
      return { ...source, sourceState: state === 'no_longer_available' ? state : 'available' as const,
        ...(state === 'no_longer_available' ? {
          sourceOrigin: {
            occurredAt: source.object.objectType.startsWith('chat_') ? source.observedAt : policy?.sourceOrigin?.occurredAt ?? null,
            sender: policy?.sourceOrigin?.sender ?? null,
            provider: policy?.sourceOrigin?.provider ?? null,
          },
          nativeSourceMissing: policy?.nativeSourceMissing,
        } : {}) }
    })
    const summary = atomicUnitSourceState(states)
    if (summary.sourceState === 'withheld') return { omissionReason: 'SOURCE_POLICY_FILTERED' }
    return {
      assertion: {
        sourceState: summary.sourceState,
        sourcesAvailable: summary.sourcesAvailable,
        sourcesTotal: summary.sourcesTotal,
        authorizationSnapshotHash: stableHash('atomic-unit-authorized-lineage-v1', {
          tenantId: input.tenantId,
          workspaceKey: input.workspaceKey,
          sources: policyStates.map(({ source, policy }) => ({
            address: source.addressHash,
            policy,
          })),
        }),
        unit,
        assessment: decodeAssessment(assessmentRow),
        sources: classified.slice(0, sources.length),
        evidence: (classified.slice(sources.length) as AtomicUnitEvidenceAddress[]).map(item =>
          item.sourceState === 'no_longer_available' ? { ...item, quote: undefined, locator: null } : item),
      },
      omissionReason: 'INCOMPLETE_HEAD',
    }
  }

  private hydrateContestedAssertions(
    head: AtomicUnitHeadRecord,
    contradictionGroupId: string,
    batch: HydratedPage
  ) {
    const members = batch.contested.get(contradictionGroupId) ?? []
    const totalCount = members.length
    const assertions: AtomicUnitHydratedAssertion[] = []
    let policyFiltered = 0

    for (const item of members) {
      const hydrated = batch.assertion(item.unit_id)
      if (!hydrated.assertion) {
        if (hydrated.omissionReason === 'SOURCE_POLICY_FILTERED') policyFiltered += 1
        continue
      }
      const { unit } = hydrated.assertion
      if (
        unit.subject.objectRefId !== head.key.subject.objectRefId ||
        unit.primaryScope.objectRefId !== head.key.primaryScope.objectRefId ||
        unit.labelKey !== head.key.labelKey ||
        unit.labelSchemaVersion !== head.key.labelMajorVersion
      ) {
        continue
      }
      assertions.push(hydrated.assertion)
    }

    return {
      assertions,
      omittedCount: Math.max(0, totalCount - assertions.length),
      policyFiltered,
    }
  }

  private readCachedSourcePolicy(
    input: {
      unitId: string
      tenantId: string
      workspaceKey: string
      policyCache: Map<string, Promise<SourcePolicySnapshot | undefined>>
      batch: ContextHydrationBatch
    },
    source: AtomicUnitSourceAddress,
    wakeQuotes?: readonly string[]
  ): Promise<SourcePolicySnapshot | undefined> {
    const cacheKey = canonicalJson([
      wakeQuotes ? input.unitId : '',
      source.object.objectRefId,
      source.sourceVersion,
      source.sourceHash,
      source.policyVersion,
      source.policySnapshot,
    ])
    const cached = input.policyCache.get(cacheKey)
    if (cached) return cached
    const pending = input.batch.readSourcePolicy
      ? input.batch.readSourcePolicy(source, wakeQuotes)
      : this.runtimeReaders.readSourcePolicy({
          db: this.db,
          tenantId: input.tenantId,
          workspaceKey: input.workspaceKey,
          source,
          userId: input.batch.userId,
        })
    input.policyCache.set(cacheKey, pending)
    return pending
  }
}

function storedWakeQuotes(evidence: readonly AtomicUnitEvidenceAddress[]) {
  const quotes = new Map<string, string[]>()
  const ineligible = new Set<string>()
  for (const item of evidence) {
    if (item.object.objectType !== 'chat_message') continue
    const id = item.object.objectRefId
    if (ineligible.has(id)) continue
    const provenance = item.policySnapshot.provenance
    if (!provenance || typeof provenance !== 'object' || !('origin' in provenance) ||
        provenance.origin !== 'proactive_wake' || item.locatorType !== 'text_span' || !item.quote?.trim()) {
      ineligible.add(id)
      quotes.delete(id)
      continue
    }
    const spans = quotes.get(id) ?? []
    spans.push(item.quote)
    quotes.set(id, spans)
  }
  return quotes
}

async function mapWithConcurrency<Input, Output>(
  input: readonly Input[],
  concurrency: number,
  mapper: (value: Input, index: number) => Promise<Output>
): Promise<Output[]> {
  const output = new Array<Output>(input.length)
  let nextIndex = 0
  const workers = Array.from(
    { length: Math.min(Math.max(concurrency, 1), input.length) },
    async () => {
      while (nextIndex < input.length) {
        const index = nextIndex
        nextIndex += 1
        output[index] = await mapper(input[index], index)
      }
    }
  )
  await Promise.all(workers)
  return output
}

class KyselyAtomicUnitTransaction implements AtomicUnitTransaction {
  constructor(
    private readonly db: AtomicKysely,
    private readonly runtimeReaders: KyselyAtomicUnitRuntimeReaders,
    private readonly payloadCodec: AtomicUnitPayloadRowCodec
  ) {}

  async lockAndReadMaterializationAllowed(
    key: Readonly<AtomicUnitRolloutKey>
  ): Promise<Readonly<AtomicUnitEffectiveRollout>> {
    assertAtomicTenant(key.tenant_id)
    const { lockAndReadEmailAtomicUnitMaterializationRollout } =
      await import('../../services/prepared-work/EmailAtomicUnitMaterializationRolloutFence')
    type RolloutTransaction = Parameters<typeof lockAndReadEmailAtomicUnitMaterializationRollout>[0]
    return lockAndReadEmailAtomicUnitMaterializationRollout(
      this.db as unknown as RolloutTransaction,
      key
    )
  }

  async getCandidate(candidateId: string): Promise<AtomicUnitCandidateRecord | undefined> {
    const row = await this.db
      .selectFrom('atomic_unit_candidate')
      .where('tenant_id', '=', currentAtomicTenantId())
      // Every unique index leads with (tenant_id, workspace_key). Without the key one ID reads the whole tenant.
      .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
      .select(ATOMIC_UNIT_COLUMNS.atomic_unit_candidate.detail)
      .where('id', '=', candidateId)
      .modifyFront(sql`/* named_plan:atomic_candidate_id_v1 */`)
      .executeTakeFirst()
    return row ? this.hydrateCandidate(row) : undefined
  }

  async getCandidateByProducerKey(
    tenantId: string,
    workspaceKey: string,
    producerIdempotencyKey: string
  ) {
    assertAtomicTenant(tenantId)
    const row = await this.db
      .selectFrom('atomic_unit_candidate')
      .select(ATOMIC_UNIT_COLUMNS.atomic_unit_candidate.detail)
      .where('tenant_id', '=', tenantId)
      .where('workspace_key', '=', workspaceKey)
      .where('producer_idempotency_key', '=', hashBytes(producerIdempotencyKey))
      .modifyFront(sql`/* named_plan:atomic_candidate_producer_v1 */`)
      .executeTakeFirst()
    return row ? this.hydrateCandidate(row) : undefined
  }

  async insertCandidate(candidate: AtomicUnitCandidateRecord): Promise<'inserted' | 'exists'> {
    assertAtomicTenant(candidate.tenantId)
    const encoded = encodeCandidate(candidate, this.payloadCodec)
    const inserted = await this.db
      .insertInto('atomic_unit_candidate')
      .values(encoded)
      .onConflict((conflict) => conflict.doNothing())
      .executeTakeFirst()
    if (Number(inserted.numInsertedOrUpdatedRows ?? 0) === 0) return 'exists'
    if (candidate.sources.length) {
      await this.db
        .insertInto('atomic_unit_candidate_source')
        .values(candidate.sources.map((source) => encodeCandidateSource(candidate, source)))
        .execute()
    }
    if (candidate.evidence.length) {
      await this.db
        .insertInto('atomic_unit_candidate_evidence')
        .values(
          candidate.evidence.map((evidence) =>
            encodeCandidateEvidence(candidate, evidence, randomUUID(), this.payloadCodec)
          )
        )
        .execute()
    }
    await sql`select public.atomic_unit_seal_candidate_v1(
      ${candidate.tenantId}::uuid,
      ${candidate.workspaceKey}::uuid,
      ${candidate.id}::uuid,
      ${candidate.createdAt}::timestamptz
    )`.execute(this.db)
    return 'inserted'
  }

  async compareAndSetCandidateStatus(input: {
    candidateId: string
    expectedStatus: 'pending' | 'needs_review'
    expectedVersion: number
    nextStatus: CandidateStatus
    operationId: string
    reasonCode: string
    decidedAt: Date
  }): Promise<boolean> {
    const row = await this.db
      .updateTable('atomic_unit_candidate')
      .where('tenant_id', '=', currentAtomicTenantId())
      .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
      .set({
        status: input.nextStatus,
        status_version: input.expectedVersion + 1,
        decision_operation_id: input.nextStatus === 'needs_review' ? null : input.operationId,
        decision_reason: input.nextStatus === 'needs_review' ? null : input.reasonCode,
        decided_at: input.nextStatus === 'needs_review' ? null : input.decidedAt,
      })
      .where('id', '=', input.candidateId)
      .where('status', '=', input.expectedStatus)
      .where('status_version', '=', input.expectedVersion)
      .returning('id')
      .modifyEnd(sql`/* named_plan:atomic_update_candidate_v1 */`)
      .executeTakeFirst()
    return Boolean(row)
  }

  async getMaterialization(
    operationId: string
  ): Promise<AtomicUnitMaterializationResult | undefined> {
    const row = await readKnowledge('operation').select(this.db)
      .where('tenant_id', '=', currentAtomicTenantId())
      .select(ATOMIC_UNIT_COLUMNS.atomic_unit_materialization_operation.detail)
      .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
      .where('operation_id', '=', operationId)
      .modifyFront(sql`/* named_plan:atomic_materialization_v1 */`)
      .executeTakeFirst()
    if (!row) return undefined

    const candidateRow = await this.db
      .selectFrom('atomic_unit_candidate')
      .select(ATOMIC_UNIT_COLUMNS.atomic_unit_candidate.detail)
      .where('tenant_id', '=', String(row.tenant_id))
      .where('workspace_key', '=', String(row.workspace_key))
      .where('id', '=', String(row.candidate_id))
      .where('created_at', '=', requiredDate(row.candidate_created_at))
      .executeTakeFirst()
    if (!candidateRow) {
      throw new AtomicUnitConflictError('Materialization references an unavailable candidate.')
    }
    const candidate = await this.hydrateCandidate(candidateRow)

    const headRow = await readKnowledge('head').select(this.db)
      .select(ATOMIC_UNIT_COLUMNS.atomic_unit_head.detail)
      .where('tenant_id', '=', candidate.tenantId)
      .where('workspace_key', '=', candidate.workspaceKey)
      .where('head_key_hash', '=', row.target_head_key as Buffer)
      .where('winning_operation_id', '=', operationId)
      .executeTakeFirst()
    const head = headRow ? await decodeHead(this.db, headRow) : undefined
    const outboxPage = await keysetPage({
      query: this.db
        .selectFrom('atomic_unit_outbox')
        .where('tenant_id', '=', candidate.tenantId)
        .where('workspace_key', '=', candidate.workspaceKey)
        .where('operation_id', '=', operationId)
        .select(ATOMIC_UNIT_COLUMNS.atomic_unit_outbox.list),
      key: 'id',
      size: 2,
    })
    const outboxRows = outboxPage.rows
    const outboxRow = outboxRows[0]
    if (outboxRows.length !== 1 || !outboxRow) {
      throw new AtomicUnitConflictError(
        'Materialization must have exactly one atomic outbox event.'
      )
    }

    return {
      operationId,
      tenantId: candidate.tenantId,
      workspaceKey: candidate.workspaceKey,
      candidateId: candidate.id,
      candidateCreatedAt: requiredDate(row.candidate_created_at),
      reconciliationPolicyVersion: String(row.reconciliation_policy_version),
      targetHeadKeyHash: hashHex(row.target_head_key),
      outcome: String(row.outcome) as AtomicUnitMaterializationResult['outcome'],
      outcomeHash: hashHex(row.outcome_hash),
      disposition: candidate.status,
      reasonCode: String(row.reason_code),
      unitId: optionalString(row.unit_id),
      assessmentId: optionalString(row.assessment_id),
      head,
      duplicateMerged: row.outcome === 'duplicate_merged',
      outbox: decodeOutbox(outboxRow),
      createdAt: requiredDate(row.created_at),
    }
  }

  async recordMaterialization(
    result: AtomicUnitMaterializationResult
  ): Promise<'inserted' | 'exists'> {
    assertAtomicTenant(result.tenantId)
    const materialization = encodeMaterialization(result)
    const inserted = await this.db
      .insertInto('atomic_unit_materialization_operation')
      .values(materialization)
      .onConflict((conflict) => conflict.doNothing())
      .returning('id')
      .executeTakeFirst()

    if (!inserted) {
      const existing = await this.getMaterialization(result.operationId)
      if (!existing || !sameMaterializationOutcome(existing, result)) {
        throw new AtomicUnitConflictError(
          'Materialization operation collided with an unequal durable outcome.'
        )
      }
      return 'exists'
    }

    const outboxValue = encodeOutbox(result)
    const outboxInserted = await this.db
      .insertInto('atomic_unit_outbox')
      .values(outboxValue)
      .onConflict((conflict) => conflict.doNothing())
      .returning('id')
      .executeTakeFirst()
    if (!outboxInserted) {
      const existingOutbox = await this.db
        .selectFrom('atomic_unit_outbox')
        .select(ATOMIC_UNIT_COLUMNS.atomic_unit_outbox.detail)
        .where('tenant_id', '=', result.tenantId)
        .where('workspace_key', '=', result.workspaceKey)
        .where('operation_id', '=', result.operationId)
        .where('event_type', '=', result.outbox.eventType)
        .executeTakeFirst()
      if (!existingOutbox || !storageRowMatches(existingOutbox, outboxValue)) {
        throw new AtomicUnitConflictError('Materialization outbox collided with an unequal event.')
      }
    }
    return 'inserted'
  }

  async getUnit(unitId: string): Promise<AtomicUnitRecord | undefined> {
    const row = await readKnowledge('unit').select(this.db)
      .where('tenant_id', '=', currentAtomicTenantId())
      .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
      .select(ATOMIC_UNIT_COLUMNS.atomic_unit.read)
      .where('id', '=', unitId)
      .executeTakeFirst()
    return row ? decodeUnit(this.db, row, this.payloadCodec) : undefined
  }

  async findEligibleUnitByFingerprint(input: {
    tenantId: string
    workspaceKey: string
    semanticFingerprint: string
    incomingSourceRefIds?: readonly string[]
  }): Promise<AtomicUnitRecord | undefined> {
    assertAtomicTenant(input.tenantId)
    const query = readKnowledge('unit').select(this.db)
      .select(ATOMIC_UNIT_COLUMNS.atomic_unit.list)
      .where('tenant_id', '=', input.tenantId)
      .where('workspace_key', '=', input.workspaceKey)
      .where('semantic_fingerprint', '=', hashBytes(input.semanticFingerprint))
      .where(sql<boolean>`NOT EXISTS (
        SELECT 1 ${readKnowledge('trash').from} trash
        WHERE trash.tenant_id = atomic_unit.tenant_id
          AND trash.workspace_key = atomic_unit.workspace_key
          AND trash.unit_id = atomic_unit.id AND trash.deleted_at IS NOT NULL
      )`)
    const readIncomingOwners = async () => input.incomingSourceRefIds?.length
      ? this.db.selectFrom('object_ref').select(['owner_user_id', 'source_account_id'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', 'in', [...new Set(input.incomingSourceRefIds)])
        .where('deleted_at', 'is', null)
        .where('no_ai_usage', '=', false)
        .execute() : []
    let incomingOwners: ReturnType<typeof readIncomingOwners> | undefined
    const getIncomingOwners = () => incomingOwners ??= readIncomingOwners()
    let after: string | null = null
    do {
      const page = await keysetPage({
        query,
        key: [
          { column: 'created_at', direction: 'desc' },
          { column: 'id', direction: 'desc' },
        ],
        after,
      })
      const unitIds = page.rows.map((row) => String(row.id))
      // One lateral read per page instead of one transition query per row.
      const latestTransitionByUnit = new Map(
        (unitIds.length
          ? (
              await sql<{
                unit_id: string
                next_state: string
                transition_type: string
              }>`
                SELECT ids.id AS unit_id, latest.next_state, latest.transition_type
                FROM unnest(ARRAY[${sql.join(unitIds.map((id) => sql`${id}::uuid`))}]::uuid[]) AS ids(id)
                INNER JOIN LATERAL (
                  SELECT t.next_state, t.transition_type
                  ${readKnowledge('transition').from} t
                  WHERE t.tenant_id = ${input.tenantId}::uuid
                    AND t.workspace_key = ${input.workspaceKey}::uuid
                    AND t.unit_id = ids.id
                  ORDER BY t.unit_sequence DESC
                  LIMIT 1
                ) latest ON true
              `.execute(this.db)
            ).rows
          : []
        ).map((transition) => [String(transition.unit_id), transition] as const)
      )
      for (const row of page.rows) {
        const unit = await decodeUnit(this.db, row, this.payloadCodec)
        const latestTransition = latestTransitionByUnit.get(unit.id)
        if (
          !latestTransition ||
          latestTransition.transition_type === 'user_retract' ||
          ['superseded', 'invalidated', 'expired', 'archived'].includes(
            String(latestTransition.next_state)
          )
        ) {
          continue
        }
        if (await this.unitLineagePolicyIsCurrent(unit, getIncomingOwners)) return unit
      }
      after = page.next
    } while (after)
    return undefined
  }

  async insertUnit(unit: AtomicUnitRecord): Promise<'inserted' | 'exists'> {
    assertAtomicTenant(unit.tenantId)
    const result = await this.db
      .insertInto('atomic_unit')
      .values(encodeUnit(unit, this.payloadCodec))
      .onConflict((conflict) => conflict.doNothing())
      .modifyEnd(sql`/* named_plan:atomic_insert_unit_v1 */`)
      .executeTakeFirst()
    if (Number(result.numInsertedOrUpdatedRows ?? 0) > 0) return 'inserted'
    const existing = await this.getUnit(unit.id)
    if (!existing || !sameImmutablePayload(existing, normalizedStoredUnit(unit))) {
      throw new AtomicUnitConflictError(
        'Atomic Unit immutable assertion operation collided with unequal payload.'
      )
    }
    return 'exists'
  }

  async appendDerivation(input: {
    tenantId: string
    workspaceKey: string
    unitId: string
    source: AtomicUnitSourceAddress
    operationId: string
    createdAt: Date
  }): Promise<'inserted' | 'exists'> {
    assertAtomicTenant(input.tenantId)
    return this.insertHistory('atomic_unit_derivation_source', {
      id: stableOperationId('atomic-unit-derivation', [input.unitId, input.source.addressHash]),
      tenant_id: input.tenantId,
      workspace_key: input.workspaceKey,
      unit_id: input.unitId,
      ...encodeStoredDerivation(input.source),
      schema_version: 1,
      origin_operation_id: input.operationId,
      created_at: input.createdAt,
    })
  }

  async appendEvidence(input: {
    tenantId: string
    workspaceKey: string
    unitId: string
    evidence: AtomicUnitEvidenceAddress
    operationId: string
    createdAt: Date
  }): Promise<'inserted' | 'exists'> {
    assertAtomicTenant(input.tenantId)
    const id = stableOperationId('atomic-unit-evidence', [
      input.unitId,
      input.evidence.addressHash,
      input.evidence.role,
      input.evidence.sourceVersion,
      input.evidence.sourceHash,
    ])
    const unit = await this.getUnit(input.unitId)
    if (!unit || unit.tenantId !== input.tenantId || unit.workspaceKey !== input.workspaceKey) {
      throw new AtomicUnitConflictError('Atomic Unit evidence parent is unavailable.')
    }
    const value = {
      id,
      tenant_id: input.tenantId,
      workspace_key: input.workspaceKey,
      unit_id: input.unitId,
      ...encodeStoredEvidence(
        input.evidence,
        {
          tenantId: input.tenantId,
          workspaceKey: input.workspaceKey,
          recordId: id,
          schemaVersion: String(unit.schemaVersion),
        },
        this.payloadCodec
      ),
      schema_version: 1,
      origin_operation_id: input.operationId,
      created_at: input.createdAt,
    }
    const inserted = await this.db
      .insertInto('atomic_unit_evidence')
      .values(value)
      .onConflict((conflict) => conflict.doNothing())
      .returning('id')
      .modifyEnd(sql`/* named_plan:atomic_insert_history_v1 */`)
      .executeTakeFirst()
    if (inserted) return 'inserted'

    const row = await readKnowledge('evidence').select(this.db)
      .where('tenant_id', '=', currentAtomicTenantId())
      .where('workspace_key', '=', input.workspaceKey)
      .where('unit_id', '=', input.unitId)
      .select(ATOMIC_UNIT_COLUMNS.atomic_unit_evidence.detail)
      .where('id', '=', id)
      .executeTakeFirst()
    const existing = row
      ? await decodeEvidence(
          this.db,
          row,
          this.payloadCodec,
          'unit_evidence',
          String(unit.schemaVersion)
        )
      : undefined
    if (
      !row ||
      row.schema_version !== value.schema_version ||
      !existing ||
      !sameImmutablePayload(
        normalizedStoredEvidence(existing),
        normalizedStoredEvidence(input.evidence)
      ) ||
      (row.origin_operation_id === input.operationId &&
        requiredDate(row.created_at).getTime() !== input.createdAt.getTime())
    ) {
      throw new AtomicUnitConflictError(
        'Atomic Unit immutable evidence operation collided with unequal payload.'
      )
    }
    return 'exists'
  }

  appendAssessment(assessment: AtomicUnitAssessmentRecord): Promise<'inserted' | 'exists'> {
    assertAtomicTenant(assessment.tenantId)
    return this.insertHistory('atomic_unit_assessment', encodeAssessment(assessment))
  }

  async getAssessmentByOperation(
    operationId: string
  ): Promise<AtomicUnitAssessmentRecord | undefined> {
    const row = await readKnowledge('assessment').select(this.db)
      .where('tenant_id', '=', currentAtomicTenantId())
      .select(ATOMIC_UNIT_COLUMNS.atomic_unit_assessment.detail)
      .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
      .where('assessment_operation_id', '=', operationId)
      .modifyFront(sql`/* named_plan:atomic_assessment_operation_v1 */`)
      .executeTakeFirst()
    return row ? decodeAssessment(row) : undefined
  }

  appendTransition(transition: AtomicUnitTransitionRecord): Promise<'inserted' | 'exists'> {
    assertAtomicTenant(transition.tenantId)
    return this.insertHistory('atomic_unit_transition', encodeTransition(transition))
  }

  async nextTransitionSequence(unitId: string): Promise<number> {
    const result = await sql<{ sequence: string }>`
      select public.atomic_unit_next_transition_sequence_v1(
        ${currentAtomicTenantId()}::uuid, ${unitId}::uuid
      ) as sequence
    `.execute(this.db)
    return Number(result.rows[0]!.sequence)
  }

  async getHead(key: AtomicUnitHeadKey): Promise<AtomicUnitHeadRecord | undefined> {
    assertAtomicTenant(key.tenantId)
    const row = await readKnowledge('head').select(this.db)
      .select(ATOMIC_UNIT_COLUMNS.atomic_unit_head.detail)
      .where('tenant_id', '=', key.tenantId)
      .where('workspace_key', '=', key.workspaceKey)
      .where('head_key_hash', '=', hashBytes(key.headKeyHash))
      .modifyFront(sql`/* named_plan:atomic_head_key_v1 */`)
      .executeTakeFirst()
    return row ? decodeHead(this.db, row) : undefined
  }

  async compareAndSetHead(input: {
    key: AtomicUnitHeadKey
    expectedVersion: number
    next: Omit<AtomicUnitHeadRecord, 'key' | 'headVersion'>
  }): Promise<AtomicUnitHeadRecord | undefined> {
    assertAtomicTenant(input.key.tenantId)
    if (input.expectedVersion === 0) {
      const inserted = await this.db
        .insertInto('atomic_unit_head')
        .values(encodeHead({ key: input.key, headVersion: 1, ...input.next }))
        .onConflict((conflict) => conflict.doNothing())
        .returning(ATOMIC_UNIT_COLUMNS.atomic_unit_head.detail)
        .executeTakeFirst()
      return inserted ? decodeHead(this.db, inserted) : undefined
    }
    const updated = await this.db
      .updateTable('atomic_unit_head')
      .set(encodeHeadMutation(input.next, input.expectedVersion + 1))
      .where('tenant_id', '=', input.key.tenantId)
      .where('workspace_key', '=', input.key.workspaceKey)
      .where('head_key_hash', '=', hashBytes(input.key.headKeyHash))
      .where('head_version', '=', input.expectedVersion)
      .returning(ATOMIC_UNIT_COLUMNS.atomic_unit_head.detail)
      .modifyEnd(sql`/* named_plan:atomic_update_head_v1 */`)
      .executeTakeFirst()
    return updated ? decodeHead(this.db, updated) : undefined
  }

  async listHeadsForUnit(unitId: string): Promise<readonly AtomicUnitHeadRecord[]> {
    const query = readKnowledge('head').select(this.db)
      .where('tenant_id', '=', currentAtomicTenantId())
      .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
      .where('current_unit_id', '=', unitId)
      .select(ATOMIC_UNIT_COLUMNS.atomic_unit_head.list)
    const rows: AtomicUnitHeadRecord[] = []
    let after: string | null = null
    do {
      const page = await keysetPage({ query, key: ['head_key_hash', 'id'], after })
      rows.push(...(await Promise.all(page.rows.map((row) => decodeHead(this.db, row)))))
      after = page.next
    } while (after)
    return rows
  }

  async listUnitLineage(unitId: string): Promise<readonly AtomicUnitLineageEntry[]> {
    const [sourcePage, evidencePage] = await Promise.all([
      keysetPage({
        query: readKnowledge('source').select(this.db)
          .where('tenant_id', '=', currentAtomicTenantId())
          .select([
            'source_object_ref_id',
            'canonical_address_hash',
            'consumption_role',
            'source_version',
            'source_hash',
          ])
          .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
          .where('unit_id', '=', unitId),
        key: 'canonical_address_hash',
        size: MAX_ASSERTION_LINEAGE_REFS + 1,
      }),
      // `atomic_unit_evidence` names this column `evidence_role`; only
      // `atomic_unit_derivation_source` calls it `consumption_role`. `AtomicUnitDatabase` types
      // every table as `Record<string, unknown>`, so no typecheck can catch the difference.
      keysetPage({
        query: readKnowledge('evidence').select(this.db)
          .where('tenant_id', '=', currentAtomicTenantId())
          .select([
            'evidence_object_ref_id',
            'canonical_address_hash',
            'evidence_role',
            'source_version',
            'source_hash',
          ])
          .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
          .where('unit_id', '=', unitId),
        key: 'canonical_address_hash',
        size: MAX_ASSERTION_LINEAGE_REFS + 1,
      }),
    ])
    const sourceRows = sourcePage.rows
    const evidenceRows = evidencePage.rows
    // A lineage larger than the read path will hydrate cannot be reassessed truthfully either.
    // Failing is the honest outcome; a truncated lineage would understate support.
    if (
      sourceRows.length > MAX_ASSERTION_LINEAGE_REFS ||
      evidenceRows.length > MAX_ASSERTION_LINEAGE_REFS
    ) {
      throw new AtomicUnitConflictError('Unit lineage exceeds the reassessment bound.')
    }
    return [
      ...sourceRows.map((row) => ({
        kind: 'derivation' as const,
        objectRefId: String(row.source_object_ref_id),
        addressHash: hashHex(row.canonical_address_hash),
        role: String(row.consumption_role),
        sourceVersion: String(row.source_version),
        sourceHash: hashHex(row.source_hash),
      })),
      ...evidenceRows.map((row) => ({
        kind: 'evidence' as const,
        objectRefId: String(row.evidence_object_ref_id),
        addressHash: hashHex(row.canonical_address_hash),
        role: String(row.evidence_role),
        sourceVersion: String(row.source_version),
        sourceHash: hashHex(row.source_hash),
      })),
    ]
  }

  async getLatestTransition(unitId: string): Promise<AtomicUnitLatestTransition | undefined> {
    const row = await readKnowledge('transition').select(this.db)
      .where('tenant_id', '=', currentAtomicTenantId())
      .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
      .select(['next_state', 'unit_sequence'])
      .where('unit_id', '=', unitId)
      .orderBy('unit_sequence', 'desc')
      .executeTakeFirst()
    return row
      ? { nextState: row.next_state as UnitLifecycleState, sequence: Number(row.unit_sequence) }
      : undefined
  }

  async getLatestAssessment(unitId: string): Promise<AtomicUnitAssessmentRecord | undefined> {
    const row = await readKnowledge('assessment').select(this.db)
      .where('tenant_id', '=', currentAtomicTenantId())
      .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
      .select(ATOMIC_UNIT_COLUMNS.atomic_unit_assessment.detail)
      .where('unit_id', '=', unitId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst()
    return row ? decodeAssessment(row) : undefined
  }

  async getSourcePolicy(
    tenantId: string,
    workspaceKey: string,
    source: AtomicUnitSourceAddress
  ): Promise<SourcePolicySnapshot | undefined> {
    assertAtomicTenant(tenantId)
    return this.runtimeReaders.readSourcePolicy({
      db: this.db,
      tenantId,
      workspaceKey,
      source,
    })
  }

  async getOriginFence(
    candidate: AtomicUnitCandidateRecord
  ): Promise<AtomicUnitOriginFence | undefined> {
    assertAtomicTenant(candidate.tenantId)
    return this.runtimeReaders.readOriginFence({ db: this.db, candidate })
  }

  private async hydrateCandidate(row: Record<string, unknown>): Promise<AtomicUnitCandidateRecord> {
    const id = String(row.id)
    const tenantId = String(row.tenant_id)
    const workspaceKey = String(row.workspace_key)
    const createdAt = requiredDate(row.created_at)
    const [sources, evidence] = await Promise.all([
      readAtomicLineageDetails(this.db, {
        table: 'atomic_unit_candidate_source',
        tenantId: tenantId,
        workspaceKey: workspaceKey,
        candidateId: id,
        candidateCreatedAt: createdAt,
      }),
      readAtomicLineageDetails(this.db, {
        table: 'atomic_unit_candidate_evidence',
        tenantId: tenantId,
        workspaceKey: workspaceKey,
        candidateId: id,
        candidateCreatedAt: createdAt,
      }),
    ])
    return decodeCandidate(
      this.db,
      row,
      await Promise.all(sources.map((source) => decodeSource(this.db, source))),
      await Promise.all(
        evidence.map((item) =>
          decodeEvidence(
            this.db,
            item,
            this.payloadCodec,
            'candidate_evidence',
            String(row.schema_version)
          )
        )
      ),
      this.payloadCodec
    )
  }

  private async unitLineagePolicyIsCurrent(
    unit: AtomicUnitRecord,
    getIncomingOwners: () => Promise<readonly SourceMailboxOwner[]>
  ): Promise<boolean> {
    const [sourceRows, evidenceRows] = await Promise.all([
      readAtomicLineageDetails(this.db, {
        table: 'atomic_unit_derivation_source',
        tenantId: unit.tenantId,
        workspaceKey: unit.workspaceKey,
        unitIds: [unit.id],
      }),
      readAtomicLineageDetails(this.db, {
        table: 'atomic_unit_evidence',
        tenantId: unit.tenantId,
        workspaceKey: unit.workspaceKey,
        unitIds: [unit.id],
      }),
    ])
    if (sourceRows.length === 0) return false
    const lineage = await Promise.all([
      ...sourceRows.map((row) => decodeSource(this.db, row)),
      ...evidenceRows.map((row) =>
        decodeEvidence(this.db, row, this.payloadCodec, 'unit_evidence', String(unit.schemaVersion))
      ),
    ])
    const states = new Map<string, AtomicSourceReadState>()
    const missing: { source: AtomicUnitSourceAddress; policy?: SourcePolicySnapshot }[] = []
    const readDuplicatePolicy = this.runtimeReaders.readDuplicateSourcePolicy
    let userId = getDatabaseTenantContext()?.userId ?? undefined
    if (!userId && readDuplicatePolicy) {
      const owners = new Set((await getIncomingOwners()).map(row => row.owner_user_id)
        .filter((owner): owner is string => typeof owner === 'string'))
      if (owners.size === 1) userId = [...owners][0]
    }

    for (const source of lineage) {
      const input = {
        db: this.db,
        tenantId: unit.tenantId,
        workspaceKey: unit.workspaceKey,
        source,
      }
      const current = await this.runtimeReaders.readSourcePolicy(input)
      const canonical = readDuplicatePolicy ? await readDuplicatePolicy({ ...input, userId }) : undefined
      const policy = canonical?.sourceState === 'no_longer_available' ? canonical : current
      const state = readDuplicatePolicy && canonical?.sourceState !== 'no_longer_available' &&
        canonical?.sourceState !== 'available' ? 'blocked' : sourceReadState(source, policy)
      if (state === 'blocked') return false
      if (state === 'no_longer_available') missing.push({ source, policy })
      const key = source.object.objectRefId
      const previous = states.get(key)
      states.set(key, previous && previous !== state ? 'blocked' : state)
    }
    const summary = atomicUnitSourceState(states)
    if (summary.sourceState === 'withheld') return false
    if (summary.sourceState === 'active') return true
    const incoming = await getIncomingOwners()
    return missing.every(({ source, policy }) =>
      unavailableSourceMatchesIncomingOwner(source.object.objectType, policy, incoming))
  }

  private async insertHistory(
    table:
      | 'atomic_unit_derivation_source'
      | 'atomic_unit_evidence'
      | 'atomic_unit_assessment'
      | 'atomic_unit_transition',
    value: Record<string, unknown>
  ): Promise<'inserted' | 'exists'> {
    const row = table === 'atomic_unit_derivation_source' || table === 'atomic_unit_transition'
      ? await insertAtomicRelationHistory(this.db, table, value)
      : await this.db.insertInto(table).values(value).onConflict(conflict => conflict.doNothing())
          .returning('id').modifyEnd(sql`/* named_plan:atomic_insert_history_v1 */`).executeTakeFirst()
    if (row) return 'inserted'

    const existing = await this.db
      .selectFrom(knowledgeHistoryTable(table))
      .where('tenant_id', '=', currentAtomicTenantId())
      .where('workspace_key', '=', String(value.workspace_key))
      .select(ATOMIC_UNIT_COLUMNS[table].detail)
      .where('id', '=', String(value.id))
      .executeTakeFirst()
    const { origin_operation_id, created_at, ...payload } = value
    const reuseDerivation =
      table === 'atomic_unit_derivation_source' &&
      existing?.origin_operation_id !== origin_operation_id
    const expected = reuseDerivation ? payload : value
    if (!existing || !storageRowMatches(existing, expected)) {
      throw new AtomicUnitConflictError(
        `Atomic Unit immutable ${table} operation collided with unequal payload.`
      )
    }
    return 'exists'
  }
}

function storageRowMatches(
  stored: Record<string, unknown>,
  expected: Record<string, unknown>
): boolean {
  for (const [key, expectedValue] of Object.entries(expected)) {
    if (expectedValue === undefined) continue
    if (
      canonicalJson(normalizeStorageValue(stored[key], key)) !==
      canonicalJson(normalizeStorageValue(expectedValue, key))
    ) {
      return false
    }
  }
  return true
}

function normalizeStorageValue(value: unknown, key: string): unknown {
  if (value instanceof Date) return value.toISOString()
  if (Buffer.isBuffer(value)) return value.toString('hex')
  if (value instanceof Uint8Array) return Buffer.from(value).toString('hex')
  if (typeof value === 'string' && key.endsWith('_json')) {
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }
  return value
}

function sameMaterializationOutcome(
  left: AtomicUnitMaterializationResult,
  right: AtomicUnitMaterializationResult
): boolean {
  const { head: leftHead, ...leftDurable } = left
  const { head: rightHead, ...rightDurable } = right
  void leftHead
  void rightHead
  return canonicalJson(leftDurable) === canonicalJson(rightDurable)
}

function encodeMaterialization(result: AtomicUnitMaterializationResult): Record<string, unknown> {
  if (result.workspaceKey !== TENANT_WORKSPACE_KEY) {
    throw new AtomicUnitConflictError(
      'Materialization requires the canonical tenant workspace key.'
    )
  }
  return {
    tenant_id: result.tenantId,
    workspace_key: result.workspaceKey,
    candidate_id: result.candidateId,
    candidate_created_at: result.candidateCreatedAt,
    reconciliation_policy_version: result.reconciliationPolicyVersion,
    target_head_key: hashBytes(result.targetHeadKeyHash),
    outcome: result.outcome,
    reason_code: result.reasonCode,
    unit_id: result.unitId ?? null,
    assessment_id: result.assessmentId ?? null,
    operation_id: result.operationId,
    outcome_hash: hashBytes(result.outcomeHash),
    created_at: result.createdAt,
  }
}

function encodeOutbox(result: AtomicUnitMaterializationResult): Record<string, unknown> {
  return {
    tenant_id: result.tenantId,
    workspace_key: result.workspaceKey,
    operation_id: result.operationId,
    event_type: result.outbox.eventType,
    changed_head_keys: result.outbox.changedHeadKeyHashes.map(hashBytes),
    source_object_ref_ids: [...result.outbox.sourceObjectRefIds],
    projection_dependency_keys: result.outbox.projectionDependencyKeyHashes.map(hashBytes),
    event_hash: hashBytes(result.outbox.eventHash),
    created_at: result.createdAt,
  }
}

function decodeOutbox(row: Record<string, unknown>): AtomicUnitMaterializationResult['outbox'] {
  return {
    eventType: String(row.event_type) as AtomicUnitMaterializationResult['outbox']['eventType'],
    changedHeadKeyHashes: decodeHashArray(row.changed_head_keys),
    sourceObjectRefIds: decodeStringArray(row.source_object_ref_ids),
    projectionDependencyKeyHashes: decodeHashArray(row.projection_dependency_keys),
    eventHash: hashHex(row.event_hash),
  }
}

function decodeHashArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    throw new AtomicUnitConflictError('Atomic Unit storage returned an invalid keyed-hash array.')
  }
  return value.map(hashHex)
}

function decodeStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new AtomicUnitConflictError('Atomic Unit storage returned an invalid identifier array.')
  }
  return value
}

function encodeCandidate(
  candidate: AtomicUnitCandidateRecord,
  payloadCodec: AtomicUnitPayloadRowCodec
): Record<string, unknown> {
  const objectValue = candidate.valueType === 'object_ref'
  if (objectValue !== Boolean(candidate.valueObjectRef)) {
    throw new AtomicUnitConflictError(
      'Object-reference values must use valueObjectRef exclusively.'
    )
  }
  return {
    id: candidate.id,
    tenant_id: candidate.tenantId,
    workspace_key: candidate.workspaceKey,
    schema_version: candidate.schemaVersion,
    subject_object_ref_id: candidate.subject.objectRefId,
    primary_scope_object_ref_id: candidate.primaryScope.objectRefId,
    unit_type: candidate.unitType,
    label_key: candidate.labelKey,
    label_schema_version: candidate.labelSchemaVersion,
    value_type: candidate.valueType,
    value_object_ref_id: candidate.valueObjectRef?.objectRefId ?? null,
    qualifier_schema_version: candidate.qualifierSchemaVersion,
    ...payloadCodec.encodePayload({
      tenantId: candidate.tenantId,
      workspaceKey: candidate.workspaceKey,
      recordId: candidate.id,
      recordKind: 'candidate',
      schemaVersion: String(candidate.schemaVersion),
      qualifierSchemaVersion: String(candidate.qualifierSchemaVersion),
      valueType: candidate.valueType,
      sensitivity: candidate.sensitivity,
      hasObjectReference: objectValue,
      value: candidate.value,
      qualifiers: candidate.qualifiers,
    }),
    assertion_group_id: candidate.assertionGroupId ?? null,
    condition_group_id: candidate.conditionGroupId ?? null,
    observed_at: candidate.observedAt ?? null,
    valid_from: candidate.validFrom ?? null,
    valid_until: candidate.validUntil ?? null,
    extractor_kind: candidate.extractorKind,
    extractor_version: candidate.extractorVersion,
    model_provider: candidate.modelProvider ?? null,
    model_name: candidate.modelName ?? null,
    prompt_version: candidate.promptVersion ?? null,
    origin_run_id: candidate.originRunId ?? null,
    origin_turn_id: candidate.originTurnId ?? null,
    terminal_artifact_object_ref_id: candidate.terminalArtifact?.objectRefId ?? null,
    support_proposal: candidate.supportProposal,
    persistence_intent: candidate.persistenceIntent,
    proposal_reason_code: candidate.proposalReasonCode,
    limitations_json: candidate.limitations,
    sensitivity: candidate.sensitivity,
    inherited_policy_json: candidate.inheritedPolicy,
    trust_tier: candidate.trustTier,
    producer_idempotency_key: hashBytes(candidate.producerIdempotencyKey),
    semantic_fingerprint: hashBytes(candidate.semanticFingerprint),
    canonical_meaning_hash: hashBytes(candidate.canonicalMeaningHash),
    fingerprint_contract_version: candidate.fingerprintContractVersion,
    source_set_hash: hashBytes(candidate.sourceSetHash),
    evidence_set_hash: hashBytes(candidate.evidenceSetHash),
    expected_source_count: candidate.sources.length,
    expected_evidence_count: candidate.evidence.length,
    status: candidate.status,
    status_version: candidate.statusVersion,
    expires_at: candidate.expiresAt,
    created_at: candidate.createdAt,
  }
}

function encodeCandidateSource(
  candidate: AtomicUnitCandidateRecord,
  source: AtomicUnitSourceAddress
): Record<string, unknown> {
  return {
    id: randomUUID(),
    candidate_id: candidate.id,
    candidate_created_at: candidate.createdAt,
    tenant_id: candidate.tenantId,
    workspace_key: candidate.workspaceKey,
    source_object_ref_id: source.object.objectRefId,
    source_version: source.sourceVersion,
    source_hash: hashBytes(source.sourceHash),
    source_role: source.role,
    observed_at: source.observedAt,
    policy_snapshot_json: sourcePolicySnapshot(source),
    sensitivity: storageSensitivity(source.sensitivity),
    canonical_address_hash: hashBytes(source.addressHash),
    created_at: candidate.createdAt,
  }
}

function encodeCandidateEvidence(
  candidate: AtomicUnitCandidateRecord,
  evidence: AtomicUnitEvidenceAddress,
  evidenceId: string,
  payloadCodec: AtomicUnitPayloadRowCodec
): Record<string, unknown> {
  return {
    id: evidenceId,
    candidate_id: candidate.id,
    candidate_created_at: candidate.createdAt,
    tenant_id: candidate.tenantId,
    workspace_key: candidate.workspaceKey,
    evidence_object_ref_id: evidence.object.objectRefId,
    source_version: evidence.sourceVersion,
    source_hash: hashBytes(evidence.sourceHash),
    locator_type: evidence.locatorType,
    quote_text: evidence.quote ? redactSensitiveText(evidence.quote) : null,
    ...payloadCodec.encodeEvidenceLocator({
      tenantId: candidate.tenantId,
      workspaceKey: candidate.workspaceKey,
      recordId: evidenceId,
      recordKind: 'candidate_evidence',
      schemaVersion: String(candidate.schemaVersion),
      sensitivity: storageSensitivity(evidence.sensitivity),
      locator: evidence.locator,
    }),
    evidence_role: evidence.role,
    visibility_scope: evidence.visibilityScope,
    sensitivity: storageSensitivity(evidence.sensitivity),
    trust_tier: evidence.trustTier,
    observed_at: evidence.observedAt,
    policy_snapshot_json: sourcePolicySnapshot(evidence),
    canonical_address_hash: hashBytes(evidence.addressHash),
    created_at: candidate.createdAt,
  }
}

function encodeUnit(
  unit: AtomicUnitRecord,
  payloadCodec: AtomicUnitPayloadRowCodec
): Record<string, unknown> {
  const objectValue = unit.valueType === 'object_ref'
  if (objectValue !== Boolean(unit.valueObjectRef)) {
    throw new AtomicUnitConflictError(
      'Object-reference values must use valueObjectRef exclusively.'
    )
  }
  return {
    id: unit.id,
    tenant_id: unit.tenantId,
    workspace_key: unit.workspaceKey,
    schema_version: unit.schemaVersion,
    subject_object_ref_id: unit.subject.objectRefId,
    primary_scope_object_ref_id: unit.primaryScope.objectRefId,
    unit_type: unit.unitType,
    label_key: unit.labelKey,
    label_schema_version: unit.labelSchemaVersion,
    value_type: unit.valueType,
    value_object_ref_id: unit.valueObjectRef?.objectRefId ?? null,
    qualifier_schema_version: unit.qualifierSchemaVersion,
    ...payloadCodec.encodePayload({
      tenantId: unit.tenantId,
      workspaceKey: unit.workspaceKey,
      recordId: unit.id,
      recordKind: 'unit',
      schemaVersion: String(unit.schemaVersion),
      qualifierSchemaVersion: String(unit.qualifierSchemaVersion),
      valueType: unit.valueType,
      sensitivity: storageSensitivity(unit.sensitivity),
      hasObjectReference: objectValue,
      value: unit.value,
      qualifiers: unit.qualifiers,
    }),
    assertion_group_id: unit.assertionGroupId ?? null,
    condition_group_id: unit.conditionGroupId ?? null,
    observed_at: unit.observedAt,
    valid_from: unit.validFrom ?? null,
    valid_until: unit.validUntil ?? null,
    semantic_fingerprint: hashBytes(unit.semanticFingerprint),
    canonical_meaning_hash: hashBytes(unit.canonicalMeaningHash),
    fingerprint_contract_version: unit.fingerprintContractVersion,
    creation_origin_kind: unit.originKind,
    creation_origin_ref: unit.originRef,
    creation_operation_id: unit.creationOperationId,
    sensitivity: storageSensitivity(unit.sensitivity),
    retention_class: unit.retentionClass,
    created_at: unit.createdAt,
  }
}

function encodeStoredDerivation(source: AtomicUnitSourceAddress): Record<string, unknown> {
  return {
    source_object_ref_id: source.object.objectRefId,
    source_version: source.sourceVersion,
    source_hash: hashBytes(source.sourceHash),
    canonical_address_hash: hashBytes(source.addressHash),
    consumption_role: source.role,
    observed_at: source.observedAt,
    policy_snapshot_json: sourcePolicySnapshot(source),
    sensitivity: storageSensitivity(source.sensitivity),
  }
}

function encodeStoredEvidence(
  evidence: AtomicUnitEvidenceAddress,
  context: {
    tenantId: string
    workspaceKey: string
    recordId: string
    schemaVersion: string
  },
  payloadCodec: AtomicUnitPayloadRowCodec
): Record<string, unknown> {
  return {
    evidence_object_ref_id: evidence.object.objectRefId,
    source_version: evidence.sourceVersion,
    source_hash: hashBytes(evidence.sourceHash),
    locator_type: evidence.locatorType,
    quote_text: evidence.quote ? redactSensitiveText(evidence.quote) : null,
    ...payloadCodec.encodeEvidenceLocator({
      ...context,
      recordKind: 'unit_evidence',
      sensitivity: storageSensitivity(evidence.sensitivity),
      locator: evidence.locator,
    }),
    evidence_role: evidence.role,
    visibility_scope: evidence.visibilityScope,
    sensitivity: storageSensitivity(evidence.sensitivity),
    trust_tier: evidence.trustTier,
    observed_at: evidence.observedAt,
    policy_snapshot_json: sourcePolicySnapshot(evidence),
    canonical_address_hash: hashBytes(evidence.addressHash),
  }
}

function encodeAssessment(assessment: AtomicUnitAssessmentRecord): Record<string, unknown> {
  return {
    id: assessment.id,
    unit_id: assessment.unitId,
    tenant_id: assessment.tenantId,
    workspace_key: assessment.workspaceKey,
    support_state: assessment.supportState,
    confirmation_state: assessment.confirmationState,
    resolved_authority_class: assessment.authorityClass,
    confidence_kind: assessment.confidenceKind,
    calibrated_score: assessment.calibratedScore ?? null,
    limitations_json: { items: assessment.limitations },
    source_set_hash: hashBytes(assessment.sourceSetHash),
    evidence_set_hash: hashBytes(assessment.evidenceSetHash),
    authority_policy_version: assessment.authorityPolicyVersion,
    label_policy_version: assessment.labelPolicyVersion,
    assessor_kind: assessment.assessorKind,
    assessor_version: assessment.assessorVersion,
    assessment_operation_id: assessment.operationId,
    created_at: assessment.createdAt,
  }
}

function encodeTransition(transition: AtomicUnitTransitionRecord): Record<string, unknown> {
  return {
    id: transition.id,
    tenant_id: transition.tenantId,
    workspace_key: transition.workspaceKey,
    unit_id: transition.unitId,
    unit_sequence: transition.sequence,
    previous_state: transition.previousState ?? null,
    next_state: transition.nextState,
    transition_type: transition.transitionType,
    reason_code: transition.reasonCode,
    ...(transition.reasonText !== undefined ? { reason_text: transition.reasonText } : {}),
    actor_type: transition.actorType,
    actor_object_ref_id: transition.actorObjectRef?.objectRefId ?? null,
    superseding_unit_id: transition.supersedingUnitId ?? null,
    contradiction_group_id: transition.contradictionGroupId ?? null,
    affected_head_key: transition.headKey ? hashBytes(transition.headKey.headKeyHash) : null,
    prior_head_unit_id: transition.priorHeadUnitId ?? null,
    new_head_unit_id: transition.nextHeadUnitId ?? null,
    prior_head_assessment_id: transition.priorAssessmentId ?? null,
    new_head_assessment_id: transition.nextAssessmentId ?? null,
    prior_head_contradiction_group_id: transition.priorContradictionGroupId ?? null,
    new_head_contradiction_group_id: transition.nextContradictionGroupId ?? null,
    prior_head_exposure_state: transition.priorHeadExposureState ?? null,
    new_head_exposure_state: transition.nextHeadExposureState ?? null,
    expected_head_version: transition.expectedHeadVersion ?? null,
    resulting_head_version: transition.resultingHeadVersion ?? null,
    origin_run_id: transition.originRunId ?? null,
    origin_turn_id: transition.originTurnId ?? null,
    transition_operation_id: transition.operationId,
    transaction_at: transition.createdAt,
    effective_at: transition.effectiveAt ?? transition.createdAt,
    created_at: transition.createdAt,
  }
}

function encodeHead(head: AtomicUnitHeadRecord): Record<string, unknown> {
  return {
    tenant_id: head.key.tenantId,
    workspace_key: head.key.workspaceKey,
    subject_object_ref_id: head.key.subject.objectRefId,
    primary_scope_object_ref_id: head.key.primaryScope.objectRefId,
    label_key: head.key.labelKey,
    label_semantic_major_version: head.key.labelMajorVersion,
    cardinality_key: head.key.cardinalityKey,
    head_key_hash: hashBytes(head.key.headKeyHash),
    created_at: head.updatedAt,
    ...encodeHeadMutation(head, head.headVersion),
  }
}

function encodeHeadMutation(
  head: Omit<AtomicUnitHeadRecord, 'key' | 'headVersion'>,
  headVersion: number
): Record<string, unknown> {
  return {
    current_unit_id: head.currentUnitId ?? null,
    current_assessment_id: head.currentAssessmentId ?? null,
    contradiction_group_id: head.contradictionGroupId ?? null,
    exposure_state: head.exposureState,
    head_version: headVersion,
    winning_operation_id: head.winningOperationId,
    owning_run_id: head.owningRunFence?.originRunId ?? null,
    owning_terminal_sequence: head.owningRunFence?.terminalSequence ?? null,
    owning_epoch: head.owningRunFence?.ownershipEpoch ?? null,
    updated_at: head.updatedAt,
  }
}

async function decodeCandidate(
  db: AtomicKysely,
  row: Record<string, unknown>,
  sources: readonly AtomicUnitSourceAddress[],
  evidence: readonly AtomicUnitEvidenceAddress[],
  payloadCodec: AtomicUnitPayloadRowCodec
): Promise<AtomicUnitCandidateRecord> {
  const tenantId = String(row.tenant_id)
  const valueObjectRef = row.value_object_ref_id
    ? await loadObjectRef(db, tenantId, String(row.value_object_ref_id))
    : undefined
  const payload = payloadCodec.decodePayload({
    tenantId,
    workspaceKey: String(row.workspace_key),
    recordId: String(row.id),
    recordKind: 'candidate',
    schemaVersion: String(row.schema_version),
    qualifierSchemaVersion: String(row.qualifier_schema_version),
    valueType: String(row.value_type),
    sensitivity: String(row.sensitivity),
    hasObjectReference: Boolean(valueObjectRef),
    row,
  })
  const inheritedPolicy = decodeJsonColumn<Readonly<Record<string, unknown>>>(
    row,
    'inherited_policy_json'
  )
  return {
    id: String(row.id),
    tenantId,
    workspaceKey: String(row.workspace_key),
    schemaVersion: Number(row.schema_version),
    status: String(row.status) as CandidateStatus,
    statusVersion: Number(row.status_version),
    producerIdempotencyKey: hashHex(row.producer_idempotency_key),
    semanticFingerprint: hashHex(row.semantic_fingerprint),
    canonicalMeaningHash: hashHex(row.canonical_meaning_hash),
    subject: await loadObjectRef(db, tenantId, String(row.subject_object_ref_id)),
    primaryScope: await loadObjectRef(db, tenantId, String(row.primary_scope_object_ref_id)),
    unitType: String(row.unit_type),
    labelKey: String(row.label_key),
    labelSchemaVersion: Number(row.label_schema_version),
    valueType: String(row.value_type),
    value: valueObjectRef ? { type: 'object_ref', value: valueObjectRef } : payload.value,
    valueObjectRef,
    qualifierSchemaVersion: Number(row.qualifier_schema_version),
    qualifiers: payload.qualifiers,
    assertionGroupId: optionalString(row.assertion_group_id),
    conditionGroupId: optionalString(row.condition_group_id),
    observedAt: optionalDate(row.observed_at),
    validFrom: optionalDate(row.valid_from),
    validUntil: optionalDate(row.valid_until),
    extractorKind: String(row.extractor_kind),
    extractorVersion: String(row.extractor_version),
    modelProvider: optionalString(row.model_provider),
    modelName: optionalString(row.model_name),
    promptVersion: optionalString(row.prompt_version),
    originRunId: optionalString(row.origin_run_id),
    originTurnId: optionalString(row.origin_turn_id),
    terminalArtifact: row.terminal_artifact_object_ref_id
      ? await loadObjectRef(db, tenantId, String(row.terminal_artifact_object_ref_id))
      : undefined,
    supportProposal: String(row.support_proposal) as SupportState,
    persistenceIntent: String(
      row.persistence_intent
    ) as AtomicUnitCandidateRecord['persistenceIntent'],
    proposalReasonCode: String(row.proposal_reason_code),
    limitations: decodeJsonColumn(row, 'limitations_json'),
    sensitivity: String(row.sensitivity) as AtomicUnitCandidateRecord['sensitivity'],
    inheritedPolicy,
    trustTier: String(row.trust_tier),
    sourceSetHash: hashHex(row.source_set_hash),
    evidenceSetHash: hashHex(row.evidence_set_hash),
    fingerprintContractVersion: Number(row.fingerprint_contract_version),
    sources,
    evidence,
    originFence: decodeCandidateOriginFence(row, inheritedPolicy),
    expiresAt: requiredDate(row.expires_at),
    sealedAt: optionalDate(row.sealed_at),
    createdAt: requiredDate(row.created_at),
    decidedAt: optionalDate(row.decided_at),
    decisionReason: optionalString(row.decision_reason),
    materializationOperationId: optionalString(row.decision_operation_id),
  }
}

function decodeCandidateOriginFence(
  row: Record<string, unknown>,
  inheritedPolicy: Readonly<Record<string, unknown>>
): AtomicUnitOriginFence {
  const encoded = inheritedPolicy.origin_fence
  const fence =
    encoded && typeof encoded === 'object' && !Array.isArray(encoded)
      ? (encoded as Record<string, unknown>)
      : {}
  return {
    originRunId: optionalString(row.origin_run_id),
    terminalArtifactId: optionalString(row.terminal_artifact_object_ref_id),
    terminalSequence: optionalSafeInteger(fence.terminalSequence),
    cancellationVersion: optionalSafeInteger(fence.cancellationVersion),
    ownershipEpoch: optionalSafeInteger(fence.ownershipEpoch),
  }
}

async function decodeUnit(
  db: AtomicKysely,
  row: Record<string, unknown>,
  payloadCodec: AtomicUnitPayloadRowCodec,
  readRef: AtomicObjectRefReader = (tenantId, id) => loadObjectRef(db, tenantId, id)
): Promise<AtomicUnitRecord> {
  const tenantId = String(row.tenant_id)
  const valueObjectRef = row.value_object_ref_id
    ? await readRef(tenantId, String(row.value_object_ref_id))
    : undefined
  const payload = payloadCodec.decodePayload({
    tenantId,
    workspaceKey: String(row.workspace_key),
    recordId: String(row.id),
    recordKind: 'unit',
    schemaVersion: String(row.schema_version),
    qualifierSchemaVersion: String(row.qualifier_schema_version),
    valueType: String(row.value_type),
    sensitivity: String(row.sensitivity),
    hasObjectReference: Boolean(valueObjectRef),
    row,
  })
  return {
    id: String(row.id),
    tenantId,
    workspaceKey: String(row.workspace_key),
    schemaVersion: Number(row.schema_version),
    semanticFingerprint: hashHex(row.semantic_fingerprint),
    canonicalMeaningHash: hashHex(row.canonical_meaning_hash),
    subject: await readRef(tenantId, String(row.subject_object_ref_id)),
    primaryScope: await readRef(tenantId, String(row.primary_scope_object_ref_id)),
    unitType: String(row.unit_type),
    labelKey: String(row.label_key),
    labelSchemaVersion: Number(row.label_schema_version),
    valueType: String(row.value_type),
    value: valueObjectRef ? { type: 'object_ref', value: valueObjectRef } : payload.value,
    valueObjectRef,
    qualifierSchemaVersion: Number(row.qualifier_schema_version),
    qualifiers: payload.qualifiers,
    assertionGroupId: optionalString(row.assertion_group_id),
    conditionGroupId: optionalString(row.condition_group_id),
    fingerprintContractVersion: Number(row.fingerprint_contract_version),
    originKind: String(row.creation_origin_kind),
    originRef: String(row.creation_origin_ref),
    creationOperationId: String(row.creation_operation_id),
    sensitivity: String(row.sensitivity),
    retentionClass: String(row.retention_class),
    observedAt: requiredDate(row.observed_at),
    validFrom: optionalDate(row.valid_from),
    validUntil: optionalDate(row.valid_until),
    createdAt: requiredDate(row.created_at),
  }
}

function decodeAssessment(row: Record<string, unknown>): AtomicUnitAssessmentRecord {
  const limitations = decodeJsonColumn<{ items?: unknown[] }>(row, 'limitations_json')
  return {
    id: String(row.id),
    unitId: String(row.unit_id),
    tenantId: String(row.tenant_id),
    workspaceKey: String(row.workspace_key),
    supportState: String(row.support_state) as SupportState,
    confirmationState: String(row.confirmation_state) as ConfirmationState,
    authorityClass: String(row.resolved_authority_class) as SourceClass,
    confidenceKind: String(row.confidence_kind) as ConfidenceValue['kind'],
    calibratedScore: row.calibrated_score == null ? undefined : Number(row.calibrated_score),
    limitations: Array.isArray(limitations?.items)
      ? limitations.items.filter((item): item is string => typeof item === 'string')
      : [],
    sourceSetHash: hashHex(row.source_set_hash),
    evidenceSetHash: hashHex(row.evidence_set_hash),
    authorityPolicyVersion: String(row.authority_policy_version),
    labelPolicyVersion: String(row.label_policy_version),
    assessorKind: String(row.assessor_kind),
    assessorVersion: String(row.assessor_version),
    operationId: String(row.assessment_operation_id),
    createdAt: requiredDate(row.created_at),
  }
}

async function decodeHead(
  db: AtomicKysely,
  row: Record<string, unknown>,
  readRef: AtomicObjectRefReader = (tenantId, id) => loadObjectRef(db, tenantId, id)
): Promise<AtomicUnitHeadRecord> {
  const tenantId = String(row.tenant_id)
  return {
    key: {
      tenantId,
      workspaceKey: String(row.workspace_key),
      subject: await readRef(tenantId, String(row.subject_object_ref_id)),
      primaryScope: await readRef(tenantId, String(row.primary_scope_object_ref_id)),
      labelKey: String(row.label_key),
      labelMajorVersion: Number(row.label_semantic_major_version),
      cardinalityKey: String(row.cardinality_key),
      headKeyHash: hashHex(row.head_key_hash),
    },
    currentUnitId: optionalString(row.current_unit_id),
    currentAssessmentId: optionalString(row.current_assessment_id),
    contradictionGroupId: optionalString(row.contradiction_group_id),
    exposureState: String(row.exposure_state) as HeadExposureState,
    headVersion: Number(row.head_version),
    winningOperationId: String(row.winning_operation_id),
    owningRunFence: row.owning_run_id
      ? {
          originRunId: String(row.owning_run_id),
          terminalSequence:
            row.owning_terminal_sequence == null ? undefined : Number(row.owning_terminal_sequence),
          ownershipEpoch: row.owning_epoch == null ? undefined : Number(row.owning_epoch),
        }
      : undefined,
    updatedAt: requiredDate(row.updated_at),
  }
}

async function decodeSource(
  db: AtomicKysely,
  row: Record<string, unknown>,
  readRef: AtomicObjectRefReader = (tenantId, id) => loadObjectRef(db, tenantId, id)
): Promise<AtomicUnitSourceAddress> {
  const policy = decodeJsonColumn<Record<string, unknown>>(row, 'policy_snapshot_json')
  return {
    object: await readRef(String(row.tenant_id), String(row.source_object_ref_id)),
    sourceVersion: String(row.source_version),
    sourceHash: hashHex(row.source_hash),
    addressHash: row.canonical_address_hash ? hashHex(row.canonical_address_hash) : '',
    role: String(row.source_role ?? row.consumption_role),
    policyVersion: Number(policy.policy_version ?? 0),
    sensitivity: String(row.sensitivity),
    observedAt: row.observed_at ? requiredDate(row.observed_at) : requiredDate(row.created_at),
    policySnapshot: policy,
    noAiUsage: policy.no_ai_usage === true,
  }
}

async function decodeEvidence(
  db: AtomicKysely,
  row: Record<string, unknown>,
  payloadCodec: AtomicUnitPayloadRowCodec,
  recordKind: 'candidate_evidence' | 'unit_evidence',
  schemaVersion: string,
  readRef: AtomicObjectRefReader = (tenantId, id) => loadObjectRef(db, tenantId, id)
): Promise<AtomicUnitEvidenceAddress> {
  const policy = row.policy_snapshot_json
    ? decodeJsonColumn<Record<string, unknown>>(row, 'policy_snapshot_json')
    : {}
  return {
    object: await readRef(String(row.tenant_id), String(row.evidence_object_ref_id)),
    sourceVersion: String(row.source_version),
    sourceHash: hashHex(row.source_hash),
    addressHash: hashHex(row.canonical_address_hash),
    role: String(row.evidence_role),
    policyVersion: Number(policy.policy_version ?? 0),
    sensitivity: String(row.sensitivity),
    observedAt: requiredDate(row.observed_at),
    policySnapshot: policy,
    noAiUsage: policy.no_ai_usage === true,
    locatorType: String(row.locator_type),
    quote: typeof row.quote_text === 'string' ? row.quote_text : undefined,
    locator: payloadCodec.decodeEvidenceLocator({
      tenantId: String(row.tenant_id),
      workspaceKey: String(row.workspace_key),
      recordId: String(row.id),
      recordKind,
      schemaVersion,
      sensitivity: String(row.sensitivity),
      row,
    }),
    visibilityScope: String(row.visibility_scope),
    trustTier: String(row.trust_tier),
  }
}

async function loadObjectRef(
  db: AtomicKysely,
  tenantId: string,
  objectRefId: string
): Promise<AtomicObjectRef> {
  const result = await sql<{
    object_ref_id: string
    object_type: string
    object_id: string
  }>`/* named_plan:atomic_resolve_ref_v1 */
  select object_ref_id, object_type, object_id from public.atomic_unit_resolve_object_ref_v1(
    ${tenantId}::uuid,
    ${objectRefId}::uuid
  )`.execute(db)
  const row = result.rows[0]
  if (!row) throw new AtomicUnitConflictError('Atomic Unit object reference is unavailable.')
  return {
    objectRefId: String(row.object_ref_id),
    objectType: String(row.object_type) as ObjectRef['object_type'],
    objectId: String(row.object_id),
  }
}

function sourcePolicySnapshot(source: AtomicUnitSourceAddress): Record<string, unknown> {
  return {
    ...source.policySnapshot,
    policy_version: source.policyVersion,
    no_ai_usage: source.noAiUsage ?? false,
  }
}

function storageSensitivity(value: string): string {
  return value === 'normal' ? 'internal' : value
}

function normalizedStoredUnit(unit: AtomicUnitRecord): AtomicUnitRecord {
  return { ...unit, sensitivity: storageSensitivity(unit.sensitivity) }
}

function normalizedStoredEvidence(evidence: AtomicUnitEvidenceAddress): AtomicUnitEvidenceAddress {
  return {
    ...evidence,
    quote: evidence.quote ? redactSensitiveText(evidence.quote) : undefined,
    sensitivity: storageSensitivity(evidence.sensitivity),
    policySnapshot: sourcePolicySnapshot(evidence),
    noAiUsage: evidence.noAiUsage ?? false,
  }
}

function decodeJsonColumn<T>(row: Record<string, unknown>, column: string): T {
  const value = row[column]
  return (typeof value === 'string' ? JSON.parse(value) : value) as T
}

const HISTORICAL_CURSOR_PATTERN =
  /^(?<observedAt>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\|(?<id>[0-9a-f-]{36})$/i

function encodeHistoricalCursor(observedAt: Date, unitId: string): string {
  return `${observedAt.toISOString()}|${unitId}`
}

function decodeHistoricalCursor(value: string): { observedAt: Date; id: string } {
  const match = HISTORICAL_CURSOR_PATTERN.exec(value)
  if (!match?.groups?.observedAt || !match.groups.id) {
    throw new RangeError('Historical context continuation is invalid.')
  }
  const observedAt = new Date(match.groups.observedAt)
  if (Number.isNaN(observedAt.getTime())) {
    throw new RangeError('Historical context continuation timestamp is invalid.')
  }
  return { observedAt, id: match.groups.id }
}

function optionalString(value: unknown): string | undefined {
  return value == null || value === '' ? undefined : String(value)
}

function optionalSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

function optionalDate(value: unknown): Date | undefined {
  return value == null ? undefined : requiredDate(value)
}

function requiredDate(value: unknown): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(String(value))
  if (Number.isNaN(date.getTime())) {
    throw new AtomicUnitConflictError('Atomic Unit storage returned an invalid timestamp.')
  }
  return date
}

function hashBytes(value: string): Buffer {
  if (!/^[a-f0-9]{64}$/i.test(value)) {
    throw new AtomicUnitConflictError(
      'Atomic Unit keyed hashes must be 32-byte hexadecimal values.'
    )
  }
  return Buffer.from(value, 'hex')
}

function hashHex(value: unknown): string {
  if (Buffer.isBuffer(value)) return value.toString('hex')
  if (value instanceof Uint8Array) return Buffer.from(value).toString('hex')
  if (typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)) return value.toLowerCase()
  throw new AtomicUnitConflictError('Atomic Unit storage returned an invalid keyed hash.')
}

function sameImmutablePayload(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right)
}

/** The server's own errors carry a severity, also when another error wraps them. */
function isDatabaseError(error: unknown): boolean {
  for (let cause = error as { severity?: unknown; cause?: unknown } | undefined; cause;
    cause = cause.cause as typeof cause) {
    if (typeof cause.severity === 'string') return true
  }
  return false
}

function currentAtomicTenantId(): string {
  const tenantId = getDatabaseTenantContext()?.tenantId
  if (!tenantId)
    throw new AtomicUnitFenceError('Atomic Unit persistence requires a verified tenant context.')
  return tenantId
}

function withAtomicTenant<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
  const context = getDatabaseTenantContext()
  if (context?.tenantId && context.tenantId !== tenantId) {
    throw new AtomicUnitFenceError(
      'Atomic Unit repository tenant does not match the verified context.'
    )
  }
  if (!tenantId || tenantId !== tenantId.trim()) {
    throw new AtomicUnitFenceError('Atomic Unit persistence requires a normalized tenant ID.')
  }
  return runWithDatabaseTenantContext({ ...context, tenantId, isPlatformAdmin: false }, work)
}

const readContextRows = contextPageBundle(ATOMIC_UNIT_COLUMNS)

type AtomicLineageTable =
  | 'atomic_unit_derivation_source'
  | 'atomic_unit_evidence'
  | 'atomic_unit_candidate_source'
  | 'atomic_unit_candidate_evidence'

/** Unit lineage is selected with details in each ordered page, avoiding a second
 * visibility check for the same rows. Candidate lineage retains its existing path. */
async function readAtomicLineageDetails(
  db: AtomicKysely,
  input: {
    table: AtomicLineageTable
    tenantId: string
    workspaceKey: string
  } & (
    | { unitIds: readonly string[]; candidateId?: never; candidateCreatedAt?: never }
    | { candidateId: string; candidateCreatedAt: Date; unitIds?: never }
  )
): Promise<Record<string, unknown>[]> {
  let query = db
    .selectFrom(knowledgeHistoryTable(input.table))
    .where('tenant_id', '=', input.tenantId)
    .where('workspace_key', '=', input.workspaceKey)
    .select(
      input.table === 'atomic_unit_derivation_source' || input.table === 'atomic_unit_evidence'
        ? ATOMIC_UNIT_COLUMNS[input.table].read
        : ['id', 'canonical_address_hash']
    )
  if (input.unitIds) query = query.where('unit_id', 'in', [...input.unitIds])
  if (input.candidateId) query = query.where('candidate_id', '=', input.candidateId)
  if (input.candidateCreatedAt)
    query = query.where('candidate_created_at', '=', input.candidateCreatedAt)
  const rows: Record<string, unknown>[] = []
  let after: string | null = null
  do {
    const page = await keysetPage({ query, key: ['canonical_address_hash', 'id'], after })
    if (input.table === 'atomic_unit_derivation_source' || input.table === 'atomic_unit_evidence') {
      rows.push(...page.rows)
    } else if (page.rows.length) {
      const details = await db
        .selectFrom(knowledgeHistoryTable(input.table))
        .where('tenant_id', '=', input.tenantId)
        .where('workspace_key', '=', input.workspaceKey)
        .where(
          'id',
          'in',
          page.rows.map((row) => String(row.id))
        )
        .select(ATOMIC_UNIT_COLUMNS[input.table].detail)
        .execute()
      const byId = new Map(details.map((row) => [String(row.id), row]))
      for (const row of page.rows) {
        const detail = byId.get(String(row.id))
        if (detail) rows.push(detail)
      }
    }
    after = page.next
  } while (after)
  return rows
}

function assertAtomicTenant(tenantId: string): void {
  if (tenantId !== currentAtomicTenantId()) {
    throw new AtomicUnitFenceError(
      'Atomic Unit operation tenant does not match the verified context.'
    )
  }
}
