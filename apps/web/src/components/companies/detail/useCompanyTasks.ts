'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { taskKeys } from '@/features/tasks/model/query-keys'
import { toTaskPageView, type TaskPageView } from '@/features/tasks/model/read-model'
import { getTaskReadModel, TaskApiRequestError } from '@/lib/api/tasks'
import { isCompanyWorkspaceTasksCacheKeyForScope } from '@/lib/queries/companies/cache-scope'
import type { CompanyWorkspaceTask } from './CompanyWorkViews'

export interface CompanyTasksIdentity {
  userId: string
  tenantId: string
  workspaceId: string
}

export type CompanyTasksReadState =
  | { status: 'loading' }
  | { status: 'error'; retry: () => void }
  | { status: 'loaded'; tasks: CompanyWorkspaceTask[]; refresh: () => void }

async function loadAllCompanyTasks(companyId: string, signal: AbortSignal) {
  const items: TaskPageView['items'] = []
  const taskIds = new Set<string>()
  let page = 1
  let expectedTotal: number | null = null

  while (true) {
    const result = await getTaskReadModel(
      {
        company_id: companyId,
        page,
        page_size: 100,
        sort: 'created_at',
        direction: 'desc',
      },
      signal
    )

    expectedTotal ??= result.page_info.total
    if (result.page_info.total !== expectedTotal) {
      throw new Error('The task total changed while the complete company result was loading.')
    }

    const mappedPage = toTaskPageView(result)
    for (const [index, task] of result.items.entries()) {
      if (taskIds.has(task.id)) {
        throw new Error('A task was repeated before the complete company result was loaded.')
      }
      taskIds.add(task.id)
      items.push(mappedPage.items[index])
    }

    if (!result.page_info.has_next_page) {
      if (items.length !== expectedTotal) {
        throw new Error('The task read ended before the complete company result was loaded.')
      }
      return {
        items,
        pageInfo: {
          page: 1,
          pageSize: items.length,
          total: expectedTotal,
          totalPages: items.length > 0 ? 1 : 0,
          hasNextPage: false,
          hasPreviousPage: false,
        },
      }
    }

    if (result.page_info.page !== page || page >= result.page_info.total_pages) {
      throw new Error('The task page metadata did not provide a complete forward path.')
    }
    page += 1
  }
}

function companyTasksKey(identity: CompanyTasksIdentity, companyId: string) {
  return [...taskKeys.lists(), 'company-workspace-complete', { ...identity, companyId }] as const
}

function isAuthFailure(error: unknown): boolean {
  return error instanceof TaskApiRequestError && (error.status === 401 || error.status === 403)
}

function toCompanyTasks(page: TaskPageView, companyId: string): CompanyWorkspaceTask[] {
  return page.items.map((task) => ({
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    due_date: task.dueDate,
    created_at: task.createdAt,
    project_id: task.project.present ? task.project.id : null,
    company_id: companyId,
  }))
}

export function useCompanyTasks(
  identity: CompanyTasksIdentity | null,
  companyId: string,
  initialTasks?: CompanyWorkspaceTask[]
): CompanyTasksReadState {
  const client = useQueryClient()
  const identityHash = JSON.stringify(identity)
  const [refusedIdentity, setRefusedIdentity] = useState<string | null>(null)
  const refused = refusedIdentity === identityHash
  const queryKey = useMemo(
    () =>
      identity
        ? companyTasksKey(identity, companyId)
        : ([...taskKeys.lists(), 'company-workspace-complete-inactive', companyId] as const),
    [companyId, identity]
  )

  const read = useQuery<TaskPageView>({
    queryKey,
    queryFn: ({ signal }) => loadAllCompanyTasks(companyId, signal),
    enabled: Boolean(identity) && !refused,
    refetchOnMount: 'always',
  })

  // A central retry may still be pending when the first denied response arrives. Hide and remove
  // every complete company-task result for this exact authority scope at that first response.
  const currentFailure = read.failureReason ?? read.error
  const deniedNow = isAuthFailure(currentFailure)
  const revoked = deniedNow || refused
  useEffect(() => {
    if (!deniedNow || !identity) return
    setRefusedIdentity(identityHash)
    client.removeQueries({
      predicate: (query) => isCompanyWorkspaceTasksCacheKeyForScope(query.queryKey, identity),
    })
  }, [client, deniedNow, identity, identityHash])

  const retry = useCallback(() => {
    setRefusedIdentity(null)
    void client.invalidateQueries({ queryKey, exact: true })
  }, [client, queryKey])

  if (!revoked && read.data) {
    return { status: 'loaded', tasks: toCompanyTasks(read.data, companyId), refresh: retry }
  }
  if (!revoked && identity && initialTasks) {
    return { status: 'loaded', tasks: initialTasks, refresh: retry }
  }
  if (revoked || read.isError) return { status: 'error', retry }
  return { status: 'loading' }
}
