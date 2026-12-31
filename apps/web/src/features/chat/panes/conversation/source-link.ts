const SAFE_TASK_SOURCE_URL =
  /^\/tasks\?task=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface SafeSourceLink {
  href: string
  domain: string
}

/** Where a source leads, when that is a place a link may go. */
export function safeSourceLink(value: string | null): SafeSourceLink | null {
  if (!value) return null
  if (SAFE_TASK_SOURCE_URL.test(value)) return { href: value, domain: 'SARA' }

  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return { href: parsed.href, domain: parsed.hostname }
  } catch {
    return null
  }
}

/**
 * Where a source can be opened: its own link, and for a conversation that carries none the conversation
 * itself. Null where there is nowhere to go.
 */
export function sourceHref(source: { url: string | null; entityType: string | null; entityId: string | null }): string | null {
  return safeSourceLink(source.url)?.href ??
    (source.entityType === 'chat_thread' && source.entityId ? `/chat?conversation=${encodeURIComponent(source.entityId)}` : null)
}
