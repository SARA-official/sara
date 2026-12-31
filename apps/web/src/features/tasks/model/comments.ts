/**
 * One task's comments, mapped to what the drawer draws.
 *
 * The transport publishes a flat list with a `parent_comment_id`; the canon draws a thread one
 * level deep — a comment, and the replies indented under it. That shape is built here rather than
 * in the pane, for the same reason `read-model.ts` exists: a component that reshaped a payload
 * while rendering it would be the second place the payload's shape is known.
 *
 * Three things this mapping deliberately does:
 *
 * - **It drops every id from the rendering.** `id` and `parentId` survive because a list needs a
 *   key and a reply needs a parent to be sent back under, but nothing here produces an id for the
 *   pane to print (UI-004). `tenant_id`, `task_id` and the author's profile and agent ids are not
 *   carried at all.
 * - **It never formats a time.** `createdAt` is the stored instant, untouched. The pane formats it
 *   through `@/i18n/formats`, which is the only place on this route allowed to.
 * - **It states the author's kind rather than inferring one.** `author_type` is the backend's
 *   field; a user and an AI employee are not interchangeable and the reader is told which wrote
 *   the comment (UI-002).
 *
 * A reply whose parent is not in the list is promoted to the top level rather than dropped. The
 * backend can page or filter a thread, and a comment that exists but is drawn nowhere is worse
 * than a comment drawn one level too high.
 */

import type { TaskComment } from '@/lib/api/tasks'

/** Who wrote a comment. The backend's field, carried, never guessed from the text. */
export type TaskCommentAuthorKind = 'user' | 'agent'

export interface TaskCommentView {
  id: string
  /** Null for a top-level comment. Carried to be sent back, never rendered. */
  parentId: string | null
  body: string
  /** User content. Never translated, and empty when the backend named no author. */
  authorName: string
  authorKind: TaskCommentAuthorKind
  /** Up to two letters from the author's name, for the avatar fallback. */
  authorInitials: string
  authorAvatarUrl: string | null
  /** The author's role, as the backend published it. Null when it published none. */
  authorSubtitle: string | null
  /** ISO 8601, exactly as stored. Formatted only by the pane, only through `@/i18n/formats`. */
  createdAt: string
  /** True while this comment is the reader's own, posted and not yet acknowledged. */
  pending: boolean
  /** Replies to this comment, oldest first. One level deep — a reply carries no replies. */
  replies: TaskCommentView[]
}

/** How many letters an avatar fallback carries. Two is the canon's. */
const INITIALS_LENGTH = 2

/**
 * The letters an avatar falls back to.
 *
 * First letter of the first word and of the last, which is a name's initials for "Ada Lovelace"
 * and a sensible pair of letters for anything else. A single word gives a single letter rather
 * than two letters of the same word, and an empty name gives an empty string — the pane draws a
 * plain circle rather than a box with nothing in it.
 *
 * This reads a name to shorten it, which is not the text inference the feature forbids: no
 * decision is taken from what the letters are.
 */
export function authorInitials(label: string): string {
  const words = label.trim().split(/\s+/u).filter(Boolean)
  if (words.length === 0) return ''

  const first = words[0]!.charAt(0)
  const last = words.length > 1 ? words[words.length - 1]!.charAt(0) : ''
  return `${first}${last}`.slice(0, INITIALS_LENGTH).toUpperCase()
}

/** One comment, without the fields the drawer has no business publishing. */
export function toTaskCommentView(
  comment: TaskComment,
  options: { pending?: boolean } = {}
): TaskCommentView {
  return {
    id: comment.id,
    parentId: comment.parent_comment_id,
    body: comment.body,
    authorName: comment.author_label,
    authorKind: comment.author_type === 'agent' ? 'agent' : 'user',
    authorInitials: authorInitials(comment.author_label),
    authorAvatarUrl: comment.author_avatar_url,
    authorSubtitle: comment.author_subtitle,
    createdAt: comment.created_at,
    pending: options.pending === true,
    replies: [],
  }
}

/**
 * The flat list as a one-level thread.
 *
 * Order is the transport's, preserved: the backend decides what "oldest first" means for a thread
 * and re-sorting here would be a second opinion about it. Replies keep their own relative order
 * under their parent.
 */
export function toTaskCommentThread(
  comments: readonly TaskComment[],
  pendingIds: readonly string[] = []
): TaskCommentView[] {
  const isPending = (id: string): boolean => pendingIds.indexOf(id) >= 0
  const views = comments.map((comment) =>
    toTaskCommentView(comment, { pending: isPending(comment.id) })
  )
  const byId = new Map(views.map((view) => [view.id, view]))

  const roots: TaskCommentView[] = []

  for (const view of views) {
    const parent = view.parentId === null ? undefined : byId.get(view.parentId)

    // A reply to a reply is drawn beside its parent, not under it: the canon threads one level.
    if (parent && parent.parentId === null) {
      parent.replies.push(view)
      continue
    }

    roots.push(view)
  }

  return roots
}

/** How many comments a thread holds, replies counted. The canon prints this beside the heading. */
export function countTaskComments(thread: readonly TaskCommentView[]): number {
  return thread.reduce((total, comment) => total + 1 + comment.replies.length, 0)
}

const SECONDS_PER_MINUTE = 60
const SECONDS_PER_HOUR = 3600
const SECONDS_PER_DAY = 86_400
const MILLISECONDS_PER_SECOND = 1000

/** A value and a unit for `formatRelative`. The catalogue owns the words; this owns neither. */
export interface RelativeTimeParts {
  value: number
  unit: Intl.RelativeTimeFormatUnit
}

/**
 * How long ago an instant was, as the two arguments `@/i18n/formats` takes.
 *
 * Arithmetic only — no formatter is constructed here and no locale is consulted. The pane hands
 * the pair to `formatRelative`, which is the one place on this route that may build a formatter.
 * An unparseable instant returns null, and the pane then prints no time rather than a wrong one.
 */
export function toRelativeTimeParts(instant: string, now: number): RelativeTimeParts | null {
  const parsed = Date.parse(instant)
  if (Number.isNaN(parsed)) return null

  const seconds = Math.round((parsed - now) / MILLISECONDS_PER_SECOND)
  const magnitude = Math.abs(seconds)

  if (magnitude < SECONDS_PER_MINUTE) return { value: seconds, unit: 'second' }
  if (magnitude < SECONDS_PER_HOUR) {
    return { value: Math.round(seconds / SECONDS_PER_MINUTE), unit: 'minute' }
  }
  if (magnitude < SECONDS_PER_DAY) {
    return { value: Math.round(seconds / SECONDS_PER_HOUR), unit: 'hour' }
  }
  return { value: Math.round(seconds / SECONDS_PER_DAY), unit: 'day' }
}
