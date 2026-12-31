import { describe, expect, it } from 'vitest'

import {
  compactRuntimeFailureDiagnosticsForModel,
  compactRepeatedRuntimeToolFailureForModel,
  DEFAULT_RUNTIME_FAILURE_DIAGNOSTIC_THRESHOLDS,
  detectRuntimeFailures,
  runtimeFailureAgentSessionEventId,
  runtimeFailureDiagnosticIdempotencyKey,
  type RuntimeFailureObservation,
} from './RuntimeFailureDiagnostics'

describe('runtime failure diagnostics', () => {
  it('detects bounded failure patterns without returning raw diagnostic material', () => {
    const observations: RuntimeFailureObservation[] = [
      toolFailure(1, 'tool:1'),
      toolFailure(2, 'tool:2'),
      toolFailure(3, 'tool:3'),
      semanticSlice(4, 'coverage-a'),
      semanticSlice(5, 'coverage-a'),
      semanticSlice(6, 'coverage-a'),
      {
        ref: 'phase:1',
        sequence: 7,
        kind: 'phase',
        phase: 'collect',
        elapsedMs: 12_000,
        budgetMs: 10_000,
      },
      providerAttempt(8, 10_000),
      providerAttempt(9, 31_000),
    ]

    const report = detectRuntimeFailures(observations, {
      maxRefsPerDiagnostic: 2,
    })

    expect(report.diagnostics.map((item) => item.code)).toEqual(
      expect.arrayContaining([
        'REPEATED_SCHEMA_VALIDATION_FAILURE',
        'IDENTICAL_FAILED_TOOL_CALL',
        'SEMANTIC_NO_PROGRESS',
        'PHASE_BUDGET_OVERRUN',
        'PROMPT_TOKEN_GROWTH',
      ])
    )
    expect(report.diagnostics.every((item) => item.refs.length <= 2)).toBe(true)
    expect(JSON.stringify(report)).not.toContain('calendar.search')
    expect(JSON.stringify(report)).not.toContain('argument-secret')
  })

  it('treats thresholds as alert configuration and does not emit terminal state', () => {
    const report = detectRuntimeFailures([toolFailure(1, 'tool:1'), toolFailure(2, 'tool:2')], {
      repeatedSchemaFailures: 3,
      identicalFailedToolCalls: 3,
    })

    expect(report.diagnostics).toEqual([])
    expect(report).not.toHaveProperty('status')
    expect(report).not.toHaveProperty('terminal')
  })

  it('bounds diagnostic groups and sanitizes unsafe references', () => {
    const observations: RuntimeFailureObservation[] = []
    for (let group = 0; group < 4; group += 1) {
      observations.push(
        toolFailure(group * 2 + 1, `unsafe ref ${group}`, `fingerprint-${group}`),
        toolFailure(group * 2 + 2, `safe:${group}`, `fingerprint-${group}`)
      )
    }
    const report = detectRuntimeFailures(observations, {
      repeatedSchemaFailures: 99,
      maxDiagnostics: 2,
      maxRefsPerDiagnostic: 1,
    })

    expect(report.diagnostics).toHaveLength(2)
    expect(report.truncated).toBe(true)
    expect(report.diagnostics[0]?.refs).toEqual(['redacted-ref'])
  })

  it('validates alert threshold configuration', () => {
    expect(() =>
      detectRuntimeFailures([], {
        ...DEFAULT_RUNTIME_FAILURE_DIAGNOSTIC_THRESHOLDS,
        maxDiagnostics: 0,
      })
    ).toThrow(/maxDiagnostics/)
  })

  it('ignores interleaved liveness for semantic stalls and isolates prompt growth by causal sequence', () => {
    const report = detectRuntimeFailures([
      semanticSlice(1, 'coverage-a'),
      { ref: 'heartbeat:2', sequence: 2, kind: 'liveness' },
      semanticSlice(3, 'coverage-a'),
      { ref: 'heartbeat:4', sequence: 4, kind: 'liveness' },
      semanticSlice(5, 'coverage-a'),
      providerAttempt(6, 10_000, 'model-sequence-a'),
      providerAttempt(7, 50_000, 'model-sequence-b'),
      providerAttempt(8, 11_000, 'model-sequence-a'),
    ])

    expect(report.diagnostics.map((item) => item.code)).toContain('SEMANTIC_NO_PROGRESS')
    expect(report.diagnostics.map((item) => item.code)).not.toContain('PROMPT_TOKEN_GROWTH')
  })

  it('produces stable idempotency keys and a bounded compact reinjection', () => {
    const report = detectRuntimeFailures([
      toolFailure(1, 'tool:1'),
      toolFailure(2, 'tool:2'),
      toolFailure(3, 'tool:3'),
    ])
    const item = report.diagnostics[0]!
    const first = runtimeFailureDiagnosticIdempotencyKey(item)
    const second = runtimeFailureDiagnosticIdempotencyKey({
      ...item,
      refs: [...item.refs].reverse(),
    })
    const compact = compactRuntimeFailureDiagnosticsForModel(report)

    expect(first).toBe(second)
    expect(compact).toContain(item.code)
    expect(compact?.length).toBeLessThanOrEqual(4_000)
    expect(compact).not.toContain('argument-secret')
    expect(compact).not.toContain('calendar.search')
  })

  it('derives one stable tenant/session/run-scoped append-only event id', () => {
    const input = {
      tenantId: '11111111-1111-4111-8111-111111111111',
      sessionId: '22222222-2222-4222-8222-222222222222',
      runId: '33333333-3333-4333-8333-333333333333',
      diagnosticKey: 'a'.repeat(64),
    }

    const first = runtimeFailureAgentSessionEventId(input)

    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(runtimeFailureAgentSessionEventId(input)).toBe(first)
    expect(
      runtimeFailureAgentSessionEventId({
        ...input,
        runId: '44444444-4444-4444-8444-444444444444',
      })
    ).not.toBe(first)
  })

  it('removes repeated raw tool arguments and results from the next model turn', () => {
    const compacted = compactRepeatedRuntimeToolFailureForModel({
      diagnosticCodes: new Set(['IDENTICAL_FAILED_TOOL_CALL']),
      payload: { any_terms: ['raw secret'] },
      result: 'schema failure containing raw secret',
      isError: true,
    })

    expect(compacted).toEqual({
      payload: { diagnostic: 'runtime_failure_compacted' },
      result: JSON.stringify({
        error_code: 'RUNTIME_FAILURE_COMPACTED',
        message: 'Repeated raw tool failure omitted. Use the adjacent compact runtime diagnostic.',
      }),
      compacted: true,
    })
    expect(JSON.stringify(compacted)).not.toContain('raw secret')
  })
})

function toolFailure(
  sequence: number,
  ref: string,
  inputFingerprint = 'argument-secret'
): RuntimeFailureObservation {
  return {
    ref,
    sequence,
    kind: 'tool_failure',
    errorClass: 'schema_validation',
    toolKey: 'calendar.search',
    inputFingerprint,
  }
}

function semanticSlice(sequence: number, semanticFingerprint: string): RuntimeFailureObservation {
  return {
    ref: `slice:${sequence}`,
    sequence,
    kind: 'semantic_slice',
    semanticFingerprint,
  }
}

function providerAttempt(
  sequence: number,
  promptInputTokens: number,
  causalModelSequenceKey = 'model-sequence-1'
): RuntimeFailureObservation {
  return {
    ref: `attempt:${sequence}`,
    sequence,
    kind: 'provider_attempt',
    promptInputTokens,
    causalModelSequenceKey,
  }
}
