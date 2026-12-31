/**
 * Which phone footer the reader uses, kept in a cookie like the other layout choices: the server
 * reads it, renders the chosen footer at once, and only that footer's code is loaded.
 */

export const PHONE_FOOTER_STYLE_COOKIE = 'SARA_PHONE_FOOTER_STYLE'
const MAX_AGE = 31_536_000

export type PhoneFooterStyle = 'classic' | 'liquid'
export const DEFAULT_PHONE_FOOTER_STYLE: PhoneFooterStyle = 'liquid'

export function readPhoneFooterStyle(header?: string): PhoneFooterStyle | null {
  const source = header ?? (typeof document === 'undefined' ? '' : document.cookie)
  const prefix = `${PHONE_FOOTER_STYLE_COOKIE}=`
  const hit = source
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
  const value = hit?.slice(prefix.length)
  return value === 'classic' || value === 'liquid' ? value : null
}

export function writePhoneFooterStyle(style: PhoneFooterStyle): void {
  if (typeof document === 'undefined') return
  const secure = typeof window !== 'undefined' && window.location.protocol === 'https:'
  document.cookie = `${PHONE_FOOTER_STYLE_COOKIE}=${style}; Path=/; Max-Age=${MAX_AGE}; SameSite=Lax${secure ? '; Secure' : ''}`
}
