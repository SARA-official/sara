'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Alert, Button, MobileDrawer } from '@/design-system'
import { CompanyApiError, createCompany } from '@/lib/api/companies'
import { getCurrentTenantId } from '@/lib/api/current-tenant'
import { CompanyFormFields } from './CompanyForm'
import styles from './company-form.module.css'

interface AddCompanyDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated?: (company: {
    id: string
    name: string
    website?: string | null
    domain?: string | null
    size?: string | null
  }) => void
  redirectOnCreate?: boolean
}

export function AddCompanyDialog({
  open,
  onOpenChange,
  onCreated,
  redirectOnCreate = true,
}: AddCompanyDialogProps) {
  const t = useTranslations('crm.companiesIndex')
  const router = useRouter()
  const [isLoading, setIsLoading] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [nameError, setNameError] = useState<string | null>(null)
  const [existingCompanyId, setExistingCompanyId] = useState<string | null>(null)
  const [formData, setFormData] = useState({
    name: '',
    industry: '',
    website: '',
    size: '',
  })

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    setIsLoading(true)
    setFormError(null)
    setNameError(null)
    setExistingCompanyId(null)

    try {
      const tenantId = await getCurrentTenantId()
      if (!tenantId) throw new Error('No current tenant found')
      const responseCompany = await createCompany({
        tenant_id: tenantId,
        name: formData.name.trim(),
        industry: formData.industry.trim() || null,
        website: formData.website.trim() || null,
        size: formData.size || null,
      })
      const company = {
        ...responseCompany,
        website: responseCompany.website ?? responseCompany.domain ?? formData.website ?? null,
        size: responseCompany.size ?? formData.size ?? null,
      }

      setFormData({ name: '', industry: '', website: '', size: '' })
      onOpenChange(false)
      onCreated?.(company)
      if (redirectOnCreate) {
        router.push(`/companies/${company.id}`)
        router.refresh()
      }
    } catch (caughtError) {
      if (caughtError instanceof CompanyApiError && caughtError.code === 'COMPANY_NAME_EXISTS') {
        setNameError(t('duplicateName'))
        setExistingCompanyId(caughtError.existingCompanyId)
      } else {
        setFormError(t('createFailed'))
      }
    } finally {
      setIsLoading(false)
    }
  }

  const updateField = (field: keyof typeof formData, value: string) => {
    setFormData((previous) => ({ ...previous, [field]: value }))
    if (field === 'name') {
      setNameError(null)
      setExistingCompanyId(null)
    }
    setFormError(null)
  }

  return (
    <MobileDrawer
      desktopDialogSize="md"
      open={open}
      onOpenChange={(nextOpen) => !isLoading && onOpenChange(nextOpen)}
      title={t('createTitle')}
      description={t('createDescription')}
      closeLabel={t('close')}
    >
      <form onSubmit={handleSubmit} className={styles.form}>
        <div className={styles.formBody}>
          <CompanyFormFields
            idPrefix="company-create"
            values={formData}
            onChange={updateField}
            disabled={isLoading}
            nameError={nameError}
            existingCompanyId={existingCompanyId}
            autoFocusName
          />

          {formError ? <Alert tone="danger" density="compact" description={formError} /> : null}
        </div>

        <footer className={styles.formFooter}>
          <Button
            type="button"
            variant="secondary"
            onClick={() => onOpenChange(false)}
            disabled={isLoading}
          >
            {t('cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={isLoading}
            disabled={!formData.name.trim()}
          >
            {t('createAction')}
          </Button>
        </footer>
      </form>
    </MobileDrawer>
  )
}
