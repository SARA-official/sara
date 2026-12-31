import { combineChunks, parseCookieHeader, stringFromBase64URL } from '@supabase/ssr'

export interface CookieSession {
  accessToken: string | null
  /** The user the stored session names. Core decides whether the token behind it is valid. */
  userId: string | null
  /** Seconds since 1970, as the token says; null when it does not say. */
  expiresAt: number | null
}

/**
 * The session the browser's Supabase client will read from the same cookies (chunks included).
 * This only decodes storage. It never refreshes: a server render cannot store a rotated token, so a
 * refresh here would spend the one the browser is about to use.
 */
export async function readCookieSession(header = ''): Promise<CookieSession | null> {
  try {
    const cookies = new Map(parseCookieHeader(header).map(({ name, value }) => [name, value]))
    const keys = [...new Set([...cookies.keys()].flatMap((name) => {
      const match = /^(sb-.+-auth-token)(?:\.\d+)?$/.exec(name)
      return match ? [match[1]] : []
    }))]
    if (keys.length !== 1) return null
    const raw = await combineChunks(keys[0], (name) => cookies.get(name))
    if (!raw) return null
    const session = JSON.parse(raw.startsWith('base64-') ? stringFromBase64URL(raw.slice(7)) : raw)
    const accessToken = typeof session?.access_token === 'string' ? session.access_token as string : null
    const claims = accessToken ? JSON.parse(stringFromBase64URL(accessToken.split('.')[1] ?? '')) : null
    const userId = claims ? claims.sub : session?.user?.id
    return {
      accessToken,
      userId: typeof userId === 'string' ? userId : null,
      expiresAt: typeof claims?.exp === 'number' ? claims.exp : null,
    }
  } catch {
    return null
  }
}
