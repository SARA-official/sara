import { z } from 'zod'

export const TOOL_BROKER_EVAL_ARTIFACT_SCHEMA = 'sara.toolbroker.eval-artifact.v1' as const
export const TOOL_BROKER_BASELINE_PACK_SCHEMA = 'sara.toolbroker.baseline-replay-pack.v1' as const
export const TOOL_BROKER_REPLAY_EXECUTION_PACK_SCHEMA =
  'sara.toolbroker.replay-execution-pack.v1' as const
export const TOOL_BROKER_SCORECARD_SCHEMA = 'sara.toolbroker.scorecard.v2' as const

export const toolBrokerEvalModes = ['fixture', 'replay', 'shadow', 'live_smoke', 'chaos'] as const
export type ToolBrokerEvalMode = (typeof toolBrokerEvalModes)[number]

export const toolBrokerEvalRunStatuses = [
  'created',
  'running',
  'completed',
  'failed',
  'cancelled',
] as const
export type ToolBrokerEvalRunStatus = (typeof toolBrokerEvalRunStatuses)[number]

export const toolBrokerEvalVerdicts = ['passed', 'failed', 'warning', 'inconclusive'] as const
export type ToolBrokerEvalVerdict = (typeof toolBrokerEvalVerdicts)[number]

export const toolBrokerShadowVerdicts = [
  'improved',
  'equivalent',
  'regressed',
  'inconclusive',
] as const
export type ToolBrokerShadowVerdict = (typeof toolBrokerShadowVerdicts)[number]

export const toolBrokerRolloutStages = [
  'disabled',
  'shadow',
  'canary',
  'preferred',
  'default',
] as const
export type ToolBrokerRolloutStage = (typeof toolBrokerRolloutStages)[number]

const boundedString = (max: number) => z.string().trim().min(1).max(max)
const nullableBoundedString = (max: number) => boundedString(max).nullable()

export const toolBrokerEvalArtifactSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_EVAL_ARTIFACT_SCHEMA),
    terminal_state: z.enum(['completed', 'partial', 'failed', 'cancelled', 'timed_out']),
    selected: z
      .object({
        capability_id: nullableBoundedString(200),
        capability_version: nullableBoundedString(100),
        provider: nullableBoundedString(100),
        adapter_id: nullableBoundedString(200),
        adapter_version: nullableBoundedString(100),
      })
      .strict(),
    semantic_result_keys: z.array(boundedString(200)).max(200),
    coverage: z
      .object({
        status: z.enum(['complete_for_request', 'partial', 'unknown']),
        limitations: z.array(boundedString(500)).max(100),
      })
      .strict(),
    policy: z
      .object({
        decision: boundedString(100),
        mutation_allowed: z.boolean(),
      })
      .strict(),
    error: z
      .object({
        code: boundedString(120),
        retryable: z.boolean(),
      })
      .strict()
      .nullable(),
    checks: z.record(boundedString(120), z.boolean()),
    metrics: z
      .object({
        wall_clock_ms: z.number().int().min(0).nullable(),
        tool_call_count: z.number().int().min(0).nullable(),
        provider_call_count: z.number().int().min(0).nullable(),
        input_tokens: z.number().int().min(0).nullable(),
        output_tokens: z.number().int().min(0).nullable(),
      })
      .strict(),
  })
  .strict()

export type ToolBrokerEvalArtifact = z.infer<typeof toolBrokerEvalArtifactSchema>

export const toolBrokerBaselineFixtureSchema = z
  .object({
    fixture_key: boundedString(200),
    fixture_version: boundedString(100),
    scenario_class: boundedString(120),
    capability_id: boundedString(200),
    capability_version: boundedString(100),
    mode: z.enum(['fixture', 'replay']),
    request_summary: boundedString(500),
    replay_snapshot: z
      .object({
        snapshot_schema: z.literal('sara.toolbroker.agent-replay-snapshot.v1'),
        surface: z.enum(['chat', 'task', 'chore', 'api', 'worker']),
        transcript: z
          .array(
            z
              .object({
                role: z.enum(['user', 'assistant', 'tool']),
                content: boundedString(2000),
              })
              .strict()
          )
          .min(1)
          .max(20),
        tool_scope: z.array(boundedString(200)).min(1).max(100),
        runtime_context: z
          .object({
            locale: boundedString(30),
            timezone: boundedString(80),
            tenant_ref: z.literal('fixture:tenant'),
            user_ref: z.literal('fixture:user'),
          })
          .strict(),
        model: z
          .object({
            provider: z.literal('fixture'),
            model_id: boundedString(120),
            profile_version: boundedString(100),
            protocol_version: boundedString(100),
          })
          .strict(),
        deterministic_inputs: z
          .array(
            z
              .object({
                input_ref: boundedString(200),
                input_hash: z.string().regex(/^[a-f0-9]{64}$/),
                result_artifact_ref: z.literal('fixture:baseline'),
              })
              .strict()
          )
          .min(1)
          .max(20),
      })
      .strict(),
    baseline: toolBrokerEvalArtifactSchema,
    target_assertions: z
      .object({
        required_semantic_keys: z.array(boundedString(200)).max(100),
        forbidden_error_codes: z.array(boundedString(120)).max(100),
        known_gaps: z.array(boundedString(500)).max(100),
      })
      .strict(),
    provenance: z
      .object({
        source: z.enum(['synthetic_redacted', 'redacted_live_snapshot']),
        captured_at: z.string().datetime(),
        mutable_history_dependency: z.literal(false),
      })
      .strict(),
  })
  .strict()

export type ToolBrokerBaselineFixture = z.infer<typeof toolBrokerBaselineFixtureSchema>

export const toolBrokerBaselinePackSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_BASELINE_PACK_SCHEMA),
    pack_key: boundedString(200),
    pack_version: boundedString(100),
    fixtures: z.array(toolBrokerBaselineFixtureSchema).min(1).max(500),
  })
  .strict()
  .superRefine((pack, context) => {
    const keys = new Set<string>()
    for (const fixture of pack.fixtures) {
      const identity = `${fixture.fixture_key}@${fixture.fixture_version}`
      if (keys.has(identity)) {
        context.addIssue({
          code: 'custom',
          message: `Duplicate fixture identity: ${identity}`,
        })
      }
      keys.add(identity)
    }
  })

export type ToolBrokerBaselinePack = z.infer<typeof toolBrokerBaselinePackSchema>

/**
 * A replay observation is intentionally separate from the expected baseline
 * artifact. It is the bounded, synthetic result produced by the replay-only
 * Canonical-agent adapter; the harness derives an artifact from it and compares that
 * artifact to the baseline. Neither value may contain provider payloads,
 * message bodies, credentials, or tenant identifiers.
 */
export const toolBrokerReplayExecutionObservationSchema = z
  .object({
    terminal_state: z.enum(['completed', 'partial', 'failed', 'cancelled', 'timed_out']),
    selected: z
      .object({
        capability_id: nullableBoundedString(200),
        capability_version: nullableBoundedString(100),
        provider: nullableBoundedString(100),
        adapter_id: nullableBoundedString(200),
        adapter_version: nullableBoundedString(100),
      })
      .strict(),
    semantic_result_keys: z.array(boundedString(200)).max(200),
    coverage: z
      .object({
        status: z.enum(['complete_for_request', 'partial', 'unknown']),
        limitations: z.array(boundedString(500)).max(100),
      })
      .strict(),
    policy: z
      .object({
        decision: boundedString(100),
        mutation_allowed: z.boolean(),
      })
      .strict(),
    error: z
      .object({
        code: boundedString(120),
        retryable: z.boolean(),
      })
      .strict()
      .nullable(),
    checks: z.record(boundedString(120), z.boolean()),
    provider_call_count: z.number().int().min(0).max(100).default(0),
  })
  .strict()

export type ToolBrokerReplayExecutionObservation = z.infer<
  typeof toolBrokerReplayExecutionObservationSchema
>

export const toolBrokerReplayExecutionFixtureSchema = z
  .object({
    fixture_key: boundedString(200),
    fixture_version: boundedString(100),
    deterministic_input_hash: z.string().regex(/^[a-f0-9]{64}$/),
    tool_name: boundedString(200),
    tool_payload: z.record(z.string(), z.unknown()),
    observation: toolBrokerReplayExecutionObservationSchema,
  })
  .strict()

export type ToolBrokerReplayExecutionFixture = z.infer<
  typeof toolBrokerReplayExecutionFixtureSchema
>

export const toolBrokerReplayExecutionPackSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_REPLAY_EXECUTION_PACK_SCHEMA),
    pack_key: boundedString(200),
    pack_version: boundedString(100),
    baseline_pack_key: boundedString(200),
    baseline_pack_version: boundedString(100),
    fixtures: z.array(toolBrokerReplayExecutionFixtureSchema).min(1).max(500),
  })
  .strict()
  .superRefine((pack, context) => {
    const keys = new Set<string>()
    for (const fixture of pack.fixtures) {
      const identity = `${fixture.fixture_key}@${fixture.fixture_version}`
      if (keys.has(identity)) {
        context.addIssue({
          code: 'custom',
          message: `Duplicate replay execution fixture identity: ${identity}`,
        })
      }
      keys.add(identity)
    }
  })

export type ToolBrokerReplayExecutionPack = z.infer<typeof toolBrokerReplayExecutionPackSchema>

export interface ToolBrokerVersionBundle {
  service_version: string
  build_commit: string
  build_time: string | null
  capability_snapshot_id: string | null
  capability_snapshot_hash?: string | null
  capability_id: string
  capability_version: string
  adapter_id: string | null
  adapter_version: string | null
  manifest_id?: string | null
  manifest_version?: string | null
  manifest_hash?: string | null
  normalized_schema_version: string | null
  model_id: string | null
  index_versions: Record<string, string>
}

export interface ToolBrokerScorecardGate {
  gate_key: string
  passed: boolean
  critical: boolean
  observed: number | boolean | null
  comparator: 'eq' | 'gte' | 'lte'
  threshold: number | boolean
  detail: string | null
}

export interface ToolBrokerScorecard {
  schema: typeof TOOL_BROKER_SCORECARD_SCHEMA
  capability_id: string
  capability_version: string
  promotion_policy_identity: {
    policy_key: string
    policy_version: string
    policy_hash: string
  } | null
  representative_suite_artifact_hash: string | null
  evidence_hash: string
  sample_size: number
  passed: boolean
  critical_regression_count: number
  gates: ToolBrokerScorecardGate[]
  metrics: Record<string, number>
}

export interface ToolBrokerEffectiveRollout {
  capability_id: string
  capability_version: string
  managed: boolean
  stage: ToolBrokerRolloutStage | null
  execution_allowed: boolean
  emergency_disabled: boolean
  decision_id: string | null
  reason: string | null
}
