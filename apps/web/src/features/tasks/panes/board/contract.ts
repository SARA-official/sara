/**
 * The board's prop contract.
 *
 * The lanes are the horizontal scroll owner: five 298px lanes (272 compact), `flex-shrink: 0`,
 * gap 14, padding 16px 20px 24px. Cancelled is not a lane (OD-4) — `excludedCount` is what the
 * board says instead of pretending those tasks were never returned.
 *
 * **Drag exists, and the keyboard path is not a consolation prize (OD-2).** `onMoveTask` is the one
 * command behind both gestures: a native HTML5 drop and a Move menu opened from the card. 6B.5
 * makes a route with drag and no alternative *not done*, and it requires the alternative to be
 * discoverable rather than a hidden shortcut — hence a named control on the card, expandable
 * keyboard help, and an announcement when a move completes.
 *
 * **`position` is a gesture, not a rank.** Nothing in the contract stores an order within a lane,
 * so the drop index is honoured optimistically and the server's sort wins at reconciliation. The
 * board may show the card where it was dropped; it may not claim that is where it stays.
 */

import type { ReactNode } from 'react'

import type { QuickAddDraft } from './quick-add'
import type { TaskBoardLayout } from '../../model/board-layout'
import type { BoardColumnKey } from '../../model/board-model'
import type { TaskCardView } from '../../model/read-model'

export interface TaskBoardColumnView<Status extends string = BoardColumnKey> {
  status: Status
  /** The loaded tasks in this lane, in the server's order. */
  items: readonly TaskCardView[]
  /**
   * The real count, or null when the loaded page is not the whole result. A header renders the
   * number when there is one and renders nothing when there is not. It never counts `items`.
   */
  count: number | string | null
}

/**
 * Card density (spec section 7): compact is 9px 10px with a 6px stack gap, no progress line;
 * standard is 12px; detailed adds the description excerpt. `comfortable` is the older name of
 * `standard` and draws the same card.
 */
export type TaskBoardDensity = 'compact' | 'standard' | 'detailed' | 'comfortable'

export interface TaskCardMeta {
  readonly id?: ReactNode
  readonly fields: readonly { readonly key: string; readonly label?: string; readonly value: ReactNode }[]
}

/** Type configuration changes labels and commands, never board presentation. */
export interface TaskBoardConfiguration<Status extends string = BoardColumnKey> {
  labels: Readonly<Record<string, string>>
  colors?: Readonly<Record<string, string>>
  createLabel?: string
  createPlaceholder?: string
  plainCards?: boolean
  /** False where a board has no command over several cards: the selection mark is not drawn. */
  selectable?: false
  /** Titles are read whole instead of ending after the card's usual lines. */
  wholeTitles?: true
  renderCardExtra?: (item: TaskCardView) => ReactNode
  renderCardControls?: (item: TaskCardView) => ReactNode
  /**
   * A record card in the v7 card's own slots: the record's key on the meta line right (as a task's
   * ID), its other shown fields as quiet meta rows ("Feld: Wert", label-less when the value says
   * what it is). Takes precedence over `renderCardExtra`.
   */
  renderCardMeta?: (item: TaskCardView) => TaskCardMeta | null
  /**
   * More rows exist than are loaded: each open column that `hasMore` ends with a quiet "load more"
   * row that loads that column's next page.
   */
  loadMore?: {
    readonly label: string
    readonly hasMore: (status: Status) => boolean
    readonly loading: (status: Status) => boolean
    readonly onLoad: (status: Status) => void
  }
  onCompleteTask?: (id: string, status: BoardColumnKey) => void
  canMove?: (id: string) => boolean
  destinationKeys?: readonly Status[]
  onCreateInLane?: (status: Status) => void
  onMoveColumn?: (status: Status, direction: -1 | 1) => void
  /**
   * Horizontal bands (swimlanes). The board still draws one column per `status`; the host encodes the
   * band in the status key and says here which band a status belongs to. The bands share one
   * horizontal scroller, so their columns stay aligned, and a card dropped in another band reaches
   * `onMoveTask` with that band's status: one command, as everywhere else on the board.
   */
  lanes?: {
    readonly of: (status: Status) => string
    /** The band's heading, drawn above its columns; it carries its own fold control. */
    readonly header: (lane: string) => ReactNode
    readonly collapsed: (lane: string) => boolean
    readonly label: (lane: string) => string
  }
  /**
   * What a card's Move menu offers, in place of "every other lane". A `section` other than the
   * default one is a menu of its own (named by `sectionLabels`).
   */
  moveTargets?: (status: Status) => readonly TaskMoveTarget<Status>[]
  sectionLabels?: Readonly<Record<string, string>>
  /** The Move menu lists its targets under headings instead of in submenus. */
  flatMoveMenu?: true
}

export interface TaskMoveTarget<Status extends string = string> {
  readonly key: Status
  readonly label: string
  readonly section?: string
}

export type TaskBoardDisplayLayout<Status extends string = BoardColumnKey> = Omit<
  TaskBoardLayout,
  'columnOrder' | 'collapsedColumns' | 'expandedTestColumns'
> & {
  columnOrder?: Status[]
  collapsedColumns: Status[]
  expandedTestColumns: Status[]
}

export interface TaskBoardProps<Status extends string = BoardColumnKey> {
  configuration?: TaskBoardConfiguration<Status>
  layout?: TaskBoardDisplayLayout<Status>
  onLayoutChange?: (patch: Partial<TaskBoardDisplayLayout<Status>>) => void
  /** Opens the board-local status editor; never edits global workflow statuses. */
  onManageColumns?: () => void
  columns: readonly TaskBoardColumnView<Status>[]
  /** Board-wide Test mode: items flagged `isTest` are shown in their normal position. Off when absent. */
  showTestData?: boolean
  /** Defaults to `standard`. */
  density?: TaskBoardDensity

  /** The task whose drawer is open, or null. One card is highlighted; the drawer is the detail. */
  activeTaskId: string | null
  onOpenTask: (taskId: string) => void

  /** Selection is always available and scoped to the loaded page (`model/selection.ts`). */
  selectedIds: readonly string[]
  onToggleSelected: (taskId: string) => void

  /**
   * The one move command. `toStatus` is a lane, `position` is the zero-based drop index within it.
   * Both the drag handler and the Move menu call this; there is no second path.
   */
  onMoveTask: (taskId: string, toStatus: Status, position?: number) => void
  /** Cards with a move in flight. Reported on the card, never used to disable the board. */
  movingTaskIds: readonly string[]
  /**
   * Localised sentence for the live region after a completed move, or null. The owner translates
   * it, because the owner is what knows the move succeeded.
   */
  moveAnnouncement: string | null
  /**
   * Localised sentence for the same live region after a move that did **not** happen, or null.
   *
   * Optional, and unset today: `TasksScreen` renders the move failure itself in a `role="alert"`
   * line, and announcing the same failure twice is worse than announcing it once. The prop is the
   * seam for moving that sentence into the board's region — G4 4.8 asks for completed *and* failed
   * moves to be announced from the surface that performed them, and a card that silently returns to
   * its lane is the exact failure 6B.4 names. Whoever wires this drops the screen's line in the same
   * change; setting both is the one configuration that is wrong.
   */
  moveFailureAnnouncement?: string | null

  /** The inline composer per lane: a title, ⏎, and the lane becomes the new task's status. */
  onCreateTask: (status: Status, title: string) => void
  /**
   * The same composer with the quick-add syntax understood (`Title @who today !high`). When it is
   * absent the composer hands the text, unparsed, to `onCreateTask`, so a token is never dropped
   * on the way to a receiver that cannot use it. The receiver resolves `draft.who` itself.
   */
  onQuickCreateTask?: (status: Status, draft: QuickAddDraft) => void
  /**
   * Monotonic request from the toolbar to focus the canonical backlog composer.
   *
   * A number keeps repeated clicks meaningful while the board is already open. Zero means no
   * request has been made during this screen lifetime.
   */
  composerFocusRequest: number

  /**
   * How many loaded tasks are not on the board because their status is not a lane. Zero means the
   * board is showing everything it loaded, and the surface says nothing.
   */
  excludedCount: number
  /** Opens the table containing tasks whose statuses have no board lane. */
  onShowList: () => void

  /** True while a bulk command is running. Moves stay available; both settle on the same key. */
  busy?: boolean
}
