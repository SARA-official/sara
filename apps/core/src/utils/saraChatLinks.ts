import { isOwnPublicOrigin } from './publicUrls'

/** URL syntax only. The canonical Chat reader still owns tenant/user/private-thread access. */
export function resolveConfiguredSaraChatLink(url: URL): { conversationId: string | null } | null {
  if (!isOwnPublicOrigin(url) || url.pathname.replace(/\/+$/u, '') !== '/chat') return null
  const configured = [
    process.env.PUBLIC_URL, process.env.APP_PUBLIC_URL, process.env.NEXT_PUBLIC_APP_URL,
    ...(process.env.CORS_ORIGIN ?? '').split(','),
  ]
  const admitted = configured.some(value => {
    if (!value?.trim() || value.trim() === '*') return false
    try {
      const origin = new URL(value.trim())
      return !origin.username && !origin.password && isOwnPublicOrigin(origin) && origin.origin === url.origin
    } catch {
      return false
    }
  })
  if (!admitted) return null
  const conversations = url.searchParams.getAll('conversation')
  return { conversationId: !url.username && !url.password && conversations.length === 1
    ? conversations[0] || null : null }
}
