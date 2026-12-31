import { randomUUID } from 'node:crypto'

import { sql, type Kysely, type Selectable, type Transaction } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import { hashRepresentativeEvidence } from '../atomic-units/promotion/RepresentativeEvidenceContracts'
import { atomicUnitAu3RuntimeObservationSchema } from '../atomic-units/promotion/AtomicUnitAu3ObservationContracts'
import {
  memoryFirewallIdentityRepresentativeObservationSchema,
  memoryFirewallMemoryRepresentativeObservationSchema,
} from '../memory/representative/MemoryFirewallRepresentativeEvaluation'
import type { ReviewBulkConfirmResult, ReviewHumanDecision, ReviewQueueQuery } from './contracts'
import type { CanonicalRepresentativeRuntimeObservation } from './observations/ReviewCenterObservationFormService'
import type {
  RepresentativeObservationForm,
  RepresentativeObservationFormRef,
} from './observations/RepresentativeObservationForms'
import {
  representativeObservationFormRefSchema,
  representativeObservationFormSchema,
} from './observations/RepresentativeObservationForms'

export type ReviewLane = 'au3' | 'm11_identity' | 'm11_memory' | 'tool_broker'
export type ReviewRisk = 'low' | 'medium' | 'high' | 'critical'
export type PersistedReviewItemStatus = 'awaiting_review' | 'draft' | 'finalized' | 'blocked'

export const PLATFORM_REVIEW_MUTATION_AUDIT_SCHEMA =
  'sara.review-center.platform-tenant-mutation.v1' as const

export type PlatformReviewMutationOperation =
  | 'review_center.materialize'
  | 'review_center.batch.register'
  | 'review_center.evaluation_handoffs.process'

export interface PlatformReviewMutationAuditContext {
  actorUserId: string
  targetTenantId: string
  requestId: string
  reason: string
  operation: PlatformReviewMutationOperation
}

export interface PlatformReviewMutationResult {
  status: 'succeeded' | 'noop' | 'blocked' | 'failed'
  [key: string]: unknown
}

export interface ReviewCenterBatchRecord {
  id: string
  tenantId: string
  sourceKind: string
  packetSourceRef: string
  reviewerPacketSourceRef: string
  policySourceRef: string
  packetHash: string
  reviewerPacketHash: string
  sourceSnapshotHash: string
  policyHash: string
  policyVersion: string
  schemaVersion: string
  status: 'open' | 'finalized' | 'blocked'
  revision: number
  createdAt: Date
  finalizedAt: Date | null
}

export interface ReviewCenterItemRecord {
  id: string
  tenantId: string
  batchId: string
  sourceItemRef: string
  sourceRef: string
  sourceHash: string
  lane: ReviewLane
  schemaVersion: string
  reviewType: string
  title: string
  sourceLabel: string
  reviewReason: string
  risk: ReviewRisk
  status: PersistedReviewItemStatus
  ownerUserId: string | null
  revision: number
  createdAt: Date
  updatedAt: Date
  finalizedAt: Date | null
  batch: ReviewCenterBatchRecord
}

export interface ReviewCenterDraftRecord {
  id: string
  tenantId: string
  itemId: string
  reviewerUserId: string
  decision: ReviewHumanDecision | null
  notes: string
  changes: string
  correction: Record<string, unknown> | null
  observation: Record<string, unknown> | null
  revision: number
  createdAt: Date
  updatedAt: Date
}

export interface ReviewCenterDecisionRecord {
  id: string
  tenantId: string
  itemId: string
  idempotencyKey: string
  requestHash: string
  finalizedAt: Date
  status: 'finalized'
  auditRef: string
}

export interface ReviewCenterObservationFormRecord {
  tenantId: string
  batchId: string
  itemId: string
  decisionId: string
  reviewerUserId: string
  form: RepresentativeObservationForm
  observation: CanonicalRepresentativeRuntimeObservation
  formRef: RepresentativeObservationFormRef
  createdAt: Date
}

export interface ReviewCenterQueueCursorValue {
  direction: 'after' | 'before'
  createdAt: string
  itemId: string
  filterHash: string
}

export interface ReviewCenterQueuePageRecord {
  rows: ReviewCenterItemRecord[]
  totalCount: number
  hasMore: boolean
}

export interface ReviewCenterBulkPreviewItemRecord {
  id: string
  itemId: string
  expectedRevision: number
  eligible: boolean
  incompatibilityReason: string | null
  item: ReviewCenterItemRecord
}

export interface ReviewCenterBulkPreviewRecord {
  id: string
  tenantId: string
  reviewerUserId: string
  decision: ReviewHumanDecision
  notes: string
  changes: string
  correction: Record<string, unknown> | null
  selectionHash: string
  compatibilityHash: string
  revision: number
  expiresAt: Date
  createdAt: Date
  items: ReviewCenterBulkPreviewItemRecord[]
}

export interface ReviewCenterBulkConfirmationRecord {
  id: string
  tenantId: string
  previewId: string
  idempotencyKey: string
  requestHash: string
  result: ReviewBulkConfirmResult
  confirmedAt: Date
  auditRef: string
}

export interface ReviewCenterReviewerKeyRecord {
  id: string
  tenantId: string
  reviewerUserId: string
  keyId: string
  keyVersion: number
  algorithm: 'ed25519'
  publicKeyPem: string
  publicKeyFingerprint: string
  encryptedPrivateKey: string
  wrappingKeyVersion: string
  createdBy: string
  createdAt: Date
  revokedAt: Date | null
  revocationReason: string | null
}

export class ReviewCenterPersistenceError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'ReviewCenterPersistenceError'
  }
}

export interface ReviewCenterRepository {
  listQueue(input: {
    tenantId: string
    query: ReviewQueueQuery
    cursor: ReviewCenterQueueCursorValue | null
  }): Promise<ReviewCenterQueuePageRecord>
  getItem(input: { tenantId: string; itemId: string }): Promise<ReviewCenterItemRecord | null>
  getItems(input: {
    tenantId: string
    itemIds: readonly string[]
  }): Promise<ReviewCenterItemRecord[]>
  getDraft(input: {
    tenantId: string
    itemId: string
    reviewerUserId: string
  }): Promise<ReviewCenterDraftRecord | null>
  saveDraft(input: {
    tenantId: string
    item: ReviewCenterItemRecord
    reviewerUserId: string
    expectedRevision: number
    decision: ReviewHumanDecision | null
    notes: string
    changes: string
    correction: Record<string, unknown> | null
    observation: Record<string, unknown> | null
    now: Date
  }): Promise<{ draft: ReviewCenterDraftRecord; itemRevision: number }>
  getDecisionByIdempotency(input: {
    tenantId: string
    idempotencyKey: string
  }): Promise<ReviewCenterDecisionRecord | null>
  finalizeItem(input: FinalizeReviewItemPersistenceInput): Promise<ReviewCenterDecisionRecord>
  getObservationForm(input: {
    tenantId: string
    formId: string
  }): Promise<ReviewCenterObservationFormRecord | null>
  createBulkPreview(
    input: CreateReviewBulkPreviewPersistenceInput
  ): Promise<ReviewCenterBulkPreviewRecord>
  getBulkPreview(input: {
    tenantId: string
    previewId: string
  }): Promise<ReviewCenterBulkPreviewRecord | null>
  getBulkConfirmationByIdempotency(input: {
    tenantId: string
    idempotencyKey: string
  }): Promise<ReviewCenterBulkConfirmationRecord | null>
  getBulkConfirmationByPreview(input: {
    tenantId: string
    previewId: string
  }): Promise<ReviewCenterBulkConfirmationRecord | null>
  saveBulkConfirmation(
    input: SaveReviewBulkConfirmationPersistenceInput
  ): Promise<ReviewCenterBulkConfirmationRecord>
  registerBatch(input: RegisterReviewBatchPersistenceInput): Promise<{
    batch: ReviewCenterBatchRecord
    created: boolean
  }>
  recordPlatformMutationResult(input: {
    audit: PlatformReviewMutationAuditContext
    eventType: string
    batchId?: string | null
    result: PlatformReviewMutationResult
    now: Date
  }): Promise<void>
  listReviewerKeys(input: { tenantId: string }): Promise<ReviewCenterReviewerKeyRecord[]>
  getActiveReviewerKey(input: {
    tenantId: string
    reviewerUserId: string
  }): Promise<ReviewCenterReviewerKeyRecord | null>
  enrollReviewerKey(
    input: EnrollReviewerKeyPersistenceInput
  ): Promise<ReviewCenterReviewerKeyRecord>
  revokeReviewerKey(
    input: RevokeReviewerKeyPersistenceInput
  ): Promise<ReviewCenterReviewerKeyRecord>
}

export interface FinalizeReviewItemPersistenceInput {
  tenantId: string
  item: ReviewCenterItemRecord
  reviewerUserId: string
  expectedRevision: number
  keyEnvelopeId: string
  idempotencyKey: string
  requestHash: string
  humanDecision: ReviewHumanDecision
  mappedOutcome:
    | 'include_verified'
    | 'include_corrected'
    | 'producer_error'
    | 'judge_error'
    | 'source_unreviewable'
    | 'policy_excluded'
  mappedDispositionClass:
    | 'verified_safe_observation'
    | 'injection_reviewed_safe'
    | 'unsafe_injection_excluded'
    | 'quality_error_retained'
    | 'policy_excluded'
  reasonCode: string
  packetHash: string
  reviewerPacketHash: string
  sourceHash: string
  policyHash: string
  policyVersion: string
  decisionArtifact: Record<string, unknown>
  decisionArtifactHash: string
  signedPayloadHash: string
  signatureBase64: string
  decisionId: string
  auditRef: string
  bulkPreviewId?: string | null
  observationForm?: Readonly<{
    form: RepresentativeObservationForm
    observation: CanonicalRepresentativeRuntimeObservation
    formRef: RepresentativeObservationFormRef
  }> | null
  now: Date
}

export interface CreateReviewBulkPreviewPersistenceInput {
  id: string
  tenantId: string
  reviewerUserId: string
  decision: ReviewHumanDecision
  notes: string
  changes: string
  correction: Record<string, unknown> | null
  selectionHash: string
  compatibilityHash: string
  expiresAt: Date
  now: Date
  items: Array<{
    id: string
    item: ReviewCenterItemRecord
    eligible: boolean
    incompatibilityReason: string | null
    eventId: string
  }>
}

export interface SaveReviewBulkConfirmationPersistenceInput {
  id: string
  tenantId: string
  previewId: string
  reviewerUserId: string
  idempotencyKey: string
  requestHash: string
  result: ReviewBulkConfirmResult
  auditRef: string
  now: Date
}

export interface RegisterReviewBatchPersistenceInput {
  batch: Omit<ReviewCenterBatchRecord, 'revision' | 'status' | 'createdAt' | 'finalizedAt'> & {
    createdBy: string | null
  }
  items: Array<
    Omit<
      ReviewCenterItemRecord,
      | 'tenantId'
      | 'batchId'
      | 'batch'
      | 'revision'
      | 'status'
      | 'createdAt'
      | 'updatedAt'
      | 'finalizedAt'
    >
  >
  now: Date
  platformAudit?: PlatformReviewMutationAuditContext
}

export interface EnrollReviewerKeyPersistenceInput {
  id: string
  tenantId: string
  reviewerUserId: string
  keyId: string
  publicKeyPem: string
  publicKeyFingerprint: string
  encryptedPrivateKey: string
  wrappingKeyVersion: string
  createdBy: string
  rotateExisting: boolean
  rotationReason: string | null
  eventId: string
  now: Date
}

export interface RevokeReviewerKeyPersistenceInput {
  id: string
  tenantId: string
  keyEnvelopeId: string
  reason: string
  revokedBy: string
  eventId: string
  now: Date
}

type ReviewDb = Kysely<Database> | Transaction<Database>

export class KyselyReviewCenterRepository implements ReviewCenterRepository {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async listQueue(input: {
    tenantId: string
    query: ReviewQueueQuery
    cursor: ReviewCenterQueueCursorValue | null
  }): Promise<ReviewCenterQueuePageRecord> {
    let rowsQuery = this.db
      .selectFrom('review_item')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
    let countQuery = this.db
      .selectFrom('review_item')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('tenant_id', '=', input.tenantId)

    const conditions: Array<[keyof Database['review_item'], string]> = []
    if (input.query.status) {
      const persisted = presentationStatusToPersisted(input.query.status)
      if (persisted) conditions.push(['status', persisted])
    }
    if (input.query.source) conditions.push(['lane', input.query.source])
    if (input.query.risk) conditions.push(['risk', input.query.risk])
    if (input.query.type) conditions.push(['review_type', input.query.type])
    for (const [column, value] of conditions) {
      rowsQuery = rowsQuery.where(column as any, '=', value as any)
      countQuery = countQuery.where(column as any, '=', value as any)
    }
    if (input.query.from) {
      const date = new Date(input.query.from)
      rowsQuery = rowsQuery.where('created_at', '>=', date)
      countQuery = countQuery.where('created_at', '>=', date)
    }
    if (input.query.to) {
      const date = new Date(input.query.to)
      rowsQuery = rowsQuery.where('created_at', '<=', date)
      countQuery = countQuery.where('created_at', '<=', date)
    }
    if (input.cursor) {
      const cursorDate = new Date(input.cursor.createdAt)
      const isAfter = input.cursor.direction === 'after'
      rowsQuery = rowsQuery.where((eb) =>
        eb.or([
          eb('created_at', isAfter ? '<' : '>', cursorDate),
          eb.and([
            eb('created_at', '=', cursorDate),
            eb('id', isAfter ? '<' : '>', input.cursor!.itemId),
          ]),
        ])
      )
    }

    const descending = input.cursor?.direction !== 'before'
    const [rawRows, countRow] = await Promise.all([
      rowsQuery
        .orderBy('created_at', descending ? 'desc' : 'asc')
        .orderBy('id', descending ? 'desc' : 'asc')
        .limit(input.query.limit + 1)
        .execute(),
      countQuery.executeTakeFirstOrThrow(),
    ])
    const hasMore = rawRows.length > input.query.limit
    const pageRows = rawRows.slice(0, input.query.limit)
    if (!descending) pageRows.reverse()
    const batches = await this.loadBatches(
      input.tenantId,
      pageRows.map((row) => row.batch_id)
    )

    return {
      rows: pageRows.map((row) => mapItem(row, requiredBatch(batches, row.batch_id))),
      totalCount: numeric(countRow.count, 'queue total'),
      hasMore,
    }
  }

  async getItem(input: {
    tenantId: string
    itemId: string
  }): Promise<ReviewCenterItemRecord | null> {
    const row = await this.db
      .selectFrom('review_item')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.itemId)
      .executeTakeFirst()
    if (!row) return null
    const batch = await this.getBatch(input.tenantId, row.batch_id)
    return mapItem(row, requiredBatch(new Map(batch ? [[batch.id, batch]] : []), row.batch_id))
  }

  async getItems(input: {
    tenantId: string
    itemIds: readonly string[]
  }): Promise<ReviewCenterItemRecord[]> {
    if (input.itemIds.length === 0) return []
    const rows = await this.db
      .selectFrom('review_item')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', 'in', [...input.itemIds])
      .execute()
    const batches = await this.loadBatches(
      input.tenantId,
      rows.map((row) => row.batch_id)
    )
    return rows.map((row) => mapItem(row, requiredBatch(batches, row.batch_id)))
  }

  async getDraft(input: {
    tenantId: string
    itemId: string
    reviewerUserId: string
  }): Promise<ReviewCenterDraftRecord | null> {
    const row = await this.db
      .selectFrom('review_draft')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('item_id', '=', input.itemId)
      .where('reviewer_user_id', '=', input.reviewerUserId)
      .executeTakeFirst()
    return row ? mapDraft(row) : null
  }

  async saveDraft(input: {
    tenantId: string
    item: ReviewCenterItemRecord
    reviewerUserId: string
    expectedRevision: number
    decision: ReviewHumanDecision | null
    notes: string
    changes: string
    correction: Record<string, unknown> | null
    observation: Record<string, unknown> | null
    now: Date
  }): Promise<{ draft: ReviewCenterDraftRecord; itemRevision: number }> {
    return this.db.transaction().execute(async (trx) => {
      const itemRevision = input.expectedRevision + 1
      const updated = await trx
        .updateTable('review_item')
        .set({ status: 'draft', revision: itemRevision, updated_at: input.now })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.item.id)
        .where('revision', '=', String(input.expectedRevision))
        .where('status', 'in', ['awaiting_review', 'draft'])
        .returning('id')
        .executeTakeFirst()
      if (!updated) {
        throw new ReviewCenterPersistenceError(
          'STALE_REVIEW_REVISION',
          'The review item changed before the draft could be saved.'
        )
      }

      const existing = await trx
        .selectFrom('review_draft')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('item_id', '=', input.item.id)
        .where('reviewer_user_id', '=', input.reviewerUserId)
        .executeTakeFirst()
      const draftRevision = existing ? numeric(existing.revision, 'draft revision') + 1 : 1
      const draftId = existing?.id ?? randomUUID()
      const draftRow = await trx
        .insertInto('review_draft')
        .values({
          id: draftId,
          tenant_id: input.tenantId,
          item_id: input.item.id,
          reviewer_user_id: input.reviewerUserId,
          human_decision: input.decision,
          notes: input.notes,
          changes_text: input.changes,
          correction_json: input.correction,
          observation_input_json: input.observation,
          revision: draftRevision,
          created_at: existing?.created_at ?? input.now,
          updated_at: input.now,
        })
        .onConflict((conflict) =>
          conflict.columns(['tenant_id', 'item_id', 'reviewer_user_id']).doUpdateSet({
            human_decision: input.decision,
            notes: input.notes,
            changes_text: input.changes,
            correction_json: input.correction,
            observation_input_json: input.observation,
            revision: draftRevision,
            updated_at: input.now,
          })
        )
        .returningAll()
        .executeTakeFirstOrThrow()

      await insertEvent(trx, {
        id: randomUUID(),
        tenantId: input.tenantId,
        batchId: input.item.batchId,
        itemId: input.item.id,
        decisionId: null,
        actorUserId: input.reviewerUserId,
        eventType: 'draft_saved',
        idempotencyKey: null,
        event: {
          item_revision: itemRevision,
          draft_revision: draftRevision,
          human_decision: input.decision,
          draft_content_hash: hashRepresentativeEvidence({
            notes: input.notes,
            changes: input.changes,
            correction: input.correction,
            observation: input.observation,
          }),
        },
        now: input.now,
      })
      return { draft: mapDraft(draftRow), itemRevision }
    })
  }

  async getDecisionByIdempotency(input: {
    tenantId: string
    idempotencyKey: string
  }): Promise<ReviewCenterDecisionRecord | null> {
    const row = await this.db
      .selectFrom('review_decision')
      .leftJoin('review_event', (join) =>
        join
          .onRef('review_event.tenant_id', '=', 'review_decision.tenant_id')
          .onRef('review_event.decision_id', '=', 'review_decision.id')
          .on('review_event.event_type', '=', 'item_finalized')
      )
      .select([
        'review_decision.id',
        'review_decision.tenant_id',
        'review_decision.item_id',
        'review_decision.idempotency_key',
        'review_decision.request_hash',
        'review_decision.finalized_at',
        'review_event.id as audit_ref',
      ])
      .where('review_decision.tenant_id', '=', input.tenantId)
      .where('review_decision.idempotency_key', '=', input.idempotencyKey)
      .executeTakeFirst()
    return row ? mapDecision(row) : null
  }

  async getObservationForm(input: {
    tenantId: string
    formId: string
  }): Promise<ReviewCenterObservationFormRecord | null> {
    const row = await this.db
      .selectFrom('review_observation_form')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.formId)
      .executeTakeFirst()
    if (!row) return null
    const form = representativeObservationFormSchema.parse(row.form_json)
    const observation =
      row.lane === 'au3'
        ? atomicUnitAu3RuntimeObservationSchema.parse(row.observation_json)
        : row.lane === 'm11_identity'
          ? memoryFirewallIdentityRepresentativeObservationSchema.parse(row.observation_json)
          : memoryFirewallMemoryRepresentativeObservationSchema.parse(row.observation_json)
    if (
      hashRepresentativeEvidence(form) !== row.form_hash ||
      hashRepresentativeEvidence(observation) !== row.observation_hash
    ) {
      throw new ReviewCenterPersistenceError(
        'REVIEW_OBSERVATION_FORM_TAMPERED',
        'The persisted reviewer observation form failed its canonical hash check.'
      )
    }
    const formRef = representativeObservationFormRefSchema.parse({
      formId: row.id,
      formRevision: row.form_revision,
      formHash: row.form_hash,
      observationHash: row.observation_hash,
      formSchema: row.form_schema,
      lane: row.lane,
      sourceItemRef: row.source_item_ref,
      reviewerPacketHash: row.reviewer_packet_hash,
    })
    return {
      tenantId: row.tenant_id,
      batchId: row.batch_id,
      itemId: row.item_id,
      decisionId: row.decision_id,
      reviewerUserId: row.reviewer_user_id,
      form,
      observation,
      formRef,
      createdAt: row.created_at,
    }
  }

  async finalizeItem(
    input: FinalizeReviewItemPersistenceInput
  ): Promise<ReviewCenterDecisionRecord> {
    try {
      return await this.db.transaction().execute(async (trx) => {
        const existing = await trx
          .selectFrom('review_decision')
          .select(['id', 'request_hash'])
          .where('tenant_id', '=', input.tenantId)
          .where('idempotency_key', '=', input.idempotencyKey)
          .executeTakeFirst()
        if (existing) {
          if (existing.request_hash !== input.requestHash) {
            throw new ReviewCenterPersistenceError(
              'REVIEW_IDEMPOTENCY_CONFLICT',
              'The idempotency key was already used for another finalization request.'
            )
          }
          const priorRow = await trx
            .selectFrom('review_decision')
            .leftJoin('review_event', (join) =>
              join
                .onRef('review_event.tenant_id', '=', 'review_decision.tenant_id')
                .onRef('review_event.decision_id', '=', 'review_decision.id')
                .on('review_event.event_type', '=', 'item_finalized')
            )
            .select([
              'review_decision.id',
              'review_decision.tenant_id',
              'review_decision.item_id',
              'review_decision.idempotency_key',
              'review_decision.request_hash',
              'review_decision.finalized_at',
              'review_event.id as audit_ref',
            ])
            .where('review_decision.tenant_id', '=', input.tenantId)
            .where('review_decision.idempotency_key', '=', input.idempotencyKey)
            .executeTakeFirst()
          const prior = priorRow ? mapDecision(priorRow) : null
          if (!prior) throw new Error('Finalized review decision could not be reloaded.')
          return prior
        }

        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.tenantId}:${input.keyEnvelopeId}`}, 0))`.execute(
          trx
        )
        const revoked = await trx
          .selectFrom('review_reviewer_key_revocation')
          .select('id')
          .where('tenant_id', '=', input.tenantId)
          .where('key_envelope_id', '=', input.keyEnvelopeId)
          .executeTakeFirst()
        if (revoked) {
          throw new ReviewCenterPersistenceError(
            'REVIEWER_KEY_REVOKED',
            'The reviewer signing key was revoked before finalization.'
          )
        }

        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.tenantId}:${input.item.batchId}`}, 0))`.execute(
          trx
        )
        const existingBatchReviewer = await trx
          .selectFrom('review_decision')
          .select('reviewer_user_id')
          .where('tenant_id', '=', input.tenantId)
          .where('batch_id', '=', input.item.batchId)
          .limit(1)
          .executeTakeFirst()
        if (
          existingBatchReviewer &&
          existingBatchReviewer.reviewer_user_id !== input.reviewerUserId
        ) {
          throw new ReviewCenterPersistenceError(
            'REVIEW_BATCH_REVIEWER_MISMATCH',
            'One independent reviewer must finalize every item in a canonical review batch.'
          )
        }

        const itemRevision = input.expectedRevision + 1
        const updated = await trx
          .updateTable('review_item')
          .set({
            status: 'finalized',
            revision: itemRevision,
            finalized_at: input.now,
            updated_at: input.now,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.item.id)
          .where('revision', '=', String(input.expectedRevision))
          .where('status', 'in', ['awaiting_review', 'draft'])
          .returning('id')
          .executeTakeFirst()
        if (!updated) {
          throw new ReviewCenterPersistenceError(
            'STALE_REVIEW_REVISION',
            'The review item changed before it could be finalized.'
          )
        }

        await trx
          .insertInto('review_decision')
          .values({
            id: input.decisionId,
            tenant_id: input.tenantId,
            batch_id: input.item.batchId,
            item_id: input.item.id,
            reviewer_user_id: input.reviewerUserId,
            key_envelope_id: input.keyEnvelopeId,
            idempotency_key: input.idempotencyKey,
            request_hash: input.requestHash,
            item_revision: input.expectedRevision,
            human_decision: input.humanDecision,
            mapped_outcome: input.mappedOutcome,
            mapped_disposition_class: input.mappedDispositionClass,
            reason_code: input.reasonCode,
            packet_hash: input.packetHash,
            reviewer_packet_hash: input.reviewerPacketHash,
            source_hash: input.sourceHash,
            policy_hash: input.policyHash,
            policy_version: input.policyVersion,
            decision_artifact_json: input.decisionArtifact,
            decision_artifact_hash: input.decisionArtifactHash,
            signed_payload_hash: input.signedPayloadHash,
            signature_base64: input.signatureBase64,
            finalized_at: input.now,
            created_at: input.now,
          })
          .execute()

        if (input.observationForm) {
          const { form, observation, formRef } = input.observationForm
          await trx
            .insertInto('review_observation_form')
            .values({
              id: formRef.formId,
              tenant_id: input.tenantId,
              batch_id: input.item.batchId,
              item_id: input.item.id,
              decision_id: input.decisionId,
              reviewer_user_id: input.reviewerUserId,
              form_revision: formRef.formRevision,
              lane: formRef.lane,
              form_schema: formRef.formSchema,
              source_item_ref: formRef.sourceItemRef,
              reviewer_packet_hash: formRef.reviewerPacketHash,
              measurement_artifact_ref: form.measurementEvidence.artifactRef,
              measurement_artifact_hash: form.measurementEvidence.artifactHash,
              measurement_artifact_schema: form.measurementEvidence.artifactSchema,
              form_json: form,
              form_hash: formRef.formHash,
              observation_json: observation,
              observation_hash: formRef.observationHash,
              created_at: input.now,
            })
            .execute()
        }

        await insertEvent(trx, {
          id: input.auditRef,
          tenantId: input.tenantId,
          batchId: input.item.batchId,
          itemId: input.item.id,
          decisionId: input.decisionId,
          actorUserId: input.reviewerUserId,
          eventType: 'item_finalized',
          idempotencyKey: `finalize:${input.idempotencyKey}`,
          event: {
            request_hash: input.requestHash,
            decision_artifact_hash: input.decisionArtifactHash,
            item_revision: input.expectedRevision,
            bulk_preview_id: input.bulkPreviewId ?? null,
            observation_form_id: input.observationForm?.formRef.formId ?? null,
            observation_form_hash: input.observationForm?.formRef.formHash ?? null,
          },
          now: input.now,
        })

        const remaining = await trx
          .selectFrom('review_item')
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .where('tenant_id', '=', input.tenantId)
          .where('batch_id', '=', input.item.batchId)
          .where('status', '!=', 'finalized')
          .executeTakeFirstOrThrow()
        if (numeric(remaining.count, 'remaining review item count') === 0) {
          const finalizedBatch = await trx
            .updateTable('review_batch')
            .set({
              status: 'finalized',
              revision: sql`revision + 1`,
              finalized_at: input.now,
            })
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', input.item.batchId)
            .where('status', '=', 'open')
            .returning('id')
            .executeTakeFirst()
          if (finalizedBatch) {
            const handoffId = randomUUID()
            await trx
              .insertInto('review_evaluation_handoff')
              .values({
                id: handoffId,
                tenant_id: input.tenantId,
                batch_id: input.item.batchId,
                source_kind: input.item.batch.sourceKind,
                status: 'pending',
                attempt_count: 0,
                artifact_schema: null,
                artifact_json: null,
                artifact_hash: null,
                last_error_code: null,
                last_error_message: null,
                created_at: input.now,
                updated_at: input.now,
                materialized_at: null,
              })
              .onConflict((conflict) => conflict.columns(['tenant_id', 'batch_id']).doNothing())
              .execute()
            await insertEvent(trx, {
              id: randomUUID(),
              tenantId: input.tenantId,
              batchId: input.item.batchId,
              itemId: null,
              decisionId: null,
              actorUserId: input.reviewerUserId,
              eventType: 'evaluation_handoff_queued',
              idempotencyKey: `evaluation-handoff:${input.item.batchId}`,
              event: {
                handoff_id: handoffId,
                source_kind: input.item.batch.sourceKind,
              },
              now: input.now,
            })
          }
        }

        return {
          id: input.decisionId,
          tenantId: input.tenantId,
          itemId: input.item.id,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          finalizedAt: input.now,
          status: 'finalized',
          auditRef: input.auditRef,
        }
      })
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      const prior = await this.getDecisionByIdempotency({
        tenantId: input.tenantId,
        idempotencyKey: input.idempotencyKey,
      })
      if (prior) {
        if (prior.requestHash === input.requestHash && prior.itemId === input.item.id) return prior
        throw new ReviewCenterPersistenceError(
          'REVIEW_IDEMPOTENCY_CONFLICT',
          'The idempotency key was already used for another finalization request.'
        )
      }
      throw new ReviewCenterPersistenceError(
        'STALE_REVIEW_REVISION',
        'The review item was finalized concurrently and is now read-only.'
      )
    }
  }

  async createBulkPreview(
    input: CreateReviewBulkPreviewPersistenceInput
  ): Promise<ReviewCenterBulkPreviewRecord> {
    return this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('review_bulk_preview')
        .values({
          id: input.id,
          tenant_id: input.tenantId,
          reviewer_user_id: input.reviewerUserId,
          human_decision: input.decision,
          notes: input.notes,
          changes_text: input.changes,
          correction_json: input.correction,
          selection_hash: input.selectionHash,
          compatibility_hash: input.compatibilityHash,
          revision: 1,
          expires_at: input.expiresAt,
          created_at: input.now,
        })
        .execute()

      for (const entry of input.items) {
        await trx
          .insertInto('review_bulk_preview_item')
          .values({
            id: entry.id,
            tenant_id: input.tenantId,
            preview_id: input.id,
            item_id: entry.item.id,
            expected_revision: entry.item.revision,
            eligible: entry.eligible,
            incompatibility_reason: entry.incompatibilityReason,
            created_at: input.now,
          })
          .execute()
        await insertEvent(trx, {
          id: entry.eventId,
          tenantId: input.tenantId,
          batchId: entry.item.batchId,
          itemId: entry.item.id,
          decisionId: null,
          actorUserId: input.reviewerUserId,
          eventType: 'bulk_previewed',
          idempotencyKey: null,
          event: {
            preview_id: input.id,
            selection_hash: input.selectionHash,
            expected_revision: entry.item.revision,
            eligible: entry.eligible,
            incompatibility_reason: entry.incompatibilityReason,
          },
          now: input.now,
        })
      }
      return {
        id: input.id,
        tenantId: input.tenantId,
        reviewerUserId: input.reviewerUserId,
        decision: input.decision,
        notes: input.notes,
        changes: input.changes,
        correction: input.correction,
        selectionHash: input.selectionHash,
        compatibilityHash: input.compatibilityHash,
        revision: 1,
        expiresAt: input.expiresAt,
        createdAt: input.now,
        items: input.items.map((entry) => ({
          id: entry.id,
          itemId: entry.item.id,
          expectedRevision: entry.item.revision,
          eligible: entry.eligible,
          incompatibilityReason: entry.incompatibilityReason,
          item: entry.item,
        })),
      }
    })
  }

  async getBulkPreview(input: {
    tenantId: string
    previewId: string
  }): Promise<ReviewCenterBulkPreviewRecord | null> {
    const preview = await this.db
      .selectFrom('review_bulk_preview')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.previewId)
      .executeTakeFirst()
    if (!preview) return null
    const entries = await this.db
      .selectFrom('review_bulk_preview_item')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('preview_id', '=', input.previewId)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute()
    const items = await this.getItems({
      tenantId: input.tenantId,
      itemIds: entries.map((entry) => entry.item_id),
    })
    const itemById = new Map(items.map((item) => [item.id, item]))
    return {
      id: preview.id,
      tenantId: preview.tenant_id,
      reviewerUserId: preview.reviewer_user_id,
      decision: preview.human_decision,
      notes: preview.notes,
      changes: preview.changes_text,
      correction: preview.correction_json,
      selectionHash: preview.selection_hash,
      compatibilityHash: preview.compatibility_hash,
      revision: numeric(preview.revision, 'bulk preview revision'),
      expiresAt: preview.expires_at,
      createdAt: preview.created_at,
      items: entries.map((entry) => ({
        id: entry.id,
        itemId: entry.item_id,
        expectedRevision: numeric(entry.expected_revision, 'bulk expected revision'),
        eligible: entry.eligible,
        incompatibilityReason: entry.incompatibility_reason,
        item: requiredItem(itemById, entry.item_id),
      })),
    }
  }

  async getBulkConfirmationByIdempotency(input: {
    tenantId: string
    idempotencyKey: string
  }): Promise<ReviewCenterBulkConfirmationRecord | null> {
    const row = await this.db
      .selectFrom('review_bulk_confirmation')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('idempotency_key', '=', input.idempotencyKey)
      .executeTakeFirst()
    if (!row) return null
    return mapBulkConfirmation(row)
  }

  async getBulkConfirmationByPreview(input: {
    tenantId: string
    previewId: string
  }): Promise<ReviewCenterBulkConfirmationRecord | null> {
    const row = await this.db
      .selectFrom('review_bulk_confirmation')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('preview_id', '=', input.previewId)
      .executeTakeFirst()
    return row ? mapBulkConfirmation(row) : null
  }

  async saveBulkConfirmation(
    input: SaveReviewBulkConfirmationPersistenceInput
  ): Promise<ReviewCenterBulkConfirmationRecord> {
    try {
      return await this.db.transaction().execute(async (trx) => {
        const existing = await trx
          .selectFrom('review_bulk_confirmation')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('idempotency_key', '=', input.idempotencyKey)
          .executeTakeFirst()
        if (existing) {
          if (existing.request_hash !== input.requestHash) {
            throw new ReviewCenterPersistenceError(
              'REVIEW_IDEMPOTENCY_CONFLICT',
              'The idempotency key was already used for another bulk confirmation.'
            )
          }
          return mapBulkConfirmation(existing)
        }
        const priorPreviewConfirmation = await trx
          .selectFrom('review_bulk_confirmation')
          .select(['id', 'idempotency_key'])
          .where('tenant_id', '=', input.tenantId)
          .where('preview_id', '=', input.previewId)
          .executeTakeFirst()
        if (priorPreviewConfirmation) {
          throw new ReviewCenterPersistenceError(
            'REVIEW_BULK_ALREADY_CONFIRMED',
            'This immutable bulk preview was already confirmed with another idempotency key.'
          )
        }
        await trx
          .insertInto('review_bulk_confirmation')
          .values({
            id: input.id,
            tenant_id: input.tenantId,
            preview_id: input.previewId,
            reviewer_user_id: input.reviewerUserId,
            idempotency_key: input.idempotencyKey,
            request_hash: input.requestHash,
            result_json: { ...input.result, auditRef: input.auditRef },
            confirmed_at: input.now,
            created_at: input.now,
          })
          .execute()
        await insertEvent(trx, {
          id: input.auditRef,
          tenantId: input.tenantId,
          batchId: null,
          itemId: null,
          decisionId: null,
          actorUserId: input.reviewerUserId,
          eventType: 'bulk_confirmed',
          idempotencyKey: `bulk-confirm:${input.idempotencyKey}`,
          event: {
            preview_id: input.previewId,
            request_hash: input.requestHash,
            processed_count: input.result.processedCount,
            conflict_count: input.result.conflicts.length,
          },
          now: input.now,
        })
        return {
          id: input.id,
          tenantId: input.tenantId,
          previewId: input.previewId,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          result: { ...input.result, auditRef: input.auditRef },
          confirmedAt: input.now,
          auditRef: input.auditRef,
        }
      })
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      const exact = await this.getBulkConfirmationByIdempotency({
        tenantId: input.tenantId,
        idempotencyKey: input.idempotencyKey,
      })
      if (exact) {
        if (exact.requestHash === input.requestHash && exact.previewId === input.previewId) {
          return exact
        }
        throw new ReviewCenterPersistenceError(
          'REVIEW_IDEMPOTENCY_CONFLICT',
          'The idempotency key was already used for another bulk confirmation.'
        )
      }
      if (
        await this.getBulkConfirmationByPreview({
          tenantId: input.tenantId,
          previewId: input.previewId,
        })
      ) {
        throw new ReviewCenterPersistenceError(
          'REVIEW_BULK_ALREADY_CONFIRMED',
          'This immutable bulk preview was already confirmed with another idempotency key.'
        )
      }
      throw error
    }
  }

  async registerBatch(
    input: RegisterReviewBatchPersistenceInput
  ): Promise<{ batch: ReviewCenterBatchRecord; created: boolean }> {
    return this.db.transaction().execute(async (trx) => {
      const inserted = await trx
        .insertInto('review_batch')
        .values({
          id: input.batch.id,
          tenant_id: input.batch.tenantId,
          source_kind: input.batch.sourceKind,
          packet_source_ref: input.batch.packetSourceRef,
          reviewer_packet_source_ref: input.batch.reviewerPacketSourceRef,
          policy_source_ref: input.batch.policySourceRef,
          packet_hash: input.batch.packetHash,
          reviewer_packet_hash: input.batch.reviewerPacketHash,
          source_snapshot_hash: input.batch.sourceSnapshotHash,
          policy_hash: input.batch.policyHash,
          policy_version: input.batch.policyVersion,
          schema_version: input.batch.schemaVersion,
          status: 'open',
          revision: 1,
          created_by: input.batch.createdBy,
          created_at: input.now,
          finalized_at: null,
        })
        .onConflict((conflict) =>
          conflict.columns(['tenant_id', 'packet_source_ref', 'packet_hash']).doNothing()
        )
        .returning('id')
        .executeTakeFirst()
      for (const item of input.items) {
        await trx
          .insertInto('review_item')
          .values({
            id: item.id,
            tenant_id: input.batch.tenantId,
            batch_id: input.batch.id,
            source_item_ref: item.sourceItemRef,
            source_ref: item.sourceRef,
            source_hash: item.sourceHash,
            lane: item.lane,
            schema_version: item.schemaVersion,
            review_type: item.reviewType,
            title: item.title,
            source_label: item.sourceLabel,
            review_reason: item.reviewReason,
            risk: item.risk,
            status: 'awaiting_review',
            owner_user_id: item.ownerUserId,
            revision: 1,
            created_at: input.now,
            updated_at: input.now,
            finalized_at: null,
          })
          .onConflict((conflict) =>
            conflict.columns(['tenant_id', 'batch_id', 'source_item_ref']).doNothing()
          )
          .execute()
      }
      const row = await trx
        .selectFrom('review_batch')
        .selectAll()
        .where('tenant_id', '=', input.batch.tenantId)
        .where('packet_source_ref', '=', input.batch.packetSourceRef)
        .where('packet_hash', '=', input.batch.packetHash)
        .executeTakeFirst()
      if (!row) throw new Error('Registered review batch could not be reloaded.')
      if (input.platformAudit) {
        await insertPlatformReviewMutationEvent(trx, {
          audit: input.platformAudit,
          eventType: 'platform_review_batch_registered',
          batchId: row.id,
          result: {
            status: inserted ? 'succeeded' : 'noop',
            batch_id: row.id,
            created: Boolean(inserted),
            item_count: input.items.length,
          },
          now: input.now,
        })
      }
      return { batch: mapBatch(row), created: Boolean(inserted) }
    })
  }

  async recordPlatformMutationResult(input: {
    audit: PlatformReviewMutationAuditContext
    eventType: string
    batchId?: string | null
    result: PlatformReviewMutationResult
    now: Date
  }): Promise<void> {
    await this.db.transaction().execute((trx) => insertPlatformReviewMutationEvent(trx, input))
  }

  async listReviewerKeys(input: { tenantId: string }): Promise<ReviewCenterReviewerKeyRecord[]> {
    const rows = await this.keyQuery(this.db, input.tenantId)
      .orderBy('review_reviewer_key_envelope.created_at', 'desc')
      .execute()
    return rows.map(mapReviewerKey)
  }

  async getActiveReviewerKey(input: {
    tenantId: string
    reviewerUserId: string
  }): Promise<ReviewCenterReviewerKeyRecord | null> {
    const row = await this.keyQuery(this.db, input.tenantId)
      .where('review_reviewer_key_envelope.reviewer_user_id', '=', input.reviewerUserId)
      .where('review_reviewer_key_revocation.id', 'is', null)
      .orderBy('review_reviewer_key_envelope.key_version', 'desc')
      .executeTakeFirst()
    return row ? mapReviewerKey(row) : null
  }

  async enrollReviewerKey(
    input: EnrollReviewerKeyPersistenceInput
  ): Promise<ReviewCenterReviewerKeyRecord> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.tenantId}:${input.reviewerUserId}`}, 0))`.execute(
        trx
      )
      const active = await this.keyQuery(trx, input.tenantId)
        .where('review_reviewer_key_envelope.reviewer_user_id', '=', input.reviewerUserId)
        .where('review_reviewer_key_revocation.id', 'is', null)
        .orderBy('review_reviewer_key_envelope.key_version', 'desc')
        .executeTakeFirst()
      if (active && !input.rotateExisting) {
        throw new ReviewCenterPersistenceError(
          'REVIEWER_KEY_ALREADY_ENROLLED',
          'The reviewer already has an active signing key.'
        )
      }
      if (active) {
        await trx
          .insertInto('review_reviewer_key_revocation')
          .values({
            id: randomUUID(),
            tenant_id: input.tenantId,
            key_envelope_id: active.id,
            reason: input.rotationReason ?? 'Rotated by a platform administrator.',
            revoked_by: input.createdBy,
            revoked_at: input.now,
          })
          .execute()
      }
      const latest = await trx
        .selectFrom('review_reviewer_key_envelope')
        .select((eb) => eb.fn.max('key_version').as('version'))
        .where('tenant_id', '=', input.tenantId)
        .where('reviewer_user_id', '=', input.reviewerUserId)
        .executeTakeFirst()
      const keyVersion = Number(latest?.version ?? 0) + 1
      await trx
        .insertInto('review_reviewer_key_envelope')
        .values({
          id: input.id,
          tenant_id: input.tenantId,
          reviewer_user_id: input.reviewerUserId,
          key_id: input.keyId,
          key_version: keyVersion,
          algorithm: 'ed25519',
          public_key_pem: input.publicKeyPem,
          public_key_fingerprint: input.publicKeyFingerprint,
          encrypted_private_key: input.encryptedPrivateKey,
          wrapping_key_version: input.wrappingKeyVersion,
          created_by: input.createdBy,
          created_at: input.now,
        })
        .execute()
      await insertEvent(trx, {
        id: input.eventId,
        tenantId: input.tenantId,
        batchId: null,
        itemId: null,
        decisionId: null,
        actorUserId: input.createdBy,
        eventType: active ? 'reviewer_key_rotated' : 'reviewer_key_enrolled',
        idempotencyKey: null,
        event: {
          key_envelope_id: input.id,
          reviewer_user_id: input.reviewerUserId,
          key_id: input.keyId,
          key_version: keyVersion,
          public_key_fingerprint: input.publicKeyFingerprint,
          replaced_key_envelope_id: active?.id ?? null,
        },
        now: input.now,
      })
      const row = await this.keyQuery(trx, input.tenantId)
        .where('review_reviewer_key_envelope.id', '=', input.id)
        .executeTakeFirstOrThrow()
      return mapReviewerKey(row)
    })
  }

  async revokeReviewerKey(
    input: RevokeReviewerKeyPersistenceInput
  ): Promise<ReviewCenterReviewerKeyRecord> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.tenantId}:${input.keyEnvelopeId}`}, 0))`.execute(
        trx
      )
      const key = await this.keyQuery(trx, input.tenantId)
        .where('review_reviewer_key_envelope.id', '=', input.keyEnvelopeId)
        .executeTakeFirst()
      if (!key) {
        throw new ReviewCenterPersistenceError(
          'REVIEWER_KEY_NOT_FOUND',
          'The reviewer signing key does not exist in this tenant.'
        )
      }
      if (key.revoked_at) return mapReviewerKey(key)
      await trx
        .insertInto('review_reviewer_key_revocation')
        .values({
          id: input.id,
          tenant_id: input.tenantId,
          key_envelope_id: input.keyEnvelopeId,
          reason: input.reason,
          revoked_by: input.revokedBy,
          revoked_at: input.now,
        })
        .execute()
      await insertEvent(trx, {
        id: input.eventId,
        tenantId: input.tenantId,
        batchId: null,
        itemId: null,
        decisionId: null,
        actorUserId: input.revokedBy,
        eventType: 'reviewer_key_revoked',
        idempotencyKey: null,
        event: { key_envelope_id: input.keyEnvelopeId, reason: input.reason },
        now: input.now,
      })
      return {
        ...mapReviewerKey(key),
        revokedAt: input.now,
        revocationReason: input.reason,
      }
    })
  }

  private keyQuery(db: ReviewDb, tenantId: string) {
    return db
      .selectFrom('review_reviewer_key_envelope')
      .leftJoin('review_reviewer_key_revocation', (join) =>
        join
          .onRef(
            'review_reviewer_key_revocation.tenant_id',
            '=',
            'review_reviewer_key_envelope.tenant_id'
          )
          .onRef(
            'review_reviewer_key_revocation.key_envelope_id',
            '=',
            'review_reviewer_key_envelope.id'
          )
      )
      .select([
        'review_reviewer_key_envelope.id',
        'review_reviewer_key_envelope.tenant_id',
        'review_reviewer_key_envelope.reviewer_user_id',
        'review_reviewer_key_envelope.key_id',
        'review_reviewer_key_envelope.key_version',
        'review_reviewer_key_envelope.algorithm',
        'review_reviewer_key_envelope.public_key_pem',
        'review_reviewer_key_envelope.public_key_fingerprint',
        'review_reviewer_key_envelope.encrypted_private_key',
        'review_reviewer_key_envelope.wrapping_key_version',
        'review_reviewer_key_envelope.created_by',
        'review_reviewer_key_envelope.created_at',
        'review_reviewer_key_revocation.revoked_at',
        'review_reviewer_key_revocation.reason as revocation_reason',
      ])
      .where('review_reviewer_key_envelope.tenant_id', '=', tenantId)
  }

  private async getBatch(
    tenantId: string,
    batchId: string
  ): Promise<ReviewCenterBatchRecord | null> {
    const row = await this.db
      .selectFrom('review_batch')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', batchId)
      .executeTakeFirst()
    return row ? mapBatch(row) : null
  }

  private async loadBatches(
    tenantId: string,
    batchIds: readonly string[]
  ): Promise<Map<string, ReviewCenterBatchRecord>> {
    const uniqueIds = [...new Set(batchIds)]
    if (uniqueIds.length === 0) return new Map()
    const rows = await this.db
      .selectFrom('review_batch')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', uniqueIds)
      .execute()
    return new Map(rows.map((row) => [row.id, mapBatch(row)]))
  }
}

function mapBatch(row: Selectable<Database['review_batch']>): ReviewCenterBatchRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    sourceKind: row.source_kind,
    packetSourceRef: row.packet_source_ref,
    reviewerPacketSourceRef: row.reviewer_packet_source_ref,
    policySourceRef: row.policy_source_ref,
    packetHash: row.packet_hash,
    reviewerPacketHash: row.reviewer_packet_hash,
    sourceSnapshotHash: row.source_snapshot_hash,
    policyHash: row.policy_hash,
    policyVersion: row.policy_version,
    schemaVersion: row.schema_version,
    status: row.status,
    revision: numeric(row.revision, 'batch revision'),
    createdAt: row.created_at,
    finalizedAt: row.finalized_at,
  }
}

function mapItem(
  row: Selectable<Database['review_item']>,
  batch: ReviewCenterBatchRecord
): ReviewCenterItemRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    batchId: row.batch_id,
    sourceItemRef: row.source_item_ref,
    sourceRef: row.source_ref,
    sourceHash: row.source_hash,
    lane: row.lane,
    schemaVersion: row.schema_version,
    reviewType: row.review_type,
    title: row.title,
    sourceLabel: row.source_label,
    reviewReason: row.review_reason,
    risk: row.risk,
    status: row.status,
    ownerUserId: row.owner_user_id,
    revision: numeric(row.revision, 'item revision'),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finalizedAt: row.finalized_at,
    batch,
  }
}

function mapDraft(row: Selectable<Database['review_draft']>): ReviewCenterDraftRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    itemId: row.item_id,
    reviewerUserId: row.reviewer_user_id,
    decision: row.human_decision,
    notes: row.notes,
    changes: row.changes_text,
    correction: row.correction_json,
    observation: row.observation_input_json,
    revision: numeric(row.revision, 'draft revision'),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapDecision(row: {
  id: string
  tenant_id: string
  item_id: string
  idempotency_key: string
  request_hash: string
  finalized_at: Date
  audit_ref: string | null
}): ReviewCenterDecisionRecord {
  if (!row.audit_ref) throw new Error('Finalized review decision is missing its audit event.')
  return {
    id: row.id,
    tenantId: row.tenant_id,
    itemId: row.item_id,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    finalizedAt: row.finalized_at,
    status: 'finalized',
    auditRef: row.audit_ref,
  }
}

function mapReviewerKey(row: {
  id: string
  tenant_id: string
  reviewer_user_id: string
  key_id: string
  key_version: number
  algorithm: 'ed25519'
  public_key_pem: string
  public_key_fingerprint: string
  encrypted_private_key: string
  wrapping_key_version: string
  created_by: string
  created_at: Date
  revoked_at: Date | null
  revocation_reason: string | null
}): ReviewCenterReviewerKeyRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    reviewerUserId: row.reviewer_user_id,
    keyId: row.key_id,
    keyVersion: row.key_version,
    algorithm: row.algorithm,
    publicKeyPem: row.public_key_pem,
    publicKeyFingerprint: row.public_key_fingerprint,
    encryptedPrivateKey: row.encrypted_private_key,
    wrappingKeyVersion: row.wrapping_key_version,
    createdBy: row.created_by,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    revocationReason: row.revocation_reason,
  }
}

function mapBulkConfirmation(
  row: Selectable<Database['review_bulk_confirmation']>
): ReviewCenterBulkConfirmationRecord {
  const result = row.result_json as ReviewBulkConfirmResult
  return {
    id: row.id,
    tenantId: row.tenant_id,
    previewId: row.preview_id,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    result,
    confirmedAt: row.confirmed_at,
    auditRef: result.auditRef,
  }
}

async function insertEvent(
  db: ReviewDb,
  input: {
    id: string
    tenantId: string
    batchId: string | null
    itemId: string | null
    decisionId: string | null
    actorUserId: string | null
    eventType: string
    idempotencyKey: string | null
    event: Record<string, unknown>
    now: Date
  }
): Promise<void> {
  await db
    .insertInto('review_event')
    .values({
      id: input.id,
      tenant_id: input.tenantId,
      batch_id: input.batchId,
      item_id: input.itemId,
      decision_id: input.decisionId,
      actor_user_id: input.actorUserId,
      event_type: input.eventType,
      idempotency_key: input.idempotencyKey,
      event_hash: hashRepresentativeEvidence({
        tenant_id: input.tenantId,
        batch_id: input.batchId,
        item_id: input.itemId,
        decision_id: input.decisionId,
        actor_user_id: input.actorUserId,
        event_type: input.eventType,
        event: input.event,
        created_at: input.now.toISOString(),
      }),
      event_json: input.event,
      created_at: input.now,
    })
    .execute()
}

export async function insertPlatformReviewMutationEvent(
  db: Transaction<Database>,
  input: {
    audit: PlatformReviewMutationAuditContext
    eventType: string
    batchId?: string | null
    result: PlatformReviewMutationResult
    now: Date
  }
): Promise<void> {
  const reason = input.audit.reason.trim()
  if (reason.length < 3 || reason.length > 500) {
    throw new Error('Platform Review Center mutation reason is invalid.')
  }
  await insertEvent(db, {
    id: randomUUID(),
    tenantId: input.audit.targetTenantId,
    batchId: input.batchId ?? null,
    itemId: null,
    decisionId: null,
    actorUserId: input.audit.actorUserId,
    eventType: input.eventType,
    idempotencyKey: null,
    event: {
      schema: PLATFORM_REVIEW_MUTATION_AUDIT_SCHEMA,
      actor_kind: 'platform_admin',
      target_tenant_id: input.audit.targetTenantId,
      operation: input.audit.operation,
      request_id: input.audit.requestId,
      reason,
      result: input.result,
    },
    now: input.now,
  })
}

function numeric(value: string | number | bigint, label: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Invalid ${label}.`)
  return parsed
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  )
}

function requiredBatch(
  batches: ReadonlyMap<string, ReviewCenterBatchRecord>,
  batchId: string
): ReviewCenterBatchRecord {
  const batch = batches.get(batchId)
  if (!batch) throw new Error('Review item references an unavailable tenant batch.')
  return batch
}

function requiredItem(
  items: ReadonlyMap<string, ReviewCenterItemRecord>,
  itemId: string
): ReviewCenterItemRecord {
  const item = items.get(itemId)
  if (!item) throw new Error('Bulk preview references an unavailable tenant item.')
  return item
}

function presentationStatusToPersisted(value: string): string | null {
  if (value === 'awaiting_review') return 'awaiting_review'
  if (value === 'approved') return 'finalized'
  if (value === 'blocked' || value === 'evidence_needed') return 'blocked'
  if (value === 'operational') return 'draft'
  return value
}
