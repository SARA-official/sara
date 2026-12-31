import { Suspense } from 'react'
import { TenantBootstrapWizard } from '@/components/admin/tenants/TenantBootstrapWizard'

export default function NewAdminTenantPage() {
  return (
    <Suspense fallback={null}>
      <TenantBootstrapWizard />
    </Suspense>
  )
}
