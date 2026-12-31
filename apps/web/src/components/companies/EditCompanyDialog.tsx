'use client'

import { useTranslations } from 'next-intl'
import { MobileDrawer } from '@/design-system'
import { CompanyForm } from './CompanyForm'

export interface EditableCompany {
  id: string
  tenant_id: string
  name: string
  website?: string | null
  industry?: string | null
  size?: string | null
}

interface EditCompanyDialogProps {
  company: EditableCompany | null
  onOpenChange: (open: boolean) => void
  onSaved?: () => void
}

/** Canonical company editor used by the list and company workspace. */
export function EditCompanyDialog({ company, onOpenChange, onSaved }: EditCompanyDialogProps) {
  const t = useTranslations('crm.companiesIndex')

  return (
    <MobileDrawer
      desktopDialogSize="md"
      open={Boolean(company)}
      onOpenChange={onOpenChange}
      title={t('editTitle')}
      closeLabel={t('close')}
    >
      {company ? (
        <CompanyForm
          initialData={company}
          companyId={company.id}
          tenantId={company.tenant_id}
          onCancel={() => onOpenChange(false)}
          onSuccess={() => {
            onOpenChange(false)
            onSaved?.()
          }}
        />
      ) : null}
    </MobileDrawer>
  )
}
