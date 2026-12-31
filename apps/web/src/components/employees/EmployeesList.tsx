'use client'

import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'
import {
  Alert,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogFooter,
  EmptyState,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
} from '@/design-system'
import { AgentCard, type AgentCardData } from './AgentCard'
import { EmployeeUpsertModal } from './EmployeeUpsertModal'
import styles from './employees.module.css'
import { authFetch } from '@/lib/auth-utils'

type SeedPreview = {
  total: number
  create: { count: number; items: Array<{ agent_key: string; name: string }> }
  update: {
    count: number
    items: Array<{ agent_key: string; name: string; changed_fields: string[] }>
  }
  skip: { count: number; items: Array<{ agent_key: string; name: string }> }
}

/**
 * Employees List Component
 *
 * Public-facing list of all AI Employees
 * Shows agent cards with status, role, and actions
 *
 * canManage reflects workspace-admin tenancy (see EmployeesWorkspaceGate). Non-admin
 * tenants get the roster without creation or seeding affordances, because Core rejects
 * those writes for them.
 */
export function EmployeesList({ canManage }: { canManage: boolean }) {
  const ta = useTranslations('common.actions')
  const queryClient = useQueryClient()
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [showSeedDialog, setShowSeedDialog] = useState(false)
  const [seedPreview, setSeedPreview] = useState<SeedPreview | null>(null)
  const [isLoadingSeedPreview, setIsLoadingSeedPreview] = useState(false)
  const [isSeeding, setIsSeeding] = useState(false)
  const [seedError, setSeedError] = useState<string | null>(null)
  const [departmentFilter, setDepartmentFilter] = useState('')

  const {
    data: agents,
    isLoading,
    error,
  } = useQuery<AgentCardData[]>({
    queryKey: ['agents'],
    queryFn: async () => {
      const res = await authFetch('/api/employees')
      if (!res.ok) throw new Error('Failed to fetch agents')
      return res.json()
    },
  })

  const departments = Array.from(
    new Set(
      (agents ?? [])
        .map((agent) => agent.department)
        .filter((department): department is string => Boolean(department))
    )
  ).sort((left, right) => left.localeCompare(right))
  const visibleAgents = departmentFilter
    ? (agents ?? []).filter((agent) => agent.department === departmentFilter)
    : (agents ?? [])

  const createAgent = useMutation({
    mutationFn: async (agent: {
      name: string
      role: string
      status: 'active' | 'disabled' | 'archived'
      policy_id?: string
      department?: string
    }) => {
      const res = await authFetch('/api/employees', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...agent,
        }),
      })
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({ error: 'Unknown error' }))
        throw new Error(errorData.error || errorData.message || 'Failed to create agent')
      }
      return res.json()
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['agents'] })
    },
  })

  const handleCreateAgent = async (agent: {
    name: string
    role: string
    status: 'active' | 'disabled' | 'archived'
    policy_id?: string
    department?: string
  }) => {
    const result = await createAgent.mutateAsync(agent)
    setShowCreateDialog(false)
    return result
  }

  const openSeedDialog = async () => {
    setShowSeedDialog(true)
    setSeedError(null)
    setIsLoadingSeedPreview(true)
    try {
      const response = await authFetch('/api/employees/seed-standard?dry_run=true', {
        method: 'POST',
        cache: 'no-store',
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error(payload?.error || 'Failed to load standard team preview')
      }
      setSeedPreview(payload.preview)
    } catch (err) {
      setSeedError(err instanceof Error ? err.message : 'Failed to load standard team preview')
    } finally {
      setIsLoadingSeedPreview(false)
    }
  }

  const confirmSeed = async () => {
    setIsSeeding(true)
    setSeedError(null)
    try {
      const response = await authFetch('/api/employees/seed-standard', {
        method: 'POST',
        cache: 'no-store',
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error(payload?.error || 'Failed to seed the standard team')
      }
      queryClient.invalidateQueries({ queryKey: ['agents'] })
      setShowSeedDialog(false)
    } catch (err) {
      setSeedError(err instanceof Error ? err.message : 'Failed to seed the standard team')
    } finally {
      setIsSeeding(false)
    }
  }

  const seedDialog = (
    <Dialog open={showSeedDialog} onOpenChange={setShowSeedDialog}>
      <DialogContent
        title="Seed standard team"
        description="Creates or updates the standard set of AI employees. Custom agents you've added yourself are never touched."
        closeLabel={ta('close')}
      >
        {isLoadingSeedPreview ? (
          <div className="space-y-3" aria-busy="true">
            <Skeleton size="xs" className="w-1/2" />
            <Skeleton size="xs" />
            <Skeleton size="xs" className="w-3/4" />
          </div>
        ) : seedError ? (
          <Alert tone="danger" icon="status.error" description={seedError} />
        ) : seedPreview ? (
          <div className="space-y-3 text-sm">
            <p>
              <span className="font-medium">{seedPreview.create.count}</span> to create,{' '}
              <span className="font-medium">{seedPreview.update.count}</span> to update,{' '}
              <span className="font-medium">{seedPreview.skip.count}</span> unchanged.
            </p>
            {seedPreview.create.count > 0 ? (
              <div>
                <p className="font-medium">Create</p>
                <ul className="list-disc pl-5 text-sara-color-text-secondary">
                  {seedPreview.create.items.map((item) => (
                    <li key={item.agent_key}>{item.name}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {seedPreview.update.count > 0 ? (
              <div>
                <p className="font-medium">Update</p>
                <ul className="list-disc pl-5 text-sara-color-text-secondary">
                  {seedPreview.update.items.map((item) => (
                    <li key={item.agent_key}>
                      {item.name} — {item.changed_fields.join(', ')}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
        <DialogFooter>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setShowSeedDialog(false)}
            disabled={isSeeding}
          >
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={confirmSeed}
            loading={isSeeding}
            disabled={isLoadingSeedPreview || !seedPreview || seedPreview.total === 0}
          >
            Confirm
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )

  const manageDialogs = canManage ? (
    <>
      <EmployeeUpsertModal
        mode="create"
        open={showCreateDialog}
        onOpenChange={setShowCreateDialog}
        onCreate={handleCreateAgent}
        source="employees"
      />
      {seedDialog}
    </>
  ) : null

  if (isLoading) return <EmployeesListSkeleton />

  if (error) {
    return (
      <Alert
        tone="danger"
        icon="status.error"
        title="Error loading employees"
        description={(error as Error).message}
      />
    )
  }

  if (!agents || agents.length === 0) {
    return (
      <>
        <EmptyState
          state="empty"
          icon="entity.employee"
          title="No AI Employees Yet"
          description="AI employees haven't been created yet. Check back soon!"
          action={
            canManage ? (
              <>
                <Button size="sm" onClick={() => setShowCreateDialog(true)}>
                  Create AI Employee
                </Button>
                <Button size="sm" variant="neutral" onClick={() => void openSeedDialog()}>
                  Seed Standard Team
                </Button>
              </>
            ) : undefined
          }
        />
        {manageDialogs}
      </>
    )
  }

  return (
    <>
      <div className={styles.toolbar}>
        <div>
          <Select
            value={departmentFilter === '' ? '__all__' : departmentFilter}
            onValueChange={(value) => setDepartmentFilter(value === '__all__' ? '' : value)}
          >
            <SelectTrigger aria-label="Filter by department" size="sm">
              <SelectValue placeholder="All departments" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">All departments</SelectItem>
              {departments.map((department) => (
                <SelectItem key={department} value={department}>
                  {department}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {canManage && (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="neutral" size="sm" onClick={() => void openSeedDialog()}>
              Seed Standard Team
            </Button>
            <Button size="sm" leadingIcon="action.create" onClick={() => setShowCreateDialog(true)}>
              Create AI Employee
            </Button>
          </div>
        )}
      </div>

      <div className={styles.cards}>
        {visibleAgents.map((agent) => (
          <AgentCard key={agent.id} agent={agent} />
        ))}
      </div>

      {manageDialogs}
    </>
  )
}

/** The roster's shape while it loads: same grid, same card height. */
export function EmployeesListSkeleton() {
  return (
    <div className={styles.cards} role="status" aria-busy="true" aria-label="Loading AI employees">
      {[1, 2, 3, 4, 5, 6].map((i) => (
        <Card key={i} size="md" className={styles.agentCard}>
          <Skeleton size="lg" className="w-3/4" />
          <Skeleton size="xs" className="w-1/2" />
          <Skeleton size="xs" className="w-1/3" />
          <Skeleton size="md" />
        </Card>
      ))}
    </div>
  )
}
