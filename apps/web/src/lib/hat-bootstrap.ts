import type { Hat } from '@/types/hats'
import { readActiveWorkspaceCookie } from './active-workspace'
import { readCookieSession } from './supabase/cookie-session'

const COOKIE = 'sara.hat-view'
const STORAGE = 'sara.hat-view'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Presentation hint only. It never grants a role or replaces Core's authorization. */
export interface HatBootstrapHint {
  userId: string
  tenantId: string
  hatId: string
  name: string
}

function validHint(value: unknown): value is HatBootstrapHint {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return ['userId', 'tenantId', 'hatId'].every((key) =>
    typeof row[key] === 'string' && UUID.test(row[key] as string)
  ) && typeof row.name === 'string' && row.name.trim().length > 0
}

function parseHint(header = ''): HatBootstrapHint | null {
  try {
    const raw = header.split(';').map((part) => part.trim())
      .find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1)
    if (!raw) return null
    const value = JSON.parse(decodeURIComponent(raw))
    if (value.version !== 1 || !validHint(value)) return null
    return { userId: value.userId, tenantId: value.tenantId, hatId: value.hatId, name: value.name }
  } catch {
    return null
  }
}

export function readHatBootstrapHint(header = ''): HatBootstrapHint | null {
  const hint = parseHint(header)
  const workspace = readActiveWorkspaceCookie(header)
  return hint && (!workspace || workspace.userId === hint.userId && workspace.tenantId === hint.tenantId)
    ? hint : null
}

/** Bind the server's presentation hint to the same persisted session the browser will read.
 * This only decodes SDK storage (including chunks), never refreshes a token or authorizes a request.
 */
export async function readSessionHatBootstrapHint(header = ''): Promise<HatBootstrapHint | null> {
  const hint = readHatBootstrapHint(header)
  if (!hint) return null
  return (await readCookieSession(header))?.userId === hint.userId ? hint : null
}

/** Only the selected, previously returned row is cached, not an incomplete role list. */
export function readHatBootstrap(userId: string, selectedId: string | null): Hat | null {
  try {
    if (typeof window === 'undefined') return null
    const value = JSON.parse(window.localStorage.getItem(STORAGE) ?? 'null')
    if (!value || value.version !== 1 || value.userId !== userId) return null
    const hat = value.hat
    if (!hat || !validHint({ userId, tenantId: hat.tenant_id, hatId: hat.id, name: hat.name })) return null
    if (hat.id !== selectedId) return null
    const workspace = readActiveWorkspaceCookie(document.cookie)
    if (workspace && (workspace.userId !== userId || workspace.tenantId !== hat.tenant_id)) return null
    return hat as Hat
  } catch {
    return null
  }
}

export function clearHatBootstrap(userId?: string): void {
  if (typeof window === 'undefined') return
  try {
    const value = JSON.parse(window.localStorage.getItem(STORAGE) ?? 'null')
    if (!userId || value?.userId === userId) window.localStorage.removeItem(STORAGE)
  } catch {
    try { window.localStorage.removeItem(STORAGE) } catch {}
  }
  try {
    const hint = parseHint(document.cookie)
    if (!userId || !hint || hint.userId === userId) {
      document.cookie = `${COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure`
    }
  } catch {
    // A blocked cookie store cannot change the actual authorized selection.
  }
}

/** Called only with a row from the current authenticated hats response. */
export function writeHatBootstrap(userId: string, hat: Hat): void {
  if (typeof window === 'undefined') return
  const hint = { version: 1, userId, tenantId: hat.tenant_id, hatId: hat.id, name: hat.name }
  if (!validHint(hint)) return
  try {
    window.localStorage.setItem(STORAGE, JSON.stringify({ version: 1, userId, hat }))
    // Remove an older hint first: a browser rejecting an oversized cookie must not keep the wrong role.
    document.cookie = `${COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure`
    document.cookie = `${COOKIE}=${encodeURIComponent(JSON.stringify(hint))}; Path=/; Max-Age=31536000; SameSite=Lax; Secure`
  } catch {
    clearHatBootstrap(userId)
  }
}
