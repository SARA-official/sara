import { Suspense } from 'react'
import { AuthGuard } from '@/components/auth/AuthGuard'
import { ObjectTypeScreen } from '@/components/objects/ObjectTypeScreen'

export default async function ObjectTypePage({ params }: { params: Promise<{ typeKey: string }> }) {
  const { typeKey } = await params
  return (
    <Suspense fallback={null}>
      <AuthGuard>
        <ObjectTypeScreen typeKey={typeKey} />
      </AuthGuard>
    </Suspense>
  )
}
