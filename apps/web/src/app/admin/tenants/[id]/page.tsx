import { TenantDetail } from '@/components/admin/tenants/TenantDetail'

export default async function AdminTenantDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  return <TenantDetail tenantId={id} />
}
