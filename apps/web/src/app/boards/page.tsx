import { AuthGuard } from '@/components/auth/AuthGuard'
import { BoardDirectory } from '@/components/boards'

export default function BoardsPage() {
  return (
    <AuthGuard>
      <BoardDirectory />
    </AuthGuard>
  )
}
