import { redirect } from 'next/navigation'

/**
 * `/tasks/<id>` is not a screen. It is the old address of one.
 *
 * The rebuilt route keeps the open task in the query string (`/tasks?task=<id>`, §17.5), which is
 * what lets a drawer and a filtered board be the same link. A path segment cannot express that, so
 * this file redirects rather than renders: the registry names `/tasks` as the canonical owner
 * (`resources.tasks`), and a compatibility alias cannot move a path segment into a query parameter
 * — the same reason `/chat/[conversation]` redirects from its own route file.
 *
 * The id is passed through unvalidated on purpose. `parseTasksUrlState` is total: a `task` value it
 * does not recognise opens no drawer and renders the plain board, so a stale link lands the reader
 * somewhere real instead of on an error.
 */
export default async function TaskLegacyDetailRoute({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  redirect(`/tasks?task=${encodeURIComponent(id)}`)
}
