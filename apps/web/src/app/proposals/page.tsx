'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  AutonomyJson,
  AutonomyQueue,
  AutonomyQueueSection,
  autonomyQueueStyles as styles,
} from '@/components/decide/AutonomyQueue'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Badge,
  Card,
  SegmentedControl,
  Skeleton,
  StatTile,
} from '@/design-system'
import { getAutonomyProposals } from '@/lib/api/autonomy'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type ProposalRow = {
  id: string
  title: string
  summary: string | null
  status: string
  hat_id: string | null
  agent_id: string | null
  actions: Array<Record<string, unknown>>
  performance_metrics: Record<string, unknown> | null
  created_at: string
}

const STATUSES = [
  'proposed',
  'executed',
  'accepted',
  'rejected',
  'failed',
  'draft',
  'cancelled',
] as const
type ProposalStatus = (typeof STATUSES)[number]
type ActionTab = 'with_actions' | 'without_actions' | 'all'

const STATUS_TONE = {
  proposed: 'info',
  executed: 'success',
  accepted: 'success',
  rejected: 'neutral',
  failed: 'danger',
  draft: 'neutral',
  cancelled: 'neutral',
} as const
const isKnownStatus = (status: string): status is ProposalStatus =>
  (STATUSES as readonly string[]).includes(status)

export default function ProposalsPage() {
  const t = useTranslations('common.autonomy.proposals')
  const [status, setStatus] = useState<ProposalStatus>('proposed')
  const [proposals, setProposals] = useState<ProposalRow[]>([])
  /** The status whose answer `proposals` holds. Until it matches, the list is loading, not empty. */
  const [loadedStatus, setLoadedStatus] = useState<ProposalStatus | null>(null)
  const [actionTab, setActionTab] = useState<ActionTab>('with_actions')
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const currentStatus = useRef(status)
  currentStatus.current = status

  const load = async () => {
    const isCurrent = () => currentStatus.current === status
    try {
      setLoading(true)
      setFailure(null)
      const response = await getAutonomyProposals({
        status,
        limit: 120,
      })
      if (!isCurrent()) return
      setProposals(response.proposals as ProposalRow[])
      setLoadedStatus(status)
    } catch (loadError) {
      if (!isCurrent()) return
      setFailure(loadError instanceof Error ? loadError.message : t('loadFailed'))
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [status])

  const stats = useMemo(
    () => ({
      total: proposals.length,
      withActions: proposals.filter((row) => Array.isArray(row.actions) && row.actions.length > 0)
        .length,
      withoutActions: proposals.filter(
        (row) => !Array.isArray(row.actions) || row.actions.length === 0
      ).length,
    }),
    [proposals]
  )

  const filteredProposals = useMemo(() => {
    if (actionTab === 'all') return proposals
    if (actionTab === 'with_actions') {
      return proposals.filter((row) => Array.isArray(row.actions) && row.actions.length > 0)
    }
    return proposals.filter((row) => !Array.isArray(row.actions) || row.actions.length === 0)
  }, [proposals, actionTab])

  const loaded = loadedStatus === status
  const count = (value: number) => (loaded ? value : '?')

  return (
    <AutonomyQueue
      title={t('title')}
      description={t('description')}
      status={status}
      statuses={STATUSES.map((value) => ({ value, label: t(`status.${value}`) }))}
      onStatusChange={setStatus}
      loading={loading}
      onRefresh={() => void load()}
      failure={failure}
    >
      <section className={styles.section} aria-label={t('statsTitle')}>
        <h2 className={styles.sectionTitle}>{t('statsTitle')}</h2>
        <div className={styles.stats}>
          {[
            { label: t('count', { status: t(`status.${status}`) }), value: stats.total },
            { label: t('withActions'), value: stats.withActions },
          ].map((stat) => (
            <StatTile
              key={stat.label}
              label={stat.label}
              value={loaded || failure ? count(stat.value) : <Skeleton size="sm" />}
            />
          ))}
        </div>
      </section>

      <AutonomyQueueSection
        title={t('listTitle')}
        intro={
          <div className={styles.toolbar}>
            <SegmentedControl
              label={t('filterLabel')}
              semantics="group"
              value={actionTab}
              onValueChange={(value) => setActionTab(value as ActionTab)}
              options={[
                {
                  value: 'with_actions',
                  label: t('filterWith', { count: count(stats.withActions) }),
                },
                {
                  value: 'without_actions',
                  label: t('filterWithout', { count: count(stats.withoutActions) }),
                },
                { value: 'all', label: t('filterAll', { count: count(stats.total) }) },
              ]}
            />
          </div>
        }
        state={
          !loaded
            ? failure
              ? 'failed'
              : 'waiting'
            : filteredProposals.length === 0
              ? 'empty'
              : 'ready'
        }
        emptyText={t('empty')}
      >
        {filteredProposals.map((proposal) => (
          <Card key={proposal.id}>
            <div className={styles.entry}>
              <div className={styles.badges}>
                <Badge
                  tone={isKnownStatus(proposal.status) ? STATUS_TONE[proposal.status] : 'neutral'}
                >
                  {isKnownStatus(proposal.status)
                    ? t(`status.${proposal.status}`)
                    : proposal.status}
                </Badge>
                <span className={styles.meta}>
                  {formatDisplayStamp(null, proposal.created_at, undefined, { style: STAMP.full })}
                </span>
              </div>
              <h3 className={styles.entryTitle}>{proposal.title}</h3>
              <p className={styles.text}>{proposal.summary || t('noSummary')}</p>
              <p className={styles.meta}>{t('id', { id: proposal.id })}</p>
              <p className={styles.meta}>{t('role', { id: proposal.hat_id || t('noRole') })}</p>
              <Accordion type="single" collapsible>
                <AccordionItem value="actions">
                  <AccordionTrigger>
                    {t('actions', {
                      count: Array.isArray(proposal.actions) ? proposal.actions.length : 0,
                    })}
                  </AccordionTrigger>
                  <AccordionContent>
                    <AutonomyJson label={t('withActions')} value={proposal.actions ?? []} full />
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            </div>
          </Card>
        ))}
      </AutonomyQueueSection>
    </AutonomyQueue>
  )
}
