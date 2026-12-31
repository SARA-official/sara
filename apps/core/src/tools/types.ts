import type { z } from 'zod'
import type { CoreEngineSource } from '../coreengine'

export type ToolTier = 'tier1' | 'tier2'
export type ToolRisk = 'read_only' | 'mutation' | 'destructive'

export interface ToolRequires {
  env?: string[]
  connectors?: string[]
  [key: string]: unknown
}

export interface ToolExecutionContext {
  tenant_id: string
  principal_type: 'human' | 'agent' | 'system'
  principal_id: string
  source: CoreEngineSource
  mode: 'talk' | 'command'
  trace_id: string
  thread_id?: string
  active_hat_id?: string | null
}

export interface ToolDef<TSchema extends z.ZodTypeAny = z.ZodTypeAny> {
  tool_key: string
  display_name: string
  description: string
  category: string
  tier: ToolTier
  risk: ToolRisk
  intent_family: string
  keywords: string[]
  negative_keywords: string[]
  requires?: ToolRequires
  schema: TSchema
  handler: (ctx: ToolExecutionContext, args: z.infer<TSchema>) => Promise<unknown>
}
