import type { ExactMailSource } from './ExactMailContextSource'
import { sql, type Kysely, type RawBuilder, type Selectable } from 'kysely'
import { z } from 'zod'
import { AtomicEvidenceProvenanceSchema } from './AtomicUnitTypes'
import { atomicSnapshotRead, type AtomicReadSnapshot } from './AtomicUnitStoreDomain'
import { isRegisteredReadSnapshot, readOncePerSnapshot, snapshotReadKey } from './snapshotReadOnce'
import type { Database } from '../../config/database'
import { MAX_PAGE_SIZE } from '../../db/paging'
import { currentStepDatabaseScopeProducer, timeStepAwait } from '../../ai-employees/canonical/runtime/stepTimings'
import { createSemanticSourceAdmissionService, SemanticSourceAdmissionService, type SemanticSourceAdmissionReadOptions } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import { rowToRule } from '../semantic-memory/admission/SemanticSourceAdmissionRuleContracts'
import type { SemanticSourceAdmissionChatSnapshot, SemanticSourceAdmissionEmailSnapshot } from '../semantic-memory/admission/SemanticSourceAdmissionReadContracts'
import type { ProgramRows } from '../../ai-employees/canonical/runtime/chatMemoryPassWire'
import { projectOwnerForm } from './OwnerFormSourceAdapter'
import { admissionObjectSnapshot, type AdmissionObjectRow, createKyselySemanticSourceAdmissionReadRepository, readOpenedChatObjects, readSourceAdmissionObjectSnapshots } from '../semantic-memory/admission/KyselySemanticSourceAdmissionReadRepository'
import {
  createSemanticSourceCoverageService,
  type SemanticSourceCoverageReader,
  type SemanticSourceCoverageSnapshot,
} from '../semantic-memory/admission/SemanticSourceCoverageService'
import {
  atomicContextReadProfileSchema,
  getAtomicContextProfileContract,
  type AtomicContextProfileContract,
} from './AtomicContextProfileContract'
import {
  createAtomicRequirementCompletenessProjector,
  type AtomicCompletenessVerdict,
  type AtomicCompletenessBatch,
  type AtomicRequirementCompletenessReader,
} from './AtomicRequirementCompletenessProjector'
import {
  createSemanticUnitRelationView,
  type SemanticUnitRelationResult,
  type SemanticUnitRelationView,
} from './SemanticUnitRelationView'
import {
  AtomicUnitStore,
  KyselyAtomicUnitPersistenceAdapter,
  TENANT_WORKSPACE_KEY,
  stableHash,
  type AtomicContextSourceState,
  type AtomicObjectRef,
  type CurrentContextQuery,
  type AtomicUnitAssessmentRecord,
  type AtomicUnitEvidenceAddress,
  type AtomicUnitHydratedAssertion,
  type AtomicUnitSourceAddress,
  type KyselyAtomicUnitRuntimeReaders,
  type SourcePolicySnapshot,
} from './AtomicUnitStore'
import {
  AtomicUnitViewService,
  pageTransitions,
  type AtomicUnitContextEntry,
  type AtomicUnitCurrentContextSubjectsInput,
  type AtomicUnitCurrentContextResult,
  type AtomicUnitHistoricalContextResult,
} from './AtomicUnitViewService'
import { mailboxReadAccountPredicate } from '../MailboxReadAccess'

export const MAX_ATOMIC_CONTEXT_LABEL_KEYS = 25
const MAX_PREPARED_REQUIREMENTS = 20
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const HASH_PATTERN = /^[a-f0-9]{64}$/i
const NO_MATCH_PROFILE_LABEL = '__atomic_context_profile_no_match__'

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export const atomicContextSourceStateSchema = z.enum(['active', 'inactive', 'all'])

export const atomicContextReadInputSchema = z
  .object({
    tenant_id: z.string().uuid(),
    user_id: z.string().uuid(),
    object_ref_id: z.string().uuid(),
    profile: atomicContextReadProfileSchema.default('current'),
    source_state: atomicContextSourceStateSchema.default('active'),
    limit: z.number().int().min(1).max(100).default(50),
    after: z.string().regex(HASH_PATTERN).optional(),
    events_after: z.string().max(200).optional(),
    label_keys: z.array(z.string().trim().min(1).max(200)).max(MAX_ATOMIC_CONTEXT_LABEL_KEYS).optional(),
  })
  .strict()

export const atomicContextPartsReadInputSchema = atomicContextReadInputSchema
  .omit({ profile: true, after: true, events_after: true, label_keys: true })
  .extend({
    cohort: z.enum(['control', 'canary']).default('control'),
    parts: z.record(z.string(), atomicContextReadInputSchema.shape.label_keys.unwrap()),
  })

export type AtomicContextPartsReadInput = z.input<typeof atomicContextPartsReadInputSchema>
export const atomicContextSubjectsReadInputSchema = atomicContextReadInputSchema
  .omit({ object_ref_id: true, profile: true, source_state: true, after: true, events_after: true })
  .extend({ subjects: z.array(atomicContextReadInputSchema.pick({ object_ref_id: true, after: true })) })

export type AtomicContextSubjectsReadInput = z.input<typeof atomicContextSubjectsReadInputSchema>
type ParsedContextInput = z.output<typeof atomicContextReadInputSchema>

const jsonValueSchema = z.custom<JsonValue>((value) => isJsonValue(value), {
  message: 'Atomic Context values must be losslessly representable JSON.',
})

const objectReferenceSchema = z
  .object({
    object_ref_id: z.string().uuid(),
    object_type: z.string().min(1).max(120),
    object_id: z.string().min(1).max(500),
  })
  .strict()

const sourceOriginSchema = z.object({
  object_type: objectReferenceSchema.shape.object_type,
  occurred_at: z.string().datetime().nullable(),
  from: z.string().nullable(),
  provider: z.string().nullable(),
}).strict()

const lineageReferenceSchema = objectReferenceSchema
  .extend({
    role: z.string().min(1).max(120),
    source_state: z.enum(['available', 'no_longer_available']).optional(),
    source_origin: sourceOriginSchema.optional(),
    source_version: z.string().max(200),
    source_hash: z.string().regex(HASH_PATTERN),
    address_hash: z.string().regex(HASH_PATTERN),
    observed_at: z.string().datetime(),
  })
  .strict()

const evidenceReferenceSchema = lineageReferenceSchema
  .extend({
    provenance: AtomicEvidenceProvenanceSchema.optional(),
    locator_type: z.string().min(1).max(120),
    visibility_scope: z.string().min(1).max(120),
    trust_tier: z.string().min(1).max(120),
  })
  .strict()

const assessmentSchema = z
  .object({
    assessment_id: z.string().uuid(),
    support_state: z.string().min(1).max(80),
    confirmation_state: z.string().min(1).max(80),
    authority_class: z.string().min(1).max(120),
    confidence_kind: z.string().min(1).max(120),
    calibrated_score: z.number().min(0).max(1).optional(),
    limitations: z.array(z.string()),
    assessed_at: z.string().datetime(),
  })
  .strict()

const lineageSchema = z
  .object({
    semantic_fingerprint: z.string().regex(HASH_PATTERN),
    canonical_meaning_hash: z.string().regex(HASH_PATTERN),
    source_set_hash: z.string().regex(HASH_PATTERN),
    evidence_set_hash: z.string().regex(HASH_PATTERN),
    origin_kind: z.string().min(1).max(120),
    origin_ref: z.string().min(1).max(500),
    creation_operation_id: z.string().uuid(),
    sources: z.array(lineageReferenceSchema),
    evidence_refs: z.array(evidenceReferenceSchema),
  })
  .strict()

const headSchema = z
  .object({
    head_key_hash: z.string().regex(HASH_PATTERN),
    head_version: z.number().int().nonnegative(),
    label_key: z.string().min(1).max(200),
    label_major_version: z.number().int().nonnegative(),
    // Read tolerance for legacy heads: producers now bound the key at 300 (long values keep a
    // hashed `value:sha256:` key), but heads the store already accepted must
    // stay readable — a stricter read bound than the write reality made every head of the
    // surrounding scope unreadable (measured live 2026-09-02 on the Nora page).
    cardinality_key: z.string().min(1).max(4_096),
    exposure_state: z.enum(['active', 'contested']),
    updated_at: z.string().datetime(),
  })
  .strict()

const unitSchema = z
  .object({
    authorization_snapshot_hash: z.string().regex(HASH_PATTERN).optional(),
    unit_id: z.string().uuid(),
    source_state: z.enum(['active', 'inactive']).optional(),
    sources_available: z.number().int().nonnegative().optional(),
    sources_total: z.number().int().nonnegative().optional(),
    unit_type: z.string().min(1).max(120),
    label_key: z.string().min(1).max(200),
    label_schema_version: z.number().int().nonnegative(),
    value_type: z.string().min(1).max(120),
    value: jsonValueSchema,
    value_object_ref: objectReferenceSchema.optional(),
    qualifier_schema_version: z.number().int().nonnegative(),
    qualifiers: jsonValueSchema,
    assertion_group_id: z.string().uuid().optional(),
    condition_group_id: z.string().uuid().optional(),
    observed_at: z.string().datetime(),
    valid_from: z.string().datetime().optional(),
    valid_until: z.string().datetime().optional(),
    assessment: assessmentSchema,
    lineage: lineageSchema,
  })
  .strict()

const preparedFailureReasonSchema = z.enum([
  'EMAIL_EXTRACTION_UNSUPPORTED_STATEMENT',
  'EMAIL_EXTRACTION_SOURCE_SPAN_UNSUPPORTED',
  'EMAIL_EXTRACTION_FACT_UNREPRESENTED',
  'EMAIL_PREPARED_SOURCE_UNAVAILABLE',
])

function safePreparedFailureReason(record: {
  readinessStatus: string
  failureCode?: string | null
  blockerCode?: string | null
}): z.infer<typeof preparedFailureReasonSchema> | null {
  if (record.readinessStatus === 'ready') return null
  for (const code of [record.failureCode, record.blockerCode]) {
    const parsed = preparedFailureReasonSchema.safeParse(code)
    if (parsed.success) return parsed.data
  }
  return null
}

function preparedFailureDisclosure(reason: z.infer<typeof preparedFailureReasonSchema>): string {
  const gap =
    reason === 'EMAIL_PREPARED_SOURCE_UNAVAILABLE'
      ? 'The source content needed for Atomic Unit extraction was unavailable.'
      : reason === 'EMAIL_EXTRACTION_SOURCE_SPAN_UNSUPPORTED'
        ? 'A source passage could not be fully processed within the extraction limits.'
        : 'Some source-supported statements could not be represented in Atomic Units.'
  return `${gap} This view is incomplete; tell the user this limitation and do not infer that the missing facts do not exist.`
}

const preparedRequirementSchema = z
  .object({
    profile_key: z.string().min(1).max(200),
    lane_id: z.string().min(1).max(200),
    lane_variant: z.string().min(1).max(200),
    lane_version: z.string().min(1).max(200),
    generation_number: z.number().int().nonnegative(),
    state: z.string().min(1).max(80),
    freshness_status: z.enum(['unknown', 'current', 'stale', 'expired']),
    readiness_status: z.enum([
      'unprepared',
      'preparing',
      'ready',
      'stale',
      'blocked',
      'error',
      'tombstoned',
    ]),
    failure_reason: preparedFailureReasonSchema.nullable().optional(),
    policy_status: z.string().min(1).max(120),
    source_current: z.boolean(),
    output_fingerprint: z.string().nullable(),
    evaluated_at: z.string().datetime(),
    satisfied_at: z.string().datetime().nullable(),
  })
  .strict()

const missingSourceSchema = z
  .object({
    reason_code: z.enum(['SOURCE_POLICY_FILTERED', 'MISSING_LINEAGE', 'LINEAGE_BOUND_EXCEEDED']),
    count: z.number().int().positive(),
  })
  .strict()

const contradictionSchema = z.object({
  contradiction_group_id: z.string().uuid(),
  head: headSchema,
  assertions: z.array(unitSchema).min(1).max(20),
  omitted_assertion_count: z.number().int().nonnegative(),
  inactive_assertion_count: z.number().int().nonnegative().optional(),
  active_assertion_count: z.number().int().nonnegative().optional(),
}).strict().refine(group =>
  group.assertions.length + (group.inactive_assertion_count ?? 0) +
    (group.active_assertion_count ?? 0) >= 2,
  'A contradiction requires at least two readable assertions.'
)

export const atomicContextResponseSchema = z
  .object({
    schema: z.literal('sara.atomic-context-result.v1'),
    status: z.enum(['success', 'partial', 'unknown']),
    subject_refs: z.array(objectReferenceSchema).min(1).max(20),
    units: z.array(z.object({ head: headSchema, assertion: unitSchema }).strict()).max(100),
    contradictions: z.array(contradictionSchema).max(100),
    coverage: z
      .object({
        status: z.enum(['complete', 'partial', 'unavailable']),
        scanned_head_count: z.number().int().nonnegative(),
        source_state: atomicContextSourceStateSchema.optional(),
        other_source_state_count: z.number().int().nonnegative().optional(),
        returned_head_count: z.number().int().nonnegative(),
        current_unit_count: z.number().int().nonnegative(),
        contradiction_count: z.number().int().nonnegative(),
        evidence_ref_count: z.number().int().nonnegative(),
        omitted_head_count: z.number().int().nonnegative(),
        omitted_assertion_count: z.number().int().nonnegative(),
        continuation_available: z.boolean(),
        scan_bound_reached: z.boolean(),
        prepared_requirements: z.array(preparedRequirementSchema).max(MAX_PREPARED_REQUIREMENTS),
        missing_sources: z.array(missingSourceSchema).max(3),
        limitations: z.array(z.string().max(200)),
      })
      .strict(),
    freshness: z
      .object({
        state: z.enum(['current', 'stale', 'mixed', 'unknown']),
        basis: z.literal('source_version_and_prepared_generation'),
        latest_head_updated_at: z.string().datetime().nullable(),
        oldest_source_observed_at: z.string().datetime().nullable(),
      })
      .strict(),
    missing_source_state: z.enum(['none', 'detected', 'unknown']),
    omissions: z
      .object({
        total_count: z.number().int().nonnegative(),
        policy_filtered_count: z.number().int().nonnegative(),
        missing_source_count: z.number().int().nonnegative(),
        lineage_bound_exceeded_count: z.number().int().nonnegative(),
        incomplete_head_count: z.number().int().nonnegative(),
        invalid_contradiction_count: z.number().int().nonnegative(),
        contract_rejected_count: z.number().int().nonnegative(),
        contract_rejected_head_count: z.number().int().nonnegative(),
        contract_rejected_assertion_count: z.number().int().nonnegative(),
        contested_assertion_count: z.number().int().nonnegative(),
      })
      .strict(),
    omitted_count: z.number().int().nonnegative(),
    continuation_ref: z
      .string()
      .regex(/^(?:[a-f0-9]{64}|acu2\.[a-f0-9]{64}\.[0-9]+\.[0-9]+(?:\.[a-f0-9]{64})?)$/i)
      .max(300)
      .nullable(),
    unit_set_hash: z.string().regex(HASH_PATTERN),
    prepared_generation: z
      .object({
        state: z.enum(['current', 'stale', 'preparing', 'blocked', 'error', 'mixed', 'missing']),
        generation_ref: z.string().regex(HASH_PATTERN),
        latest_generation_number: z.number().int().nonnegative().nullable(),
        requirements: z.array(preparedRequirementSchema).max(MAX_PREPARED_REQUIREMENTS),
        omitted_count: z.number().int().nonnegative(),
      })
      .strict(),
    limitations: z.array(z.string().max(200)),
  })
  .strict()

const historicalEventSchema = z
  .object({
    event_id: z.string().uuid(),
    event_type: z.literal('historical_assertion'),
    observed_at: z.string().datetime(),
    assertion: unitSchema,
  })
  .strict()

const completenessSchema = z
  .object({
    state: z.enum([
      'complete',
      'partial',
      'stale',
      'blocked',
      'unavailable',
      'retrying',
      'cancelled',
      'failed',
    ]),
    conditions: z
      .object({
        planned_segments_terminal: z.boolean(),
        proposals_reconciled: z.boolean(),
        current_head_publication_complete: z.boolean(),
        representations_current: z.boolean(),
        embedding_index_revision_match: z.boolean(),
        no_retryable_required_work: z.boolean(),
      })
      .strict(),
    bounded: z.boolean(),
    limitations: z.array(z.string().max(200)),
  })
  .strict()

const relationEntrySchema = z
  .object({
    relation_class: z.enum([
      'supersedes',
      'superseded_by',
      'invalidated',
      'derived_from',
      'supports',
      'contradicts',
      'inferred_business_relation',
      'object_link',
    ]),
    owner: z.enum(['transition', 'derivation_source', 'evidence', 'relation_candidate', 'object_link']),
    unit_id: z.string().uuid().nullable(),
    related_unit_id: z.string().uuid().nullable(),
    related_object_ref_id: z.string().uuid().nullable(),
    reason_code: z.string().min(1).max(300),
    observed_at: z.string().datetime(),
  })
  .strict()

const relationsSchema = z
  .object({
    schema: z.literal('sara.semantic-unit-relation-view-result.v1'),
    entries: z.array(relationEntrySchema),
    coverage: z
      .object({
        state: z.enum(['complete', 'partial', 'unknown']),
        scanned_count: z.number().int().nonnegative(),
        returned_count: z.number().int().nonnegative(),
        omitted_count: z.number().int().nonnegative(),
      })
      .strict(),
    limitations: z.array(z.string().max(200)),
  })
  .strict()

export const atomicContextResponseV2Schema = atomicContextResponseSchema
  .omit({ units: true, contradictions: true, schema: true })
  .extend({
    schema: z.literal('sara.atomic-context-result.v2'),
    current: z
      .object({
        units: z.array(z.object({ head: headSchema, assertion: unitSchema }).strict()).max(100),
        contradictions: z.array(contradictionSchema).max(100),
      })
      .strict(),
    events: z.array(historicalEventSchema).max(100),
    coverage: atomicContextResponseSchema.shape.coverage.extend({
      historical_event_count: z.number().int().nonnegative(),
      other_historical_source_state_count: z.number().int().nonnegative().optional(),
      scanned_event_count: z.number().int().nonnegative(),
      omitted_event_count: z.number().int().nonnegative(),
    }),
    omissions: atomicContextResponseSchema.shape.omissions.extend({
      historical_event_count: z.number().int().nonnegative(),
    }),
    events_continuation_ref: z.string().max(200).nullable(),
    // Additive on v2 (no v3): absent whenever the optional collaborator is not wired, so a
    // response without them stays byte-identical to the pre-C4 shape.
    completeness: completenessSchema.optional(),
    relations: relationsSchema.optional(),
  })
  .strict()

export type AtomicContextReadInput = z.input<typeof atomicContextReadInputSchema>
export type AtomicContextResponse = z.infer<typeof atomicContextResponseSchema>
export type AtomicContextResponseV2 = z.infer<typeof atomicContextResponseV2Schema>
/** The current assertion page and coverage used by Chat's known-memory reader. */
export type AtomicContextKnownMemoryPage =
  Pick<AtomicContextResponse, 'status' | 'units' | 'continuation_ref'> & {
    coverage: Pick<AtomicContextResponse['coverage'], 'continuation_available'>
  }

export interface AtomicContextSubjectRecord {
  ref: AtomicObjectRef
  sourceHash: string
  sourceVersion: string
  updatedAt: Date
}

export interface AtomicContextPreparedRequirementRecord {
  profileKey: string
  laneId: string
  laneVariant: string
  laneVersion: string
  generationNumber: number
  state: string
  freshnessStatus: 'unknown' | 'current' | 'stale' | 'expired'
  readinessStatus:
    | 'unprepared'
    | 'preparing'
    | 'ready'
    | 'stale'
    | 'blocked'
    | 'error'
    | 'tombstoned'
  policyStatus: string
  failureCode?: string | null
  blockerCode?: string | null
  sourceHash: string
  outputFingerprint: string | null
  evaluatedAt: Date
  satisfiedAt: Date | null
}

export interface AtomicContextPreparedRequirementPage {
  records: readonly AtomicContextPreparedRequirementRecord[]
  totalCount: number
}

export interface AtomicContextRepository {
  resolveReadableSubject(input: {
    tenantId: string
    userId: string
    objectRefId: string
  }): Promise<AtomicContextSubjectRecord | undefined>
  resolveReadableSubjects?(input: {
    tenantId: string
    userId: string
    objectRefIds: readonly string[]
  }): Promise<ReadonlyMap<string, AtomicContextSubjectRecord>>
  readPreparedRequirements(input: {
    tenantId: string
    objectRefId: string
    limit: number
  }): Promise<AtomicContextPreparedRequirementPage>
  readPreparedRequirementsForSubjects?(input: {
    tenantId: string
    objectRefIds: readonly string[]
    limit: number
  }): Promise<ReadonlyMap<string, AtomicContextPreparedRequirementPage>>
  /**
   * Which of `refs` the acting user may read. A mail row is readable when it lies in one of the
   * user's own active mailboxes; no mail statement is issued when there is none. An asset or asset
   * version is readable when it is not a mail attachment, or when it is one whose parent email is in
   * those mailboxes; asset refs are resolved even without an acting user or an active mailbox, so a
   * workspace document never depends on the reader having mail.
   */
  readActorEmailSourceAccess(input: {
    tenantId: string
    userId: string
    refs: readonly AtomicContextEmailSourceRef[]
  }): Promise<AtomicContextEmailSourceAccess>
  resolveMailOriginSender?(input: { tenantId: string; userId: string; email: string }): Promise<string>
}

/**
 * Mail belongs to one workspace user: `integration_account.user_id` owns the mailbox and every
 * `email_message` / `email_thread` / `email_attachment` row carries the user it was ingested for.
 * An Atomic Context read runs for the acting user, so a subject or a unit lineage ref of one of
 * these types is readable only when it lies in one of that user's own active mailboxes. Every other
 * object type keeps its tenant semantics.
 */
export const ATOMIC_CONTEXT_EMAIL_OBJECT_TYPES = [
  'email_message',
  'email_thread',
  'email_attachment',
] as const

export type AtomicContextEmailObjectType = (typeof ATOMIC_CONTEXT_EMAIL_OBJECT_TYPES)[number]

/**
 * A DAM asset ingested from a mail attachment belongs to the parent email's mailbox owner. Refs of
 * these types are only conditionally mail-scoped: an asset that is not a mail attachment keeps its
 * tenant semantics, so they are resolved rather than withheld by type.
 */
export const ATOMIC_CONTEXT_MAIL_ASSET_OBJECT_TYPES = ['asset', 'asset_version'] as const

export type AtomicContextMailAssetObjectType =
  (typeof ATOMIC_CONTEXT_MAIL_ASSET_OBJECT_TYPES)[number]

export type AtomicContextMailScopedObjectType =
  | AtomicContextEmailObjectType
  | AtomicContextMailAssetObjectType

export interface AtomicContextEmailSourceRef {
  objectType: AtomicContextMailScopedObjectType
  objectId: string
}

export interface AtomicContextEmailSourceAccess {
  /** Active mailboxes the acting user owns in this tenant. */
  activeMailboxCount: number
  /** `emailSourceKey` of every requested ref the acting user may read. */
  readable: ReadonlySet<string>
}

/** Units withheld because their lineage reads mail outside the acting user's own mailboxes. */
export const EMAIL_UNITS_OUTSIDE_ACTOR_MAILBOXES = 'EMAIL_UNITS_OUTSIDE_ACTOR_MAILBOXES_WITHHELD'
/**
 * Units withheld because the acting user has no active mailbox at all. Not evidence that no such
 * email-derived unit exists.
 */
export const EMAIL_UNITS_NO_ACTIVE_MAILBOX = 'EMAIL_UNITS_WITHHELD_ACTOR_HAS_NO_ACTIVE_MAILBOX'

export function isAtomicContextEmailObjectType(
  objectType: string
): objectType is AtomicContextEmailObjectType {
  return (ATOMIC_CONTEXT_EMAIL_OBJECT_TYPES as readonly string[]).includes(objectType)
}

export function isAtomicContextMailScopedObjectType(
  objectType: string
): objectType is AtomicContextMailScopedObjectType {
  return (
    isAtomicContextEmailObjectType(objectType) ||
    (ATOMIC_CONTEXT_MAIL_ASSET_OBJECT_TYPES as readonly string[]).includes(objectType)
  )
}

/** What is marked private is for its owner, whatever kind of object it is. For mail the mailbox decides
 * (readActorEmailSourceAccess), and a person's own object is recognized by its ID. */
function privateToAnother(row: { object_type: string; visibility_scope: string; owner_user_id: string | null }, actorUserId: string): boolean {
  return row.visibility_scope === 'scope' && Boolean(row.owner_user_id) && row.owner_user_id !== actorUserId &&
    row.object_type !== 'user' && !isAtomicContextEmailObjectType(row.object_type)
}

/** Two kinds are marked private and still not decided by their owner: a chat opened to the workspace, and a file that
 * came with a mail, where the mailbox decides like for the mail itself. */
type ExemptKind = 'chat' | 'file'
const exemptKind = (objectType: string): ExemptKind | null => objectType.startsWith('chat_') ? 'chat'
  : (ATOMIC_CONTEXT_MAIL_ASSET_OBJECT_TYPES as readonly string[]).includes(objectType) ? 'file' : null
/** Asked only when a reader meets private objects of somebody else. */
async function readExemptObjects(db: Kysely<Database>, tenantId: string, kind: ExemptKind, objectRefIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (kind === 'chat') return readOpenedChatObjects(db, tenantId, objectRefIds)
  if (!objectRefIds.length) return new Set()
  const { rows } = await sql<{ id: string }>`
    SELECT ref.id FROM public.object_ref ref
    LEFT JOIN public.asset_versions version ON ref.object_type = 'asset_version' AND version.id = ref.object_id
    WHERE ref.tenant_id = ${tenantId}::uuid AND ref.id = ANY(${[...objectRefIds]}::uuid[]) AND ref.object_type IN ('asset', 'asset_version')
      AND ${mailAttachmentAssetPredicate(sql`coalesce(version.asset_id, ref.object_id)`, tenantId)}`.execute(db)
  return new Set(rows.map(row => row.id.toLowerCase()))
}

export function emailSourceKey(ref: { objectType: string; objectId: string }): string {
  return `${ref.objectType}:${ref.objectId.toLowerCase()}`
}

type AtomicContextPageScope = (
  assertions: readonly AtomicUnitHydratedAssertion[]
) => Promise<(assertion: AtomicUnitHydratedAssertion) => string | undefined>

export interface AtomicContextViewReader {
  currentContextBySubject?(input: AtomicUnitCurrentContextSubjectsInput):
    Promise<ReadonlyMap<string, AtomicUnitCurrentContextResult>>
  currentContext(input: {
    snapshot?: AtomicReadSnapshot
    tenantId: string
    userId?: string
    sourceState?: AtomicContextSourceState
    scopePage?: AtomicContextPageScope
    workspaceKey: string
    subjects: readonly AtomicObjectRef[]
    exactUnitIds?: readonly string[]
    exactMailSources?: readonly ExactMailSource[]
    labelKeys?: readonly string[]
    profileSelection: AtomicContextProfileContract['selection']
    limit: number
    after?: string
  }): Promise<AtomicUnitCurrentContextResult>
  historicalEvents?(input: {
    tenantId: string
    userId?: string
    sourceState?: AtomicContextSourceState
    scopePage?: AtomicContextPageScope
    workspaceKey: string
    subjects: readonly AtomicObjectRef[]
    exactUnitIds?: readonly string[]
    exactMailSources?: readonly ExactMailSource[]
    labelKeys?: readonly string[]
    limit: number
    after?: string
  }): Promise<AtomicUnitHistoricalContextResult>
}

/** One server-owned assembly scope for coverage and optional transaction-local reads. */
export interface AtomicContextCoverageScope {
  readonly tenantId: string
  readonly userId: string
  sourceCoverage?: Promise<SemanticSourceCoverageSnapshot>
  readonly completenessBatch?: AtomicCompletenessBatch
  readonly snapshot?: AtomicReadSnapshot
  /** Private to one complete ChatNoteService read. Keep full relation semantics for wake reads. */
  readonly notebook?: {
    heads: AtomicReadSnapshot
    pages: Map<string | undefined, AtomicContextResponseV2>
  }
  /** Exact receipt target; only narrows the view, never grants source authority. */
  readonly exactUnitIds?: readonly string[]
  /** The owner-decision receipt consumer uses assertions and cursors only. */
  readonly receiptMode?: 'owner-decision'
  readonly exactMailSources?: readonly ExactMailSource[]
}

export type AtomicContextPartsCoverageScope = AtomicContextCoverageScope & { snapshot: AtomicReadSnapshot }

export interface AtomicContextReader {
  read(
    input: AtomicContextReadInput,
    coverageScope?: AtomicContextCoverageScope
  ): Promise<AtomicContextResponse | undefined>
}

export interface AtomicContextV2Reader {
  readV2(
    input: AtomicContextReadInput,
    coverageScope?: AtomicContextCoverageScope
  ): Promise<AtomicContextResponseV2 | undefined>
  readV2Parts?(
    input: AtomicContextPartsReadInput,
    coverageScope: AtomicContextPartsCoverageScope
  ): Promise<Record<string, AtomicContextResponseV2 | undefined>>
  readV2ExactSubjects?(
    input: AtomicContextSubjectsReadInput,
    coverageScope: AtomicContextCoverageScope,
    exactUnitIdsBySubject: ReadonlyMap<string, readonly string[]>
  ): Promise<ReadonlyMap<string, AtomicContextResponseV2 | undefined>>
  readV2Subjects?(
    input: AtomicContextSubjectsReadInput,
    coverageScope?: AtomicContextCoverageScope
  ): Promise<ReadonlyMap<string, AtomicContextKnownMemoryPage | undefined>>
}

interface AtomicContextCurrentRead {
  readonly relationUnits: readonly AtomicUnitContextEntry[]
  readonly response: AtomicContextResponse
  readonly currentSourceHash: string
}

// A malformed or oversized page used to make only that subject unavailable.
// Keep the rest of an exact read usable. Database failures still abort the batch.
function unavailableExactSubject(error: unknown): undefined {
  if (error instanceof AtomicContextContractError || error instanceof z.ZodError) return undefined
  throw error
}

export class AtomicContextService implements AtomicContextReader, AtomicContextV2Reader {
  constructor(
    private readonly view: AtomicContextViewReader,
    private readonly repository: AtomicContextRepository,
    private readonly clock: () => Date = () => new Date(),
    private readonly sourceCoverage?: SemanticSourceCoverageReader,
    private readonly completeness?: AtomicRequirementCompletenessReader,
    private readonly relations?: SemanticUnitRelationView,
    private readonly readCurrentContextPage?: KyselyAtomicUnitPersistenceAdapter['readCurrentContextPage'],
    /** The connection behind these readers; a registered read snapshot runs each identical read once. */
    private readonly db?: object
  ) {}

  private readOnce<T>(name: string, inputs: unknown, read: () => Promise<T>): Promise<T> {
    return readOncePerSnapshot(this.db, snapshotReadKey(`AtomicContextService.${name}`, inputs), read)
  }

  async read(
    input: AtomicContextReadInput,
    coverageScope?: AtomicContextCoverageScope
  ): Promise<AtomicContextResponse | undefined> {
    const context = await this.readV2(input, coverageScope)
    return context ? toAtomicContextV1(context) : undefined
  }

  /** Chat first pages share authorization reads within their existing read snapshot. */
  async readV2Parts(
    input: AtomicContextPartsReadInput,
    coverageScope: AtomicContextPartsCoverageScope
  ): Promise<Record<string, AtomicContextResponseV2 | undefined>> {
    const { tenant_id, user_id, object_ref_id, limit, source_state, parts } = atomicContextPartsReadInputSchema.parse(input)
    const parsed: ParsedContextInput = { tenant_id, user_id, object_ref_id, limit, source_state, profile: 'current' }
    const timingPrefix = `${currentStepDatabaseScopeProducer()}.atomic_context`
    const profile = getAtomicContextProfileContract(parsed.profile, this.clock())
    const partEntries = Object.entries(parts).map(([name, labelKeys]) =>
      [name, { ...parsed, label_keys: labelKeys }] as const)
    if (!partEntries.length) return {}

    const subject = await timeStepAwait(`${timingPrefix}.subject`,
      () => this.readContextSubject(parsed, coverageScope.snapshot))
    if (!subject) return Object.fromEntries(partEntries.map(([name]) => [name, undefined]))

    const [access, preparedPage, sourceCoverage] = await Promise.all([
      this.readPartsMailboxAccess(parsed, coverageScope, subject.ref, profile, Object.values(parts), timingPrefix),
      this.readPreparedPage(parsed, coverageScope.snapshot, timingPrefix),
      timeStepAwait(`${timingPrefix}.source_coverage`, () => this.readSourceCoverage(parsed, coverageScope)),
    ])
    const partViews = []
    for (const [name, part] of partEntries) {
      const view = await this.readCurrentView(part, coverageScope, subject.ref, profile, timingPrefix, { access })
      partViews.push({ name, part, view })
    }
    const confirmedSubject = await timeStepAwait(`${timingPrefix}.subject_recheck`,
      () => this.readSubject(parsed, coverageScope.snapshot))
    if (!confirmedSubject) return Object.fromEntries(partEntries.map(([name]) => [name, undefined]))

    const currentParts = []
    for (const { name, part, view } of partViews) {
      const currentRead = await this.buildCurrentRead(part, profile, coverageScope, subject, confirmedSubject,
        view, preparedPage, sourceCoverage)
      currentParts.push({ name, part, currentRead, unitIds: relationUnitIds(currentRead.response) })
    }

    const relationParts = await timeStepAwait(`${timingPrefix}.relations`, async () => {
      const unitIds = currentParts.filter(({ unitIds }) => decorateContext(parsed, coverageScope, unitIds))
        .flatMap(part => part.unitIds)
      // Chat snapshots ask for transition-based relation limits only. Each part still projects
      // its own rows, including transitions that name its units as the superseding units.
      const transitions = await this.relations?.readTransitions({ tenantId: parsed.tenant_id, unitIds },
        pageTransitions(currentParts.map(part => part.currentRead), unitIds))
      return Promise.all(currentParts.map(({ part, unitIds, currentRead }) =>
        this.readRelations(part, coverageScope, confirmedSubject.ref.objectRefId, unitIds,
          currentRead.response.unit_set_hash, transitions)))
    })
    return Object.fromEntries(await Promise.all(currentParts.map(async ({ name, part, currentRead, unitIds }, index) => [
      name, await this.finishV2(part, currentRead, emptyHistoricalContext(), coverageScope, unitIds,
        () => Promise.resolve(relationParts[index])),
    ] as const)))
  }

  /** Current pages for independent subjects, preserving each subject's own cursor and coverage. */
  async readV2Subjects(
    input: AtomicContextSubjectsReadInput,
    coverageScope?: AtomicContextCoverageScope
  ): Promise<ReadonlyMap<string, AtomicContextKnownMemoryPage | undefined>> {
    const currents = await this.readCurrentSubjects(atomicContextSubjectsReadInputSchema.parse(input), coverageScope)
    return new Map([...currents].map(([id, current]) => {
      const response = current?.response
      return [id, response && {
        status: response.status,
        units: response.units,
        continuation_ref: response.continuation_ref,
        coverage: { continuation_available: response.coverage.continuation_available },
      }] as const
    }))
  }

  /** Exact stored heads retain the full V2 relation and completeness projections per subject. */
  async readV2ExactSubjects(
    input: AtomicContextSubjectsReadInput,
    coverageScope: AtomicContextCoverageScope,
    exactUnitIdsBySubject: ReadonlyMap<string, readonly string[]>
  ): Promise<ReadonlyMap<string, AtomicContextResponseV2 | undefined>> {
    const request = atomicContextSubjectsReadInputSchema.parse(input)
    const { subjects, ...actor } = request
    const currents = await this.readCurrentSubjects(request, coverageScope, exactUnitIdsBySubject)
    const results = new Map<string, AtomicContextResponseV2 | undefined>(
      subjects.map(subject => [subject.object_ref_id.toLowerCase(), undefined]))
    const pages = [...currents].flatMap(([id, current]) =>
      current ? [{ id, current, unitIds: relationUnitIds(current.response) }] : [])
    const populated = pages.filter(page => page.unitIds.length > 0)
    const timingPrefix = `${currentStepDatabaseScopeProducer()}.atomic_context`
    const objectRefIds = populated.map(page => page.id)
    const relations = populated.length ? await timeStepAwait(`${timingPrefix}.relations`, async () =>
      this.relations?.relationsByPage(actor.tenant_id, objectRefIds, populated.map(page => page.unitIds), false,
        pageTransitions(populated.map(page => page.current), populated.flatMap(page => page.unitIds)))) : undefined
    const relationBySubject = new Map(populated.map(({ id }, index) => [id, relations?.[index]]))
    const completenessBatch = { tenantId: actor.tenant_id, objectRefIds }
    for (const { id, current, unitIds } of pages) {
      const parsed = { ...actor, object_ref_id: id, profile: 'current' as const, source_state: 'active' as const }
      const scope = { ...coverageScope, exactUnitIds: exactUnitIdsBySubject.get(id) ?? [], completenessBatch }
      results.set(id, await this.finishV2(parsed, current, emptyHistoricalContext(), scope, unitIds,
        async () => relationBySubject.get(id)).catch(unavailableExactSubject))
    }
    return results
  }

  private async readCurrentSubjects(
    input: z.output<typeof atomicContextSubjectsReadInputSchema>,
    coverageScope?: AtomicContextCoverageScope,
    exactUnitIdsBySubject?: ReadonlyMap<string, readonly string[]>
  ): Promise<ReadonlyMap<string, AtomicContextCurrentRead | undefined>> {
    const { subjects, ...actor } = input
    if (!subjects.length) return new Map()
    const resolveSubjects = this.repository.resolveReadableSubjects?.bind(this.repository)
    const readPrepared = this.repository.readPreparedRequirementsForSubjects?.bind(this.repository)
    const readViews = this.view.currentContextBySubject?.bind(this.view)
    if (!resolveSubjects || !readPrepared || !readViews) {
      throw new AtomicContextContractError('Atomic Context grouped current reads are unavailable from this reader.')
    }

    const timingPrefix = `${currentStepDatabaseScopeProducer()}.atomic_context`
    const requestedIds = subjects.map(subject => subject.object_ref_id.toLowerCase())
    const actorScope = { tenantId: actor.tenant_id, userId: actor.user_id }
    const visible = await timeStepAwait(`${timingPrefix}.subject`, () =>
      resolveSubjects({ ...actorScope, objectRefIds: requestedIds }))
    const subjectAccess = await timeStepAwait(`${timingPrefix}.subject_mailbox_access`, () =>
      this.readEmailSourceAccess(actor, [...visible.values()].map(({ ref }) => ref)))
    const readable = [...visible.values()].filter(({ ref }) =>
      !subjectAccess || !lineageWithheld([ref], subjectAccess))
    const results = new Map<string, AtomicContextCurrentRead | undefined>(
      requestedIds.map(id => [id, undefined] as const))
    if (!readable.length) return results

    const objectRefIds = readable.map(({ ref }) => ref.objectRefId)
    const afterBySubject = new Map(subjects.flatMap(({ object_ref_id, after }) =>
      after ? [[object_ref_id.toLowerCase(), after] as const] : []))
    const parsed: ParsedContextInput = {
      ...actor,
      object_ref_id: objectRefIds[0]!,
      profile: 'current',
      source_state: 'active',
    }
    const profile = getAtomicContextProfileContract(parsed.profile, this.clock())
    const [views, prepared, sourceCoverage] = await Promise.all([
      timeStepAwait(`${timingPrefix}.current_view`, () => readViews({
        ...currentContextScope(parsed, undefined, readable.map(({ ref }) => ref), profile),
        limit: parsed.limit,
        afterBySubject,
        exactUnitIdsBySubject,
        sourceState: exactUnitIdsBySubject ? 'all' : parsed.source_state,
        scopePages: this.scopeContextPages(parsed, timingPrefix),
      })),
      timeStepAwait(`${timingPrefix}.prepared_requirements`, () => readPrepared({
        tenantId: actorScope.tenantId, objectRefIds, limit: MAX_PREPARED_REQUIREMENTS,
      })),
      timeStepAwait(`${timingPrefix}.source_coverage`, () => this.readSourceCoverage(parsed, coverageScope)),
    ])
    const confirmed = await timeStepAwait(`${timingPrefix}.subject_recheck`, () =>
      resolveSubjects({ ...actorScope, objectRefIds }))
    for (const subject of readable) {
      const id = subject.ref.objectRefId
      const currentSubject = confirmed.get(id)
      if (!currentSubject) continue
      const view = views.get(id)
      if (!view?.sourceScopeApplied) {
        throw new AtomicContextContractError('Atomic Context omitted a scoped subject page.')
      }
      const scope = exactUnitIdsBySubject
        ? { ...actorScope, exactUnitIds: exactUnitIdsBySubject.get(id) ?? [] } : undefined
      const current = this.buildCurrentRead({ ...parsed, object_ref_id: id }, profile, scope,
        subject, currentSubject, view, prepared.get(id) ?? { records: [], totalCount: 0 }, sourceCoverage)
      results.set(id, await (exactUnitIdsBySubject ? current.catch(unavailableExactSubject) : current))
    }
    return results
  }

  async readV2(
    input: AtomicContextReadInput,
    coverageScope?: AtomicContextCoverageScope
  ): Promise<AtomicContextResponseV2 | undefined> {
    const timingPrefix = `${currentStepDatabaseScopeProducer()}.atomic_context`
    const parsed = atomicContextReadInputSchema.parse(input)
    const profile = getAtomicContextProfileContract(parsed.profile, this.clock())
    const labelKeys = profileLabelKeys(profile, parsed.label_keys)
    if (coverageScope?.notebook) {
      const { pages } = coverageScope.notebook
      if (!pages.has(parsed.after)) {
        const group = []
        let pageInput = parsed
        // Advance the original scan, including filtered heads and its visible overhang.
        // Only admitted ids from the resulting logical pages participate in relation reads.
        do {
          const current = await this.readV1(pageInput, coverageScope)
          if (!current) return undefined
          group.push({ pageInput, current, unitIds: relationUnitIds(current.response) })
          const next = current.response.continuation_ref
          if (!current.response.coverage.continuation_available || !next) break
          if (pageInput.after && next <= pageInput.after) throw new Error('CHAT_NOTE_CONTINUATION_UNAVAILABLE')
          pageInput = { ...parsed, after: next }
        } while (group.length * parsed.limit < MAX_PAGE_SIZE * 3)
        const relations = await timeStepAwait(`${timingPrefix}.relations`, async () =>
          this.relations?.relationsByPage(parsed.tenant_id, parsed.object_ref_id,
            group.map(page => page.unitIds), Boolean(coverageScope.snapshot),
            pageTransitions(group.map(page => page.current), group.flatMap(page => page.unitIds))))
        for (const [index, page] of group.entries()) {
          pages.set(page.pageInput.after, await this.finishV2(page.pageInput, page.current,
            emptyHistoricalContext(), coverageScope, page.unitIds, async () => relations?.[index]))
        }
      }
      const result = pages.get(parsed.after)
      pages.delete(parsed.after)
      return result
    }
    const currentRead = await this.readV1(parsed, coverageScope)
    if (!currentRead) return undefined
    const current = currentRead.response
    const subject = current.subject_refs[0]
    const unscopedHistorical = await (this.view.historicalEvents && profile.profile === 'timeline'
      ? this.view.historicalEvents({
          tenantId: parsed.tenant_id,
          userId: parsed.user_id,
          sourceState: coverageScope?.exactUnitIds ? 'all' : parsed.source_state,
          scopePage: this.scopeContextPage(parsed),
          workspaceKey: TENANT_WORKSPACE_KEY,
          subjects: [
            {
              objectRefId: subject.object_ref_id,
              objectType: subject.object_type as AtomicObjectRef['objectType'],
              objectId: subject.object_id,
            },
          ],
          labelKeys,
          exactMailSources: coverageScope?.exactMailSources,
          exactUnitIds: coverageScope?.exactUnitIds,
          limit: parsed.limit,
          after: parsed.events_after,
        })
      : emptyHistoricalContext())
    let historical = unscopedHistorical
    if (!historical.sourceScopeApplied) {
      const linked = scopeLinkedUserSubjectHistory(historical, parsed.object_ref_id, parsed.user_id)
      historical = scopeHistoricalToMailboxes(
        linked,
        await this.readEmailSourceAccess(parsed, linked.events.flatMap(event => assertionLineage(event.assertion)))
      )
    }

    const unitIds = relationUnitIds(current, historical)
    return this.finishV2(parsed, currentRead, historical, coverageScope, unitIds,
      () => timeStepAwait(`${timingPrefix}.relations`,
        () => this.readRelations(parsed, coverageScope, subject.object_ref_id, unitIds,
          current.unit_set_hash, pageTransitions([currentRead], unitIds, historical))))
  }

  private async readRelations(
    parsed: ParsedContextInput,
    coverageScope: AtomicContextCoverageScope | undefined,
    objectRefId: string,
    unitIds: readonly string[],
    unitSetHash: string,
    transitions?: Awaited<ReturnType<SemanticUnitRelationView['readTransitions']>>
  ) {
    if (!decorateContext(parsed, coverageScope, unitIds) || !this.relations) return undefined
    const input = {
      tenantId: parsed.tenant_id,
      unitIds,
      objectRefId,
      limitationsOnly: Boolean(coverageScope?.snapshot),
      transitions,
    }
    return this.readOnce('readRelations', { ...input, unitSetHash, userId: parsed.user_id, profile: parsed.profile,
      sourceState: parsed.source_state, exactUnitIds: coverageScope?.exactUnitIds,
      exactMailSources: coverageScope?.exactMailSources, receiptMode: coverageScope?.receiptMode },
    () => this.relations!.relations(input))
  }

  private async finishV2(
    parsed: ParsedContextInput,
    currentRead: AtomicContextCurrentRead,
    historical: AtomicUnitHistoricalContextResult,
    coverageScope: AtomicContextCoverageScope | undefined,
    unitIds: readonly string[],
    readRelations: () => Promise<SemanticUnitRelationResult | undefined>
  ): Promise<AtomicContextResponseV2> {
    const timingPrefix = `${currentStepDatabaseScopeProducer()}.atomic_context`
    const current = currentRead.response
    const subject = current.subject_refs[0]
    const [verdict, relationResult] = await Promise.all([
      timeStepAwait(`${timingPrefix}.completeness`, async () => {
        if (!decorateContext(parsed, coverageScope, unitIds)) return undefined
        const target = {tenantId: parsed.tenant_id, objectRefId: subject.object_ref_id,
          currentSourceHash: currentRead.currentSourceHash}
        const batch = coverageScope?.tenantId === parsed.tenant_id && coverageScope.userId === parsed.user_id
          ? coverageScope.completenessBatch : undefined
        const key = snapshotReadKey('completeness', { ...target, userId: parsed.user_id, batch })
        const read = async () => this.completeness?.projectObject(target, batch)
        return isRegisteredReadSnapshot(this.db) ? readOncePerSnapshot(this.db, key, read)
          : atomicSnapshotRead(coverageScope?.snapshot, key, read)
      }),
      readRelations(),
    ])
    const relations = relationResult ? mapRelations(relationResult) : undefined

    const historicalSenders = await this.mailOriginSenders(
      parsed,
      historical.events.flatMap(event => [...event.assertion.sources, ...event.assertion.evidence])
    )
    let contractRejectedHistoricalEventCount = 0
    const events = historical.events.flatMap((event) => {
      const assertion = mapAssertion(event.assertion, historicalSenders)
      if (!assertion) {
        contractRejectedHistoricalEventCount += 1
        return []
      }
      return [
        {
          event_id: event.eventId,
          event_type: 'historical_assertion' as const,
          observed_at: event.observedAt.toISOString(),
          assertion,
        },
      ]
    })
    const historicalOmittedCount = historical.omittedCount + contractRejectedHistoricalEventCount
    const limitations = [
      ...current.limitations,
      ...historical.limitations,
      ...(historicalOmittedCount > 0 ? ['HISTORICAL_EVENTS_OMITTED'] : []),
      ...(contractRejectedHistoricalEventCount > 0 ? ['HISTORICAL_EVENTS_CONTRACT_REJECTED'] : []),
      ...(verdict?.limitations ?? []),
      ...(relations?.section.limitations ?? []),
    ]
    const historicalPartial =
      historical.coverage.state !== 'complete' || contractRejectedHistoricalEventCount > 0
    const response: AtomicContextResponseV2 = {
      schema: 'sara.atomic-context-result.v2',
      status: historicalPartial && current.status === 'success' ? 'partial' : current.status,
      subject_refs: current.subject_refs,
      current: {
        units: current.units,
        contradictions: current.contradictions,
      },
      events,
      coverage: {
        ...current.coverage,
        historical_event_count: events.length,
        scanned_event_count: historical.coverage.scannedEventCount,
        omitted_event_count:
          historical.coverage.omittedEventCount + contractRejectedHistoricalEventCount,
        other_historical_source_state_count: historical.coverage.otherSourceStateCount ?? 0,
        other_source_state_count:
          (current.coverage.other_source_state_count ?? 0) + (historical.coverage.otherSourceStateCount ?? 0),
      },
      freshness: current.freshness,
      missing_source_state: current.missing_source_state,
      omissions: {
        ...current.omissions,
        historical_event_count: historicalOmittedCount,
      },
      omitted_count: current.omitted_count + historicalOmittedCount,
      continuation_ref: current.continuation_ref,
      events_continuation_ref: historical.continuationRef ?? null,
      unit_set_hash: stableHash('atomic-context-unit-set-v2', {
        current: current.unit_set_hash,
        events: events.map(event => assertionRevision(event.assertion)),
        otherHistoricalSourceStateCount: historical.coverage.otherSourceStateCount ?? 0,
      }),
      prepared_generation: current.prepared_generation,
      ...(verdict ? { completeness: mapCompleteness(verdict) } : {}),
      ...(relations ? { relations: relations.section } : {}),
      limitations: [...new Set(limitations)],
    }
    const validated = atomicContextResponseV2Schema.parse(response)
    if (Buffer.byteLength(JSON.stringify(validated), 'utf8') > MAX_RESPONSE_BYTES) {
      throw new AtomicContextContractError('Atomic Context response exceeded its bounded size.')
    }
    return validated
  }

  /** Access for the mail refs in `lineage`, or undefined when it names no mail at all. */
  private async readEmailSourceAccess(
    parsed: Pick<ParsedContextInput, 'tenant_id' | 'user_id'>,
    lineage: readonly AtomicObjectRef[]
  ): Promise<AtomicContextEmailSourceAccess | undefined> {
    const refs = new Map<string, AtomicContextEmailSourceRef>()
    for (const ref of lineage) {
      if (!isAtomicContextMailScopedObjectType(ref.objectType)) continue
      refs.set(emailSourceKey(ref), { objectType: ref.objectType, objectId: ref.objectId })
    }
    if (refs.size === 0) return undefined
    const input = { tenantId: parsed.tenant_id, userId: parsed.user_id, refs: [...refs.values()] }
    return this.readOnce('readEmailSourceAccess', { ...input, refs: [...refs.keys()].sort() },
      () => this.repository.readActorEmailSourceAccess(input))
  }

  private scopeContextPage(
    parsed: ParsedContextInput,
    timingPrefix?: string,
    shared?: { access: AtomicContextEmailSourceAccess | undefined }
  ): AtomicContextPageScope {
    const scopePages = this.scopeContextPages(parsed, timingPrefix, shared)
    return async assertions => {
      const deny = await scopePages(assertions)
      return assertion => deny(assertion, parsed.object_ref_id)
    }
  }

  private scopeContextPages(
    parsed: Pick<ParsedContextInput, 'tenant_id' | 'user_id'>,
    timingPrefix?: string,
    shared?: { access: AtomicContextEmailSourceAccess | undefined }
  ): AtomicUnitCurrentContextSubjectsInput['scopePages'] {
    return async (assertions) => {
      const readAccess = () => this.readEmailSourceAccess(parsed, assertions.flatMap(assertionLineage))
      const access = shared ? shared.access : await (timingPrefix
        ? timeStepAwait(`${timingPrefix}.lineage_mailbox_access`, readAccess)
        : readAccess())
      return (assertion, subjectRefId) => {
        if (!linkedUserSubjectAllowed(assertion.unit.subject, subjectRefId, parsed.user_id)) {
          return 'SOURCE_POLICY_FILTERED'
        }
        if (access && lineageWithheld(assertionLineage(assertion), access)) {
          return mailboxScopeLimitation(access)
        }
        return undefined
      }
    }
  }

  private async mailOriginSenders(
    parsed: z.infer<typeof atomicContextReadInputSchema>,
    sources: readonly AtomicUnitSourceAddress[]
  ): Promise<ReadonlyMap<string, string>> {
    const resolve = this.repository.resolveMailOriginSender?.bind(this.repository)
    if (!resolve) return new Map()
    const addresses = new Set(sources.flatMap(source =>
      source.sourceState === 'no_longer_available' &&
      source.object.objectType.startsWith('email_') && source.sourceOrigin?.sender
        ? [source.sourceOrigin.sender] : []))
    return new Map(await Promise.all([...addresses].map(async (email) => [email, await resolve({
      tenantId: parsed.tenant_id, userId: parsed.user_id, email,
    })] as const)))
  }

  private readSourceCoverage(
    input: AtomicContextReadInput,
    scope?: AtomicContextCoverageScope
  ): Promise<SemanticSourceCoverageSnapshot> {
    if (scope && (scope.tenantId !== input.tenant_id || scope.userId !== input.user_id)) {
      throw new Error('Atomic Context coverage scope does not match this read.')
    }
    const read = () => this.sourceCoverage
      ? this.readOnce('readSourceCoverage', { tenantId: input.tenant_id },
        () => this.sourceCoverage!.readTenant({ tenantId: input.tenant_id }))
      : Promise.resolve({ forcePartial: false, stale: false, limitations: [] })
    // Aggregate caveats share the assembly scope. Mailbox and lineage checks still run per page.
    return scope ? (scope.sourceCoverage ??= read()) : read()
  }

  private async readPartsMailboxAccess(
    parsed: ParsedContextInput,
    scope: AtomicContextCoverageScope,
    subject: AtomicObjectRef,
    profile: AtomicContextProfileContract,
    parts: readonly string[][],
    timingPrefix: string
  ) {
    const readPage = this.readCurrentContextPage
    if (!readPage) throw new AtomicContextContractError('Atomic Context parts require the current head reader.')
    const labelKeys = parts.every(labels => labels.length > 0) ? [...new Set(parts.flat())] : undefined
    const query = { ...currentContextScope(parsed, scope, [subject], profile), sourceState: 'all' as const,
      labelKeys, limit: MAX_PAGE_SIZE }
    return this.readOnce('readPartsMailboxAccess', { ...query, snapshot: query.snapshot?.labelKeys }, async () => {
      const lineage = await timeStepAwait(`${timingPrefix}.current_view`, () => this.readCurrentContextLineage(query, readPage))
      return timeStepAwait(`${timingPrefix}.lineage_mailbox_access`, () => this.readEmailSourceAccess(parsed, lineage))
    })
  }

  private async readCurrentContextLineage(
    query: CurrentContextQuery,
    readPage: NonNullable<AtomicContextService['readCurrentContextPage']>
  ) {
    // The existing snapshot partitions the shared head and hydration read by label.
    // Read candidate lineage before the views so mailbox denial can affect each scan normally.
    const lineage = new Map<string, AtomicObjectRef>()
    let after: string | null = null
    let linkedScope: CurrentContextQuery['linkedScope']
    do {
      const page = await readPage({ ...query, after: after ?? undefined, linkedScope })
      for (const { row, omissionReason } of page.entries) {
        if (!row || omissionReason) continue
        for (const ref of [row, ...(row.contestedAssertions ?? [])].flatMap(assertionLineage)) {
          if (isAtomicContextMailScopedObjectType(ref.objectType)) lineage.set(emailSourceKey(ref), ref)
        }
      }
      linkedScope = page.linkedScope
      after = page.next
    } while (after)
    return [...lineage.values()]
  }

  private readSubject(parsed: ParsedContextInput, snapshot?: AtomicReadSnapshot) {
    const key = `subject:${parsed.tenant_id}:${parsed.user_id}:${parsed.object_ref_id}`
    const input = { tenantId: parsed.tenant_id, userId: parsed.user_id, objectRefId: parsed.object_ref_id }
    const read = () => this.repository.resolveReadableSubject(input)
    return isRegisteredReadSnapshot(this.db) ? this.readOnce('readSubject', input, read)
      : atomicSnapshotRead(snapshot, key, read)
  }

  private readContextSubject(parsed: ParsedContextInput, snapshot?: AtomicReadSnapshot) {
    return this.readOnce('readContextSubject',
      { tenantId: parsed.tenant_id, userId: parsed.user_id, objectRefId: parsed.object_ref_id },
      () => this.readContextSubjectFresh(parsed, snapshot))
  }

  private async readContextSubjectFresh(parsed: ParsedContextInput, snapshot?: AtomicReadSnapshot) {
    const subject = await this.readSubject(parsed, snapshot)
    if (!subject) return undefined
    // Mail and mail-derived asset subjects outside this actor's mailbox answer like missing subjects.
    if (isAtomicContextMailScopedObjectType(subject.ref.objectType)) {
      const access = await this.repository.readActorEmailSourceAccess({
        tenantId: parsed.tenant_id,
        userId: parsed.user_id,
        refs: [{ objectType: subject.ref.objectType, objectId: subject.ref.objectId }],
      })
      if (!access.readable.has(emailSourceKey(subject.ref))) return undefined
    }
    return subject
  }

  private readPreparedPage(parsed: ParsedContextInput, snapshot: AtomicReadSnapshot | undefined, timingPrefix: string) {
    const input = { tenantId: parsed.tenant_id, objectRefId: parsed.object_ref_id, limit: MAX_PREPARED_REQUIREMENTS }
    const key = snapshotReadKey('prepared', { ...input, userId: parsed.user_id })
    const read = () => this.repository.readPreparedRequirements(input)
    return timeStepAwait(`${timingPrefix}.prepared_requirements`, () => isRegisteredReadSnapshot(this.db)
      ? readOncePerSnapshot(this.db, key, read) : atomicSnapshotRead(snapshot, key, read))
  }

  private async readCurrentView(
    parsed: ParsedContextInput,
    coverageScope: AtomicContextCoverageScope | undefined,
    subject: AtomicObjectRef,
    profile: AtomicContextProfileContract,
    timingPrefix: string,
    sharedAccess?: { access: AtomicContextEmailSourceAccess | undefined }
  ) {
    // A shared access object comes from the caller's own read; only self-contained views are keyed.
    if (sharedAccess || coverageScope?.notebook) return this.readCurrentViewFresh(parsed, coverageScope, subject, profile, timingPrefix, sharedAccess)
    const scope = currentContextScope(parsed, coverageScope, [subject], profile)
    return this.readOnce('readCurrentView', { ...scope, snapshot: scope.snapshot?.labelKeys,
      receiptMode: coverageScope?.receiptMode, limit: parsed.limit, after: parsed.after },
    () => this.readCurrentViewFresh(parsed, coverageScope, subject, profile, timingPrefix))
  }

  private async readCurrentViewFresh(
    parsed: ParsedContextInput,
    coverageScope: AtomicContextCoverageScope | undefined,
    subject: AtomicObjectRef,
    profile: AtomicContextProfileContract,
    timingPrefix: string,
    sharedAccess?: { access: AtomicContextEmailSourceAccess | undefined }
  ) {
    const view = await timeStepAwait(`${timingPrefix}.current_view`, () => this.view.currentContext({
      ...currentContextScope(parsed, coverageScope, [subject], profile),
      scopePage: this.scopeContextPage(parsed, timingPrefix, sharedAccess),
      limit: parsed.limit,
      after: parsed.after,
    }))
    if (view.sourceScopeApplied) return view
    const linked = scopeLinkedUserSubjectCurrent(view, parsed.object_ref_id, parsed.user_id)
    const access = sharedAccess ? sharedAccess.access : await timeStepAwait(
      `${timingPrefix}.lineage_mailbox_access`,
      () => this.readEmailSourceAccess(parsed, linked.units.flatMap(entryLineage))
    )
    return scopeCurrentViewToMailboxes(linked, access)
  }

  private async readV1(
    input: AtomicContextReadInput,
    coverageScope?: AtomicContextCoverageScope
  ): Promise<AtomicContextCurrentRead | undefined> {
    const timingPrefix = `${currentStepDatabaseScopeProducer()}.atomic_context`
    const parsed = atomicContextReadInputSchema.parse(input)
    const profile = getAtomicContextProfileContract(parsed.profile, this.clock())
    const snapshot = coverageScope?.snapshot
    const subject = await timeStepAwait(`${timingPrefix}.subject`, () => this.readContextSubject(parsed, snapshot))
    if (!subject) return undefined
    const [view, preparedPage, sourceCoverage] = await Promise.all([
      this.readCurrentView(parsed, coverageScope, subject.ref, profile, timingPrefix),
      this.readPreparedPage(parsed, snapshot, timingPrefix),
      timeStepAwait(`${timingPrefix}.source_coverage`, () => this.readSourceCoverage(parsed, coverageScope)),
    ])
    const confirmedSubject = await timeStepAwait(`${timingPrefix}.subject_recheck`, () => this.readSubject(parsed, snapshot))
    if (!confirmedSubject) return undefined
    return this.buildCurrentRead(parsed, profile, coverageScope, subject, confirmedSubject, view, preparedPage, sourceCoverage)
  }

  private async buildCurrentRead(
    parsed: ParsedContextInput,
    profile: AtomicContextProfileContract,
    coverageScope: AtomicContextCoverageScope | undefined,
    subject: AtomicContextSubjectRecord,
    confirmedSubject: AtomicContextSubjectRecord,
    view: AtomicUnitCurrentContextResult,
    preparedPage: AtomicContextPreparedRequirementPage,
    sourceCoverage: SemanticSourceCoverageSnapshot
  ): Promise<AtomicContextCurrentRead> {
    const labelKeys = profileLabelKeys(profile, parsed.label_keys)
    const subjectChangedDuringRead =
      confirmedSubject.sourceHash !== subject.sourceHash ||
      confirmedSubject.sourceVersion !== subject.sourceVersion

    const profileView = selectProfileEntries(profile, labelKeys, view.units)
    const currentSenders = await this.mailOriginSenders(parsed, profileView.units.flatMap(entry => [
      ...entry.sources, ...entry.evidence,
      ...entry.contestedAssertions.flatMap(assertion => [...assertion.sources, ...assertion.evidence]),
    ]))
    let contractRejectedHeadCount = 0
    let contractRejectedAssertionCount = 0
    const currentUnits: AtomicContextResponse['units'] = []
    const contradictions: AtomicContextResponse['contradictions'] = []
    for (const entry of profileView.units) {
      if (entry.head.exposureState === 'active' && entry.unit && entry.assessment) {
        const assertion = mapAssertion({
          unit: entry.unit,
          sourceState: entry.sourceState,
          sourcesAvailable: entry.sourcesAvailable,
          sourcesTotal: entry.sourcesTotal,
          assessment: entry.assessment,
          authorizationSnapshotHash: entry.authorizationSnapshotHash,
          sources: entry.sources,
          evidence: entry.evidence,
        }, currentSenders)
        if (!assertion) {
          contractRejectedHeadCount += 1
          continue
        }
        currentUnits.push({ head: mapHead(entry), assertion })
        continue
      }
      if (entry.head.exposureState !== 'contested' || !entry.head.contradictionGroupId) {
        contractRejectedHeadCount += 1
        continue
      }
      let rejectedAssertions = 0
      const assertions = entry.contestedAssertions.flatMap((assertion) => {
        const mapped = mapAssertion(assertion, currentSenders)
        if (!mapped) rejectedAssertions += 1
        return mapped ? [mapped] : []
      })
      contractRejectedAssertionCount += rejectedAssertions
      if (!hasReadableContradiction(assertions.length, entry)) {
        contractRejectedHeadCount += 1
        continue
      }
      contradictions.push({
        contradiction_group_id: entry.head.contradictionGroupId,
        head: mapHead(entry),
        assertions,
        omitted_assertion_count: entry.contestedOmittedCount + rejectedAssertions,
        inactive_assertion_count: entry.inactiveAssertionCount ?? 0,
        ...(entry.activeAssertionCount ? { active_assertion_count: entry.activeAssertionCount } : {}),
      })
    }

    const prepared = mapPreparedGeneration(preparedPage, confirmedSubject.sourceHash)
    const limitations = [...view.limitations, ...sourceCoverage.limitations]
    if (profileView.omittedHeadCount + profileView.omittedAssertionCount > 0) {
      limitations.push('PROFILE_SELECTION_FILTERED')
    }
    const contractRejectedCount = contractRejectedHeadCount + contractRejectedAssertionCount
    if (contractRejectedCount > 0) limitations.push('CONTRACT_VALUE_REJECTED')
    if (prepared.state === 'missing') limitations.push('PREPARED_GENERATION_MISSING')
    else if (prepared.state !== 'current') limitations.push('PREPARED_GENERATION_NOT_CURRENT')
    for (const requirement of prepared.requirements) {
      if (requirement.failure_reason) {
        limitations.push(preparedFailureDisclosure(requirement.failure_reason))
      }
    }
    if (prepared.omitted_count > 0) limitations.push('PREPARED_REQUIREMENTS_OMITTED')
    if (subjectChangedDuringRead) limitations.push('SOURCE_CHANGED_DURING_READ')
    const omittedTotal =
      view.omittedCount +
      contractRejectedCount +
      profileView.omittedHeadCount +
      profileView.omittedAssertionCount
    const baseFreshnessState = contextFreshnessState(view, prepared.state, subjectChangedDuringRead)
    const freshnessState =
      sourceCoverage.stale && baseFreshnessState !== 'unknown' ? 'stale' : baseFreshnessState
    const status = contextStatus({
      view,
      preparedState: prepared.state,
      returnedCount: currentUnits.length + contradictions.length,
      contractRejectedCount:
        contractRejectedCount + profileView.omittedHeadCount + profileView.omittedAssertionCount,
      forcePartial: subjectChangedDuringRead || sourceCoverage.forcePartial,
    })
    const boundedLimitations = [...new Set(limitations)]
    const response: AtomicContextResponse = {
      schema: 'sara.atomic-context-result.v1',
      status,
      subject_refs: [mapObjectRef(confirmedSubject.ref)],
      units: currentUnits,
      contradictions,
      coverage: {
        status: coverageStatus(status),
        scanned_head_count: view.coverage.scannedHeadCount,
        source_state: coverageScope?.exactUnitIds ? 'all' : parsed.source_state,
        other_source_state_count: view.coverage.otherSourceStateCount ?? 0,
        returned_head_count: currentUnits.length + contradictions.length,
        current_unit_count: currentUnits.length,
        contradiction_count: contradictions.length,
        evidence_ref_count: countEvidenceRefs(currentUnits, contradictions),
        omitted_head_count:
          view.coverage.omittedHeadCount + contractRejectedHeadCount + profileView.omittedHeadCount,
        omitted_assertion_count:
          view.coverage.contestedAssertionOmittedCount +
          contractRejectedAssertionCount +
          profileView.omittedAssertionCount,
        continuation_available: Boolean(view.continuationRef),
        scan_bound_reached: view.coverage.scanBoundReached,
        prepared_requirements: prepared.requirements,
        missing_sources: missingSources(view),
        limitations: boundedLimitations,
      },
      freshness: {
        state: freshnessState,
        basis: 'source_version_and_prepared_generation',
        latest_head_updated_at: view.freshness.latestHeadUpdatedAt?.toISOString() ?? null,
        oldest_source_observed_at: view.freshness.oldestSourceObservedAt?.toISOString() ?? null,
      },
      missing_source_state: view.missingSourceState,
      omissions: {
        total_count: omittedTotal,
        policy_filtered_count: view.coverage.sourcePolicyFilteredCount,
        missing_source_count: view.coverage.missingSourceCount,
        lineage_bound_exceeded_count: view.coverage.lineageBoundExceededCount,
        incomplete_head_count: view.coverage.incompleteHeadCount,
        invalid_contradiction_count: view.coverage.invalidContradictionCount,
        contract_rejected_count: contractRejectedCount,
        contract_rejected_head_count: contractRejectedHeadCount,
        contract_rejected_assertion_count: contractRejectedAssertionCount,
        contested_assertion_count:
          view.coverage.contestedAssertionOmittedCount +
          contractRejectedAssertionCount +
          profileView.omittedAssertionCount,
      },
      omitted_count: omittedTotal,
      continuation_ref: view.continuationRef ?? null,
      unit_set_hash: currentUnitSetHash(
        currentUnits,
        contradictions,
        coverageScope?.exactUnitIds ? 'all' : parsed.source_state,
        view.coverage.otherSourceStateCount ?? 0
      ),
      prepared_generation: prepared,
      limitations: boundedLimitations,
    }
    const validated = atomicContextResponseSchema.parse(response)
    if (Buffer.byteLength(JSON.stringify(validated), 'utf8') > MAX_RESPONSE_BYTES) {
      throw new AtomicContextContractError('Atomic Context response exceeded its bounded size.')
    }
    return { response: validated, currentSourceHash: confirmedSubject.sourceHash, relationUnits: profileView.units }
  }
}

function currentContextScope(
  parsed: ParsedContextInput,
  scope: AtomicContextCoverageScope | undefined,
  subjects: readonly AtomicObjectRef[],
  profile: AtomicContextProfileContract,
) {
  return {
    tenantId: parsed.tenant_id,
    userId: parsed.user_id,
    workspaceKey: TENANT_WORKSPACE_KEY,
    subjects,
    exactMailSources: scope?.exactMailSources,
    exactUnitIds: scope?.exactUnitIds,
    snapshot: scope?.notebook?.heads ?? scope?.snapshot,
    labelKeys: profileLabelKeys(profile, parsed.label_keys),
    profileSelection: profile.selection,
    sourceState: scope?.exactUnitIds ? 'all' as const : parsed.source_state,
  }
}

function emptyHistoricalContext(): AtomicUnitHistoricalContextResult {
  return {
    schema: 'sara.atomic-unit-historical-context-result.v1',
    events: [],
    omittedCount: 0,
    coverage: {
      state: 'complete',
      scannedEventCount: 0,
      returnedEventCount: 0,
      omittedEventCount: 0,
      scanBoundReached: false,
    },
    freshness: { state: 'unknown' },
    limitations: [],
  }
}

function relationUnitIds(current: AtomicContextResponse, historical?: AtomicUnitHistoricalContextResult) {
  return [...new Set([
    ...current.units.map(entry => entry.assertion.unit_id),
    ...current.contradictions.flatMap(group => group.assertions.map(assertion => assertion.unit_id)),
    ...(historical?.events.map(event => event.assertion.unit.id) ?? []),
  ])]
}

function decorateContext(
  parsed: ParsedContextInput,
  scope: AtomicContextCoverageScope | undefined,
  unitIds: readonly string[]
) {
  const ownerDecisionReceipt = scope?.receiptMode === 'owner-decision' &&
    scope.tenantId === parsed.tenant_id && scope.userId === parsed.user_id &&
    (scope.exactUnitIds?.length ?? 0) > 0
  // Whole-object completeness or relations cannot admit a missing exact receipt target.
  return !ownerDecisionReceipt && (!scope?.exactUnitIds || unitIds.length > 0)
}

function assertionRevision(assertion: z.infer<typeof unitSchema>) {
  return [assertion.unit_id, assertion.source_state, assertion.sources_available, assertion.authorization_snapshot_hash]
}

function currentUnitSetHash(
  units: AtomicContextResponse['units'],
  contradictions: AtomicContextResponse['contradictions'],
  sourceState: AtomicContextSourceState,
  otherSourceStateCount: number
): string {
  return stableHash('atomic-context-unit-set-v1', {
    sourceState,
    current: units.map(({ assertion }) => assertionRevision(assertion)),
    contradictions: contradictions.map(group => ({
      group: group.contradiction_group_id,
      assertions: group.assertions.map(assertionRevision),
      inactiveAssertionCount: group.inactive_assertion_count,
      activeAssertionCount: group.active_assertion_count,
    })),
    otherSourceStateCount,
  })
}

export function toAtomicContextV1(response: AtomicContextResponseV2): AtomicContextResponse {
  const omittedHistorical = response.events.length + response.omissions.historical_event_count
  const limitations = [
    ...new Set([
      ...response.limitations,
      ...(omittedHistorical > 0 ? ['HISTORICAL_EVENTS_NOT_INCLUDED_IN_V1'] : []),
      // v1 has no relations section; the downgrade only says so when something was actually lost.
      ...((response.relations?.entries.length ?? 0) > 0 ? ['RELATIONS_NOT_INCLUDED_IN_V1'] : []),
    ]),
  ]
  const otherSourceStateCount = (response.coverage.other_source_state_count ?? 0) -
    (response.coverage.other_historical_source_state_count ?? 0)
  const coverage = {
    status: response.coverage.status,
    scanned_head_count: response.coverage.scanned_head_count,
    source_state: response.coverage.source_state,
    other_source_state_count: otherSourceStateCount,
    returned_head_count: response.coverage.returned_head_count,
    current_unit_count: response.coverage.current_unit_count,
    contradiction_count: response.coverage.contradiction_count,
    evidence_ref_count: response.coverage.evidence_ref_count,
    omitted_head_count: response.coverage.omitted_head_count,
    omitted_assertion_count: response.coverage.omitted_assertion_count,
    continuation_available: response.coverage.continuation_available,
    scan_bound_reached: response.coverage.scan_bound_reached,
    prepared_requirements: response.coverage.prepared_requirements,
    missing_sources: response.coverage.missing_sources,
    limitations: response.coverage.limitations,
  }
  const omissions = {
    total_count: response.omissions.total_count,
    policy_filtered_count: response.omissions.policy_filtered_count,
    missing_source_count: response.omissions.missing_source_count,
    lineage_bound_exceeded_count: response.omissions.lineage_bound_exceeded_count,
    incomplete_head_count: response.omissions.incomplete_head_count,
    invalid_contradiction_count: response.omissions.invalid_contradiction_count,
    contract_rejected_count: response.omissions.contract_rejected_count,
    contract_rejected_head_count: response.omissions.contract_rejected_head_count,
    contract_rejected_assertion_count: response.omissions.contract_rejected_assertion_count,
    contested_assertion_count: response.omissions.contested_assertion_count,
  }
  return atomicContextResponseSchema.parse({
    schema: 'sara.atomic-context-result.v1',
    status: response.status,
    subject_refs: response.subject_refs,
    units: response.current.units,
    contradictions: response.current.contradictions,
    coverage: {
      ...coverage,
      current_unit_count: response.current.units.length,
      contradiction_count: response.current.contradictions.length,
      limitations,
    },
    freshness: response.freshness,
    missing_source_state: response.missing_source_state,
    omissions: {
      ...omissions,
      total_count: response.omitted_count,
    },
    omitted_count: response.omitted_count,
    continuation_ref: response.continuation_ref,
    unit_set_hash: currentUnitSetHash(
      response.current.units, response.current.contradictions,
      response.coverage.source_state ?? 'active', otherSourceStateCount
    ),
    prepared_generation: response.prepared_generation,
    limitations,
  })
}

function mapCompleteness(verdict: AtomicCompletenessVerdict): z.infer<typeof completenessSchema> {
  return {
    state: verdict.state,
    conditions: { ...verdict.conditions },
    bounded: verdict.bounded,
    limitations: [...verdict.limitations],
  }
}

function mapRelations(result: SemanticUnitRelationResult): {
  readonly section: z.infer<typeof relationsSchema>
} {
  const entries: z.infer<typeof relationEntrySchema>[] = []
  let rejected = 0
  for (const entry of result.entries) {
    const parsed = relationEntrySchema.safeParse({
      relation_class: entry.relationClass,
      owner: entry.owner,
      unit_id: entry.unitId,
      related_unit_id: entry.relatedUnitId,
      related_object_ref_id: entry.relatedObjectRefId,
      reason_code: entry.reasonCode,
      observed_at: isoTimestamp(entry.observedAt),
    })
    if (!parsed.success) {
      rejected += 1
      continue
    }
    entries.push(parsed.data)
  }
  const limitations = new Set(result.limitations)
  if (rejected > 0) limitations.add('RELATIONS_CONTRACT_REJECTED')
  const omittedCount = result.coverage.omittedCount + rejected
  return {
    section: {
      schema: result.schema,
      entries,
      coverage: {
        state:
          result.coverage.state === 'complete' && omittedCount > 0
            ? 'partial'
            : result.coverage.state,
        scanned_count: result.coverage.scannedCount,
        returned_count: entries.length,
        omitted_count: omittedCount,
      },
      limitations: [...limitations].sort(),
    },
  }
}

function isoTimestamp(value: Date): string | null {
  return Number.isFinite(value.getTime()) ? value.toISOString() : null
}

function profileLabelKeys(
  profile: AtomicContextProfileContract,
  requested: readonly string[] | undefined
): readonly string[] | undefined {
  if (!profile.labelKeys) return requested
  if (!requested) return profile.labelKeys
  const requestedSet = new Set(requested)
  const selected = profile.labelKeys.filter((labelKey) => requestedSet.has(labelKey))
  return selected.length > 0 ? selected : [NO_MATCH_PROFILE_LABEL]
}

function selectProfileEntries(
  profile: AtomicContextProfileContract,
  labelKeys: readonly string[] | undefined,
  entries: readonly AtomicUnitContextEntry[]
): {
  readonly units: readonly AtomicUnitContextEntry[]
  readonly omittedHeadCount: number
  readonly omittedAssertionCount: number
} {
  const selected: AtomicUnitContextEntry[] = []
  let omittedHeadCount = 0
  let omittedAssertionCount = 0
  const selectedLabels = labelKeys ? new Set(labelKeys) : null
  for (const entry of entries) {
    if (
      !profile.selection.exposureStates.includes(
        entry.head.exposureState as 'active' | 'contested'
      ) ||
      (selectedLabels && !selectedLabels.has(entry.head.key.labelKey)) ||
      (profile.selection.updatedSince &&
        entry.head.updatedAt.getTime() < profile.selection.updatedSince.getTime())
    ) {
      omittedHeadCount += 1
      continue
    }
    if (!profile.selection.requiresEvidence) {
      selected.push(entry)
      continue
    }
    if (entry.head.exposureState === 'active') {
      if (entry.evidence.length > 0) selected.push(entry)
      else omittedHeadCount += 1
      continue
    }
    const assertions = entry.contestedAssertions.filter(
      (assertion) => assertion.evidence.length > 0
    )
    const filteredCount = entry.contestedAssertions.length - assertions.length
    if (!hasReadableContradiction(assertions.length, entry)) {
      omittedHeadCount += 1
      omittedAssertionCount += entry.contestedAssertions.length
      continue
    }
    omittedAssertionCount += filteredCount
    selected.push({
      ...entry,
      contestedAssertions: assertions,
      contestedUnits: assertions.map((assertion) => assertion.unit),
      contestedOmittedCount: entry.contestedOmittedCount + filteredCount,
    })
  }
  if (profile.resultOrder === 'newest_first') {
    selected.sort(
      (left, right) =>
        right.head.updatedAt.getTime() - left.head.updatedAt.getTime() ||
        left.head.key.headKeyHash.localeCompare(right.head.key.headKeyHash)
    )
  }
  return { units: selected, omittedHeadCount, omittedAssertionCount }
}

function hasReadableContradiction(count: number, entry: AtomicUnitContextEntry): boolean {
  return count > 0 && count + (entry.inactiveAssertionCount ?? 0) + (entry.activeAssertionCount ?? 0) >= 2
}

export class AtomicContextContractError extends Error {
  readonly code = 'ATOMIC_CONTEXT_CONTRACT_FAILED'

  constructor(message: string) {
    super(message)
    this.name = 'AtomicContextContractError'
  }
}

const preparedRequirementColumns = [
  'profile_key', 'lane_id', 'lane_variant', 'lane_version', 'generation_number',
  'state', 'freshness_status', 'readiness_status', 'failure_code', 'blocker_code',
  'policy_status', 'source_hash', 'output_fingerprint', 'evaluated_at', 'satisfied_at',
] as const

function mapPreparedRequirementRow(
  row: Pick<Database['prepared_object_requirement'], typeof preparedRequirementColumns[number]>
): AtomicContextPreparedRequirementRecord {
  return {
    profileKey: row.profile_key,
    laneId: row.lane_id,
    laneVariant: row.lane_variant,
    laneVersion: row.lane_version,
    generationNumber: row.generation_number,
    state: row.state,
    freshnessStatus: row.freshness_status,
    readinessStatus: row.readiness_status,
    // Keep provider errors and arbitrary state details out of preparation metadata.
    failureCode: safePreparedFailureReason({
      readinessStatus: row.readiness_status,
      failureCode: row.failure_code,
      blockerCode: row.blocker_code,
    }),
    policyStatus: row.policy_status,
    sourceHash: row.source_hash.toLowerCase(),
    outputFingerprint: row.output_fingerprint,
    evaluatedAt: row.evaluated_at,
    satisfiedAt: row.satisfied_at,
  }
}

export class KyselyAtomicContextRepository implements AtomicContextRepository {
  constructor(private readonly db: Kysely<Database>) {}

  readableSubject(row: { id: string; object_type: string; object_id: string; source_hash: string;
    source_version: unknown; visibility_scope: string; no_ai_usage: boolean; deleted_at: unknown; updated_at: Date
    owner_user_id: string | null } | undefined,
    actorUserId: string, openedChats: ReadonlySet<string>): AtomicContextSubjectRecord | undefined {
    if (!row || row.deleted_at || row.no_ai_usage || !['tenant', 'scope'].includes(row.visibility_scope)) return undefined
    if (row.object_type === 'user' && row.object_id !== actorUserId) return undefined
    if (privateToAnother(row, actorUserId) && !openedChats.has(row.id.toLowerCase())) return undefined
    return { ref: { objectRefId: row.id, objectType: row.object_type as AtomicObjectRef['objectType'], objectId: row.object_id },
      sourceHash: row.source_hash.toLowerCase(), sourceVersion: String(row.source_version), updatedAt: row.updated_at }
  }

  /** Same canonical subject authority as the single read, for one exact invocation population. */
  async resolveReadableSubjects(input: { tenantId: string; userId: string; objectRefIds: readonly string[] }): Promise<Map<string, AtomicContextSubjectRecord>> {
    if (!input.objectRefIds.length) return new Map()
    const rows = await readSourceAdmissionObjectSnapshots(this.db, input.tenantId, input.objectRefIds)
    const closed = rows.filter(row => privateToAnother(row, input.userId))
    const [chats, files] = await Promise.all((['chat', 'file'] as const).map(kind =>
      readExemptObjects(this.db, input.tenantId, kind, closed.filter(row => exemptKind(row.object_type) === kind).map(row => row.id))))
    const opened = new Set([...chats!, ...files!])
    const result = new Map<string, AtomicContextSubjectRecord>()
    for (const row of rows) { const subject = this.readableSubject(row, input.userId, opened); if (subject) result.set(row.id.toLowerCase(), subject) }
    return result
  }

  async resolveReadableSubject(input: {
    tenantId: string
    userId: string
    objectRefId: string
  }): Promise<AtomicContextSubjectRecord | undefined> {
    return (await this.resolveReadableSubjects({ ...input, objectRefIds: [input.objectRefId] })).get(input.objectRefId.toLowerCase())
  }

  async readPreparedRequirements(input: {
    tenantId: string
    objectRefId: string
    limit: number
  }): Promise<AtomicContextPreparedRequirementPage> {
    const query = this.currentPreparedRequirements(input.tenantId).where('object_ref_id', '=', input.objectRefId)
    if (input.limit === 0) {
      const row = await query.select(({ fn }) => fn.countAll<string>().as('count')).executeTakeFirst()
      return { records: [], totalCount: Number(row?.count ?? 0) }
    }
    const rows = await query
      .select(preparedRequirementColumns)
      .select(sql<string>`count(*) over ()`.as('total_count'))
      .orderBy('generation_number', 'desc')
      .orderBy('profile_key', 'asc')
      .limit(Math.min(input.limit, MAX_PREPARED_REQUIREMENTS))
      .execute()
    return {
      records: rows.map(mapPreparedRequirementRow),
      totalCount: Number(rows[0]?.total_count ?? 0),
    }
  }

  async readPreparedRequirementsForSubjects(input: {
    tenantId: string
    objectRefIds: readonly string[]
    limit: number
  }): Promise<ReadonlyMap<string, AtomicContextPreparedRequirementPage>> {
    const pages = new Map<string, { records: AtomicContextPreparedRequirementRecord[]; totalCount: number }>()
    if (!input.objectRefIds.length) return pages
    const ranked = this.currentPreparedRequirements(input.tenantId)
      .where('object_ref_id', 'in', [...input.objectRefIds])
      .select(['object_ref_id', ...preparedRequirementColumns])
      .select([
        sql<number>`row_number() over (partition by object_ref_id order by generation_number desc, profile_key asc)`.as('position'),
        sql<string>`count(*) over (partition by object_ref_id)`.as('total_count'),
      ])
    const rows = await this.db.selectFrom(ranked.as('ranked')).selectAll()
      .where('position', '<=', Math.min(input.limit, MAX_PREPARED_REQUIREMENTS))
      .orderBy('position')
      .execute()
    for (const row of rows) {
      const page = pages.get(row.object_ref_id) ?? { records: [], totalCount: Number(row.total_count) }
      page.records.push(mapPreparedRequirementRow(row))
      pages.set(row.object_ref_id, page)
    }
    return pages
  }

  private currentPreparedRequirements(tenantId: string) {
    return this.db.selectFrom('prepared_object_requirement')
      .where('tenant_id', '=', tenantId)
      .where('requirement_key', '=', 'atomic_units')
      .where('is_current', '=', true)
  }

  async resolveMailOriginSender(input: { tenantId: string; userId: string; email: string }): Promise<string> {
    const { ContactReadGatewayService } = await import('../retrieval/ContactReadGatewayService')
    const result = await new ContactReadGatewayService(this.db).byEmail({ ...input, count: 2 })
    return result.contacts.length === 1 && result.resolution.outcome === 'unambiguous' &&
      result.resolution.matched_person_count === 1 && !result.coverage.has_more
      ? result.contacts[0]!.ref : input.email
  }

  async readActorEmailSourceAccess(input: {
    tenantId: string
    userId: string
    refs: readonly AtomicContextEmailSourceRef[]
  }): Promise<AtomicContextEmailSourceAccess> {
    // Without a usable acting user no mail row is readable, but asset refs are still resolved: an
    // asset that is not a mail attachment stays readable, so no workspace document is refused.
    const userId = UUID_PATTERN.test(input.userId) ? input.userId.toLowerCase() : null
    // A ref whose id is not a row id cannot name a readable mail row or attachment version. An asset
    // id that no row names cannot be a mail attachment either, so it keeps tenant semantics.
    const idsByType = new Map<AtomicContextMailScopedObjectType, string[]>()
    const readable = new Set<string>()
    for (const ref of input.refs) {
      if (!UUID_PATTERN.test(ref.objectId)) {
        if (ref.objectType === 'asset') readable.add(emailSourceKey(ref))
        continue
      }
      const ids = idsByType.get(ref.objectType) ?? []
      ids.push(ref.objectId.toLowerCase())
      idsByType.set(ref.objectType, ids)
    }
    const readAccess = async (trx: Kysely<Database>) => {
      // Distinct lineage checks in one registered read-only snapshot share the account list.
      // Every mail and attachment lookup still checks its own refs against that list.
      const owned = userId
        ? await readOncePerSnapshot(trx, snapshotReadKey('AtomicContextService.activeMailboxes', {
            tenantId: input.tenantId, userId,
          }), () => sql<{ id: string }>`
            SELECT ia.id
            FROM public.integration_account ia
            WHERE ia.tenant_id = ${input.tenantId}::uuid
              AND ${mailboxReadAccountPredicate('ia', userId, false)}
            ORDER BY ia.id
          `.execute(trx))
        : { rows: [] as { id: string }[] }
      const ownedAccountIds = [...new Set(owned.rows.map((row) => String(row.id).toLowerCase()))]
      const owner = userId && ownedAccountIds.length > 0 ? userId : null
      const arms = [...idsByType.entries()].flatMap(([objectType, ids]) => {
        if (objectType === 'asset' || objectType === 'asset_version') {
          return [mailAttachmentAssetArm(objectType, ids, input.tenantId, owner, ownedAccountIds)]
        }
        if (!owner) return []
        return [
          sql`
            SELECT ${objectType}::text AS object_type, mail.id::text AS object_id
            FROM ${sql.table(`public.${objectType}`)} mail
            WHERE mail.tenant_id = ${input.tenantId}::uuid
              AND mail.id = ANY(${uuidArray(ids)})
              AND mail.user_id = ${owner}::uuid
              AND mail.source_account_id = ANY(${uuidArray(ownedAccountIds)})
          `,
        ]
      })
      if (arms.length > 0) {
        const rows = await sql<{ object_type: string; object_id: string }>`${sql.join(
          arms,
          sql` UNION ALL `
        )}`.execute(trx)
        for (const row of rows.rows) {
          readable.add(emailSourceKey({ objectType: row.object_type, objectId: row.object_id }))
        }
      }
      return { activeMailboxCount: ownedAccountIds.length, readable }
    }
    return this.db.isTransaction ? readAccess(this.db) : this.db.transaction().execute(readAccess)
  }
}

const MAIL_ASSET_SOURCE_PARENT_TYPES = ['email_message', 'email_attachment'] as const

/**
 * True when `assetId` is a mail attachment by either server-owned provenance record: an
 * `email_attachment` row of the tenant links it, or an `asset_sources` row names an email parent.
 * Both arms are correlated per asset (never a tenant-wide list), and EXISTS is never NULL.
 */
export function mailAttachmentAssetPredicate(assetId: RawBuilder<unknown>, tenantId: string) {
  return sql<boolean>`(EXISTS (
    SELECT 1
    FROM public.email_attachment mail_attachment
    WHERE mail_attachment.tenant_id = ${tenantId}::uuid
      AND mail_attachment.asset_id = ${assetId}
  ) OR EXISTS (
    SELECT 1
    FROM public.asset_sources mail_asset_source
    WHERE mail_asset_source.asset_id = ${assetId}
      AND mail_asset_source.source_parent_type IN (${sql.join(
        MAIL_ASSET_SOURCE_PARENT_TYPES.map((type) => sql.lit(type))
      )})
  ))`
}

/**
 * True when a parent email of `assetId`, reached through any provenance link, lies in `owner`'s own
 * active mailboxes. Correlated per asset; the parent email is reached by its primary key.
 */
export function ownedMailAttachmentAssetPredicate(
  assetId: RawBuilder<unknown>,
  tenantId: string,
  owner: string,
  ownedAccountIds: readonly string[] | RawBuilder<unknown>
) {
  const ownedMessage = sql`owned_message.tenant_id = ${tenantId}::uuid
        AND owned_message.user_id = ${owner}::uuid
        AND owned_message.source_account_id = ANY(${Array.isArray(ownedAccountIds) ? uuidArray(ownedAccountIds) : ownedAccountIds})`
  return sql<boolean>`(EXISTS (
    SELECT 1
    FROM public.email_attachment owned_attachment
    JOIN public.email_message owned_message ON owned_message.id = owned_attachment.email_message_id
    WHERE owned_attachment.tenant_id = ${tenantId}::uuid
      AND owned_attachment.asset_id = ${assetId}
      AND ${ownedMessage}
  ) OR EXISTS (
    SELECT 1
    FROM public.asset_sources owned_source
    JOIN public.email_message owned_message ON owned_message.id = owned_source.source_parent_id
    WHERE owned_source.asset_id = ${assetId}
      AND owned_source.source_parent_type = 'email_message'
      AND ${ownedMessage}
  ) OR EXISTS (
    SELECT 1
    FROM public.asset_sources owned_source
    JOIN public.email_attachment parent_attachment ON parent_attachment.id = owned_source.source_parent_id
    JOIN public.email_message owned_message ON owned_message.id = parent_attachment.email_message_id
    WHERE owned_source.asset_id = ${assetId}
      AND owned_source.source_parent_type = 'email_attachment'
      AND parent_attachment.tenant_id = ${tenantId}::uuid
      AND ${ownedMessage}
  ))`
}

/**
 * The readable subset of asset or asset-version ids: a tenant asset that is not a mail attachment,
 * or one whose parent email is in the owner's own mailboxes. Without an owner no mail-attachment
 * asset qualifies. A version resolves through `asset_versions.asset_id`; one that resolves to no
 * tenant asset never qualifies. Local equivalent of the prepared-object read owner's
 * `mailAttachmentAssetAccessPredicate`.
 */
function mailAttachmentAssetArm(
  objectType: AtomicContextMailAssetObjectType,
  ids: readonly string[],
  tenantId: string,
  owner: string | null,
  ownedAccountIds: readonly string[]
) {
  const assetId = sql.ref('scoped_asset.id')
  const notMailAttachment = sql<boolean>`NOT ${mailAttachmentAssetPredicate(assetId, tenantId)}`
  const access = owner
    ? sql<boolean>`COALESCE((${notMailAttachment} OR ${ownedMailAttachmentAssetPredicate(
        assetId,
        tenantId,
        owner,
        ownedAccountIds
      )}), false)`
    : sql<boolean>`COALESCE(${notMailAttachment}, false)`
  const assetOf =
    objectType === 'asset'
      ? sql`scoped_asset.id = candidate.object_id`
      : sql`scoped_asset.id = (
          SELECT scoped_version.asset_id
          FROM public.asset_versions scoped_version
          WHERE scoped_version.id = candidate.object_id
        )`
  return sql`
    SELECT ${objectType}::text AS object_type, candidate.object_id::text AS object_id
    FROM unnest(${uuidArray(ids)}) AS candidate(object_id)
    JOIN public.assets scoped_asset
      ON ${assetOf}
     AND scoped_asset.tenant_id = ${tenantId}::uuid
    WHERE ${access}
  `
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function uuidArray(values: readonly string[]) {
  return sql`ARRAY[${sql.join(values.map((value) => sql`${value}`))}]::uuid[]`
}

function assertionLineage(assertion: {
  readonly sources: readonly AtomicUnitSourceAddress[]
  readonly evidence: readonly AtomicUnitEvidenceAddress[]
}): AtomicObjectRef[] {
  return [
    ...assertion.sources.filter(source => !source.nativeSourceMissing).map(source => source.object),
    ...assertion.evidence.filter(evidence => !evidence.nativeSourceMissing).map(evidence => evidence.object),
  ]
}

function entryLineage(entry: AtomicUnitContextEntry): AtomicObjectRef[] {
  return [
    ...assertionLineage(entry),
    ...entry.contestedAssertions.flatMap((assertion) => assertionLineage(assertion)),
  ]
}

function lineageWithheld(
  lineage: readonly AtomicObjectRef[],
  access: AtomicContextEmailSourceAccess
): boolean {
  return lineage.some(
    (ref) =>
      isAtomicContextMailScopedObjectType(ref.objectType) &&
      !access.readable.has(emailSourceKey(ref))
  )
}

function mailboxScopeLimitation(access: AtomicContextEmailSourceAccess): string {
  return access.activeMailboxCount === 0
    ? EMAIL_UNITS_NO_ACTIVE_MAILBOX
    : EMAIL_UNITS_OUTSIDE_ACTOR_MAILBOXES
}

/** Additional object assignments preserve the authority of an immutable personal subject. */
function linkedUserSubjectAllowed(subject: AtomicObjectRef, requestedObjectRefId: string, actorUserId: string): boolean {
  return subject.objectRefId === requestedObjectRefId || subject.objectType !== 'user' || subject.objectId === actorUserId
}

function scopeLinkedUserSubjectCurrent(
  view: AtomicUnitCurrentContextResult, requestedObjectRefId: string, actorUserId: string
): AtomicUnitCurrentContextResult {
  const units = view.units.filter(entry => linkedUserSubjectAllowed(entry.head.key.subject, requestedObjectRefId, actorUserId))
  const withheld = view.units.length - units.length
  if (!withheld) return view
  return { ...view, units, omittedCount: view.omittedCount + withheld,
    coverage: { ...view.coverage, state: 'partial', returnedHeadCount: units.length,
      omittedHeadCount: view.coverage.omittedHeadCount + withheld,
      sourcePolicyFilteredCount: view.coverage.sourcePolicyFilteredCount + withheld },
    limitations: [...view.limitations, 'SOURCE_POLICY_FILTERED'],
  }
}

function scopeLinkedUserSubjectHistory(
  history: AtomicUnitHistoricalContextResult, requestedObjectRefId: string, actorUserId: string
): AtomicUnitHistoricalContextResult {
  const events = history.events.filter(event => linkedUserSubjectAllowed(event.assertion.unit.subject, requestedObjectRefId, actorUserId))
  const withheld = history.events.length - events.length
  if (!withheld) return history
  return { ...history, events, omittedCount: history.omittedCount + withheld,
    coverage: { ...history.coverage, state: 'partial', returnedEventCount: events.length,
      omittedEventCount: history.coverage.omittedEventCount + withheld },
    limitations: [...history.limitations, 'SOURCE_POLICY_FILTERED'],
  }
}

/**
 * Withholds every current head whose lineage reads mail outside the acting user's own mailboxes.
 * A contested head keeps its readable assertions while at least two remain; otherwise it is
 * withheld whole, so no head, label or cardinality key derived from foreign mail survives.
 */
export function scopeCurrentViewToMailboxes(
  view: AtomicUnitCurrentContextResult,
  access: AtomicContextEmailSourceAccess | undefined
): AtomicUnitCurrentContextResult {
  if (!access) return view
  let withheldHeadCount = 0
  let withheldAssertionCount = 0
  const units = view.units.flatMap((entry) => {
    if (lineageWithheld(assertionLineage(entry), access)) {
      withheldHeadCount += 1
      return []
    }
    if (entry.contestedAssertions.length === 0) return [entry]
    const kept = entry.contestedAssertions.filter(
      (assertion) => !lineageWithheld(assertionLineage(assertion), access)
    )
    const dropped = entry.contestedAssertions.length - kept.length
    if (dropped === 0) return [entry]
    if (!hasReadableContradiction(kept.length, entry)) {
      withheldHeadCount += 1
      return []
    }
    withheldAssertionCount += dropped
    return [
      {
        ...entry,
        contestedAssertions: kept,
        contestedUnits: kept.map((assertion) => assertion.unit),
        contestedOmittedCount: entry.contestedOmittedCount + dropped,
      },
    ]
  })
  if (withheldHeadCount + withheldAssertionCount === 0) return view
  return {
    ...view,
    units,
    omittedCount: view.omittedCount + withheldHeadCount + withheldAssertionCount,
    coverage: {
      ...view.coverage,
      state: 'partial',
      returnedHeadCount: units.length,
      omittedHeadCount: view.coverage.omittedHeadCount + withheldHeadCount,
      sourcePolicyFilteredCount: view.coverage.sourcePolicyFilteredCount + withheldHeadCount,
      contestedAssertionOmittedCount:
        view.coverage.contestedAssertionOmittedCount + withheldAssertionCount,
    },
    limitations: [...view.limitations, mailboxScopeLimitation(access)],
  }
}

/** Withholds every historical event whose assertion reads mail outside the actor's mailboxes. */
export function scopeHistoricalToMailboxes(
  historical: AtomicUnitHistoricalContextResult,
  access: AtomicContextEmailSourceAccess | undefined
): AtomicUnitHistoricalContextResult {
  if (!access) return historical
  const events = historical.events.filter(
    (event) => !lineageWithheld(assertionLineage(event.assertion), access)
  )
  const withheld = historical.events.length - events.length
  if (withheld === 0) return historical
  return {
    ...historical,
    events,
    omittedCount: historical.omittedCount + withheld,
    coverage: {
      ...historical.coverage,
      state: 'partial',
      returnedEventCount: events.length,
      omittedEventCount: historical.coverage.omittedEventCount + withheld,
    },
    limitations: [...historical.limitations, mailboxScopeLimitation(access)],
  }
}

/**
 * Whether a source is admitted under the tenant's current admission rules.
 *
 * Exposed here because this file is already a reviewed cross-boundary consumer of Semantic Memory.
 * Callers that need the answer without becoming consumers themselves take this factory instead of
 * importing the admission owner, which keeps the F0 consumer allowlist unchanged.
 */
export function createSemanticSourceAdmissionProbe(
  db: Kysely<Database>
): (input: { tenantId: string; objectRefId: string }) => Promise<boolean> {
  const admission = createSemanticSourceAdmissionService(db)
  return async (input) => {
    const decision = await admission.read(input)
    // An unresolvable object is treated as still admitted: this probe gates a destructive
    // reassessment, so uncertainty must not be read as ineligibility.
    return decision ? decision.admitted : true
  }
}

type RuleRow = Parameters<typeof rowToRule>[0]
type DisclosureObject = AdmissionObjectRow & Pick<Selectable<Database['object_ref']>,
  'source_external_id' | 'source_kind' | 'creator_user_id' | 'updated_at'> & {
  opened: boolean
  mail_access: boolean
  thread_owner: string | null
  chat: SemanticSourceAdmissionChatSnapshot | null
  email: SemanticSourceAdmissionEmailSnapshot | null
  form: Selectable<Database['source_text_segment']> | null
}

export type DisclosurePage = { objects: DisclosureObject[]; rules: RuleRow[]; programs: ProgramRows }

/** Project only the receiver's current statement. The same admission service evaluates
 * the native facts, including rule precedence, sender matches and date windows. */
export function projectAtomicDisclosure(db: Kysely<Database>, actor: { tenantId: string; userId: string }, page: DisclosurePage,
  readChatProgramLineage: ReturnType<typeof import('../../ai-employees/canonical/runtime/chatMemoryPassWire').projectedProgramLineage>) {
  const repository = new KyselyAtomicContextRepository(db)
  const opened = new Set(page.objects.filter(row => row.opened).map(row => row.id))
  const objects = new Map<string, DisclosureObject>()
  const readableSubjects = new Map<string, AtomicContextSubjectRecord>()
  const readableMail = new Set<string>()
  const chats = new Map<string, SemanticSourceAdmissionChatSnapshot>()
  const threads = new Map<string, string>()
  for (const row of page.objects) {
    const subject = repository.readableSubject(row, actor.userId, opened)
    if (!subject) continue
    if (isAtomicContextMailScopedObjectType(row.object_type)) {
      if (!row.mail_access) continue
      readableMail.add(emailSourceKey(subject.ref))
    }
    readableSubjects.set(row.id, subject)
    objects.set(row.id, row)
    if (row.chat) chats.set(row.object_id, { ...row.chat, occurredAt: new Date(row.chat.occurredAt) })
    if (row.object_type === 'chat_thread' && row.thread_owner) threads.set(row.object_id, row.thread_owner)
  }
  let rules: ReturnType<typeof rowToRule>[] | undefined
  const admission = new SemanticSourceAdmissionService({
    async readCurrentRules() {
      return rules ??= page.rules.map(row => rowToRule({ ...row, created_at: new Date(row.created_at),
        history_start_at: row.history_start_at && new Date(row.history_start_at),
        history_end_at: row.history_end_at && new Date(row.history_end_at),
        retired_at: row.retired_at && new Date(row.retired_at) }))
    },
    async readObject({ objectRefId }) {
      const row = objects.get(objectRefId)
      return row && admissionObjectSnapshot(row)
    },
    async readChatSource({ messageId }) { return chats.get(messageId) },
    async readChatThreadOwner({ threadId }) { return threads.get(threadId) },
    async readEmailSource({ objectRefId }) {
      const email = objects.get(objectRefId)?.email
      if (!email) return
      return { ...email, occurredAt: email.occurredAt && new Date(email.occurredAt) }
    },
    async readOwnerFormSource({ tenantId, objectRefId }) {
      const row = objects.get(objectRefId)
      if (!row?.form) return
      const form = projectOwnerForm(tenantId, row, { ...row.form, created_at: new Date(row.form.created_at) })
      return form && { sourceVersion: String(form.revision), sourceHash: form.sourceHash }
    },
    // The program's own SDK still verifies any records it discloses under its original principal.
    readChatProgramLineage,
  }, { ignoreHistoryWindow: true })
  const snapshot = sourceDisclosureReader(db,
    { tenantId: actor.tenantId, userId: actor.userId, objectRefIds: [...objects.keys()] },
    { admission, readableSubjects, readableMail })
  return {
    readable: (id: string) => readableSubjects.has(id),
    async confirmed({ ref, version, hash, program }: { ref: string; version: string; hash: string; program: unknown }) {
      const current = await snapshot({ tenantId: actor.tenantId, userId: actor.userId, objectRefId: ref,
        ...(program == null ? {} : { policySnapshot: { chat_program: program } }) })
      return current && current.source_version === version && current.source_hash === hash
    },
  }
}

/** Current, fail-closed disclosure metadata; no source content or semantic resolution. */
export function createAtomicContextSourceDisclosureSnapshotReader(db: Kysely<Database>, batch?: {
  tenantId: string; userId: string; objectRefIds: readonly string[]
}) {
  return sourceDisclosureReader(db, batch)
}

function sourceDisclosureReader(db: Kysely<Database>, batch?: { tenantId: string; userId: string; objectRefIds: readonly string[] },
  page?: { admission: SemanticSourceAdmissionService; readableSubjects: Map<string, AtomicContextSubjectRecord>; readableMail: Set<string> }) {
  const ids = batch ? new Set(batch.objectRefIds.map(id => id.toLowerCase())) : undefined
  // Asked only for what a person is shown: finished knowledge and stored answers resting on it.
  const reading: AtomicContextAdmissionOptions = { ignoreHistoryWindow: true }
  const admission = page?.admission ?? (batch ? new SemanticSourceAdmissionService(createKyselySemanticSourceAdmissionReadRepository(db,
    { tenantId: batch.tenantId, objectRefIds: [...ids!] }), reading) : createSemanticSourceAdmissionService(db, reading))
  const repository = new KyselyAtomicContextRepository(db)
  let subjects: ReturnType<KyselyAtomicContextRepository['resolveReadableSubjects']> | undefined
  let mailAccess: ReturnType<KyselyAtomicContextRepository['readActorEmailSourceAccess']> | undefined
  const currentSubjects = () => subjects ??= page ? Promise.resolve(page.readableSubjects)
    : repository.resolveReadableSubjects({ ...batch!, objectRefIds: [...ids!] })
  type Snapshot = {
    object_ref_id: string; source_version: string; source_hash: string
    policy_revision: string; policy_hash: string
  } | null
  const read = async (input: { tenantId: string; userId: string; objectRefId: string; policySnapshot?: Readonly<Record<string, unknown>> }): Promise<Snapshot> => {
    try {
      if (!input.userId) return null
      const decision = await admission.read(batch ? { ...input, objectRefId: input.objectRefId.toLowerCase() } : input)
      if (!decision || decision.admitted !== true || !decision.policyRevision?.trim() || !decision.policyHash?.trim() ||
          !decision.object.sourceVersion?.trim() || !decision.object.sourceHash?.trim()) return null
      const subject = batch ? (await currentSubjects()).get(input.objectRefId.toLowerCase()) : await repository.resolveReadableSubject(input)
      if (!subject || subject.sourceVersion !== decision.object.sourceVersion ||
          subject.sourceHash !== decision.object.sourceHash) return null
      if (isAtomicContextMailScopedObjectType(subject.ref.objectType)) {
        const access = page ? { readable: page.readableMail } : batch ? await (mailAccess ??= currentSubjects().then(subjects => repository.readActorEmailSourceAccess({
          tenantId: batch.tenantId, userId: batch.userId,
          refs: [...subjects.values()].flatMap(subject => isAtomicContextMailScopedObjectType(subject.ref.objectType)
            ? [{objectType: subject.ref.objectType, objectId: subject.ref.objectId}] : []),
        }))) : await repository.readActorEmailSourceAccess({
          tenantId: input.tenantId, userId: input.userId, refs: [subject.ref],
        })
        if (!access.readable.has(emailSourceKey(subject.ref))) return null
      }
      return { object_ref_id: input.objectRefId, source_version: subject.sourceVersion,
        source_hash: subject.sourceHash, policy_revision: decision.policyRevision,
        policy_hash: decision.policyHash }
    } catch (error) {
      // Do not hide a failed transaction behind a missing disclosure snapshot.
      // Its owner needs the original conflict to roll back and retry safely.
      if (error && typeof error === 'object' && 'code' in error &&
          ['40001', '40P01', '25P02'].includes(String(error.code))) throw error
      return null
    }
  }
  const snapshots = new Map<string, Promise<Snapshot>>()
  return (input: { tenantId: string; userId: string; objectRefId: string; policySnapshot?: Readonly<Record<string, unknown>> }): Promise<Snapshot> => {
    if (!batch) return read(input)
    if (input.tenantId !== batch.tenantId || input.userId !== batch.userId || !ids!.has(input.objectRefId.toLowerCase())) return Promise.resolve(null)
    const id = input.objectRefId.toLowerCase()
    const key = input.policySnapshot?.chat_program !== undefined ? JSON.stringify([id, input.policySnapshot.chat_program]) : id
    if (!snapshots.has(key)) snapshots.set(key, read(input))
    return snapshots.get(key)!
  }
}

type ContextLineagePolicyInput = {
  tenantId: string
  userId?: string
  source: AtomicUnitSourceAddress
  wakeQuotes?: readonly string[]
}

function contextLineagePolicyReader(admission: SemanticSourceAdmissionService,
  readExempt: (kind: ExemptKind, tenantId: string, objectRefId: string) => Promise<ReadonlySet<string>>) {
  return async ({ tenantId, userId, source, wakeQuotes }: ContextLineagePolicyInput): Promise<SourcePolicySnapshot | undefined> => {
    const result = await admission.read({
      tenantId,
      userId,
      objectRefId: source.object.objectRefId,
      policySnapshot: source.policySnapshot,
      wakeSource: wakeQuotes ? { sourceVersion: source.sourceVersion, sourceHash: source.sourceHash } : undefined,
    }, wakeQuotes)
    if (!result) return undefined
    const { object } = result, exempt = exemptKind(object.objectType)
    // The same question as for an object itself. Work for the workspace without a person reads as before.
    const denied = Boolean(userId) && privateToAnother({ object_type: object.objectType, visibility_scope: object.visibilityScope,
      owner_user_id: object.ownerUserId ?? null }, userId!) &&
      !(exempt && (await readExempt(exempt, tenantId, object.objectRefId)).has(object.objectRefId.toLowerCase()))
    return {
      exists: true,
      visible: result.admitted && !denied,
      admissionPolicyRevision: result.policyRevision,
      admissionPolicyHash: result.policyHash,
      noAiUsage: result.object.noAiUsage,
      deleted: result.object.deleted,
      sourceVersion: result.object.sourceVersion,
      sourceHash: result.object.sourceHash,
      policyVersion: source.policyVersion,
      sourceState: denied ? 'blocked' : result.sourceState,
      ownerUserId: result.object.ownerUserId,
      sourceAccountId: result.object.sourceAccountId,
      nativeSourceMissing: result.nativeSourceMissing,
      ...(result.origin && !denied ? { sourceOrigin: {
        ...result.origin,
        provider: result.object.sourceProvider ?? null,
      } } : {}),
    }
  }
}

export type AtomicContextAdmissionOptions = SemanticSourceAdmissionReadOptions

export function createAtomicContextLineagePolicyReader(db: Kysely<Database>, options?: AtomicContextAdmissionOptions) {
  return contextLineagePolicyReader(createSemanticSourceAdmissionService(db, options),
    (kind, tenantId, objectRefId) => readExemptObjects(db, tenantId, kind, [objectRefId]))
}

export function createAtomicContextService(
  db: Kysely<Database>,
  clock: () => Date = () => new Date(),
  admissionOptions?: AtomicContextAdmissionOptions
): AtomicContextService {
  const sourceCoverage = createSemanticSourceCoverageService(db)
  const runtimeReaders: KyselyAtomicUnitRuntimeReaders = {
    readSourcePolicy: createAtomicContextLineagePolicyReader(db, admissionOptions),
    // Scope shared object and native source reads to this page's complete lineage.
    beginSourcePolicyBatch: (input) => {
      const admission = new SemanticSourceAdmissionService(
        createKyselySemanticSourceAdmissionReadRepository(input.db as unknown as Kysely<Database>, {
          tenantId: input.tenantId,
          objectRefIds: input.objectRefIds,
          programLineage: input.programLineage,
          wakeMessageIds: input.wakeMessageIds,
        }),
        admissionOptions
      )
      // One statement per kind for the whole page, and only when it holds such a private object of somebody else.
      const exempt: Partial<Record<ExemptKind, Promise<ReadonlySet<string>>>> = {}
      const readPolicy = contextLineagePolicyReader(admission, kind =>
        exempt[kind] ??= readExemptObjects(input.db as unknown as Kysely<Database>, input.tenantId, kind, input.objectRefIds))
      return (source, wakeQuotes) => readPolicy({
        tenantId: input.tenantId, userId: input.userId, source, wakeQuotes,
      })
    },
    readOriginFence: async () => undefined,
  }
  type AdapterDatabase = ConstructorParameters<typeof KyselyAtomicUnitPersistenceAdapter>[0]
  const adapter = new KyselyAtomicUnitPersistenceAdapter(
    db as unknown as AdapterDatabase,
    runtimeReaders
  )
  return new AtomicContextService(
    new AtomicUnitViewService(new AtomicUnitStore(adapter)),
    new KyselyAtomicContextRepository(db),
    clock,
    sourceCoverage,
    createAtomicRequirementCompletenessProjector(db),
    createSemanticUnitRelationView(db),
    adapter.readCurrentContextPage.bind(adapter),
    db
  )
}

function mapHead(entry: AtomicUnitContextEntry): z.infer<typeof headSchema> {
  return {
    head_key_hash: entry.head.key.headKeyHash,
    head_version: entry.head.headVersion,
    label_key: entry.head.key.labelKey,
    label_major_version: entry.head.key.labelMajorVersion,
    cardinality_key: entry.head.key.cardinalityKey,
    exposure_state: entry.head.exposureState as 'active' | 'contested',
    updated_at: entry.head.updatedAt.toISOString(),
  }
}

function mapAssertion(
  assertion: AtomicUnitHydratedAssertion,
  mailSenders: ReadonlyMap<string, string>
): z.infer<typeof unitSchema> | undefined {
  const value = jsonValueSchema.safeParse(assertion.unit.value)
  const qualifiers = jsonValueSchema.safeParse(assertion.unit.qualifiers)
  if (!value.success || !qualifiers.success || assertion.sources.length === 0) return undefined
  const sourceState = assertion.sourceState ?? 'active'
  const sourceCount = new Set([...assertion.sources, ...assertion.evidence]
    .map(source => source.object.objectRefId)).size
  const mapped = {
    source_state: sourceState,
    sources_available: assertion.sourcesAvailable ?? sourceCount,
    sources_total: assertion.sourcesTotal ?? sourceCount,
    authorization_snapshot_hash: assertion.authorizationSnapshotHash,
    unit_id: assertion.unit.id,
    unit_type: assertion.unit.unitType,
    label_key: assertion.unit.labelKey,
    label_schema_version: assertion.unit.labelSchemaVersion,
    value_type: assertion.unit.valueType,
    value: value.data,
    value_object_ref: assertion.unit.valueObjectRef
      ? mapObjectRef(assertion.unit.valueObjectRef)
      : undefined,
    qualifier_schema_version: assertion.unit.qualifierSchemaVersion,
    qualifiers: qualifiers.data,
    assertion_group_id: assertion.unit.assertionGroupId,
    condition_group_id: assertion.unit.conditionGroupId,
    observed_at: assertion.unit.observedAt.toISOString(),
    valid_from: assertion.unit.validFrom?.toISOString(),
    valid_until: assertion.unit.validUntil?.toISOString(),
    assessment: mapAssessment(assertion.assessment, sourceState),
    lineage: {
      semantic_fingerprint: assertion.unit.semanticFingerprint,
      canonical_meaning_hash: assertion.unit.canonicalMeaningHash,
      source_set_hash: assertion.assessment.sourceSetHash,
      evidence_set_hash: assertion.assessment.evidenceSetHash,
      origin_kind: assertion.unit.originKind,
      origin_ref: assertion.unit.originRef,
      creation_operation_id: assertion.unit.creationOperationId,
      sources: assertion.sources.map(source => mapSourceReference(source, mailSenders)),
      evidence_refs: assertion.evidence.map(evidence => mapEvidenceReference(evidence, mailSenders)),
    },
  }
  const parsed = unitSchema.safeParse(mapped)
  return parsed.success ? parsed.data : undefined
}

function mapAssessment(assessment: AtomicUnitAssessmentRecord, sourceState: 'active' | 'inactive'): z.infer<typeof assessmentSchema> {
  return {
    assessment_id: assessment.id,
    support_state: assessment.supportState,
    confirmation_state: assessment.confirmationState,
    authority_class: assessment.authorityClass,
    confidence_kind: assessment.confidenceKind,
    calibrated_score: assessment.calibratedScore,
    limitations: [...new Set([...assessment.limitations,
      ...(sourceState === 'inactive' ? ['SOURCE_NO_LONGER_AVAILABLE'] : [])])],
    assessed_at: assessment.createdAt.toISOString(),
  }
}

function mapObjectRef(ref: AtomicObjectRef): z.infer<typeof objectReferenceSchema> {
  return {
    object_ref_id: ref.objectRefId,
    object_type: ref.objectType,
    object_id: ref.objectId,
  }
}

function mapSourceReference(
  source: AtomicUnitSourceAddress,
  mailSenders: ReadonlyMap<string, string>
): z.infer<typeof lineageReferenceSchema> {
  const state = source.sourceState ?? 'available'
  const origin = source.sourceOrigin
  return {
    ...mapObjectRef(source.object),
    source_state: state,
    ...(state === 'no_longer_available' ? { source_origin: {
      object_type: source.object.objectType,
      occurred_at: origin?.occurredAt ? isoTimestamp(origin.occurredAt) : null,
      from: origin?.sender ? mailSenders.get(origin.sender) ?? origin.sender : null,
      provider: origin?.provider ?? null,
    } } : {}),
    role: source.role,
    source_version: source.sourceVersion,
    source_hash: source.sourceHash,
    address_hash: source.addressHash,
    observed_at: source.observedAt.toISOString(),
  }
}

function mapEvidenceReference(
  evidence: AtomicUnitEvidenceAddress,
  mailSenders: ReadonlyMap<string, string>
): z.infer<typeof evidenceReferenceSchema> {
  const provenance = AtomicEvidenceProvenanceSchema.safeParse(evidence.policySnapshot?.provenance)
  return {
    ...mapSourceReference(evidence, mailSenders),
    ...(evidence.sourceState !== 'no_longer_available' && provenance.success ? { provenance: provenance.data } : {}),
    locator_type: evidence.locatorType,
    visibility_scope: evidence.visibilityScope,
    trust_tier: evidence.trustTier,
  }
}

function mapPreparedGeneration(
  page: AtomicContextPreparedRequirementPage,
  currentSourceHash: string
): AtomicContextResponse['prepared_generation'] {
  const requirements = page.records.map((record) => ({
    profile_key: record.profileKey,
    lane_id: record.laneId,
    lane_variant: record.laneVariant,
    lane_version: record.laneVersion,
    generation_number: record.generationNumber,
    state: record.state,
    freshness_status: record.freshnessStatus,
    readiness_status: record.readinessStatus,
    ...(safePreparedFailureReason(record)
      ? { failure_reason: safePreparedFailureReason(record) }
      : {}),
    policy_status: record.policyStatus,
    source_current: record.sourceHash === currentSourceHash,
    output_fingerprint: record.outputFingerprint,
    evaluated_at: record.evaluatedAt.toISOString(),
    satisfied_at: record.satisfiedAt?.toISOString() ?? null,
  }))
  const state = preparedGenerationState(page.records, currentSourceHash)
  return {
    state,
    generation_ref: stableHash('atomic-context-prepared-generation-v1', requirements),
    latest_generation_number:
      requirements.length > 0
        ? Math.max(...requirements.map((requirement) => requirement.generation_number))
        : null,
    requirements,
    omitted_count: Math.max(0, page.totalCount - requirements.length),
  }
}

function preparedGenerationState(
  records: readonly AtomicContextPreparedRequirementRecord[],
  currentSourceHash: string
): AtomicContextResponse['prepared_generation']['state'] {
  if (records.length === 0) return 'missing'
  const states = new Set(
    records.map((record) => {
      if (record.policyStatus !== 'allowed' || record.readinessStatus === 'blocked')
        return 'blocked'
      if (record.readinessStatus === 'error' || record.readinessStatus === 'tombstoned')
        return 'error'
      if (
        record.sourceHash !== currentSourceHash ||
        record.freshnessStatus === 'stale' ||
        record.freshnessStatus === 'expired' ||
        record.readinessStatus === 'stale'
      ) {
        return 'stale'
      }
      if (record.readinessStatus === 'unprepared' || record.readinessStatus === 'preparing') {
        return 'preparing'
      }
      if (record.readinessStatus === 'ready' && record.freshnessStatus === 'current') {
        return 'current'
      }
      return 'mixed'
    })
  )
  return states.size === 1
    ? ([...states][0] as AtomicContextResponse['prepared_generation']['state'])
    : 'mixed'
}

function contextFreshnessState(
  view: AtomicUnitCurrentContextResult,
  preparedState: AtomicContextResponse['prepared_generation']['state'],
  sourceChangedDuringRead: boolean
): AtomicContextResponse['freshness']['state'] {
  if (sourceChangedDuringRead) return 'stale'
  if (preparedState === 'stale') return 'stale'
  if (preparedState === 'current' && view.freshness.state === 'current') return 'current'
  if (preparedState === 'missing' || view.freshness.state === 'unknown') return 'unknown'
  return 'mixed'
}

function contextStatus(input: {
  view: AtomicUnitCurrentContextResult
  preparedState: AtomicContextResponse['prepared_generation']['state']
  returnedCount: number
  contractRejectedCount: number
  forcePartial: boolean
}): AtomicContextResponse['status'] {
  if (input.forcePartial) return 'partial'
  if (
    input.view.coverage.state === 'complete' &&
    input.preparedState === 'current' &&
    input.contractRejectedCount === 0
  ) {
    return 'success'
  }
  if (input.returnedCount === 0 && input.preparedState === 'missing') return 'unknown'
  return 'partial'
}

function coverageStatus(
  status: AtomicContextResponse['status']
): AtomicContextResponse['coverage']['status'] {
  if (status === 'success') return 'complete'
  if (status === 'partial') return 'partial'
  return 'unavailable'
}

function missingSources(
  view: AtomicUnitCurrentContextResult
): AtomicContextResponse['coverage']['missing_sources'] {
  const sources: AtomicContextResponse['coverage']['missing_sources'] = []
  if (view.coverage.sourcePolicyFilteredCount > 0) {
    sources.push({
      reason_code: 'SOURCE_POLICY_FILTERED',
      count: view.coverage.sourcePolicyFilteredCount,
    })
  }
  if (view.coverage.missingSourceCount > 0) {
    sources.push({ reason_code: 'MISSING_LINEAGE', count: view.coverage.missingSourceCount })
  }
  if (view.coverage.lineageBoundExceededCount > 0) {
    sources.push({
      reason_code: 'LINEAGE_BOUND_EXCEEDED',
      count: view.coverage.lineageBoundExceededCount,
    })
  }
  return sources
}

function countEvidenceRefs(
  units: AtomicContextResponse['units'],
  contradictions: AtomicContextResponse['contradictions']
): number {
  return (
    units.reduce((count, unit) => count + unit.assertion.lineage.evidence_refs.length, 0) +
    contradictions.reduce(
      (count, contradiction) =>
        count +
        contradiction.assertions.reduce(
          (assertionCount, assertion) => assertionCount + assertion.lineage.evidence_refs.length,
          0
        ),
      0
    )
  )
}

// Size belongs to the response/continuation boundary, not the meaning of an assertion.
// Check iteratively so deeply nested valid JSON does not depend on the JavaScript call stack.
function isJsonValue(value: unknown): value is JsonValue {
  const ancestors = new Set<object>()
  const pending: { value: unknown; leave?: boolean }[] = [{ value }]
  while (pending.length > 0) {
    const entry = pending.pop()!
    if (entry.leave) {
      ancestors.delete(entry.value as object)
      continue
    }
    const current = entry.value
    if (current === null || typeof current === 'boolean' || typeof current === 'string') continue
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return false
      continue
    }
    if (!current || typeof current !== 'object' || ancestors.has(current)) return false
    if (Object.getOwnPropertySymbols(current).length > 0) return false
    if (Array.isArray(current) && Object.keys(current).length !== current.length) return false
    const prototype = Object.getPrototypeOf(current)
    if (!Array.isArray(current) && prototype !== Object.prototype && prototype !== null)
      return false
    ancestors.add(current)
    pending.push({ value: current, leave: true })
    for (const child of Object.values(current)) pending.push({ value: child })
  }
  return true
}
