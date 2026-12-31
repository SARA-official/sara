'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import {
  Combobox,
  Field,
  PageHeader,
  SaraIcon,
} from '@/design-system'
import { type ReviewCenterTenant } from '@/lib/api/review-center'
import { listPlatformAdminTenants } from '@/lib/api/platform-admin'
import { ReviewCenter } from './ReviewCenter'
import { ReviewCenterState } from './ReviewCenterState'
import { ReviewerKeyManager } from './ReviewerKeyManager'
import { PlatformCapabilityReviewPanel } from './advanced/ReviewAdvancedPanels'

type TenantState =
  | { status: 'loading' }
  | { status: 'ready'; tenants: ReviewCenterTenant[] }
  | { status: 'error'; message: string }

type PlatformReviewMode = 'review' | 'reviewers' | 'capabilities'

export function PlatformReviewCenter({ mode = 'review' }: { mode?: PlatformReviewMode }) {
  const t = useTranslations('settings.reviewCenter.platform')
  const pathname = usePathname()
  const router = useRouter()
  const searchParams = useSearchParams()
  const selectedTenantId = searchParams.get('tenant')?.trim() ?? ''
  const [attempt, setAttempt] = useState(0)
  const [tenantState, setTenantState] = useState<TenantState>({ status: 'loading' })

  useEffect(() => {
    const controller = new AbortController()
    setTenantState({ status: 'loading' })
    listPlatformAdminTenants(controller.signal)
      .then((tenants) => setTenantState({ status: 'ready', tenants }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setTenantState({
          status: 'error',
          message:
            error instanceof Error ? error.message : t('listFallback'),
        })
      })
    return () => controller.abort()
  }, [attempt])

  const tenants = tenantState.status === 'ready' ? tenantState.tenants : []
  const selectedTenant = tenants.find((tenant) => tenant.id === selectedTenantId)
  const options = useMemo(
    () =>
      tenants.map((tenant) => ({
        value: tenant.id,
        label: tenant.name,
        searchText: tenant.name,
        leading: <SaraIcon name="entity.company" size="sm" decorative />,
      })),
    [tenants]
  )

  const selectTenant = (tenantId: string) => {
    const params = new URLSearchParams(searchParams.toString())
    if (tenantId) params.set('tenant', tenantId)
    else params.delete('tenant')
    const query = params.toString()
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false })
  }

  return (
    <main className="grid w-full gap-sara-6 px-sara-4 py-sara-6 md:px-sara-8">
      <Field className="max-w-md" label={t('workspace')} description={t('workspaceHelp')}>
        <Combobox
          label={t('workspace')}
          options={options}
          value={selectedTenant?.id ?? null}
          onValueChange={(value) => selectTenant(value ?? '')}
          placeholder={t('select')}
          searchLabel={t('search')}
          searchPlaceholder={t('search')}
          emptyMessage={t('noMatch')}
          loading={tenantState.status === 'loading'}
          disabled={tenantState.status !== 'ready' || tenants.length === 0}
        />
      </Field>

      {tenantState.status === 'error' ? (
        <ReviewCenterState
          icon="entity.company"
          title={t('listUnavailable')}
          description={tenantState.message}
          tone="danger"
          onRetry={() => setAttempt((value) => value + 1)}
        />
      ) : tenantState.status === 'loading' ? (
        <ReviewCenterState
          icon="entity.company"
          title={t('loading')}
          description={t('workspaceHelp')}
          busy
        />
      ) : tenants.length === 0 ? (
        <ReviewCenterState
          icon="entity.company"
          title={t('none')}
          description={t('noneDescription')}
        />
      ) : selectedTenantId && !selectedTenant ? (
        <ReviewCenterState
          icon="entity.company"
          title={t('selectionUnavailable')}
          description={t('selectionUnavailableDescription')}
          tone="warning"
          onRetry={() => selectTenant('')}
          actionLabel={t('clearSelection')}
        />
      ) : mode === 'review' ? (
        <ReviewCenter
          scope="platform"
          tenantId={selectedTenant?.id}
          tenantName={selectedTenant?.name}
        />
      ) : selectedTenant ? (
        <section className="grid min-w-0 gap-sara-6">
          <div>
            <p className="text-xs font-semibold text-sara-color-text-link">{selectedTenant.name}</p>
            <PageHeader
              title={mode === 'reviewers' ? t('reviewersTitle') : t('capabilitiesTitle')}
              description={
                mode === 'reviewers' ? t('reviewersDescription') : t('capabilitiesDescription')
              }
            />
          </div>
          {mode === 'reviewers' ? (
            <ReviewerKeyManager tenantId={selectedTenant.id} titled={false} />
          ) : (
            <PlatformCapabilityReviewPanel tenantId={selectedTenant.id} />
          )}
        </section>
      ) : (
        <ReviewCenterState
          icon="entity.company"
          title={t('selectTitle')}
          description={t('selectDescription')}
        />
      )}
    </main>
  )
}
