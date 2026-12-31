'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { AlertDialog, AlertDialogContent } from '@/design-system'
import { deleteCompany } from '@/lib/api/companies'

export interface DeletableCompany {
  id: string
  name: string
}

interface DeleteCompanyDialogProps {
  company: DeletableCompany | null
  onOpenChange: (open: boolean) => void
  onDeleted?: (company: DeletableCompany) => void
}

/** Canonical company delete confirmation used by the list and company workspace. */
export function DeleteCompanyDialog({ company, onOpenChange, onDeleted }: DeleteCompanyDialogProps) {
  const t = useTranslations('crm.companiesIndex')
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState(false)

  const confirm = async () => {
    if (!company) return
    setDeleting(true)
    setError(false)
    try {
      await deleteCompany(company.id)
      onOpenChange(false)
      onDeleted?.(company)
    } catch {
      setError(true)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <AlertDialog
      open={Boolean(company)}
      onOpenChange={(open) => {
        if (deleting) return
        setError(false)
        onOpenChange(open)
      }}
    >
      {company ? (
        <AlertDialogContent
          title={t('moveToTrash')}
          verb={t('deleteVerb')}
          target={company.name}
          consequence={t('deleteConsequence')}
          cancelLabel={t('cancel')}
          confirmLabel={t('moveToTrash')}
          confirmDisabled={deleting}
          onConfirm={(event) => {
            event.preventDefault()
            void confirm()
          }}
        >
          {error ? <p role="alert">{t('deleteFailed')}</p> : null}
        </AlertDialogContent>
      ) : null}
    </AlertDialog>
  )
}
