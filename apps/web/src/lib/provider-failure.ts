/** Reads only Core's classified public descriptor; never classifies provider diagnostics. */
export function readProviderFailure(error: unknown): { provider: string; reason: string } | null {
  if (!error || typeof error !== 'object') return null
  const details = (error as { details?: unknown }).details
  if (!details || typeof details !== 'object') return null
  const failure = (details as { provider_failure?: unknown }).provider_failure
  if (!failure || typeof failure !== 'object') return null
  const { provider, reason } = failure as { provider?: unknown; reason?: unknown }
  if (typeof provider !== 'string' || !provider.trim() || typeof reason !== 'string') return null
  return ['unavailable', 'timeout', 'connection', 'rate_limit', 'quota', 'billing', 'credentials', 'data_inspection_failed', 'request_rejected'].includes(reason)
    ? { provider, reason }
    : null
}
