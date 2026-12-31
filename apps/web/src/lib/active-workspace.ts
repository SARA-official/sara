const STORAGE_PREFIX = 'sara.active-workspace'
const CHANGE_EVENT = 'sara:active-workspace-changed'
const COOKIE_NAME = 'sara.active-workspace'
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365

export interface ActiveWorkspaceCookie {
  userId: string
  tenantId: string
}

function storageKey(userId: string): string {
  return `${STORAGE_PREFIX}:${userId}`
}

function cookieValue(userId: string, tenantId: string): string {
  return encodeURIComponent(`v1:${userId}:${tenantId}`)
}

function parseCookieValue(value: string | undefined): ActiveWorkspaceCookie | null {
  if (!value) return null
  try {
    const [version, userId, tenantId, extra] = decodeURIComponent(value).split(':')
    if (version !== 'v1' || !userId || !tenantId || extra) return null
    return { userId, tenantId }
  } catch {
    return null
  }
}

function cookieFromHeader(header: string): ActiveWorkspaceCookie | null {
  const value = header
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE_NAME}=`))
    ?.slice(COOKIE_NAME.length + 1)
  return parseCookieValue(value)
}

function writeWorkspaceCookie(userId: string, tenantId: string): void {
  document.cookie = `${COOKIE_NAME}=${cookieValue(userId, tenantId)}; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}; SameSite=Lax; Secure`
}

function clearWorkspaceCookie(userId: string): void {
  const current = cookieFromHeader(document.cookie)
  // A delayed cleanup for the previous session must not erase the new user's selection.
  if (current?.userId !== userId) return
  document.cookie = `${COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax; Secure`
}

/** Reads the untrusted workspace hint. Core remains the authority for user membership. */
export function readActiveWorkspaceCookie(header: string): ActiveWorkspaceCookie | null {
  const candidate = cookieFromHeader(header)
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  return candidate && uuid.test(candidate.userId) && uuid.test(candidate.tenantId)
    ? candidate
    : null
}

/** The workspace that Core's answer named on this page for a user who had none stored here. */
let namedByCore: ActiveWorkspaceCookie | null = null

/**
 * True when Core named this workspace itself: it does so only for a user who has no other one, so every
 * answer it gave him before was already for this workspace. A chosen workspace is never a named one, in
 * this tab or another, because choosing stores it first.
 */
export function isWorkspaceNamedByCore(userId: string, tenantId: string): boolean {
  return namedByCore?.userId === userId && namedByCore.tenantId === tenantId
}

export function getActiveWorkspaceId(userId: string): string | null {
  if (typeof window === 'undefined' || !userId) return null
  const value = window.localStorage.getItem(storageKey(userId))?.trim()
  if (value) {
    const mirrored = cookieFromHeader(document.cookie)
    if (mirrored?.userId !== userId || mirrored.tenantId !== value) {
      writeWorkspaceCookie(userId, value)
    }
    return value
  }
  const bootstrapped = readActiveWorkspaceCookie(document.cookie)
  if (bootstrapped?.userId === userId) {
    namedByCore = bootstrapped
    window.localStorage.setItem(storageKey(userId), bootstrapped.tenantId)
    return bootstrapped.tenantId
  }
  return null
}

export function setActiveWorkspaceId(userId: string, tenantId: string): void {
  if (typeof window === 'undefined' || !userId || !tenantId) return
  namedByCore = null
  window.localStorage.setItem(storageKey(userId), tenantId)
  writeWorkspaceCookie(userId, tenantId)
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { userId, tenantId } }))
}

export function clearActiveWorkspaceId(userId: string): void {
  if (typeof window === 'undefined' || !userId) return
  namedByCore = null
  window.localStorage.removeItem(storageKey(userId))
  clearWorkspaceCookie(userId)
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { userId, tenantId: null } }))
}

export const ACTIVE_WORKSPACE_CHANGE_EVENT = CHANGE_EVENT
