/**
 * The CI-selected half of issue 0951.
 *
 * The real proof lives in `AtomicUnitChatContextBrokerRunRecorder.integration.spec.ts`, which drives
 * this recorder against a real PostgreSQL store and sees the row. That spec is excluded from the
 * default unit suite by `apps/core/vitest.config.ts` and is not named by any validation gate, so it
 * does NOT run in CI today. This file therefore pins, with a stand-in collaborator, the two things
 * whose regression would silently reproduce the defect -- and it runs on every core change.
 *
 * What it deliberately cannot do is prove the DATABASE accepts the write. Only the integration spec
 * can, and the check constraint it caught (`tool_broker_run_error_object`) is invisible from here.
 */

import { describe, expect, it } from 'vitest'

import type { ToolBrokerRunService } from '../../toolbroker/ToolBrokerRunService'
import {
  ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_ADAPTER_KEY,
  ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_COVERAGE_SCHEMA,
  type AtomicUnitCanonicalAgentInjectionCoverage,
} from './AtomicUnitCanonicalAgentInjectionDisclosure'
import {
  ATOMIC_UNIT_BROKER_RUN_OUTCOME_NOT_RECORDED_CODE,
  ToolBrokerAtomicUnitChatContextRunRecorder,
  type AtomicUnitChatContextBrokerRunTelemetry,
} from './AtomicUnitChatContextBrokerRunRecorder'

type TransitionInput = Parameters<ToolBrokerRunService['transition']>[0]

const CAPABILITY_ID = 'atomic-units.canonical-agent-context'

function coverage(
  overrides: Partial<AtomicUnitCanonicalAgentInjectionCoverage> = {}
): AtomicUnitCanonicalAgentInjectionCoverage {
  return {
    schema: ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_COVERAGE_SCHEMA,
    scope: 'atomic_canonical_agent_injection',
    enabled: true,
    rollout_cell_id: 'cell-unit',
    rollout_stage: 'canary',
    rollout_decision_revision: 'rev-1',
    fallback_reason: null,
    included_unit_count: 2,
    omitted_item_count: 0,
    omitted_unit_count: 0,
    continuation_ref: null,
    prompt_budget_cap_chars: 4_000,
    ...overrides,
  }
}

function injectionInput(
  coverageOverrides: Partial<AtomicUnitCanonicalAgentInjectionCoverage> = {}
) {
  return {
    tenant_id: '00000000-0000-0000-0000-0000000000aa',
    user_id: null,
    agent_session_id: null,
    agent_session_run_id: null,
    capability_id: CAPABILITY_ID,
    capability_version: '1.0.0',
    status: 'completed' as const,
    status_message: 'atomic canonical-agent injection applied at canary',
    intent: { operation: 'atomic_canonical_agent_injection' },
    coverage: coverage(coverageOverrides),
  }
}

function collectingTelemetry(): {
  telemetry: AtomicUnitChatContextBrokerRunTelemetry
  warnings: Array<{ fields: Record<string, unknown>; message: string }>
} {
  const warnings: Array<{ fields: Record<string, unknown>; message: string }> = []
  return {
    warnings,
    telemetry: {
      warn(fields, message) {
        warnings.push({ fields, message })
      },
    },
  }
}

describe('ToolBrokerAtomicUnitChatContextRunRecorder', () => {
  it('never hands the Broker an explicit null error', async () => {
    const transitions: TransitionInput[] = []
    const recorder = new ToolBrokerAtomicUnitChatContextRunRecorder(
      {
        create: async () => ({ id: 'run-1' }),
        transition: async (input: TransitionInput) => {
          transitions.push(input)
          return {}
        },
        attachAgentSessionRun: async () => true,
      } as unknown as Pick<ToolBrokerRunService, 'create' | 'transition' | 'attachAgentSessionRun'>,
      collectingTelemetry().telemetry
    )

    await recorder.recordCanonicalAgentInjection(injectionInput())

    expect(transitions).toHaveLength(1)
    // `error: null` is not "no error" to the Broker. `transition` routes it through `boundedJsonb`,
    // which writes the jsonb literal `'null'`, and `tool_broker_run_error_object` rejects that. The
    // absence of the key is the only representation that means "leave error_json alone".
    expect(Object.prototype.hasOwnProperty.call(transitions[0]!, 'error')).toBe(false)
  })

  it('still carries a real fallback reason into the Broker error envelope', async () => {
    const transitions: TransitionInput[] = []
    const recorder = new ToolBrokerAtomicUnitChatContextRunRecorder(
      {
        create: async () => ({ id: 'run-2' }),
        transition: async (input: TransitionInput) => {
          transitions.push(input)
          return {}
        },
        attachAgentSessionRun: async () => true,
      } as unknown as Pick<ToolBrokerRunService, 'create' | 'transition' | 'attachAgentSessionRun'>,
      collectingTelemetry().telemetry
    )

    await recorder.recordCanonicalAgentInjection(
      injectionInput({ enabled: false, fallback_reason: 'rollout_disabled' })
    )

    expect(transitions[0]!.error).toMatchObject({ code: 'rollout_disabled' })
  })

  it('marks the run as unrecorded and names it when the transition fails', async () => {
    const { telemetry, warnings } = collectingTelemetry()
    const transitions: TransitionInput[] = []
    const recorder = new ToolBrokerAtomicUnitChatContextRunRecorder(
      {
        create: async () => ({ id: 'run-3' }),
        transition: async (input: TransitionInput) => {
          transitions.push(input)
          if (transitions.length === 1) {
            const failure = new Error('violates check constraint') as Error & { code?: string }
            failure.name = 'error'
            failure.code = '23514'
            throw failure
          }
          return {}
        },
        attachAgentSessionRun: async () => true,
      } as unknown as Pick<ToolBrokerRunService, 'create' | 'transition' | 'attachAgentSessionRun'>,
      telemetry
    )

    const runId = await recorder.recordCanonicalAgentInjection(injectionInput())

    expect(runId).toBeNull()
    // The row is told, not only the log: a half-written run must not read as one still in flight.
    expect(transitions).toHaveLength(2)
    expect(transitions[1]).toMatchObject({
      runId: 'run-3',
      to: 'failed',
      error: { code: ATOMIC_UNIT_BROKER_RUN_OUTCOME_NOT_RECORDED_CODE },
    })
    expect(transitions[1]!.from).toContain('created')
    // And the report names the run and the step. A pg rejection is `name: 'error'`, so a report
    // built from the name alone identifies nothing -- the driver code is what carries the fact.
    expect(warnings).toHaveLength(1)
    expect(warnings[0]!.fields).toMatchObject({
      broker_run_id: 'run-3',
      stage: 'transition',
      adapter_key: ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_ADAPTER_KEY,
      capability_id: CAPABILITY_ID,
      error_code: '23514',
    })
  })
})
