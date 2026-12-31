import { sql, type Kysely, type Selectable } from 'kysely'

import { getDatabase, type Database } from '../../../config/database'
import {
  representativeBlindReviewPacketSchemaV2,
  representativeInternalPacketSchemaV2,
  signedRepresentativeDispositionSchemaV2,
} from '../../atomic-units/promotion/RepresentativeEvidenceAdjudicationV2'
import { representativeReviewPolicySchema } from '../../atomic-units/promotion/RepresentativeEvidenceAdjudicationContracts'
import { hashRepresentativeEvidence } from '../../atomic-units/promotion/RepresentativeEvidenceContracts'
import {
  parseToolBrokerRepresentativeSuiteReport,
  TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA,
} from '../../../toolbroker/rollout/ToolBrokerRepresentativeSuite'
import type { ReviewCenterDecisionSigner } from '../ReviewCenterSigner'
import {
  insertPlatformReviewMutationEvent,
  type PlatformReviewMutationAuditContext,
  type ReviewCenterRepository,
} from '../ReviewCenterRepository'
import {
  EvaluationReviewBridgeError,
  mapFinalizedRepresentativeV2Decisions,
  mapFinalizedToolBrokerM13Decisions,
  type RepresentativeObservationFormResolver,
} from './EvaluationToReviewBridge'
import type {
  FinalizedHumanReviewDecision,
  ImmutableEvaluationArtifactEnvelope,
} from './EvaluationReviewBridgeContracts'
import {
  AU3_REVIEW_OBSERVATION_FORM_SCHEMA,
  M11_IDENTITY_REVIEW_OBSERVATION_FORM_SCHEMA,
  M11_MEMORY_REVIEW_OBSERVATION_FORM_SCHEMA,
} from './RepresentativeObservationForms'

const ARTIFACT_REF_PATTERN = /^tool-broker-artifact:([0-9a-f-]{36})$/i
const HANDOFF_SCHEMA = 'sara.review-center.evaluation-handoff.v1' as const
const STALE_PROCESSING_AFTER_MS = 5 * 60 * 1_000

export type ReviewCenterEvaluationHandoffStatus =
  | 'pending'
  | 'processing'
  | 'materialized'
  | 'blocked'
  | 'error'

export interface ReviewCenterEvaluationHandoffSummary {
  schema: 'sara.review-center.evaluation-handoff-summary.v1'
  counts: Record<ReviewCenterEvaluationHandoffStatus | 'total', number>
  issues: Array<{
    sourceLabel: string
    status: 'pending' | 'processing' | 'blocked' | 'error'
    message: string
    updatedAt: string
    retryable: boolean
  }>
}

export interface ReviewCenterEvaluationHandoffProcessResult {
  processedCount: number
  materializedCount: number
  blockedCount: number
  errorCount: number
  summary: ReviewCenterEvaluationHandoffSummary
}

export interface ReviewCenterEvaluationHandoffProcessor {
  processBatch(input: {
    tenantId: string
    batchId: string
    platformAudit?: PlatformReviewMutationAuditContext
  }): Promise<{ status: 'not_ready' | 'materialized' | 'blocked' | 'error' }>
  getSummary(input: { tenantId: string }): Promise<ReviewCenterEvaluationHandoffSummary>
  processPending(input: {
    tenantId: string
    limit: number
    platformAudit?: PlatformReviewMutationAuditContext
  }): Promise<ReviewCenterEvaluationHandoffProcessResult>
}

export class ReviewCenterEvaluationHandoffService implements ReviewCenterEvaluationHandoffProcessor {
  constructor(
    private readonly repository: ReviewCenterRepository,
    private readonly signer: ReviewCenterDecisionSigner,
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly now: () => Date = () => new Date()
  ) {}

  async getSummary(input: { tenantId: string }): Promise<ReviewCenterEvaluationHandoffSummary> {
    const rows = await this.db
      .selectFrom('review_evaluation_handoff')
      .select(['source_kind', 'status', 'last_error_message', 'updated_at'])
      .where('tenant_id', '=', input.tenantId)
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'asc')
      .execute()
    const counts: ReviewCenterEvaluationHandoffSummary['counts'] = {
      total: rows.length,
      pending: 0,
      processing: 0,
      materialized: 0,
      blocked: 0,
      error: 0,
    }
    for (const row of rows) counts[row.status] += 1
    const issues: ReviewCenterEvaluationHandoffSummary['issues'] = []
    for (const row of rows) {
      if (row.status === 'materialized') continue
      issues.push({
        sourceLabel: sourceKindLabel(row.source_kind),
        status: row.status,
        message: handoffStatusMessage(row.status, row.last_error_message),
        updatedAt: row.updated_at.toISOString(),
        retryable: row.status !== 'processing',
      })
      if (issues.length === 20) break
    }
    return {
      schema: 'sara.review-center.evaluation-handoff-summary.v1',
      counts,
      issues,
    }
  }

  async processPending(input: {
    tenantId: string
    limit: number
    platformAudit?: PlatformReviewMutationAuditContext
  }): Promise<ReviewCenterEvaluationHandoffProcessResult> {
    assertPlatformAuditTarget(input.platformAudit, input.tenantId)
    const limit = Math.max(1, Math.min(25, Math.trunc(input.limit)))
    const staleBefore = new Date(this.now().getTime() - STALE_PROCESSING_AFTER_MS)
    let recoveryTransitionCount = 0
    if (input.platformAudit) {
      await this.db.transaction().execute(async (trx) => {
        const stale = await trx
          .updateTable('review_evaluation_handoff')
          .set({
            status: 'error',
            last_error_code: 'REVIEW_HANDOFF_STALE_RECOVERED',
            last_error_message:
              'A prior handoff attempt stopped reporting progress and was released for retry.',
            updated_at: this.now(),
          })
          .where('tenant_id', '=', input.tenantId)
          .where('status', '=', 'processing')
          .where('updated_at', '<', staleBefore)
          .returning(['id', 'batch_id'])
          .execute()
        for (const row of stale) {
          await insertPlatformReviewMutationEvent(trx, {
            audit: input.platformAudit!,
            eventType: 'platform_review_handoff_stale_recovered',
            batchId: row.batch_id,
            result: {
              status: 'failed',
              handoff_id: row.id,
              transition: 'processing->error',
              error_code: 'REVIEW_HANDOFF_STALE_RECOVERED',
            },
            now: this.now(),
          })
        }
        const blocked = await trx
          .updateTable('review_evaluation_handoff')
          .set({ status: 'error', updated_at: this.now() })
          .where('tenant_id', '=', input.tenantId)
          .where('status', '=', 'blocked')
          .returning(['id', 'batch_id'])
          .execute()
        recoveryTransitionCount = stale.length + blocked.length
        for (const row of blocked) {
          await insertPlatformReviewMutationEvent(trx, {
            audit: input.platformAudit!,
            eventType: 'platform_review_handoff_released',
            batchId: row.batch_id,
            result: {
              status: 'succeeded',
              handoff_id: row.id,
              transition: 'blocked->error',
            },
            now: this.now(),
          })
        }
      })
    } else {
      await this.db
        .updateTable('review_evaluation_handoff')
        .set({
          status: 'error',
          last_error_code: 'REVIEW_HANDOFF_STALE_RECOVERED',
          last_error_message:
            'A prior handoff attempt stopped reporting progress and was released for retry.',
          updated_at: this.now(),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('status', '=', 'processing')
        .where('updated_at', '<', staleBefore)
        .execute()
      await this.db
        .updateTable('review_evaluation_handoff')
        .set({ status: 'error', updated_at: this.now() })
        .where('tenant_id', '=', input.tenantId)
        .where('status', '=', 'blocked')
        .execute()
    }

    const candidates = await this.db
      .selectFrom('review_evaluation_handoff')
      .select('batch_id')
      .where('tenant_id', '=', input.tenantId)
      .where('status', 'in', ['pending', 'error'])
      .orderBy('updated_at', 'asc')
      .orderBy('id', 'asc')
      .limit(limit)
      .execute()
    const results: Array<'not_ready' | 'materialized' | 'blocked' | 'error'> = []
    for (const candidate of candidates) {
      const result = await this.processBatch({
        tenantId: input.tenantId,
        batchId: candidate.batch_id,
        platformAudit: input.platformAudit,
      })
      results.push(result.status)
    }
    if (
      input.platformAudit &&
      recoveryTransitionCount === 0 &&
      results.every((status) => status === 'not_ready')
    ) {
      await this.db.transaction().execute((trx) =>
        insertPlatformReviewMutationEvent(trx, {
          audit: input.platformAudit!,
          eventType: 'platform_review_handoff_processing_noop',
          result: {
            status: 'noop',
            candidate_count: candidates.length,
          },
          now: this.now(),
        })
      )
    }
    return {
      processedCount: results.length,
      materializedCount: results.filter((status) => status === 'materialized').length,
      blockedCount: results.filter((status) => status === 'blocked').length,
      errorCount: results.filter((status) => status === 'error').length,
      summary: await this.getSummary({ tenantId: input.tenantId }),
    }
  }

  async processBatch(input: {
    tenantId: string
    batchId: string
    platformAudit?: PlatformReviewMutationAuditContext
  }): Promise<{ status: 'not_ready' | 'materialized' | 'blocked' | 'error' }> {
    assertPlatformAuditTarget(input.platformAudit, input.tenantId)
    const claim = (db: Kysely<Database>) =>
      db
        .updateTable('review_evaluation_handoff')
        .set({
          status: 'processing',
          attempt_count: sql`attempt_count + 1`,
          last_error_code: null,
          last_error_message: null,
          updated_at: this.now(),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('batch_id', '=', input.batchId)
        .where('status', 'in', ['pending', 'error'])
        .returning(['id', 'source_kind'])
        .executeTakeFirst()
    const claimed = input.platformAudit
      ? await this.db.transaction().execute(async (trx) => {
          const row = await claim(trx)
          if (row) {
            await insertPlatformReviewMutationEvent(trx, {
              audit: input.platformAudit!,
              eventType: 'platform_review_handoff_claimed',
              batchId: input.batchId,
              result: {
                status: 'succeeded',
                handoff_id: row.id,
                transition: 'pending_or_error->processing',
              },
              now: this.now(),
            })
          }
          return row
        })
      : await claim(this.db)
    if (!claimed) {
      const existing = await this.db
        .selectFrom('review_evaluation_handoff')
        .select('status')
        .where('tenant_id', '=', input.tenantId)
        .where('batch_id', '=', input.batchId)
        .executeTakeFirst()
      return {
        status:
          existing?.status === 'materialized'
            ? 'materialized'
            : existing?.status === 'blocked'
              ? 'blocked'
              : existing?.status === 'error'
                ? 'error'
                : 'not_ready',
      }
    }

    try {
      const batch = await this.db
        .selectFrom('review_batch')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.batchId)
        .where('status', '=', 'finalized')
        .executeTakeFirst()
      if (!batch) {
        await this.releaseAsError(claimed.id, input.tenantId, input.batchId, input.platformAudit, {
          code: 'REVIEW_BATCH_NOT_FINALIZED',
          message: 'The canonical review batch is not finalized.',
        })
        return { status: 'error' }
      }
      const decisions = await this.loadDecisions(input.tenantId, input.batchId)
      const reviewers = [...new Set(decisions.map((decision) => decision.reviewerUserId))]
      if (reviewers.length !== 1) {
        await this.block(claimed.id, input.tenantId, input.batchId, input.platformAudit, {
          code: 'REVIEW_BATCH_REVIEWER_MISMATCH',
          message: 'A canonical review batch must have exactly one independent final reviewer.',
        })
        return { status: 'blocked' }
      }
      const reviewerUserId = reviewers[0]
      const activeKey = await this.repository.getActiveReviewerKey({
        tenantId: input.tenantId,
        reviewerUserId,
      })
      if (!activeKey) {
        await this.block(claimed.id, input.tenantId, input.batchId, input.platformAudit, {
          code: 'REVIEWER_KEY_UNAVAILABLE',
          message: 'The batch reviewer has no active managed signing key.',
        })
        return { status: 'blocked' }
      }

      const artifact =
        batch.source_kind === 'au3_representative_v2'
          ? await this.materializeRepresentative({
              tenantId: input.tenantId,
              batch,
              decisions,
              reviewerUserId,
              signingKeyId: activeKey.keyId,
            })
          : batch.source_kind === 'tool_broker_m13_ambiguous_diffs'
            ? await this.materializeM13({
                tenantId: input.tenantId,
                batch,
                decisions,
                reviewerUserId,
              })
            : null
      if (!artifact) {
        await this.block(claimed.id, input.tenantId, input.batchId, input.platformAudit, {
          code: 'REVIEW_HANDOFF_SOURCE_UNSUPPORTED',
          message: 'This review source has no canonical evaluation handoff adapter.',
        })
        return { status: 'blocked' }
      }
      const artifactHash = hashRepresentativeEvidence(artifact)
      const materialize = (db: Kysely<Database>) =>
        db
          .updateTable('review_evaluation_handoff')
          .set({
            status: 'materialized',
            artifact_schema: HANDOFF_SCHEMA,
            artifact_json: artifact,
            artifact_hash: artifactHash,
            last_error_code: null,
            last_error_message: null,
            updated_at: this.now(),
            materialized_at: this.now(),
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', claimed.id)
          .where('status', '=', 'processing')
          .executeTakeFirstOrThrow()
      if (input.platformAudit) {
        await this.db.transaction().execute(async (trx) => {
          await materialize(trx)
          await insertPlatformReviewMutationEvent(trx, {
            audit: input.platformAudit!,
            eventType: 'platform_review_handoff_materialized',
            batchId: input.batchId,
            result: {
              status: 'succeeded',
              handoff_id: claimed.id,
              transition: 'processing->materialized',
            },
            now: this.now(),
          })
        })
      } else {
        await materialize(this.db)
      }
      return { status: 'materialized' }
    } catch (error) {
      const normalized = normalizeHandoffError(error)
      await this.releaseAsError(
        claimed.id,
        input.tenantId,
        input.batchId,
        input.platformAudit,
        normalized
      )
      return { status: 'error' }
    }
  }

  private async materializeRepresentative(input: {
    tenantId: string
    batch: Selectable<Database['review_batch']>
    decisions: readonly LoadedDecision[]
    reviewerUserId: string
    signingKeyId: string
  }): Promise<Record<string, unknown>> {
    const internalArtifact = await this.loadArtifact(input.tenantId, input.batch.packet_source_ref)
    const reviewerArtifact = await this.loadArtifact(
      input.tenantId,
      input.batch.reviewer_packet_source_ref
    )
    const policyArtifact = await this.loadArtifact(input.tenantId, input.batch.policy_source_ref)
    const internalPacket = representativeInternalPacketSchemaV2.parse(internalArtifact.payload)
    const reviewerPacket = representativeBlindReviewPacketSchemaV2.parse(reviewerArtifact.payload)
    const reviewPolicy = representativeReviewPolicySchema.parse(policyArtifact.payload)
    const envelope = artifactEnvelope(input.tenantId, reviewerArtifact)
    const observationFormResolver: RepresentativeObservationFormResolver = {
      resolve: async ({ tenantId, formRef, sourceBinding }) => {
        const persisted = await this.repository.getObservationForm({
          tenantId,
          formId: formRef.formId,
        })
        if (
          !persisted ||
          persisted.formRef.formHash !== formRef.formHash ||
          persisted.formRef.observationHash !== formRef.observationHash ||
          persisted.formRef.sourceItemRef !== sourceBinding.itemId ||
          persisted.formRef.lane !== sourceBinding.lane
        ) {
          throw new EvaluationReviewBridgeError(
            'TAMPERED_SOURCE',
            'The finalized reviewer observation form is missing or outside its source binding.'
          )
        }
        return {
          authorship: 'reviewer_observation_form',
          form: persisted.form,
          observation: persisted.observation,
        }
      },
    }
    const mapped = await mapFinalizedRepresentativeV2Decisions({
      envelope,
      internalPacket,
      reviewerPacket,
      reviewPolicy,
      tenantId: input.tenantId,
      workspaceId: input.tenantId,
      decisions: input.decisions.map(finalizedDecision),
      signerIdHash: hashRepresentativeEvidence(input.reviewerUserId),
      signingKeyId: input.signingKeyId,
      signedAt: this.now().toISOString(),
      observationFormResolver,
    })
    const signature = await this.signer.sign({
      tenantId: input.tenantId,
      reviewerUserId: input.reviewerUserId,
      canonicalPayload: mapped.canonicalPayload,
    })
    if (signature.keyId !== input.signingKeyId) {
      throw new EvaluationReviewBridgeError(
        'STALE_OPERATION',
        'The reviewer signing key changed while the canonical handoff was materialized.'
      )
    }
    const disposition = signedRepresentativeDispositionSchemaV2.parse({
      ...mapped.contract,
      signature: {
        algorithm: 'ed25519',
        key_id: signature.keyId,
        value_base64: signature.signatureBase64,
      },
    })
    return {
      schema: HANDOFF_SCHEMA,
      sourceKind: 'au3_representative_v2',
      sourceBatchId: input.batch.id,
      sourcePacketHash: input.batch.packet_hash,
      reviewerPacketHash: input.batch.reviewer_packet_hash,
      materializedArtifact: disposition,
      decisionArtifactHashes: input.decisions.map((decision) => decision.decisionArtifactHash),
    }
  }

  private async materializeM13(input: {
    tenantId: string
    batch: Selectable<Database['review_batch']>
    decisions: readonly LoadedDecision[]
    reviewerUserId: string
  }): Promise<Record<string, unknown>> {
    const source = await this.loadArtifact(input.tenantId, input.batch.packet_source_ref)
    if (source.schemaVersion !== TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA) {
      throw new EvaluationReviewBridgeError(
        'UNSUPPORTED_ARTIFACT',
        'The Tool Broker review source is not a representative-suite v3 artifact.'
      )
    }
    parseToolBrokerRepresentativeSuiteReport(source.payload, {
      id: source.capabilityId,
      version: source.capabilityVersion,
    })
    const reviews = mapFinalizedToolBrokerM13Decisions({
      envelope: artifactEnvelope(input.tenantId, source),
      tenantId: input.tenantId,
      workspaceId: input.tenantId,
      decisions: input.decisions.map(finalizedDecision),
      reviewerRef: `reviewer:${hashRepresentativeEvidence(input.reviewerUserId)}`,
    })
    return {
      schema: HANDOFF_SCHEMA,
      sourceKind: 'tool_broker_m13_ambiguous_diffs',
      sourceBatchId: input.batch.id,
      sourceReportHash: input.batch.packet_hash,
      materializedArtifact: {
        schema: 'sara.review-center.tool-broker-m13-review-overlay.v1',
        sourceReportHash: input.batch.packet_hash,
        reviews,
      },
      decisionArtifactHashes: input.decisions.map((decision) => decision.decisionArtifactHash),
    }
  }

  private async loadDecisions(tenantId: string, batchId: string): Promise<LoadedDecision[]> {
    const rows = await this.db
      .selectFrom('review_decision')
      .select([
        'source_hash',
        'item_id',
        'reviewer_user_id',
        'human_decision',
        'reason_code',
        'reviewer_packet_hash',
        'finalized_at',
        'decision_artifact_hash',
      ])
      .where('tenant_id', '=', tenantId)
      .where('batch_id', '=', batchId)
      .orderBy('finalized_at', 'asc')
      .orderBy('item_id', 'asc')
      .execute()
    const items = await this.db
      .selectFrom('review_item')
      .select(['id', 'source_item_ref'])
      .where('tenant_id', '=', tenantId)
      .where('batch_id', '=', batchId)
      .execute()
    if (rows.length !== items.length || rows.length === 0) {
      throw new EvaluationReviewBridgeError(
        'INCOMPLETE_COVERAGE',
        'Every immutable review item requires exactly one finalized decision.'
      )
    }
    const itemRefs = new Map(items.map((item) => [item.id, item.source_item_ref]))
    const result: LoadedDecision[] = []
    for (const row of rows) {
      const sourceItemRef = itemRefs.get(row.item_id)
      if (!sourceItemRef) {
        throw new EvaluationReviewBridgeError(
          'TAMPERED_SOURCE',
          'A finalized decision is outside the canonical review batch.'
        )
      }
      const observation = await this.db
        .selectFrom('review_observation_form')
        .select([
          'id',
          'form_revision',
          'form_hash',
          'observation_hash',
          'form_schema',
          'lane',
          'source_item_ref',
          'reviewer_packet_hash',
        ])
        .where('tenant_id', '=', tenantId)
        .where('item_id', '=', row.item_id)
        .executeTakeFirst()
      const observationFormRef = observation
        ? {
            formId: observation.id,
            formRevision: observation.form_revision,
            formHash: observation.form_hash,
            observationHash: observation.observation_hash,
            formSchema:
              observation.lane === 'au3'
                ? AU3_REVIEW_OBSERVATION_FORM_SCHEMA
                : observation.lane === 'm11_identity'
                  ? M11_IDENTITY_REVIEW_OBSERVATION_FORM_SCHEMA
                  : M11_MEMORY_REVIEW_OBSERVATION_FORM_SCHEMA,
            lane: observation.lane,
            sourceItemRef: observation.source_item_ref,
            reviewerPacketHash: observation.reviewer_packet_hash,
          }
        : undefined
      result.push({
        sourceItemRef,
        reviewerUserId: row.reviewer_user_id,
        disposition: row.human_decision,
        reasonCode: row.reason_code,
        revisionHash: row.reviewer_packet_hash,
        finalizedAt: row.finalized_at.toISOString(),
        decisionArtifactHash: row.decision_artifact_hash,
        observationFormRef,
      })
    }
    return result
  }

  private async loadArtifact(tenantId: string, sourceRef: string): Promise<StoredArtifact> {
    const match = ARTIFACT_REF_PATTERN.exec(sourceRef)
    if (!match) {
      throw new EvaluationReviewBridgeError(
        'UNSUPPORTED_ARTIFACT',
        'The evaluation handoff source reference is unsupported.'
      )
    }
    const row = await this.db
      .selectFrom('tool_broker_evaluation_artifact')
      .select([
        'id',
        'artifact_json',
        'artifact_hash',
        'schema_version',
        'capability_id',
        'capability_version',
        'created_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', match[1].toLowerCase())
      .executeTakeFirst()
    if (!row || hashRepresentativeEvidence(row.artifact_json) !== row.artifact_hash) {
      throw new EvaluationReviewBridgeError(
        'TAMPERED_SOURCE',
        'The evaluation handoff source is missing or failed its canonical hash check.'
      )
    }
    return {
      id: row.id,
      payload: row.artifact_json,
      artifactHash: row.artifact_hash,
      schemaVersion: row.schema_version,
      capabilityId: row.capability_id,
      capabilityVersion: row.capability_version,
      capturedAt: row.created_at,
    }
  }

  private async block(
    id: string,
    tenantId: string,
    batchId: string,
    platformAudit: PlatformReviewMutationAuditContext | undefined,
    error: { code: string; message: string }
  ): Promise<void> {
    await this.updateFailure(id, tenantId, batchId, platformAudit, 'blocked', error)
  }

  private async releaseAsError(
    id: string,
    tenantId: string,
    batchId: string,
    platformAudit: PlatformReviewMutationAuditContext | undefined,
    error: { code: string; message: string }
  ): Promise<void> {
    await this.updateFailure(id, tenantId, batchId, platformAudit, 'error', error)
  }

  private async updateFailure(
    id: string,
    tenantId: string,
    batchId: string,
    platformAudit: PlatformReviewMutationAuditContext | undefined,
    status: 'blocked' | 'error',
    error: { code: string; message: string }
  ): Promise<void> {
    const update = (db: Kysely<Database>) =>
      db
        .updateTable('review_evaluation_handoff')
        .set({
          status,
          last_error_code: error.code,
          last_error_message: error.message.slice(0, 4_000),
          updated_at: this.now(),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .where('status', '=', 'processing')
        .returning('id')
        .executeTakeFirst()
    if (platformAudit) {
      await this.db.transaction().execute(async (trx) => {
        const changed = await update(trx)
        if (!changed) throw new Error('Review handoff transition was not applied.')
        await insertPlatformReviewMutationEvent(trx, {
          audit: platformAudit,
          eventType:
            status === 'blocked'
              ? 'platform_review_handoff_blocked'
              : 'platform_review_handoff_failed',
          batchId,
          result: {
            status: status === 'blocked' ? 'blocked' : 'failed',
            handoff_id: id,
            transition: `processing->${status}`,
            error_code: error.code,
          },
          now: this.now(),
        })
      })
    } else {
      await update(this.db)
    }
  }
}

interface LoadedDecision {
  sourceItemRef: string
  reviewerUserId: string
  disposition: FinalizedHumanReviewDecision['disposition']
  reasonCode: string
  revisionHash: string
  finalizedAt: string
  decisionArtifactHash: string
  observationFormRef?: FinalizedHumanReviewDecision['observationFormRef']
}

interface StoredArtifact {
  id: string
  payload: Record<string, unknown>
  artifactHash: string
  schemaVersion: string
  capabilityId: string
  capabilityVersion: string
  capturedAt: Date
}

function finalizedDecision(decision: LoadedDecision): FinalizedHumanReviewDecision {
  return {
    sourceItemRef: decision.sourceItemRef,
    revisionHash: decision.revisionHash,
    disposition: decision.disposition,
    reasonCode: decision.reasonCode,
    finalizedAt: decision.finalizedAt,
    ...(decision.observationFormRef ? { observationFormRef: decision.observationFormRef } : {}),
  }
}

function artifactEnvelope(
  tenantId: string,
  artifact: StoredArtifact
): ImmutableEvaluationArtifactEnvelope {
  return {
    tenantId,
    workspaceId: tenantId,
    artifactId: artifact.id,
    artifactSchema: artifact.schemaVersion,
    artifactHash: artifact.artifactHash,
    capturedAt: artifact.capturedAt.toISOString(),
    payload: artifact.payload,
  }
}

function normalizeHandoffError(error: unknown): { code: string; message: string } {
  if (error instanceof EvaluationReviewBridgeError) {
    return { code: error.code, message: error.message }
  }
  if (error instanceof Error) {
    return { code: 'REVIEW_HANDOFF_FAILED', message: error.message }
  }
  return {
    code: 'REVIEW_HANDOFF_FAILED',
    message: 'The canonical evaluation handoff failed with an unknown error.',
  }
}

function assertPlatformAuditTarget(
  audit: PlatformReviewMutationAuditContext | undefined,
  tenantId: string
): void {
  if (audit && audit.targetTenantId !== tenantId) {
    throw new Error('Platform Review Center mutation target does not match the handoff tenant.')
  }
}

function sourceKindLabel(value: string): string {
  if (value === 'au3_representative_v2') return 'Atomic Unit representative review'
  if (value === 'tool_broker_m13_ambiguous_diffs') return 'Tool Broker comparison review'
  return 'Evaluation review'
}

function handoffStatusMessage(
  status: ReviewCenterEvaluationHandoffStatus,
  errorMessage: string | null
): string {
  if (errorMessage?.trim()) return errorMessage.trim()
  if (status === 'pending')
    return 'The finalized review is waiting to update its evaluation result.'
  if (status === 'processing') return 'The finalized review is updating its evaluation result.'
  if (status === 'blocked')
    return 'The evaluation result needs an administrator to resolve a prerequisite.'
  if (status === 'materialized') return 'The evaluation result was updated.'
  return 'The evaluation result could not be updated and can be retried.'
}
