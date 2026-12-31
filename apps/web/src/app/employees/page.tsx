import { Suspense } from 'react'
import { EmployeesWorkspaceGate } from '@/components/employees/EmployeesWorkspaceGate'
import { EmployeesListSkeleton } from '@/components/employees/EmployeesList'
import styles from '@/components/employees/employees.module.css'
import { AuthGuard } from '@/components/auth/AuthGuard'

/**
 * AI Employees Page
 *
 * Canonical Team roster route. /ai-employees redirects here (DS-M05 route dedup);
 * workspace-admin gating lives in EmployeesWorkspaceGate.
 *
 * Reference: docs/plans/design-system/DS-M05-team-roster.md
 */
export default function EmployeesPage() {
  return (
    <AuthGuard>
      <div className={styles.page}>
        <Suspense fallback={<EmployeesListSkeleton />}>
          <EmployeesWorkspaceGate />
        </Suspense>
      </div>
    </AuthGuard>
  )
}
