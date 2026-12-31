import { z } from 'zod'

import type { JsonValue } from '../../security/AuthenticatedJsonPayloadCipher'
import type { AtomicUnitCompatibilityProjection } from './AtomicUnitCompatibilityProjectionService'

const HashSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const AtomicUnitProjectionRequestSchema = z
  .object({
    tenantId: z.string().uuid(),
    workspaceKey: z.literal('00000000-0000-0000-0000-000000000000'),
    objectRefId: z.string().uuid(),
    objectFamily: z.string().trim().min(1).max(120),
    recordType: z.string().trim().min(1).max(160),
    primaryEntityIdHash: HashSchema,
    tenantScopeHash: HashSchema,
    projectionType: z.string().trim().min(1).max(160),
    projectionContractVersion: z.string().trim().min(1).max(200),
    language: z.string().trim().min(1).max(32),
    labelRegistryVersion: z.string().trim().min(1).max(200),
    rendererVersion: z.string().trim().min(1).max(200),
    model: z
      .object({
        provider: z.string().trim().min(1).max(200),
        name: z.string().trim().min(1).max(200),
        version: z.string().trim().min(1).max(200),
      })
      .strict()
      .nullable(),
    promptVersion: z.string().trim().min(1).max(200).nullable(),
    title: z.string().trim().min(1).max(1024).nullable(),
    coverage: z
      .object({
        status: z.enum(['complete', 'partial', 'unavailable']),
        limitations: z.array(z.string().trim().min(1).max(2048)).max(32),
      })
      .strict(),
    omissions: z
      .object({
        count: z.number().int().min(0),
        reasons: z.array(z.string().trim().min(1).max(160)).max(16),
        continuationRef: z.string().trim().min(1).max(512).nullable(),
      })
      .strict(),
    legacyFallbackRecordId: z.string().uuid().nullable(),
    capabilityId: z.string().trim().min(1).max(200),
    capabilityVersion: z.string().trim().min(1).max(200),
    expectedDecisionId: z.string().uuid(),
    expectedDecisionRevision: z.string().trim().min(1).max(200),
    expectedSelectionRevision: HashSchema.nullable(),
    mode: z.enum(['shadow', 'compatibility']),
    operationId: z.string().uuid(),
  })
  .strict()

export type AtomicUnitProjectionWriterStage =
  | 'legacy_primary'
  | 'shadow'
  | 'compatibility_primary'
  | 'writer_freeze'

export interface AtomicUnitProjectionWriterControl {
  readonly objectFamily: string
  readonly capabilityId: string
  readonly capabilityVersion: string
  readonly stage: AtomicUnitProjectionWriterStage
  readonly decisionId: string
  readonly decisionRevision: string
  readonly controlVersion: number
}

export interface AtomicUnitProjectionRequest {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly objectRefId: string
  readonly objectFamily: string
  readonly recordType: string
  readonly primaryEntityIdHash: string
  readonly tenantScopeHash: string
  readonly projectionType: string
  readonly projectionContractVersion: string
  readonly language: string
  readonly labelRegistryVersion: string
  readonly rendererVersion: string
  readonly model: Readonly<{ provider: string; name: string; version: string }> | null
  readonly promptVersion: string | null
  readonly title: string | null
  readonly coverage: Readonly<{
    status: 'complete' | 'partial' | 'unavailable'
    limitations: readonly string[]
  }>
  readonly omissions: Readonly<{
    count: number
    reasons: readonly string[]
    continuationRef: string | null
  }>
  readonly legacyFallbackRecordId: string | null
  readonly capabilityId: string
  readonly capabilityVersion: string
  readonly expectedDecisionId: string
  readonly expectedDecisionRevision: string
  readonly expectedSelectionRevision: string | null
  readonly mode: 'shadow' | 'compatibility'
  readonly operationId: string
}

export interface AtomicUnitProjectionSelection {
  readonly heads: readonly Readonly<{ headKeyHash: string; headVersion: number }>[]
  readonly units: readonly unknown[]
}

export interface AtomicUnitProjectionHead {
  readonly projectionId: string | null
  readonly exposureState: 'current' | 'stale' | 'inactive' | 'hidden'
  readonly headVersion: number
  readonly selectionRevision: string
}

export interface AtomicUnitProjectionPersistInput {
  readonly id: string
  readonly persistenceIdentityHash: string
  readonly request: AtomicUnitProjectionRequest
  readonly projection: AtomicUnitCompatibilityProjection
  readonly selectedUnits: readonly unknown[]
}

/**
 * The subset of a projection request that the head, transition, and record primitives read.
 * Widened from the full request so a writer that is not the legacy compatibility renderer (the
 * object wiki, AU6) drives the same head CAS and transition log without inventing renderer-only
 * fields such as `primaryEntityIdHash`.
 */
export type AtomicUnitProjectionHeadContext = Pick<
  AtomicUnitProjectionRequest,
  | 'tenantId'
  | 'workspaceKey'
  | 'objectRefId'
  | 'projectionType'
  | 'language'
  | 'operationId'
  | 'expectedDecisionId'
  | 'expectedDecisionRevision'
>

export type ObjectProjectionRecordSensitivity =
  | 'public'
  | 'internal'
  | 'confidential'
  | 'sensitive'
  | 'restricted'

export interface ObjectProjectionRecordUnit {
  readonly unitId: string
  readonly sectionKey: string
  readonly rank: number
  readonly inclusionReason: string
  readonly semanticFingerprint: string
  readonly sourceSetHash: string
  readonly evidenceSetHash: string
}

/**
 * A generic `object_projection` row whose content is an opaque JSON object, always stored as
 * ciphertext. The legacy compatibility writer keeps its own shape-bound `insertProjection`; this
 * record form exists for projections whose content schema is not the seven-bucket compatibility
 * projection (the object wiki page).
 */
export interface ObjectProjectionRecordInput {
  readonly id: string
  readonly context: AtomicUnitProjectionHeadContext
  readonly recordType: string
  readonly contentSchema: string
  readonly content: { readonly [key: string]: JsonValue }
  readonly projectionIdentityHash: string
  readonly unitSetHash: string
  readonly coverageHash: string
  readonly sourceSetHash: string
  readonly evidenceSetHash: string
  readonly coverageJson: Readonly<Record<string, unknown>>
  readonly omissionsJson: Readonly<Record<string, unknown>>
  readonly contradictionsJson: readonly unknown[]
  readonly stalenessJson: Readonly<Record<string, unknown>>
  readonly sourceLineageJson: readonly unknown[]
  readonly selectionRevision: string
  readonly labelRegistryVersion: string
  readonly rendererVersion: string
  readonly model: Readonly<{ provider: string; name: string; version: string }> | null
  readonly promptVersion: string | null
  readonly sensitivity: ObjectProjectionRecordSensitivity
  readonly staleAfter: string | null
  readonly generatedAt: string
  readonly units: readonly ObjectProjectionRecordUnit[]
}

export interface ObjectProjectionRecord {
  readonly id: string
  readonly objectRefId: string
  readonly projectionType: string
  readonly language: string
  readonly recordType: string
  readonly contentSchema: string
  readonly schemaVersion: number
  readonly content: { readonly [key: string]: JsonValue }
  readonly unitSetHash: string
  readonly selectionRevision: string
  readonly stalenessJson: unknown
  readonly coverageJson: unknown
  readonly rendererVersion: string
  readonly promptVersion: string | null
  readonly modelProvider: string | null
  readonly modelName: string | null
  readonly generatedAt: string
  readonly writerDecisionId: string
  readonly writerDecisionRevision: string
}

export interface AtomicUnitProjectionTransitionInput {
  readonly request: AtomicUnitProjectionHeadContext
  readonly headKeyHash: string
  readonly projectionId: string
  readonly prior: AtomicUnitProjectionHead | null
  readonly selectionRevision: string
}

export interface ObjectProjectionSourceAdmissionManifest {
  readonly sourceObjectRefIds: readonly string[]
  readonly sourceAccountIds: readonly string[]
  readonly externalContainerIds: readonly string[]
  readonly chatMessageIds: readonly string[]
  readonly emailMessageIds: readonly string[]
  readonly emailThreadIds: readonly string[]
  readonly emailAttachmentIds: readonly string[]
}

export interface ObjectProjectionSourceAdmissionCertificationInput {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly projectionId: string
  readonly expectedEpoch: number
  readonly contractRevision: string
  readonly objectRefId: string
  readonly objectType: string
  readonly objectId: string
  readonly language: string
  readonly lastAuthorizedUserId: string
  readonly manifest: ObjectProjectionSourceAdmissionManifest
}

export interface ObjectProjectionSourceAdmissionState {
  readonly currentEpoch: number
  readonly certified: boolean
  readonly refreshPending: boolean
}

export type AtomicUnitProjectionHeadCommitResult =
  | { readonly status: 'committed' | 'exact_retry'; readonly headVersion: number }
  | { readonly status: 'head_conflict'; readonly headVersion: number }
  | { readonly status: 'admission_epoch_conflict'; readonly headVersion: number }

export interface AtomicUnitProjectionTransaction {
  lockProjectionSourceAdmissionEpoch(
    tenantId: string,
    expectedEpoch: number
  ): Promise<boolean>
  lockProjection(headKeyHash: string): Promise<void>
  lockWriterControl(
    request: AtomicUnitProjectionRequest
  ): Promise<AtomicUnitProjectionWriterControl | null>
  lockCurrentSelection(request: AtomicUnitProjectionRequest): Promise<AtomicUnitProjectionSelection>
  findProjection(
    request: AtomicUnitProjectionRequest,
    projectionIdentityHash: string
  ): Promise<AtomicUnitProjectionPersistInput | null>
  insertProjection(input: AtomicUnitProjectionPersistInput): Promise<void>
  insertProjectionUnits(input: AtomicUnitProjectionPersistInput): Promise<void>
  lockProjectionHead(headKeyHash: string): Promise<AtomicUnitProjectionHead | null>
  commitProjectionHead(
    input: AtomicUnitProjectionTransitionInput
  ): Promise<AtomicUnitProjectionHeadCommitResult>
  commitObjectWikiProjectionHead(
    input: AtomicUnitProjectionTransitionInput,
    certification: ObjectProjectionSourceAdmissionCertificationInput
  ): Promise<AtomicUnitProjectionHeadCommitResult>
  certifyCurrentProjectionSourceAdmission(
    input: ObjectProjectionSourceAdmissionCertificationInput
  ): Promise<'certified' | 'admission_epoch_conflict' | 'head_conflict'>
}

export interface AtomicUnitProjectionPersistence {
  transaction<T>(work: (transaction: AtomicUnitProjectionTransaction) => Promise<T>): Promise<T>
}

export interface ObjectWikiRestoreAudit {
  readonly tenantId: string
  readonly userId: string
  readonly objectId: string
  readonly headKeyHash: string
  readonly beforeProjectionId: string | null
  readonly beforeHeadVersion: number | null
  readonly projectionId: string
  readonly headVersion: number
  readonly restoredFromProjectionId: string
  readonly requestId: string
  readonly preparedJobId: string
  readonly operationId: string
}

export interface AtomicUnitProjectionRecordTransaction extends AtomicUnitProjectionTransaction {
  recordObjectWikiRestore?(input: ObjectWikiRestoreAudit): Promise<void>
  lockObjectWikiAssessment?(input: {
    readonly tenantId: string; readonly objectRefId: string; readonly language: string
    readonly preparedJobId: string; readonly leaseGeneration: number
  }): Promise<boolean>
  findProjectionRecordByIdentity(
    context: Pick<AtomicUnitProjectionHeadContext, 'tenantId' | 'workspaceKey'>,
    projectionIdentityHash: string
  ): Promise<ObjectProjectionRecord | null>
  insertProjectionRecord(input: ObjectProjectionRecordInput): Promise<void>
}

export interface AtomicUnitProjectionCurrentRecord {
  readonly head: AtomicUnitProjectionHead
  readonly record: ObjectProjectionRecord | null
}

export interface AtomicUnitProjectionRecordPersistence extends AtomicUnitProjectionPersistence {
  readProjectionRecordVersion?(input: {
    readonly tenantId: string
    readonly workspaceKey: string
    readonly objectRefId: string
    readonly language: string
    readonly projectionId: string
  }): Promise<ObjectProjectionRecord | null>
  recordTransaction<T>(
    work: (transaction: AtomicUnitProjectionRecordTransaction) => Promise<T>
  ): Promise<T>
  readCurrentProjectionRecord(input: {
    readonly tenantId: string
    readonly workspaceKey: string
    readonly headKeyHash: string
  }): Promise<AtomicUnitProjectionCurrentRecord | null>
  /**
   * The record a READER should be served: the exposed one, or the newest one when the head points
   * at nothing.
   *
   * `readCurrentProjectionRecord` follows the head pointer, and the projection lifecycle trigger
   * NULLs that pointer the moment any contributing unit head moves -- so between an invalidation
   * and the next successful generation there is a window in which the head exposes nothing while a
   * perfectly readable previous record still exists. It is deliberately a separate method rather
   * than a change to the one above: a caller that FENCES on the head (an item action) must keep
   * seeing null, and only a caller that SERVES a page may fall back to a superseded record.
   */
  readServableProjectionRecord(input: {
    readonly tenantId: string
    readonly workspaceKey: string
    readonly headKeyHash: string
  }): Promise<AtomicUnitProjectionCurrentRecord | null>
  readProjectionSourceAdmissionState(input: {
    readonly tenantId: string
    readonly workspaceKey: string
    readonly projectionId: string
    readonly contractRevision: string
  }): Promise<ObjectProjectionSourceAdmissionState>
  beginProjectionSourceAdmission(tenantId: string): Promise<number>
  certifyCurrentProjectionSourceAdmission(
    input: ObjectProjectionSourceAdmissionCertificationInput
  ): Promise<'certified' | 'admission_epoch_conflict' | 'head_conflict'>
}

export interface AtomicUnitProjectionCommitResult {
  readonly projectionId: string
  readonly headVersion: number
  readonly projection: AtomicUnitCompatibilityProjection
  readonly selectionRevision: string
  readonly exactRetry: boolean
}
