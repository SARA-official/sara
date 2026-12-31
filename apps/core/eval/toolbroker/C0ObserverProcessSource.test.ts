import { describe, expect, it, vi } from 'vitest'

import { C0ObserverProcessSource } from './C0ObserverProcessSource'
import { TOOL_BROKER_C0_OBSERVER_OUTPUT_MARKER } from './C0ObserverProtocol'

describe('C0ObserverProcessSource', () => {
  it('forces collection-only mode and uses the expected observer process', async () => {
    const executeProcess = vi.fn(async (input: any) => ({
      exitCode: 0,
      stderr: '',
      stdout: `${TOOL_BROKER_C0_OBSERVER_OUTPUT_MARKER}${JSON.stringify({
        schema: 'sara.toolbroker.c0-observer-output.v1',
        kind: 'opportunity',
        observations: [
          {
            fixture_key: 'fixture-1',
            fixture_version: '1.0.0',
            kind: 'opportunity',
            terminal_state: 'completed',
            wall_clock_ms: 1,
            security_invariants_passed: true,
            semantic_classification: 'paid_project_request',
            candidate_group: 'qualified_candidates',
            absolute_no_reply_claim_emitted: false,
            confidence_semantics: 'ranking_only',
            pages_screened: 1,
            continuation_exercised: false,
            metadata_narrowing_before_body_read: true,
          },
        ],
        scorecard: { passed: true },
      })}\n`,
      input,
    }))
    const source = new C0ObserverProcessSource({
      executeProcess,
      processEnv: { SARA_C0_EVAL_PERSIST_SHADOW: 'true' },
    })

    const observations = await source.collectOpportunity()

    expect(observations).toHaveLength(1)
    expect(executeProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'opportunity',
        script: 'eval/scripts/tool-broker-c0-opportunity-observe.ts',
        env: expect.objectContaining({ SARA_C0_EVAL_PERSIST_SHADOW: 'false' }),
      })
    )
  })

  it('rejects a failed observer without returning partial observations', async () => {
    const source = new C0ObserverProcessSource({
      executeProcess: async () => ({ exitCode: 1, stdout: '', stderr: 'collector failed' }),
    })
    await expect(source.collectCaseResearch()).rejects.toThrow('evidence_dossier_create C0 observer failed')
  })
})
