import { randomUUID } from 'node:crypto'

import { CapabilityGraphSnapshotService } from '../../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { ToolBrokerEvaluationService } from '../../../toolbroker/rollout/ToolBrokerEvaluationService'
import {
  toolBrokerRolloutStages,
  type ToolBrokerEffectiveRollout,
  type ToolBrokerRolloutStage,
} from '../../../toolbroker/rollout/types'
import { getToolBrokerCapabilityFallback } from '../../../toolbroker/governance/CapabilityFallbackRegistry'
import { getToolBrokerCapabilityOwner } from '../../../toolbroker/governance/CapabilityOwnershipRegistry'
import {
  FALLBACK_RETIREMENT_ARTIFACT_KINDS,
  type FallbackRetirementArtifactIds,
} from '../../../toolbroker/governance/FallbackRetirementEvidence'
import {
  createCanonicalGovernanceOwners,
  type ReviewCenterFallbackRetirementGovernanceOwner,
  type ReviewCenterRolloutGovernanceOwner,
} from './CanonicalGovernanceOwners'
import { GovernancePreviewRegistry } from './GovernancePreviewRegistry'
import {
  REVIEW_CENTER_GOVERNANCE_CATALOG_SCHEMA,
  ReviewCenterGovernanceError,
  type ReviewCenterGovernanceCapabilityDetail,
  type ReviewCenterGovernanceCatalog,
  type ReviewCenterGovernanceCommand,
  type ReviewCenterGovernanceConfirmation,
  type ReviewCenterGovernanceEvidenceArtifact,
  type ReviewCenterGovernanceEvidenceSummary,
  type ReviewCenterGovernancePreview,
  type ReviewCenterGovernanceStateView,
} from './types'

const SOURCE_READ_LIMIT = 100
const PREVIEW_REASON = 'Server-generated governance preview; operator reason required on confirm.'
const PRODUCTION_STAGES = new Set<ToolBrokerRolloutStage>(['canary', 'preferred', 'default'])

type CapabilityReader = Pick<CapabilityGraphSnapshotService, 'getPersistedHeadSnapshot'>
type EvaluationReader = Pick<
  ToolBrokerEvaluationService,
  'listCapabilityScorecards' | 'listEvaluationArtifacts'
>

export interface HumanReviewGovernanceDependencies {
  capabilities: CapabilityReader
  evaluations: EvaluationReader
  rollout: ReviewCenterRolloutGovernanceOwner
  retirement: ReviewCenterFallbackRetirementGovernanceOwner
  previews: GovernancePreviewRegistry
  now: () => Date
}

interface RawCapabilityDescriptor {
  id: string
  version: string
  name: string | null
  provider: string
  purpose: string | null
}

interface CapabilityContext {
  detail: ReviewCenterGovernanceCapabilityDetail
  rawScorecard: Record<string, unknown> | null
  rawArtifacts: Record<string, unknown>[]
}

function defaultDependencies(): HumanReviewGovernanceDependencies {
  const now = () => new Date()
  const owners = createCanonicalGovernanceOwners(undefined, now)
  return {
    capabilities: new CapabilityGraphSnapshotService(),
    evaluations: new ToolBrokerEvaluationService(),
    rollout: owners.rollout,
    retirement: owners.retirement,
    previews: new GovernancePreviewRegistry(now),
    now,
  }
}

export class HumanReviewGovernanceService {
  constructor(
    private readonly dependencies: HumanReviewGovernanceDependencies = defaultDependencies()
  ) {}

  async listCapabilities(input: { tenantId: string }): Promise<ReviewCenterGovernanceCatalog> {
    const tenantId = required(input.tenantId, 'tenantId')
    return (await this.loadCatalog(tenantId)).catalog
  }

  async getCapability(input: {
    tenantId: string
    capabilityId: string
    capabilityVersion: string
  }): Promise<ReviewCenterGovernanceCapabilityDetail> {
    const tenantId = required(input.tenantId, 'tenantId')
    const context = await this.loadCapability(
      tenantId,
      required(input.capabilityId, 'capabilityId'),
      required(input.capabilityVersion, 'capabilityVersion')
    )
    return context.detail
  }

  async previewStageChange(input: {
    tenantId: string
    actorUserId: string
    capabilityId: string
    capabilityVersion: string
    targetStage: ToolBrokerRolloutStage
  }): Promise<ReviewCenterGovernancePreview> {
    const normalized = previewInput(input)
    if (!(toolBrokerRolloutStages as readonly string[]).includes(input.targetStage)) {
      throw invalid('The requested rollout stage is invalid.')
    }
    const context = await this.loadCapability(
      normalized.tenantId,
      normalized.capabilityId,
      normalized.capabilityVersion
    )
    const current = await this.dependencies.rollout.getCurrentAppliedDecision(
      normalized.tenantId,
      normalized.capabilityId,
      normalized.capabilityVersion
    )
    const scorecardId = PRODUCTION_STAGES.has(input.targetStage)
      ? stringOrNull(context.rawScorecard?.id)
      : null
    const command: ReviewCenterGovernanceCommand = {
      owner: 'rollout',
      kind: 'stage_change',
      capabilityId: normalized.capabilityId,
      capabilityVersion: normalized.capabilityVersion,
      toStage: input.targetStage,
      emergencyDisabled: false,
      scorecardId,
      expectedDecisionId: current?.id ?? null,
    }
    const blockers: string[] = []
    if (current?.emergency_disabled || context.detail.rollout.emergencyDisabled) {
      blockers.push(
        'Ordinary rollout stage changes are blocked while this exact capability version is emergency-disabled; use the dedicated emergency restore flow.'
      )
    } else if (
      !context.detail.rollout.emergencyDisabled &&
      context.detail.rollout.stage === input.targetStage
    ) {
      blockers.push('The exact capability version is already at the requested rollout stage.')
    }
    if (blockers.length === 0) {
      blockers.push(
        ...(await this.previewRolloutDecision(normalized, command, normalized.actorUserId))
      )
    }

    return this.createPreview({
      normalized,
      context,
      command,
      blockers,
      target: {
        ...stateView(context.detail),
        rolloutStage: input.targetStage,
        rolloutStageLabel: stageLabel(input.targetStage),
        emergencyDisabled: false,
      },
      fallbackImpact: rolloutFallbackImpact(input.targetStage, context.detail),
      rollback: {
        available: context.detail.rollout.stage !== null,
        label: 'Return to the prior rollout stage',
        detail:
          context.detail.rollout.stage === null
            ? 'No prior governed rollout stage is available for an automatic rollback preview.'
            : `Create a new governed preview targeting ${stageLabel(context.detail.rollout.stage)}; the authoritative service will revalidate evidence and revision.`,
      },
    })
  }

  async previewEmergencyDisable(input: {
    tenantId: string
    actorUserId: string
    capabilityId: string
    capabilityVersion: string
  }): Promise<ReviewCenterGovernancePreview> {
    const normalized = previewInput(input)
    const context = await this.loadCapability(
      normalized.tenantId,
      normalized.capabilityId,
      normalized.capabilityVersion
    )
    const current = await this.dependencies.rollout.getCurrentAppliedDecision(
      normalized.tenantId,
      normalized.capabilityId,
      normalized.capabilityVersion
    )
    const command: ReviewCenterGovernanceCommand = {
      owner: 'rollout',
      kind: 'emergency_disable',
      capabilityId: normalized.capabilityId,
      capabilityVersion: normalized.capabilityVersion,
      toStage: 'disabled',
      emergencyDisabled: true,
      scorecardId: null,
      expectedDecisionId: current?.id ?? null,
    }
    const blockers = context.detail.rollout.emergencyDisabled
      ? ['The exact capability version is already emergency-disabled.']
      : await this.previewRolloutDecision(normalized, command, normalized.actorUserId)

    return this.createPreview({
      normalized,
      context,
      command,
      blockers,
      target: {
        ...stateView(context.detail),
        rolloutStage: 'disabled',
        rolloutStageLabel: stageLabel('disabled'),
        emergencyDisabled: true,
      },
      fallbackImpact: {
        label: context.detail.fallback.registered
          ? 'Registered fallback remains policy-controlled'
          : 'No registered capability-local fallback',
        detail:
          'Emergency disablement is exact-version and tenant-scoped. It does not grant provider access or change tenant connection consent.',
      },
      rollback: {
        available: current?.from_stage !== null && current?.from_stage !== undefined,
        label: 'Restore the prior exact rollout stage',
        detail:
          current?.from_stage === null || current?.from_stage === undefined
            ? 'This initial-state disable has no prior rollout stage to restore.'
            : `Emergency restore targets ${stageLabel(current.from_stage)} and revalidates its exact-canonical runtimevidence.`,
      },
    })
  }

  async previewEmergencyRestore(input: {
    tenantId: string
    actorUserId: string
    capabilityId: string
    capabilityVersion: string
  }): Promise<ReviewCenterGovernancePreview> {
    const normalized = previewInput(input)
    const context = await this.loadCapability(
      normalized.tenantId,
      normalized.capabilityId,
      normalized.capabilityVersion
    )
    const current = await this.dependencies.rollout.getCurrentAppliedDecision(
      normalized.tenantId,
      normalized.capabilityId,
      normalized.capabilityVersion
    )
    const targetStage = current?.from_stage ?? 'disabled'
    const command: ReviewCenterGovernanceCommand = {
      owner: 'rollout',
      kind: 'emergency_restore',
      capabilityId: normalized.capabilityId,
      capabilityVersion: normalized.capabilityVersion,
      toStage: targetStage,
      emergencyDisabled: false,
      scorecardId: PRODUCTION_STAGES.has(targetStage)
        ? stringOrNull(context.rawScorecard?.id)
        : null,
      expectedDecisionId: current?.id ?? null,
    }
    const blockers: string[] = []
    if (!current?.emergency_disabled) {
      blockers.push('The current exact-version rollout decision is not an emergency disablement.')
    }
    if (!current?.from_stage) {
      blockers.push(
        'The emergency decision does not contain a prior governed rollout stage to restore.'
      )
    }
    if (blockers.length === 0) {
      blockers.push(
        ...(await this.previewRolloutDecision(normalized, command, normalized.actorUserId))
      )
    }

    return this.createPreview({
      normalized,
      context,
      command,
      blockers,
      target: {
        ...stateView(context.detail),
        rolloutStage: targetStage,
        rolloutStageLabel: stageLabel(targetStage),
        emergencyDisabled: false,
      },
      fallbackImpact: {
        label: 'Normal exact-version fallback policy resumes',
        detail:
          'Restore removes the emergency disable decision only through a new authoritative decision; tenant provider consent remains unchanged.',
      },
      rollback: {
        available: true,
        label: 'Emergency-disable again',
        detail:
          'A new exact-canonical runtimemergency-disable preview can immediately stop this capability again.',
      },
    })
  }

  async previewFallbackRetirement(input: {
    tenantId: string
    actorUserId: string
    capabilityId: string
    capabilityVersion: string
  }): Promise<ReviewCenterGovernancePreview> {
    return this.previewFallbackDecision({ ...input, action: 'retire' })
  }

  async previewFallbackRestore(input: {
    tenantId: string
    actorUserId: string
    capabilityId: string
    capabilityVersion: string
  }): Promise<ReviewCenterGovernancePreview> {
    return this.previewFallbackDecision({ ...input, action: 'restore' })
  }

  async confirm(input: {
    tenantId: string
    actorUserId: string
    previewId: string
    previewHash: string
    reason: string
  }): Promise<ReviewCenterGovernanceConfirmation> {
    const tenantId = required(input.tenantId, 'tenantId')
    const actorUserId = required(input.actorUserId, 'actorUserId')
    const previewId = required(input.previewId, 'previewId')
    const previewHash = required(input.previewHash, 'previewHash')
    const reason = required(input.reason, 'reason')
    if (reason.length > 2_000) throw invalid('Governance reason cannot exceed 2,000 characters.')
    const stored = this.dependencies.previews.resolve({
      tenantId,
      actorUserId,
      previewId,
      previewHash,
    })
    const command = stored.command
    if (command.owner === 'rollout') {
      const current = await this.dependencies.rollout.getCurrentAppliedDecision(
        tenantId,
        command.capabilityId,
        command.capabilityVersion
      )
      if (command.kind === 'stage_change' && current?.emergency_disabled) {
        throw new ReviewCenterGovernanceError(
          'GOVERNANCE_PREVIEW_BLOCKED',
          'Ordinary rollout stage changes cannot clear emergency disablement; request a dedicated emergency restore preview.',
          409,
          {
            capabilityId: command.capabilityId,
            capabilityVersion: command.capabilityVersion,
            currentDecisionId: current.id,
          }
        )
      }
      const result = await this.dependencies.rollout.requestDecision({
        tenantId,
        capabilityId: command.capabilityId,
        capabilityVersion: command.capabilityVersion,
        idempotencyKey: `review-center-governance:${previewId}`,
        toStage: command.toStage,
        reason,
        decidedBy: actorUserId,
        scorecardId: command.scorecardId,
        emergencyDisabled: command.emergencyDisabled,
        expectedDecisionId: command.expectedDecisionId,
      })
      return {
        previewId,
        kind: command.kind,
        applied: result.decision.decision === 'applied',
        audit: {
          owner: 'ToolBrokerRolloutService',
          decisionId: result.decision.id,
          decisionHash: result.decision.decision_hash,
          createdAt: result.decision.created_at,
        },
        effective: { ...result.effective },
      }
    }

    const result = await this.dependencies.retirement.requestDecision({
      tenantId,
      capabilityId: command.capabilityId,
      capabilityVersion: command.capabilityVersion,
      fallbackCapabilityId: command.fallbackCapabilityId,
      fallbackCapabilityVersion: command.fallbackCapabilityVersion,
      action: command.action,
      idempotencyKey: `review-center-governance:${previewId}`,
      expectedDecisionId: command.expectedDecisionId,
      rolloutDecisionId: command.rolloutDecisionId,
      scorecardId: command.scorecardId,
      evidenceArtifactIds: command.evidenceArtifactIds,
      reason,
      decidedBy: actorUserId,
    })
    return {
      previewId,
      kind: command.kind,
      applied: true,
      audit: {
        owner: 'ToolBrokerFallbackRetirementService',
        decisionId: result.decision.decision_id,
        decisionHash: result.decision.decision_hash,
        createdAt: result.decision.created_at,
      },
      effective: { ...result.effective },
    }
  }

  private async previewFallbackDecision(input: {
    tenantId: string
    actorUserId: string
    capabilityId: string
    capabilityVersion: string
    action: 'retire' | 'restore'
  }): Promise<ReviewCenterGovernancePreview> {
    const normalized = previewInput(input)
    const context = await this.loadCapability(
      normalized.tenantId,
      normalized.capabilityId,
      normalized.capabilityVersion
    )
    const fallback = getToolBrokerCapabilityFallback(
      normalized.capabilityId,
      normalized.capabilityVersion
    )
    const [currentDecision, rollout] = await Promise.all([
      this.dependencies.retirement.findLatestDecision(
        normalized.tenantId,
        normalized.capabilityId,
        normalized.capabilityVersion
      ),
      this.dependencies.retirement.findLatestAppliedRollout(
        normalized.tenantId,
        normalized.capabilityId,
        normalized.capabilityVersion
      ),
    ])
    const scorecard = rollout?.scorecard_id
      ? await this.dependencies.retirement.findScorecard(normalized.tenantId, rollout.scorecard_id)
      : null
    const artifactRows = scorecard
      ? (
          (await this.dependencies.evaluations.listEvaluationArtifacts({
            tenantId: normalized.tenantId,
            capabilityId: normalized.capabilityId,
            capabilityVersion: normalized.capabilityVersion,
            scorecardId: scorecard.id,
            limit: SOURCE_READ_LIMIT,
          })) as unknown[]
        ).map(asRecord)
      : []
    const evidence = evidenceSummary(scorecard ? asRecord(scorecard) : null, artifactRows, true)
    const evidenceArtifactIds = selectRetirementArtifactIds(artifactRows)
    const kind = input.action === 'retire' ? 'fallback_retirement' : 'fallback_restore'
    const command: ReviewCenterGovernanceCommand = {
      owner: 'fallback_retirement',
      kind,
      capabilityId: normalized.capabilityId,
      capabilityVersion: normalized.capabilityVersion,
      fallbackCapabilityId: fallback?.fallback_capability_id ?? 'unregistered',
      fallbackCapabilityVersion: fallback?.fallback_capability_version ?? 'unregistered',
      action: input.action,
      expectedDecisionId: currentDecision?.id ?? null,
      rolloutDecisionId: input.action === 'retire' ? (rollout?.id ?? null) : null,
      scorecardId: input.action === 'retire' ? (scorecard?.id ?? null) : null,
      evidenceArtifactIds: input.action === 'retire' ? evidenceArtifactIds : null,
    }
    const blockers: string[] = []
    if (!fallback) blockers.push('No exact capability-local fallback is registered for retirement.')
    if (input.action === 'retire') {
      if (currentDecision?.action === 'retire') {
        blockers.push('The exact capability fallback is already logically retired.')
      }
      if (!rollout) blockers.push('No current applied rollout decision is available.')
      if (!scorecard)
        blockers.push('The current rollout is not bound to an exact-version scorecard.')
      blockers.push(...evidence.missingEvidence)
      blockers.push(...evidence.criticalFailures)
      if (!evidenceArtifactIds) {
        blockers.push('All four exact M15 retirement evidence artifacts are required.')
      }
    } else if (currentDecision?.action !== 'retire') {
      blockers.push('The exact capability fallback is not currently logically retired.')
    }
    if (blockers.length === 0) {
      try {
        await this.dependencies.retirement.previewDecision({
          tenantId: normalized.tenantId,
          capabilityId: command.capabilityId,
          capabilityVersion: command.capabilityVersion,
          fallbackCapabilityId: command.fallbackCapabilityId,
          fallbackCapabilityVersion: command.fallbackCapabilityVersion,
          action: command.action,
          idempotencyKey: `governance-preview:${randomUUID()}`,
          expectedDecisionId: command.expectedDecisionId,
          rolloutDecisionId: command.rolloutDecisionId,
          scorecardId: command.scorecardId,
          evidenceArtifactIds: command.evidenceArtifactIds,
          reason: PREVIEW_REASON,
          decidedBy: normalized.actorUserId,
        })
      } catch (error) {
        blockers.push(safeBlocker(error, 'Authoritative fallback-retirement validation failed.'))
      }
    }

    const fallbackLifecycle =
      input.action === 'retire' ? 'logically_retired' : fallback ? 'active' : 'not_registered'
    return this.createPreview({
      normalized,
      context: { ...context, detail: { ...context.detail, evidence } },
      command,
      blockers: unique(blockers),
      target: { ...stateView(context.detail), fallbackLifecycle },
      fallbackImpact: {
        label:
          input.action === 'retire'
            ? 'Legacy fallback becomes logically retired'
            : 'Legacy fallback returns to active policy use',
        detail:
          input.action === 'retire'
            ? 'Normal runtime readers stop using only this exact fallback version. Physical cleanup remains out of scope, and emergency/admin restore modes remain registered.'
            : 'The append-only restore reactivates only the registered exact fallback version without changing tenant provider consent.',
      },
      rollback: {
        available: true,
        label:
          input.action === 'retire'
            ? 'Append an explicit fallback restore'
            : 'Retire again only after current evidence revalidation',
        detail:
          input.action === 'retire'
            ? 'Rollback is a new audited restore decision; retirement history remains immutable.'
            : 'A later retirement requires a new preview and the then-current M15 evidence and CAS revision.',
      },
    })
  }

  private async previewRolloutDecision(
    normalized: ReturnType<typeof previewInput>,
    command: Extract<ReviewCenterGovernanceCommand, { owner: 'rollout' }>,
    actorUserId: string
  ): Promise<string[]> {
    try {
      const result = await this.dependencies.rollout.previewDecision({
        tenantId: normalized.tenantId,
        capabilityId: command.capabilityId,
        capabilityVersion: command.capabilityVersion,
        idempotencyKey: `governance-preview:${randomUUID()}`,
        toStage: command.toStage,
        reason: PREVIEW_REASON,
        decidedBy: actorUserId,
        scorecardId: command.scorecardId,
        emergencyDisabled: command.emergencyDisabled,
        expectedDecisionId: command.expectedDecisionId,
      })
      if (result.decision.decision === 'applied') return []
      const evidence = asRecord(result.decision.evidence)
      return [
        stringOrNull(evidence.rejection_reason) ??
          result.decision.reason ??
          'The authoritative rollout service rejected this preview.',
      ]
    } catch (error) {
      return [safeBlocker(error, 'Authoritative rollout validation failed.')]
    }
  }

  private createPreview(input: {
    normalized: ReturnType<typeof previewInput>
    context: CapabilityContext
    command: ReviewCenterGovernanceCommand
    blockers: string[]
    target: ReviewCenterGovernanceStateView
    fallbackImpact: ReviewCenterGovernancePreview['fallbackImpact']
    rollback: ReviewCenterGovernancePreview['rollback']
  }): ReviewCenterGovernancePreview {
    const blockers = unique(input.blockers)
    const owner =
      input.command.owner === 'rollout'
        ? 'ToolBrokerRolloutService'
        : 'ToolBrokerFallbackRetirementService'
    return this.dependencies.previews.create({
      tenantId: input.normalized.tenantId,
      actorUserId: input.normalized.actorUserId,
      command: input.command,
      body: {
        kind: input.command.kind,
        provider: input.context.detail.provider,
        capability: input.context.detail.capability,
        currentState: stateView(input.context.detail),
        targetState: input.target,
        evidence: input.context.detail.evidence,
        affectedScope: {
          tenantId: input.normalized.tenantId,
          label: 'This tenant and exact capability version only',
          tenantCount: 1,
          exactCapabilityVersionOnly: true,
          tenantConnectionConsentChanges: false,
        },
        fallbackImpact: input.fallbackImpact,
        rollback: input.rollback,
        reasonRequirement: {
          required: true,
          maximumLength: 2_000,
          label: 'A human operator reason is required and becomes part of the immutable audit.',
        },
        revision: {
          casRequired: true,
          rolloutDecisionId:
            input.command.owner === 'rollout'
              ? input.command.expectedDecisionId
              : input.command.rolloutDecisionId,
          fallbackDecisionId:
            input.command.owner === 'fallback_retirement' ? input.command.expectedDecisionId : null,
          label: 'Confirmation reuses these exact decision revisions for compare-and-swap.',
        },
        confirmation: {
          available: blockers.length === 0,
          label: blockers.length === 0 ? 'Available for confirmation' : 'Blocked',
          blockers,
          authoritativeOwner: owner,
        },
      },
    })
  }

  private async loadCapability(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string
  ): Promise<CapabilityContext> {
    const loaded = await this.loadCatalog(tenantId)
    const context = loaded.contexts.find(
      (candidate) =>
        candidate.detail.capability.id === capabilityId &&
        candidate.detail.capability.version === capabilityVersion
    )
    if (!context) {
      throw new ReviewCenterGovernanceError(
        'GOVERNANCE_CAPABILITY_NOT_FOUND',
        'The exact capability version is not present in the persisted Capability Graph head.',
        404,
        { capabilityId, capabilityVersion }
      )
    }
    const scorecards = (await this.dependencies.evaluations.listCapabilityScorecards({
      tenantId,
      capabilityId,
      capabilityVersion,
      limit: SOURCE_READ_LIMIT,
    })) as unknown[]
    const scorecard = scorecards.length > 0 ? asRecord(scorecards[0]) : null
    const scorecardId = stringOrNull(scorecard?.id)
    const artifacts = scorecardId
      ? (
          (await this.dependencies.evaluations.listEvaluationArtifacts({
            tenantId,
            capabilityId,
            capabilityVersion,
            scorecardId,
            limit: SOURCE_READ_LIMIT,
          })) as unknown[]
        ).map(asRecord)
      : []
    return {
      rawScorecard: scorecard,
      rawArtifacts: artifacts,
      detail: {
        ...context.detail,
        evidence: evidenceSummary(scorecard, artifacts, false),
      },
    }
  }

  private async loadCatalog(tenantId: string): Promise<{
    catalog: ReviewCenterGovernanceCatalog
    contexts: CapabilityContext[]
  }> {
    const [snapshot, rawScorecards, rawArtifacts] = await Promise.all([
      this.dependencies.capabilities.getPersistedHeadSnapshot(tenantId),
      this.dependencies.evaluations.listCapabilityScorecards({
        tenantId,
        limit: SOURCE_READ_LIMIT,
      }),
      this.dependencies.evaluations.listEvaluationArtifacts({
        tenantId,
        limit: SOURCE_READ_LIMIT,
      }),
    ])
    if (!snapshot) {
      throw new ReviewCenterGovernanceError(
        'GOVERNANCE_CATALOG_UNAVAILABLE',
        'No persisted Capability Graph head is available. Governance reads fail closed and do not create one.',
        409
      )
    }

    const descriptors = capabilityDescriptors(snapshot as any)
    const refs = descriptors.map((descriptor) => ({
      capabilityId: descriptor.id,
      capabilityVersion: descriptor.version,
    }))
    const fallbackRefs = refs.filter((ref) =>
      getToolBrokerCapabilityFallback(ref.capabilityId, ref.capabilityVersion)
    )
    const [rollouts, retirementStates] = await Promise.all([
      this.dependencies.rollout.getEffectiveRollouts(tenantId, refs),
      this.dependencies.retirement.getEffectiveStates(tenantId, fallbackRefs),
    ])
    const rolloutByKey = new Map(
      rollouts.map((rollout) => [
        capabilityKey(rollout.capability_id, rollout.capability_version),
        rollout,
      ])
    )
    const retirementByKey = new Map(
      retirementStates.map((state) => [
        capabilityKey(state.capability_id, state.capability_version),
        state,
      ])
    )
    const scorecards = (rawScorecards as unknown[]).map(asRecord)
    const artifacts = (rawArtifacts as unknown[]).map(asRecord)
    const latestScorecardByKey = new Map<string, Record<string, unknown>>()
    for (const scorecard of scorecards) {
      const id = stringOrNull(scorecard.capability_id)
      const version = stringOrNull(scorecard.capability_version)
      if (!id || !version) continue
      const key = capabilityKey(id, version)
      if (!latestScorecardByKey.has(key)) latestScorecardByKey.set(key, scorecard)
    }

    const contexts = descriptors.map((descriptor): CapabilityContext => {
      const key = capabilityKey(descriptor.id, descriptor.version)
      const rollout = rolloutByKey.get(key) ?? defaultRollout(descriptor.id, descriptor.version)
      const scorecard = latestScorecardByKey.get(key) ?? null
      const scorecardId = stringOrNull(scorecard?.id)
      const capabilityArtifacts = artifacts.filter(
        (artifact) => scorecardId !== null && stringOrNull(artifact.scorecard_id) === scorecardId
      )
      const fallback = getToolBrokerCapabilityFallback(descriptor.id, descriptor.version)
      const retirement = retirementByKey.get(key)
      const owner = getToolBrokerCapabilityOwner(descriptor.id, descriptor.version)
      const evidence = evidenceSummary(scorecard, capabilityArtifacts, false)
      const providerLabel = humanizeProvider(descriptor.provider)
      const capabilityLabel = descriptor.name ?? humanize(descriptor.id)
      return {
        rawScorecard: scorecard,
        rawArtifacts: capabilityArtifacts,
        detail: {
          provider: { id: descriptor.provider, label: providerLabel },
          capability: {
            id: descriptor.id,
            label: capabilityLabel,
            version: descriptor.version,
            exactVersionLabel: `${capabilityLabel}, version ${descriptor.version}`,
            purpose: descriptor.purpose,
          },
          ownership: owner
            ? {
                governance: owner.governance,
                authorization: owner.authorization,
                exposure: owner.exposure,
              }
            : null,
          rollout: {
            stage: rollout.stage,
            stageLabel: stageLabel(rollout.stage),
            executionAllowed: rollout.execution_allowed,
            emergencyDisabled: rollout.emergency_disabled,
            decisionId: rollout.decision_id,
            reason: rollout.reason,
          },
          evidence,
          fallback: {
            registered: fallback !== null,
            capabilityId: fallback?.fallback_capability_id ?? null,
            capabilityLabel: fallback
              ? `${humanize(fallback.fallback_capability_id)}, version ${fallback.fallback_capability_version}`
              : null,
            capabilityVersion: fallback?.fallback_capability_version ?? null,
            lifecycle: fallback ? (retirement?.lifecycle ?? 'active') : 'not_registered',
            decisionId: retirement?.decision_id ?? null,
            minimumZeroReaderWindowMs: fallback?.minimum_zero_reader_window_ms ?? null,
          },
          tenantConnectionConsent: {
            separateFromRollout: true,
            label:
              'Tenant provider connection and read consent remain separate from platform rollout governance.',
          },
        },
      }
    })
    contexts.sort((left, right) =>
      `${left.detail.provider.label}\u0000${left.detail.capability.exactVersionLabel}`.localeCompare(
        `${right.detail.provider.label}\u0000${right.detail.capability.exactVersionLabel}`
      )
    )
    const limitations: string[] = []
    if (scorecards.length === SOURCE_READ_LIMIT || artifacts.length === SOURCE_READ_LIMIT) {
      limitations.push(
        'Evidence presentation uses the latest bounded evaluation records; authoritative confirmation re-reads exact referenced evidence.'
      )
    }
    return {
      catalog: {
        schema: REVIEW_CENTER_GOVERNANCE_CATALOG_SCHEMA,
        generatedAt: this.dependencies.now().toISOString(),
        capabilityGraph: {
          snapshotId: snapshot.reference.id,
          graphHash: snapshot.reference.graph_hash,
          generatedAt: snapshot.reference.generated_at,
        },
        capabilities: contexts.map((context) => context.detail),
        limitations,
      },
      contexts,
    }
  }
}

function previewInput(input: {
  tenantId: string
  actorUserId: string
  capabilityId: string
  capabilityVersion: string
}) {
  return {
    tenantId: required(input.tenantId, 'tenantId'),
    actorUserId: required(input.actorUserId, 'actorUserId'),
    capabilityId: required(input.capabilityId, 'capabilityId'),
    capabilityVersion: required(input.capabilityVersion, 'capabilityVersion'),
  }
}

function required(value: string, field: string): string {
  const normalized = value.trim()
  if (!normalized) throw invalid(`${field} is required.`)
  return normalized
}

function invalid(message: string): ReviewCenterGovernanceError {
  return new ReviewCenterGovernanceError('INVALID_GOVERNANCE_REQUEST', message, 400)
}

function safeBlocker(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback
}

function capabilityDescriptors(snapshot: {
  snapshot: Record<string, unknown>
  manifest: Record<string, unknown>
  input_versions: Record<string, unknown>
}): RawCapabilityDescriptor[] {
  const runtimeSnapshot = asRecord(snapshot.snapshot)
  const runtimeCards = asArray(runtimeSnapshot.capabilities)
    .map((entry) => asRecord(asRecord(entry).card))
    .filter((card) => stringOrNull(card.id) && stringOrNull(card.version))
  const runtimeByKey = new Map(
    runtimeCards.map((card) => [capabilityKey(String(card.id), String(card.version)), card])
  )
  const internalCapabilities = [
    runtimeSnapshot.email_intelligence,
    runtimeSnapshot.email_retrieval,
    runtimeSnapshot.opportunity_research,
    runtimeSnapshot.source_chain,
    runtimeSnapshot.evidence_dossier_create,
    runtimeSnapshot.source_summary_create,
    runtimeSnapshot.memory_firewall,
    runtimeSnapshot.atomic_context_read,
  ].map(asRecord)
  const internalByKey = new Map(
    internalCapabilities
      .filter((capability) => stringOrNull(capability.id) && stringOrNull(capability.version))
      .map((capability) => [
        capabilityKey(String(capability.id), String(capability.version)),
        capability,
      ])
  )
  const manifestCards = asArray(asRecord(snapshot.manifest).internal_capability_cards).map(asRecord)
  const manifestByKey = new Map(
    manifestCards
      .filter((card) => stringOrNull(card.id) && stringOrNull(card.version))
      .map((card) => [capabilityKey(String(card.id), String(card.version)), card])
  )
  const versionCards = asArray(asRecord(snapshot.input_versions).capability_cards).map(asRecord)
  const sources = versionCards.length > 0 ? versionCards : [...runtimeCards, ...manifestCards]
  const descriptors = new Map<string, RawCapabilityDescriptor>()
  for (const source of sources) {
    const id = stringOrNull(source.id)
    const version = stringOrNull(source.version)
    if (!id || !version) continue
    const key = capabilityKey(id, version)
    const runtime = runtimeByKey.get(key)
    const internal = internalByKey.get(key)
    const manifest = manifestByKey.get(key)
    descriptors.set(key, {
      id,
      version,
      name: stringOrNull(runtime?.name),
      provider:
        stringOrNull(runtime?.provider) ?? stringOrNull(manifest?.provider) ?? inferredProvider(id),
      purpose: stringOrNull(runtime?.purpose) ?? stringOrNull(internal?.purpose),
    })
  }
  return [...descriptors.values()]
}

function evidenceSummary(
  scorecard: Record<string, unknown> | null,
  artifacts: Record<string, unknown>[],
  includeRetirement: boolean
): ReviewCenterGovernanceEvidenceSummary {
  const artifactKinds = includeRetirement
    ? [
        FALLBACK_RETIREMENT_ARTIFACT_KINDS.representativeSuite,
        FALLBACK_RETIREMENT_ARTIFACT_KINDS.scorecardReproduction,
        FALLBACK_RETIREMENT_ARTIFACT_KINDS.zeroReader,
        FALLBACK_RETIREMENT_ARTIFACT_KINDS.restoreRehearsal,
      ]
    : [
        FALLBACK_RETIREMENT_ARTIFACT_KINDS.representativeSuite,
        FALLBACK_RETIREMENT_ARTIFACT_KINDS.scorecardReproduction,
      ]
  const evidenceArtifacts = artifactKinds.map((kind): ReviewCenterGovernanceEvidenceArtifact => {
    const artifact = artifacts.find((candidate) => stringOrNull(candidate.artifact_kind) === kind)
    return {
      kind,
      label: artifactLabel(kind),
      present: Boolean(artifact),
      artifactId: stringOrNull(artifact?.id),
      artifactHash: stringOrNull(artifact?.artifact_hash),
    }
  })
  const gates = parseArray(scorecard?.gates_json).map((raw) => {
    const gate = asRecord(raw)
    const key = stringOrNull(gate.gate_key) ?? 'unknown_gate'
    return {
      key,
      label: stringOrNull(gate.detail) ?? humanize(key),
      passed: gate.passed === true,
      critical: gate.critical === true,
      detail: stringOrNull(gate.detail),
    }
  })
  const criticalFailures = gates
    .filter((gate) => gate.critical && !gate.passed)
    .map((gate) => gate.label)
  const criticalRegressionCount = nonnegativeInteger(scorecard?.critical_regression_count)
  if (criticalRegressionCount > 0) {
    criticalFailures.push(
      `${criticalRegressionCount} critical regression${criticalRegressionCount === 1 ? '' : 's'} recorded.`
    )
  }
  const missingEvidence = evidenceArtifacts
    .filter((artifact) => !artifact.present)
    .map((artifact) => `${artifact.label} is missing.`)
  if (!scorecard) missingEvidence.unshift('No exact-version quality scorecard is available.')
  return {
    scorecard: scorecard
      ? {
          id: stringOrNull(scorecard.id) ?? 'unavailable',
          status: scorecardStatus(scorecard.status),
          sampleSize: nonnegativeInteger(scorecard.sample_size),
          criticalRegressionCount,
          createdAt: isoDate(scorecard.created_at),
        }
      : null,
    gates,
    artifacts: evidenceArtifacts,
    criticalFailures: unique(criticalFailures),
    missingEvidence: unique(missingEvidence),
  }
}

function selectRetirementArtifactIds(
  artifacts: Record<string, unknown>[]
): FallbackRetirementArtifactIds | null {
  const idFor = (kind: string) =>
    stringOrNull(artifacts.find((artifact) => artifact.artifact_kind === kind)?.id)
  const representativeSuite = idFor(FALLBACK_RETIREMENT_ARTIFACT_KINDS.representativeSuite)
  const scorecardReproduction = idFor(FALLBACK_RETIREMENT_ARTIFACT_KINDS.scorecardReproduction)
  const zeroReader = idFor(FALLBACK_RETIREMENT_ARTIFACT_KINDS.zeroReader)
  const restoreRehearsal = idFor(FALLBACK_RETIREMENT_ARTIFACT_KINDS.restoreRehearsal)
  if (!representativeSuite || !scorecardReproduction || !zeroReader || !restoreRehearsal) {
    return null
  }
  return { representativeSuite, scorecardReproduction, zeroReader, restoreRehearsal }
}

function stateView(
  detail: ReviewCenterGovernanceCapabilityDetail
): ReviewCenterGovernanceStateView {
  return {
    rolloutStage: detail.rollout.stage,
    rolloutStageLabel: detail.rollout.stageLabel,
    emergencyDisabled: detail.rollout.emergencyDisabled,
    fallbackLifecycle: detail.fallback.lifecycle,
  }
}

function rolloutFallbackImpact(
  target: ToolBrokerRolloutStage,
  detail: ReviewCenterGovernanceCapabilityDetail
): ReviewCenterGovernancePreview['fallbackImpact'] {
  if (!detail.fallback.registered) {
    return {
      label: 'No registered capability-local fallback',
      detail:
        'The rollout change affects routing for the exact capability version only; tenant connection consent remains separate.',
    }
  }
  if (target === 'default') {
    return {
      label: 'Semantic capability becomes the default path',
      detail:
        'The registered fallback remains active until a separate evidence-gated retirement decision succeeds.',
    }
  }
  if (target === 'disabled') {
    return {
      label: 'Capability and normal fallback use are disabled',
      detail:
        'Emergency/admin fallback restore modes remain separately registered; no provider permission is granted.',
    }
  }
  return {
    label: 'Registered fallback policy remains active',
    detail:
      'Routing preference may change for this tenant, but fallback retirement and tenant provider consent do not change.',
  }
}

function defaultRollout(
  capabilityId: string,
  capabilityVersion: string
): ToolBrokerEffectiveRollout {
  return {
    capability_id: capabilityId,
    capability_version: capabilityVersion,
    managed: false,
    stage: null,
    execution_allowed: false,
    emergency_disabled: false,
    decision_id: null,
    reason: 'No effective rollout state was returned for this Capability Graph entry.',
  }
}

function stageLabel(stage: ToolBrokerRolloutStage | null): string {
  if (stage === null) return 'Not configured'
  if (stage === 'shadow') return 'Evaluation only'
  return humanize(stage)
}

function humanizeProvider(value: string): string {
  const known: Record<string, string> = {
    sara: 'SARA',
    moco: 'MOCO',
    uconnector: 'Universal Connector',
  }
  return known[value.toLowerCase()] ?? humanize(value)
}

function inferredProvider(capabilityId: string): string {
  if (
    capabilityId.startsWith('sara.') ||
    capabilityId.startsWith('toolbroker.') ||
    capabilityId.startsWith('memory.') ||
    capabilityId.startsWith('case.') ||
    capabilityId.startsWith('opportunity.') ||
    capabilityId.startsWith('atomic-')
  ) {
    return 'sara'
  }
  return capabilityId.split('.')[0] || 'sara'
}

function humanize(value: string): string {
  const words = value
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : 'Unnamed'
}

function artifactLabel(kind: string): string {
  const labels: Record<string, string> = {
    representative_suite: 'Representative suite evidence',
    scorecard_reproduction: 'Scorecard reproduction evidence',
    fallback_zero_reader: 'Zero-reader observation evidence',
    fallback_restore_rehearsal: 'Fallback restore rehearsal evidence',
  }
  return labels[kind] ?? humanize(kind)
}

function scorecardStatus(value: unknown): 'passed' | 'failed' | 'incomplete' {
  return value === 'passed' || value === 'failed' ? value : 'incomplete'
}

function capabilityKey(id: string, version: string): string {
  return `${id}\u001f${version}`
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (typeof value !== 'string') return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function parseArray(value: unknown): unknown[] {
  return asArray(value)
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function nonnegativeInteger(value: unknown): number {
  const number = Number(value)
  return Number.isInteger(number) && number >= 0 ? number : 0
}

function isoDate(value: unknown): string | null {
  if (!(typeof value === 'string' || value instanceof Date)) return null
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

export const reviewCenterGovernanceService = new HumanReviewGovernanceService()
