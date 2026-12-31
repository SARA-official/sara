import { AdminPage } from '@/components/admin/AdminPage'
import { PlatformUploadLimitsCard } from '@/components/admin/PlatformUploadLimitsCard'
import { AIUsageAccountingPanel } from '@/components/usage'

interface PlatformLimitsPageProps {
  searchParams?: Promise<{ tenant?: string | string[] }>
}

export default async function PlatformLimitsPage({ searchParams }: PlatformLimitsPageProps) {
  const tenantParam = (await searchParams)?.tenant
  const tenantId = typeof tenantParam === 'string' ? tenantParam.trim() || null : null
  return (
    <AdminPage
      eyebrow="Platform administration"
      title="Limits and usage policy"
      description="Platform-wide defaults and assignable maxima. Tenant consumption remains content-free and is viewed only through an explicit workspace target."
    >
      <PlatformUploadLimitsCard />
      <AIUsageAccountingPanel scope="platform" tenantId={tenantId} />
    </AdminPage>
  )
}
