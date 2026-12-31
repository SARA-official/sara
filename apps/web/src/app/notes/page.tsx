import { AuthGuard } from '@/components/auth/AuthGuard'
import { NotesWorkspace } from '@/components/notes/NotesWorkspace'

export default function NotesPage() {
  return (
    <AuthGuard>
      <NotesWorkspace />
    </AuthGuard>
  )
}
