'use client'

import { useTranslations } from 'next-intl'
import { PanelCard, StateNotice, StatTile } from '@/design-system'
import type { CompanyCanonicalPlan } from '@/lib/api/companies'
import { CompanyDeliveryAcceptancePanel } from './CompanyDeliveryAcceptancePanel'
import styles from './detail-panels.module.css'

const KNOWN_STATUSES = new Set(['planned', 'in_progress', 'done', 'blocked'])

function readableValue(value: string) {
  return value.split('_').join(' ').split('-').join(' ')
}

export function CompanyDeliverySummary({
  plan,
  companyId,
  contacts,
}: {
  plan: CompanyCanonicalPlan
  companyId: string
  contacts: Array<{ id: string; first_name: string; last_name: string }>
}) {
  const t = useTranslations('crm.companiesWorkspace')
  const deliverables = plan.initiatives.flatMap((initiative) => initiative.deliverables)
  const counts = new Map<string, number>()
  for (const deliverable of deliverables) {
    counts.set(deliverable.status, (counts.get(deliverable.status) ?? 0) + 1)
  }

  return (
    <PanelCard title={t('plan.deliveryStatus')} icon="status.success" aside={String(deliverables.length)}>
      {deliverables.length === 0 ? (
        <StateNotice kind="empty" message={t('plan.noDeliverables')} />
      ) : (
        <div className={styles.deliveryCounts}>
          {[...counts.entries()].map(([status, count]) => (
            <StatTile
              key={status}
              appearance="plain"
              size="sm"
              label={
                KNOWN_STATUSES.has(status) ? t(`plan.statuses.${status}`) : readableValue(status)
              }
              value={count}
            />
          ))}
        </div>
      )}
      <CompanyDeliveryAcceptancePanel companyId={companyId} contacts={contacts} />
    </PanelCard>
  )
}
