import { Suspense } from 'react'
import { PoliciesManagement } from '@/components/settings/PoliciesManagement'

export default function PoliciesPage() {
  return (
    <Suspense fallback={null}>
      <PoliciesManagement />
    </Suspense>
  )
}
