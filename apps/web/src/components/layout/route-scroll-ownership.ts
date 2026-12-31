/**
 * Which routes own their own scrolling, and therefore skip the shell's compatibility scroller.
 *
 * `AppShell` wraps every route in one `legacy-route-compatibility` scroller so pre-redesign
 * pages keep the single page scroll they were written against. A migrated route arrives with a
 * layout primitive that already declares its scroll model (`ROUTE_LAYOUT_TYPES`: `document`,
 * `workspace`, `split`, `canvas`). Nesting such a route inside the compatibility scroller gives
 * it two nested scrollers, and a `split` route loses the one property that defines it — two
 * panes that scroll independently.
 *
 * The decision is deliberately a small named list rather than a route prop: the shell renders
 * above the route, so it cannot read anything the route publishes without the route having
 * mounted first, and a mid-render handshake would flicker between the two scroll models. The
 * shape mirrors `STANDALONE_PATHS` in `RootExperienceBoundary` on purpose — it is the same kind
 * of question about the same kind of boundary, so it should read the same way.
 *
 * This list is a strangler boundary and is expected to grow until the compatibility scroller has
 * no routes left. DAM owns its own panes before its whole directory is declared migrated in
 * `apps/web/scripts/migrated-directories.json`.
 */
const SCROLL_OWNING_PATHS = [
  '/chat',
  '/dam',
  '/help',
  '/tasks',
  '/today',
  '/work',
  '/settings/sara/proactive',
] as const

export function routeOwnsScroll(pathname: string | null | undefined): boolean {
  if (!pathname) return false
  return SCROLL_OWNING_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`))
}
