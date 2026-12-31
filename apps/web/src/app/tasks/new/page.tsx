import { redirect } from 'next/navigation'

/**
 * `/tasks/new` is the old address of a create form that no longer exists.
 *
 * A task is created where it will live: each board lane carries an inline composer, and the lane is
 * the new task's status. There is no separate create screen to redirect to, so this redirects to
 * the board.
 *
 * **It deliberately does not carry a `create` parameter.** `?create=1` was the previous target, and
 * the rebuilt URL grammar does not contain it: `parseTasksUrlState` reads the lens, the view, the
 * filters, the sort, the page and the open task, and drops everything else. A URL that kept
 * `?create=1` would look like an instruction and be ignored — a link that says the composer opened
 * when nothing opened. Landing on the board with no claim attached is the truthful half of what the
 * old address promised.
 *
 * Auto-opening a lane's composer would need two things this milestone does not have: a `create`
 * member in the URL grammar (`model/url-state.ts`), and a focus intent the board can act on.
 * Recorded in `docs/design/redesign-execution/6B-parity.md` rather than approximated here.
 */
export default function TaskLegacyNewRoute() {
  redirect('/tasks')
}
