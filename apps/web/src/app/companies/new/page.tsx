import { AuthGuard } from '@/components/auth/AuthGuard'
import { NewCompanyRouteClient } from './NewCompanyRouteClient'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Add Company - SARA Companies',
}

export default function NewCompanyPage() {
  return (
    <AuthGuard>
      <NewCompanyRouteClient />
    </AuthGuard>
  )
}
