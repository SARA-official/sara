'use client'

import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { setCompanyActive } from '@/lib/api/companies'
import { toast } from '@/lib/toast'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import {
  Button,
  PageHeader,
  SaraIcon,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/design-system'
import { DeleteCompanyDialog } from './DeleteCompanyDialog'
import { EditCompanyDialog } from './EditCompanyDialog'
import type { CompanyProfile } from '@/lib/api/company-profile'
import { CompanySetupAction, type CompanySetupInlineModel } from './detail/CompanySetupInline'
import { CompanyMark } from './detail/CompanyMark'
import styles from './detail/detail-panels.module.css'

interface CompanyDetailHeaderProps {
  company: {
    id: string
    name: string
    is_active?: boolean
    website?: string | null
    industry?: string | null
    size?: string | null
    created_at: string
    updated_at: string
  }
  logoAsset: CompanyProfile['logo_asset']
  tenantId: string
  showActions: boolean
  isOverview: boolean
  setupModel: CompanySetupInlineModel
}

export function CompanyDetailHeader({
  company,
  logoAsset,
  tenantId,
  showActions,
  isOverview,
  setupModel,
}: CompanyDetailHeaderProps) {
  const router = useRouter()
  const queryClient = useQueryClient()
  const [isActive, setIsActive] = useState(company.is_active)
  const [activityPending, setActivityPending] = useState(false)
  const tActivity = useTranslations('crm.companiesIndex.activityState')
  useEffect(() => setIsActive(company.is_active), [company.id, company.is_active])
  const [isEditing, setIsEditing] = useState(false)
  const [showDeleteDialog, setShowDeleteDialog] = useState(false)
  const t = useTranslations('crm.companiesWorkspace')
  const websiteHref = company.website
    ? /^https?:\/\//i.test(company.website)
      ? company.website
      : `https://${company.website}`
    : null

  const facts =
    company.industry || company.size || websiteHref ? (
      <span className={styles.meta}>
        <span>{[company.industry, company.size].filter(Boolean).join(' · ')}</span>
        {company.website && websiteHref ? (
          <a href={websiteHref} target="_blank" rel="noopener noreferrer">
            <SaraIcon name="field.website" size="xs" decorative />
            {company.website}
          </a>
        ) : null}
      </span>
    ) : undefined

  return (
    <>
      <div className={styles.header}>
        {!isOverview ? (
          <Button asChild variant="ghost" appearance="link" size="xs" flush>
            <Link href="/companies">{t('actions.back')}</Link>
          </Button>
        ) : null}
        <PageHeader
          title={company.name}
          leading={<CompanyMark name={company.name} logo={logoAsset} />}
          description={facts}
          actions={
            <>
              {typeof isActive === 'boolean' ? (
                <Button
                  variant="neutral"
                  size="sm"
                  loading={activityPending}
                  onClick={async () => {
                    setActivityPending(true)
                    try {
                      const result = await setCompanyActive(company.id, !isActive)
                      setIsActive(result.is_active)
                      await queryClient.invalidateQueries({ queryKey: ['companies-list'] })
                      router.refresh()
                    } catch {
                      toast.error({ title: tActivity('error') })
                    } finally {
                      setActivityPending(false)
                    }
                  }}
                >
                  {tActivity(isActive ? 'deactivate' : 'activate')}
                </Button>
              ) : null}
              {showActions ||
              (isOverview && !setupModel.running && setupModel.status?.state !== 'failed') ? (
                <TooltipProvider>
                  <div className={styles.actions}>
                    {isOverview ? <CompanySetupAction model={setupModel} /> : null}
                    {showActions ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            iconOnly
                            icon="action.edit"
                            variant="ghost"
                            size="xs"
                            onClick={() => setIsEditing(true)}
                            aria-label={t('actions.edit')}
                          />
                        </TooltipTrigger>
                        <TooltipContent>{t('actions.edit')}</TooltipContent>
                      </Tooltip>
                    ) : null}
                    {showActions ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            iconOnly
                            icon="action.delete"
                            variant="ghost"
                            tone="alert"
                            size="xs"
                            onClick={() => setShowDeleteDialog(true)}
                            aria-label={t('actions.delete')}
                          />
                        </TooltipTrigger>
                        <TooltipContent>{t('actions.delete')}</TooltipContent>
                      </Tooltip>
                    ) : null}
                  </div>
                </TooltipProvider>
              ) : null}
            </>
          }
        />
      </div>

      <EditCompanyDialog
        company={
          isEditing && showActions
            ? {
                id: company.id,
                tenant_id: tenantId,
                name: company.name,
                website: company.website,
                industry: company.industry,
                size: company.size,
              }
            : null
        }
        onOpenChange={setIsEditing}
        onSaved={() => router.refresh()}
      />
      <DeleteCompanyDialog
        company={showActions && showDeleteDialog ? { id: company.id, name: company.name } : null}
        onOpenChange={setShowDeleteDialog}
        onDeleted={(deletedCompany) =>
          router.push(`/companies?undoCompany=${encodeURIComponent(deletedCompany.id)}`)
        }
      />
    </>
  )
}
