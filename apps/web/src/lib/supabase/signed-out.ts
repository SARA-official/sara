import { discardActivityEvents } from '@/lib/activity'
import { ENTRY_PATHS } from '@/lib/entry-paths'
import { clearPersistedQueriesOutsideScope } from '@/lib/persisted-query-cache'
import { isDraftKey } from '@/lib/unsent-drafts'

/** How this browser shows SARA, nothing about the person. Every other stored entry goes, drafts see below. */
const DISPLAY_ENTRIES = new RegExp('^(?:theme$|sara\\.(?:appearance|custom-theme|shell\\.navigation-mode|navigation\\.width'
  + '|chat\\.composer\\.edge|contacts\\.columnWidths)|emails-v2:(?:action-bar-pinned|list-pane-width|folder-width|folder-open)$)', 'u')

const ACTIVE_WORKSPACE_COOKIE = 'sara.active-workspace'
const STORED_DATA_LIMIT_MS = 1_000

/** When somebody pressed "Abmelden" in this browser. In storage, because all its tabs have to know. */
const SIGNED_OUT_HERE = 'sara.signed-out-here'
const SIGNED_OUT_HERE_MS = 60_000

/** Before signing out; `false` when it did not work. */
export function noteSignOutHere(asked: boolean): void {
  try {
    if (asked) window.localStorage.setItem(SIGNED_OUT_HERE, String(Date.now()))
    else window.localStorage.removeItem(SIGNED_OUT_HERE)
  } catch {
    // Without storage there are no drafts either.
  }
}

/**
 * A session also ends from another device, or because Auth did not renew it. Whoever was writing then
 * finds the drafts again after signing in. Only signing out here removes them.
 */
function clearEntries(): void {
  try {
    window.sessionStorage.clear()
    const dropDrafts = Date.now() - Number(window.localStorage.getItem(SIGNED_OUT_HERE)) < SIGNED_OUT_HERE_MS
    for (const key of Object.keys(window.localStorage)) {
      if (DISPLAY_ENTRIES.test(key) || key === SIGNED_OUT_HERE || (isDraftKey(key) && !dropDrafts)) continue
      window.localStorage.removeItem(key)
    }
  } catch {
    // Without storage there is nothing to clear.
  }
  document.cookie = `${ACTIVE_WORKSPACE_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure`
}

/**
 * Runs in every tab of this browser when its session is gone: signed out here, in another tab, on
 * another device, or not renewed any more. Loading the sign-in page anew also drops what is in memory.
 */
export async function leaveSignedOut(): Promise<void> {
  clearEntries()
  const discarded = discardActivityEvents()
  if (ENTRY_PATHS.some((path) => window.location.pathname === path || window.location.pathname.startsWith(`${path}/`))) return
  // Views that are still open may write once more while they close.
  window.addEventListener('pagehide', clearEntries, { once: true })
  await Promise.race([
    Promise.all([clearPersistedQueriesOutsideScope(null), discarded]),
    new Promise((resolve) => setTimeout(resolve, STORED_DATA_LIMIT_MS)),
  ])
  window.location.replace('/login')
}

/** "Back" can bring a page back as it was left, with everything on it. */
export function leaveRestoredPageWhenSignedOut(event: PageTransitionEvent): void {
  if (event.persisted && !/(?:^|;\s*)sb-[^=]+-auth-token/u.test(document.cookie)) void leaveSignedOut()
}
