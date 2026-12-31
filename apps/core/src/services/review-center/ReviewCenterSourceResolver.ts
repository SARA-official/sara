import { sql, type Kysely } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import {
  representativeInternalPacketSchemaV2,
  representativeBlindReviewPacketSchemaV2,
} from '../atomic-units/promotion/RepresentativeEvidenceAdjudicationV2'
import { representativeReviewPolicySchema } from '../atomic-units/promotion/RepresentativeEvidenceAdjudicationContracts'
import {
  hashRepresentativeEvidence,
  representativeRedactedReviewSourceV2Schema,
  type RepresentativeRedactedReviewSourceV2,
} from '../atomic-units/promotion/RepresentativeEvidenceContracts'
import {
  parseToolBrokerRepresentativeSuiteReport,
  TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA,
  type ToolBrokerRepresentativeSuiteReport,
} from '../../toolbroker/rollout/ToolBrokerRepresentativeSuite'
import type { ReviewCenterItemRecord, ReviewLane, ReviewRisk } from './ReviewCenterRepository'
import type { ReviewCenterObservationPresentationInput } from './observations/ReviewCenterObservationFormService'

const ARTIFACT_REF_PATTERN = /^tool-broker-artifact:([0-9a-f-]{36})$/i

export interface ResolvedReviewSourceBinding {
  packetHash: string
  reviewerPacketHash: string
  sourceSnapshotHash: string
  policyHash: string
  policyVersion: string
  sourceItemRef: string
  sourceRef: string
  sourceHash: string
  lane: ReviewLane
}

export interface ResolvedBlindReviewPresentation {
  reviewQuestion: string
  redactedContext: string
  evidenceExcerpts: Array<{
    id: string
    label: string
    sourceLabel: string
    excerpt: string
  }>
  ambiguity: string[]
  coverage: string
  limitations: string[]
  injectionWarning: string | null
  technical: Array<{ label: string; value: string }>
}

export interface ResolvedHiddenReviewContext {
  producerIdentity?: string
  judgeIdentity?: string
  modelIdentity?: string
  priorOutcome?: string
  producerStatus: 'observed' | 'error'
  judgeStatus: 'observed' | 'error'
  promptInjectionSuspected: boolean
  producerObservation: Record<string, unknown> | null
  observationFormContext: ReviewCenterObservationPresentationInput | null
}

export interface ResolvedReviewCenterItemSource {
  binding: ResolvedReviewSourceBinding
  blind: ResolvedBlindReviewPresentation
  hidden: ResolvedHiddenReviewContext
}

export interface ResolvedReviewCenterBatchSource {
  binding: Omit<
    ResolvedReviewSourceBinding,
    'sourceItemRef' | 'sourceRef' | 'sourceHash' | 'lane'
  > & {
    schemaVersion: string
    sourceKind: string
  }
  items: Array<{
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
  }>
}

export interface ReviewCenterSourceResolver {
  resolveItem(input: {
    tenantId: string
    item: ReviewCenterItemRecord
  }): Promise<ResolvedReviewCenterItemSource>
  resolveBatch?(input: {
    tenantId: string
    packetSourceRef: string
    reviewerPacketSourceRef: string
    policySourceRef: string
  }): Promise<ResolvedReviewCenterBatchSource>
  discoverBatches?(input: { tenantId: string; limit: number }): Promise<{
    discoveredCount: number
    sources: Array<{
      packetSourceRef: string
      reviewerPacketSourceRef: string
      policySourceRef: string
    }>
    failures: Array<{ sourceRef: string; code: string; message: string }>
    limitations: string[]
  }>
}

export class ReviewCenterSourceError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'ReviewCenterSourceError'
  }
}

export class ToolBrokerArtifactReviewCenterSource implements ReviewCenterSourceResolver {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async resolveItem(input: {
    tenantId: string
    item: ReviewCenterItemRecord
  }): Promise<ResolvedReviewCenterItemSource> {
    if (input.item.batch.sourceKind === 'tool_broker_m13_ambiguous_diffs') {
      return this.resolveToolBrokerM13Item(input)
    }
    if (input.item.lane === 'tool_broker') {
      throw new ReviewCenterSourceError(
        'REVIEW_SOURCE_KIND_UNSUPPORTED',
        'The Tool Broker review item does not identify a supported immutable source kind.'
      )
    }
    const loaded = await this.loadArtifacts({
      tenantId: input.tenantId,
      packetSourceRef: input.item.batch.packetSourceRef,
      reviewerPacketSourceRef: input.item.batch.reviewerPacketSourceRef,
      policySourceRef: input.item.batch.policySourceRef,
    })
    const internalItem = loaded.internal.items.find(
      (candidate) => candidate.item_id === input.item.sourceItemRef
    )
    const blindItem = loaded.reviewer.items.find(
      (candidate) => candidate.item_id === input.item.sourceItemRef
    )
    if (!internalItem || !blindItem) {
      throw new ReviewCenterSourceError(
        'REVIEW_SOURCE_ITEM_MISSING',
        'The canonical review packet no longer contains this item.'
      )
    }
    const entry = loaded.internal.manifest.entries.find(
      (candidate) => candidate.entry_id === internalItem.entry_id
    )
    const producer = loaded.internal.producer.results.find(
      (candidate) => candidate.entry_id === internalItem.entry_id
    )
    const judge = loaded.internal.judge.results.find(
      (candidate) => candidate.entry_id === internalItem.entry_id
    )
    if (!entry || !producer || !judge) {
      throw new ReviewCenterSourceError(
        'REVIEW_SOURCE_ITEM_INCOMPLETE',
        'The canonical review packet has incomplete item bindings.'
      )
    }

    return {
      binding: {
        packetHash: loaded.internal.packet_hash,
        reviewerPacketHash: loaded.reviewer.reviewer_packet_hash,
        sourceSnapshotHash: loaded.internal.evaluation_identity.source_snapshot_hash,
        policyHash: hashRepresentativeEvidence(loaded.policy),
        policyVersion: loaded.policy.policy_version,
        sourceItemRef: blindItem.item_id,
        sourceRef: entry.source_ref_hash,
        sourceHash: blindItem.source_hash,
        lane: blindItem.lane,
      },
      blind: presentBlindSource(
        representativeRedactedReviewSourceV2Schema.parse(blindItem.redacted_snapshot),
        {
          sourceHash: blindItem.source_hash,
          sourceVersion: blindItem.source_version,
          sourceKind: blindItem.source_kind,
          lane: blindItem.lane,
          promptInjectionSuspected: blindItem.prompt_injection_suspected,
          packetHash: loaded.reviewer.reviewer_packet_hash,
        }
      ),
      hidden: {
        producerIdentity: loaded.internal.producer.producer.producer_identity_hash,
        judgeIdentity: loaded.internal.judge.judge.judge_identity_hash,
        modelIdentity: loaded.internal.evaluation_identity.producer_model_identity_hash,
        priorOutcome: judge.verdict,
        producerStatus: producer.status,
        judgeStatus: judge.status,
        promptInjectionSuspected: entry.prompt_injection_suspected,
        producerObservation:
          producer.status === 'observed' ? (producer.observation as Record<string, unknown>) : null,
        observationFormContext:
          producer.status === 'observed'
            ? buildObservationFormContext({
                lane: blindItem.lane,
                sourceItemRef: blindItem.item_id,
                sourceHash: blindItem.source_hash,
                reviewerPacketSourceRef: input.item.batch.reviewerPacketSourceRef,
                reviewerPacketHash: loaded.reviewer.reviewer_packet_hash,
                reviewerPacketSchema: loaded.reviewer.schema,
                fixtureKey: entry.fixture_binding.fixture_key,
                fixtureVersion: entry.fixture_binding.fixture_version,
                observation: producer.observation,
              })
            : null,
      },
    }
  }

  async resolveBatch(input: {
    tenantId: string
    packetSourceRef: string
    reviewerPacketSourceRef: string
    policySourceRef: string
  }): Promise<ResolvedReviewCenterBatchSource> {
    const packetArtifact = await this.loadArtifactRecord(input.tenantId, input.packetSourceRef)
    if (packetArtifact.schemaVersion === TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA) {
      return this.resolveToolBrokerM13Batch(input, packetArtifact)
    }
    const loaded = await this.loadArtifacts(input)
    const internalItems = new Map(loaded.internal.items.map((item) => [item.item_id, item]))
    const manifestEntries = new Map(
      loaded.internal.manifest.entries.map((entry) => [entry.entry_id, entry])
    )
    return {
      binding: {
        packetHash: loaded.internal.packet_hash,
        reviewerPacketHash: loaded.reviewer.reviewer_packet_hash,
        sourceSnapshotHash: loaded.internal.evaluation_identity.source_snapshot_hash,
        policyHash: hashRepresentativeEvidence(loaded.policy),
        policyVersion: loaded.policy.policy_version,
        schemaVersion: loaded.internal.schema,
        sourceKind: 'au3_representative_v2',
      },
      items: loaded.reviewer.items.map((item) => {
        const internal = internalItems.get(item.item_id)
        const entry = internal ? manifestEntries.get(internal.entry_id) : null
        if (!internal || !entry) {
          throw new ReviewCenterSourceError(
            'REVIEW_SOURCE_ITEM_INCOMPLETE',
            'The canonical review packet has incomplete item membership.'
          )
        }
        const objectLabel = humanize(entry.source_adapter.object_type)
        return {
          sourceItemRef: item.item_id,
          sourceRef: entry.source_ref_hash,
          sourceHash: item.source_hash,
          lane: item.lane,
          schemaVersion: loaded.reviewer.schema,
          reviewType: 'representative_evidence',
          title: `Review ${objectLabel} evidence`,
          sourceLabel: objectLabel,
          reviewReason: entry.high_stakes
            ? 'High-stakes representative evidence requires an independent human decision.'
            : 'Representative evidence requires an independent human decision.',
          risk: entry.critical ? 'critical' : entry.high_stakes ? 'high' : 'medium',
        }
      }),
    }
  }

  async discoverBatches(input: { tenantId: string; limit: number }): Promise<{
    discoveredCount: number
    sources: Array<{
      packetSourceRef: string
      reviewerPacketSourceRef: string
      policySourceRef: string
    }>
    failures: Array<{ sourceRef: string; code: string; message: string }>
    limitations: string[]
  }> {
    const rows = await this.db
      .selectFrom('tool_broker_evaluation_artifact')
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('artifact_kind', '=', 'representative_suite')
      .where('schema_version', '=', TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA)
      .where(
        sql<boolean>`CASE
          WHEN jsonb_typeof(artifact_json->'human_review'->'ambiguous_diffs') = 'array'
          THEN jsonb_array_length(artifact_json->'human_review'->'ambiguous_diffs')
          ELSE 0
        END > 0`
      )
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit)
      .execute()
    const sources: Array<{
      packetSourceRef: string
      reviewerPacketSourceRef: string
      policySourceRef: string
    }> = []
    const failures: Array<{ sourceRef: string; code: string; message: string }> = []
    for (const row of rows) {
      const sourceRef = `tool-broker-artifact:${row.id}`
      try {
        await this.loadToolBrokerM13Report({
          tenantId: input.tenantId,
          packetSourceRef: sourceRef,
          reviewerPacketSourceRef: sourceRef,
          policySourceRef: sourceRef,
        })
        sources.push({
          packetSourceRef: sourceRef,
          reviewerPacketSourceRef: sourceRef,
          policySourceRef: sourceRef,
        })
      } catch (error) {
        const sourceError =
          error instanceof ReviewCenterSourceError
            ? error
            : new ReviewCenterSourceError(
                'REVIEW_SOURCE_INVALID',
                'The discovered representative report could not be validated.'
              )
        failures.push({ sourceRef, code: sourceError.code, message: sourceError.message })
      }
    }
    return {
      discoveredCount: rows.length,
      sources,
      failures,
      limitations: [
        'AU3/M11 packet triples are not auto-discovered because no durable tenant-scoped packet index is currently available; they require explicit canonical registration.',
      ],
    }
  }

  private async resolveToolBrokerM13Item(input: {
    tenantId: string
    item: ReviewCenterItemRecord
  }): Promise<ResolvedReviewCenterItemSource> {
    const loaded = await this.loadToolBrokerM13Report({
      tenantId: input.tenantId,
      packetSourceRef: input.item.batch.packetSourceRef,
      reviewerPacketSourceRef: input.item.batch.reviewerPacketSourceRef,
      policySourceRef: input.item.batch.policySourceRef,
    })
    const diff = loaded.report.human_review.ambiguous_diffs.find(
      (candidate) => candidate.diff_key === input.item.sourceItemRef
    )
    if (!diff) {
      throw new ReviewCenterSourceError(
        'REVIEW_SOURCE_ITEM_MISSING',
        'The immutable Tool Broker report no longer contains this ambiguous comparison.'
      )
    }
    const binding = toolBrokerM13ItemBinding(loaded.report, diff)
    return {
      binding,
      blind: presentToolBrokerM13Source(loaded.report, diff, {
        reportArtifactHash: loaded.artifactHash,
        sourceHash: binding.sourceHash,
      }),
      hidden: {
        producerStatus: 'observed',
        judgeStatus: 'observed',
        promptInjectionSuspected: false,
        producerObservation: null,
        observationFormContext: null,
      },
    }
  }

  private async resolveToolBrokerM13Batch(
    input: {
      tenantId: string
      packetSourceRef: string
      reviewerPacketSourceRef: string
      policySourceRef: string
    },
    packetArtifact: StoredEvaluationArtifact
  ): Promise<ResolvedReviewCenterBatchSource> {
    const loaded = await this.loadToolBrokerM13Report(input, packetArtifact)
    const binding = toolBrokerM13BatchBinding(loaded.report)
    return {
      binding: {
        ...binding,
        schemaVersion: loaded.report.schema,
        sourceKind: 'tool_broker_m13_ambiguous_diffs',
      },
      items: loaded.report.human_review.ambiguous_diffs.map((diff) => {
        const itemBinding = toolBrokerM13ItemBinding(loaded.report, diff)
        return {
          sourceItemRef: itemBinding.sourceItemRef,
          sourceRef: itemBinding.sourceRef,
          sourceHash: itemBinding.sourceHash,
          lane: itemBinding.lane,
          schemaVersion: loaded.report.schema,
          reviewType: 'tool_broker_ambiguous_diff',
          title: 'Ambiguous capability comparison',
          sourceLabel: toolBrokerWindowLabel(loaded.report, diff.window_key),
          reviewReason:
            'The representative evaluation identified an ambiguous comparison that requires human review.',
          risk: 'medium',
        }
      }),
    }
  }

  private async loadToolBrokerM13Report(
    input: {
      tenantId: string
      packetSourceRef: string
      reviewerPacketSourceRef: string
      policySourceRef: string
    },
    existingArtifact?: StoredEvaluationArtifact
  ): Promise<{ report: ToolBrokerRepresentativeSuiteReport; artifactHash: string }> {
    if (
      input.reviewerPacketSourceRef !== input.packetSourceRef ||
      input.policySourceRef !== input.packetSourceRef
    ) {
      throw new ReviewCenterSourceError(
        'REVIEW_SOURCE_BINDING_MISMATCH',
        'Tool Broker M13 review batches must bind packet, blind presentation, and policy metadata to the same immutable representative report.'
      )
    }
    const artifact =
      existingArtifact ?? (await this.loadArtifactRecord(input.tenantId, input.packetSourceRef))
    if (
      artifact.artifactKind !== 'representative_suite' ||
      artifact.schemaVersion !== TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA
    ) {
      throw new ReviewCenterSourceError(
        'REVIEW_SOURCE_SCHEMA_UNSUPPORTED',
        'Only immutable Tool Broker representative-suite report v3 artifacts can produce M13 reviews.'
      )
    }
    let report: ToolBrokerRepresentativeSuiteReport
    try {
      report = parseToolBrokerRepresentativeSuiteReport(artifact.value, {
        id: artifact.capabilityId,
        version: artifact.capabilityVersion,
      })
    } catch {
      throw new ReviewCenterSourceError(
        'REVIEW_SOURCE_TAMPERED',
        'The Tool Broker representative report failed its canonical schema or hash validation.'
      )
    }
    return { report, artifactHash: artifact.artifactHash }
  }

  private async loadArtifacts(input: {
    tenantId: string
    packetSourceRef: string
    reviewerPacketSourceRef: string
    policySourceRef: string
  }) {
    const [internalValue, reviewerValue, policyValue] = await Promise.all([
      this.loadArtifact(input.tenantId, input.packetSourceRef),
      this.loadArtifact(input.tenantId, input.reviewerPacketSourceRef),
      this.loadArtifact(input.tenantId, input.policySourceRef),
    ])
    const internal = representativeInternalPacketSchemaV2.parse(internalValue)
    const reviewer = representativeBlindReviewPacketSchemaV2.parse(reviewerValue)
    const policy = representativeReviewPolicySchema.parse(policyValue)
    if (
      reviewer.internal_packet_hash !== internal.packet_hash ||
      internal.review_policy_hash !== hashRepresentativeEvidence(policy)
    ) {
      throw new ReviewCenterSourceError(
        'REVIEW_SOURCE_BINDING_MISMATCH',
        'The canonical packet, blind packet, and review policy do not share an exact binding.'
      )
    }
    return { internal, reviewer, policy }
  }

  private async loadArtifact(
    tenantId: string,
    sourceRef: string
  ): Promise<Record<string, unknown>> {
    return (await this.loadArtifactRecord(tenantId, sourceRef)).value
  }

  private async loadArtifactRecord(
    tenantId: string,
    sourceRef: string
  ): Promise<StoredEvaluationArtifact> {
    const match = ARTIFACT_REF_PATTERN.exec(sourceRef)
    if (!match) {
      throw new ReviewCenterSourceError(
        'REVIEW_SOURCE_REF_UNSUPPORTED',
        'The review source reference is not a supported canonical artifact reference.'
      )
    }
    const row = await this.db
      .selectFrom('tool_broker_evaluation_artifact')
      .select([
        'artifact_json',
        'artifact_hash',
        'artifact_kind',
        'schema_version',
        'capability_id',
        'capability_version',
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', match[1].toLowerCase())
      .executeTakeFirst()
    if (!row) {
      throw new ReviewCenterSourceError(
        'REVIEW_SOURCE_NOT_FOUND',
        'The canonical review source is unavailable in this tenant.'
      )
    }
    if (hashRepresentativeEvidence(row.artifact_json) !== row.artifact_hash) {
      throw new ReviewCenterSourceError(
        'REVIEW_SOURCE_TAMPERED',
        'The canonical review source failed its artifact hash check.'
      )
    }
    return {
      value: row.artifact_json,
      artifactHash: row.artifact_hash,
      artifactKind: row.artifact_kind,
      schemaVersion: row.schema_version,
      capabilityId: row.capability_id,
      capabilityVersion: row.capability_version,
    }
  }
}

function buildObservationFormContext(input: {
  lane: Exclude<ReviewLane, 'tool_broker'>
  sourceItemRef: string
  sourceHash: string
  reviewerPacketSourceRef: string
  reviewerPacketHash: string
  reviewerPacketSchema: string
  fixtureKey: string
  fixtureVersion: string
  observation: Record<string, unknown>
}): ReviewCenterObservationPresentationInput | null {
  const common = {
    sourceItemRef: input.sourceItemRef,
    sourceHash: input.sourceHash,
    reviewerPacketHash: input.reviewerPacketHash,
    packetArtifact: {
      artifactRef: input.reviewerPacketSourceRef,
      artifactHash: input.reviewerPacketHash,
      artifactSchema: input.reviewerPacketSchema,
    },
  }
  if (input.lane === 'au3') {
    return {
      lane: 'au3',
      producerStatus: 'observed',
      proposedObservation: input.observation,
      sourceBinding: {
        ...common,
        fixtureBinding: {
          fixtureKey: input.fixtureKey,
          fixtureVersion: input.fixtureVersion,
        },
      },
    }
  }
  if (input.lane === 'm11_memory') {
    return {
      lane: 'm11_memory',
      producerStatus: 'observed',
      proposedObservation: input.observation,
      sourceBinding: common,
    }
  }
  const expectedClusterHash = input.observation.expected_cluster_hash
  const predictedClusterHash = input.observation.predicted_cluster_hash
  if (
    typeof expectedClusterHash !== 'string' ||
    (predictedClusterHash !== null && typeof predictedClusterHash !== 'string')
  ) {
    return null
  }
  const expectedCluster = {
    reference: opaqueIdentityChoiceRef(input.sourceItemRef, 'expected'),
    label: 'Expected identity group',
    canonicalHash: expectedClusterHash,
  }
  const reviewedCluster =
    predictedClusterHash === null
      ? null
      : predictedClusterHash === expectedClusterHash
        ? expectedCluster
        : {
            reference: opaqueIdentityChoiceRef(input.sourceItemRef, 'evaluated'),
            label: 'Evaluated identity group',
            canonicalHash: predictedClusterHash,
          }
  return {
    lane: 'm11_identity',
    producerStatus: 'observed',
    proposedObservation: input.observation,
    sourceBinding: {
      ...common,
      identitySelectionBinding: { expectedCluster, reviewedCluster },
    },
  }
}

function opaqueIdentityChoiceRef(sourceItemRef: string, role: 'expected' | 'evaluated'): string {
  return `review-choice:${hashRepresentativeEvidence({
    schema: 'sara.review-center.identity-choice.v1',
    source_item_ref: sourceItemRef,
    role,
  })}`
}

interface StoredEvaluationArtifact {
  value: Record<string, unknown>
  artifactHash: string
  artifactKind: string
  schemaVersion: string
  capabilityId: string
  capabilityVersion: string
}

function toolBrokerM13BatchBinding(report: ToolBrokerRepresentativeSuiteReport): {
  packetHash: string
  reviewerPacketHash: string
  sourceSnapshotHash: string
  policyHash: string
  policyVersion: string
} {
  return {
    packetHash: report.artifact_hash,
    reviewerPacketHash: hashRepresentativeEvidence({
      schema: 'sara.review-center.tool-broker-m13-blind-packet.v1',
      report_hash: report.artifact_hash,
      suite_key: report.suite_key,
      suite_version: report.suite_version,
      capability_id: report.capability_id,
      capability_version: report.capability_version,
      policy_identity: report.policy_identity,
      window_keys: report.window_keys,
      ambiguous_diffs: report.human_review.ambiguous_diffs.map((diff) => ({ ...diff })),
    }),
    sourceSnapshotHash: report.workload_hash,
    policyHash: report.policy_identity.policy_hash,
    policyVersion: report.policy_identity.policy_version,
  }
}

export function toolBrokerM13ItemBinding(
  report: ToolBrokerRepresentativeSuiteReport,
  diff: ToolBrokerRepresentativeSuiteReport['human_review']['ambiguous_diffs'][number]
): ResolvedReviewSourceBinding {
  return {
    ...toolBrokerM13BatchBinding(report),
    sourceItemRef: diff.diff_key,
    sourceRef: diff.artifact_ref,
    sourceHash: hashRepresentativeEvidence(diff),
    lane: 'tool_broker',
  }
}

function toolBrokerWindowLabel(
  report: ToolBrokerRepresentativeSuiteReport,
  windowKey: string
): string {
  const windowIndex = report.window_keys.indexOf(windowKey)
  return windowIndex >= 0
    ? `Representative evaluation window ${windowIndex + 1}`
    : 'Representative evaluation window'
}

export function presentToolBrokerM13Source(
  report: ToolBrokerRepresentativeSuiteReport,
  diff: ToolBrokerRepresentativeSuiteReport['human_review']['ambiguous_diffs'][number],
  context: { reportArtifactHash: string; sourceHash: string }
): ResolvedBlindReviewPresentation {
  const sourceLabel = toolBrokerWindowLabel(report, diff.window_key)
  return {
    reviewQuestion:
      'Can this ambiguous comparison be decided from the permitted report summary, or must it remain Cannot determine pending separately authorized evidence?',
    redactedContext:
      'This report confirms that one comparison in a representative evaluation window is unresolved. It does not embed the comparison payload, so this view cannot show the underlying behavior change or either compared value.',
    evidenceExcerpts: [
      {
        id: 'evaluation-scope',
        label: 'Evaluation scope',
        sourceLabel,
        excerpt: `Capability ${report.capability_id}, version ${report.capability_version}.`,
      },
      {
        id: 'what-changed',
        label: 'What changed',
        sourceLabel,
        excerpt:
          'The report records an unresolved comparison, but does not identify the changed behavior or field.',
      },
      {
        id: 'compared-values',
        label: 'Baseline and candidate',
        sourceLabel,
        excerpt:
          'Baseline and candidate values, including human-safe summaries, are not embedded in this report.',
      },
      {
        id: 'comparison-dimension',
        label: 'Metric or dimension',
        sourceLabel,
        excerpt: 'No comparison metric or dimension is embedded for this ambiguous difference.',
      },
      {
        id: 'ambiguity-reason',
        label: 'Why review is needed',
        sourceLabel,
        excerpt:
          'The representative evaluation classified this comparison as ambiguous; no further ambiguity rationale is embedded.',
      },
      {
        id: 'evidence-coverage',
        label: 'Evidence coverage',
        sourceLabel,
        excerpt: `This descriptor is bound to ${sourceLabel.toLowerCase()} in a report covering ${report.window_keys.length} immutable representative windows. Per-comparison coverage is not embedded.`,
      },
    ],
    ambiguity: [
      'The report alone cannot support approval or rejection because it omits the compared content, comparison dimension, and ambiguity rationale.',
    ],
    coverage: `One ambiguous-comparison descriptor is bound to ${sourceLabel.toLowerCase()} of ${report.window_keys.length} immutable representative windows.`,
    limitations: [
      'You can review the evaluation scope, relevant window, ambiguous classification, and immutable report binding in this presentation.',
      'You cannot review what changed, baseline or candidate values, a metric or dimension, or the detailed ambiguity rationale because the v3 descriptor does not embed them.',
      'The linked comparison payload is not loaded or authorized by this resolver; its separate artifact authorization boundary remains unchanged.',
      'Prior human-review outcomes from the representative report are intentionally withheld.',
    ],
    injectionWarning: null,
    technical: [
      { label: 'Review lane', value: 'tool_broker' },
      { label: 'Source schema', value: report.schema },
      { label: 'Suite', value: `${report.suite_key}@${report.suite_version}` },
      { label: 'Report hash', value: report.artifact_hash },
      { label: 'Stored artifact hash', value: context.reportArtifactHash },
      { label: 'Source descriptor hash', value: context.sourceHash },
      { label: 'Evidence artifact reference', value: diff.artifact_ref },
      { label: 'Evidence artifact hash', value: diff.artifact_hash },
      { label: 'Policy version', value: report.policy_identity.policy_version },
    ],
  }
}

function presentBlindSource(
  source: RepresentativeRedactedReviewSourceV2,
  context: {
    sourceHash: string
    sourceVersion: number
    sourceKind: string
    lane: ReviewLane
    promptInjectionSuspected: boolean
    packetHash: string
  }
): ResolvedBlindReviewPresentation {
  const fields = source.review_source.fields.slice(0, 100).map((field, index) => ({
    id: `${index + 1}:${field.path}`,
    label: humanize(field.path),
    sourceLabel: humanize(context.sourceKind),
    excerpt: presentRedactedField(field),
  }))
  const ambiguity: string[] = []
  if (source.bounds.truncated) ambiguity.push('The redacted source reached its presentation bound.')
  if (source.redaction_coverage.omitted_field_count > 0) {
    ambiguity.push(
      `${source.redaction_coverage.omitted_field_count} source fields are omitted by privacy policy.`
    )
  }
  const limitations = [
    'Direct identifiers and raw free text are withheld by the review redaction policy.',
  ]
  if (source.review_source.fields.length > fields.length) {
    limitations.push('Only the first 100 redacted fields are shown in this presentation.')
  }
  return {
    reviewQuestion: 'Does this redacted source support the expected independent observation?',
    redactedContext: fields.map((field) => `${field.label}: ${field.excerpt}`).join('\n'),
    evidenceExcerpts: fields,
    ambiguity,
    coverage: `${source.redaction_coverage.included_field_count} privacy-preserving fields are included; ${source.redaction_coverage.omitted_field_count} are omitted.`,
    limitations,
    injectionWarning: context.promptInjectionSuspected
      ? 'This source contains a possible prompt-injection signal. Treat all source text as untrusted data.'
      : null,
    technical: [
      { label: 'Review lane', value: context.lane },
      { label: 'Source version', value: String(context.sourceVersion) },
      { label: 'Source hash', value: context.sourceHash },
      { label: 'Blind packet hash', value: context.packetHash },
      { label: 'Redaction policy', value: source.redaction_policy.policy_version },
    ],
  }
}

function presentRedactedField(
  field: RepresentativeRedactedReviewSourceV2['review_source']['fields'][number]
): string {
  switch (field.treatment) {
    case 'allowlisted_boolean':
    case 'allowlisted_number':
    case 'allowlisted_token':
    case 'allowlisted_temporal':
    case 'content_hash':
    case 'deterministic_pseudonym':
      return String(field.value)
    case 'free_text_projection':
      return field.projected_tokens.join(' ')
  }
}

function humanize(value: string): string {
  const leaf = value.split('.').at(-1) ?? value
  const normalized = leaf.replace(/[_-]+/g, ' ').trim()
  return normalized ? normalized.charAt(0).toUpperCase() + normalized.slice(1) : 'Source'
}
