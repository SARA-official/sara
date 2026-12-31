import { describe, expect, it, vi } from 'vitest'

import { requireAtomicLabelDefinition } from './AtomicLabelRegistry'
import { AtomicUnitLifecycleEvaluator } from './AtomicUnitLifecycleEvaluator'
import type { AtomicUnitSourceLifecycleEvent } from './AtomicUnitLifecycleService'
import {
  AtomicUnitConflictError,
  type AtomicUnitAssessmentRecord,
  type AtomicUnitLineageEntry,
  type AtomicUnitRecord,
  type AtomicUnitTransaction,
  type UnitLifecycleState,
} from './AtomicUnitStore'

const tenantId = '10000000-0000-4000-8000-000000000001'
const workspaceKey = '00000000-0000-0000-0000-000000000000'
const unitId = '20000000-0000-4000-8000-000000000001'
const changedSource = '30000000-0000-4000-8000-000000000001'
const otherSource = '30000000-0000-4000-8000-000000000002'
const labelKey = 'initiative.proposed_target_date'
const label = requireAtomicLabelDefinition(labelKey, 1)

function hex(seed: string): string {
  return seed.repeat(64).slice(0, 64)
}

function lineage(
  objectRefId: string,
  overrides: Partial<AtomicUnitLineageEntry> = {}
): AtomicUnitLineageEntry {
  return {
    kind: 'derivation',
    objectRefId,
    addressHash: hex(objectRefId.slice(-1)),
    role: 'derivation',
    sourceVersion: '1',
    sourceHash: hex('a'),
    ...overrides,
  }
}

function assessment(
  overrides: Partial<AtomicUnitAssessmentRecord> = {}
): AtomicUnitAssessmentRecord {
  return {
    id: '40000000-0000-4000-8000-000000000001',
    unitId,
    tenantId,
    workspaceKey,
    supportState: 'supported',
    confirmationState: 'user_confirmed',
    authorityClass: 'user_explicit',
    confidenceKind: 'deterministic',
    limitations: [],
    sourceSetHash: hex('b'),
    evidenceSetHash: hex('c'),
    authorityPolicyVersion: 'stale@0',
    labelPolicyVersion: 'stale@0',
    assessorKind: 'deterministic_lifecycle',
    assessorVersion: 'v1',
    operationId: 'operation-1',
    createdAt: new Date('2026-08-01T00:00:00.000Z'),
    ...overrides,
  }
}

function transactionFor(input: {
  lineage: readonly AtomicUnitLineageEntry[]
  latestState?: UnitLifecycleState
  /** `null` means the unit has no prior assessment at all; omitted means a normal one. */
  latest?: AtomicUnitAssessmentRecord | null
}): AtomicUnitTransaction {
  return {
    listUnitLineage: vi.fn().mockResolvedValue(input.lineage),
    getLatestTransition: vi
      .fn()
      .mockResolvedValue({ nextState: input.latestState ?? 'active', sequence: 3 }),
    getLatestAssessment: vi
      .fn()
      .mockResolvedValue(input.latest === null ? undefined : (input.latest ?? assessment())),
  } as unknown as AtomicUnitTransaction
}

function unit(): AtomicUnitRecord {
  return { id: unitId, tenantId, workspaceKey, labelKey, labelSchemaVersion: 1 } as AtomicUnitRecord
}

function event(
  type: AtomicUnitSourceLifecycleEvent['type'] = 'admission_policy_contracted'
): AtomicUnitSourceLifecycleEvent {
  return {
    operationId: 'lifecycle-operation-1',
    tenantId,
    workspaceKey,
    source: { objectRefId: changedSource, objectType: 'chat_message', objectId: 'message-1' },
    sourceVersion: '1',
    sourceHash: hex('a'),
    policyVersion: 1,
    type,
    occurredAt: new Date('2026-08-06T00:00:00.000Z'),
  }
}

// Distinct per (kind, entries) so a test can tell the two set hashes apart.
const hasher = {
  lineageAddressSetHash: vi.fn(
    async (_tenant: string, kind: string, entries: readonly unknown[]) => ({
      value:
        hex(kind === 'derivation' ? 'd' : 'e').slice(0, 62) +
        String(entries.length).padStart(2, '0'),
    })
  ),
}

function evaluator(): AtomicUnitLifecycleEvaluator {
  return new AtomicUnitLifecycleEvaluator(hasher)
}

describe('AU1-B deterministic lifecycle evaluator', () => {
  it('keeps a multi-source unit supported when another lineage survives', async () => {
    const transaction = transactionFor({
      lineage: [lineage(changedSource), lineage(otherSource)],
    })

    const decision = await evaluator().reassess({ transaction, event: event(), unit: unit() })

    // AU0 §15 test 14: removing one of several sources recalculates support, and the unit remains
    // when it is still independently supported under label policy.
    expect(decision.supportState).toBe('supported')
    expect(decision.nextState).toBe('active')
    expect(decision.removeFromCurrentHead).toBe(false)
    expect(label.evidence_policy.minimum_supporting).toBe(1)
  })

  it('drops to not_supported when the changed source was the only lineage', async () => {
    const transaction = transactionFor({ lineage: [lineage(changedSource)] })

    const decision = await evaluator().reassess({ transaction, event: event(), unit: unit() })

    expect(decision.supportState).toBe('not_supported')
    expect(decision.changed).toBe(true)
  })

  it('never invalidates or clears a head on admission policy contraction', async () => {
    const transaction = transactionFor({ lineage: [lineage(changedSource)] })

    const decision = await evaluator().reassess({ transaction, event: event(), unit: unit() })

    // Contraction withdraws a source's eligibility; it does not establish the knowledge is wrong.
    // Invalidation is terminal, so doing it here would make an admission rule permanently
    // destructive and force full re-derivation on re-admission.
    expect(decision.nextState).toBe('active')
    expect(decision.previousState).toBe('active')
    expect(decision.removeFromCurrentHead).toBe(false)
    expect(decision.limitations).toContain('policy_restricted')
    expect(decision.reasonCode).toBe('SOURCE_ADMISSION_CONTRACTED')
  })

  it('does invalidate and clear the head for a destructive source event', async () => {
    const transaction = transactionFor({ lineage: [lineage(changedSource)] })

    const decision = await evaluator().reassess({
      transaction,
      event: event('source_deleted'),
      unit: unit(),
    })

    expect(decision.supportState).toBe('not_supported')
    expect(decision.nextState).toBe('invalidated')
    expect(decision.removeFromCurrentHead).toBe(true)
  })

  it('carries confirmation state and authority class forward unchanged', async () => {
    const transaction = transactionFor({ lineage: [lineage(changedSource), lineage(otherSource)] })

    const decision = await evaluator().reassess({ transaction, event: event(), unit: unit() })

    // No deterministic source-class precedence exists, and source ineligibility does not withdraw a
    // human confirmation, so neither may be recomputed.
    expect(decision.confirmationState).toBe('user_confirmed')
    expect(decision.authorityClass).toBe('user_explicit')
    expect(decision.confidenceKind).toBe('deterministic')
  })

  it('resolves both policy versions from the registries rather than the prior assessment', async () => {
    const transaction = transactionFor({ lineage: [lineage(changedSource), lineage(otherSource)] })

    const decision = await evaluator().reassess({ transaction, event: event(), unit: unit() })

    expect(decision.authorityPolicyVersion).toBe(`${label.authority_policy_id}@1`)
    expect(decision.labelPolicyVersion).toBe(`atomic-label-registry@1:${labelKey}@1`)
  })

  it('reports no change when the event touched none of the unit lineage', async () => {
    const transaction = transactionFor({ lineage: [lineage(otherSource)] })

    const decision = await evaluator().reassess({ transaction, event: event(), unit: unit() })

    expect(decision.changed).toBe(false)
    expect(decision.reasonCode).toBe('NO_LINEAGE_MATCH')
    // The prior assessment is reported verbatim rather than a fabricated placeholder.
    expect(decision.sourceSetHash).toBe(hex('b'))
  })

  it('excludes contradicting evidence from support', async () => {
    const transaction = transactionFor({
      lineage: [
        lineage(changedSource),
        lineage(otherSource, { kind: 'evidence', role: 'contradicting' }),
      ],
    })

    const decision = await evaluator().reassess({ transaction, event: event(), unit: unit() })

    // Counter-evidence is not support. Removing the only supporting lineage leaves nothing behind.
    expect(decision.supportState).toBe('not_supported')
  })

  it('fails rather than guessing when the unit has no lineage', async () => {
    const transaction = transactionFor({ lineage: [] })

    await expect(
      evaluator().reassess({ transaction, event: event(), unit: unit() })
    ).rejects.toBeInstanceOf(AtomicUnitConflictError)
  })

  it('fails rather than guessing when the unit has no prior assessment', async () => {
    const transaction = transactionFor({ lineage: [lineage(changedSource)], latest: null })

    await expect(
      evaluator().reassess({ transaction, event: event(), unit: unit() })
    ).rejects.toBeInstanceOf(AtomicUnitConflictError)
  })
})
