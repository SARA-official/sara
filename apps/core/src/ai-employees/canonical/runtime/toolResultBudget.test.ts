import { describe, expect, it } from 'vitest'
import {
  enforceRegisteredCanonicalAgentToolResultBudget,
  enforceCanonicalAgentStepResultPersistenceBudget,
  enforceCanonicalAgentToolResultBudget,
  CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA,
  CANONICAL_AGENT_STEP_RESULT_MAX_BYTES,
  CANONICAL_AGENT_STEP_TIMINGS_MAX_BYTES,
} from './toolResultBudget'
import { getCanonicalAgentToolRegistryEntry } from '../tools'
import { RECORD_CHANGE_REFERENCES_SCHEMA } from '../tools/executor/recordChangeReferences'

describe('Canonical-agent tool result budgets', () => {
  it('returns results unchanged when they are within the tool budget', () => {
    const result = JSON.stringify({ status: 'success', records: [{ id: 'one' }] })

    expect(
      enforceCanonicalAgentToolResultBudget({
        toolName: 'connected_system_read',
        result,
        maxResultBytes: 32_768,
      })
    ).toBe(result)
  })

  it('keeps internal record bindings outside the tool budget and inside the step budget', () => {
    const toolName = 'workspace_read'
    const registryBudget = getCanonicalAgentToolRegistryEntry(toolName).metadata.max_result_bytes
    const body = { status: 'success', records: [{ id: 'one' }] }
    const resultWithBindings = (size: number) => JSON.stringify({
      ...body,
      record_change_references: {
        schema: RECORD_CHANGE_REFERENCES_SCHEMA,
        bindings: [{ paths: ['/records/0/id'], names: ['host-only-' + 'ä'.repeat(size)] }],
      },
    })
    const result = resultWithBindings(registryBudget)
    const oversized = resultWithBindings(CANONICAL_AGENT_STEP_RESULT_MAX_BYTES)

    expect(Buffer.byteLength(result)).toBeGreaterThan(registryBudget)
    expect(enforceRegisteredCanonicalAgentToolResultBudget(toolName, result)).toBe(result)
    const resultJson = { tool_result: result }
    expect(enforceCanonicalAgentStepResultPersistenceBudget({ toolName, resultJson })).toBe(resultJson)

    expect(enforceRegisteredCanonicalAgentToolResultBudget(toolName, oversized)).toBe(oversized)
    const bounded = enforceCanonicalAgentStepResultPersistenceBudget({
      toolName,
      resultJson: { tool_result: oversized },
    })
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(CANONICAL_AGENT_STEP_RESULT_MAX_BYTES)
    expect(JSON.parse(String(bounded.tool_result))).toMatchObject({ partial: true })
    expect(bounded.tool_result).not.toContain('host-only-')
  })

  it('returns a valid bounded partial envelope for oversized success results', () => {
    const result = JSON.stringify({
      status: 'success',
      records: Array.from({ length: 2_000 }, (_, index) => ({
        id: `record-${index}`,
        description: 'x'.repeat(100),
      })),
    })

    const bounded = enforceCanonicalAgentToolResultBudget({
      toolName: 'connected_system_read',
      result,
      maxResultBytes: 4_096,
    })
    const parsed = JSON.parse(bounded) as Record<string, any>

    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(4_096)
    expect(parsed).toMatchObject({
      schema: CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA,
      status: 'partial',
      partial: true,
      tool: 'connected_system_read',
      truncation: {
        reason: 'max_result_bytes_exceeded',
        max_result_bytes: 4_096,
        original_format: 'json',
        preview_is_prefix: true,
      },
    })
    expect(parsed.truncation.original_result_bytes).toBeGreaterThan(4_096)
    expect(parsed.truncation.top_level_fields).toEqual(['status', 'records'])
  })

  it('preserves executable continuation and visible scope in the bounded model result', () => {
    const continuation = { supported: true, token: 'opaque-document-continuation' }
    const coverage = {
      status: 'partial',
      scope: 'requested_window',
      complete_for_request: false,
      requested_count: 2_000,
      returned_count: 2,
      examined_count: 2_000,
      omitted_count: 1_998,
      has_more: true,
      negative_claims_allowed: false,
    }
    const bounded = enforceCanonicalAgentToolResultBudget({
      toolName: 'connected_system_read',
      result: JSON.stringify({
        status: 'partial',
        result: {
          records: Array.from({ length: 2_000 }, (_, index) => ({
            ref: `document:${index}`,
            content: 'x'.repeat(100),
          })),
          continuation,
          coverage,
        },
      }),
      maxResultBytes: 4_096,
    })
    const parsed = JSON.parse(bounded) as Record<string, any>

    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(4_096)
    expect(parsed).toMatchObject({
      schema: CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA,
      status: 'partial',
      partial: true,
      continuation,
      coverage,
    })
  })

  it.each([
    [true, 'Repeat the same read with page next and unchanged selectors'],
    [false, 'No continuation cursor is available; disclose incomplete coverage.'],
  ])('describes the available path for a partial read with supported=%s and no token', (supported, guidance) => {
    const bounded = enforceCanonicalAgentToolResultBudget({
      toolName: 'workspace_read',
      maxResultBytes: 4_096,
      result: JSON.stringify({
        status: 'partial',
        result: {
          records: 'x'.repeat(12_000),
          read_adapter_meta: {
            continuation: { supported, token: null },
            coverage: { has_more: true, returned_count: 6, examined_count: 20 },
          },
        },
      }),
    })

    expect(JSON.parse(bounded)).toMatchObject({
      continuation: { supported, token: null },
      coverage: { has_more: true },
      answerability: {
        directive: `This answer is incomplete unless you read on: 6 of 20 examined matching records returned. ${guidance}`,
      },
    })
  })

  it('keeps a fitting continuation when optional coverage cannot fit the model budget', () => {
    const continuation = { supported: true, token: 'opaque-document-continuation' }
    const bounded = enforceCanonicalAgentToolResultBudget({
      toolName: 'connected_system_read',
      result: JSON.stringify({
        status: 'partial',
        result: {
          records: 'x'.repeat(100_000),
          continuation,
          coverage: { status: 'partial', scope: 's'.repeat(10_000), has_more: true },
        },
      }),
      maxResultBytes: 1_024,
    })
    const parsed = JSON.parse(bounded) as Record<string, any>

    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(1_024)
    expect(parsed.continuation).toEqual(continuation)
    expect(parsed).not.toHaveProperty('coverage')
    expect(parsed.truncation).toMatchObject({
      reason: 'max_result_bytes_exceeded',
      omitted_raw_payload: true,
    })
  })

  it('preserves error classification when an oversized error is compacted', () => {
    const result = JSON.stringify({
      schema: 'canonical_agent_tool_error.v1',
      error_code: 'UPSTREAM_ERROR',
      message: 'Provider failed',
      planner_retryable: false,
      detected: { raw: 'failure'.repeat(20_000) },
    })

    const bounded = enforceCanonicalAgentToolResultBudget({
      toolName: 'uconnector_connection_action',
      result,
      maxResultBytes: 2_048,
    })
    const parsed = JSON.parse(bounded) as Record<string, any>

    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(2_048)
    expect(parsed).toMatchObject({
      schema: 'canonical_agent_tool_error.v1',
      error_code: 'UPSTREAM_ERROR',
      message: 'Provider failed',
      retryable_by_agent: false,
      partial: true,
      truncation: {
        reason: 'max_result_bytes_exceeded',
      },
    })
  })

  it('never splits UTF-8 into an invalid envelope', () => {
    const bounded = enforceCanonicalAgentToolResultBudget({
      toolName: 'web_page_read',
      result: 'äöü漢字'.repeat(10_000),
      maxResultBytes: 1_024,
    })

    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(1_024)
    expect(() => JSON.parse(bounded)).not.toThrow()
    expect(bounded).not.toContain('\uFFFD')
  })

  it('uses the callable tool registry budget instead of a separate runtime limit', () => {
    const toolName = 'evidence_research_start'
    const registryBudget = getCanonicalAgentToolRegistryEntry(toolName).metadata.max_result_bytes

    const bounded = enforceRegisteredCanonicalAgentToolResultBudget(
      toolName,
      JSON.stringify({ report_markdown: 'evidence'.repeat(100_000) })
    )

    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(registryBudget)
    expect(JSON.parse(bounded)).toMatchObject({
      schema: CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA,
      status: 'partial',
      tool: toolName,
    })
  })

  it('enforces a final combined step envelope while retaining bounded references', () => {
    const runtimeReferences = {
      schema: 'sara.canonical-agent.runtime-references.v2',
      snapshot_kind: 'canonical',
      workspace_sources: Array.from({ length: 32 }, (_, index) => ({
        kind: 'record',
        entity_id: `record-${index}`,
      })),
    }
    const bounded = enforceCanonicalAgentStepResultPersistenceBudget({
      toolName: 'connected_system_read',
      maxBytes: 8_192,
      resultJson: {
        tool_result: JSON.stringify({ status: 'success', records: 'x'.repeat(100_000) }),
        runtime_references: runtimeReferences,
      },
    })

    expect(Buffer.byteLength(JSON.stringify(bounded), 'utf8')).toBeLessThanOrEqual(8_192)
    expect(bounded.runtime_references).toEqual(runtimeReferences)
    expect(JSON.parse(String(bounded.tool_result))).toMatchObject({
      schema: CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA,
      status: 'partial',
    })
  })

  it('preserves executable continuation in the outermost step fallback', () => {
    const continuation = { supported: true, token: 'opaque-document-continuation' }
    const bounded = enforceCanonicalAgentStepResultPersistenceBudget({
      toolName: 'connected_system_read',
      maxBytes: 2_048,
      resultJson: {
        tool_result: JSON.stringify({
          status: 'partial',
          result: {
            records: 'x'.repeat(100_000),
            continuation,
            coverage: { status: 'partial', has_more: true },
          },
        }),
        runtime_references: {
          schema: 'sara.canonical-agent.runtime-references.v2',
          snapshot_kind: 'canonical',
          workspace_sources: Array.from({ length: 1_000 }, (_, index) => ({
            kind: 'record',
            entity_id: `record-${index}`,
          })),
        },
      },
    })
    const toolResult = JSON.parse(String(bounded.tool_result)) as Record<string, any>
    expect(Buffer.byteLength(JSON.stringify(bounded), 'utf8')).toBeLessThanOrEqual(2_048)
    expect(toolResult).toMatchObject({
      schema: CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA,
      status: 'partial',
      partial: true,
      continuation,
      coverage: { status: 'partial', has_more: true },
    })
    expect(bounded.runtime_references).toMatchObject({
      schema: 'sara.canonical-agent.runtime-references.v2',
      snapshot_kind: 'omitted',
      omission_reason: 'step_result_budget_exceeded',
    })
  })

  it('prioritizes an opaque continuation that fits only the final step envelope', () => {
    const continuation = { supported: true, token: `opaque-${'t'.repeat(1_500)}` }
    const bounded = enforceCanonicalAgentStepResultPersistenceBudget({
      toolName: 'connected_system_read',
      maxBytes: 2_048,
      resultJson: {
        tool_result: JSON.stringify({
          status: 'partial',
          result: {
            records: 'x'.repeat(100_000),
            continuation,
            coverage: { status: 'partial', has_more: true },
          },
        }),
        runtime_references: {
          schema: 'sara.canonical-agent.runtime-references.v2',
          snapshot_kind: 'canonical',
          workspace_sources: Array.from({ length: 1_000 }, (_, index) => ({
            kind: 'record',
            entity_id: `record-${index}`,
          })),
        },
      },
    })
    const toolResult = JSON.parse(String(bounded.tool_result)) as Record<string, any>
    expect(Buffer.byteLength(JSON.stringify(bounded), 'utf8')).toBeLessThanOrEqual(2_048)
    expect(toolResult.continuation).toEqual(continuation)
    expect(bounded.persistence).toMatchObject({ reason: 'step_result_budget_exceeded' })
  })

  it('discloses outer persistence loss even for escape-heavy oversized results', () => {
    const bounded = enforceCanonicalAgentStepResultPersistenceBudget({
      toolName: 'connected_system_read',
      maxBytes: 2_048,
      resultJson: {
        tool_result: JSON.stringify({
          status: 'partial',
          records: `${'\\"'.repeat(100_000)}`,
        }),
        runtime_references: {
          schema: 'sara.canonical-agent.runtime-references.v2',
          snapshot_kind: 'canonical',
          workspace_sources: Array.from({ length: 1_000 }, (_, index) => ({
            kind: 'record',
            entity_id: `record-${index}`,
          })),
        },
      },
    })
    const toolResult = JSON.parse(String(bounded.tool_result)) as Record<string, any>

    expect(Buffer.byteLength(JSON.stringify(bounded), 'utf8')).toBeLessThanOrEqual(2_048)
    expect(bounded.persistence).toMatchObject({ reason: 'step_result_budget_exceeded' })
    expect(toolResult).toMatchObject({
      schema: CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA,
      status: 'partial',
      partial: true,
      tool: 'connected_system_read',
      truncation: { reason: 'step_result_budget_exceeded' },
    })
    expect(bounded.runtime_references).toMatchObject({
      snapshot_kind: 'omitted',
      omission_reason: 'step_result_budget_exceeded',
    })
  })

  it('keeps the whole answer of a step when only the references of a long session are too large', () => {
    const tool_result = JSON.stringify({ status: 'success', open_topics: [{ topic: 'T1', title: 'Offer for Ada' }] })
    const bounded = enforceCanonicalAgentStepResultPersistenceBudget({ toolName: 'my_topics',
      resultJson: { tool_result, runtime_references: { aliases: 'x'.repeat(300_000) }, runtime_timings: { total: 1 } } })
    expect(bounded.tool_result).toBe(tool_result)
    expect(bounded.runtime_references).toMatchObject({ snapshot_kind: 'omitted' })
    expect(bounded.persistence).toMatchObject({ status: 'partial', omitted_fields: ['runtime_references'] })
    expect(bounded.runtime_timings).toEqual({ total: 1 })
  })

  it('keeps normal step envelopes unchanged below the global persistence cap', () => {
    const resultJson = {
      tool_result: JSON.stringify({ status: 'success', records: [{ ref: 'invoice:1' }] }),
      runtime_references: { snapshot_kind: 'unchanged' },
    }
    expect(
      enforceCanonicalAgentStepResultPersistenceBudget({
        toolName: 'connected_system_read',
        resultJson,
      })
    ).toBe(resultJson)
    expect(CANONICAL_AGENT_STEP_RESULT_MAX_BYTES).toBe(262_144)
  })

  it('keeps every private source omission when the normal reply result is oversized', () => {
    const omissions = Array.from({ length: 60 }, () => ({ family: 'task', reason: 'no_match' }))
    const resultJson = {
      tool_result: JSON.stringify({ status: 'success', message: { content: 'Long reply. '.repeat(2_000) } }),
      source_omissions: omissions,
    }
    const bounded = enforceCanonicalAgentStepResultPersistenceBudget({ toolName: 'chat_message_create', resultJson, maxBytes: 2_048 })
    expect(bounded.source_omissions).toEqual(omissions)
    expect(bounded.tool_result).not.toBe(resultJson.tool_result)
  })

  it('retains a complete long-turn timing snapshot under its separate persistence budget', () => {
    const runtimeTimings = Object.fromEntries(Array.from({ length: 3_300 }, (_, index) => [
      `turn.phase.${index}.${'x'.repeat(75)}`, index,
    ]))
    const resultJson = {
      runtime_authority: { step_settled: true },
      message_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      runtime_timings: runtimeTimings,
    }

    expect(Buffer.byteLength(JSON.stringify(resultJson))).toBeGreaterThan(CANONICAL_AGENT_STEP_RESULT_MAX_BYTES)
    expect(Buffer.byteLength(JSON.stringify(runtimeTimings))).toBeLessThanOrEqual(CANONICAL_AGENT_STEP_TIMINGS_MAX_BYTES)
    expect(enforceCanonicalAgentStepResultPersistenceBudget({ toolName: 'chat_message_create', resultJson })).toBe(resultJson)
    expect(resultJson).not.toHaveProperty('persistence')
    expect(Object.keys(resultJson.runtime_timings)).toHaveLength(3_300)
  })

  it.each([
    { branch: 'fitting receipt', toolResult: undefined, references: undefined, extra: undefined },
    { branch: 'source receipt', toolResult: { records: [{ ref: 'document:test', content: 'Complete source quote' }] }, references: { snapshot_kind: 'canonical' }, extra: 'x'.repeat(100_000) },
    { branch: 'bounded tool result', toolResult: { records: 'x'.repeat(100_000) }, references: { snapshot_kind: 'canonical' }, extra: undefined },
    { branch: 'minimal fixed envelope', toolResult: { records: 'x'.repeat(100_000) }, references: { snapshot_kind: 'canonical' }, extra: 'x'.repeat(100_000) },
    { branch: 'outer continuation envelope', toolResult: { records: 'x'.repeat(100_000), continuation: { supported: true, token: 'opaque-next-page' } }, references: { workspace_sources: 'x'.repeat(100_000) }, extra: undefined },
    { branch: 'outer loss envelope', toolResult: { records: 'x'.repeat(100_000) }, references: { workspace_sources: 'x'.repeat(100_000) }, extra: undefined },
  ])('preserves settled reply authority and discloses oversized timings in the $branch', ({ toolResult, references, extra }) => {
    const runtimeTimings = { 'turn.instrumentation': 'x'.repeat(CANONICAL_AGENT_STEP_TIMINGS_MAX_BYTES) }
    const runtimeAuthority = { step_settled: true }
    const messageId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const resultJson = {
      runtime_authority: runtimeAuthority,
      message_id: messageId,
      runtime_timings: runtimeTimings,
      ...(toolResult ? { tool_result: JSON.stringify(toolResult) } : {}),
      ...(references ? { runtime_references: references } : {}),
      ...(extra ? { extra } : {}),
    }
    const bounded = enforceCanonicalAgentStepResultPersistenceBudget({
      toolName: 'chat_message_create', maxBytes: 2_048, resultJson,
    })

    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(2_048)
    expect(bounded.runtime_authority).toEqual(runtimeAuthority)
    expect(bounded.message_id).toBe(messageId)
    expect(bounded).not.toHaveProperty('runtime_timings')
    expect(bounded.persistence).toMatchObject({
      status: 'partial',
      omitted_fields: expect.arrayContaining(['runtime_timings']),
      timings_bytes: Buffer.byteLength(JSON.stringify(runtimeTimings)),
    })
  })
})

describe('read truth at the delivered result boundary', () => {
  const answerability = {
    answer_contract: 'research',
    executed_shape: 'email.ranked_search',
    answerability: 'INSUFFICIENT',
    reason_code: 'resolution_unresolved',
    directive: 'No identity resolved.',
    resolution: { outcome: 'unresolved' },
  }
  const predicateFacts = {
    requested: { participants: [{ name: 'Example Sender', role: 'sender' }] },
    executed: null,
    unserved_fields: ['participants'],
  }
  const continuation = { supported: false, token: null }
  it('retains nested unknown coverage, answerability and actual predicate facts', () => {
    const bounded = JSON.parse(
      enforceCanonicalAgentToolResultBudget({
        toolName: 'workspace_read',
        maxResultBytes: 4096,
        result: JSON.stringify({
          result: {
            records: 'x'.repeat(12000),
            read_adapter_meta: {
              coverage: {
                status: 'unknown',
                complete_for_request: false,
                negative_claims_allowed: false,
              },
              answerability,
              predicate_facts: predicateFacts,
              continuation,
            },
          },
        }),
      })
    )
    expect(bounded.coverage).toMatchObject({ status: 'unknown', negative_claims_allowed: false })
    expect(bounded.answerability).toEqual(answerability)
    expect(bounded.predicate_facts).toEqual(predicateFacts)
    expect(bounded.continuation).toEqual(continuation)
  })
  it('withdraws delivered authority when an authoritative result loses records to the budget', () => {
    const bounded = JSON.parse(
      enforceCanonicalAgentToolResultBudget({
        toolName: 'workspace_read',
        maxResultBytes: 4096,
        result: JSON.stringify({
          result: {
            records: 'x'.repeat(12000),
            read_adapter_meta: {
              coverage: {
                status: 'complete',
                complete_for_request: true,
                negative_claims_allowed: true,
                predicate_exhausted: true,
              },
              answerability: {
                ...answerability,
                answerability: 'AUTHORITATIVE',
                reason_code: 'authoritative_negative',
              },
            },
          },
        }),
      })
    )
    expect(bounded.coverage).toMatchObject({
      status: 'complete',
      complete_for_request: true,
      negative_claims_allowed: true,
      predicate_exhausted: true,
    })
    expect(bounded.delivery_coverage).toMatchObject({
      status: 'partial',
      complete_for_request: false,
      negative_claims_allowed: false,
    })
    expect(bounded.answerability).toMatchObject({
      answerability: 'INSUFFICIENT',
      reason_code: 'tool_result_truncated',
    })
  })
  it('names truth and continuation that cannot fit rather than silently removing them', () => {
    const bounded = JSON.parse(
      enforceCanonicalAgentToolResultBudget({
        toolName: 'workspace_read',
        maxResultBytes: 1024,
        result: JSON.stringify({
          result: {
            records: 'x'.repeat(12000),
            read_adapter_meta: {
              coverage: { status: 'unknown' },
              answerability,
              predicate_facts: { ...predicateFacts, requested: { query: 'q'.repeat(12000) } },
              continuation: { supported: true, token: 't'.repeat(12000) },
            },
          },
        }),
      })
    )
    expect(bounded.omitted_truth_fields).toEqual(
      expect.arrayContaining(['predicate_facts', 'continuation'])
    )
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(1024)
  })
  it('retains exact broker causes and retry distinctions when errors are compacted', () => {
    const bounded = JSON.parse(
      enforceCanonicalAgentToolResultBudget({
        toolName: 'workspace_read',
        maxResultBytes: 2048,
        result: JSON.stringify({
          error_code: 'UPSTREAM_UNAVAILABLE',
          message: 'Graph unavailable; mailbox state unknown.',
          runtime_retryable: false,
          planner_retryable: true,
          detected: {
            broker_error_code: 'TOOL_DISABLED',
            tool_broker_error: {
              code: 'TOOL_DISABLED',
              runtime_retryable: false,
              planner_retryable: true,
            },
            payload: 'x'.repeat(12000),
          },
          recovery: { strategy: 'choose_an_enabled_capability' },
        }),
      })
    )
    expect(bounded).toMatchObject({
      detected: { broker_error_code: 'TOOL_DISABLED' },
      runtime_retryable: false,
      planner_retryable: true,
      recovery: { strategy: 'choose_an_enabled_capability' },
    })
  })
})

it('qualifies source authority even when only a minimum read envelope fits', () => {
  const bounded = JSON.parse(
    enforceCanonicalAgentToolResultBudget({
      toolName: 'workspace_read',
      maxResultBytes: 512,
      result: JSON.stringify({
        result: {
          records: 'x'.repeat(10000),
          coverage: {
            status: 'complete',
            complete_for_request: true,
            negative_claims_allowed: true,
          },
        },
      }),
    })
  )
  expect(bounded.coverage).toMatchObject({ status: 'complete', complete_for_request: true })
  expect(bounded.delivery_coverage).toMatchObject({
    status: 'partial',
    complete_for_request: false,
    negative_claims_allowed: false,
  })
})

it.each([false, true])(
  'keeps the 256-byte floor bounded and explicit about lost truth (error=%s)',
  (isError) => {
    const huge = 'x'.repeat(12000)
    const payload = isError
      ? {
          error_code: 'UPSTREAM_UNAVAILABLE',
          message: huge,
          detected: {
            broker_error_code: 'TOOL_DISABLED',
            tool_broker_error: { code: 'TOOL_DISABLED', entity: huge },
          },
          runtime_retryable: false,
          planner_retryable: true,
        }
      : {
          result: {
            records: huge,
            read_adapter_meta: {
              coverage: { status: 'unknown', scope: huge },
              answerability: { directive: huge },
              predicate_facts: { requested: { query: huge }, executed: null, unserved_fields: [] },
              continuation: { supported: true, token: huge },
            },
          },
        }
    const encoded = enforceCanonicalAgentToolResultBudget({
      toolName: 'workspace_read',
      maxResultBytes: 256,
      result: JSON.stringify(payload),
    })
    const bounded = JSON.parse(encoded)
    expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(256)
    expect(bounded.partial).toBe(true)
    if (isError) {
      expect(bounded.error_code).toBe('UPSTREAM_UNAVAILABLE')
      expect(bounded.omitted_truth_fields).toContain('detected')
      expect(bounded.omitted_truth_fields).toContain('message')
    } else {
      expect(bounded.omitted_truth_fields).toEqual(
        expect.arrayContaining(['coverage', 'answerability', 'predicate_facts', 'continuation'])
      )
    }
  }
)

it('names error identity loss when an oversized identity cannot fit the smallest envelope', () => {
  const encoded = enforceCanonicalAgentToolResultBudget({
    toolName: 'workspace_read',
    maxResultBytes: 256,
    result: JSON.stringify({
      error_code: 'X'.repeat(120),
      message: 'm'.repeat(1000),
      detected: {
        broker_error_code: 'Y'.repeat(120),
        tool_broker_error: { entity: 'z'.repeat(5000) },
      },
      runtime_retryable: false,
      planner_retryable: true,
      recovery: { strategy: 's'.repeat(5000) },
    }),
  })
  const bounded = JSON.parse(encoded)
  expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(256)
  expect(bounded.partial).toBe(true)
  expect(bounded.error_code).toBeUndefined()
  expect(bounded.omitted_truth_fields).toContain('error_code')
})


describe('one complete prepared Lagebild snapshot', () => {
  const snapshot = (text: string) => ({ capability: { id: 'workspace.read' }, result: {
    records: [{ format: 'sara.lagebild.model-view.v1', sections: [{ data: text }] }],
    read_adapter_meta: { query_shape: 'lagebild.overview', authority: {
      tenant_scoped: true, source_of_truth: 'stored-lagebild-section',
    } },
  } })
  it('retains all 203057 measured bytes under the existing durable-step bound, not an unusable preview', () => {
    const frame = snapshot(''); const overhead = Buffer.byteLength(JSON.stringify(frame))
    frame.result.records[0]!.sections[0]!.data = 'x'.repeat(203057 - overhead)
    const result = JSON.stringify(frame)
    expect(Buffer.byteLength(result)).toBe(203057)
    expect(enforceCanonicalAgentToolResultBudget({ toolName: 'workspace_read', result, maxResultBytes: 65536 })).toBe(result)
    const persisted = { tool_result: result }
    expect(enforceCanonicalAgentStepResultPersistenceBudget({ toolName: 'workspace_read', resultJson: persisted })).toBe(persisted)
  })
  it('does not bypass another reader, missing provenance, or the existing 262KB step limit', () => {
    const frame = snapshot('x'.repeat(70000))
    expect(Buffer.byteLength(enforceCanonicalAgentToolResultBudget({ toolName: 'workspace_read', result: JSON.stringify(frame), maxResultBytes: 4096 }))).toBeLessThanOrEqual(4096)
    for (const input of [
      { toolName: 'connected_system_read', result: JSON.stringify(frame) },
      { toolName: 'workspace_read', result: JSON.stringify({ ...frame, capability: { id: 'other' } }) },
      { toolName: 'workspace_read', result: JSON.stringify({ ...frame, result: { ...frame.result, read_adapter_meta: {} } }) },
      { toolName: 'workspace_read', result: JSON.stringify(snapshot('x'.repeat(CANONICAL_AGENT_STEP_RESULT_MAX_BYTES))) },
    ]) expect(Buffer.byteLength(enforceCanonicalAgentToolResultBudget({ ...input, maxResultBytes: 65536 }))).toBeLessThanOrEqual(65536)
  })

  it('uses the existing snapshot budget for the authorized flat data.query envelope', () => {
    const toolName = 'workspace_read'
    const { result: body } = snapshot('x'.repeat(70000))
    const flat = { ...body, applied: { workspace: { domain: 'lagebild' } } }
    const result = JSON.stringify(flat)
    expect(enforceRegisteredCanonicalAgentToolResultBudget(toolName, result)).toBe(result)
    const persisted = { tool_result: result }
    expect(enforceCanonicalAgentStepResultPersistenceBudget({ toolName, resultJson: persisted })).toBe(persisted)

    for (const candidate of [
      { ...flat, applied: { workspace: { domain: 'task' } } },
      { ...flat, read_adapter_meta: { ...body.read_adapter_meta, query_shape: 'task.list' } },
      { ...flat, read_adapter_meta: { ...body.read_adapter_meta, authority: { tenant_scoped: false, source_of_truth: 'stored-lagebild-section' } } },
      { ...flat, records: [{ ...body.records[0], format: 'another-format' }] },
      { ...flat, records: snapshot('x'.repeat(CANONICAL_AGENT_STEP_RESULT_MAX_BYTES)).result.records },
    ]) {
      const bounded = enforceRegisteredCanonicalAgentToolResultBudget(toolName, JSON.stringify(candidate))
      expect(JSON.parse(bounded).schema).toBe(CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA)
    }
  })
})


it('keeps a calendar page whole within the step budget, and nothing that only looks like one', () => {
  const page = (bytes: number, shape = 'calendar.range_search', tenant_scoped = true) => JSON.stringify({ capability: { id: 'workspace.read' }, result: {
    records: [{ title: 'x'.repeat(bytes) }], read_adapter_meta: { query_shape: shape, authority: { tenant_scoped } } } })
  const kept = (result: string, toolName = 'workspace_read') => enforceRegisteredCanonicalAgentToolResultBudget(toolName, result) === result
  expect(kept(page(140_000))).toBe(true)
  expect(kept(page(140_000, 'calendar.next_n'))).toBe(true)
  for (const other of [page(140_000, 'email.list'), page(140_000, 'calendar.range_search', false), page(CANONICAL_AGENT_STEP_RESULT_MAX_BYTES)]) expect(kept(other)).toBe(false)
  expect(kept(page(140_000), 'another_reader')).toBe(false)
})

describe('5.46 round 22 incomplete read envelope', () => {
  it.each([
    { answerability: 'USEFUL_PARTIAL', directive: null },
    { answerability: 'USEFUL_PARTIAL', directive: 'Source read-on obligation: keep the unresolved evidence visible.' },
    { answerability: 'INSUFFICIENT', directive: null },
  ])(
    'preserves counts, cursor and read-on directive through the tool byte bound (%j)', ({ answerability, directive }) => {
      const result = JSON.parse(enforceCanonicalAgentToolResultBudget({ toolName: 'workspace_read',
        maxResultBytes: 4096, result: JSON.stringify({ result: { records: 'x'.repeat(12000),
          read_adapter_meta: { coverage: { has_more: true, returned_count: 18, examined_count: 172 },
            continuation: { supported: true, token: 'existing-email-cursor' },
            answerability: { answerability, reason_code: 'partial_list', directive } } } }) }))
      expect(result.coverage).toMatchObject({ has_more: true, returned_count: 18, examined_count: 172 })
      expect(result.continuation).toEqual({ supported: true, token: 'existing-email-cursor' })
      expect(result.answerability.answerability).toBe('INSUFFICIENT')
      if (directive) expect(result.answerability.directive).toBe(directive)
      else {
        expect(result.answerability.directive).toContain('answer is incomplete unless you read on')
        expect(result.answerability.directive).toContain('18 of 172')
        expect(result.answerability.directive).toContain('continuation.token')
      }
    })
})


it('retains numeric runtime timings when the ordinary reduced step receipt fits', () => {
  const runtime_timings = { 'context.proactive_policy_ms': 12, 'context.proactive_policy.wake_rows': 6 }
  const bounded = enforceCanonicalAgentStepResultPersistenceBudget({ toolName: 'workspace_read', maxBytes: 2_048,
    resultJson: { tool_result: JSON.stringify({ status: 'success', records: 'x'.repeat(20_000) }),
      runtime_timings, extra_debug: 'x'.repeat(4_000) } })
  expect(bounded.runtime_timings).toEqual(runtime_timings)
  expect(bounded.persistence).toMatchObject({ reason: 'step_result_budget_exceeded' })
  expect(Buffer.byteLength(JSON.stringify({ ...bounded, runtime_timings: undefined }))).toBeLessThanOrEqual(2_048)
  expect(Buffer.byteLength(JSON.stringify(bounded.runtime_timings))).toBeLessThanOrEqual(CANONICAL_AGENT_STEP_TIMINGS_MAX_BYTES)
})


it('keeps complete source content when cumulative timings exceed only the content cap', () => {
  const tool_result = JSON.stringify({records:[{ref:'email_message:test',body_preview:'TEST exact mail quote'}],
    provenance:{source_refs:['email_message:test']}})
  const runtime_timings = {'context.large_snapshot':'x'.repeat(4000)}
  const resultJson = {tool_result,runtime_references:{schema:'sara.canonical-agent.runtime-references.v2'},runtime_timings}
  const bounded = enforceCanonicalAgentStepResultPersistenceBudget({toolName:'workspace_read',maxBytes:2048,
    resultJson})
  expect(bounded).toBe(resultJson)
  expect(bounded.tool_result).toBe(tool_result)
  expect(bounded.runtime_timings).toBe(runtime_timings)
  expect(bounded).not.toHaveProperty('persistence')
  expect(Buffer.byteLength(JSON.stringify({...bounded,runtime_timings:undefined}))).toBeLessThanOrEqual(2048)
})

it('leaves an entirely fitting receipt and its timings unchanged', () => {
  const resultJson={tool_result:'TEST source quote',runtime_timings:{'context.proactive_policy.wake_rows':6}}
  expect(enforceCanonicalAgentStepResultPersistenceBudget({toolName:'workspace_read',resultJson})).toBe(resultJson)
})


it('preserves a complete chat reply receipt above the generic tool window instead of cutting it at 65,536 bytes', () => {
  const message = {
    id: 'message-1', role: 'assistant', thread_id: 'thread-1',
    content: 'The visible reply that was persisted.',
    reasoning_content: 'R'.repeat(80_810),
    sources: [{ ref: 'record:one', title: 'Source title' }],
    message_params: { details: 'The persisted details.' },
  }
  const result = JSON.stringify({ status: 'success', execution: { status: 'executed' }, message, engine_ms: 12 })
  expect(Buffer.byteLength(result, 'utf8')).toBeGreaterThan(65_536)
  expect(Buffer.byteLength(result, 'utf8')).toBeLessThan(CANONICAL_AGENT_STEP_RESULT_MAX_BYTES)

  expect(enforceRegisteredCanonicalAgentToolResultBudget('chat_message_create', result)).toBe(result)
})
