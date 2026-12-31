'use client'

import { useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'
import { StateNotice } from '@/design-system'
import { setCompanyLabelMembership } from '@/lib/api/companies'
import { invalidateContactsV2Personal } from '@/lib/queries/contacts'
import {
  invalidateCompanyLabels,
  useCompanyLabels,
  useCompaniesListIdentity,
} from '@/lib/queries/companies'
import type { ContactsAuthIdentity } from '@/lib/queries/contacts'
import { ContactHeaderLabels } from '@/features/contacts/detail/ContactHeaderLabels'

export function CompanyLabelsRow({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient()
  const labelsT = useTranslations('crm.contactsV2.labels')
  const companyIdentity = useCompaniesListIdentity()
  const identity: ContactsAuthIdentity | null = companyIdentity
    ? { userId: companyIdentity.userId, activeTenantId: companyIdentity.workspaceId }
    : null
  const companyLabels = useCompanyLabels(companyIdentity, companyId)

  async function membership(entityId: string, labelId: string, assigned: boolean) {
    await setCompanyLabelMembership(entityId, labelId, assigned)
  }

  async function refreshCompanyLabels() {
    if (companyIdentity) await invalidateCompanyLabels(queryClient, companyIdentity, companyId)
  }

  async function refresh() {
    await refreshCompanyLabels()
    if (identity) await invalidateContactsV2Personal(queryClient, identity, 'labels')
  }

  if (companyLabels.error) {
    return (
      <StateNotice
        kind="error"
        message={labelsT('error')}
        action={{ label: labelsT('retry'), onAction: () => void refreshCompanyLabels() }}
      />
    )
  }

  if (!companyLabels.data) return null
  return (
    <ContactHeaderLabels
      entityKind="company"
      entityId={companyId}
      setMembership={membership}
      labels={companyLabels.data.items}
      identity={identity}
      canWrite={companyLabels.data.can_write}
      onChanged={refresh}
    />
  )
}
