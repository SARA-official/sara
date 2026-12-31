import { describe, expect, it, vi } from 'vitest'

import {
  AtomicUnitAu3PromotionDecisionService,
  atomicUnitAu3ScorecardSetHash,
  type AtomicUnitAu3DecisionReport,
} from './AtomicUnitAu3PromotionDecisionService'
import { atomicUnitAu3CellCapabilityRef } from '../../src/services/atomic-units/promotion/AtomicUnitAu3PolicyRegistry'

const capabilities = [
  ['initiative', 'atomic-units.initiative-shadow'],
  ['dam_document', 'atomic-units.dam-document-shadow'],
  ['chat_explicit', 'atomic-units.chat-explicit-shadow'],
  ['memory_firewall', 'atomic-units.memory-firewall-shadow'],
] as const

function report(): AtomicUnitAu3DecisionReport {
  return {
    report_id: 'au3-report',
    cells: capabilities.map(([sourceFamily]) => ({
      cell_key: `${sourceFamily}-cell`,
      source_family: sourceFamily,
      status: 'passed',
    })),
    capability_scorecards: capabilities.map(([sourceFamily]) => ({
      source_family: sourceFamily,
      status: 'passed',
      decision: 'shadow_eligible',
    })),
    canary_coverage: {
      initiative: 1,
      dam_document: 1,
      chat_explicit: 1,
      memory_firewall: 1,
    },
    report_hash: 'c'.repeat(64),
  }
}

function scorecards() {
  return capabilities.map(([sourceFamily]) => ({
    source_family: sourceFamily,
    cell_key: `${sourceFamily}-cell`,
    scorecard_id: `scorecard-${sourceFamily}`,
    scorecard_hash: 'd'.repeat(64),
    capability_id: atomicUnitAu3CellCapabilityRef(`${sourceFamily}-cell`).capabilityId,
    capability_version: atomicUnitAu3CellCapabilityRef(`${sourceFamily}-cell`).capabilityVersion,
    status: 'passed' as const,
    critical_regression_count: 0,
  }))
}

function decisionInput(decisionReport: AtomicUnitAu3DecisionReport = report()) {
  const canonicalScorecards = scorecards()
  return {
    tenantId: 'tenant-a',
    report: decisionReport,
    scorecards: canonicalScorecards,
    expectedReportHash: decisionReport.report_hash,
    expectedScorecardSetHash: atomicUnitAu3ScorecardSetHash(canonicalScorecards),
    expectedDecisionIds: {
      initiative: null,
      dam_document: null,
      chat_explicit: null,
      memory_firewall: null,
    },
  }
}

describe('AtomicUnitAu3PromotionDecisionService', () => {
  it('applies only CAS-fenced shadow decisions backed by canonical scorecards', async () => {
    const rollout = {
      getCurrentAppliedDecision: vi.fn(async () => null),
      requestDecision: vi.fn(
        async (input: {
          capabilityId: string
          toStage: string
          executionRole: string
          expectedDecisionId: string | null
        }) => ({
          decision: { id: `decision-${input.capabilityId}` },
        })
      ),
    }
    const results = await new AtomicUnitAu3PromotionDecisionService(
      rollout as never
    ).applyShadowDecisions(decisionInput())

    expect(results.every((item) => item.outcome === 'applied_shadow')).toBe(true)
    expect(rollout.requestDecision).toHaveBeenCalledTimes(4)
    for (const call of rollout.requestDecision.mock.calls) {
      expect(call[0]).toMatchObject({
        toStage: 'shadow',
        executionRole: 'fixture',
        expectedDecisionId: null,
      })
      expect(['canary', 'preferred', 'default']).not.toContain(call[0].toStage)
    }
  })

  it('decides each capability locally when a sibling family is incomplete', async () => {
    const rollout = {
      getCurrentAppliedDecision: vi.fn(async () => null),
      requestDecision: vi.fn(async (input: { capabilityId: string }) => ({
        decision: { id: `decision-${input.capabilityId}` },
      })),
    }
    const baseReport = report()
    const localReport: AtomicUnitAu3DecisionReport = {
      ...baseReport,
      cells: baseReport.cells.map((cell) =>
        cell.source_family === 'initiative' ? { ...cell, status: 'incomplete' as const } : cell
      ),
      capability_scorecards: baseReport.capability_scorecards.map((scorecard) =>
        scorecard.source_family === 'initiative'
          ? { ...scorecard, status: 'incomplete' as const, decision: 'retain_shadow' as const }
          : scorecard
      ),
    }
    const results = await new AtomicUnitAu3PromotionDecisionService(
      rollout as never
    ).applyShadowDecisions(decisionInput(localReport))

    expect(results.find((item) => item.source_family === 'initiative')?.outcome).toBe('abstained')
    expect(results.filter((item) => item.outcome === 'applied_shadow')).toHaveLength(3)
    expect(rollout.requestDecision).toHaveBeenCalledTimes(3)
  })

  it('never downgrades or changes an existing consumer-visible stage', async () => {
    const rollout = {
      getCurrentAppliedDecision: vi.fn(async () => ({
        id: 'existing-canary',
        to_stage: 'canary',
        emergency_disabled: false,
      })),
      requestDecision: vi.fn(),
    }
    const results = await new AtomicUnitAu3PromotionDecisionService(
      rollout as never
    ).applyShadowDecisions({
      ...decisionInput(),
      expectedDecisionIds: {
        initiative: 'existing-canary',
        dam_document: 'existing-canary',
        chat_explicit: 'existing-canary',
        memory_firewall: 'existing-canary',
      },
    })

    expect(results.every((item) => item.outcome === 'blocked_existing_consumer_stage')).toBe(true)
    expect(rollout.requestDecision).not.toHaveBeenCalled()
  })
})
