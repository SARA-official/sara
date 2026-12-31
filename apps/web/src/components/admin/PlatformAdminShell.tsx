'use client'

import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import Link from 'next/link'
import { useLocale } from 'next-intl'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import {
  ForbiddenReviewCenterState,
  ReviewCenterState,
} from '@/components/review-center/ReviewCenterState'
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Combobox,
  SaraIcon,
  TabNav,
  type IconName,
} from '@/design-system'
import { playgroundMenuLabel } from '@/features/admin-playground/menu-label'
import { listPlatformAdminTenants, PlatformAdminRequestError } from '@/lib/api/platform-admin'
import { usePlatformAdminCapability } from '@/lib/hooks/usePlatformAdminCapability'

import styles from './admin.module.css'

/** The choice without a tenant: a real option, so the field shows it as a value and not as a placeholder. */
const PLATFORM_WIDE = 'platform-wide'

const ADMIN_NAVIGATION = [
  { href: '/admin', label: 'Overview', icon: 'navigation.dashboard', exact: true },
  { href: '/admin/tenants', label: 'Tenants', icon: 'entity.company', exact: false },
  { href: '/admin/runtime', label: 'Runtime', icon: 'entity.server', exact: false },
  { href: '/admin/limits', label: 'Limits & usage', icon: 'navigation.activity', exact: false },
  { href: '/admin/review', label: 'Human Review', icon: 'entity.checklist', exact: false },
  { href: '/admin/reviewers', label: 'Reviewers', icon: 'entity.key', exact: false },
  { href: '/admin/capabilities', label: 'Capabilities', icon: 'navigation.settings', exact: false },
  { href: '/admin/playground', label: null, icon: 'entity.experiment', exact: true },
] as const satisfies ReadonlyArray<{
  href: string
  label: string | null
  icon: IconName
  exact: boolean
}>

function isActivePath(pathname: string, href: string, exact: boolean): boolean {
  return exact ? pathname === href : pathname === href || pathname.startsWith(`${href}/`)
}

function withTargetTenant(href: string, tenantId: string): string {
  if (!tenantId) return href
  const params = new URLSearchParams({ tenant: tenantId })
  return `${href}?${params.toString()}`
}

export function PlatformAdminShell({ children }: { children: React.ReactNode }) {
  const locale = useLocale()
  const pathname = usePathname()
  const router = useRouter()
  const searchParams = useSearchParams()
  const selectedTenantId = searchParams.get('tenant')?.trim() ?? ''
  const { isPlatformAdmin, isChecking, error, retry } = usePlatformAdminCapability()
  const tenantQuery = useQuery({
    queryKey: ['platform-admin-tenant-options'],
    queryFn: ({ signal }) => listPlatformAdminTenants(signal),
    enabled: isPlatformAdmin,
    staleTime: 60_000,
    retry: false,
  })

  const tenants = tenantQuery.data ?? []
  const selectedTenant = tenants.find((tenant) => tenant.id === selectedTenantId)
  const tenantOptions = useMemo(
    () => [
      {
        value: PLATFORM_WIDE,
        label: 'Platform-wide',
        description: 'No workspace target',
        searchText: 'Platform-wide no workspace target',
      },
      ...tenants.map((tenant) => ({
        value: tenant.id,
        label: tenant.name,
        description: 'Target workspace',
        searchText: tenant.name,
      })),
    ],
    [tenants]
  )

  const selectTenant = (tenantId: string) => {
    const params = new URLSearchParams(searchParams.toString())
    if (tenantId) params.set('tenant', tenantId)
    else params.delete('tenant')
    const query = params.toString()
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false })
  }

  if (isChecking) {
    return (
      <div className={styles.gate}>
        <ReviewCenterState
          title="Verifying platform access"
          description="Checking the current account authorization."
          busy
        />
      </div>
    )
  }

  if (
    !isPlatformAdmin &&
    (!error || (error instanceof PlatformAdminRequestError && error.status === 403))
  ) {
    return (
      <div className={styles.gate}>
        <ForbiddenReviewCenterState admin />
      </div>
    )
  }

  if (error) {
    return (
      <div className={styles.gate}>
        <ReviewCenterState
          title="Administration unavailable"
          description={
            error instanceof Error
              ? error.message
              : 'Platform administration access could not be verified.'
          }
          tone="danger"
          onRetry={() => void retry()}
          backHref="/"
        />
      </div>
    )
  }

  const unresolvedTarget = Boolean(selectedTenantId) && !tenantQuery.isPending && !selectedTenant

  return (
    <div className={styles.shell}>
      <header className={styles.shellHeader}>
        <div className={styles.shellInner}>
          <div className={styles.shellBar}>
            <Link href={withTargetTenant('/admin', selectedTenantId)} className={styles.brand}>
              <span className={styles.brandMark}>
                <SaraIcon name="navigation.approvals" size="toolbar" decorative />
              </span>
              <span className={styles.brandText}>
                <span className={styles.brandName}>Platform Administration</span>
                <span className={styles.eyebrow}>Platform environment</span>
              </span>
            </Link>

            <div className={styles.target}>
              <fieldset className={styles.fieldset}>
                <legend className={styles.legend}>Operation target</legend>
                <Combobox
                  label="Operation target"
                  options={tenantOptions}
                  value={selectedTenantId || PLATFORM_WIDE}
                  onValueChange={(value) =>
                    selectTenant(value && value !== PLATFORM_WIDE ? value : '')
                  }
                  placeholder="Select operation target"
                  searchLabel="Search workspaces"
                  searchPlaceholder="Search workspaces..."
                  emptyMessage="No matching workspaces."
                  loading={tenantQuery.isPending}
                  disabled={tenantQuery.isError}
                />
              </fieldset>

              <Alert
                data-testid="admin-target-context"
                role="status"
                density="compact"
                tone={selectedTenant ? 'info' : unresolvedTarget ? 'warning' : 'neutral'}
                icon={
                  selectedTenant
                    ? 'entity.company'
                    : unresolvedTarget
                      ? 'status.warning'
                      : 'field.website'
                }
              >
                <div className={styles.rowBetween}>
                  <div>
                    <AlertTitle>
                      {selectedTenant
                        ? `Target workspace: ${selectedTenant.name}`
                        : selectedTenantId && tenantQuery.isPending
                          ? 'Resolving target workspace'
                          : selectedTenantId
                            ? 'Target workspace unavailable'
                            : 'Platform-wide context'}
                    </AlertTitle>
                    <AlertDescription>
                      {selectedTenant
                        ? 'Workspace-targeted operations use this explicit tenant.'
                        : selectedTenantId
                          ? 'Clear or replace the invalid target before running workspace operations.'
                          : 'No workspace is targeted. Select one before running tenant-specific operations.'}
                    </AlertDescription>
                  </div>
                  {selectedTenantId &&
                  (tenantQuery.isError || (!tenantQuery.isPending && !selectedTenant)) ? (
                    <Button variant="neutral" size="sm" onClick={() => selectTenant('')}>
                      Clear target
                    </Button>
                  ) : null}
                </div>
              </Alert>
            </div>

            <Button
              asChild
              variant="ghost"
              size="sm"
              leadingIcon="navigation.back"
              className={styles.back}
            >
              <Link href="/">Workspace</Link>
            </Button>
          </div>

          <TabNav
            label="Platform administration"
            as={Link}
            items={ADMIN_NAVIGATION.map((item) => ({
              href: withTargetTenant(item.href, selectedTenantId),
              label: item.label ?? playgroundMenuLabel(locale),
              icon: item.icon,
              current: isActivePath(pathname, item.href, item.exact),
            }))}
          />
        </div>
      </header>

      {children}
    </div>
  )
}
