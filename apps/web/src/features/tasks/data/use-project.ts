'use client'

/**
 * Server state of an order project (a task board whose initiative follows the order rules).
 *
 * The keys are in `model/project-keys.ts`; what the server read with the HTML is already under them.
 * A write has one follow-up: everything of the project is read again, because one order
 * changes the counts of every Thema above it, and those counts belong to Core.
 */

import { useCallback, useContext } from 'react'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'

import { getTags } from '@/lib/api/initiatives'
import { WITHOUT, workApi, type OrderCounts, type OrderFilters, type OrderProject, type ProjectOverview } from '@/lib/api/work-orders'
import { TaskApiRequestError } from '@/lib/api/tasks'
import { AuthContext } from '@/lib/supabase/auth-context'
import { toast } from '@/lib/toast'

import { projectKeys } from '../model/project-keys'
import { taskKeys } from '../model/query-keys'
import { toTranslationValues } from '../model/translation-values'
import { toTaskAppError } from './api-errors'
import { recall, remember } from './remembered'

const STALE_MS = 15_000

export { projectKeys }

/** Reads a short list and starts with what this browser knew, so nothing waits for it twice. */
function useRememberedList<T>(name: string, queryKey: readonly unknown[], read: (signal: AbortSignal) => Promise<T[]>, enabled = true) {
  const userId = useContext(AuthContext)?.user?.id
  return useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const items = await read(signal)
      remember(userId, name, items)
      return items
    },
    initialData: () => recall<T[]>(userId, name),
    initialDataUpdatedAt: 0,
    staleTime: 300_000,
    retry: 2,
    enabled,
  })
}

/** The order projects of the workspace. An older Core answers 404 and means none. */
export const useOrderProjects = (enabled = true) =>
  useRememberedList<OrderProject>('projects', projectKeys.list, (signal) =>
    workApi.projects(signal).catch((error: unknown) => {
      if (error instanceof TaskApiRequestError && (error.status === 403 || error.status === 404)) return []
      throw error
    }), enabled
  )

export function useOrderProjectOfBoard(boardId: string | null): { project: OrderProject | null; pending: boolean } {
  const query = useOrderProjects(boardId !== null)
  return {
    project: boardId ? (query.data?.find((entry) => entry.boardId === boardId) ?? null) : null,
    pending: query.isPending,
  }
}

/** One read for the overview, the tree, the rail and every count: they can never disagree. */
function useOverview<T>(projectId: string, select: (overview: ProjectOverview) => T) {
  return useQuery({
    queryKey: projectKeys.overview(projectId),
    queryFn: ({ signal }) => workApi.overview(projectId, signal),
    staleTime: STALE_MS,
    select,
  })
}
const whole = (overview: ProjectOverview) => overview
const topicsOf = (overview: ProjectOverview) => overview.topics
/** A Thema counts everything below it, so the main Themen and what has no Thema are the whole project. */
const countsOf = ({ topics, withoutTopic }: ProjectOverview): OrderCounts =>
  topics
    .filter((topic) => topic.isMainPlace && topic.parentId === null)
    .reduce((sum, topic) => {
      for (const key of Object.keys(sum) as (keyof OrderCounts)[]) sum[key] += topic.totals[key]
      return sum
    }, { ...withoutTopic })

export const useProjectOverview = (projectId: string) => useOverview(projectId, whole)
export const useProjectTopics = (projectId: string) => useOverview(projectId, topicsOf)
export const useProjectCounts = (projectId: string): OrderCounts | null => useOverview(projectId, countsOf).data ?? null

/** The workspace's tags, the same ones tasks carry. */
export const useProjectTags = () =>
  useRememberedList('tags', projectKeys.tags, async () => (await getTags()).map((tag) => ({ id: tag.id, name: tag.name })))

export const useTopic = (topicId: string) =>
  useQuery({ queryKey: projectKeys.topic(topicId), queryFn: ({ signal }) => workApi.topic(topicId, signal), enabled: topicId !== '' && topicId !== WITHOUT, staleTime: STALE_MS })

export const useTopicStands = (topicId: string, enabled: boolean) =>
  useQuery({ queryKey: projectKeys.stands(topicId), queryFn: async ({ signal }) => (await workApi.stands(topicId, signal)).items, enabled })

export const useOrder = (orderId: string | null, enabled = true) =>
  useQuery({
    queryKey: projectKeys.order(orderId ?? ''),
    queryFn: ({ signal }) => workApi.order(orderId as string, signal),
    enabled: Boolean(orderId) && enabled,
    staleTime: STALE_MS,
  })

/** What the order is judged by. Read when somebody unfolds it. */
export const useOrderBasis = (orderId: string, enabled: boolean) =>
  useQuery({ queryKey: projectKeys.basis(orderId), queryFn: ({ signal }) => workApi.basis(orderId, signal), enabled, staleTime: STALE_MS })

export function useProjectOrders(projectId: string, filters: OrderFilters, enabled = true) {
  const query = useInfiniteQuery({
    queryKey: projectKeys.orders(projectId, filters),
    queryFn: ({ pageParam, signal }) => workApi.orders(projectId, filters, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled,
    staleTime: STALE_MS,
  })
  return { ...query, items: query.data?.pages.flatMap((page) => page.items) ?? [], total: query.data?.pages[0]?.total ?? null }
}

/** The one sentence for a failed read or write, already translated. */
export function useWorkErrorText() {
  const root = useTranslations()
  return useCallback(
    (error: unknown) => {
      const appError = toTaskAppError(error)
      return root(appError.messageKey, toTranslationValues(appError.params))
    },
    [root]
  )
}

/**
 * Reads the project again. The text of single orders is only marked stale, except for `orderId`:
 * an inbox can show hundreds of them, and one decision must not read them all again.
 */
export function useProjectRefresh() {
  const client = useQueryClient()
  return useCallback(
    (orderId?: string | null) =>
      Promise.all([
        client.invalidateQueries({ queryKey: projectKeys.all, predicate: (query) => query.queryKey[2] !== 'order' }),
        client.invalidateQueries({ queryKey: [...projectKeys.all, 'order'], refetchType: 'none' }),
        ...(orderId ? [client.invalidateQueries({ queryKey: projectKeys.order(orderId) })] : []),
      ]),
    [client]
  )
}

/** Any project write: runs it, reads the project again, and says a failure in a toast. */
export function useProjectWrite(orderId?: string | null) {
  const client = useQueryClient()
  const refresh = useProjectRefresh()
  const errorText = useWorkErrorText()
  return useMutation<unknown, unknown, () => Promise<unknown>>({
    mutationFn: (command) => command(),
    onError: (error) => void toast.error({ title: errorText(error) }),
    onSettled: () =>
      Promise.all([
        refresh(orderId),
        client.invalidateQueries({ queryKey: taskKeys.lists() }),
        client.invalidateQueries({ queryKey: [...taskKeys.all, 'detail'] }),
        client.invalidateQueries({ queryKey: [...taskKeys.all, 'history'] }),
      ]),
  })
}
