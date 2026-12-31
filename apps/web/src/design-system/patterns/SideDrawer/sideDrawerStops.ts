/** One width the side drawer can rest on. Ascending in a list. */
export interface SideDrawerStop {
  id: string
  /** Width in px. */
  width: number
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

/**
 * The three stops of the composer drawer (approved prototype and handoff section 3), measured against
 * the content width right of the sidebar: standard clamp(500, 40%, 600), wide clamp(680, 58%, 860),
 * full = the available width. Never wider than the room; the list stays ascending.
 */
export function defaultSideDrawerStops(available: number): SideDrawerStop[] {
  const room = Math.max(Math.round(available), 0)
  const standard = Math.min(clamp(Math.round(room * 0.4), 500, 600), room)
  const wide = Math.max(Math.min(clamp(Math.round(room * 0.58), 680, 860), room), standard)
  return [
    { id: 'standard', width: standard },
    { id: 'wide', width: wide },
    { id: 'full', width: room },
  ]
}
