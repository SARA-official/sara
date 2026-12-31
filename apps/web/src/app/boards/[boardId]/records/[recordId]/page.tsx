import { Suspense } from 'react'

import { AuthGuard } from '@/components/auth/AuthGuard'
import { BoardRecordDetailScreen } from '@/components/boards/BoardRecordDetailScreen'

export default async function BoardRecordDetailPage({
  params,
}: {
  params: Promise<{ boardId: string; recordId: string }>
}) {
  const { boardId, recordId } = await params
  return (
    <Suspense fallback={null}>
      <AuthGuard>
        <BoardRecordDetailScreen boardId={boardId} recordId={recordId} />
      </AuthGuard>
    </Suspense>
  )
}
