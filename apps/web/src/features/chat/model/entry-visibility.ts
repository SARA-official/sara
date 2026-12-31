/**
 * Which pane the conversation column shows: the entry screen or the message list.
 *
 * The decision is pure so it can be proven without a browser, and so the one case that is easy to
 * get wrong is written down where it is decided: **a conversation with no messages is the entry
 * screen, whichever route named it.** Attaching a file creates the thread before the first turn
 * (Core stores a chat upload against a conversation), so an upload leaves a message-less
 * conversation standing in the route — and a reader watching a 124 MB recording go up at 51 %
 * looked at a blank column beside the chip, with the greeting and the starters gone.
 *
 * Two things still keep the entry screen away, and both are about *not knowing* rather than about
 * the route:
 *
 * - A thread that could not be read shows its notice, never the greeting.
 * - A conversation named by a cold URL is reserved as a busy message list until its detail lookup
 *   authorized it. Emptiness there is not established yet, and flashing the entry screen at a
 *   conversation that is about to arrive with forty turns is worse than a brief busy pane.
 *
 * A thread this tab created itself is the exception to the second rule: its messages cache was
 * seeded empty at creation, so its emptiness is known and not awaited.
 *
 * The count handed in is the thread's, not the screen's: a message inside its six-second undo
 * window is hidden from the list, and hiding it must not turn the conversation back into the entry
 * screen while the undo still has somewhere to live.
 */

export interface EntryVisibilityInput {
  /** Messages the thread holds, including a row hidden inside its undo window. */
  messageCount: number
  /** False while the message list is still being read — its answer is not on screen yet. */
  messageListResolved: boolean
  /** True when the thread itself could not be read. */
  threadFailed: boolean
  /** True while the route names a conversation whose detail lookup has not authorized it yet. */
  threadAuthorityPending: boolean
  /** True when this tab created the thread it is showing, so its emptiness is known. */
  threadCreatedHere: boolean
}

export function showsEntryScreen(input: EntryVisibilityInput): boolean {
  if (input.threadFailed) return false
  if (!input.messageListResolved) return false
  if (input.messageCount > 0) return false
  if (input.threadCreatedHere) return true
  return !input.threadAuthorityPending
}
