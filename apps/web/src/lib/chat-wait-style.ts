/**
 * Which waiting display the chat shows until the answer arrives, kept in a cookie like the phone
 * footer choice: the server reads it, so the first frame already knows it, and only a reader who
 * chose the stage downloads its code.
 */

export const CHAT_WAIT_STYLE_COOKIE = 'SARA_CHAT_WAIT_STYLE'
const MAX_AGE = 31_536_000

export type ChatWaitStyle = 'dots' | 'stage'
export const DEFAULT_CHAT_WAIT_STYLE: ChatWaitStyle = 'stage'

export function readChatWaitStyle(header?: string): ChatWaitStyle | null {
  const source = header ?? (typeof document === 'undefined' ? '' : document.cookie)
  const prefix = `${CHAT_WAIT_STYLE_COOKIE}=`
  const hit = source
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
  const value = hit?.slice(prefix.length)
  return value === 'dots' || value === 'stage' ? value : null
}

export function writeChatWaitStyle(style: ChatWaitStyle): void {
  if (typeof document === 'undefined') return
  const secure = typeof window !== 'undefined' && window.location.protocol === 'https:'
  document.cookie = `${CHAT_WAIT_STYLE_COOKIE}=${style}; Path=/; Max-Age=${MAX_AGE}; SameSite=Lax${secure ? '; Secure' : ''}`
}
