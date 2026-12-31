import { runtimeProfileResolver } from './profiles'
import { withChatThreadThinking } from './profiles/chatThreadThinking'
import { withCompanionRuntimeKey } from './profiles/companionProfile'
import type { DisabledRuntimeProfile, ResolvedRuntimeProfile, RuntimeProfileResolveInput } from './profiles'

export async function resolveRuntimeProfile(
  input: RuntimeProfileResolveInput
): Promise<ResolvedRuntimeProfile> {
  // A chat conversation may carry its own thinking choice (chatThreadThinking.ts). It is applied
  // here so the agent loop — the one caller — receives a profile that already says what this
  // conversation asked for, without the loop knowing the feature exists.
  return withChatThreadThinking(
    input,
    await runtimeProfileResolver.resolve(await withCompanionRuntimeKey(input))
  )
}

export type { ResolvedRuntimeProfile, RuntimeProfileResolveInput }

/** Optional normalizer OFF is resolved before credentials or model dispatch. */
export async function resolveOptionalRuntimeProfile(
  input: RuntimeProfileResolveInput & { runtimeKey: 'canonical_agent.tool_intent_normalizer' }
): Promise<ResolvedRuntimeProfile | DisabledRuntimeProfile> {
  const resolved = await runtimeProfileResolver.resolveOptional(input)
  if (resolved.profile === null) return resolved
  return withChatThreadThinking(input, resolved)
}
