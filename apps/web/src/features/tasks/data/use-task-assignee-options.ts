'use client'

/**
 * Who a task can be assigned to.
 *
 * The read model publishes the assignee a task *has* — a name and an avatar — and says nothing
 * about who else could hold it. That list is a separate published answer, `GET /api/tasks/assignees`
 * through the preserved transport, and this hook is the only place the screen asks for it.
 *
 * Three decisions, each of them a rule this route is judged on:
 *
 * - **A choice with no name is not offered.** An option whose label would have to be its UUID is
 *   dropped rather than rendered as an id (UI-004). The combobox is a list of users and AI
 *   employees, and a row that says `0f0c…` is neither.
 * - **A disabled or archived AI employee is not a choice.** The endpoint publishes `status`, and
 *   offering an employee that cannot act on the task would be a promise the product does not keep.
 * - **A failure is an absence, not an error state.** If the list cannot be read, the surface has no
 *   options and therefore renders no assign control (see the selection bar's `assigneeOptions`). It
 *   does not block the board, because who *could* hold a task is not why the reader came.
 *
 * Nothing is requested here: `@/lib/api/tasks` owns the transport (§17.1).
 */

import { useQuery } from '@tanstack/react-query'

import { getTaskAssigneeOptions } from '@/lib/api/tasks'

import { taskKeys } from '../model/query-keys'
import type { TaskAssigneeOption } from '../panes/detail/contract'

/**
 * How long the list stays fresh.
 *
 * Longer than a task page by an order of magnitude: users and AI employees are added to a
 * workspace rarely, and re-reading the roster on every board refetch would be a request per view
 * switch for an answer that has not changed.
 */
export const TASK_ASSIGNEE_OPTIONS_STALE_TIME_MS = 300_000

/** The first of the published names that is actually a name. Never an id. */
function nameOf(...candidates: readonly (string | null | undefined)[]): string | null {
  for (const candidate of candidates) {
    const trimmed = candidate?.trim()
    if (trimmed) return trimmed
  }
  return null
}

/**
 * Reads the roster, mapped to the options the drawer and the selection bar take.
 *
 * Users first, then AI employees, each group in the order the backend published it — the combobox
 * says which kind each row is (UI-002), so the two groups are distinguishable without being sorted
 * into a shape the backend did not send.
 */
export function useTaskAssigneeOptions() {
  return useQuery<TaskAssigneeOption[]>({
    queryKey: taskKeys.assignees(),
    queryFn: async () => {
      const options = await getTaskAssigneeOptions()

      const users = (options.users ?? []).flatMap<TaskAssigneeOption>((user) => {
        const label = nameOf(user.display_name, user.full_name, user.email)
        if (!label) return []
        return [{ kind: 'user', id: user.id, label, email: user.email ?? null, avatarUrl: user.avatar_url ?? null, isTest: user.is_test === true }]
      })

      const agents = (options.agents ?? []).flatMap<TaskAssigneeOption>((agent) => {
        if (agent.status !== 'active') return []
        const label = nameOf(agent.display_name, agent.name, agent.role_name, agent.role)
        if (!label) return []
        return [{ kind: 'agent', id: agent.id, label, avatarUrl: agent.avatar_url ?? null, agentKey: agent.agent_key ?? null }]
      })

      return [...users, ...agents]
    },
    staleTime: TASK_ASSIGNEE_OPTIONS_STALE_TIME_MS,
  })
}
