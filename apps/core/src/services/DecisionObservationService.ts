import { randomUUID } from 'node:crypto'

import { type Kysely, sql, type Transaction } from 'kysely'

import { getDatabase, type Database } from '../config/database'
import { hashRepresentativeEvidence } from './atomic-units/promotion/RepresentativeEvidenceContracts'
import {
  extractDecisionObjectRefs,
  resolveDecisionSituationRisk,
} from './decisionObservationSituation'

export const DECISION_OBSERVATION_LIST_SCHEMA = 'sara.decision-observation.list.v1' as const

export const decisionObservationFamilies = ['approval', 'proposal_review', 'correction'] as const

export type DecisionObservationFamily = (typeof decisionObservationFamilies)[number]

export interface DecisionObservationCapture {
  tenantId: string
  userId: string
  occurredAt: Date | string
  family: DecisionObservationFamily
  situation: Record<string, unknown>
  options: readonly string[]
  actualChoice: string
  explicitRationale?: string | null
  sourceRefs: readonly string[]
  objectRefs: readonly string[]
  idempotencyKey: string
}

export interface DecisionObservationPredictionCapture {
  tenantId: string
  userId: string
  occurredAt: Date | string
  family: DecisionObservationFamily
  situation: Record<string, unknown>
  options: readonly string[]
  predictedChoice: string
  decisionContextHash: string
  predictionModelVersion: string
  sourceRefs: readonly string[]
  objectRefs: readonly string[]
  idempotencyKey: string
}

export interface DecisionObservationListItem {
  decisionId: string
  family: DecisionObservationFamily
  occurredAt: Date
  actualChoice: string
  objectRefs: string[]
}

interface PersistedDecisionObservation {
  decisionId: string
  captureHash: string
}

interface PersistedReviewPrediction extends PersistedDecisionObservation {
  family: DecisionObservationFamily
  userId: string
  decisionContextHash: string | null
  predictedChoice: string | null
  actualChoice: string | null
  predictedAt: Date | null
  sourceRefs: string[]
}

export type ProposalReviewObservationState =
  | { state: 'missing' }
  | {
      state: 'prediction'
      decisionId: string
      predictedChoice: string
      actualChoice: string | null
      predictedAt: Date
    }
  | { state: 'decision'; decisionId: string; actualChoice: string }

export type ActionApprovalObservationState =
  | { state: 'missing' }
  | {
      state: 'prediction'
      decisionId: string
      predictedChoice: string
      actualChoice: string | null
      predictedAt: Date
    }
  | { state: 'decision'; decisionId: string; actualChoice: string }

export const ACTION_APPROVAL_PREDICTION_SCHEMA = 'sara.action-approval-snapshot.v1' as const
export const ACTION_APPROVAL_PREDICTION_OPTIONS = ['approved', 'denied'] as const
export type ActionApprovalPredictedChoice = (typeof ACTION_APPROVAL_PREDICTION_OPTIONS)[number]

export interface ActionApprovalPredictionSource {
  id: string
  tenant_id: string
  hat_id: string | null
  source: string
  actor_type: string
  actor_id: string | null
  status: string
  approval_state: string
  intent_json: unknown
  approval_revision_token: string
}

export interface ActionApprovalPredictionCapture {
  tenantId: string
  userId: string
  actionLogId: string
  expectedRevision: string
  expectedSourceHash: string
  idempotencyKey: string
  decisionContextHash: string
  situation: Record<string, unknown>
  options: readonly ActionApprovalPredictedChoice[]
  sourceRefs: readonly string[]
  objectRefs: readonly string[]
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** Hash the exact pending approval source row without creating a model or prediction capture. */
export function buildActionApprovalSourceHash(input: {
  tenantId: string
  action: ActionApprovalPredictionSource
}): string {
  const tenantId = input.tenantId.trim().toLowerCase()
  const actionLogId = input.action.id.trim().toLowerCase()
  const revisionToken = input.action.approval_revision_token.trim()
  const intent = asObject(input.action.intent_json)
  if (
    !tenantId ||
    !actionLogId ||
    input.action.tenant_id.trim().toLowerCase() !== tenantId ||
    input.action.approval_state !== 'pending' ||
    !revisionToken ||
    Number.isNaN(Date.parse(revisionToken))
  ) {
    throw new Error('Approval snapshot requires an authenticated, exact pending source revision.')
  }

  return hashRepresentativeEvidence({
    schema: ACTION_APPROVAL_PREDICTION_SCHEMA,
    tenant_id: tenantId,
    action_log_id: actionLogId,
    revision_token: revisionToken,
    approval_state: input.action.approval_state,
    status: input.action.status,
    source: input.action.source,
    actor_type: input.action.actor_type,
    actor_id: input.action.actor_id,
    hat_id: input.action.hat_id,
    intent_json: intent,
  })
}

/** Build the frozen, tenant/viewer-bound snapshot used only for one selected pending approval. */
export function buildActionApprovalPredictionCapture(input: {
  tenantId: string
  userId: string
  action: ActionApprovalPredictionSource
}): ActionApprovalPredictionCapture {
  const tenantId = input.tenantId.trim().toLowerCase()
  const userId = input.userId.trim().toLowerCase()
  const actionLogId = input.action.id.trim().toLowerCase()
  const revisionToken = input.action.approval_revision_token.trim()
  const intent = asObject(input.action.intent_json)
  const intentKey = typeof intent.intent === 'string' ? intent.intent.trim() : ''
  if (
    !tenantId ||
    !userId ||
    !actionLogId ||
    input.action.tenant_id.trim().toLowerCase() !== tenantId ||
    input.action.approval_state !== 'pending' ||
    !revisionToken ||
    Number.isNaN(Date.parse(revisionToken))
  ) {
    throw new Error('Approval prediction requires an authenticated, exact pending source revision.')
  }

  const risk = resolveDecisionSituationRisk(intentKey)
  const situation: Record<string, unknown> = {
    channel: 'action_approval',
    action_intent: intentKey || null,
    intent_json: intent,
    source: input.action.source,
    action_status: input.action.status,
    risk: risk.risk,
    reversibility: risk.reversibility,
  }
  const options = [...ACTION_APPROVAL_PREDICTION_OPTIONS]
  const expectedSourceHash = buildActionApprovalSourceHash({
    tenantId,
    action: input.action,
  })
  const objectRefs = extractDecisionObjectRefs(intent)
  const sourceRefs = [
    `action_approval:${actionLogId}`,
    `action_log_revision:${actionLogId}:${revisionToken}:${expectedSourceHash}`,
  ]
  const decisionContextHash = hashRepresentativeEvidence({
    schema: ACTION_APPROVAL_PREDICTION_SCHEMA,
    tenant_id: tenantId,
    user_id: userId,
    action_log_id: actionLogId,
    revision_token: revisionToken,
    source_hash: expectedSourceHash,
    situation_json: situation,
    options_json: options,
    source_refs: sourceRefs,
    object_refs: objectRefs,
  })
  const idempotencyKey = [
    'action_approval_prediction',
    tenantId,
    userId,
    actionLogId,
    decisionContextHash,
  ].join(':')
  if (idempotencyKey.length > 300) {
    throw new Error('Action approval prediction idempotency identity exceeds the stored bounds.')
  }

  return {
    tenantId,
    userId,
    actionLogId,
    expectedRevision: revisionToken,
    expectedSourceHash,
    idempotencyKey,
    decisionContextHash,
    situation,
    options,
    sourceRefs,
    objectRefs,
  }
}

/**
 * Keep an edited approval choice in the same observation owner without attaching a prediction
 * whose frozen context used the original payload. The source refs still identify the original
 * pending row and revision; only the human-choice context/idempotency identity changes.
 */
export function buildEditedActionApprovalChoiceCapture(input: {
  capture: ActionApprovalPredictionCapture
  modifiedPayload: Record<string, unknown>
}): ActionApprovalPredictionCapture {
  const originalIntent = asObject(input.capture.situation.intent_json)
  const editedIntent = { ...originalIntent, payload: input.modifiedPayload }
  const situation = {
    ...input.capture.situation,
    intent_json: editedIntent,
  }
  const objectRefs = extractDecisionObjectRefs(editedIntent)
  const decisionContextHash = hashRepresentativeEvidence({
    schema: ACTION_APPROVAL_PREDICTION_SCHEMA,
    tenant_id: input.capture.tenantId,
    user_id: input.capture.userId,
    action_log_id: input.capture.actionLogId,
    revision_token: input.capture.expectedRevision,
    source_hash: input.capture.expectedSourceHash,
    situation_json: situation,
    options_json: input.capture.options,
    source_refs: input.capture.sourceRefs,
    object_refs: objectRefs,
  })
  const idempotencyKey = [
    'action_approval_prediction',
    input.capture.tenantId,
    input.capture.userId,
    input.capture.actionLogId,
    decisionContextHash,
  ].join(':')
  return {
    ...input.capture,
    situation,
    objectRefs,
    decisionContextHash,
    idempotencyKey,
  }
}

type DecisionObservationDb = Kysely<Database> | Transaction<Database>

export interface DecisionObservationStore {
  captureCutoff(): Promise<Date>
  captureCutoffToken(): Promise<string>
  insert(input: {
    decisionId: string
    captureHash: string
    capture: DecisionObservationCapture
  }): Promise<PersistedDecisionObservation | null>
  findByIdempotency(input: {
    tenantId: string
    idempotencyKey: string
  }): Promise<PersistedDecisionObservation | null>
  insertPrediction(input: {
    decisionId: string
    captureHash: string
    capture: DecisionObservationPredictionCapture
  }): Promise<PersistedDecisionObservation | null>
  findPredictionByIdempotency(input: {
    tenantId: string
    idempotencyKey: string
  }): Promise<PersistedReviewPrediction | null>
  attachPredictedChoice(input: {
    tenantId: string
    userId: string
    family: DecisionObservationFamily
    idempotencyKey: string
    decisionContextHash: string
    actualChoice: string
  }): Promise<boolean>
  list(input: { tenantId: string; limit: number }): Promise<DecisionObservationListItem[]>
}

function jsonb(value: unknown) {
  return sql`CAST(${JSON.stringify(value)} AS jsonb)`
}

function boundedRefs(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
    .slice(0, 32)
    .map((value) => value.slice(0, 300))
}

function boundedRationale(value: string | null | undefined): string | null {
  const normalized = value?.trim()
  return normalized ? normalized.slice(0, 2_000) : null
}

function storedTimestamp(value: Date | string): Date | RawBuilder<Date> {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error('Decision observation time is invalid.')
    return value
  }
  const timestamp = value.trim()
  if (!timestamp || Number.isNaN(Date.parse(timestamp))) {
    throw new Error('Decision observation database time is invalid.')
  }
  return sql<Date>`${timestamp}::timestamptz`
}

function normalizedCapture(input: DecisionObservationCapture): DecisionObservationCapture {
  const idempotencyKey = input.idempotencyKey.trim()
  if (!input.tenantId.trim() || !input.userId.trim() || !idempotencyKey) {
    throw new Error('Decision observation requires tenant, user, and idempotency identity.')
  }
  if (!decisionObservationFamilies.includes(input.family)) {
    throw new Error('Decision observation family is outside the closed v1 taxonomy.')
  }
  const options = boundedRefs(input.options)
  if (options.length === 0 || !options.includes(input.actualChoice)) {
    throw new Error('Decision observation actual choice must be one of the available options.')
  }
  return {
    ...input,
    tenantId: input.tenantId.trim().toLowerCase(),
    userId: input.userId.trim().toLowerCase(),
    idempotencyKey: idempotencyKey.slice(0, 300),
    options,
    actualChoice: input.actualChoice.trim().slice(0, 100),
    explicitRationale: boundedRationale(input.explicitRationale),
    sourceRefs: boundedRefs(input.sourceRefs),
    objectRefs: boundedRefs(input.objectRefs),
  }
}

function captureHash(input: DecisionObservationCapture): string {
  return hashRepresentativeEvidence({
    tenant_id: input.tenantId,
    user_id: input.userId,
    decision_family: input.family,
    situation_json: input.situation,
    options_json: input.options,
    actual_choice: input.actualChoice,
    explicit_rationale: input.explicitRationale ?? null,
    source_refs: input.sourceRefs,
    object_refs: input.objectRefs,
    schema_version: 1,
  })
}

function predictionCaptureHash(input: DecisionObservationPredictionCapture): string {
  return hashRepresentativeEvidence({
    tenant_id: input.tenantId,
    user_id: input.userId,
    decision_family: input.family,
    situation_json: input.situation,
    options_json: input.options,
    actual_choice: null,
    explicit_rationale: null,
    source_refs: input.sourceRefs,
    object_refs: input.objectRefs,
    decision_context_hash: input.decisionContextHash,
    schema_version: 1,
  })
}

function normalizedPredictionCapture(
  input: DecisionObservationPredictionCapture
): DecisionObservationPredictionCapture {
  const tenantId = input.tenantId.trim().toLowerCase()
  const userId = input.userId.trim().toLowerCase()
  const idempotencyKey = input.idempotencyKey.trim()
  const decisionContextHash = input.decisionContextHash.trim().toLowerCase()
  const predictionModelVersion = input.predictionModelVersion.trim()
  const options = boundedRefs(input.options)
  const predictedChoice = input.predictedChoice.trim().slice(0, 100)
  if (!tenantId || !userId || !idempotencyKey) {
    throw new Error('Decision prediction requires tenant, user, and idempotency identity.')
  }
  if (!decisionObservationFamilies.includes(input.family)) {
    throw new Error('Decision observation family is outside the closed v1 taxonomy.')
  }
  if (!decisionContextHash.match(/^[a-f0-9]{64}$/)) {
    throw new Error('Decision prediction requires an exact SHA-256 context hash.')
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(predictionModelVersion)) {
    throw new Error('Decision prediction model version is outside the stored v1 bounds.')
  }
  if (!options.length || !options.includes(predictedChoice)) {
    throw new Error('Decision prediction must be one of the available options.')
  }
  if (idempotencyKey.length > 300) {
    throw new Error('Decision prediction idempotency identity exceeds the stored v1 bounds.')
  }
  return {
    ...input,
    tenantId,
    userId,
    idempotencyKey,
    decisionContextHash,
    predictionModelVersion,
    options,
    predictedChoice,
    sourceRefs: boundedRefs(input.sourceRefs),
    objectRefs: boundedRefs(input.objectRefs),
  }
}

export class KyselyDecisionObservationStore implements DecisionObservationStore {
  constructor(private readonly db: DecisionObservationDb = getDatabase()) {}

  async captureCutoff(): Promise<Date> {
    const result = await sql<{
      occurred_at: Date
    }>`SELECT clock_timestamp() AS occurred_at`.execute(this.db)
    const occurredAt = result.rows[0]?.occurred_at
    if (!(occurredAt instanceof Date) || Number.isNaN(occurredAt.getTime())) {
      throw new Error('Decision observation database cutoff could not be read.')
    }
    return occurredAt
  }

  async captureCutoffToken(): Promise<string> {
    const result = await sql<{ occurred_at: string }>`
      SELECT clock_timestamp()::text AS occurred_at
    `.execute(this.db)
    const occurredAt = result.rows[0]?.occurred_at
    if (!occurredAt || Number.isNaN(Date.parse(occurredAt))) {
      throw new Error('Decision observation exact database cutoff could not be read.')
    }
    return occurredAt
  }

  async insert(input: {
    decisionId: string
    captureHash: string
    capture: DecisionObservationCapture
  }): Promise<PersistedDecisionObservation | null> {
    const inserted = await this.db
      .insertInto('decision_observation')
      .values({
        decision_id: input.decisionId,
        tenant_id: input.capture.tenantId,
        user_id: input.capture.userId,
        occurred_at: storedTimestamp(input.capture.occurredAt) as never,
        decision_family: input.capture.family,
        situation_json: jsonb(input.capture.situation) as never,
        options_json: jsonb(input.capture.options) as never,
        actual_choice: input.capture.actualChoice,
        explicit_rationale: input.capture.explicitRationale ?? null,
        source_refs: [...input.capture.sourceRefs],
        object_refs: [...input.capture.objectRefs],
        predicted_choice: null,
        predicted_ranking: null,
        prediction_confidence: null,
        decision_context_hash: null,
        prediction_model_version: null,
        predicted_at: null,
        surprise_score: null,
        idempotency_key: input.capture.idempotencyKey,
        capture_hash: input.captureHash,
        schema_version: 1,
        created_at: sql<Date>`transaction_timestamp()`,
      })
      .onConflict((conflict) => conflict.columns(['tenant_id', 'idempotency_key']).doNothing())
      .returning(['decision_id', 'capture_hash'])
      .executeTakeFirst()
    return inserted
      ? { decisionId: inserted.decision_id, captureHash: inserted.capture_hash }
      : null
  }

  async findByIdempotency(input: {
    tenantId: string
    idempotencyKey: string
  }): Promise<PersistedDecisionObservation | null> {
    const row = await this.db
      .selectFrom('decision_observation')
      .select(['decision_id', 'capture_hash'])
      .where('tenant_id', '=', input.tenantId)
      .where('idempotency_key', '=', input.idempotencyKey)
      .executeTakeFirst()
    return row ? { decisionId: row.decision_id, captureHash: row.capture_hash } : null
  }

  async insertPrediction(input: {
    decisionId: string
    captureHash: string
    capture: DecisionObservationPredictionCapture
  }): Promise<PersistedDecisionObservation | null> {
    const inserted = await this.db
      .insertInto('decision_observation')
      .values({
        decision_id: input.decisionId,
        tenant_id: input.capture.tenantId,
        user_id: input.capture.userId,
        occurred_at: storedTimestamp(input.capture.occurredAt) as never,
        decision_family: input.capture.family,
        situation_json: jsonb(input.capture.situation) as never,
        options_json: jsonb(input.capture.options) as never,
        actual_choice: null,
        explicit_rationale: null,
        source_refs: [...input.capture.sourceRefs],
        object_refs: [...input.capture.objectRefs],
        predicted_choice: input.capture.predictedChoice,
        predicted_ranking: null,
        prediction_confidence: null,
        decision_context_hash: input.capture.decisionContextHash,
        prediction_model_version: input.capture.predictionModelVersion,
        predicted_at: sql<Date>`clock_timestamp()`,
        surprise_score: null,
        idempotency_key: input.capture.idempotencyKey,
        capture_hash: input.captureHash,
        schema_version: 1,
        created_at: sql<Date>`transaction_timestamp()`,
      })
      .onConflict((conflict) => conflict.columns(['tenant_id', 'idempotency_key']).doNothing())
      .returning(['decision_id', 'capture_hash'])
      .executeTakeFirst()
    return inserted
      ? { decisionId: inserted.decision_id, captureHash: inserted.capture_hash }
      : null
  }

  async findPredictionByIdempotency(input: {
    tenantId: string
    idempotencyKey: string
  }): Promise<PersistedReviewPrediction | null> {
    const row = await this.db
      .selectFrom('decision_observation')
      .select([
        'decision_id',
        'capture_hash',
        'decision_family',
        'user_id',
        'decision_context_hash',
        'predicted_choice',
        'actual_choice',
        'predicted_at',
        'source_refs',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('idempotency_key', '=', input.idempotencyKey)
      .executeTakeFirst()
    return row
      ? {
          decisionId: row.decision_id,
          captureHash: row.capture_hash,
          family: row.decision_family,
          userId: row.user_id,
          decisionContextHash: row.decision_context_hash,
          predictedChoice: row.predicted_choice,
          actualChoice: row.actual_choice,
          predictedAt: row.predicted_at,
          sourceRefs: row.source_refs,
        }
      : null
  }

  async attachPredictedChoice(input: {
    tenantId: string
    userId: string
    family: DecisionObservationFamily
    idempotencyKey: string
    decisionContextHash: string
    actualChoice: string
  }): Promise<boolean> {
    const updated = await this.db
      .updateTable('decision_observation')
      .set({
        actual_choice: input.actualChoice,
        surprise_score: sql<number>`CASE WHEN predicted_choice = ${input.actualChoice} THEN 0.0 ELSE 1.0 END`,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('decision_family', '=', input.family)
      .where('idempotency_key', '=', input.idempotencyKey)
      .where('decision_context_hash', '=', input.decisionContextHash)
      .where('predicted_choice', 'is not', null)
      .where('actual_choice', 'is', null)
      .returning('decision_id')
      .executeTakeFirst()
    return Boolean(updated)
  }

  async list(input: { tenantId: string; limit: number }): Promise<DecisionObservationListItem[]> {
    const rows = await this.db
      .selectFrom('decision_observation')
      .select(['decision_id', 'decision_family', 'occurred_at', 'actual_choice', 'object_refs'])
      .where('tenant_id', '=', input.tenantId)
      .where('actual_choice', 'is not', null)
      .orderBy('occurred_at', 'desc')
      .orderBy('decision_id', 'desc')
      .limit(input.limit)
      .execute()
    return rows.map((row) => ({
      decisionId: row.decision_id,
      family: row.decision_family,
      occurredAt: row.occurred_at,
      actualChoice: row.actual_choice!,
      objectRefs: row.object_refs,
    }))
  }
}

export class DecisionObservationService {
  constructor(
    private readonly store: DecisionObservationStore = new KyselyDecisionObservationStore()
  ) {}

  async captureCutoff(): Promise<Date> {
    const occurredAt = await this.store.captureCutoff()
    if (!(occurredAt instanceof Date) || Number.isNaN(occurredAt.getTime())) {
      throw new Error('Decision observation database cutoff is invalid.')
    }
    return occurredAt
  }

  async captureCutoffToken(): Promise<string> {
    const occurredAt = await this.store.captureCutoffToken()
    if (!occurredAt.trim() || Number.isNaN(Date.parse(occurredAt))) {
      throw new Error('Decision observation exact database cutoff is invalid.')
    }
    return occurredAt
  }

  async capture(input: DecisionObservationCapture): Promise<string> {
    const capture = normalizedCapture(input)
    const hash = captureHash(capture)
    const inserted = await this.store.insert({
      decisionId: randomUUID(),
      captureHash: hash,
      capture,
    })
    if (inserted) return inserted.decisionId

    const existing = await this.store.findByIdempotency({
      tenantId: capture.tenantId,
      idempotencyKey: capture.idempotencyKey,
    })
    if (!existing) throw new Error('Decision observation idempotent insert could not be resolved.')
    if (existing.captureHash !== hash) {
      throw new Error('Decision observation idempotency key conflicts with another capture.')
    }
    return existing.decisionId
  }

  async captureBestEffort(input: DecisionObservationCapture): Promise<string | null> {
    try {
      return await this.capture(input)
    } catch (error) {
      // Structured, with a stable marker field, so a log grep/alert can key off
      // `decision_observation_capture_degraded` without parsing free text. capture() itself still
      // throws for callers that want that; captureBestEffort() stays best-effort by name and never
      // throws, so a degraded capture never blocks the approval/review flow that triggered it.
      console.error('decision_observation_capture_degraded', {
        marker: 'decision_observation_capture_degraded',
        service: 'DecisionObservationService',
        family: input.family,
        idempotencyKey: input.idempotencyKey,
        error: error instanceof Error ? error.message : String(error),
      })
      return null
    }
  }

  async capturePrediction(input: DecisionObservationPredictionCapture): Promise<string> {
    const capture = normalizedPredictionCapture(input)
    const hash = predictionCaptureHash(capture)
    const inserted = await this.store.insertPrediction({
      decisionId: randomUUID(),
      captureHash: hash,
      capture,
    })
    if (inserted) return inserted.decisionId

    const existing = await this.store.findPredictionByIdempotency({
      tenantId: capture.tenantId,
      idempotencyKey: capture.idempotencyKey,
    })
    if (!existing) throw new Error('Decision prediction idempotent insert could not be resolved.')
    if (
      existing.userId !== capture.userId ||
      existing.family !== capture.family ||
      existing.captureHash !== hash ||
      existing.decisionContextHash !== capture.decisionContextHash ||
      !existing.predictedChoice
    ) {
      throw new Error('Decision prediction idempotency key conflicts with another capture.')
    }
    return existing.decisionId
  }

  async findProposalReviewObservation(input: {
    tenantId: string
    userId: string
    idempotencyKey: string
    decisionContextHash: string
    sourceRefs: readonly string[]
  }): Promise<ProposalReviewObservationState> {
    const tenantId = input.tenantId.trim().toLowerCase()
    const userId = input.userId.trim().toLowerCase()
    const idempotencyKey = input.idempotencyKey.trim()
    const decisionContextHash = input.decisionContextHash.trim().toLowerCase()
    const sourceRefs = boundedRefs(input.sourceRefs)
    if (
      !tenantId ||
      !userId ||
      !idempotencyKey ||
      idempotencyKey.length > 300 ||
      !/^[a-f0-9]{64}$/.test(decisionContextHash) ||
      !idempotencyKey.endsWith(`:${decisionContextHash}`)
    ) {
      throw new Error(
        'Proposal review observation requires exact tenant, viewer, and snapshot identity.'
      )
    }

    const existing = await this.store.findPredictionByIdempotency({ tenantId, idempotencyKey })
    if (!existing) return { state: 'missing' }
    if (
      existing.userId !== userId ||
      existing.family !== 'proposal_review' ||
      JSON.stringify(existing.sourceRefs) !== JSON.stringify(sourceRefs) ||
      (existing.predictedChoice && existing.decisionContextHash !== decisionContextHash)
    ) {
      throw new Error(
        'Proposal review observation idempotency identity conflicts with another context.'
      )
    }
    if (existing.predictedChoice) {
      if (!existing.predictedAt) {
        throw new Error(
          'Proposal review prediction row is missing its frozen prediction timestamp.'
        )
      }
      return {
        state: 'prediction',
        decisionId: existing.decisionId,
        predictedChoice: existing.predictedChoice,
        actualChoice: existing.actualChoice,
        predictedAt: existing.predictedAt,
      }
    }
    if (existing.actualChoice) {
      return {
        state: 'decision',
        decisionId: existing.decisionId,
        actualChoice: existing.actualChoice,
      }
    }
    throw new Error('Proposal review observation is missing both its blind prediction and choice.')
  }

  async findActionApprovalObservation(input: {
    tenantId: string
    userId: string
    actionLogId: string
    idempotencyKey: string
    decisionContextHash: string
    sourceRefs: readonly string[]
  }): Promise<ActionApprovalObservationState> {
    const tenantId = input.tenantId.trim().toLowerCase()
    const userId = input.userId.trim().toLowerCase()
    const actionLogId = input.actionLogId.trim().toLowerCase()
    const idempotencyKey = input.idempotencyKey.trim()
    const decisionContextHash = input.decisionContextHash.trim().toLowerCase()
    const sourceRefs = boundedRefs(input.sourceRefs)
    const expectedIdempotencyKey = [
      'action_approval_prediction',
      tenantId,
      userId,
      actionLogId,
      decisionContextHash,
    ].join(':')
    if (
      !tenantId ||
      !userId ||
      !actionLogId ||
      !idempotencyKey ||
      idempotencyKey.length > 300 ||
      idempotencyKey !== expectedIdempotencyKey ||
      !/^[a-f0-9]{64}$/.test(decisionContextHash) ||
      sourceRefs.length !== 2
    ) {
      throw new Error(
        'Action approval observation requires exact tenant, viewer, and snapshot identity.'
      )
    }

    const existing = await this.store.findPredictionByIdempotency({ tenantId, idempotencyKey })
    if (!existing) return { state: 'missing' }
    if (
      existing.family !== 'approval' ||
      existing.userId !== userId ||
      JSON.stringify(existing.sourceRefs) !== JSON.stringify(sourceRefs) ||
      (existing.predictedChoice && existing.decisionContextHash !== decisionContextHash)
    ) {
      throw new Error(
        'Action approval observation idempotency identity conflicts with another family or context.'
      )
    }
    if (existing.predictedChoice) {
      if (
        !ACTION_APPROVAL_PREDICTION_OPTIONS.includes(
          existing.predictedChoice as ActionApprovalPredictedChoice
        ) ||
        !existing.predictedAt
      ) {
        throw new Error('Action approval prediction row is missing a valid frozen prediction.')
      }
      return {
        state: 'prediction',
        decisionId: existing.decisionId,
        predictedChoice: existing.predictedChoice,
        actualChoice: existing.actualChoice,
        predictedAt: existing.predictedAt,
      }
    }
    if (existing.actualChoice) {
      if (
        !ACTION_APPROVAL_PREDICTION_OPTIONS.includes(
          existing.actualChoice as ActionApprovalPredictedChoice
        )
      ) {
        throw new Error(
          'Action approval decision row contains a choice outside its family taxonomy.'
        )
      }
      return {
        state: 'decision',
        decisionId: existing.decisionId,
        actualChoice: existing.actualChoice,
      }
    }
    throw new Error('Action approval observation is missing both its blind prediction and choice.')
  }

  /** Persist an approval prediction only after provider work and exact-family race arbitration. */
  async captureActionApprovalPrediction(
    input: DecisionObservationPredictionCapture & { actionLogId: string }
  ): Promise<'recorded' | 'already_recorded' | 'choice_before_prediction'> {
    const capture = normalizedPredictionCapture(input)
    if (
      capture.family !== 'approval' ||
      !ACTION_APPROVAL_PREDICTION_OPTIONS.includes(
        capture.predictedChoice as ActionApprovalPredictedChoice
      )
    ) {
      throw new Error(
        'Action approval prediction requires the approval family and exact choice taxonomy.'
      )
    }
    const existing = await this.findActionApprovalObservation({
      tenantId: capture.tenantId,
      userId: capture.userId,
      actionLogId: input.actionLogId,
      idempotencyKey: capture.idempotencyKey,
      decisionContextHash: capture.decisionContextHash,
      sourceRefs: capture.sourceRefs,
    })
    if (existing.state === 'prediction') return 'already_recorded'
    if (existing.state === 'decision') return 'choice_before_prediction'

    const inserted = await this.store.insertPrediction({
      decisionId: randomUUID(),
      captureHash: predictionCaptureHash(capture),
      capture,
    })
    if (inserted) return 'recorded'

    const raced = await this.findActionApprovalObservation({
      tenantId: capture.tenantId,
      userId: capture.userId,
      actionLogId: input.actionLogId,
      idempotencyKey: capture.idempotencyKey,
      decisionContextHash: capture.decisionContextHash,
      sourceRefs: capture.sourceRefs,
    })
    if (raced.state === 'prediction') return 'already_recorded'
    if (raced.state === 'decision') return 'choice_before_prediction'
    throw new Error('Action approval prediction insert conflict could not be resolved.')
  }

  /** Model-free approval choice capture; callers use a SAVEPOINT inside their mutation transaction. */
  async captureActionApprovalDecisionBestEffort(input: {
    tenantId: string
    userId: string
    actionLogId: string
    occurredAt?: Date | string
    situation: Record<string, unknown>
    options: readonly string[]
    actualChoice: string
    explicitRationale?: string | null
    sourceRefs: readonly string[]
    objectRefs: readonly string[]
    idempotencyKey: string
    decisionContextHash: string
  }): Promise<'recorded' | 'attached' | 'already_recorded' | 'already_attached' | null> {
    try {
      const capture = normalizedCapture({
        tenantId: input.tenantId,
        userId: input.userId,
        occurredAt: input.occurredAt ?? (await this.captureCutoffToken()),
        family: 'approval',
        situation: input.situation,
        options: input.options,
        actualChoice: input.actualChoice,
        explicitRationale: input.explicitRationale,
        sourceRefs: input.sourceRefs,
        objectRefs: input.objectRefs,
        idempotencyKey: input.idempotencyKey,
      })
      if (
        !ACTION_APPROVAL_PREDICTION_OPTIONS.includes(
          capture.actualChoice as ActionApprovalPredictedChoice
        )
      ) {
        throw new Error('Action approval choice is outside the approval family taxonomy.')
      }
      const decisionContextHash = input.decisionContextHash.trim().toLowerCase()
      const existing = await this.findActionApprovalObservation({
        tenantId: capture.tenantId,
        userId: capture.userId,
        actionLogId: input.actionLogId,
        idempotencyKey: capture.idempotencyKey,
        decisionContextHash,
        sourceRefs: capture.sourceRefs,
      })
      if (existing.state === 'prediction') {
        const attached = await this.attachPredictedChoiceBestEffort({
          tenantId: capture.tenantId,
          userId: capture.userId,
          family: 'approval',
          idempotencyKey: capture.idempotencyKey,
          decisionContextHash,
          actualChoice: capture.actualChoice,
        })
        if (attached === 'attached') return 'attached'
        if (attached === 'already_attached') return 'already_attached'
        return null
      }
      if (existing.state === 'decision') {
        if (existing.actualChoice === capture.actualChoice) return 'already_recorded'
        throw new Error('Action approval snapshot already has a different immutable human choice.')
      }

      try {
        await this.capture(capture)
        return 'recorded'
      } catch (error) {
        const raced = await this.findActionApprovalObservation({
          tenantId: capture.tenantId,
          userId: capture.userId,
          actionLogId: input.actionLogId,
          idempotencyKey: capture.idempotencyKey,
          decisionContextHash,
          sourceRefs: capture.sourceRefs,
        })
        if (raced.state === 'prediction') {
          const attached = await this.attachPredictedChoiceBestEffort({
            tenantId: capture.tenantId,
            userId: capture.userId,
            family: 'approval',
            idempotencyKey: capture.idempotencyKey,
            decisionContextHash,
            actualChoice: capture.actualChoice,
          })
          if (attached === 'attached') return 'attached'
          if (attached === 'already_attached') return 'already_attached'
          return null
        }
        if (raced.state === 'decision' && raced.actualChoice === capture.actualChoice) {
          return 'already_recorded'
        }
        throw error
      }
    } catch (error) {
      console.error('decision_observation_capture_degraded', {
        marker: 'decision_observation_capture_degraded',
        service: 'DecisionObservationService',
        family: 'approval',
        idempotencyKey: input.idempotencyKey,
        error: error instanceof Error ? error.message : String(error),
      })
      return null
    }
  }

  /** Insert the prediction after provider work, letting the unique source identity arbitrate races. */
  async captureProposalReviewPrediction(
    input: DecisionObservationPredictionCapture
  ): Promise<'recorded' | 'already_recorded' | 'choice_before_prediction'> {
    const capture = normalizedPredictionCapture(input)
    if (capture.family !== 'proposal_review') {
      throw new Error('Proposal review prediction capture requires the proposal_review family.')
    }

    const existing = await this.findProposalReviewObservation({
      tenantId: capture.tenantId,
      userId: capture.userId,
      idempotencyKey: capture.idempotencyKey,
      decisionContextHash: capture.decisionContextHash,
      sourceRefs: capture.sourceRefs,
    })
    if (existing.state === 'prediction') return 'already_recorded'
    if (existing.state === 'decision') return 'choice_before_prediction'

    const inserted = await this.store.insertPrediction({
      decisionId: randomUUID(),
      captureHash: predictionCaptureHash(capture),
      capture,
    })
    if (inserted) return 'recorded'

    const raced = await this.findProposalReviewObservation({
      tenantId: capture.tenantId,
      userId: capture.userId,
      idempotencyKey: capture.idempotencyKey,
      decisionContextHash: capture.decisionContextHash,
      sourceRefs: capture.sourceRefs,
    })
    if (raced.state === 'prediction') return 'already_recorded'
    if (raced.state === 'decision') return 'choice_before_prediction'
    throw new Error('Proposal review prediction insert conflict could not be resolved.')
  }

  /** Human decision capture is model-free and degrades without changing proposal choice behavior. */
  async captureProposalReviewDecisionBestEffort(input: {
    tenantId: string
    userId: string
    occurredAt?: Date | string
    situation: Record<string, unknown>
    options: readonly string[]
    actualChoice: string
    explicitRationale?: string | null
    sourceRefs: readonly string[]
    objectRefs: readonly string[]
    idempotencyKey: string
    decisionContextHash: string
  }): Promise<'recorded' | 'attached' | 'already_recorded' | 'already_attached' | null> {
    try {
      const { decisionContextHash, ...decisionInput } = input
      const capture = normalizedCapture({
        ...decisionInput,
        occurredAt: input.occurredAt ?? (await this.captureCutoffToken()),
        family: 'proposal_review',
      })
      if (!capture.options.includes(capture.actualChoice)) {
        throw new Error('Proposal review decision must be one of the available choices.')
      }

      const existing = await this.findProposalReviewObservation({
        tenantId: capture.tenantId,
        userId: capture.userId,
        idempotencyKey: capture.idempotencyKey,
        decisionContextHash,
        sourceRefs: capture.sourceRefs,
      })
      if (existing.state === 'prediction') {
        const attached = await this.attachPredictedChoiceBestEffort({
          tenantId: capture.tenantId,
          userId: capture.userId,
          family: 'proposal_review',
          idempotencyKey: capture.idempotencyKey,
          decisionContextHash,
          actualChoice: capture.actualChoice,
        })
        if (attached === 'attached') return 'attached'
        if (attached === 'already_attached') return 'already_attached'
        return null
      }
      if (existing.state === 'decision') {
        if (existing.actualChoice === capture.actualChoice) return 'already_recorded'
        throw new Error('Proposal review snapshot already has a different immutable human choice.')
      }

      try {
        await this.capture(capture)
        return 'recorded'
      } catch (error) {
        const raced = await this.findProposalReviewObservation({
          tenantId: capture.tenantId,
          userId: capture.userId,
          idempotencyKey: capture.idempotencyKey,
          decisionContextHash,
          sourceRefs: capture.sourceRefs,
        })
        if (raced.state === 'prediction') {
          const attached = await this.attachPredictedChoiceBestEffort({
            tenantId: capture.tenantId,
            userId: capture.userId,
            family: 'proposal_review',
            idempotencyKey: capture.idempotencyKey,
            decisionContextHash,
            actualChoice: capture.actualChoice,
          })
          if (attached === 'attached') return 'attached'
          if (attached === 'already_attached') return 'already_attached'
          return null
        }
        if (raced.state === 'decision' && raced.actualChoice === capture.actualChoice) {
          return 'already_recorded'
        }
        throw error
      }
    } catch (error) {
      console.error('decision_observation_capture_degraded', {
        marker: 'decision_observation_capture_degraded',
        service: 'DecisionObservationService',
        family: 'proposal_review',
        idempotencyKey: input.idempotencyKey,
        error: error instanceof Error ? error.message : String(error),
      })
      return null
    }
  }

  async findReviewPrediction(input: {
    tenantId: string
    userId: string
    idempotencyKey: string
    decisionContextHash: string
  }): Promise<{ occurredAt: Date } | null> {
    const tenantId = input.tenantId.trim().toLowerCase()
    const userId = input.userId.trim().toLowerCase()
    const idempotencyKey = input.idempotencyKey.trim()
    const decisionContextHash = input.decisionContextHash.trim().toLowerCase()
    if (!tenantId || !userId || !idempotencyKey || !/^[a-f0-9]{64}$/.test(decisionContextHash)) {
      throw new Error(
        'Review prediction lookup requires exact tenant, viewer, and context identity.'
      )
    }
    const existing = await this.store.findPredictionByIdempotency({ tenantId, idempotencyKey })
    if (!existing) return null
    if (
      existing.userId !== userId ||
      existing.family !== 'proposal_review' ||
      existing.decisionContextHash !== decisionContextHash ||
      !existing.predictedChoice
    ) {
      throw new Error('Review prediction idempotency identity conflicts with another context.')
    }
    if (!existing.predictedAt) {
      throw new Error('Review prediction row is missing its frozen prediction timestamp.')
    }
    return { occurredAt: existing.predictedAt }
  }

  async attachPredictedChoiceBestEffort(input: {
    tenantId: string
    userId: string
    family: DecisionObservationFamily
    idempotencyKey: string
    decisionContextHash: string
    actualChoice: string
  }): Promise<'attached' | 'already_attached' | 'miss' | null> {
    try {
      const tenantId = input.tenantId.trim().toLowerCase()
      const userId = input.userId.trim().toLowerCase()
      const idempotencyKey = input.idempotencyKey.trim()
      const decisionContextHash = input.decisionContextHash.trim().toLowerCase()
      const actualChoice = input.actualChoice.trim().slice(0, 100)
      if (!tenantId || !userId || !idempotencyKey || !/^[a-f0-9]{64}$/.test(decisionContextHash)) {
        throw new Error('Review prediction attachment requires exact identity.')
      }
      const allowedChoices =
        input.family === 'approval'
          ? ACTION_APPROVAL_PREDICTION_OPTIONS
          : input.family === 'proposal_review'
            ? REVIEW_DECISION_CHOICES
            : []
      if (!allowedChoices.some((choice) => choice === actualChoice)) {
        throw new Error('Prediction actual choice is outside its exact family taxonomy.')
      }
      const attached = await this.store.attachPredictedChoice({
        tenantId,
        userId,
        family: input.family,
        idempotencyKey,
        decisionContextHash,
        actualChoice,
      })
      if (attached) return 'attached'

      const existing = await this.store.findPredictionByIdempotency({ tenantId, idempotencyKey })
      if (!existing) return 'miss'
      if (
        existing.userId !== userId ||
        existing.family !== input.family ||
        existing.decisionContextHash !== decisionContextHash ||
        !existing.predictedChoice
      ) {
        throw new Error('Review prediction attachment identity conflicts with another context.')
      }
      return existing.actualChoice === actualChoice ? 'already_attached' : null
    } catch (error) {
      console.error('decision_observation_prediction_attach_degraded', {
        marker: 'decision_observation_prediction_attach_degraded',
        service: 'DecisionObservationService',
        idempotencyKey: input.idempotencyKey,
        error: error instanceof Error ? error.message : String(error),
      })
      return null
    }
  }

  list(input: { tenantId: string; limit?: number }): Promise<DecisionObservationListItem[]> {
    const tenantId = input.tenantId.trim().toLowerCase()
    if (!tenantId) throw new Error('Decision observation reads require an authenticated tenant.')
    const limit = Math.max(1, Math.min(100, input.limit ?? 50))
    return this.store.list({ tenantId, limit })
  }
}

export const decisionObservationService = new DecisionObservationService()

const REVIEW_DECISION_CHOICES = ['accepted', 'rejected', 'corrected'] as const
