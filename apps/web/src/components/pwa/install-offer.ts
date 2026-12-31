/**
 * The one result of "should this device be offered SARA as an app", kept in a cookie so the next
 * opening of Today can draw the card with its first paint, also on the server. Read by both sides.
 */
export const INSTALL_OFFER_COOKIE = 'sara_pwa_offer'

/** `prompt`: the browser has its own install window. The others are explained in words. */
export type InstallWay = 'prompt' | 'ios' | 'ios-browser'

/** The sign-in, not the token: `session_id` stays the same through every token renewal. */
export function signInId(accessToken: string | null | undefined): string | null {
  const payload = accessToken?.split('.')[1]
  if (!payload) return null
  try {
    const id = (JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { session_id?: unknown }).session_id
    return typeof id === 'string' && id ? id : null
  } catch {
    return null
  }
}

/** The stored way, only when it was decided for this very sign-in. */
export function offeredWay(cookieValue: string | null | undefined, signIn: string | null): InstallWay | null {
  if (!cookieValue || !signIn) return null
  const [id, way] = cookieValue.split('.')
  return id === signIn && (way === 'prompt' || way === 'ios' || way === 'ios-browser') ? way : null
}
