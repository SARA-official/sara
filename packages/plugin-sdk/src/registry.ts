import {
  HandlerKeySchema,
  type JsonValue,
  type PluginInvocationEnvelope,
  type PluginRuntimeRegistry,
} from '@sara/plugin-contracts'
import type { CapabilityClient } from './capabilities'
import type { PluginLogger } from './logging'

export interface PluginHandlerContext {
  readonly invocation: PluginInvocationEnvelope
  readonly signal: AbortSignal
  readonly capabilities: CapabilityClient
  readonly log: PluginLogger
}

export type PluginHandlerFunction = (
  input: JsonValue,
  context: PluginHandlerContext
) => JsonValue | Promise<JsonValue>

export interface PluginDefinition extends PluginRuntimeRegistry {
  readonly handlers: Readonly<Record<string, PluginHandlerFunction>>
}

/** Registry keys are manifest handler keys. Manifest `export` names are pack-time metadata only. */
export const definePlugin = <
  const THandlers extends Record<string, PluginHandlerFunction>,
>(definition: {
  readonly handlers: THandlers
}): PluginDefinition & { readonly handlers: Readonly<THandlers> } => {
  const entries = Object.entries(definition.handlers)
  if (entries.length === 0) throw new TypeError('A plugin must define at least one handler.')
  for (const [key, handler] of entries) {
    if (!HandlerKeySchema.safeParse(key).success) {
      throw new TypeError(`Invalid manifest handler key: ${key}`)
    }
    if (typeof handler !== 'function') throw new TypeError(`Handler ${key} must be a function.`)
  }
  return Object.freeze({ handlers: Object.freeze({ ...definition.handlers }) })
}
