import { TasksEntry } from '@/features/tasks/TasksEntry'
import { readProjectSeed } from '@/features/tasks/server/project-seed'

/**
 * `/tasks` is a thin route: what the server reads for an order project, and the screen behind the
 * login (`TasksEntry`). All task composition lives in `features/tasks`. The canonical URL keeps every
 * narrowing — lens, view, filters, sort, page, and the open task — in the query string (§17.5), so a
 * filtered board is a link. No Suspense boundary: the project belongs to the first picture, and React
 * draws a boundary only after the frame around it.
 */
export default async function TasksPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(await searchParams)) {
    for (const entry of Array.isArray(value) ? value : [value]) if (entry !== undefined) params.append(key, entry)
  }
  return <TasksEntry seed={await readProjectSeed(params)} />
}
