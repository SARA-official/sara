import type { SaraToolCall } from '../messages'
import type {
  SaraToolDefinition,
  SaraToolExecutionResult,
  SaraToolRuntimeContext,
} from './canonicalTool'

export type CanonicalToolExecutor = (input: {
  toolName: string
  payload: Record<string, unknown>
  runtimeContext: SaraToolRuntimeContext
}) => Promise<string | Record<string, unknown>>

function validateBasicJsonSchema(input: {
  schema: Record<string, unknown>
  payload: Record<string, unknown>
}): { ok: boolean; message?: string } {
  const schema = input.schema
  const required = Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === 'string')
    : []

  for (const field of required) {
    if (!(field in input.payload)) {
      return { ok: false, message: `Missing required field "${field}".` }
    }
  }

  const additionalProperties = schema.additionalProperties
  const properties =
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : null
  if (additionalProperties === false && properties) {
    for (const key of Object.keys(input.payload)) {
      if (!(key in properties)) {
        return { ok: false, message: `Unrecognized field "${key}".` }
      }
    }
  }

  return { ok: true }
}

export class ToolExecutionBridge {
  constructor(private readonly executor?: CanonicalToolExecutor) {}

  async executeToolCalls(input: {
    tool_calls: SaraToolCall[]
    tools: SaraToolDefinition[]
    runtime_context: SaraToolRuntimeContext
  }): Promise<SaraToolExecutionResult[]> {
    const toolsByName = new Map(input.tools.map((tool) => [tool.name, tool]))
    const results: SaraToolExecutionResult[] = []

    for (const call of input.tool_calls) {
      const tool = toolsByName.get(call.name)
      if (!tool) {
        results.push({
          tool_call_id: call.id,
          tool_name: call.name,
          status: 'error',
          content: `Tool "${call.name}" is not available in this runtime.`,
          error: { code: 'TOOL_NOT_AVAILABLE', message: `Tool "${call.name}" is not available.` },
        })
        continue
      }

      if (!tool.allowed_in_lanes.includes(input.runtime_context.lane)) {
        results.push({
          tool_call_id: call.id,
          tool_name: call.name,
          status: 'error',
          content: `Tool "${call.name}" is not allowed in lane "${input.runtime_context.lane}".`,
          error: {
            code: 'TOOL_LANE_NOT_ALLOWED',
            message: `Tool "${call.name}" is not allowed in lane "${input.runtime_context.lane}".`,
          },
        })
        continue
      }

      if (call.validation_error) {
        results.push({
          tool_call_id: call.id,
          tool_name: call.name,
          status: 'error',
          content: call.validation_error.message,
          error: call.validation_error,
        })
        continue
      }

      const validation = validateBasicJsonSchema({
        schema: tool.input_schema,
        payload: call.arguments_json,
      })
      if (!validation.ok) {
        results.push({
          tool_call_id: call.id,
          tool_name: call.name,
          status: 'error',
          content: validation.message || 'Tool argument validation failed.',
          error: {
            code: 'TOOL_ARGUMENT_VALIDATION_FAILED',
            message: validation.message || 'Tool argument validation failed.',
          },
        })
        continue
      }

      if (!this.executor) {
        results.push({
          tool_call_id: call.id,
          tool_name: call.name,
          status: 'error',
          content: 'No canonical tool executor is configured.',
          error: {
            code: 'TOOL_EXECUTOR_NOT_CONFIGURED',
            message: 'No canonical tool executor is configured.',
          },
        })
        continue
      }

      try {
        const executed = await this.executor({
          toolName: call.name,
          payload: call.arguments_json,
          runtimeContext: input.runtime_context,
        })
        const structuredContent =
          executed && typeof executed === 'object' && !Array.isArray(executed)
            ? (executed as Record<string, unknown>)
            : undefined
        results.push({
          tool_call_id: call.id,
          tool_name: call.name,
          status: 'success',
          content: typeof executed === 'string' ? executed : JSON.stringify(executed),
          structured_content: structuredContent,
        })
      } catch (error) {
        results.push({
          tool_call_id: call.id,
          tool_name: call.name,
          status: 'error',
          content: error instanceof Error ? error.message : 'Tool execution failed.',
          error: {
            code: 'TOOL_EXECUTION_FAILED',
            message: error instanceof Error ? error.message : 'Tool execution failed.',
          },
        })
      }
    }

    return results
  }
}
