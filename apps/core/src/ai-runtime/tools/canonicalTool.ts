export type ToolRiskLevel = 'read' | 'mutation' | 'destructive' | 'external_side_effect'

export interface SaraToolDefinition {
  name: string
  description: string
  input_schema: Record<string, unknown>
  output_schema?: Record<string, unknown>

  runtime_scope: string
  risk_level: ToolRiskLevel

  requires_policy_check: boolean
  allowed_in_lanes: string[]

  examples?: Array<{
    label: string
    input: Record<string, unknown>
  }>

  metadata?: Record<string, unknown>
}

export interface SaraToolRuntimeContext {
  tenant_id: string
  user_id?: string
  agent_id?: string
  hat_id?: string
  thread_id?: string
  run_id?: string
  runtime_key: string
  lane: string
  trace_id: string
  metadata?: Record<string, unknown>
}

export interface SaraToolExecutionRequest {
  tool_call_id: string
  tool_name: string
  arguments_json: Record<string, unknown>
  runtime_context: SaraToolRuntimeContext
}

export interface SaraToolExecutionResult {
  tool_call_id: string
  tool_name: string
  status: 'success' | 'error'
  content: string
  structured_content?: Record<string, unknown>
  error?: {
    code: string
    message: string
    details?: Record<string, unknown>
  }
  metadata?: Record<string, unknown>
}
