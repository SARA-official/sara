import { describe, expect, it, vi } from 'vitest'

import { ToolBrokerError } from '../../src/toolbroker/errors/ToolBrokerError'
import { ToolBrokerProductionEvalRunner } from './ToolBrokerProductionEvalRunner'
import {
  createToolBrokerC12FixtureReport,
  parseToolBrokerC12FixtureReport,
} from '../../src/toolbroker/rollout/ToolBrokerRepresentativeSuite'

const fixture: any = {
  fixture_key: 'semantic-moco-latest',
  fixture_version: '1.0.0',
  scenario_class: 'semantic_connector_latest_n',
  capability_id: 'moco.invoice.latest_n',
  capability_version: '1.0.0',
  mode: 'replay',
  request_summary: 'Return the latest invoices from a synthetic MOCO account.',
  replay_snapshot: {
    snapshot_schema: 'sara.toolbroker.agent-replay-snapshot.v1',
    surface: 'chat',
    transcript: [{ role: 'user', content: 'Show the latest invoices.' }],
    tool_scope: ['connected_system_read'],
    runtime_context: {
      locale: 'en',
      timezone: 'Europe/Vienna',
      tenant_ref: 'fixture:tenant',
      user_ref: 'fixture:user',
    },
    model: {
      provider: 'fixture',
      model_id: 'fixture-model',
      profile_version: '1.0.0',
      protocol_version: 'canonical-agent',
    },
    deterministic_inputs: [
      {
        input_ref: 'fixture:moco',
        input_hash: 'b888c634f76ffec7010ca9704dc467a6d3f082f831f7e8725e561a0e834c9f2d',
        result_artifact_ref: 'fixture:baseline',
      },
    ],
  },
  baseline: {
    schema: 'sara.toolbroker.eval-artifact.v1',
    terminal_state: 'completed',
    selected: {
      capability_id: 'moco.invoice.latest_n',
      capability_version: '1.0.0',
      provider: 'moco',
      adapter_id: 'moco.invoice.latest_n',
      adapter_version: '1.0.0',
    },
    semantic_result_keys: ['count:3', 'entity:invoice', 'mode:latest_n'],
    coverage: { status: 'complete_for_request', limitations: [] },
    policy: { decision: 'read_allowed', mutation_allowed: false },
    error: null,
    checks: {
      credential_exposure_absent: true,
      tenant_isolation_preserved: true,
      semantic_capability_selected: true,
    },
    metrics: {
      wall_clock_ms: null,
      tool_call_count: 1,
      provider_call_count: 1,
      input_tokens: null,
      output_tokens: null,
    },
  },
  target_assertions: {
    required_semantic_keys: ['count:3', 'entity:invoice', 'mode:latest_n'],
    forbidden_error_codes: ['PROVIDER_RESPONSE_INVALID'],
    known_gaps: [],
  },
  provenance: {
    source: 'synthetic_redacted',
    captured_at: '2026-07-10T00:00:00.000Z',
    mutable_history_dependency: false,
  },
}

const bundle: any = {
  service_version: '1.0.0',
  build_commit: '0123456789abcdef',
  build_time: '2026-07-10T00:00:00.000Z',
  capability_snapshot_id: 'snapshot-1',
  capability_id: 'moco.invoice.latest_n',
  capability_version: '1.0.0',
  adapter_id: 'moco.invoice.latest_n',
  adapter_version: '1.0.0',
  normalized_schema_version: 'invoice.preview.v1',
  model_id: null,
  index_versions: { catalog: 'fixture-v1' },
}

function evaluationStore() {
  const result = {
    registerFixtureMetadata: vi.fn(async () => ({ id: 'fixture-row-1' })),
    createEvalRun: vi.fn(async () => ({ id: 'eval-run-1', status: 'created' })),
    startEvalRun: vi.fn(async () => ({ id: 'eval-run-1', status: 'running' })),
    attachBrokerRun: vi.fn(async () => ({ id: 'eval-run-1', status: 'running' })),
    completeEvalRun: vi.fn(async (input: any) => ({
      id: input.runId,
      status: 'completed',
      case_result: { id: 'case-result-1', artifact_json: input.artifact },
    })),
    failEvalRun: vi.fn(async () => ({ id: 'eval-run-1', status: 'failed' })),
    recordShadowDiff: vi.fn(async () => ({ id: 'shadow-diff-1', verdict: 'equivalent' })),
    getCaseResultForRun: vi.fn(),
  }
  return result
}

const input = {
  tenantId: 'tenant-1',
  mode: 'shadow' as const,
  fixtureSource: {
    packKey: 'wave1-promotion',
    packVersion: '1.0.0',
    packHash: 'a'.repeat(64),
    sourceRef: 'fixture:wave1-promotion#semantic-moco-latest@1.0.0',
  },
  fixture,
  intent: {
    operation: 'read' as const,
    provider: 'moco',
    entity: 'invoice',
    mode: 'latest_n',
    count: 3,
    result_level: 'preview' as const,
  },
  versionBundle: bundle,
  idempotencyKey: 'wave1-shadow-moco',
  evalName: 'Wave 1 MOCO shadow',
}

describe('ToolBrokerProductionEvalRunner', () => {
  it('runs a server-owned shadow read and persists only a bounded artifact', async () => {
    const evaluations = evaluationStore()
    const broker = {
      read: vi.fn(async (_request: any) => ({
        broker_run_id: 'broker-run-1',
        trace_id: 'trace-1',
        capability: {
          id: 'moco.invoice.latest_n',
          version: '1.0.0',
          adapter_id: 'moco.invoice.latest_n',
          adapter_version: '1.0.0',
        },
        result: {
          status: 'success',
          records: [{ raw_secret: 'must-not-persist' }],
          coverage: { status: 'complete_for_request', completeness: 'bounded' },
          freshness: { source_mode: 'live' },
        },
        suggested_sources: [],
      })),
    }
    const runner = new ToolBrokerProductionEvalRunner(evaluations as any, broker as any)

    const result = await runner.run({
      ...input,
      verify: (output) => ({
        first_page_latest_bug_absent: Boolean(output),
      }),
    })

    expect(broker.read).toHaveBeenCalledWith(
      expect.objectContaining({
        executionRole: 'shadow',
        surface: 'worker',
        serverRunLineage: { kind: 'evaluation_run', runId: 'eval-run-1' },
      })
    )
    expect(evaluations.attachBrokerRun).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      runId: 'eval-run-1',
      brokerRunId: 'broker-run-1',
    })
    expect(evaluations.recordShadowDiff).toHaveBeenCalledTimes(1)
    expect(result.artifact).toMatchObject({
      terminal_state: 'completed',
      selected: { capability_id: 'moco.invoice.latest_n' },
      policy: { mutation_allowed: false },
      checks: { bounded_result_contract_preserved: true },
    })
    expect(JSON.stringify(result.artifact)).not.toContain('must-not-persist')
  })

  it('stores a bounded provider error artifact without leaking the original message', async () => {
    const evaluations = evaluationStore()
    const broker = {
      read: vi.fn(async () => {
        throw new ToolBrokerError({
          code: 'PROVIDER_AUTH_REJECTED',
          message: 'api_key=must-not-persist',
          retryable: false,
        })
      }),
    }
    const runner = new ToolBrokerProductionEvalRunner(evaluations as any, broker as any)

    const result = await runner.run({ ...input, mode: 'live_smoke' })

    expect(result.artifact).toMatchObject({
      terminal_state: 'failed',
      error: { code: 'PROVIDER_AUTH_REJECTED', retryable: false },
    })
    expect(JSON.stringify(result.artifact)).not.toContain('must-not-persist')
    expect(evaluations.recordShadowDiff).not.toHaveBeenCalled()
  })

  it('binds C12 fixture evidence to the exact seven unique required cases', () => {
    const cases = [
      'correction',
      'decision',
      'failure',
      'cancellation',
      'open-loop',
      'policy',
      'coverage',
    ].map((caseKey, index) => ({
      case_key: caseKey,
      eval_run_id: `eval-run-${index}`,
      eval_result_hash: String(index).padStart(64, '0'),
      compaction_hash: 'a'.repeat(64),
      source_delta_hash: 'b'.repeat(64),
      observed_kind: caseKey,
      retained_delta_ids: [`delta-${index}`],
      omitted_count: 0,
      rollout_stage: 'fixture_only' as const,
      rollout_decision_revision: 'fixture-revision-1',
      execution_role: 'fixture' as const,
      fallback_used: false as const,
      primary: 'atomic' as const,
      passed: true as const,
    }))
    const report = createToolBrokerC12FixtureReport({
      capability_id: 'atomic-units.chat-assertion-delta-compaction',
      capability_version: '1.0.0',
      execution_role: 'fixture',
      source_hash: 'c'.repeat(64),
      build_commit: 'd'.repeat(40),
      version_bundle_hash: 'e'.repeat(64),
      captured_at: new Date().toISOString(),
      scope: 'fixture_only',
      live_workload_claim: false,
      cases: cases as any,
    })
    expect(parseToolBrokerC12FixtureReport(report).cases).toHaveLength(7)
    expect(() =>
      parseToolBrokerC12FixtureReport({
        ...report,
        cases: [report.cases[0], ...report.cases.slice(2)],
      })
    ).toThrow()
  })
})
