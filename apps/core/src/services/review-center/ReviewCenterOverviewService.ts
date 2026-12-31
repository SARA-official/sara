import type { Kysely } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import { CapabilityGraphSnapshotService } from '../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { ToolBrokerEvaluationService } from '../../toolbroker/rollout/ToolBrokerEvaluationService'
import { ToolBrokerRolloutService } from '../../toolbroker/rollout/ToolBrokerRolloutService'
import type { ToolBrokerEffectiveRollout } from '../../toolbroker/rollout/types'
import {
  REVIEW_CENTER_OVERVIEW_SCHEMA,
  reviewCenterOverviewSchema,
  type HumanReadableQualitySummary,
  type ReviewCenterNextAction,
  type ReviewCenterOverview,
} from './contracts'

const SOURCE_READ_LIMIT = 100

export interface ReviewCenterCapabilitySource {
  capabilityId: string
  capabilityVersion: string
  label: string | null
}

export interface ReviewCenterScorecardSource {
  id: string
  capabilityId: string
  capabilityVersion: string
  status: 'passed' | 'failed' | 'incomplete'
  sampleCount: number
  criticalRegressionCount: number
  gates: readonly unknown[]
  createdAt: string | null
}

export interface ReviewCenterEvaluationSource {
  capabilityId: string
  capabilityVersion: string
  status: string
  createdAt: string | null
  completedAt: string | null
}

export interface ReviewCenterArtifactSource {
  scorecardId: string | null
  capabilityId: string
  capabilityVersion: string
  kind: string
}

export interface ReviewCenterOverviewSourceData {
  capabilities: readonly ReviewCenterCapabilitySource[]
  scorecards: readonly ReviewCenterScorecardSource[]
  evaluations: readonly ReviewCenterEvaluationSource[]
  artifacts: readonly ReviewCenterArtifactSource[]
  rollouts: readonly ToolBrokerEffectiveRollout[]
  capabilityCatalogAvailable: boolean
  sourceLimitReached: boolean
  reviewBatchCount?: number
  reviewItemsAwaitingDecisionCount?: number
}

export interface ReviewCenterOverviewSource {
  load(tenantId: string): Promise<ReviewCenterOverviewSourceData>
}

type EvaluationReader = Pick<
  ToolBrokerEvaluationService,
  'listCapabilityScorecards' | 'listEvalRuns' | 'listEvaluationArtifacts'
>
type RolloutReader = Pick<ToolBrokerRolloutService, 'getEffectiveRollouts'>
type CapabilityReader = Pick<CapabilityGraphSnapshotService, 'getPersistedHeadSnapshot'>

export interface ReviewCenterQueueCountSource {
  loadCounts(tenantId: string): Promise<{
    reviewBatchCount: number
    reviewItemsAwaitingDecisionCount: number
  }>
}

export class KyselyReviewCenterQueueCountSource implements ReviewCenterQueueCountSource {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async loadCounts(tenantId: string) {
    const [batch, awaiting] = await Promise.all([
      this.db
        .selectFrom('review_batch')
        .select((expression) => expression.fn.countAll<number>().as('count'))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow(),
      this.db
        .selectFrom('review_item')
        .select((expression) => expression.fn.countAll<number>().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('status', 'in', ['awaiting_review', 'draft'])
        .executeTakeFirstOrThrow(),
    ])
    return {
      reviewBatchCount: Number(batch.count),
      reviewItemsAwaitingDecisionCount: Number(awaiting.count),
    }
  }
}

export class ToolBrokerReviewCenterOverviewSource implements ReviewCenterOverviewSource {
  constructor(
    private readonly evaluations: EvaluationReader = new ToolBrokerEvaluationService(),
    private readonly rollouts: RolloutReader = new ToolBrokerRolloutService(),
    private readonly capabilities: CapabilityReader = new CapabilityGraphSnapshotService(),
    private readonly reviewQueue: ReviewCenterQueueCountSource = new KyselyReviewCenterQueueCountSource()
  ) {}

  async load(tenantId: string): Promise<ReviewCenterOverviewSourceData> {
    const [snapshot, scorecardRows, evaluationRows, artifactRows, reviewCounts] = await Promise.all(
      [
        this.capabilities.getPersistedHeadSnapshot(tenantId),
        this.evaluations.listCapabilityScorecards({ tenantId, limit: SOURCE_READ_LIMIT }),
        this.evaluations.listEvalRuns({ tenantId, limit: SOURCE_READ_LIMIT }),
        this.evaluations.listEvaluationArtifacts({ tenantId, limit: SOURCE_READ_LIMIT }),
        this.reviewQueue.loadCounts(tenantId),
      ]
    )

    const capabilityRows: ReviewCenterCapabilitySource[] =
      snapshot?.snapshot.capabilities.map((capability) => ({
        capabilityId: capability.card.id,
        capabilityVersion: capability.card.version,
        label: nonEmptyString(capability.card.name),
      })) ?? []
    const scorecards = scorecardRows.map(toScorecardSource).filter(isPresent)
    const evaluations = evaluationRows.map(toEvaluationSource).filter(isPresent)
    const artifacts = artifactRows.map(toArtifactSource).filter(isPresent)
    const refs = new Map<string, { capabilityId: string; capabilityVersion: string }>()

    for (const item of [...capabilityRows, ...scorecards, ...evaluations, ...artifacts]) {
      refs.set(capabilityKey(item.capabilityId, item.capabilityVersion), {
        capabilityId: item.capabilityId,
        capabilityVersion: item.capabilityVersion,
      })
    }

    const rolloutRows = await this.rollouts.getEffectiveRollouts(tenantId, [...refs.values()])

    return {
      capabilities: capabilityRows,
      scorecards,
      evaluations,
      artifacts,
      rollouts: rolloutRows,
      capabilityCatalogAvailable: snapshot !== null,
      sourceLimitReached:
        scorecardRows.length === SOURCE_READ_LIMIT ||
        evaluationRows.length === SOURCE_READ_LIMIT ||
        artifactRows.length === SOURCE_READ_LIMIT,
      ...reviewCounts,
    }
  }
}

export class ReviewCenterOverviewService {
  constructor(
    private readonly source: ReviewCenterOverviewSource = new ToolBrokerReviewCenterOverviewSource(),
    private readonly now: () => Date = () => new Date()
  ) {}

  async getOverview(input: { tenantId: string }): Promise<ReviewCenterOverview> {
    const tenantId = input.tenantId.trim()
    if (!tenantId) throw new Error('Review Center requires a resolved tenant scope.')

    const data = await this.source.load(tenantId)
    const qualitySummaries = buildQualitySummaries(data)
    const activeEvaluations = data.evaluations.filter(isActiveEvaluation).length
    const qualityPassing = qualitySummaries.filter((item) => item.status === 'pass').length
    const qualityBlocked = qualitySummaries.filter((item) => item.status === 'blocked').length
    const qualityNeedingAttention = qualitySummaries.filter(
      (item) => item.status === 'fail' || item.status === 'partial'
    ).length
    const status = overviewStatus(qualitySummaries)
    const limitations = overviewLimitations(data, qualitySummaries)

    return reviewCenterOverviewSchema.parse({
      schema: REVIEW_CENTER_OVERVIEW_SCHEMA,
      generatedAt: this.now().toISOString(),
      status,
      statusLabel:
        status === 'ready'
          ? 'Ready for review'
          : status === 'attention_required'
            ? 'Attention required'
            : 'Review evidence unavailable',
      counts: {
        reviewBatches: data.reviewBatchCount ?? 0,
        reviewItemsAwaitingDecision: data.reviewItemsAwaitingDecisionCount ?? 0,
        qualitySummaries: qualitySummaries.length,
        qualityPassing,
        qualityNeedingAttention,
        qualityBlocked,
        activeEvaluations,
        evaluationArtifacts: data.artifacts.length,
        capabilitiesAvailable: qualitySummaries.filter(
          (item) => item.rollout.status === 'available'
        ).length,
        capabilitiesEmergencyDisabled: qualitySummaries.filter(
          (item) => item.rollout.emergencyDisabled
        ).length,
      },
      qualitySummaries,
      limitations,
      nextActions: overviewNextActions({
        hasQuality: qualitySummaries.length > 0,
        hasLimitations: limitations.length > 0 || status !== 'ready',
        hasActiveEvaluations: activeEvaluations > 0,
      }),
    })
  }
}

function buildQualitySummaries(
  data: ReviewCenterOverviewSourceData
): HumanReadableQualitySummary[] {
  const candidates = new Map<
    string,
    { capabilityId: string; capabilityVersion: string; label: string | null }
  >()
  for (const capability of data.capabilities) {
    candidates.set(capabilityKey(capability.capabilityId, capability.capabilityVersion), capability)
  }
  for (const item of [...data.scorecards, ...data.evaluations, ...data.artifacts]) {
    const key = capabilityKey(item.capabilityId, item.capabilityVersion)
    if (!candidates.has(key)) {
      candidates.set(key, {
        capabilityId: item.capabilityId,
        capabilityVersion: item.capabilityVersion,
        label: null,
      })
    }
  }

  return [...candidates.values()]
    .map((capability) => buildQualitySummary(capability, data))
    .sort((left, right) => left.capabilityLabel.localeCompare(right.capabilityLabel))
}

function buildQualitySummary(
  capability: ReviewCenterCapabilitySource,
  data: ReviewCenterOverviewSourceData
): HumanReadableQualitySummary {
  const key = capabilityKey(capability.capabilityId, capability.capabilityVersion)
  const scorecard = latestScorecard(
    data.scorecards.filter(
      (item) => capabilityKey(item.capabilityId, item.capabilityVersion) === key
    )
  )
  const evaluations = data.evaluations.filter(
    (item) => capabilityKey(item.capabilityId, item.capabilityVersion) === key
  )
  const evidence = scorecard
    ? data.artifacts.filter((artifact) => artifact.scorecardId === scorecard.id)
    : []
  const representativeEvidencePresent = evidence.some(
    (artifact) => artifact.kind === 'representative_suite'
  )
  const rollout = data.rollouts.find(
    (item) => capabilityKey(item.capability_id, item.capability_version) === key
  )
  const status = qualityStatus(scorecard, representativeEvidencePresent)
  const limitations = qualityLimitations({
    scorecard,
    representativeEvidencePresent,
    sourceLimitReached: data.sourceLimitReached,
  })
  const activeEvaluation = evaluations.some(isActiveEvaluation)

  return {
    capabilityLabel: qualityLabel(capability),
    status,
    statusLabel:
      status === 'pass'
        ? 'Passing'
        : status === 'fail'
          ? 'Failed'
          : status === 'partial'
            ? 'Partial evidence'
            : 'Blocked',
    summary: qualitySummaryText(status, scorecard?.criticalRegressionCount ?? 0),
    source: {
      kind: 'tool_broker_evaluation',
      label: 'Tool Broker quality evaluation',
    },
    dates: {
      assessedAt: scorecard?.createdAt ?? null,
      latestEvaluationAt: latestDate(
        evaluations.flatMap((evaluation) => [evaluation.completedAt, evaluation.createdAt])
      ),
    },
    coverage: {
      status: coverageStatus(scorecard, representativeEvidencePresent),
      sampleCount: scorecard?.sampleCount ?? 0,
      evaluationCount: evaluations.length,
      evidenceArtifactCount: evidence.length,
    },
    rollout: presentRollout(rollout),
    limitations,
    nextActions: qualityNextActions({
      hasEvidence: Boolean(scorecard) || evidence.length > 0,
      hasLimitations: limitations.length > 0 || status !== 'pass',
      hasActiveEvaluation: activeEvaluation,
    }),
    technical: {
      capabilityId: capability.capabilityId,
      capabilityVersion: capability.capabilityVersion,
    },
  }
}

function qualityStatus(
  scorecard: ReviewCenterScorecardSource | undefined,
  representativeEvidencePresent: boolean
): HumanReadableQualitySummary['status'] {
  if (!scorecard) return 'blocked'
  if (scorecard.status === 'failed' || scorecard.criticalRegressionCount > 0) return 'fail'
  if (scorecard.status === 'incomplete') return 'partial'
  if (!representativeEvidencePresent) return 'blocked'
  return 'pass'
}

function coverageStatus(
  scorecard: ReviewCenterScorecardSource | undefined,
  representativeEvidencePresent: boolean
): HumanReadableQualitySummary['coverage']['status'] {
  if (!scorecard || scorecard.sampleCount === 0 || !representativeEvidencePresent) return 'missing'
  return scorecard.status === 'incomplete' ? 'partial' : 'complete'
}

function qualityLimitations(input: {
  scorecard: ReviewCenterScorecardSource | undefined
  representativeEvidencePresent: boolean
  sourceLimitReached: boolean
}): string[] {
  const limitations: string[] = []
  if (!input.scorecard) {
    limitations.push('No quality scorecard is available for this capability version.')
  } else {
    if (input.scorecard.sampleCount === 0) {
      limitations.push('The quality scorecard does not contain reviewed examples.')
    }
    if (input.scorecard.status === 'incomplete') {
      limitations.push('The latest quality scorecard is incomplete.')
    }
    if (input.scorecard.criticalRegressionCount > 0) {
      limitations.push(
        `${input.scorecard.criticalRegressionCount} critical regression${input.scorecard.criticalRegressionCount === 1 ? '' : 's'} require review.`
      )
    }
    limitations.push(...failedGateLimitations(input.scorecard.gates))
  }
  if (!input.representativeEvidencePresent) {
    limitations.push('Representative evaluation evidence is missing.')
  }
  if (input.sourceLimitReached) {
    limitations.push('This summary uses the most recent bounded evaluation records.')
  }
  return unique(limitations).slice(0, 50)
}

function failedGateLimitations(gates: readonly unknown[]): string[] {
  const messages = new Set<string>()
  for (const value of gates) {
    const gate = asRecord(value)
    if (gate.passed !== false) continue
    const key = nonEmptyString(gate.gate_key)
    if (key === 'minimum_sample_size') {
      messages.add('More reviewed examples are required before quality can pass.')
    } else if (key === 'representative_suite_present') {
      messages.add('Representative evaluation evidence is missing.')
    } else if (key === 'critical_regressions') {
      messages.add('Critical regressions must be resolved before quality can pass.')
    } else if (key === 'security_invariants') {
      messages.add('A required security check did not pass.')
    } else {
      messages.add('A required quality check did not pass.')
    }
  }
  return [...messages]
}

function presentRollout(
  rollout: ToolBrokerEffectiveRollout | undefined
): HumanReadableQualitySummary['rollout'] {
  if (!rollout || rollout.stage === null) {
    return { status: 'not_configured', label: 'Not configured', emergencyDisabled: false }
  }
  if (rollout.emergency_disabled) {
    return { status: 'unavailable', label: 'Emergency disabled', emergencyDisabled: true }
  }
  if (rollout.stage === 'shadow') {
    return { status: 'evaluation_only', label: 'Evaluation only', emergencyDisabled: false }
  }
  if (rollout.stage === 'disabled' || !rollout.execution_allowed) {
    return { status: 'unavailable', label: 'Unavailable', emergencyDisabled: false }
  }
  const label =
    rollout.stage === 'default'
      ? 'Default'
      : rollout.stage === 'preferred'
        ? 'Preferred'
        : 'Limited availability'
  return { status: 'available', label, emergencyDisabled: false }
}

function overviewStatus(
  summaries: readonly HumanReadableQualitySummary[]
): ReviewCenterOverview['status'] {
  if (summaries.length === 0) return 'blocked'
  return summaries.every((summary) => summary.status === 'pass') ? 'ready' : 'attention_required'
}

function overviewLimitations(
  data: ReviewCenterOverviewSourceData,
  summaries: readonly HumanReadableQualitySummary[]
): string[] {
  const limitations: string[] = []
  if ((data.reviewBatchCount ?? 0) === 0) {
    limitations.push(
      'No human review batches are currently materialized for this tenant. Find review work can discover eligible Tool Broker evidence.'
    )
  }
  if (!data.capabilityCatalogAvailable) {
    limitations.push('No persisted capability catalog is available for this tenant.')
  }
  if (summaries.length === 0) {
    limitations.push('No quality scorecards or evaluation evidence are available for this tenant.')
  }
  if (data.sourceLimitReached) {
    limitations.push('Counts use the most recent bounded Tool Broker evaluation records.')
  }
  return limitations
}

function overviewNextActions(input: {
  hasQuality: boolean
  hasLimitations: boolean
  hasActiveEvaluations: boolean
}): ReviewCenterNextAction[] {
  const actions: ReviewCenterNextAction[] = []
  if (input.hasQuality) actions.push(inspectQualityAction())
  if (input.hasLimitations) actions.push(reviewLimitationsAction())
  if (input.hasActiveEvaluations) actions.push(monitorEvaluationsAction())
  return actions.length > 0 ? actions : [inspectQualityAction()]
}

function qualityNextActions(input: {
  hasEvidence: boolean
  hasLimitations: boolean
  hasActiveEvaluation: boolean
}): ReviewCenterNextAction[] {
  const actions: ReviewCenterNextAction[] = []
  if (input.hasEvidence) actions.push(inspectQualityAction())
  if (input.hasLimitations) actions.push(reviewLimitationsAction())
  if (input.hasActiveEvaluation) actions.push(monitorEvaluationsAction())
  return actions.length > 0 ? actions : [reviewLimitationsAction()]
}

function inspectQualityAction(): ReviewCenterNextAction {
  return {
    kind: 'inspect_quality',
    label: 'Inspect quality evidence',
    description: 'Review the human-readable quality summary and its available evidence coverage.',
  }
}

function reviewLimitationsAction(): ReviewCenterNextAction {
  return {
    kind: 'review_limitations',
    label: 'Review limitations',
    description:
      'Resolve missing or incomplete evidence through the canonical evaluation workflow.',
  }
}

function monitorEvaluationsAction(): ReviewCenterNextAction {
  return {
    kind: 'monitor_evaluations',
    label: 'Monitor evaluations',
    description: 'Wait for active Tool Broker evaluations to reach a terminal result.',
  }
}

function qualitySummaryText(
  status: HumanReadableQualitySummary['status'],
  criticalRegressionCount: number
): string {
  if (criticalRegressionCount > 0) {
    return 'The latest quality assessment found a critical regression.'
  }
  if (status === 'pass') return 'The latest quality assessment passed with representative evidence.'
  if (status === 'fail') return 'The latest quality assessment did not pass.'
  if (status === 'partial') return 'The latest quality assessment has incomplete coverage.'
  return 'Quality cannot be assessed safely with the available evidence.'
}

function qualityLabel(capability: ReviewCenterCapabilitySource): string {
  const sourceLabel = nonEmptyString(capability.label)
  const base =
    sourceLabel && sourceLabel !== capability.capabilityId
      ? sourceLabel
      : humanizeCapabilityId(capability.capabilityId)
  return `${base}, version ${capability.capabilityVersion}`
}

function humanizeCapabilityId(value: string): string {
  const known: Record<string, string> = {
    'case.research': 'Case research',
    'opportunity.research': 'Opportunity research',
    'sara.atomic_context.read': 'Atomic Context',
    'sara.email.retrieval': 'Email retrieval',
    'sara.email_intelligence.signals': 'Email intelligence',
    'sara.memory_firewall.evaluate': 'Memory Firewall',
    'sara.source_chain.trace': 'Source chain',
    'toolbroker.brief': 'Multi-source brief',
  }
  if (known[value]) return known[value]
  const words = value
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return words ? `${words[0].toUpperCase()}${words.slice(1)}` : 'Unnamed capability'
}

function latestScorecard(
  scorecards: readonly ReviewCenterScorecardSource[]
): ReviewCenterScorecardSource | undefined {
  return [...scorecards].sort(
    (left, right) => timestamp(right.createdAt) - timestamp(left.createdAt)
  )[0]
}

function latestDate(values: readonly (string | null)[]): string | null {
  const dates = values.filter(isPresent).sort((left, right) => timestamp(right) - timestamp(left))
  return dates[0] ?? null
}

function isActiveEvaluation(evaluation: ReviewCenterEvaluationSource): boolean {
  return evaluation.status === 'created' || evaluation.status === 'running'
}

function capabilityKey(capabilityId: string, capabilityVersion: string): string {
  return `${capabilityId}\u001f${capabilityVersion}`
}

function toScorecardSource(value: unknown): ReviewCenterScorecardSource | null {
  const row = asRecord(value)
  const id = nonEmptyString(row.id)
  const capabilityId = nonEmptyString(row.capability_id)
  const capabilityVersion = nonEmptyString(row.capability_version)
  const status = row.status
  if (
    !id ||
    !capabilityId ||
    !capabilityVersion ||
    (status !== 'passed' && status !== 'failed' && status !== 'incomplete')
  ) {
    return null
  }
  return {
    id,
    capabilityId,
    capabilityVersion,
    status,
    sampleCount: nonnegativeInteger(row.sample_size),
    criticalRegressionCount: nonnegativeInteger(row.critical_regression_count),
    gates: Array.isArray(row.gates_json) ? row.gates_json : [],
    createdAt: isoDate(row.created_at),
  }
}

function toEvaluationSource(value: unknown): ReviewCenterEvaluationSource | null {
  const row = asRecord(value)
  const capabilityId = nonEmptyString(row.capability_id)
  const capabilityVersion = nonEmptyString(row.capability_version)
  if (!capabilityId || !capabilityVersion) return null
  return {
    capabilityId,
    capabilityVersion,
    status: nonEmptyString(row.status) ?? 'unknown',
    createdAt: isoDate(row.created_at),
    completedAt: isoDate(row.completed_at),
  }
}

function toArtifactSource(value: unknown): ReviewCenterArtifactSource | null {
  const row = asRecord(value)
  const capabilityId = nonEmptyString(row.capability_id)
  const capabilityVersion = nonEmptyString(row.capability_version)
  const kind = nonEmptyString(row.artifact_kind)
  if (!capabilityId || !capabilityVersion || !kind) return null
  return {
    scorecardId: nonEmptyString(row.scorecard_id),
    capabilityId,
    capabilityVersion,
    kind,
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function nonnegativeInteger(value: unknown): number {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0
}

function isoDate(value: unknown): string | null {
  if (!(typeof value === 'string' || value instanceof Date)) return null
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

function timestamp(value: string | null): number {
  if (!value) return 0
  const result = new Date(value).getTime()
  return Number.isFinite(result) ? result : 0
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function isPresent<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined
}

export const reviewCenterOverviewService = new ReviewCenterOverviewService()
