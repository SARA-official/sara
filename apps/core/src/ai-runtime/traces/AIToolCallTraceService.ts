import * as crypto from 'crypto'
import { getDatabase, type Database } from '../../config/database'
import { env } from '../../config/env'
import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import type { SaraToolCall } from '../messages'
import type { SaraToolExecutionResult } from '../tools'

export const MALFORMED_TOOL_ARGUMENT_CAPTURE_MAX_BYTES = 64 * 1024
const uuid = (value: unknown): value is string => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)

/** Its text did not arrive as one complete call, so the original is kept. */
export const isBrokenToolCall = (call: SaraToolCall): boolean => typeof call.raw_arguments_text === 'string' &&
  (call.lost_call === true || call.validation_error?.code === 'TOOL_ARGUMENTS_INVALID_JSON')

/** The tool pieces of the stream in their order, within the same bound as the text. They stand in the same row, so the
 * same people read them and they go with it. */
function streamPieces(deltas: readonly unknown[] | undefined) {
  if (!deltas?.length) return {}
  const kept: unknown[] = []
  let bytes = 0
  for (const delta of deltas) {
    bytes += Buffer.byteLength(JSON.stringify(delta), 'utf8')
    if (bytes > MALFORMED_TOOL_ARGUMENT_CAPTURE_MAX_BYTES) break
    kept.push(delta)
  }
  return { stream_pieces: { total: deltas.length, stored: kept.length, pieces: kept } }
}

export class AIToolCallTraceService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  /** Private diagnostic only. Raw text never enters a model result, event, or application log. */
  async recordMalformedArguments(input: {
    tenant_id: string; trace_id: string; ai_call_trace_id?: string | null
    run_id: string; provider_attempt_id?: string | null; tool_calls: SaraToolCall[]
  }): Promise<void> {
    if (!env.AI_PROVIDER_TRACE_ENABLED || !uuid(input.tenant_id) || !uuid(input.trace_id) ||
        !uuid(input.run_id) || (input.ai_call_trace_id != null && !uuid(input.ai_call_trace_id)) ||
        (input.provider_attempt_id != null && !uuid(input.provider_attempt_id))) return
    const malformed = input.tool_calls.filter(isBrokenToolCall)
    if (!malformed.length) return
    try {
      await this.db.insertInto('ai_tool_call_trace').values(malformed.map(call => {
        const raw = Buffer.from(call.raw_arguments_text!, 'utf8')
        let end = Math.min(raw.length, MALFORMED_TOOL_ARGUMENT_CAPTURE_MAX_BYTES)
        // Do not create a replacement character by cutting through a UTF-8 code point.
        while (end < raw.length && (raw[end]! & 0xc0) === 0x80) end -= 1
        const stored = raw.subarray(0, end).toString('utf8')
        return {
          id: crypto.randomUUID(), tenant_id: input.tenant_id, trace_id: input.trace_id,
          ai_call_trace_id: input.ai_call_trace_id ?? null,
          tool_call_id: call.id, provider_call_id: call.provider_call_id ?? null, tool_name: call.name,
          raw_arguments: stored, normalized_arguments: call.arguments_json,
          result_summary: { capture_phase: 'pre_dispatch', run_id: input.run_id, step_id: null,
            provider_attempt_id: input.provider_attempt_id ?? null,
            raw_argument_capture: { original_bytes: raw.length, stored_bytes: end,
              max_bytes: MALFORMED_TOOL_ARGUMENT_CAPTURE_MAX_BYTES, truncated: end < raw.length,
              sha256: crypto.createHash('sha256').update(raw).digest('hex') },
            ...streamPieces(call.raw_tool_deltas) },
          validation_status: call.validation_error ? 'invalid' : 'normalized', execution_status: 'skipped',
          error: call.validation_error ?? { code: 'TOOL_CALL_LOST', message: 'Another call was delivered inside this one. Its complete reads ran.' },
          created_at: new Date(),
        }
      })).execute()
    } catch {
      // Diagnostic persistence must not replace the original tool result or expose its text.
    }
  }

  /** Bind only a real canonical step; pre-dispatch refusals deliberately retain step_id=null. */
  async bindMalformedStep(input: {
    tenant_id: string; run_id: string; tool_call_id: string; step_id: string
  }): Promise<void> {
    if (!env.AI_PROVIDER_TRACE_ENABLED || !uuid(input.tenant_id) || !uuid(input.run_id) || !uuid(input.step_id)) return
    try {
      await this.db.updateTable('ai_tool_call_trace').set({
        result_summary: sql`jsonb_set(result_summary, '{step_id}', to_jsonb(${input.step_id}::text), true)`,
      }).where('tenant_id', '=', input.tenant_id).where('tool_call_id', '=', input.tool_call_id)
        .where(sql<string>`result_summary ->> 'run_id'`, '=', input.run_id)
        .where('validation_status', '=', 'invalid').execute()
    } catch {
      // A missing/private trace must not change canonical execution or its failure contract.
    }
  }

  async recordMany(input: {
    tenant_id: string
    trace_id: string
    ai_call_trace_id?: string | null
    tool_calls: SaraToolCall[]
    results: SaraToolExecutionResult[]
  }): Promise<void> {
    if (!env.AI_PROVIDER_TRACE_ENABLED || input.tool_calls.length === 0) return
    const resultsById = new Map(input.results.map((result) => [result.tool_call_id, result]))
    try {
      await this.db
        .insertInto('ai_tool_call_trace')
        .values(
          input.tool_calls.map((call) => {
            const result = resultsById.get(call.id)
            return {
              id: crypto.randomUUID(),
              tenant_id: input.tenant_id,
              ai_call_trace_id: input.ai_call_trace_id ?? null,
              trace_id: input.trace_id,
              tool_call_id: call.id,
              provider_call_id: call.provider_call_id ?? null,
              tool_name: call.name,
              raw_arguments: call.raw_arguments_text ?? null,
              normalized_arguments: call.arguments_json,
              result_summary: result
                ? {
                    status: result.status,
                    content_length: result.content.length,
                    error_code: result.error?.code,
                  }
                : null,
              validation_status: call.validation_error ? 'invalid' : 'valid',
              execution_status:
                result?.status === 'success' ? 'success' : result ? 'failed' : 'skipped',
              error: call.validation_error
                ? call.validation_error
                : result?.error
                  ? result.error
                  : null,
              created_at: new Date(),
            }
          })
        )
        .execute()
    } catch {
      // Trace writes must never fail the model/tool loop.
    }
  }
}

export const aiToolCallTraceService = new AIToolCallTraceService()
