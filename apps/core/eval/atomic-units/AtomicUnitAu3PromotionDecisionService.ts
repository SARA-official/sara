import { createHash } from 'node:crypto'

import type {
  ToolBrokerRolloutDecisionRecord,
  ToolBrokerRolloutService,
} from '../../src/toolbroker/rollout/ToolBrokerRolloutService'
import {
  ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_ID,
  ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_VERSION,
} from '../../src/services/atomic-units/AtomicUnitChatPilotService'
import {
  ATOMIC_UNIT_DAM_PILOT_CAPABILITY_ID,
  ATOMIC_UNIT_DAM_PILOT_CAPABILITY_VERSION,
} from '../../src/services/atomic-units/AtomicUnitDamPilotService'
import {
  ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_ID,
  ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_VERSION,
} from '../../src/services/atomic-units/AtomicUnitInitiativePilotService'
import { MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY } from '../../src/services/atomic-units/AtomicUnitMemoryFirewallPilotService'
import type { AtomicUnitPilotSourceFamily } from './AtomicUnitAu3Contracts'
import { atomicUnitAu3CellCapabilityRef } from '../../src/services/atomic-units/promotion/AtomicUnitAu3PolicyRegistry'

export const ATOMIC_UNIT_AU3_PILOT_CAPABILITIES: Readonly<
  Record<AtomicUnitPilotSourceFamily, { capabilityId: string; capabilityVersion: string }>
> = {
  initiative: {
    capabilityId: ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_ID,
    capabilityVersion: ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_VERSION,
  },
  dam_document: {
    capabilityId: ATOMIC_UNIT_DAM_PILOT_CAPABILITY_ID,
    capabilityVersion: ATOMIC_UNIT_DAM_PILOT_CAPABILITY_VERSION,
  },
  chat_explicit: {
    capabilityId: ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_ID,
    capabilityVersion: ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_VERSION,
  },
  memory_firewall: {
    capabilityId: MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
    capabilityVersion: '1.0.0',
  },
}

export interface AtomicUnitAu3CanonicalScorecardRef {
  source_family: AtomicUnitPilotSourceFamily
  cell_key: string
  scorecard_id: string
  scorecard_hash: string
  capability_id: string
  capability_version: string
  status: 'passed' | 'failed' | 'incomplete'
  critical_regression_count: number
}

export interface AtomicUnitAu3DecisionReport {
  report_id: string
  report_hash: string
  cells: readonly Readonly<{
    cell_key: string
    source_family: AtomicUnitPilotSourceFamily
    status: 'passed' | 'failed' | 'incomplete'
  }>[]
  capability_scorecards: readonly Readonly<{
    source_family: AtomicUnitPilotSourceFamily
    status: 'passed' | 'failed' | 'incomplete'
    decision: 'shadow_eligible' | 'retain_shadow' | 'blocked'
  }>[]
  canary_coverage: Readonly<Record<AtomicUnitPilotSourceFamily, number>>
}

export interface AtomicUnitAu3ShadowDecisionResult {
  source_family: AtomicUnitPilotSourceFamily
  capability_id: string
  capability_version: string
  outcome: 'applied_shadow' | 'retained_shadow' | 'abstained' | 'blocked_existing_consumer_stage'
  reason: string
  decision_id: string | null
}

type RolloutDependency = Pick<
  ToolBrokerRolloutService,
  'getCurrentAppliedDecision' | 'requestDecision'
>

function idempotencyKey(input: {
  reportHash: string
  capabilityId: string
  capabilityVersion: string
  scorecardSetHash: string
}): string {
  return `au3-shadow:${createHash('sha256')
    .update(
      [input.reportHash, input.capabilityId, input.capabilityVersion, input.scorecardSetHash].join(
        '\u001f'
      )
    )
    .digest('hex')}`
}

export function atomicUnitAu3ScorecardSetHash(
  scorecards: readonly AtomicUnitAu3CanonicalScorecardRef[]
): string {
  const canonical = scorecards
    .map((scorecard) => [
      scorecard.source_family,
      scorecard.cell_key,
      scorecard.scorecard_id,
      scorecard.scorecard_hash,
      scorecard.capability_id,
      scorecard.capability_version,
      scorecard.status,
      String(scorecard.critical_regression_count),
    ])
    .sort((left, right) => left.join('\u001f').localeCompare(right.join('\u001f')))
    .map((parts) => parts.join('\u001f'))
    .join('\u001e')
  return createHash('sha256').update(canonical).digest('hex')
}

function currentDecisionId(decision: ToolBrokerRolloutDecisionRecord | null): string | null {
  return decision?.id ?? null
}

/**
 * Applies only an evaluation-only shadow decision. AU3 cannot promote a
 * consumer stage, and every write is fenced by the canonical rollout ledger's
 * compare-and-set decision id and persisted canonical scorecard.
 */
export class AtomicUnitAu3PromotionDecisionService {
  constructor(private readonly rollout: RolloutDependency) {}

  async applyShadowDecisions(input: {
    tenantId: string
    report: AtomicUnitAu3DecisionReport
    scorecards: readonly AtomicUnitAu3CanonicalScorecardRef[]
    expectedReportHash: string
    expectedScorecardSetHash: string
    expectedDecisionIds: Readonly<Record<AtomicUnitPilotSourceFamily, string | null>>
    decidedBy?: string | null
  }): Promise<readonly AtomicUnitAu3ShadowDecisionResult[]> {
    if (input.report.report_hash !== input.expectedReportHash) {
      throw new Error('AU3 decision report hash does not match the operator CAS input.')
    }
    const scorecardSetHash = atomicUnitAu3ScorecardSetHash(input.scorecards)
    if (scorecardSetHash !== input.expectedScorecardSetHash) {
      throw new Error('AU3 decision scorecard set hash does not match the operator CAS input.')
    }
    const results: AtomicUnitAu3ShadowDecisionResult[] = []

    for (const [sourceFamily, capability] of Object.entries(
      ATOMIC_UNIT_AU3_PILOT_CAPABILITIES
    ) as Array<
      [
        AtomicUnitPilotSourceFamily,
        (typeof ATOMIC_UNIT_AU3_PILOT_CAPABILITIES)[AtomicUnitPilotSourceFamily],
      ]
    >) {
      const current = await this.rollout.getCurrentAppliedDecision(
        input.tenantId,
        capability.capabilityId,
        capability.capabilityVersion
      )
      if (currentDecisionId(current) !== input.expectedDecisionIds[sourceFamily]) {
        throw new Error(`AU3 rollout CAS changed for ${sourceFamily}.`)
      }
      if (current && ['canary', 'preferred', 'default'].includes(current.to_stage)) {
        results.push({
          source_family: sourceFamily,
          capability_id: capability.capabilityId,
          capability_version: capability.capabilityVersion,
          outcome: 'blocked_existing_consumer_stage',
          reason: 'AU3 cannot change an existing consumer-visible rollout stage.',
          decision_id: current.id,
        })
        continue
      }
      if (current?.to_stage === 'shadow' && !current.emergency_disabled) {
        results.push({
          source_family: sourceFamily,
          capability_id: capability.capabilityId,
          capability_version: capability.capabilityVersion,
          outcome: 'retained_shadow',
          reason: 'The exact capability version is already governed in shadow.',
          decision_id: current.id,
        })
        continue
      }

      const scorecards = input.scorecards.filter((item) => item.source_family === sourceFamily)
      const familyCells = input.report.cells.filter((cell) => cell.source_family === sourceFamily)
      const familyScorecard = input.report.capability_scorecards.find(
        (item) => item.source_family === sourceFamily
      )
      const eligible =
        familyCells.length > 0 &&
        familyCells.every((cell) => cell.status === 'passed') &&
        familyScorecard?.status === 'passed' &&
        familyScorecard.decision === 'shadow_eligible' &&
        input.report.canary_coverage[sourceFamily] > 0 &&
        scorecards.length === familyCells.length &&
        familyCells.every((cell) =>
          scorecards.some(
            (scorecard) =>
              scorecard.cell_key === cell.cell_key &&
              scorecard.capability_id ===
                atomicUnitAu3CellCapabilityRef(cell.cell_key).capabilityId &&
              scorecard.capability_version ===
                atomicUnitAu3CellCapabilityRef(cell.cell_key).capabilityVersion &&
              scorecard.status === 'passed' &&
              scorecard.critical_regression_count === 0
          )
        )

      if (!eligible) {
        results.push({
          source_family: sourceFamily,
          capability_id: capability.capabilityId,
          capability_version: capability.capabilityVersion,
          outcome: 'abstained',
          reason:
            'The capability-local AU3 cell, canary, or canonical scorecard has not passed every gate.',
          decision_id: currentDecisionId(current),
        })
        continue
      }

      const applied = await this.rollout.requestDecision({
        tenantId: input.tenantId,
        capabilityId: capability.capabilityId,
        capabilityVersion: capability.capabilityVersion,
        idempotencyKey: idempotencyKey({
          reportHash: input.report.report_hash,
          capabilityId: capability.capabilityId,
          capabilityVersion: capability.capabilityVersion,
          scorecardSetHash,
        }),
        toStage: 'shadow',
        reason: `AU3 shadow report=${input.report.report_hash} scorecards=${scorecardSetHash}.`,
        decidedBy: input.decidedBy ?? null,
        scorecardId: null,
        executionRole: 'fixture',
        expectedDecisionId: currentDecisionId(current),
      })
      results.push({
        source_family: sourceFamily,
        capability_id: capability.capabilityId,
        capability_version: capability.capabilityVersion,
        outcome: 'applied_shadow',
        reason: 'Canonical AU3 evidence passed and the CAS-fenced shadow decision was applied.',
        decision_id: applied.decision.id,
      })
    }

    return Object.freeze(results)
  }
}
