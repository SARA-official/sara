const ALLOWED_ROUTE_QUERY_KEYS = new Set([
  'task',
  'conversation',
  'note',
  'board',
  'view',
  'approval',
])

const FORBIDDEN_METADATA_KEYS = new Set([
  'body',
  'content',
  'raw_text',
  'message',
  'email_body',
  'html',
  'transcript',
  'prompt',
])

export function sanitizeActivityRoute(route: string | null | undefined): string | null {
  if (!route) return null
  try {
    const url = new URL(route, 'https://activity.invalid')
    const query = new URLSearchParams()
    for (const key of ALLOWED_ROUTE_QUERY_KEYS) {
      for (const value of url.searchParams.getAll(key)) query.append(key, value)
    }
    const suffix = query.toString()
    return `${url.pathname}${suffix ? `?${suffix}` : ''}`
  } catch {
    return route.split('?')[0]?.split('#')[0] || null
  }
}

function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeValue)
  if (!value || typeof value !== 'object') return value

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !FORBIDDEN_METADATA_KEYS.has(key.toLowerCase()))
      .map(([key, nested]) => [key, sanitizeValue(nested)])
  )
}

export function sanitizeActivityMetadata(
  metadata?: Record<string, unknown>
): Record<string, unknown> {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {}
  return sanitizeValue(metadata) as Record<string, unknown>
}
