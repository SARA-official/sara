import { Suspense } from 'react'

import { AuthGuard } from '@/components/auth/AuthGuard'
import { TasksScreen } from '@/features/tasks/TasksScreen'

/** Query links configure the same task/record board screen as every other board entry. */
export default function BoardTaskQueryPage() {
  return (
    <Suspense fallback={null}>
      <AuthGuard>
        <TasksScreen queryWorkspace />
      </AuthGuard>
    </Suspense>
  )
}
