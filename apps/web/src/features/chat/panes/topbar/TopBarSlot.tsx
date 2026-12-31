'use client'

/**
 * The chat route's own places in the shell's top bars.
 *
 * `/chat` draws no header band of its own (D-1): the only bar above the conversation is the shell's
 * — `TopHeader` on a wide viewport, `MobileBar` on a narrow one. Both are rendered by
 * `ShellNavigationProvider`, which sits *above* every route and therefore cannot be handed a
 * handler that only exists inside `ChatScreen`.
 *
 * So the control goes up rather than down: the two bars each expose named nodes and a route portals
 * into them. The shell keeps owning its chrome, the feature keeps owning its handler, and neither
 * imports the other — the only shared thing is a selector, which is exactly the size the contract
 * needs to be.
 *
 * Both bars are filled at once. They never both show: the shell's own stylesheet hides the mobile bar
 * above the breakpoint and the header below it, so the viewport decides which one is on screen.
 */

import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

import {
  MOBILE_BAR_ACTION_SLOT,
  MOBILE_BAR_EDIT_SLOT,
  MOBILE_BAR_LEADING_SLOT,
  MOBILE_BAR_SUBTITLE_SLOT,
  TOP_HEADER_ACTION_SLOT,
  TOP_HEADER_EDIT_SLOT,
} from '@/design-system'

const SLOTS = {
  'header-actions': TOP_HEADER_ACTION_SLOT,
  /** Replaces the title in the wide header while it has content. */
  'header-title': TOP_HEADER_EDIT_SLOT,
  'bar-actions': MOBILE_BAR_ACTION_SLOT,
  /** The phone bar's one back control, before the title. */
  'bar-leading': MOBILE_BAR_LEADING_SLOT,
  /** Takes the whole phone bar while it has content. */
  'bar-title': MOBILE_BAR_EDIT_SLOT,
  /** The route's second title in the phone bar ("Chat · name"). */
  'bar-subtitle': MOBILE_BAR_SUBTITLE_SLOT,
} as const

/**
 * Paints its children into one named place of the shell's bars.
 *
 * The node is read in an effect rather than during render because a portal target has to exist in the
 * DOM before React is told to paint into it, and on the first client render it does not yet. The shell
 * is stable above the route for the lifetime of the route, so one read after mount is enough. A place
 * that is filled only now and then is therefore mounted from the start, with nothing in it.
 */
export function TopBarSlot({ at, children }: { at: keyof typeof SLOTS; children: ReactNode }) {
  const [node, setNode] = useState<Element | null>(null)
  useEffect(() => {
    setNode(document.querySelector(SLOTS[at]))
  }, [at])
  return node ? createPortal(children, node) : null
}
