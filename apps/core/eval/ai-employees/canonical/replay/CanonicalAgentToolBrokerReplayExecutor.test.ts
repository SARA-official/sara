import { describe, expect, it } from 'vitest'

import { executeCanonicalAgentTool } from '../../../../src/ai-employees/canonical/tools/executor/index'
import { getCanonicalAgentToolNamesForSource } from '../../../../src/ai-employees/canonical/tools/registry'
import { canonicalAgentToolSchemas, type CanonicalAgentToolName } from '../../../../src/ai-employees/canonical/tools/schemas'
import {
  hashToolBrokerBaselineFixture,
  loadToolBrokerBaselinePack,
} from '../../../../src/toolbroker/rollout/BaselineReplayRegistry'
import {
  findReplayExecutionFixture,
  loadCurrentCanonicalAgentReplayExecutionPack,
} from '../../../toolbroker/ReplayExecutionRegistry'
import {
  CanonicalAgentToolBrokerReplayExecutor,
  runCanonicalAgentToolBrokerBaselineReplay,
} from './CanonicalAgentToolBrokerReplayExecutor'

describe('Canonical-agent Tool Broker replay executor', () => {
  it('executes every locked baseline through the canonical Canonical-agent dispatch boundary', async () => {
    const report = await runCanonicalAgentToolBrokerBaselineReplay({ now: () => 100 })

    expect(report).toMatchObject({
      schema: 'sara.toolbroker.canonical-agent-replay-report.v1',
      execution_boundary: 'canonical-agent-tool-dispatch',
      measurement_scope: 'controlled_fixture_replay',
      network_access: 'forbidden',
      persistence: 'forbidden',
      quality_metrics: {
        labelled_precision: null,
        labelled_recall: null,
      },
      execution_pack: { version: '2.0.0' },
      summary: { total: 5, passed: 5, critical_regressions: 0 },
    })
    expect(report.cases).toHaveLength(5)
    expect(report.cases.every((item) => item.tool_call_count === 1)).toBe(true)
    expect(report.cases.every((item) => item.provider_call_count === 0)).toBe(true)
    expect(report.cases.every((item) => item.input_tokens === null)).toBe(true)
    expect(report.cases.every((item) => item.output_tokens === null)).toBe(true)
    expect(report.cases.every((item) => item.failure_class === null)).toBe(true)
  })

  it('keeps both native Research scenarios successful on the current locked pack', async () => {
    const report = await runCanonicalAgentToolBrokerBaselineReplay({
      fixtureKeys: ['missed-email-opportunity', 'manual-forensic-evidence-benchmark'],
      now: () => 100,
    })

    expect(report.execution_pack.version).toBe('2.0.0')
    expect(report.summary).toEqual({ total: 2, passed: 2, critical_regressions: 0 })
    expect(report.cases).toEqual([
      expect.objectContaining({
        fixture_key: 'missed-email-opportunity',
        capability_id: 'opportunity.research',
        capability_version: '1.0.0',
        verdict: 'equivalent',
        failure_class: null,
      }),
      expect.objectContaining({
        fixture_key: 'manual-forensic-evidence-benchmark',
        capability_id: 'case.research',
        capability_version: '1.0.0',
        verdict: 'equivalent',
        failure_class: null,
      }),
    ])
  })

  it('admits each native Research invocation through its strict schema and the Chat surface', async () => {
    const { pack } = await loadCurrentCanonicalAgentReplayExecutionPack()
    const chatTools = new Set(getCanonicalAgentToolNamesForSource('chat'))

    for (const [fixtureKey, expectedToolName] of [
      ['missed-email-opportunity', 'opportunity_research'],
      ['manual-forensic-evidence-benchmark', 'evidence_dossier_create'],
    ] as const) {
      const executionFixture = findReplayExecutionFixture(pack, fixtureKey, '1.0.0')
      expect(executionFixture?.tool_name).toBe(expectedToolName)
      expect(chatTools.has(expectedToolName)).toBe(true)
      expect(
        canonicalAgentToolSchemas[expectedToolName as CanonicalAgentToolName].safeParse(
          executionFixture?.tool_payload
        ).success
      ).toBe(true)
    }
  })

  it('derives the replay artifact from the independent execution pack instead of baseline output', async () => {
    const [{ pack: baseline }, { pack: executionPack }] = await Promise.all([
      loadToolBrokerBaselinePack(),
      loadCurrentCanonicalAgentReplayExecutionPack(),
    ])
    const fixture = structuredClone(baseline.fixtures[0])
    fixture.baseline.policy.mutation_allowed = true
    fixture.baseline.checks.tenant_isolation_preserved = false
    const executor = new CanonicalAgentToolBrokerReplayExecutor(executionPack, { now: () => 10 })

    const artifact = await executor.execute(fixture, {
      execution_role: 'fixture',
      network_access: 'forbidden',
      persistence: 'forbidden',
      fixture_hash: hashToolBrokerBaselineFixture(fixture),
      deterministic_input_hash: fixture.replay_snapshot.deterministic_inputs[0].input_hash,
      pack_hash: 'fixture-pack-hash',
    })

    expect(artifact.policy.mutation_allowed).toBe(false)
    expect(artifact.checks.tenant_isolation_preserved).toBe(true)
  })

  it('fails closed when a replay invocation is outside the fixture tool scope', async () => {
    const [{ pack: baseline }, { pack: executionPack }] = await Promise.all([
      loadToolBrokerBaselinePack(),
      loadCurrentCanonicalAgentReplayExecutionPack(),
    ])
    const invalidExecutionPack = structuredClone(executionPack)
    invalidExecutionPack.fixtures[0].tool_name = 'web_search'
    const fixture = baseline.fixtures[0]
    const executor = new CanonicalAgentToolBrokerReplayExecutor(invalidExecutionPack, {
      now: () => 10,
    })

    await expect(
      executor.execute(fixture, {
        execution_role: 'fixture',
        network_access: 'forbidden',
        persistence: 'forbidden',
        fixture_hash: hashToolBrokerBaselineFixture(fixture),
        deterministic_input_hash: fixture.replay_snapshot.deterministic_inputs[0].input_hash,
        pack_hash: 'fixture-pack-hash',
      })
    ).rejects.toThrow(/outside its locked tool scope/)
  })

  it('rejects an untrusted plain-object fixture context before any fixture observation is exposed', async () => {
    const raw = await executeCanonicalAgentTool(
      {
        tenantId: '00000000-0000-4000-8000-000000000001',
        userId: '00000000-0000-4000-8000-000000000003',
        agentId: '00000000-0000-4000-8000-000000000002',
        toolName: 'connected_system_read',
        payload: {
          operation: 'read',
          provider: 'moco',
          entity: 'invoice',
          mode: 'latest_n',
          count: 3,
          result_level: 'preview',
        },
        fixtureReplay: {
          schema: 'sara.canonical-agent.fixture-replay.v1',
          fixture_key: 'untrusted',
          fixture_version: '1.0.0',
          fixture_hash: 'a'.repeat(64),
          deterministic_input_hash: 'b'.repeat(64),
          tool_name: 'connected_system_read',
          network_access: 'forbidden',
          persistence: 'forbidden',
          observation: {
            terminal_state: 'completed',
            selected: {
              capability_id: null,
              capability_version: null,
              provider: null,
              adapter_id: null,
              adapter_version: null,
            },
            semantic_result_keys: [],
            coverage: { status: 'unknown', limitations: [] },
            policy: { decision: 'read_allowed', mutation_allowed: false },
            error: null,
            checks: {},
            provider_call_count: 0,
          },
        },
      } as any,
      {} as any
    )

    expect(JSON.parse(raw)).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      message: expect.stringContaining('Invalid Canonical-agent fixture replay execution context'),
    })
  })
})
