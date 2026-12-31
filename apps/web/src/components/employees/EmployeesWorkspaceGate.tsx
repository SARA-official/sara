'use client'

import { useEffect, useState } from 'react'

import { EmployeesList, EmployeesListSkeleton } from '@/components/employees/EmployeesList'
import { Badge, PageHeader } from '@/design-system'
import { isWorkspaceAdminTenant } from '@/components/settings/settings-route-policy'
import { getCurrentTenant } from '@/lib/api/current-tenant'

/**
 * Workspace-access gate for the canonical Team roster.
 *
 * Ported from apps/web/src/app/ai-employees/page.tsx when DS-M05 deduplicated the
 * route. That page gated every management affordance on isWorkspaceAdminTenant and
 * rendered a distinct read-only view for non-admin tenants; redirecting to
 * /employees without this gate would have offered actions that Core rejects.
 * UI-003 requires loading, forbidden, and full states to stay distinct.
 */
export function EmployeesWorkspaceGate() {
  const [canManage, setCanManage] = useState<boolean | null>(null)

  useEffect(() => {
    let active = true
    void getCurrentTenant().then((tenant) => {
      if (active) setCanManage(isWorkspaceAdminTenant(tenant))
    })
    return () => {
      active = false
    }
  }, [])

  if (canManage === null) {
    return <EmployeesListSkeleton />
  }

  return (
    <>
      <PageHeader
        title="AI Employees"
        description={
          canManage
            ? 'Meet your AI workforce - agents with roles, skills, and policies'
            : 'View the workspace team and its effective runtime configuration.'
        }
        actions={
          canManage ? undefined : (
            <Badge size="sm" icon="action.lock">
              Read-only access
            </Badge>
          )
        }
      />
      <EmployeesList canManage={canManage} />
    </>
  )
}
