/**
 * Policies Management Component
 *
 * Provides UI for managing AI Employee Policies
 * Shows policy list with name, description, tools, and actions
 *
 * Reference: docs/Policy-Management-Plan.md
 */

'use client'

import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import Link from 'next/link'
import { LinkOpeningMark } from '@/lib/navigation/record-open'
import { useTranslations } from 'next-intl'
import {
  AlertDialog,
  AlertDialogContent,
  Badge,
  Button,
  Card,
  EmptyState,
  Skeleton,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  cn,
} from '@/design-system'
import { authFetch } from '@/lib/auth-utils'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import { CreatePolicyDialog } from './CreatePolicyDialog'
import { EditPolicyDialog } from './EditPolicyDialog'
import styles from './Policies.module.css'
import { isWorkspaceAdminTenant } from './settings-route-policy'
import { SettingsNotice, SettingsPageFrame } from './shared/SettingsPageFrame'

interface Policy {
  id: string
  name: string
  description: string | null
  allowed_tools: string[]
  data_scope: {
    projects: string[]
    companies: string[]
    contacts: string[]
  }
  approval_rules: Record<string, any>
  rate_limits: Record<string, number>
  tenant_id: string
  created_at: string
  updated_at: string
  is_default?: boolean
  is_system?: boolean
  type?: string
  default_role_id?: string | null
}

export function PoliciesManagement() {
  const tErrors = useTranslations('errors')
  const tCommon = useTranslations('common')
  const queryClient = useQueryClient()
  const [editingPolicy, setEditingPolicy] = useState<Policy | null>(null)
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [deletingPolicy, setDeletingPolicy] = useState<Policy | null>(null)
  const { data: currentTenant, isLoading: isLoadingAccess } = useQuery({
    queryKey: ['current-tenant', 'policy-management'],
    queryFn: getCurrentTenant,
  })
  const canManage = isWorkspaceAdminTenant(currentTenant ?? null)

  const {
    data: policies,
    isLoading,
    isFetching,
    error,
    refetch,
  } = useQuery<Policy[]>({
    queryKey: ['policies'],
    queryFn: async () => {
      const res = await authFetch('/api/policies')
      if (!res.ok) throw new Error('Failed to fetch policies')
      return res.json()
    },
  })

  // Fetch agents to calculate usage count
  const { data: agents } = useQuery({
    queryKey: ['agents'],
    queryFn: async () => {
      const res = await authFetch('/api/agents')
      if (!res.ok) throw new Error('Failed to fetch agents')
      return res.json()
    },
  })

  // Calculate usage count for each policy
  const getPolicyUsage = (policyId: string) => {
    if (!agents) return 0
    return agents.filter((agent: any) => agent.policy_id === policyId).length
  }

  // Determine policy type
  const getPolicyType = (policy: Policy) => {
    if (policy.is_default) {
      return 'Default'
    }
    if (policy.default_role_id) {
      // Map role ID to readable name
      const roleNames: Record<string, string> = {
        executive: 'Executive',
        planner: 'Planner',
        communicator: 'Communicator',
        project: 'Project Manager',
      }
      return roleNames[policy.default_role_id] || 'Role-based'
    }
    return 'Custom'
  }

  // Delete policy mutation
  const deletePolicy = useMutation({
    mutationFn: async (id: string) => {
      const res = await authFetch(`/api/policies/${id}`, {
        method: 'DELETE',
      })
      if (!res.ok) throw new Error('Failed to delete policy')
      return res.json()
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['policies'] })
    },
  })

  const handleEditPolicy = (policy: Policy) => {
    setEditingPolicy(policy)
  }

  const handleSavePolicy = async (id: string, updates: Partial<Policy>) => {
    const res = await authFetch(`/api/policies/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    })
    if (!res.ok) throw new Error('Failed to save policy')
    // Don't close dialog here - let EditPolicyDialog handle closing after showing feedback
    queryClient.invalidateQueries({ queryKey: ['policies'] })
  }

  const handleCreatePolicy = async (policy: {
    name: string
    description: string
    allowed_tools: string[]
  }) => {
    const res = await authFetch('/api/policies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...policy,
        data_scope: { projects: [], companies: [], contacts: [] },
        approval_rules: {},
        rate_limits: {},
      }),
    })
    if (!res.ok) {
      const errorData = await res.json().catch(() => ({ error: 'Unknown error' }))
      throw new Error(errorData.error || errorData.message || 'Failed to create policy')
    }
    setShowCreateDialog(false)
    queryClient.invalidateQueries({ queryKey: ['policies'] })
  }

  const handleDeletePolicy = async (policy: Policy) => {
    // System policies (like the default policy) offer no delete control and are never deleted here.
    if (policy.is_system) return
    await deletePolicy.mutateAsync(policy.id)
  }

  const handleDuplicatePolicy = async (policy: Policy) => {
    const duplicatedName = `${policy.name} (Copy)`
    const res = await authFetch('/api/policies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: duplicatedName,
        description: policy.description || '',
        allowed_tools: policy.allowed_tools || [],
        data_scope: policy.data_scope || { projects: [], companies: [], contacts: [] },
        approval_rules: policy.approval_rules || {},
        rate_limits: policy.rate_limits || {},
      }),
    })
    if (!res.ok) {
      const errorData = await res.json().catch(() => ({ error: 'Unknown error' }))
      throw new Error(errorData.error || errorData.message || 'Failed to duplicate policy')
    }
    queryClient.invalidateQueries({ queryKey: ['policies'] })
  }

  // A retry after a failed load shows the skeleton again.
  const loading = isLoading || isLoadingAccess || (isFetching && !policies)
  const total = policies?.length || 0

  return (
    <SettingsPageFrame
      title="Policies"
      description="Manage security policies for AI Employees"
      actions={
        loading || error ? undefined : canManage ? (
          <Button size="sm" leadingIcon="action.create" onClick={() => setShowCreateDialog(true)}>
            Create Policy
          </Button>
        ) : (
          <Badge icon="action.lock">Read-only access</Badge>
        )
      }
    >
      {loading ? (
        <Card>
          <div role="status" aria-label="Loading policies" className={styles.form}>
            <Skeleton size="md" />
            <Skeleton size="md" />
            <Skeleton size="md" />
            <Skeleton size="md" />
          </div>
        </Card>
      ) : error ? (
        <SettingsNotice
          kind="error"
          message={tErrors('POLICIES_LOAD_FAILED')}
          retryLabel={tCommon('routeState.retry')}
          onRetry={() => void refetch()}
        />
      ) : total === 0 ? (
        <EmptyState
          state="empty"
          icon="entity.policy"
          title="No policies found."
          description="Create your first policy to get started."
        />
      ) : (
        <>
          <Card flush>
            <Table density="compact" appearance="quiet">
              <TableCaption visuallyHidden>Policies</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Tools</TableHead>
                  <TableHead>Usage</TableHead>
                  <TableHead>Last Updated</TableHead>
                  <TableHead numeric pinned="end" style={{ right: 0 }}>
                    Actions
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {policies?.map((policy) => (
                  <TableRow key={policy.id}>
                    <TableCell>
                      <Link
                        href={`/policies/${policy.id}`}
                        className={cn(styles.link, styles.name)}
                      >
                        {policy.name}
                        <LinkOpeningMark />
                      </Link>
                    </TableCell>
                    <TableCell>
                      <Badge
                        size="xs"
                        icon={false}
                        tone={
                          getPolicyType(policy) === 'Default'
                            ? 'success'
                            : getPolicyType(policy) === 'Custom'
                              ? 'info'
                              : 'neutral'
                        }
                      >
                        {getPolicyType(policy)}
                      </Badge>
                    </TableCell>
                    <TableCell className={styles.nowrap}>
                      {policy.allowed_tools?.length || 0} tools
                    </TableCell>
                    <TableCell className={styles.nowrap}>
                      {getPolicyUsage(policy.id)} employee
                      {getPolicyUsage(policy.id) !== 1 ? 's' : ''}
                    </TableCell>
                    <TableCell>{new Date(policy.updated_at).toLocaleDateString()}</TableCell>
                    <TableCell pinned="end" style={{ right: 0 }}>
                      <div className={styles.rowActions}>
                        {canManage ? (
                          <>
                            <Button
                              variant="ghost"
                              size="xs"
                              iconOnly
                              icon="action.copy"
                              onClick={() => handleDuplicatePolicy(policy)}
                              aria-label="Duplicate"
                              title="Duplicate policy"
                            />
                            <Button
                              variant="ghost"
                              size="xs"
                              iconOnly
                              icon="action.edit"
                              onClick={() => handleEditPolicy(policy)}
                              aria-label="Edit"
                              title={
                                policy.is_system
                                  ? 'System policies can be edited but not deleted'
                                  : 'Edit policy'
                              }
                            />
                            {!policy.is_system ? (
                              <Button
                                variant="ghost"
                                size="xs"
                                tone="alert"
                                iconOnly
                                icon="action.delete"
                                onClick={() => setDeletingPolicy(policy)}
                                aria-label="Delete"
                                title="Delete policy"
                              />
                            ) : null}
                          </>
                        ) : (
                          <span className={styles.quiet}>View only</span>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
          <p className={styles.quiet}>
            {total} polic{total !== 1 ? 'ies' : 'y'} total
          </p>
        </>
      )}

      {canManage && editingPolicy ? (
        <EditPolicyDialog
          policy={editingPolicy}
          open={!!editingPolicy}
          onOpenChange={(open) => !open && setEditingPolicy(null)}
          onSave={handleSavePolicy}
        />
      ) : null}

      {canManage ? (
        <CreatePolicyDialog
          open={showCreateDialog}
          onOpenChange={setShowCreateDialog}
          onCreate={handleCreatePolicy}
        />
      ) : null}

      <AlertDialog
        open={deletingPolicy !== null}
        onOpenChange={(open) => {
          if (!open) setDeletingPolicy(null)
        }}
      >
        {deletingPolicy ? (
          <AlertDialogContent
            title="Delete policy"
            verb="Delete"
            target={deletingPolicy.name}
            consequence={`Are you sure you want to delete "${deletingPolicy.name}"?`}
            cancelLabel="Cancel"
            confirmLabel="Delete"
            onConfirm={() => {
              void handleDeletePolicy(deletingPolicy)
              setDeletingPolicy(null)
            }}
          />
        ) : null}
      </AlertDialog>
    </SettingsPageFrame>
  )
}
