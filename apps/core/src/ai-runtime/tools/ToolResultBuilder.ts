import type { SaraToolMessage } from '../messages'
import type { SaraToolExecutionResult } from './canonicalTool'

function resultContent(result: SaraToolExecutionResult): string {
  if (result.status === 'success') return result.content
  return JSON.stringify({
    error_code: result.error?.code || 'TOOL_EXECUTION_ERROR',
    message: result.error?.message || result.content || 'Tool execution failed.',
    details: result.error?.details || {},
  })
}

export class ToolResultBuilder {
  toCanonicalToolMessages(results: SaraToolExecutionResult[]): SaraToolMessage[] {
    return results.map((result) => ({
      role: 'tool',
      tool_call_id: result.tool_call_id,
      tool_name: result.tool_name,
      content: resultContent(result),
      is_error: result.status === 'error',
      metadata: result.metadata,
    }))
  }

  toOpenAIChatToolMessages(results: SaraToolExecutionResult[]): unknown[] {
    return results.map((result) => ({
      role: 'tool',
      tool_call_id: result.tool_call_id,
      content: resultContent(result),
    }))
  }

  toOpenAIResponsesFunctionOutputs(results: SaraToolExecutionResult[]): unknown[] {
    return results.map((result) => ({
      type: 'function_call_output',
      call_id: result.tool_call_id,
      output: resultContent(result),
    }))
  }

  toDeepSeekChatToolMessages(results: SaraToolExecutionResult[]): unknown[] {
    return this.toOpenAIChatToolMessages(results)
  }

  toAnthropicToolResultBlocks(results: SaraToolExecutionResult[]): unknown[] {
    return results.map((result) => ({
      type: 'tool_result',
      tool_use_id: result.tool_call_id,
      content: resultContent(result),
      is_error: result.status === 'error' || undefined,
    }))
  }

  toZaiChatToolMessages(results: SaraToolExecutionResult[]): unknown[] {
    return this.toOpenAIChatToolMessages(results)
  }
}

export const toolResultBuilder = new ToolResultBuilder()
