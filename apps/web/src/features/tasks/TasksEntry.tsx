'use client'

import dynamic from 'next/dynamic'
import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { HydrationBoundary } from '@tanstack/react-query'

import { AuthGuard } from '@/components/auth/AuthGuard'
import { getActiveWorkspaceId } from '@/lib/active-workspace'
import { loadCode } from '@/lib/load-code'
import { useAuth } from '@/lib/supabase/auth-context'

import { useOrderProjectOfBoard } from './data/use-project'
import { parseTasksUrlState } from './model/url-state'
import { FirstPaintContext } from './project/first-paint'
import { RowsSkeleton } from './project/parts'
import { ProjectScreen } from './project/ProjectScreen'
import { isProjectAddress } from './project/project-address'
import type { ProjectSeed } from './server/project-seed'
import { TasksScreenFrame } from './TasksScreenFrame'

/* A project does not need the code of the other board kinds, which is several times its own. */
const TasksScreen = dynamic(() => loadCode(() => import('./TasksScreen')).then((module) => module.TasksScreen), { loading: () => null })
/** Draws nothing. Rendered on the server it puts the code of the boards on its way with the page. */
const BoardsCode = dynamic(() => loadCode(() => import('./TasksScreen')).then(() => () => null), { loading: () => null })

function Screen() {
  const t = useTranslations('tasks')
  const params = useSearchParams()
  const { boardId } = parseTasksUrlState(params)
  const { project, pending } = useOrderProjectOfBoard(boardId)
  if (project) return <ProjectScreen key={project.boardId} project={project} />
  /* Only until the list of projects has answered in a browser that opens one for the first time. */
  if (boardId && pending && isProjectAddress(params)) return <TasksScreenFrame heading={t('screen.title')} toolbar={null}><RowsSkeleton rows={8} /></TasksScreenFrame>
  return <TasksScreen />
}

/**
 * The screen behind the login, with what the server already read for it. The seed counts only for
 * the person and workspace it was read for; while the browser still looks up its own session, that
 * is the person whose cookie the server answered.
 */
export function TasksEntry({ seed }: { seed: ProjectSeed | null }) {
  const params = useSearchParams()
  const { user, loading } = useAuth()
  const own =
    seed !== null &&
    (user ? user.id === seed.userId : loading) &&
    (typeof window === 'undefined' || getActiveWorkspaceId(seed.userId) === seed.workspaceId)
  const screen = <Screen />
  return (
    <HydrationBoundary state={own ? seed.state : undefined}>
      <FirstPaintContext.Provider value={own ? seed.first : null}>
        {/* Turbopack can advertise an unbuilt chunk for the server-only hint.
            Keep the real lazy import in Screen and preload the emitted production chunks. */}
        {process.env.NODE_ENV === 'production' && !seed && !isProjectAddress(params) ? <BoardsCode /> : null}
        <AuthGuard pendingContent={own ? screen : null}>{screen}</AuthGuard>
      </FirstPaintContext.Provider>
    </HydrationBoundary>
  )
}
