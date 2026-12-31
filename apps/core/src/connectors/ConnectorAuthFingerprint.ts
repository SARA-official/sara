import { createHash } from 'node:crypto'

export type ConnectorAuthMode = 'api_key_header' | 'api_key_query' | 'bearer' | 'none'

/** Shared with the existing uConnector auth verifier so connection updates keep one fingerprint contract. */
export function connectorAuthFingerprint(input: {
  base_url: string
  auth_mode: ConnectorAuthMode
  auth_header_name?: string | null
  auth_query_param_name?: string | null
  auth_value_template?: string | null
  static_headers_json?: Record<string, string> | null
}): string {
  const staticHeaders = Object.fromEntries(Object.entries(input.static_headers_json ?? {})
    .map(([name, value]) => [name.toLowerCase(), value.trim()] as const)
    .sort(([left], [right]) => left.localeCompare(right)))
  return createHash('sha256')
    .update(
      JSON.stringify({
        base_url: input.base_url,
        auth_mode: input.auth_mode,
        auth_header_name: input.auth_header_name ?? null,
        auth_query_param_name: input.auth_query_param_name ?? null,
        auth_value_template: input.auth_value_template ?? null,
        ...(Object.keys(staticHeaders).length > 0 ? { static_headers_json: staticHeaders } : {}),
      })
    )
    .digest('hex')
}
