import type { CoreEngineSource } from '../coreengine/types'
import { env } from './env'

export function isCoreEngineCanaryEnabled(input: {
  tenantId: string
  source: CoreEngineSource
}): boolean {
  if (!env.CORE_ENGINE_CANARY_ENABLED) {
    return true
  }

  const tenantAllow =
    env.CORE_ENGINE_CANARY_TENANT_IDS.length === 0 ||
    env.CORE_ENGINE_CANARY_TENANT_IDS.includes(input.tenantId)
  const sourceAllow =
    env.CORE_ENGINE_CANARY_CHANNELS.length === 0 ||
    env.CORE_ENGINE_CANARY_CHANNELS.includes(input.source)

  return tenantAllow && sourceAllow
}
