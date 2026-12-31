'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  acceptProposal,
  executeProposal,
  getCompanyProposals,
  rejectProposal,
  type Proposal,
  type CompanyProposal,
  type ProposalStatus,
} from '@/lib/api/proposals'
import {
  ProposalDetailDialog,
  ProposalDetailDialogError,
} from '@/components/proposals/ProposalDetailDialog'
import { Badge, ListRow, PanelCard, StateNotice } from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate, formatDisplayTime } from '@/i18n/formats'
import { PanelLoading } from './PanelParts'
import styles from './detail-panels.module.css'

interface CompanySuggestionsPanelProps {
  companyId: string
  projects: Array<{ id: string; name: string }>
  title: string
  pendingOnly?: boolean
  statuses?: ProposalStatus[]
  emptyLabel?: string
  scopeNote?: string
}

async function loadCompanySuggestions(
  companyId: string,
  projects: CompanySuggestionsPanelProps['projects']
) {
  const page = await getCompanyProposals(companyId)
  const projectNames = new Map(projects.map((project) => [project.id, project.name]))
  return {
    proposals: page.items,
    projectNames,
    scope: page.scope,
  }
}

export function CompanySuggestionsPanel({
  companyId,
  projects,
  title,
  pendingOnly = false,
  statuses,
  emptyLabel,
  scopeNote,
}: CompanySuggestionsPanelProps) {
  const t = useTranslations('crm.companiesWorkspace')
  const proposalT = useTranslations('crm.proposals.detail')
  const localeValue = useLocale()
  const locale = isUiLocale(localeValue) ? localeValue : DEFAULT_UI_LOCALE
  const [result, setResult] = useState<Awaited<ReturnType<typeof loadCompanySuggestions>> | null>(
    null
  )
  const [error, setError] = useState(false)
  const [loadedCompanyId, setLoadedCompanyId] = useState<string | null>(null)
  const [selectedProposal, setSelectedProposal] = useState<CompanyProposal | null>(null)
  const [request, setRequest] = useState(0)
  const retry = useCallback(() => setRequest((value) => value + 1), [])
  const currentResult = loadedCompanyId === companyId && !error ? result : null
  const currentError = loadedCompanyId === companyId && error
  const proposals = currentResult?.proposals.filter((proposal) => {
    if (pendingOnly) return proposal.status === 'proposed'
    if (statuses) return statuses.includes(proposal.status)
    return true
  })

  useEffect(() => {
    let active = true
    setResult(null)
    setError(false)
    void loadCompanySuggestions(companyId, projects)
      .then((value) => {
        if (active) {
          setResult(value)
          setLoadedCompanyId(companyId)
        }
      })
      .catch(() => {
        if (active) {
          setError(true)
          setLoadedCompanyId(companyId)
        }
      })
    return () => {
      active = false
    }
  }, [companyId, projects, request])

  const assertScopedProposal = useCallback(
    (proposal: Proposal, expected: CompanyProposal, expectedStatus?: ProposalStatus) => {
      if (
        proposal.id !== expected.id ||
        proposal.tenant_id !== expected.tenant_id ||
        (expectedStatus && proposal.status !== expectedStatus)
      ) {
        throw new ProposalDetailDialogError(proposalT('failure.staleSelection'))
      }
      return {
        ...proposal,
        company_link_sources: expected.company_link_sources,
      }
    },
    [proposalT]
  )

  const runProposalAction = useCallback(
    async (
      id: string,
      expectedStatus: ProposalStatus,
      action: (verifiedProposal: Proposal) => Promise<Proposal>
    ) => {
      if (!selectedProposal || selectedProposal.id !== id) {
        throw new ProposalDetailDialogError(proposalT('failure.staleSelection'))
      }
      const nextResult = await loadCompanySuggestions(companyId, projects)
      const scopedCurrent = nextResult.proposals.find((proposal) => proposal.id === id)
      if (!scopedCurrent) {
        throw new ProposalDetailDialogError(proposalT('failure.staleSelection'))
      }
      const current = assertScopedProposal(scopedCurrent, selectedProposal, selectedProposal.status)
      setResult(nextResult)
      const updated = await action(current)
      setSelectedProposal(assertScopedProposal(updated, current, expectedStatus))
    },
    [assertScopedProposal, companyId, projects, proposalT, selectedProposal]
  )

  const refreshSelectedProposal = useCallback(async () => {
    if (!selectedProposal) return
    const nextResult = await loadCompanySuggestions(companyId, projects)
    const refreshed = nextResult.proposals.find((proposal) => proposal.id === selectedProposal.id)
    if (!refreshed) {
      throw new ProposalDetailDialogError(proposalT('failure.staleSelection'))
    }
    assertScopedProposal(refreshed, selectedProposal)
    setResult(nextResult)
    setSelectedProposal(refreshed)
  }, [assertScopedProposal, companyId, projects, proposalT, selectedProposal])

  if (pendingOnly && currentResult && proposals?.length === 0) return null

  return (
    <PanelCard
      title={title}
      icon="entity.proposal"
      aside={proposals ? String(proposals.length) : undefined}
    >
      {!currentResult && !currentError ? <PanelLoading label={t('suggestions.loading')} /> : null}

      {currentError ? (
        <StateNotice
          kind="error"
          message={t('suggestions.errorUnknown')}
          action={{ label: t('actions.retry'), onAction: retry }}
        />
      ) : null}

      {proposals?.length === 0 && !pendingOnly ? (
        <StateNotice kind="empty" message={emptyLabel ?? t('suggestions.empty')} />
      ) : null}

      {currentResult && proposals && proposals.length > 0 ? (
        <div className={styles.rows}>
          {proposals.map((proposal) => (
            <ListRow key={proposal.id} onClick={() => setSelectedProposal(proposal)}>
              <span className={styles.suggestionGrid}>
                <span className={styles.copy}>
                  <strong className={styles.rowTitle}>{proposal.title}</strong>
                  {proposal.summary ? (
                    <span className={styles.rowText}>{proposal.summary}</span>
                  ) : null}
                </span>
                <span className={styles.badges}>
                  <Badge size="xs" icon={false}>
                    {proposalT(`statuses.${proposal.status}`)}
                  </Badge>
                  <Badge size="xs" icon={false}>
                    {proposalT(`types.${proposal.type}`)}
                  </Badge>
                </span>
                <span className={styles.rowText}>
                  {proposal.project_id
                    ? currentResult.projectNames.get(proposal.project_id) || '—'
                    : '—'}
                  {proposal.decided_at ? (
                    <span className={styles.rowMeta}>
                      {t('decisions.decidedByAt', {
                        actor: proposal.decided_by_name || t('decisions.actorUnknown'),
                        date: `${formatDisplayDate(locale, proposal.decided_at)} ${formatDisplayTime(
                          locale,
                          proposal.decided_at
                        )}`,
                      })}
                    </span>
                  ) : ['accepted', 'rejected', 'executed'].includes(proposal.status) ? (
                    <span className={styles.rowMeta}>{t('decisions.actorUnknown')}</span>
                  ) : null}
                </span>
              </span>
            </ListRow>
          ))}
        </div>
      ) : null}

      {scopeNote ? <p className={styles.note}>{scopeNote}</p> : null}
      {currentResult ? <p className={styles.note}>{t('suggestions.companyScope')}</p> : null}

      {selectedProposal ? (
        <ProposalDetailDialog
          proposal={selectedProposal}
          open={Boolean(selectedProposal)}
          onOpenChange={(open) => {
            if (!open) setSelectedProposal(null)
          }}
          onAccept={(id) =>
            runProposalAction(id, 'accepted', (proposal) => acceptProposal(proposal.id))
          }
          onReject={(id, reason) =>
            runProposalAction(id, 'rejected', (proposal) => rejectProposal(proposal.id, reason))
          }
          onSend={(id) =>
            runProposalAction(id, 'executed', (proposal) => executeProposal(proposal.id))
          }
          onUpdate={refreshSelectedProposal}
        />
      ) : null}
    </PanelCard>
  )
}
