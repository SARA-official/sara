import 'server-only'

import { headers } from 'next/headers'
import { dehydrate, QueryClient, type DehydratedState } from '@tanstack/react-query'
import type { TaskReadModelPage, WorkOrderDetail, WorkOrderPage, WorkOverview } from '@sara/contracts'
import { WORK_ENDPOINTS } from '@sara/contracts/src/work-constants'

import { readActiveWorkspaceCookie } from '@/lib/active-workspace'
import { runWithRequestDeadline } from '@/lib/api/request-deadline'
import { taskReadModelPath } from '@/lib/api/tasks'
import { orderProjectsOf, ordersPath, type OrderFilters } from '@/lib/api/work-orders'
import { getCoreApiBaseUrl } from '@/lib/server-core-api'
import { readCookieSession } from '@/lib/supabase/cookie-session'

import { projectKeys } from '../model/project-keys'
import { taskKeys } from '../model/query-keys'
import { toTaskDetailView } from '../model/read-model'
import type { FirstPaint } from '../project/first-paint'
import { inboxFilters, NOT_CLOSED } from '../project/order-states'
import { PINNED, PINNED_TAGS } from '../project/pinned-tag-names'
import { parseProjectUrl } from '../project/project-url'

/** What the first screen of a project shows, read for one person in one workspace. */
export interface ProjectSeed {
  userId: string
  /** The workspace asked for; null is the one Core gives this person by itself. */
  workspaceId: string | null
  state: DehydratedState
  /** What the screen is drawn with before the browser's own clock and width count. */
  first: FirstPaint
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu
/** A slow Core never holds the page longer than this; the browser then reads as it always did. */
const DEADLINE_MS = 1_500

/**
 * Reads the first screen of an order project beside the HTML, with the reader's own token, so it
 * does not wait for the scripts. Core decides who may read what, as for every request of the browser.
 * null: not an order project, no valid session, or no overview; an entry whose read failed is left
 * out. The browser reads for itself what is missing and owns the error. Only for opening the address: a step inside the app has its cache.
 */
export async function readProjectSeed(params: URLSearchParams): Promise<ProjectSeed | null> {
  const boardId = params.get('board') ?? ''
  if (!UUID.test(boardId)) return null
  const requestHeaders = await headers()
  if (requestHeaders.get('sec-fetch-dest') !== 'document') return null
  const cookie = requestHeaders.get('cookie') ?? ''
  const session = await readCookieSession(cookie)
  if (!session?.accessToken || !session.userId || !session.expiresAt || session.expiresAt * 1000 < Date.now() + 5_000) return null
  const workspace = readActiveWorkspaceCookie(cookie)
  const workspaceId = workspace?.userId === session.userId ? workspace.tenantId : null
  const auth = {
    authorization: `Bearer ${session.accessToken}`,
    /* Core trusts loopback callers without this header as its own services; this is a reader's request. */
    'x-forwarded-for': requestHeaders.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown',
    ...(workspaceId ? { 'X-SARA-Tenant-ID': workspaceId } : {}),
  }

  try {
    return await runWithRequestDeadline({ timeoutMessage: 'Project seed timed out.', timeoutMs: DEADLINE_MS }, async (deadline) => {
      const read = async <T,>(path: string): Promise<T> => {
        const response = await fetch(`${getCoreApiBaseUrl()}${path}`, { headers: auth, cache: 'no-store', signal: deadline.signal })
        if (!response.ok) throw new Error(`Core answered ${response.status}`)
        return deadline.guard(response.json() as Promise<T>)
      }
      const client = new QueryClient()
      const url = parseProjectUrl(params)
      const tagsRead = read<{ id: string; name: string }[]>('/api/tags').then((tags) => tags.map(({ id, name }) => ({ id, name })))
      const leftOut = () => undefined
      tagsRead.catch(leftOut)
      const projects = orderProjectsOf(await read(WORK_ENDPOINTS.projects))
      const project = projects.find((entry) => entry.boardId === boardId)
      if (!project) return null
      client.setQueryData(projectKeys.list, projects)

      const orders = async (filters: OrderFilters) => {
        const page = await read<WorkOrderPage>(ordersPath(project.id, filters, null))
        client.setQueryData(projectKeys.orders(project.id, filters), { pages: [page], pageParams: [null] })
      }
      /** The two reads of the order drawer. */
      const drawer = (taskId: string) => [
        read<WorkOrderDetail>(WORK_ENDPOINTS.order(taskId)).then((order) => client.setQueryData(projectKeys.order(taskId), order)).catch(leftOut),
        read<TaskReadModelPage>(taskReadModelPath({ task_ids: [taskId], page_size: 1 })).then(({ items }) => {
          if (items[0]) client.setQueryData(taskKeys.detail(taskId), toTaskDetailView(items[0]))
        }).catch(leftOut),
      ]
      await Promise.all([
        read<WorkOverview>(WORK_ENDPOINTS.overview(project.id)).then((overview) => client.setQueryData(projectKeys.overview(project.id), overview)),
        tagsRead.then(async (tags) => {
          client.setQueryData(projectKeys.tags, tags)
          if (url.view === 'inbox') await orders(inboxFilters(url, tags))
          else if (url.view === 'overview') {
            const pinned = PINNED.flatMap((name) => tags.find((tag) => tag.name === PINNED_TAGS[name]) ?? [])
            await Promise.all(pinned.map((tag) => orders({ tagId: tag.id, states: NOT_CLOSED })))
          }
        }).catch(leftOut),
        ...(url.taskId ? drawer(url.taskId) : []),
      ])
      return { userId: session.userId as string, workspaceId, state: dehydrate(client), first: { at: Date.now(), phone: /\bMobi/u.test(requestHeaders.get('user-agent') ?? '') } }
    })
  } catch {
    return null
  }
}
