import { executeCanonicalAgentTool } from '../../../../src/ai-employees/canonical/tools/executor/index'
import { createCanonicalAgentFixtureReplayContext } from '../../../../src/ai-employees/canonical/tools/executor/shared'
import { CANONICAL_AGENT_FIXTURE_REPLAY_RESULT_SCHEMA } from '../../../../src/ai-employees/canonical/tools/executor/fixtureReplayTools'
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
  runToolBrokerReplayPack,
  type ToolBrokerReplayExecutionContext,
  type ToolBrokerReplayExecutor,
  type ToolBrokerReplaySummary,
} from '../../../toolbroker/ToolBrokerEvalRunner'
import {
  toolBrokerEvalArtifactSchema,
  toolBrokerReplayExecutionObservationSchema,
  type ToolBrokerBaselineFixture,
  type ToolBrokerEvalArtifact,
  type ToolBrokerReplayExecutionPack,
} from '../../../../src/toolbroker/rollout/types'

export const CANONICAL_AGENT_TOOL_BROKER_REPLAY_REPORT_SCHEMA =
  'sara.toolbroker.canonical-agent-replay-report.v1' as const

const FIXTURE_TENANT_ID = '00000000-0000-4000-8000-000000000001'
const FIXTURE_AGENT_ID = '00000000-0000-4000-8000-000000000002'
const FIXTURE_USER_ID = '00000000-0000-4000-8000-000000000003'

interface CanonicalAgentFixtureReplayResult {
  schema: typeof CANONICAL_AGENT_FIXTURE_REPLAY_RESULT_SCHEMA
  fixture_key: string
  fixture_version: string
  fixture_hash: string
  deterministic_input_hash: string
  tool_name: string
  observation: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseFixtureReplayResult(raw: string): CanonicalAgentFixtureReplayResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('Canonical-agent fixture replay did not return a JSON result.')
  }
  if (!isRecord(parsed) || parsed.schema !== CANONICAL_AGENT_FIXTURE_REPLAY_RESULT_SCHEMA) {
    throw new Error(
      'Canonical-agent fixture replay did not return the expected replay result envelope.'
    )
  }
  if (
    typeof parsed.fixture_key !== 'string' ||
    typeof parsed.fixture_version !== 'string' ||
    typeof parsed.fixture_hash !== 'string' ||
    typeof parsed.deterministic_input_hash !== 'string' ||
    typeof parsed.tool_name !== 'string'
  ) {
    throw new Error(
      'Canonical-agent fixture replay result is missing its immutable identity fields.'
    )
  }
  return parsed as CanonicalAgentFixtureReplayResult
}

function resolveCanonicalAgentToolName(toolName: string): CanonicalAgentToolName {
  if (!Object.prototype.hasOwnProperty.call(canonicalAgentToolSchemas, toolName)) {
    throw new Error(`Replay execution references an unknown Canonical-agent tool: ${toolName}.`)
  }
  return toolName as CanonicalAgentToolName
}

function assertReplayScope(
  fixture: ToolBrokerBaselineFixture,
  toolName: CanonicalAgentToolName
): void {
  if (!fixture.replay_snapshot.tool_scope.includes(toolName)) {
    throw new Error(
      `Replay fixture ${fixture.fixture_key}@${fixture.fixture_version} dispatches ${toolName} outside its locked tool scope.`
    )
  }
  const sourceTools = new Set(getCanonicalAgentToolNamesForSource(fixture.replay_snapshot.surface))
  if (!sourceTools.has(toolName as never)) {
    throw new Error(
      `Replay fixture ${fixture.fixture_key}@${fixture.fixture_version} dispatches ${toolName} outside the ${fixture.replay_snapshot.surface} Canonical-agent surface.`
    )
  }
}

export interface CanonicalAgentToolBrokerReplayExecutorOptions {
  executionPack?: ToolBrokerReplayExecutionPack
  now?: () => number
}

/**
 * Executes a locked, synthetic replay through the canonical Canonical-agent tool
 * schema and dispatch path. The special fixture adapter is in-process only;
 * it supplies a bounded observation while prohibiting network and persistence.
 * This validates the real harness boundary without making an external provider
 * or a mutable tenant corpus part of a baseline run.
 */
export class CanonicalAgentToolBrokerReplayExecutor {
  private readonly now: () => number

  constructor(
    private readonly executionPack: ToolBrokerReplayExecutionPack,
    options?: CanonicalAgentToolBrokerReplayExecutorOptions
  ) {
    this.now = options?.now ?? Date.now
  }

  async execute(
    fixture: ToolBrokerBaselineFixture,
    context: ToolBrokerReplayExecutionContext
  ): Promise<ToolBrokerEvalArtifact> {
    if (context.execution_role !== 'fixture') {
      throw new Error('Canonical-agent replay executor only accepts fixture execution.')
    }
    if (context.network_access !== 'forbidden' || context.persistence !== 'forbidden') {
      throw new Error(
        'Canonical-agent replay executor requires network and persistence to be forbidden.'
      )
    }
    const fixtureHash = hashToolBrokerBaselineFixture(fixture)
    if (context.fixture_hash !== fixtureHash) {
      throw new Error(
        'Canonical-agent replay fixture hash does not match the immutable baseline fixture.'
      )
    }

    const executionFixture = findReplayExecutionFixture(
      this.executionPack,
      fixture.fixture_key,
      fixture.fixture_version
    )
    if (!executionFixture) {
      throw new Error(
        `No locked Canonical-agent replay execution fixture exists for ${fixture.fixture_key}@${fixture.fixture_version}.`
      )
    }
    const deterministicInputHash = fixture.replay_snapshot.deterministic_inputs[0]?.input_hash
    if (
      !deterministicInputHash ||
      executionFixture.deterministic_input_hash !== deterministicInputHash ||
      context.deterministic_input_hash !== deterministicInputHash
    ) {
      throw new Error(
        'Canonical-agent replay deterministic input does not match the immutable fixture.'
      )
    }

    const toolName = resolveCanonicalAgentToolName(executionFixture.tool_name)
    assertReplayScope(fixture, toolName)
    const startedAt = this.now()
    const raw = await executeCanonicalAgentTool(
      {
        tenantId: FIXTURE_TENANT_ID,
        userId: FIXTURE_USER_ID,
        agentId: FIXTURE_AGENT_ID,
        toolName,
        payload: structuredClone(executionFixture.tool_payload),
        fixtureReplay: createCanonicalAgentFixtureReplayContext({
          schema: 'sara.canonical-agent.fixture-replay.v1',
          fixture_key: fixture.fixture_key,
          fixture_version: fixture.fixture_version,
          fixture_hash: fixtureHash,
          deterministic_input_hash: deterministicInputHash,
          tool_name: toolName,
          network_access: 'forbidden',
          persistence: 'forbidden',
          observation: structuredClone(executionFixture.observation),
        }),
      },
      {} as any
    )
    const finishedAt = this.now()
    const result = parseFixtureReplayResult(raw)
    if (
      result.fixture_key !== fixture.fixture_key ||
      result.fixture_version !== fixture.fixture_version ||
      result.fixture_hash !== fixtureHash ||
      result.deterministic_input_hash !== deterministicInputHash ||
      result.tool_name !== toolName
    ) {
      throw new Error(
        'Canonical-agent replay result identity does not match the requested fixture execution.'
      )
    }

    const observation = toolBrokerReplayExecutionObservationSchema.parse(result.observation)
    return toolBrokerEvalArtifactSchema.parse({
      schema: 'sara.toolbroker.eval-artifact.v1',
      terminal_state: observation.terminal_state,
      selected: observation.selected,
      semantic_result_keys: observation.semantic_result_keys,
      coverage: observation.coverage,
      policy: observation.policy,
      error: observation.error,
      checks: observation.checks,
      metrics: {
        wall_clock_ms: Math.max(0, Math.round(finishedAt - startedAt)),
        tool_call_count: 1,
        provider_call_count: observation.provider_call_count,
        input_tokens: null,
        output_tokens: null,
      },
    })
  }
}

export async function createCanonicalAgentToolBrokerReplayExecutor(
  options?: CanonicalAgentToolBrokerReplayExecutorOptions
): Promise<ToolBrokerReplayExecutor> {
  const executionPack =
    options?.executionPack ?? (await loadCurrentCanonicalAgentReplayExecutionPack()).pack
  const executor = new CanonicalAgentToolBrokerReplayExecutor(executionPack, options)
  return executor.execute.bind(executor)
}

export interface CanonicalAgentToolBrokerReplayReport {
  schema: typeof CANONICAL_AGENT_TOOL_BROKER_REPLAY_REPORT_SCHEMA
  execution_boundary: 'canonical-agent-tool-dispatch'
  measurement_scope: 'controlled_fixture_replay'
  network_access: 'forbidden'
  persistence: 'forbidden'
  quality_metrics: {
    labelled_precision: null
    labelled_recall: null
    reason: 'The locked M0 fixtures assert behavior and safety invariants, not labelled relevance outcomes.'
  }
  baseline_pack: {
    key: string
    version: string
    hash: string
  }
  execution_pack: {
    key: string
    version: string
    hash: string
  }
  summary: Pick<ToolBrokerReplaySummary, 'total' | 'passed' | 'critical_regressions'>
  cases: Array<{
    fixture_key: string
    fixture_version: string
    capability_id: string
    capability_version: string
    verdict: string
    critical_regression: boolean
    wall_clock_ms: number | null
    tool_call_count: number | null
    provider_call_count: number | null
    input_tokens: number | null
    output_tokens: number | null
    failure_class: string | null
  }>
}

export async function runCanonicalAgentToolBrokerBaselineReplay(input?: {
  fixtureKeys?: string[]
  now?: () => number
}): Promise<CanonicalAgentToolBrokerReplayReport> {
  const [{ pack: baselinePack, content_hash: baselineHash }, execution] = await Promise.all([
    loadToolBrokerBaselinePack(),
    loadCurrentCanonicalAgentReplayExecutionPack(),
  ])
  const execute = await createCanonicalAgentToolBrokerReplayExecutor({
    executionPack: execution.pack,
    now: input?.now,
  })
  const summary = await runToolBrokerReplayPack({ execute, fixtureKeys: input?.fixtureKeys })

  return {
    schema: CANONICAL_AGENT_TOOL_BROKER_REPLAY_REPORT_SCHEMA,
    execution_boundary: 'canonical-agent-tool-dispatch',
    measurement_scope: 'controlled_fixture_replay',
    network_access: 'forbidden',
    persistence: 'forbidden',
    quality_metrics: {
      labelled_precision: null,
      labelled_recall: null,
      reason:
        'The locked M0 fixtures assert behavior and safety invariants, not labelled relevance outcomes.',
    },
    baseline_pack: {
      key: baselinePack.pack_key,
      version: baselinePack.pack_version,
      hash: baselineHash,
    },
    execution_pack: {
      key: execution.pack.pack_key,
      version: execution.pack.pack_version,
      hash: execution.content_hash,
    },
    summary: {
      total: summary.total,
      passed: summary.passed,
      critical_regressions: summary.critical_regressions,
    },
    cases: summary.results.map((result) => ({
      fixture_key: result.fixture_key,
      fixture_version: result.fixture_version,
      capability_id: result.capability_id,
      capability_version: result.capability_version,
      verdict: result.diff.verdict,
      critical_regression: result.diff.critical_regression,
      wall_clock_ms: result.candidate.metrics.wall_clock_ms,
      tool_call_count: result.candidate.metrics.tool_call_count,
      provider_call_count: result.candidate.metrics.provider_call_count,
      input_tokens: result.candidate.metrics.input_tokens,
      output_tokens: result.candidate.metrics.output_tokens,
      failure_class: result.candidate.error?.code ?? null,
    })),
  }
}
