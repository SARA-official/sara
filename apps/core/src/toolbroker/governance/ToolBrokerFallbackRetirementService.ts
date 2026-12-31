import { z } from 'zod'

import { getToolBrokerCapabilityFallback } from './CapabilityFallbackRegistry'
import type {
  ToolBrokerFallbackRetirementDecisionResult,
  ToolBrokerFallbackRetirementEffectiveState,
  RequestFallbackRetirementDecisionInput,
} from './ToolBrokerFallbackRetirementContracts'
import {
  validateFallbackRetirementEvidence,
  type FallbackRetirementArtifactIds,
} from './FallbackRetirementEvidence'
import {
  fallbackRetirementDecisionRecord,
  fallbackRetirementEffectiveState,
  fallbackRetirementEvidenceRequestHash,
  hashFallbackRetirementRequest,
  hashFallbackRetirementValue,
} from './FallbackRetirementDecision'
import type {
  ToolBrokerFallbackRetirementDecisionRow,
  ToolBrokerFallbackRetirementStore,
  ToolBrokerFallbackScorecardRow,
} from './ToolBrokerFallbackRetirementStore'
import { ToolBrokerError } from '../errors/ToolBrokerError'

const gateSchema = z
  .object({
    gate_key: z.string().trim().min(1),
    comparator: z.enum(['eq', 'gte', 'lte']),
    threshold: z.union([z.number(), z.boolean()]),
    critical: z.boolean(),
    passed: z.boolean(),
  })
  .passthrough()

function normalized(value: string, field: string, maximum: number): string {
  const result = value.trim()
  if (!result || result.length > maximum) {
    throw invalid(`${field} must contain between 1 and ${maximum} characters.`)
  }
  return result
}

function invalid(message: string, safeDetails?: Record<string, unknown>): ToolBrokerError {
  return new ToolBrokerError({
    code: 'INVALID_ARGUMENT',
    message,
    retryable: false,
    safe_details: safeDetails,
  })
}

function assertPassingScorecard(
  scorecard: ToolBrokerFallbackScorecardRow | null,
  input: RequestFallbackRetirementDecisionInput
): ToolBrokerFallbackScorecardRow {
  if (
    !scorecard ||
    scorecard.id !== input.scorecardId ||
    scorecard.capability_id !== input.capabilityId ||
    scorecard.capability_version !== input.capabilityVersion ||
    scorecard.status !== 'passed' ||
    Number(scorecard.sample_size) <= 0 ||
    Number(scorecard.critical_regression_count) !== 0
  ) {
    throw invalid('Fallback retirement requires an exact-version passing qualified scorecard.')
  }
  const gates = z.array(gateSchema).min(1).safeParse(scorecard.gates_json)
  if (!gates.success || gates.data.some((gate) => !gate.passed)) {
    throw invalid('Fallback retirement scorecard gates are missing or not all passing.')
  }
  return scorecard
}

function artifactIds(input: FallbackRetirementArtifactIds): readonly string[] {
  return [
    input.representativeSuite,
    input.scorecardReproduction,
    input.zeroReader,
    input.restoreRehearsal,
  ]
}

export class ToolBrokerFallbackRetirementService {
  constructor(private readonly store: ToolBrokerFallbackRetirementStore) {}

  async getEffectiveStates(
    tenantId: string,
    capabilities: readonly { capabilityId: string; capabilityVersion: string }[]
  ): Promise<ToolBrokerFallbackRetirementEffectiveState[]> {
    const rows = await Promise.all(
      capabilities.map((capability) =>
        this.store.findLatestDecision(
          tenantId,
          capability.capabilityId,
          capability.capabilityVersion
        )
      )
    )
    return rows
      .filter((row): row is ToolBrokerFallbackRetirementDecisionRow => row !== null)
      .map(fallbackRetirementEffectiveState)
  }

  async requestDecision(
    input: RequestFallbackRetirementDecisionInput
  ): Promise<ToolBrokerFallbackRetirementDecisionResult> {
    const normalizedInput = this.normalizeInput(input)
    return this.store.withCapabilityLock(
      normalizedInput.tenantId,
      normalizedInput.capabilityId,
      normalizedInput.capabilityVersion,
      (store) => this.requestDecisionLocked(normalizedInput, store)
    )
  }

  private normalizeInput(
    input: RequestFallbackRetirementDecisionInput
  ): RequestFallbackRetirementDecisionInput {
    const normalizedInput = {
      ...input,
      tenantId: normalized(input.tenantId, 'tenantId', 100),
      capabilityId: normalized(input.capabilityId, 'capabilityId', 200),
      capabilityVersion: normalized(input.capabilityVersion, 'capabilityVersion', 100),
      fallbackCapabilityId: normalized(input.fallbackCapabilityId, 'fallbackCapabilityId', 200),
      fallbackCapabilityVersion: normalized(
        input.fallbackCapabilityVersion,
        'fallbackCapabilityVersion',
        100
      ),
      idempotencyKey: normalized(input.idempotencyKey, 'idempotencyKey', 200),
      reason: normalized(input.reason, 'reason', 2_000),
      decidedBy: normalized(input.decidedBy, 'decidedBy', 100),
    }
    const fallback = getToolBrokerCapabilityFallback(
      normalizedInput.capabilityId,
      normalizedInput.capabilityVersion
    )
    if (
      !fallback ||
      fallback.fallback_capability_id !== normalizedInput.fallbackCapabilityId ||
      fallback.fallback_capability_version !== normalizedInput.fallbackCapabilityVersion
    ) {
      throw invalid('The requested exact capability fallback is not registered.')
    }
    return normalizedInput
  }

  private async requestDecisionLocked(
    input: RequestFallbackRetirementDecisionInput,
    store: ToolBrokerFallbackRetirementStore
  ): Promise<ToolBrokerFallbackRetirementDecisionResult> {
    const inputHash = hashFallbackRetirementRequest(input)
    const existing = await store.findDecisionByIdempotencyKey(input.tenantId, input.idempotencyKey)
    if (existing) {
      if (fallbackRetirementEvidenceRequestHash(existing.evidence_json) !== inputHash) {
        throw invalid('The fallback retirement idempotency key is bound to another request.')
      }
      return {
        decision: fallbackRetirementDecisionRecord(existing),
        effective: fallbackRetirementEffectiveState(existing),
      }
    }
    const current = await store.findLatestDecision(
      input.tenantId,
      input.capabilityId,
      input.capabilityVersion
    )
    if (input.expectedDecisionId !== (current?.id ?? null)) {
      throw new ToolBrokerError({
        code: 'ROLLOUT_STATE_CONFLICT',
        message: 'Fallback retirement state changed after the operator captured it.',
        retryable: true,
        safe_details: {
          expected_decision_id: input.expectedDecisionId,
          current_decision_id: current?.id ?? null,
        },
      })
    }
    const evidence =
      input.action === 'retire'
        ? await this.buildRetirementEvidence(input, store, inputHash)
        : this.buildRestoreEvidence(input, inputHash)
    const insert = {
      tenantId: input.tenantId,
      capabilityId: input.capabilityId,
      capabilityVersion: input.capabilityVersion,
      fallbackCapabilityId: input.fallbackCapabilityId,
      fallbackCapabilityVersion: input.fallbackCapabilityVersion,
      idempotencyKey: input.idempotencyKey,
      action: input.action,
      priorDecisionId: current?.id ?? null,
      rolloutDecisionId: input.rolloutDecisionId,
      scorecardId: input.scorecardId,
      evidenceArtifactIds: input.evidenceArtifactIds,
      evidence,
      reason: input.reason,
      decidedBy: input.decidedBy,
    }
    const decisionHash = hashFallbackRetirementValue(Object.values(insert))
    const row = await store.insertDecision({ ...insert, decisionHash })
    if (row.decision_hash !== decisionHash)
      throw invalid('Stored retirement evidence hash changed.')
    return {
      decision: fallbackRetirementDecisionRecord(row),
      effective: fallbackRetirementEffectiveState(row),
    }
  }

  private async buildRetirementEvidence(
    input: RequestFallbackRetirementDecisionInput,
    store: ToolBrokerFallbackRetirementStore,
    inputHash: string
  ): Promise<Record<string, unknown>> {
    if (!input.rolloutDecisionId || !input.scorecardId || !input.evidenceArtifactIds) {
      throw invalid('Retirement requires rollout, scorecard, and all evidence artifact ids.')
    }
    const rollout = await store.findLatestAppliedRollout(
      input.tenantId,
      input.capabilityId,
      input.capabilityVersion
    )
    if (
      !rollout ||
      rollout.id !== input.rolloutDecisionId ||
      rollout.to_stage !== 'default' ||
      rollout.decision !== 'applied' ||
      rollout.emergency_disabled ||
      rollout.scorecard_id !== input.scorecardId
    ) {
      throw invalid('Retirement requires the exact current non-emergency default rollout decision.')
    }
    assertPassingScorecard(await store.findScorecard(input.tenantId, input.scorecardId), input)
    const validated = await (async () => {
      try {
        const fallback = getToolBrokerCapabilityFallback(
          input.capabilityId,
          input.capabilityVersion
        )
        if (!fallback) throw new Error('Capability fallback is not registered.')
        return validateFallbackRetirementEvidence({
          rows: await store.findArtifactsByIds(
            input.tenantId,
            artifactIds(input.evidenceArtifactIds)
          ),
          ids: input.evidenceArtifactIds,
          capabilityId: input.capabilityId,
          capabilityVersion: input.capabilityVersion,
          fallbackCapabilityId: input.fallbackCapabilityId,
          fallbackCapabilityVersion: input.fallbackCapabilityVersion,
          scorecardId: input.scorecardId,
          rolloutCreatedAt: rollout.created_at,
          minimumZeroReaderWindowMs: fallback.minimum_zero_reader_window_ms,
        })
      } catch (error) {
        if (error instanceof ToolBrokerError) throw error
        throw invalid('Fallback retirement evidence is missing, invalid, or version-mismatched.')
      }
    })()
    return {
      schema: 'sara.toolbroker.fallback-retirement-decision.v1',
      request_hash: inputHash,
      rollout_created_at: validated.rolloutCreatedAt,
      artifacts: validated.artifacts,
    }
  }

  private buildRestoreEvidence(
    input: RequestFallbackRetirementDecisionInput,
    inputHash: string
  ): Record<string, unknown> {
    if (input.rolloutDecisionId || input.scorecardId || input.evidenceArtifactIds) {
      throw invalid('Restore decisions must not reuse retirement qualification evidence.')
    }
    return {
      schema: 'sara.toolbroker.fallback-retirement-decision.v1',
      request_hash: inputHash,
      restore: 'explicit_operator_decision',
    }
  }
}
