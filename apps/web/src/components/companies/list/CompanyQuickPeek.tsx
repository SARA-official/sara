'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Avatar, Badge, Button, PanelCard, Sheet, SheetContent, StateNotice } from '@/design-system'
import {
  companyWebsiteHref,
  getCompanyDetails,
  type CompanyContact,
  type CompanyProject,
} from '@/lib/api/companies'
import type { Company } from '../CompaniesTable'
import { PanelLoading } from '../detail/PanelParts'
import panelStyles from '../detail/detail-panels.module.css'
import styles from '../companies-list.module.css'

interface CompanyQuickPeekProps {
  company: Company | null
  onOpenChange: (open: boolean) => void
  onOpenCompany: (company: Company) => void
  onDelete: (company: Company) => void
}

interface QuickPeekDetails {
  people: CompanyContact[]
  projects: CompanyProject[]
}

export function CompanyQuickPeek({
  company,
  onOpenChange,
  onOpenCompany,
  onDelete,
}: CompanyQuickPeekProps) {
  const t = useTranslations('crm.companiesIndex')
  const [details, setDetails] = useState<QuickPeekDetails | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)

  useEffect(() => {
    if (!company) return
    let cancelled = false
    setDetails(null)
    setError(null)
    void getCompanyDetails(company.id)
      .then((result) => {
        if (!cancelled) {
          setDetails({ people: result.people ?? [], projects: result.projects ?? [] })
        }
      })
      .catch((caughtError) => {
        if (!cancelled) {
          setError(caughtError instanceof Error ? caughtError.message : t('loadError'))
        }
      })
    return () => {
      cancelled = true
    }
  }, [company, refreshKey, t])

  return (
    <Sheet open={Boolean(company)} onOpenChange={onOpenChange}>
      <SheetContent
        title={company?.name ?? t('quickPeek')}
        description={t('quickPeek')}
        closeLabel={t('close')}
        side="right"
        size="md"
      >
        {company ? (
          <div className={styles.quickPeek}>
            <div className={styles.quickPeekIdentity}>
              <Avatar shape="square" size="md" name={company.name} decorative />
              <span>{[company.industry, company.website].filter(Boolean).join(' · ')}</span>
            </div>

            <dl className={styles.quickPeekFacts}>
              <div>
                <dt>{t('industry')}</dt>
                <dd>{company.industry || '—'}</dd>
              </div>
              <div>
                <dt>{t('size')}</dt>
                <dd>{company.size || '—'}</dd>
              </div>
              <div>
                <dt>{t('website')}</dt>
                <dd>
                  {company.website ? (
                    <a
                      href={companyWebsiteHref(company.website) || undefined}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {company.website.replace(/^https?:\/\//, '').replace(/\/$/, '')}
                    </a>
                  ) : (
                    '—'
                  )}
                </dd>
              </div>
            </dl>

            {error ? (
              <StateNotice
                kind="error"
                message={error}
                action={{ label: t('retry'), onAction: () => setRefreshKey((value) => value + 1) }}
              />
            ) : !details ? (
              <PanelLoading label={t('loading')} rows={3} />
            ) : (
              <>
                <PanelCard
                  as="h3"
                  title={t('projects')}
                  icon="entity.project"
                  aside={details.projects.length || undefined}
                >
                  {details.projects.length ? (
                    <ul className={panelStyles.rows}>
                      {details.projects.map((project) => (
                        <li key={project.id} className={panelStyles.linkRow}>
                          <span className={panelStyles.rowTitle}>{project.name}</span>
                          <Badge size="xs" icon={false}>
                            {formatStatus(project.status)}
                          </Badge>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <StateNotice kind="empty" message={t('noProjects')} />
                  )}
                </PanelCard>

                <PanelCard
                  as="h3"
                  title={t('contacts')}
                  icon="entity.contact"
                  aside={details.people.length || undefined}
                >
                  {details.people.length ? (
                    <ul className={panelStyles.rows}>
                      {details.people.map((contact) => (
                        <li key={contact.id} className={panelStyles.linkRow}>
                          <span className={panelStyles.copy}>
                            <span className={panelStyles.rowTitle}>
                              {[contact.first_name, contact.last_name].filter(Boolean).join(' ')}
                            </span>
                            <span className={panelStyles.rowText}>
                              {contact.role_title || contact.email || '—'}
                            </span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <StateNotice kind="empty" message={t('noContacts')} />
                  )}
                </PanelCard>
              </>
            )}

            <p className={panelStyles.note}>{t('relationshipColumnsHint')}</p>

            <div className={styles.quickPeekActions}>
              <Button variant="primary" onClick={() => onOpenCompany(company)}>
                {t('openCompany')}
              </Button>
              <Button variant="danger" onClick={() => onDelete(company)}>
                {t('delete')}
              </Button>
            </div>
          </div>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}

function formatStatus(status: string) {
  const words = status.split('_').join(' ')
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`
}
