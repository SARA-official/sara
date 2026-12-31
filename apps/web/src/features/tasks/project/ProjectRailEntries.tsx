'use client'

/** The rail of an order project: views, then the main Themen with what is open in each. */

import { useTranslations } from 'next-intl'

import { useProjectTopics } from '../data/use-project'
import { RailEntry } from '../panes/rail/ProjectRail'
import railStyles from '../panes/rail/ProjectRail.module.css'
import { activeCount } from './order-states'
import { useProject } from './ProjectContext'

export function ProjectRailEntries({ inbox, orders }: { inbox: number | null; orders: number | null }) {
  const t = useTranslations('tasks.project')
  const { project, url, href } = useProject()
  const topics = useProjectTopics(project.id).data ?? []
  const plain = !url.topicId && !url.milestoneId && !url.tagId && url.states.length === 0
  /* The main Thema the reader is in stays lit while a Thema below it is open. */
  const byId = new Map(topics.filter((topic) => topic.isMainPlace).map((topic) => [topic.id, topic]))
  let rootId = url.topicId
  for (let step = 0; rootId && byId.get(rootId)?.parentId && step < 50; step += 1) rootId = byId.get(rootId)?.parentId ?? null
  return (
    <>
      <div className={railStyles.list}>
        <RailEntry active={url.view === 'overview'} href={href({ view: 'overview' })} icon="navigation.overview" label={t('overview')} outbound={false} />
        <RailEntry active={url.view === 'inbox' && plain} count={inbox} href={href({ view: 'inbox' })} icon="navigation.inbox" label={t('inbox')} outbound={false} />
        <RailEntry active={(url.view === 'board' || url.view === 'table') && plain} count={orders} href={href({ view: 'board' })} icon="navigation.tasks" label={t('orders')} outbound={false} />
      </div>
      <div className={railStyles.groupHead} data-other>
        <span className={railStyles.groupLabel}>{t('topics')}</span>
      </div>
      <div className={railStyles.list}>
        {topics.filter((topic) => topic.isMainPlace && topic.parentId === null && !topic.archived).map((topic) => (
          <RailEntry
            active={rootId === topic.id}
            count={topic.totals.inbox + activeCount(topic.totals)}
            href={href({ view: 'topic', topicId: topic.id })}
            icon="action.structureGrouped"
            key={topic.id}
            label={topic.name}
            outbound={false}
            wrap
          />
        ))}
      </div>
    </>
  )
}
