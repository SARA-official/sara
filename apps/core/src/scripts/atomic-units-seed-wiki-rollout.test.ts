import { describe, expect, it, vi } from 'vitest'

import type {
  RequestToolBrokerRolloutDecisionInput,
  ToolBrokerRolloutDecisionRecord,
  ToolBrokerRolloutDecisionResult,
} from '../toolbroker/rollout/ToolBrokerRolloutService'
import {
  executeObjectWikiRolloutSeed,
  OBJECT_WIKI_ROLLOUT_IDEMPOTENCY_REVISION,
  OBJECT_WIKI_ROLLOUT_SEED_SCHEMA,
  objectWikiRolloutSeedPlan,
  runObjectWikiRolloutSeed,
  type ObjectWikiRolloutSeedDependencies,
} from './atomic-units-seed-wiki-rollout'

const tenantId = '00000000-0000-4000-8000-000000000001'
const northstarTenantId = '0dafee6c-cdd8-4356-8223-08ffbb3c831e'
const decidedBy = '84485db2-0c69-411a-bb35-39eeb31349f1'
const plan = objectWikiRolloutSeedPlan()

function coordinateAt(index: number): string {
  const capability = plan[index]!
  return `${capability.capabilityId}@${capability.capabilityVersion}`
}

function decisionRecord(
  index: number,
  overrides: Partial<ToolBrokerRolloutDecisionRecord> = {}
): ToolBrokerRolloutDecisionRecord {
  const capability = plan[index]!
  return {
    id: `decision-${index}`,
    decision_sequence: String(index + 1),
    capability_id: capability.capabilityId,
    capability_version: capability.capabilityVersion,
    from_stage: null,
    to_stage: 'default',
    decision: 'applied',
    emergency_disabled: false,
    scorecard_id: null,
    reason: 'test rollout',
    evidence: {},
    decision_hash: `hash-${index}`,
    created_at: '2026-09-07T12:00:00.000Z',
    ...overrides,
  }
}

function decisionResult(
  index: number,
  overrides: {
    decision?: Partial<ToolBrokerRolloutDecisionRecord>
    effective?: Partial<ToolBrokerRolloutDecisionResult['effective']>
  } = {}
): ToolBrokerRolloutDecisionResult {
  const capability = plan[index]!
  const decision = decisionRecord(index, overrides.decision)
  return {
    decision,
    effective: {
      capability_id: capability.capabilityId,
      capability_version: capability.capabilityVersion,
      managed: true,
      stage: 'default',
      execution_allowed: true,
      emergency_disabled: false,
      decision_id: decision.id,
      reason: decision.reason,
      ...overrides.effective,
    },
  }
}

function dependencies(
  overrides: Partial<ObjectWikiRolloutSeedDependencies> = {}
): ObjectWikiRolloutSeedDependencies {
  let requestIndex = 0
  return {
    isOwnerRegistered: () => true,
    getCurrentAppliedDecision: async () => null,
    findDecisionByIdempotencyKey: async () => null,
    requestDecision: async () => decisionResult(requestIndex++),
    ...overrides,
  }
}

function input(dryRun: boolean, scopedTenantId = tenantId) {
  return { tenantId: scopedTenantId, decidedBy, dryRun, reason: 'Issue 0846 test rollout' }
}

describe('atomic-units-seed-wiki-rollout', () => {
  it('has the expected complete 12-cell exact-version plan', () => {
    expect(plan).toHaveLength(12)
    expect(new Set(plan.map((capability) => coordinateAt(plan.indexOf(capability)))).size).toBe(12)
  })

  it('performs zero writes in dry-run and proves every candidate uses v2, never occupied v1', async () => {
    const requestDecision = vi.fn()
    const findDecisionByIdempotencyKey = vi.fn(async (_tenant: string, key: string) =>
      key.endsWith(':v1') ? { id: 'occupied-old-v1' } : null
    )
    const result = await runObjectWikiRolloutSeed(
      input(true),
      dependencies({ requestDecision, findDecisionByIdempotencyKey })
    )

    expect(result.exitCode).toBe(0)
    expect(result.report.schema).toBe(OBJECT_WIKI_ROLLOUT_SEED_SCHEMA)
    expect(result.report.idempotency_revision).toBe(OBJECT_WIKI_ROLLOUT_IDEMPOTENCY_REVISION)
    expect(result.report.results).toHaveLength(12)
    expect(requestDecision).not.toHaveBeenCalled()
    expect(findDecisionByIdempotencyKey).toHaveBeenCalledTimes(12)
    expect(findDecisionByIdempotencyKey.mock.calls.every(([, key]) => key.endsWith(':v2'))).toBe(
      true
    )
    expect(findDecisionByIdempotencyKey.mock.calls.map(([, key]) => key)).toEqual(
      plan.map(
        (capability) =>
          `object-wiki-rollout:${tenantId}:${capability.capabilityId}@${capability.capabilityVersion}:v2`
      )
    )
    expect(result.report.results.every((cell) => cell.idempotency_key.endsWith(':v2'))).toBe(true)
    expect(JSON.stringify(result.report)).not.toContain(':v1')
    expect(result.report.results.every((cell) => cell.idempotency_key_status === 'available')).toBe(
      true
    )
  })

  it('proves old v1 occupancy cannot block fresh tenant-namespaced v2 candidates for both tenants', async () => {
    for (const scopedTenantId of [tenantId, northstarTenantId]) {
      const oldV1Keys = new Set(
        plan.map(
          (capability) =>
            `object-wiki-rollout:${scopedTenantId}:${capability.capabilityId}@${capability.capabilityVersion}:v1`
        )
      )
      const currentByCoordinate = new Map(
        plan
          .slice(0, 11)
          .map((capability, index) => [
            `${capability.capabilityId}@${capability.capabilityVersion}`,
            decisionRecord(index),
          ])
      )
      const findDecisionByIdempotencyKey = vi.fn(async (_tenant: string, key: string) =>
        oldV1Keys.has(key) ? { id: 'occupied-old-v1' } : null
      )

      const result = await runObjectWikiRolloutSeed(
        input(true, scopedTenantId),
        dependencies({
          getCurrentAppliedDecision: async (_tenant, capabilityId, capabilityVersion) =>
            currentByCoordinate.get(`${capabilityId}@${capabilityVersion}`) ?? null,
          findDecisionByIdempotencyKey,
        })
      )

      expect(result.exitCode).toBe(0)
      expect(result.report.tenant_id).toBe(scopedTenantId)
      expect(result.report.summary).toMatchObject({
        already_applied: 11,
        would_request_default: 1,
      })
      expect(
        result.report.results
          .slice(0, 11)
          .every((cell) => cell.idempotency_key_status === 'not_needed')
      ).toBe(true)
      expect(result.report.results[11]).toMatchObject({
        action: 'would_request_default',
        idempotency_key_status: 'available',
        transaction_status: 'not_started_dry_run',
        idempotency_key: `object-wiki-rollout:${scopedTenantId}:${coordinateAt(11)}:v2`,
      })
      expect(findDecisionByIdempotencyKey).toHaveBeenCalledTimes(1)
      expect(findDecisionByIdempotencyKey).toHaveBeenCalledWith(
        scopedTenantId,
        `object-wiki-rollout:${scopedTenantId}:${coordinateAt(11)}:v2`
      )
      expect(oldV1Keys.size).toBe(12)
    }
  })

  it('keeps 11 exact prerequisites already_applied/not_needed while edit is available at v2', async () => {
    const currentByCoordinate = new Map(
      plan
        .slice(0, 11)
        .map((capability, index) => [
          `${capability.capabilityId}@${capability.capabilityVersion}`,
          decisionRecord(index),
        ])
    )
    const findDecisionByIdempotencyKey = vi.fn(async () => null)
    const result = await runObjectWikiRolloutSeed(
      input(true),
      dependencies({
        getCurrentAppliedDecision: async (_tenant, capabilityId, capabilityVersion) =>
          currentByCoordinate.get(`${capabilityId}@${capabilityVersion}`) ?? null,
        findDecisionByIdempotencyKey,
      })
    )

    expect(result.report.summary).toMatchObject({
      already_applied: 11,
      would_request_default: 1,
      default_ready: 11,
    })
    expect(result.report.results.slice(0, 11)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'already_applied',
          idempotency_key_status: 'not_needed',
          transaction_status: 'not_started_already_applied',
        }),
      ])
    )
    expect(
      result.report.results.slice(0, 11).every((cell) => cell.action === 'already_applied')
    ).toBe(true)
    expect(result.report.results[11]).toMatchObject({
      capability: coordinateAt(11),
      action: 'would_request_default',
      idempotency_revision: 'v2',
      idempotency_key_status: 'available',
    })
    expect(result.report.results[11]!.idempotency_key).toBe(
      `object-wiki-rollout:${tenantId}:${coordinateAt(11)}:v2`
    )
    expect(findDecisionByIdempotencyKey).toHaveBeenCalledTimes(1)
  })

  it('reports all 12 applied/default decisions on the sequential happy path', async () => {
    let requestIndex = 0
    const requestDecision = vi.fn(async (_request: RequestToolBrokerRolloutDecisionInput) =>
      decisionResult(requestIndex++)
    )
    const result = await runObjectWikiRolloutSeed(input(false), dependencies({ requestDecision }))

    expect(result.exitCode).toBe(0)
    expect(result.report.outcome).toBe('success')
    expect(result.report.summary).toMatchObject({
      requested_default: 12,
      default_ready: 12,
      failed: 0,
    })
    expect(requestDecision).toHaveBeenCalledTimes(12)
    for (const [index, call] of requestDecision.mock.calls.entries()) {
      expect(call[0]).toMatchObject({
        capabilityId: plan[index]!.capabilityId,
        capabilityVersion: plan[index]!.capabilityVersion,
        idempotencyKey: `object-wiki-rollout:${tenantId}:${coordinateAt(index)}:v2`,
      })
      expect(result.report.results[index]).toMatchObject({
        action: 'requested_default',
        decision: { status: 'applied' },
        effective: { stage: 'default', emergency_disabled: false },
        transaction_status: 'committed_applied_default',
      })
    }
  })

  it('reports an unregistered required owner as incomplete and exits nonzero', async () => {
    const requestDecision = vi.fn()
    const result = await runObjectWikiRolloutSeed(
      input(true),
      dependencies({
        isOwnerRegistered: (capability) =>
          `${capability.capabilityId}@${capability.capabilityVersion}` !== coordinateAt(0),
        requestDecision,
      })
    )

    expect(result.exitCode).toBe(1)
    expect(result.report.outcome).toBe('failure')
    expect(result.report.summary).toMatchObject({
      skipped_unregistered_owner: 1,
      would_request_default: 11,
    })
    expect(result.report.results[0]).toMatchObject({
      action: 'skipped_unregistered_owner',
      transaction_status: 'not_started_unregistered_owner',
    })
    expect(requestDecision).not.toHaveBeenCalled()
  })

  it('labels a current-state read failure as not started and makes no request', async () => {
    const requestDecision = vi.fn()
    const result = await runObjectWikiRolloutSeed(
      input(false),
      dependencies({
        getCurrentAppliedDecision: async () => {
          throw new Error('read failed before request')
        },
        requestDecision,
      })
    )

    expect(result.exitCode).toBe(1)
    expect(requestDecision).not.toHaveBeenCalled()
    expect(result.report.results[0]).toMatchObject({
      action: 'failed',
      idempotency_key_status: 'not_checked_read_failed',
      transaction_status: 'not_started_current_state_read_failed',
    })
    expect(
      result.report.results.slice(1).every((cell) => cell.action === 'not_attempted_after_failure')
    ).toBe(true)
  })

  it('stops after a thrown cell-N failure and emits a complete safe ordered report', async () => {
    let requestIndex = 0
    const requestDecision = vi.fn(async () => {
      const index = requestIndex++
      if (index === 4) throw new Error('postgres password=super-secret')
      return decisionResult(index)
    })
    const output: string[] = []
    const exitCode = await executeObjectWikiRolloutSeed(
      input(false),
      dependencies({ requestDecision }),
      (value) => output.push(value)
    )
    const report = JSON.parse(output.join(''))

    expect(exitCode).toBe(1)
    expect(output).toHaveLength(1)
    expect(requestDecision).toHaveBeenCalledTimes(5)
    expect(report.schema).toBe(OBJECT_WIKI_ROLLOUT_SEED_SCHEMA)
    expect(report.outcome).toBe('partial_failure')
    expect(report.results).toHaveLength(12)
    expect(
      report.results.slice(0, 4).every((cell: SeedCell) => cell.action === 'requested_default')
    ).toBe(true)
    expect(report.results[4]).toMatchObject({
      capability: coordinateAt(4),
      action: 'failed',
      failure_kind: 'thrown_error',
      error: { code: 'PROVIDER_REQUEST_FAILED' },
      transaction_status: 'unknown_after_request_error',
    })
    expect(
      report.results
        .slice(5)
        .every((cell: SeedCell) => cell.action === 'not_attempted_after_failure')
    ).toBe(true)
    expect(
      report.results
        .slice(5)
        .every((cell: SeedCell) => cell.transaction_status === 'not_started_after_failure')
    ).toBe(true)
    expect(output.join('')).not.toContain('super-secret')
    expect(output.join('')).not.toContain('password=')
    expect(output.join('')).not.toContain('stack')
  })

  it('treats a resolved rejected decision as a failure and does not request later cells', async () => {
    const requestDecision = vi.fn(async () =>
      decisionResult(0, { decision: { decision: 'rejected' }, effective: { stage: null } })
    )
    const result = await runObjectWikiRolloutSeed(input(false), dependencies({ requestDecision }))

    expect(result.exitCode).toBe(1)
    expect(requestDecision).toHaveBeenCalledTimes(1)
    expect(result.report.results[0]).toMatchObject({
      action: 'failed',
      failure_kind: 'decision_rejected',
      decision: { status: 'rejected' },
      effective: { stage: null },
      transaction_status: 'committed_rejected_decision',
    })
    expect(
      result.report.results.slice(1).every((cell) => cell.action === 'not_attempted_after_failure')
    ).toBe(true)
  })

  it('treats an applied decision with a non-default effective stage as a failure', async () => {
    const requestDecision = vi.fn(async () =>
      decisionResult(0, { effective: { stage: 'preferred', execution_allowed: true } })
    )
    const result = await runObjectWikiRolloutSeed(input(false), dependencies({ requestDecision }))

    expect(result.exitCode).toBe(1)
    expect(requestDecision).toHaveBeenCalledTimes(1)
    expect(result.report.results[0]).toMatchObject({
      action: 'failed',
      failure_kind: 'effective_rollout_not_default',
      decision: { status: 'applied' },
      effective: { stage: 'preferred' },
      transaction_status: 'committed_non_default_decision',
    })
  })
})

type SeedCell = { action: string; transaction_status: string }
