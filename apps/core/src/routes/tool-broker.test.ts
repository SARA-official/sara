import { describe, expect, it } from 'vitest'
import {
  canAccessToolBrokerRun,
  buildToolBrokerRolloutSummary,
  canInspectToolBrokerEvaluations,
  canManageToolBrokerRollout,
  serializeToolBrokerRun,
  toolBrokerEvalRunListQuerySchema,
  toolBrokerRolloutDecisionBodySchema,
  toolBrokerScorecardListQuerySchema,
} from './tool-broker'

describe('Tool Broker run authorization', () => {
  const ownedRun = { requested_by: 'user-a' }

  it('allows the requesting user and tenant or platform administrators', () => {
    expect(canAccessToolBrokerRun({ userId: 'user-a', tenantRole: 'member' }, ownedRun)).toBe(true)
    expect(canAccessToolBrokerRun({ userId: 'user-b', tenantRole: 'admin' }, ownedRun)).toBe(true)
    expect(canAccessToolBrokerRun({ userId: 'user-b', isPlatformAdmin: true }, ownedRun)).toBe(true)
  })

  it("hides another user's or system-owned diagnostic run by default", () => {
    expect(canAccessToolBrokerRun({ userId: 'user-b', tenantRole: 'member' }, ownedRun)).toBe(false)
    expect(
      canAccessToolBrokerRun({ userId: 'user-a', tenantRole: 'member' }, { requested_by: null })
    ).toBe(false)
  })
})

describe('Tool Broker rollout routes', () => {
  it('restricts rollout decision writes to platform administrators', () => {
    expect(canManageToolBrokerRollout({ tenantRole: 'admin' })).toBe(false)
    expect(canManageToolBrokerRollout({ isPlatformAdmin: true })).toBe(true)
    expect(canManageToolBrokerRollout({ tenantRole: 'member' })).toBe(false)
  })

  it('rejects an emergency disable that targets an executable stage', () => {
    expect(() =>
      toolBrokerRolloutDecisionBodySchema.parse({
        capability_id: 'opportunity.research',
        capability_version: '1.0.0',
        idempotency_key: 'emergency-1',
        to_stage: 'canary',
        reason: 'Incident response.',
        emergency_disabled: true,
      })
    ).toThrow(/disabled stage/i)
  })

  it('accepts an exact prior rollout decision for compare-and-set transitions', () => {
    const expectedDecisionId = '11111111-1111-4111-8111-111111111111'
    const parsed = toolBrokerRolloutDecisionBodySchema.parse({
      capability_id: 'opportunity.research',
      capability_version: '1.0.0',
      idempotency_key: 'promote-with-cas',
      to_stage: 'preferred',
      reason: 'Representative promotion evidence passed.',
      scorecard_id: '22222222-2222-4222-8222-222222222222',
      expected_decision_id: expectedDecisionId,
    })

    expect(parsed.expected_decision_id).toBe(expectedDecisionId)
  })

  it('accepts an explicit platform-operator activation request', () => {
    const parsed = toolBrokerRolloutDecisionBodySchema.parse({
      capability_id: 'atomic-units.chat-explicit-materialization',
      capability_version: '1.0.0',
      idempotency_key: 'atomic-units-live',
      to_stage: 'default',
      reason: 'Enable live Atomic Unit materialization for this tenant.',
      operator_activation_opt_in: true,
    })

    expect(parsed.operator_activation_opt_in).toBe(true)
  })

  it('exposes the immutable rollout evidence captured by a broker run', () => {
    expect(
      serializeToolBrokerRun({
        id: 'run-1',
        trace_id: 'trace-1',
        capability_id: 'opportunity.research',
        capability_version: '1.0.0',
        status: 'completed',
        coverage_json: {},
        metrics_json: {},
        policy_decision_json: {
          rollout: {
            schema: 'sara.toolbroker.effective-rollout.v1',
            stage: 'canary',
            decision_id: 'decision-1',
            execution_allowed: true,
          },
        },
      }).rollout
    ).toEqual({
      schema: 'sara.toolbroker.effective-rollout.v1',
      stage: 'canary',
      decision_id: 'decision-1',
      execution_allowed: true,
    })
  })

  it('omits internal source authorization from the user-visible execution snapshot', () => {
    expect(
      serializeToolBrokerRun({
        id: 'run-1',
        trace_id: 'trace-1',
        capability_id: 'moco.invoice.latest_n',
        capability_version: '1.0.0',
        execution_snapshot_json: {
          capability_graph: { graph_hash: 'graph-hash' },
          normalized_input: { limit: 10 },
          source_authorization: {
            connector_credential_api_key_id: 'credential-secret-id',
            mailbox_id: 'mailbox-secret-id',
          },
        },
      }).execution_snapshot
    ).toEqual({
      capability_graph: { graph_hash: 'graph-hash' },
      normalized_input: { limit: 10 },
    })
  })

  it('builds an admin-safe capability rollout summary from graph and evaluation state', () => {
    const summary = buildToolBrokerRolloutSummary({
      capabilities: [
        {
          available: true,
          unavailable_reason: null,
          connection: { id: 'connection-1', display_name: 'MOCO', status: 'connected' },
          resource: { id: 'resource-1', resource_key: 'invoices', display_name: 'Invoices' },
          rollout: { stage: 'canary', execution_allowed: true },
          card: {
            id: 'moco.invoice.latest_n',
            version: '1.0.0',
            provider: 'moco',
            adapter: { id: 'moco.invoice.latest_n', version: '1.0.0' },
          },
        },
      ],
      scorecards: [
        {
          id: 'scorecard-1',
          capability_id: 'moco.invoice.latest_n',
          capability_version: '1.0.0',
          status: 'passed',
          sample_size: 3,
          critical_regression_count: 0,
          created_at: new Date('2026-07-10T10:00:00.000Z'),
        },
      ],
      evalRuns: [
        {
          id: 'eval-1',
          capability_id: 'moco.invoice.latest_n',
          capability_version: '1.0.0',
          mode: 'live_smoke',
          status: 'completed',
          verdict: 'passed',
          broker_run_id: 'broker-1',
          created_at: new Date('2026-07-10T10:01:00.000Z'),
          completed_at: new Date('2026-07-10T10:01:01.000Z'),
        },
      ],
    })

    expect(summary).toEqual([
      expect.objectContaining({
        capability: expect.objectContaining({ id: 'moco.invoice.latest_n', available: true }),
        rollout: { stage: 'canary', execution_allowed: true },
        latest_scorecard: expect.objectContaining({ id: 'scorecard-1', sample_size: 3 }),
        latest_live_smoke: expect.objectContaining({ id: 'eval-1', broker_run_id: 'broker-1' }),
      }),
    ])
  })
})

describe('Tool Broker evaluation inspection routes', () => {
  it('restricts evaluation evidence to tenant or platform administrators', () => {
    expect(canInspectToolBrokerEvaluations({ tenantRole: 'admin' })).toBe(true)
    expect(canInspectToolBrokerEvaluations({ isPlatformAdmin: true })).toBe(true)
    expect(canInspectToolBrokerEvaluations({ tenantRole: 'member' })).toBe(false)
  })

  it('normalizes bounded evaluation-run filters', () => {
    expect(
      toolBrokerEvalRunListQuerySchema.parse({
        capability_id: 'moco.invoice.latest_n',
        capability_version: '1.0.0',
        status: 'completed',
        mode: 'replay',
        limit: '25',
        offset: '10',
      })
    ).toEqual({
      capability_id: 'moco.invoice.latest_n',
      capability_version: '1.0.0',
      status: 'completed',
      mode: 'replay',
      limit: 25,
      offset: 10,
    })
    expect(() => toolBrokerEvalRunListQuerySchema.parse({ limit: 101 })).toThrow()
  })

  it('accepts only canonical scorecard states', () => {
    expect(toolBrokerScorecardListQuerySchema.parse({ status: 'passed' })).toMatchObject({
      status: 'passed',
      limit: 50,
      offset: 0,
    })
    expect(() => toolBrokerScorecardListQuerySchema.parse({ status: 'promoted' })).toThrow()
  })
})
