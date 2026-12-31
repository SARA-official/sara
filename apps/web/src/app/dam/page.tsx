import { AuthGuard } from '@/components/auth/AuthGuard'
import { DamPage } from '@/components/dam/DamPage'
import { getAtomicContextPageCapabilities } from '@/lib/atomic-context-capabilities.server'

interface DamPageRouteProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}

export default async function DigitalAssetManagementPage({ searchParams }: DamPageRouteProps) {
  const params: Record<string, string | string[] | undefined> = await (
    searchParams ?? Promise.resolve({})
  )
  const firstParam = (value: string | string[] | undefined) =>
    Array.isArray(value) ? value[0] ?? '' : value ?? ''
  const entityType = firstParam(params.entity_type)
  const entityId = firstParam(params.entity_id)
  const upload = firstParam(params.upload) === '1'
  const capabilities = getAtomicContextPageCapabilities()

  return (
    <AuthGuard>
      <DamPage
        key={`${entityType}:${entityId}:${upload}`}
        atomicContextEnabled={capabilities.assetDetail}
        initialEntityType={entityType}
        initialEntityId={entityId}
        initialUploadOpen={upload}
      />
    </AuthGuard>
  )
}
