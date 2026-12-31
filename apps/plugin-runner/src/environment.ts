import type { PluginInvocationEnvelope } from '@sara/plugin-contracts'

export const buildChildEnvironment = (
  invocation: PluginInvocationEnvelope,
  scratchPath: string
): Readonly<Record<string, string>> =>
  Object.freeze({
    NODE_ENV: 'production',
    TZ: 'UTC',
    SARA_PLUGIN_RUNTIME_API_VERSION: String(invocation.runtime_api_version),
    SARA_PLUGIN_DISPATCH_ID: invocation.dispatch_id,
    SARA_PLUGIN_ATTEMPT_ID: invocation.attempt_id,
    SARA_PLUGIN_INSTALLATION_ID: invocation.launch_authorization.installation_id,
    SARA_PLUGIN_SCRATCH: scratchPath,
    SARA_PLUGIN_CAPABILITY_REQUEST_FD: '3',
    SARA_PLUGIN_CAPABILITY_RESPONSE_FD: '4',
  })
