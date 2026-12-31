'use client'

import { useEffect, useMemo, useState } from 'react'
import { Building2 } from 'lucide-react'
import { Combobox } from '@/components/ui/combobox'
import { useAuth } from '@/lib/supabase/auth-context'
import { authFetch } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import { getActiveWorkspaceId, setActiveWorkspaceId } from '@/lib/active-workspace'

interface WorkspaceOption {
  id: string
  name: string
}

export function WorkspaceSwitcher({
  variant = 'sidebar',
}: {
  variant?: 'sidebar' | 'menu'
}) {
  const { user } = useAuth()
  const [workspaces, setWorkspaces] = useState<WorkspaceOption[]>([])
  const [value, setValue] = useState('')
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!user) {
      setWorkspaces([])
      setValue('')
      return
    }
    const controller = new AbortController()
    setLoading(true)
    Promise.all([
      authFetch(`${getApiBaseUrl()}/api/tenants`, { cache: 'no-store', signal: controller.signal }),
      authFetch(`${getApiBaseUrl()}/api/me`, { cache: 'no-store', signal: controller.signal }),
    ])
      .then(async ([tenantResponse, meResponse]) => {
        if (!tenantResponse.ok || !meResponse.ok) return
        const [tenants, me] = await Promise.all([tenantResponse.json(), meResponse.json()])
        const options = Array.isArray(tenants)
          ? tenants.flatMap((tenant: any) =>
              typeof tenant?.id === 'string' && typeof tenant?.name === 'string'
                ? [{ id: tenant.id, name: tenant.name }]
                : []
            )
          : []
        setWorkspaces(options)
        const stored = getActiveWorkspaceId(user.id)
        const current = typeof me?.current_tenant?.id === 'string' ? me.current_tenant.id : ''
        const allowedStored = stored && options.some((tenant) => tenant.id === stored) ? stored : ''
        setValue(allowedStored || current)
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [user])

  const options = useMemo(
    () =>
      workspaces.map((workspace) => ({
        value: workspace.id,
        label: workspace.name,
        description: 'Active workspace',
        searchText: workspace.name,
        icon: <Building2 className="h-4 w-4" aria-hidden="true" />,
      })),
    [workspaces]
  )

  if (!user || workspaces.length <= 1) return null
  return (
    <div
      className={variant === 'sidebar' ? 'mb-2' : 'px-1 py-1'}
    >
      <Combobox
        options={options}
        value={value}
        onChange={(tenantId) => {
          setValue(tenantId)
          setActiveWorkspaceId(user.id, tenantId)
          window.location.reload()
        }}
        placeholder={loading ? 'Loading workspaces…' : 'Select workspace'}
        searchPlaceholder="Search workspaces…"
        emptyMessage="No matching workspaces."
        disabled={loading}
        className={
          variant === 'sidebar'
            ? 'border-[hsl(var(--sara-color-border-default))] bg-[hsl(var(--sara-color-bg-surface))] text-[hsl(var(--sara-color-text-primary))] hover:bg-[hsl(var(--sara-color-bg-hover))] hover:text-[hsl(var(--sara-color-text-primary))]'
            : 'w-full border-[hsl(var(--sara-color-border-default))] bg-[hsl(var(--sara-color-bg-surface))] text-[hsl(var(--sara-color-text-primary))] hover:bg-[hsl(var(--sara-color-bg-hover))]'
        }
      />
    </div>
  )
}
