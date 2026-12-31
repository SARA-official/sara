/**
 * Declares a route's single scroll-ownership model:
 *
 * - `document`: one page scroll container.
 * - `workspace`: shell-fixed height; the feature owns exactly one internal scroll container.
 * - `split`: each pane owns its own scroll container.
 * - `canvas`: the canvas owns pan/zoom; an inspector may scroll independently.
 */
export const ROUTE_LAYOUT_TYPES = ['document', 'workspace', 'split', 'canvas'] as const
export type RouteLayoutType = (typeof ROUTE_LAYOUT_TYPES)[number]
