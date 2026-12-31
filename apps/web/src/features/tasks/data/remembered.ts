/**
 * What this browser knew last time, per user: enough to draw the right screen at once and to ask
 * for its content without waiting for the directory first. It is never the last word: every value
 * is read again as soon as it is shown.
 */
const PREFIX = 'sara-work:'
const keyOf = (userId: string, name: string) => `${PREFIX}${userId}:${name}`

export function recall<T>(userId: string | undefined, name: string): T | undefined {
  if (!userId || typeof window === 'undefined') return undefined
  try {
    const raw = window.localStorage.getItem(keyOf(userId, name))
    return raw === null ? undefined : (JSON.parse(raw) as T)
  } catch {
    return undefined
  }
}

export function remember(userId: string | undefined, name: string, value: unknown): void {
  if (!userId || typeof window === 'undefined') return
  try {
    window.localStorage.setItem(keyOf(userId, name), JSON.stringify(value))
  } catch {
    /* A full or blocked storage only costs the head start. */
  }
}
