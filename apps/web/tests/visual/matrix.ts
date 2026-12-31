/**
 * Baseline namespaces. The first `--`-separated segment of every baseline filename.
 *
 * Each namespace is an independent inventory: adding one cannot rename, move, or invalidate an
 * image in another. That is the whole point of making the segment a parameter — the accepted
 * `design-system--*` set stays byte-identical while a route namespace is added beside it.
 */
export const VISUAL_ROUTE_NAMESPACES = ['design-system', 'chat', 'start', 'tasks'] as const

export type VisualRouteNamespace = (typeof VISUAL_ROUTE_NAMESPACES)[number]

/** The design-system catalogue namespace. Default of `visualBaselineName`, so it is unchanged. */
export const VISUAL_ROUTE = 'design-system' satisfies VisualRouteNamespace

/** The chat route namespace. Declared here; its baselines are captured by the chat visual task. */
export const CHAT_VISUAL_ROUTE = 'chat' satisfies VisualRouteNamespace

/** The Start route namespace (`/`, the surface the product calls Today). Added by 6A. */
export const START_VISUAL_ROUTE = 'start' satisfies VisualRouteNamespace

/** The tasks route namespace. Declared here; its baselines are captured by the tasks visual task. */
export const TASKS_VISUAL_ROUTE = 'tasks' satisfies VisualRouteNamespace

/** Where each namespace is captured from. Relative, resolved against `PLAYWRIGHT_BASE_URL`. */
export const VISUAL_ROUTE_PATHS = {
  'design-system': '/design-system',
  chat: '/chat',
  start: '/',
  tasks: '/tasks',
} as const satisfies Readonly<Record<VisualRouteNamespace, string>>

export const VISUAL_PREVIEW_ROOT = 'main[data-theme-preference]' as const

export const VISUAL_LOCALES = {
  en: 'en-GB',
  de: 'de-AT',
} as const

export type VisualLocale = keyof typeof VISUAL_LOCALES
export type VisualTheme = 'light' | 'system'

export const STANDARD_VIEWPORTS = {
  'mobile-390x844': { width: 390, height: 844, hasTouch: true, isMobile: true },
  'desktop-1440x900': { width: 1440, height: 900, hasTouch: false, isMobile: false },
} as const

export const EXTENDED_VIEWPORTS = {
  'tablet-768x1024': { width: 768, height: 1024, hasTouch: true, isMobile: false },
  'desktop-1024x768': { width: 1024, height: 768, hasTouch: false, isMobile: false },
  'wide-1728x1117': { width: 1728, height: 1117, hasTouch: false, isMobile: false },
} as const

export type StandardViewportName = keyof typeof STANDARD_VIEWPORTS
export type ExtendedViewportName = keyof typeof EXTENDED_VIEWPORTS
export type VisualViewportName = StandardViewportName | ExtendedViewportName

export const VISUAL_STATES = [
  'comfortable',
  'compact',
  'contrast-high',
  'text-scale-x-large',
  'reading-spacing-increased',
  'long-text',
] as const

export type VisualState = (typeof VISUAL_STATES)[number]

/**
 * The `/chat` namespace's own capture states.
 *
 * Deliberately separate from `VISUAL_STATES`: those are the design-system catalogue's appearance
 * modes, and the accepted 61-image inventory is pinned to that exact list. A route namespace names
 * what is on the screen instead. `entry` is what `/chat` renders with no Core behind it — the entry
 * pane and the composer; every thread-dependent state is covered by component tests rather than by
 * an image of a stubbed thread.
 */
export const CHAT_VISUAL_STATES = ['entry'] as const

export type ChatVisualState = (typeof CHAT_VISUAL_STATES)[number]

/**
 * The `/tasks` namespace's own capture state.
 *
 * `board` is the route's default rendering: the 64px toolbar and the five lanes, with a fixed set
 * of tasks in them. One state, for the same reason chat captures one — the table is the same query
 * in a second shape and is covered by component tests, and every other state on this route (empty,
 * filtered-empty, forbidden, error, loading) is a notice whose text is what matters, which an image
 * proves less well than the tests that read it.
 */
export const TASKS_VISUAL_STATES = ['board'] as const

export type TasksVisualState = (typeof TASKS_VISUAL_STATES)[number]

/**
 * Where the chat namespace's images live: a directory *inside* `baselines/`, so the accepted
 * inventory's own flat listing — which the matrix contract counts — cannot change when a chat
 * baseline is added.
 */
export const CHAT_BASELINE_DIRECTORY = 'tests/visual/baselines/chat' as const

/** The same arrangement for the tasks namespace, for the same reason. */
export const TASKS_BASELINE_DIRECTORY = 'tests/visual/baselines/tasks' as const

/**
 * The `/` namespace's own capture state.
 *
 * One state, `desk`: the whole composition — greeting, your day, where you left off, decisions,
 * agent updates, the three quiet sections, the numbers wall and the docked ask box — against a
 * fixture that answers `GET /api/start` with a populated read model. That is what the route *is*;
 * its loading, empty, partial, error and forbidden states each replace the desk with a single
 * notice and are proved by the composition tests in `features/start/__tests__/StartScreen.test.tsx`
 * rather than by five nearly identical images of one paragraph.
 *
 * Separate from `VISUAL_STATES` for the same reason the chat namespace is: those are the
 * design-system catalogue's appearance modes, and the accepted 61-image inventory is pinned to that
 * exact list.
 */
export const START_VISUAL_STATES = ['desk'] as const

export type StartVisualState = (typeof START_VISUAL_STATES)[number]

/**
 * Where the Start namespace's images live: a directory *inside* `baselines/`, on the same rule the
 * chat namespace follows — the accepted inventory's flat listing, which the matrix contract counts,
 * cannot change when a Start baseline is added.
 */
export const START_BASELINE_DIRECTORY = 'tests/visual/baselines/start' as const

export const LAYOUT_SECTION_NAMES = [
  'AppFrame',
  'DocumentLayout',
  'WorkspaceLayout',
  'SplitLayout',
  'CanvasLayout',
] as const

export const NAVIGATION_PREVIEW_NAMES = [
  'GlobalNavigation',
  'TopHeader',
  'MobileNavigation',
  'MobileDrawer',
] as const

export const SPLIT_MOBILE_SHEET_BASELINE =
  'design-system--en--light--mobile-390x844--split-mobile-sheet.png' as const

export interface VisualProjectMetadata {
  captureScreenshots: boolean
  themePreference: VisualTheme
  uiLocale: VisualLocale
  viewportName: VisualViewportName
}

export function visualProjectName(metadata: VisualProjectMetadata): string {
  return `${metadata.uiLocale}-${metadata.themePreference}-${metadata.viewportName}`
}

/**
 * The theme segment is the fixed literal `light`: `system` projects resolve to light and must not
 * produce a second image. The route segment defaults to the design-system catalogue, so every
 * existing call site keeps producing the exact name it produced before.
 */
export function visualBaselineName(
  locale: VisualLocale,
  viewport: VisualViewportName,
  state: VisualState | ChatVisualState | StartVisualState | TasksVisualState,
  route: VisualRouteNamespace = VISUAL_ROUTE
): string {
  return `${route}--${locale}--light--${viewport}--${state}.png`
}

/** The namespace a committed baseline belongs to, or null if the name is not a baseline name. */
export function visualRouteNamespaceOf(filename: string): VisualRouteNamespace | null {
  const [namespace] = filename.split('--')
  return VISUAL_ROUTE_NAMESPACES.find((candidate) => candidate === namespace) ?? null
}

export const STANDARD_CONTEXT_COUNT =
  Object.keys(VISUAL_LOCALES).length *
  (['light', 'system'] satisfies VisualTheme[]).length *
  Object.keys(STANDARD_VIEWPORTS).length

export const STANDARD_BASELINE_COUNT =
  Object.keys(VISUAL_LOCALES).length * Object.keys(STANDARD_VIEWPORTS).length * VISUAL_STATES.length

export const EXTENDED_BASELINE_COUNT =
  Object.keys(VISUAL_LOCALES).length * Object.keys(EXTENDED_VIEWPORTS).length * VISUAL_STATES.length

export const SPLIT_MOBILE_SHEET_BASELINE_COUNT = 1

export const TOTAL_BASELINE_COUNT =
  STANDARD_BASELINE_COUNT + EXTENDED_BASELINE_COUNT + SPLIT_MOBILE_SHEET_BASELINE_COUNT
