import { describe, expect, it, vi } from 'vitest'

import { ToolBrokerWave1PromotionRunner } from './ToolBrokerWave1PromotionRunner'
import { TOOL_BROKER_C12_FIXTURE_CASES } from '../../src/toolbroker/rollout/ToolBrokerPromotionPolicyRegistry'
import { loadToolBrokerWave1PromotionFixtures } from './Wave1PromotionFixtureRegistry'

const fixtures: any = {
  pack: {
    pack_key: 'tool-broker-wave1-promotion',
    pack_version: '1.0.0',
    fixtures: [
      {
        fixture_key: 'wave1-moco-invoice-latest',
        fixture_version: '1.0.0',
        capability_id: 'moco.invoice.latest_n',
        capability_version: '1.0.0',
      },
    ],
  },
  pack_hash: 'a'.repeat(64),
  execution_pack: {
    fixtures: [
      {
        fixture_key: 'wave1-moco-invoice-latest',
        fixture_version: '1.0.0',
        tool_name: 'connected_system_read',
        tool_payload: {
          operation: 'read',
          provider: 'moco',
          entity: 'invoice',
          mode: 'latest_n',
          count: 1,
          result_level: 'preview',
        },
      },
    ],
  },
  execution_pack_hash: 'b'.repeat(64),
}

const snapshot: any = {
  reference: {
    id: '11111111-1111-4111-8111-111111111111',
    schema: 'sara.toolbroker.capability-graph.v1',
    graph_hash: 'c'.repeat(64),
    manifest_hash: 'd'.repeat(64),
  },
  snapshot: {
    capabilities: [
      {
        available: false,
        card: {
          id: 'moco.invoice.latest_n',
          version: '1.0.0',
          adapter: { id: 'moco.invoice.latest_n', version: '1.0.0' },
          normalized_schema_version: 'invoice.preview.v1',
        },
      },
    ],
  },
}

const immutableBuild = () => ({
  service_version: '1.0.0',
  build_commit: '1234567890abcdef1234567890abcdef12345678',
  build_time: '2026-10-05T00:00:00.000Z',
  build_dirty: false,
  capability_registry_digest: 'registry-digest',
  metadata_source: 'bundle_manifest' as const,
})

describe('ToolBrokerWave1PromotionRunner', () => {
  it('uses locked fixtures, a current version bundle, and a server-owned mode without promotion', async () => {
    const production = {
      run: vi.fn(async (_input: any) => ({
        evalRun: { id: 'eval-1', verdict: 'passed' },
        brokerRunId: 'broker-1',
        artifact: { error: null },
        caseResult: { failures_json: [] },
      })),
    }
    const evaluations = { createCapabilityScorecard: vi.fn() }
    const runner = new ToolBrokerWave1PromotionRunner(
      { getCurrentSnapshot: vi.fn(async () => snapshot) } as any,
      production as any,
      evaluations as any,
      async () => fixtures
    )

    const result = await runner.run({
      tenantId: 'tenant-1',
      mode: 'shadow',
      idempotencyKey: 'operator-run-1',
      connectionIdsByCapability: { 'moco.invoice.latest_n@1.0.0': 'connection-1' },
    })

    expect(production.run).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'shadow',
        intent: expect.objectContaining({ connection_id: 'connection-1' }),
        versionBundle: expect.objectContaining({
          capability_snapshot_id: snapshot.reference.id,
          capability_id: 'moco.invoice.latest_n',
          adapter_id: 'moco.invoice.latest_n',
        }),
      })
    )
    expect(evaluations.createCapabilityScorecard).not.toHaveBeenCalled()
    expect(result.cases).toEqual([
      expect.objectContaining({
        eval_run_id: 'eval-1',
        broker_run_id: 'broker-1',
        verdict: 'passed',
        failure_codes: [],
      }),
    ])
  })

  it('does not create scorecards from a live-smoke execution', async () => {
    const runner = new ToolBrokerWave1PromotionRunner(
      { getCurrentSnapshot: vi.fn(async () => snapshot) } as any,
      { run: vi.fn() } as any,
      { createCapabilityScorecard: vi.fn() } as any,
      async () => fixtures
    )

    await expect(
      runner.run({
        tenantId: 'tenant-1',
        mode: 'live_smoke',
        idempotencyKey: 'operator-run-2',
        createScorecards: true,
      })
    ).rejects.toThrow(/shadow/i)
  })

  it('rejects scorecard work before provider or eval calls when build provenance is dirty', async () => {
    const graph = { getCurrentSnapshot: vi.fn() }
    const production = { run: vi.fn() }
    const evaluations = { createCapabilityScorecard: vi.fn() }
    const runner = new ToolBrokerWave1PromotionRunner(
      graph as any,
      production as any,
      evaluations as any,
      async () => fixtures,
      () => ({
        service_version: '1.0.0',
        build_commit: 'unknown',
        build_time: null,
        build_dirty: true,
        capability_registry_digest: 'digest',
        metadata_source: 'unknown',
      })
    )

    await expect(
      runner.run({
        tenantId: 'tenant-1',
        mode: 'shadow',
        idempotencyKey: 'dirty-build',
        createScorecards: true,
      })
    ).rejects.toThrow(/clean immutable production build manifest/i)
    expect(graph.getCurrentSnapshot).not.toHaveBeenCalled()
    expect(production.run).not.toHaveBeenCalled()
    expect(evaluations.createCapabilityScorecard).not.toHaveBeenCalled()
  })

  it('reports a graph-missing capability as blocked instead of guessing a provider route', async () => {
    const runner = new ToolBrokerWave1PromotionRunner(
      {
        getCurrentSnapshot: vi.fn(async () => ({ ...snapshot, snapshot: { capabilities: [] } })),
      } as any,
      { run: vi.fn() } as any,
      { createCapabilityScorecard: vi.fn() } as any,
      async () => fixtures
    )

    const result = await runner.run({
      tenantId: 'tenant-1',
      mode: 'shadow',
      idempotencyKey: 'operator-run-3',
    })

    expect(result.cases).toEqual([
      expect.objectContaining({
        status: 'blocked',
        error_code: 'CAPABILITY_NOT_IN_SNAPSHOT',
        failure_codes: ['CAPABILITY_NOT_IN_SNAPSHOT'],
      }),
    ])
  })

  it('executes only the fixed C12 set against a tenant-scoped completed runtime anchor', async () => {
    const c12Snapshot = {
      ...snapshot,
      snapshot: {
        ...snapshot.snapshot,
        capabilities: snapshot.snapshot.capabilities.filter(
          (candidate: any) => candidate.card.id !== 'atomic-units.chat-assertion-delta-compaction'
        ),
      },
    }
    const production = {
      run: vi.fn(),
      runC12FixtureSet: vi.fn(async (input: any) => ({
        runs: input.cases.map((item: any, index: number) => ({
          evalRun: { id: `eval-${index}`, status: 'completed', verdict: 'passed' },
          brokerRunId: null,
          artifact: { error: null },
          caseResult: { failures_json: [] },
        })),
        report: {
          artifact_hash: 'a'.repeat(64),
          cases: input.cases.map((_item: any, index: number) => ({
            case_key: input.cases[index].caseKey,
            eval_run_id: `eval-${index}`,
            rollout_decision_revision: `revision-${index}`,
          })),
        },
        scorecard: { id: 'scorecard-1', status: 'passed' },
      })),
    }
    const anchors = {
      getAnchor: vi.fn(async () => ({
        session_status: 'completed',
        session_decision_state: null,
        active_run_id: null,
        run_decision_state: 'done_candidate',
        run_stop_reason: 'completed',
        run_finished_at: new Date('2026-10-04T20:00:00Z'),
        run_error: false,
      })),
    }
    const runner = new ToolBrokerWave1PromotionRunner(
      { getCurrentSnapshot: vi.fn(async () => c12Snapshot) } as any,
      production as any,
      { createCapabilityScorecard: vi.fn() } as any,
      loadToolBrokerWave1PromotionFixtures,
      immutableBuild,
      anchors
    )

    const result = await runner.run({
      tenantId: 'owner-tenant',
      mode: 'shadow',
      idempotencyKey: 'c12-fixture-run-1',
      c12FixtureAnchor: {
        sessionId: 'session-1',
        sourceRunId: 'source-run-1',
      },
    })

    expect(anchors.getAnchor).toHaveBeenCalledWith({
      tenantId: 'owner-tenant',
      sessionId: 'session-1',
      sourceRunId: 'source-run-1',
    })
    const c12Input = production.runC12FixtureSet.mock.calls[0][0]
    expect(c12Snapshot.snapshot.capabilities).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          card: expect.objectContaining({
            id: 'atomic-units.chat-assertion-delta-compaction',
          }),
        }),
      ])
    )
    expect(c12Input.versionBundle).toMatchObject({
      capability_snapshot_id: c12Snapshot.reference.id,
      capability_snapshot_hash: c12Snapshot.reference.graph_hash,
      capability_id: 'atomic-units.chat-assertion-delta-compaction',
      capability_version: '1.0.0',
      adapter_id: null,
      adapter_version: null,
      manifest_id: null,
      manifest_version: null,
      manifest_hash: null,
      normalized_schema_version: null,
      service_version: immutableBuild().service_version,
      build_commit: immutableBuild().build_commit,
      build_time: immutableBuild().build_time,
    })
    expect(c12Input.cases).toHaveLength(7)
    expect(new Set(c12Input.cases.map((item: any) => item.caseKey)).size).toBe(7)
    expect(new Set(c12Input.cases.map((item: any) => item.sourceRunId))).toEqual(
      new Set(['source-run-1'])
    )
    expect(c12Input.cases.every((item: any) => item.messages.length === 0)).toBe(true)
    expect(
      c12Input.cases.every((item: any) => item.fixture.provenance.source === 'synthetic_redacted')
    ).toBe(true)
    expect(result.c12_fixture).toMatchObject({
      scope: 'fixture_only',
      live_workload_claim: false,
      execution_role: 'fixture',
      runtime_anchor_session_id: 'session-1',
      runtime_anchor_source_run_id: 'source-run-1',
      scorecard_status: 'passed',
    })
    expect(result.c12_fixture?.rollout_decision_revisions).toEqual(
      TOOL_BROKER_C12_FIXTURE_CASES.map((caseKey, index) => ({
        case_key: caseKey,
        revision: `revision-${index}`,
      }))
    )
    expect(production.run).not.toHaveBeenCalled()
  })

  it('rejects a missing, cross-tenant, or incomplete runtime anchor before fixture evaluation', async () => {
    const production = { run: vi.fn(), runC12FixtureSet: vi.fn() }
    const graph = { getCurrentSnapshot: vi.fn() }
    const anchors = { getAnchor: vi.fn(async (): Promise<any> => null) }
    const runner = new ToolBrokerWave1PromotionRunner(
      graph as any,
      production as any,
      { createCapabilityScorecard: vi.fn() } as any,
      async () => fixtures,
      immutableBuild,
      anchors
    )
    await expect(
      runner.run({
        tenantId: 'tenant-a',
        mode: 'shadow',
        idempotencyKey: 'c12-cross-tenant',
        c12FixtureAnchor: { sessionId: 'session-b', sourceRunId: 'run-b' },
      })
    ).rejects.toThrow('not found for this tenant/session/run')
    expect(graph.getCurrentSnapshot).not.toHaveBeenCalled()
    expect(production.runC12FixtureSet).not.toHaveBeenCalled()

    anchors.getAnchor.mockResolvedValueOnce({
      session_status: 'active',
      session_decision_state: null,
      active_run_id: 'run-in-progress',
      run_decision_state: null,
      run_stop_reason: null,
      run_finished_at: null,
      run_error: false,
    })
    await expect(
      runner.run({
        tenantId: 'tenant-a',
        mode: 'shadow',
        idempotencyKey: 'c12-incomplete-anchor',
        c12FixtureAnchor: { sessionId: 'session-a', sourceRunId: 'run-in-progress' },
      })
    ).rejects.toThrow('must be a completed run')
    expect(graph.getCurrentSnapshot).not.toHaveBeenCalled()
    expect(production.runC12FixtureSet).not.toHaveBeenCalled()
  })
})
