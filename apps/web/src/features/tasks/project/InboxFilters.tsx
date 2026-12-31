'use client'

/**
 * The inbox's quick filters: questions to the owner, danger, and the main Themen with their counts.
 * A wide screen shows the Themen as chips; the phone opens them in its selection sheet.
 */

import { useState } from 'react'
import { useTranslations } from 'next-intl'

import { Button, MobileSelectSheet } from '@/design-system'

import { useProjectTopics } from '../data/use-project'
import { NOT_CLOSED } from './order-states'
import { PINNED, usePinnedTag } from './pinned-tags'
import { useProject } from './ProjectContext'
import { usePhone } from './use-phone'
import styles from './project.module.css'

const ALL = 'all'
const INBOX = ['inbox'] as const

export function InboxFilters() {
  const t = useTranslations('tasks.project')
  const navigation = useTranslations('navigation')
  const { project, url, go } = useProject()
  const phone = usePhone()
  const [open, setOpen] = useState(false)
  const topics = useProjectTopics(project.id).data ?? []
  const pinned = [usePinnedTag(project.id, PINNED[0]!, NOT_CLOSED), usePinnedTag(project.id, PINNED[1]!, INBOX)]
  const roots = topics.filter((topic) => topic.isMainPlace && topic.parentId === null && topic.totals.inbox > 0)
  const pick = (topicId: string | null) => go({ ...url, topicId, milestoneId: null, taskId: null })
  const current = topics.find((topic) => topic.id === url.topicId)
  return (
    <div className={styles.quickFilters} role="group" aria-label={t('filter.title')}>
      {pinned.map((entry) => entry.tagId && entry.total ? (
        <Button aria-pressed={url.tagId === entry.tagId} key={entry.tag} onClick={() => go({ ...url, tagId: url.tagId === entry.tagId ? null : entry.tagId, taskId: null })} shape="pill" size={phone ? 'md' : 'xs'} variant="neutral">
          {t(`inboxPage.${entry.tag}`, { count: entry.total })}
        </Button>
      ) : null)}
      {phone ? (
        <>
          <Button aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(true)} shape="pill" size="md" trailingIcon="action.expand" variant="neutral">{current?.name ?? t('inboxPage.allTopics')}</Button>
          <MobileSelectSheet
            closeLabel={t('close')}
            clearLabel={navigation('context.rail.searchClear')}
            emptyLabel={t('noMatch')}
            groups={[{ id: 'topics', options: [{ id: ALL, label: t('inboxPage.allTopics') }, ...roots.map((topic) => ({ id: topic.id, label: topic.name, meta: topic.totals.inbox }))] }]}
            onOpenChange={setOpen}
            onSelect={(option) => pick(option.id === ALL ? null : option.id)}
            open={open}
            pointLabels={{ compact: navigation('chatFooter.sizeCompact'), half: navigation('chatFooter.sizeHalf'), full: navigation('chatFooter.sizeFull') }}
            resizeLabel={navigation('chatFooter.resize')}
            searchLabel={t('search')}
            searchPlaceholder={t('search')}
            selectedId={url.topicId ?? ALL}
            title={t('inboxPage.jump')}
          />
        </>
      ) : roots.map((topic) => (
        <Button aria-pressed={url.topicId === topic.id} key={topic.id} onClick={() => pick(url.topicId === topic.id ? null : topic.id)} shape="pill" size="xs" variant="neutral">{`${topic.name} ${topic.totals.inbox}`}</Button>
      ))}
    </div>
  )
}
