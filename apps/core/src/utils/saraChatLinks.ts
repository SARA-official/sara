import { isOwnPublicOrigin } from './publicUrls'

/** URL syntax only. The canonical Chat reader still owns tenant/user/private-thread access. */
export function resolveConfiguredSaraChatLink(url: URL): { conversationId: string | null } | null {
  if (url.pathname.replace(/\/+$/u, '') !== '/chat') return null
  const names = (value: string | undefined) => {
    if (!value?.trim() || value.trim() === '*') return false
    try {
      const origin = new URL(value.trim())
      return !origin.username && !origin.password && origin.origin === url.origin
    } catch {
      return false
    }
  }
  // The installation's own public address is SARA, whatever its domain. CORS_ORIGIN may also list
  // foreign sites, so from it only our own hosts count.
  const admitted = [process.env.PUBLIC_URL, process.env.APP_PUBLIC_URL, process.env.NEXT_PUBLIC_APP_URL].some(names) ||
    (isOwnPublicOrigin(url) && (process.env.CORS_ORIGIN ?? '').split(',').some(names))
  if (!admitted) return null
  const conversations = url.searchParams.getAll('conversation')
  return { conversationId: !url.username && !url.password && conversations.length === 1
    ? conversations[0] || null : null }
}
