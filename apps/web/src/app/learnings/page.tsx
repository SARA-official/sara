'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  AutonomyJson,
  AutonomyQueue,
  AutonomyQueueSection,
  autonomyQueueStyles as styles,
} from '@/components/decide/AutonomyQueue'
import { Badge, Button, Card, Checkbox, Label } from '@/design-system'
import {
  approveAutonomyLearning,
  getAutonomyLearnings,
  rejectAutonomyLearning,
  type LearningItem,
} from '@/lib/api/autonomy'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type LearningStatus = LearningItem['status']

const STATUSES: readonly LearningStatus[] = ['proposed', 'applied', 'discarded']
const STATUS_TONE = { proposed: 'info', applied: 'success', discarded: 'neutral' } as const

export default function LearningsPage() {
  const t = useTranslations('common.autonomy.learnings')
  const tActions = useTranslations('common.autonomy.actions')
  const [status, setStatus] = useState<LearningStatus>('proposed')
  const [publishToForum, setPublishToForum] = useState(true)
  const [items, setItems] = useState<LearningItem[]>([])
  /** The status whose answer `items` holds. Until it matches, the list is loading, not empty. */
  const [loadedStatus, setLoadedStatus] = useState<LearningStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const currentStatus = useRef(status)
  currentStatus.current = status

  const load = async () => {
    const isCurrent = () => currentStatus.current === status
    try {
      setLoading(true)
      setFailure(null)
      const response = await getAutonomyLearnings({ status, limit: 100 })
      if (!isCurrent()) return
      setItems(response.learnings)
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

  const onApprove = async (id: string) => {
    try {
      setFailure(null)
      await approveAutonomyLearning({
        id,
        publish_to_forum: publishToForum,
      })
      await load()
    } catch (approveError) {
      setFailure(approveError instanceof Error ? approveError.message : t('approveFailed'))
    }
  }

  const onReject = async (id: string) => {
    try {
      setFailure(null)
      await rejectAutonomyLearning({ id })
      await load()
    } catch (rejectError) {
      setFailure(rejectError instanceof Error ? rejectError.message : t('rejectFailed'))
    }
  }

  const loaded = loadedStatus === status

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
      <AutonomyQueueSection
        title={t('listTitle')}
        intro={
          <div className={styles.check}>
            <Checkbox
              flush
              id="publish-to-forum"
              checked={publishToForum}
              onCheckedChange={(checked) => setPublishToForum(checked === true)}
            />
            <Label htmlFor="publish-to-forum">{t('publish')}</Label>
          </div>
        }
        state={!loaded ? (failure ? 'failed' : 'waiting') : items.length === 0 ? 'empty' : 'ready'}
        emptyText={t('empty')}
      >
        {items.map((item) => (
          <Card key={item.id}>
            <div className={styles.entry}>
              <div className={styles.badges}>
                <Badge tone={STATUS_TONE[item.status]}>{t(`status.${item.status}`)}</Badge>
                <span className={styles.meta}>{formatDisplayStamp(null, item.created_at, undefined, { style: STAMP.full })}</span>
                <span className={styles.meta}>{t('role', { id: item.hat_id })}</span>
              </div>
              <AutonomyJson label={t('listTitle')} value={item.proposal_json} />
              {status === 'proposed' ? (
                <div className={styles.actions}>
                  <Button size="sm" leadingIcon="action.approve" onClick={() => onApprove(item.id)}>
                    {tActions('approve')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    leadingIcon="action.reject"
                    onClick={() => onReject(item.id)}
                  >
                    {tActions('reject')}
                  </Button>
                </div>
              ) : null}
            </div>
          </Card>
        ))}
      </AutonomyQueueSection>
    </AutonomyQueue>
  )
}
