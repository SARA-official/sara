import { env } from '../../config/env'

export interface ToolBrokerControlledWriteRuntimeConfig {
  enabled: boolean
}

export function isToolBrokerControlledWriteEnabled(
  config: ToolBrokerControlledWriteRuntimeConfig = {
    enabled: env.TOOL_BROKER_CONTROLLED_WRITES_API_ENABLED,
  }
): boolean {
  // The environment flag is an emergency platform kill switch. Tenant consent
  // is an explicit, revisioned property of the target uConnector connection
  // and is revalidated by the write pipeline immediately before dispatch.
  return config.enabled
}
