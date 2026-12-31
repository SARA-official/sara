'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import {
  Alert,
  Button,
  Field,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/design-system'
import { CompanyApiError, updateCompany } from '@/lib/api/companies'
import styles from './company-form.module.css'

interface CompanyFormProps {
  initialData?: {
    name?: string
    website?: string | null
    industry?: string | null
    size?: string | null
  }
  companyId?: string
  tenantId: string
  onSuccess?: () => void
  onCancel?: () => void
}

const COMPANY_SIZES = ['1-10', '11-50', '51-200', '201-500', '501-1000', '1000+']

export interface CompanyFormValues {
  name: string
  industry: string
  website: string
  size: string
}

/** The four company fields, shared by the create and the edit form. */
export function CompanyFormFields({
  idPrefix,
  values,
  onChange,
  disabled,
  nameError,
  existingCompanyId,
  autoFocusName = false,
}: {
  idPrefix: string
  values: CompanyFormValues
  onChange: (field: keyof CompanyFormValues, value: string) => void
  disabled: boolean
  nameError: string | null
  existingCompanyId: string | null
  autoFocusName?: boolean
}) {
  const t = useTranslations('crm.companiesIndex')
  const router = useRouter()

  return (
    <>
      <Field
        label={t('companyName')}
        required
        requiredText={t('required')}
        error={
          nameError ? (
            <span className={styles.nameError}>
              {nameError}
              {existingCompanyId ? (
                <Button
                  variant="ghost"
                  appearance="link"
                  size="sm"
                  flush
                  onClick={() => router.push(`/companies/${existingCompanyId}`)}
                >
                  {t('openExisting')}
                </Button>
              ) : null}
            </span>
          ) : undefined
        }
      >
        <Input
          id={`${idPrefix}-name`}
          value={values.name}
          onChange={(event) => onChange('name', event.target.value)}
          autoFocus={autoFocusName}
          disabled={disabled}
        />
      </Field>

      <Field label={t('industry')}>
        <Input
          id={`${idPrefix}-industry`}
          placeholder={t('industryPlaceholder')}
          value={values.industry}
          onChange={(event) => onChange('industry', event.target.value)}
          disabled={disabled}
        />
      </Field>

      <Field label={t('website')}>
        <Input
          id={`${idPrefix}-website`}
          inputMode="url"
          placeholder={t('websitePlaceholder')}
          value={values.website}
          onChange={(event) => onChange('website', event.target.value)}
          disabled={disabled}
        />
      </Field>

      <Select
        value={values.size || undefined}
        onValueChange={(value) => onChange('size', value)}
        disabled={disabled}
      >
        <Field label={t('size')}>
          <SelectTrigger id={`${idPrefix}-size`} fill>
            <SelectValue placeholder={t('sizePlaceholder')} />
          </SelectTrigger>
        </Field>
        <SelectContent>
          {COMPANY_SIZES.map((size) => (
            <SelectItem key={size} value={size}>
              {size} {t('employees')}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </>
  )
}

export function CompanyForm({
  initialData,
  companyId,
  onSuccess,
  onCancel,
}: CompanyFormProps) {
  const t = useTranslations('crm.companiesIndex')
  const [formData, setFormData] = useState({
    name: initialData?.name || '',
    website: initialData?.website || '',
    industry: initialData?.industry || '',
    size: initialData?.size || '',
  })
  const [error, setError] = useState<string | null>(null)
  const [nameError, setNameError] = useState<string | null>(null)
  const [existingCompanyId, setExistingCompanyId] = useState<string | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!companyId) return
    setError(null)
    setNameError(null)
    setExistingCompanyId(null)
    setIsSubmitting(true)
    try {
      await updateCompany(companyId, {
        name: formData.name.trim(),
        website: formData.website.trim() || null,
        industry: formData.industry.trim() || null,
        size: formData.size || null,
      })
      onSuccess?.()
    } catch (caughtError) {
      if (caughtError instanceof CompanyApiError && caughtError.code === 'COMPANY_NAME_EXISTS') {
        setNameError(t('duplicateName'))
        setExistingCompanyId(caughtError.existingCompanyId)
      } else {
        setError(t('saveFailed'))
      }
    } finally {
      setIsSubmitting(false)
    }
  }

  const updateField = (field: keyof typeof formData, value: string) => {
    setFormData((current) => ({ ...current, [field]: value }))
    if (field === 'name') {
      setNameError(null)
      setExistingCompanyId(null)
    }
    setError(null)
  }

  return (
    <form onSubmit={handleSubmit} className={styles.form}>
      <div className={styles.formBody}>
        <CompanyFormFields
          idPrefix="company-edit"
          values={formData}
          onChange={updateField}
          disabled={isSubmitting}
          nameError={nameError}
          existingCompanyId={existingCompanyId}
        />

        {error ? <Alert tone="danger" density="compact" description={error} /> : null}
      </div>

      <footer className={styles.formFooter}>
        {onCancel ? (
          <Button type="button" variant="secondary" onClick={onCancel} disabled={isSubmitting}>
            {t('cancel')}
          </Button>
        ) : null}
        <Button
          type="submit"
          variant="primary"
          loading={isSubmitting}
          disabled={!formData.name.trim()}
        >
          {t('saveChanges')}
        </Button>
      </footer>
    </form>
  )
}
