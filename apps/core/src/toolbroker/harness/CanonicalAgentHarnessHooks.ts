export type CanonicalAgentHarnessHookPoint =
  | 'before_intent_resolution'
  | 'after_intent_resolution'
  | 'before_tool_execution'
  | 'after_tool_execution'
  | 'on_cancellation'
  | 'on_timeout'
  | 'before_response_finalization'
  | 'after_response_finalization'
  | 'memory_candidate_creation'

export type CanonicalAgentHarnessHookRisk = 'policy' | 'observability'

export interface CanonicalAgentHarnessHookContext {
  point: CanonicalAgentHarnessHookPoint
  tenantId: string
  userId: string | null
  agentId: string
  sourceType: 'chat' | 'task' | 'chore' | 'research'
  sourceEntityId: string
  sessionId: string
  runId: string
  toolName?: string | null
  payload?: Record<string, unknown> | null
  resolution?: Record<string, unknown> | null
  outcome?: 'success' | 'error' | 'cancelled' | 'timed_out' | null
}

export interface CanonicalAgentHarnessHook {
  id: string
  point: CanonicalAgentHarnessHookPoint
  risk: CanonicalAgentHarnessHookRisk
  run(context: CanonicalAgentHarnessHookContext): Promise<void> | void
}

export interface CanonicalAgentHarnessHookDispatchResult {
  warnings: Array<{ hook_id: string; message: string }>
  blocked: { hook_id: string; message: string } | null
}

/**
 * A small, typed extension seam for the Canonical-agent runtime. It deliberately
 * does not decide tool routing or provider mechanics. Policy hooks may block
 * a lifecycle transition; observation hooks are isolated and surfaced as
 * traceable warnings instead of failing a user run.
 */
export class CanonicalAgentHarnessHookRegistry {
  private readonly hooks = new Map<CanonicalAgentHarnessHookPoint, CanonicalAgentHarnessHook[]>()

  register(hook: CanonicalAgentHarnessHook): () => void {
    const registered = this.hooks.get(hook.point) ?? []
    this.hooks.set(hook.point, [...registered, hook])
    return () => {
      const current = this.hooks.get(hook.point) ?? []
      this.hooks.set(
        hook.point,
        current.filter((candidate) => candidate !== hook)
      )
    }
  }

  clear(): void {
    this.hooks.clear()
  }

  async dispatch(
    context: CanonicalAgentHarnessHookContext
  ): Promise<CanonicalAgentHarnessHookDispatchResult> {
    const warnings: Array<{ hook_id: string; message: string }> = []
    for (const hook of this.hooks.get(context.point) ?? []) {
      try {
        await hook.run(context)
      } catch (error) {
        const message =
          error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500)
        if (hook.risk === 'policy') {
          return {
            warnings,
            blocked: { hook_id: hook.id, message },
          }
        }
        warnings.push({ hook_id: hook.id, message })
      }
    }
    return { warnings, blocked: null }
  }
}

export const canonicalAgentHarnessHooks = new CanonicalAgentHarnessHookRegistry()
