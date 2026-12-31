import { AuthGuard } from '@/components/auth/AuthGuard'
import { ObjectRecordDetailScreen } from '@/components/objects/ObjectRecordDetailScreen'

export default async function ObjectRecordPage({
  params,
}: {
  readonly params: Promise<{ typeKey: string; recordId: string }>
}) {
  const { typeKey, recordId } = await params
  return (
    <AuthGuard>
      <ObjectRecordDetailScreen typeKey={typeKey} recordId={recordId} />
    </AuthGuard>
  )
}
