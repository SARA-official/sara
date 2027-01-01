import { getProviderModelCapability } from '../../ai-runtime/capabilities/modelRegistry'
import { directCallThinkingParams } from '../../ai-runtime/capabilities/thinkingControl'
import { runtimeProfileResolver } from '../../ai-runtime/profiles/RuntimeProfileResolver'
import { OBJECT_WIKI_WORKLOAD_KEY } from '../semantic-memory/wiki/ObjectWikiProjectionContracts'
import { ownServerThinkingOff } from '../ModelCapabilityService'

/**
 * Sampling and thinking fields of a wiki page call, as the stored runtime profile sets them.
 *
 * The wiki calls the provider without the adapter layer, and the resolved workload runtime carries
 * the model but not the profile's thinking choice. Without this read the choice in settings had no
 * effect: the call always went out with thinking off.
 *
 * An empty `reasoning_effort` means the provider's own default depth, so nothing is sent for it.
 * `temperature` is left out while thinking, because thinking models ignore it.
 */
export async function resolveObjectWikiGenerationParams(input: {
  readonly tenantId: string
  readonly userId: string
  readonly provider: string
  readonly model: string
  readonly credentialId?: string | null
}): Promise<Record<string, unknown>> {
  const { profile } = await runtimeProfileResolver.resolve({
    tenantId: input.tenantId,
    userId: input.userId,
    runtimeKey: OBJECT_WIKI_WORKLOAD_KEY,
  })
  const capability = getProviderModelCapability({ provider: input.provider, model: input.model })
  const thinking = Boolean(profile.thinking_enabled)
  return {
    ...(thinking ? {} : { temperature: 0 }),
    ...directCallThinkingParams({
      provider: input.provider,
      model: input.model,
      thinkingEnabled: thinking,
      thinkingConfig: profile.thinking_config,
    }),
    ...(thinking || profile.reasoning_enabled ? {}
      : await ownServerThinkingOff(input.tenantId, input.credentialId, input.model)),
    ...(capability?.reasoningParamLocation === 'reasoning_effort' &&
    profile.reasoning_enabled &&
    profile.reasoning_effort
      ? { reasoning_effort: profile.reasoning_effort }
      : {}),
  }
}
