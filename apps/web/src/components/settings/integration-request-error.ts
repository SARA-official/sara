type Translate = (key: string) => string

// Only known Core codes and HTTP status numbers may reach a notice. A provider's
// text can include a submitted key or a private server diagnostic.
const reasons: Record<string, string> = {
  CAPABILITIES_TIMEOUT: 'capabilitiesTimeout',
  RUNTIME_TIMEOUT: 'runtimeTimeout',
  WORKSPACE_TIMEOUT: 'workspaceTimeout',
  INVALID_REQUEST: 'invalid',
  MODEL_UNKNOWN: 'model',
  MODEL_DEPRECATED: 'model',
  MODEL_SELECTION_ID_REQUIRED: 'model',
  EMBEDDING_MODEL_NOT_APPROVED: 'model',
  RUNTIME_PROFILE_INVALID: 'invalid',
  PROVIDER_MISMATCH: 'provider',
  PROVIDER_UNKNOWN: 'provider',
  PROTOCOL_MISMATCH: 'provider',
  UNSUPPORTED_REASONING_EFFORT: 'level',
  UNSUPPORTED_THINKING: 'level',
  UNSUPPORTED_REASONING: 'level',
  UNSUPPORTED_THINKING_BUDGET: 'level',
  THINKING_BUDGET_OUT_OF_RANGE: 'level',
  OPTIONAL_PROFILE_UNAVAILABLE: 'profile',
  NO_RUNTIME_BINDING_FOUND: 'profile',
  WORKSPACE_DEFAULT_USED: 'defaultUsed',
  INVALID_MANIFEST: 'manifest',
  DEFINITION_VERSION_CONFLICT: 'conflict',
  CONNECTION_REVISION_CONFLICT: 'conflict',
  CONNECTOR_ACTION_UNSUPPORTED: 'unsupported',
  CONNECTOR_CATALOG_UNAVAILABLE: 'unavailable',
  CONNECTOR_DEFINITION_UNAVAILABLE: 'unavailable',
  CONNECTOR_PUBLICATION_UNAVAILABLE: 'unavailable',
  OAUTH_APP_NOT_CONFIGURED: 'application',
  OAUTH_CALLBACK_MISMATCH: 'callback',
  CATALOG_MODEL_NOT_AVAILABLE: 'model',
  MODEL_NOT_APPROVED: 'model',
  MODEL_CATALOG_NOT_LOADED: 'catalog',
  MODEL_CATALOG_UNAVAILABLE: 'catalog',
  RUNTIME_PROFILE_SYNC_FAILED: 'partial',
  SYNC_FAILED: 'partial',
  THINKING_LEVEL_ADJUSTED: 'thinking',
  KEY_TEST_FAILED: 'key',
  LOCATION_NOT_CONFIRMED: 'location',
}

const httpReasons: Record<number, string> = {
  400: 'invalid', 401: 'signIn', 403: 'forbidden', 404: 'missing',
  409: 'conflict', 422: 'invalid', 429: 'busy',
}

export function integrationFailure(status: number, body: unknown) {
  const data = body as { code?: string; error?: { code?: string } } | null
  return { status, code: data?.code ?? data?.error?.code }
}

export function parseIntegrationFailure(text: string, status = 0) {
  try {
    return integrationFailure(status, JSON.parse(text))
  } catch {
    return { status, code: undefined }
  }
}

export function integrationError(t: Translate, cause: unknown, operation?: string) {
  const { status, code } = cause instanceof Error && !('code' in cause)
    ? parseIntegrationFailure(cause.message, 'status' in cause && typeof cause.status === 'number' ? cause.status : 0)
    : (cause ?? {}) as { status?: number; code?: string }
  const known = typeof code === 'string' && Object.hasOwn(reasons, code)
  const http = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600
  const reason = known ? reasons[code] : http ? httpReasons[status] ?? 'unavailable' : 'failed'
  const identifier = known ? code : http ? status : 'REQUEST_FAILED'
  return [operation, t(reason), `(${identifier})`].filter(Boolean).join(' ')
}
