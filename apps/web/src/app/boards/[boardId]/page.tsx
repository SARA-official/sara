import { Suspense } from 'react'

import { AuthGuard } from '@/components/auth/AuthGuard'
import { BoardRoute } from '@/components/boards/BoardRoute'
import { TasksScreen } from '@/features/tasks/TasksScreen'

export default async function BoardDetailPage({
  params,
}: {
  params: Promise<{ boardId: string }>
}) {
  const { boardId } = await params

  return (
    <Suspense fallback={null}>
      <AuthGuard>
        <BoardRoute boardId={boardId}>
          <TasksScreen boardId={boardId} />
        </BoardRoute>
      </AuthGuard>
    </Suspense>
  )
}
