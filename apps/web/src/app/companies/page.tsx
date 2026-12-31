import { Suspense } from 'react'
import { CompaniesPage as CompaniesPageContent } from '@/components/companies/CompaniesPage'
import { CompaniesTableSkeleton } from '@/components/companies/CompaniesTableSkeleton'
import { AuthGuard } from '@/components/auth/AuthGuard'

/** A server-side auth miss must not masquerade as an empty Company collection. */
export default function CompaniesListPage() {
  return (
    <AuthGuard>
      <div className="flex h-full flex-col">
        <Suspense fallback={<CompaniesTableSkeleton />}>
          <CompaniesPageContent />
        </Suspense>
      </div>
    </AuthGuard>
  )
}
