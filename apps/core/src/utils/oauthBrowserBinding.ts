import * as crypto from 'crypto'

export type OAuthBrowserBindingProvider = 'google' | 'microsoft' | 'pipedrive' | 'hubspot'

export interface OAuthBrowserBinding {
  flowId: string
  cookieName: string
  cookieValue: string
  digest: string
}

const FLOW_ID_PATTERN = /^[a-f0-9]{32}$/u
const COOKIE_VALUE_PATTERN = /^[A-Za-z0-9_-]{43}$/u
const DIGEST_PATTERN = /^[a-f0-9]{64}$/u

export function createOAuthBrowserBinding(
  provider: OAuthBrowserBindingProvider
): OAuthBrowserBinding {
  const flowId = crypto.randomBytes(16).toString('hex')
  const cookieValue = crypto.randomBytes(32).toString('base64url')
  const cookieName = oauthBrowserBindingCookieName(provider, flowId)
  if (!cookieName) throw new Error('Failed to create OAuth browser binding cookie name')
  return {
    flowId,
    cookieName,
    cookieValue,
    digest: crypto.createHash('sha256').update(cookieValue).digest('hex'),
  }
}

export function oauthBrowserBindingCookieName(
  provider: OAuthBrowserBindingProvider,
  flowId: string
): string | null {
  if (!FLOW_ID_PATTERN.test(flowId)) return null
  return `sara_oauth_${provider}_${flowId}`
}

export function matchesOAuthBrowserBinding(input: {
  cookieHeader: string | undefined
  provider: OAuthBrowserBindingProvider
  flowId: string
  expectedDigest: string
}): boolean {
  const cookieName = oauthBrowserBindingCookieName(input.provider, input.flowId)
  if (!cookieName || !DIGEST_PATTERN.test(input.expectedDigest)) return false

  const cookieValue = input.cookieHeader
    ?.split(';')
    .map((part) => part.trim())
    .map((part) => {
      const separator = part.indexOf('=')
      return separator > 0 ? [part.slice(0, separator), part.slice(separator + 1)] : null
    })
    .find((entry): entry is [string, string] => entry?.[0] === cookieName)?.[1]

  if (!cookieValue || !COOKIE_VALUE_PATTERN.test(cookieValue)) return false

  const actualDigest = crypto.createHash('sha256').update(cookieValue).digest()
  const expectedDigest = Buffer.from(input.expectedDigest, 'hex')
  return crypto.timingSafeEqual(actualDigest, expectedDigest)
}

export function serializeOAuthBrowserBindingCookie(input: {
  cookieName: string
  cookieValue: string
  callbackPath: string
  maxAgeSeconds: number
  secure: boolean
}): string {
  const attributes = [
    `${input.cookieName}=${input.cookieValue}`,
    `Path=${input.callbackPath}`,
    `Max-Age=${Math.max(0, Math.floor(input.maxAgeSeconds))}`,
    'HttpOnly',
    'SameSite=Lax',
  ]
  if (input.secure) attributes.push('Secure')
  return attributes.join('; ')
}

export function clearOAuthBrowserBindingCookie(input: {
  cookieName: string
  callbackPath: string
  secure: boolean
}): string {
  const attributes = [
    `${input.cookieName}=`,
    `Path=${input.callbackPath}`,
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'HttpOnly',
    'SameSite=Lax',
  ]
  if (input.secure) attributes.push('Secure')
  return attributes.join('; ')
}

export function usesSecureOAuthBrowserCookie(publicAppUrl: string): boolean {
  try {
    return new URL(publicAppUrl).protocol === 'https:'
  } catch {
    return false
  }
}
