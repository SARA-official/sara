'use client'

/** First screen of the project, in this order: what needs the reader, what runs, where it stands, Themen. */

import type { ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Button, PanelCard, SaraIcon, Switch, type IconName } from '@/design-system'
import { workApi, type NeedsYouItem } from '@/lib/api/work-orders'

import { projectKeys, useProjectCounts, useProjectOverview, useProjectWrite } from '../data/use-project'
import { NOT_CLOSED, activeCount } from './order-states'
import { ReadFailure, RowsSkeleton, StateDistribution } from './parts'
import { usePinnedTag } from './pinned-tags'
import { useIsOwner, useProject, useWorkDates } from './ProjectContext'
import { ProjectLink } from './ProjectLink'
import { RunningCard } from './RunningCard'
import { TopicTree } from './TopicTree'
import styles from './project.module.css'

const NEED_ICON: Record<NeedsYouItem['reason'], IconName> = {
  accept: 'action.approve',
  waiting: 'status.pending',
  question: 'navigation.help',
  predecessor: 'status.blocked',
  release: 'action.send',
  command: 'status.warning',
  session: 'navigation.runtime',
  inbox: 'navigation.inbox',
  approve: 'action.approve',
}

function NeedLink({ icon, title, line, target }: { icon: IconName; title: string; line: ReactNode; target: string | null }) {
  const body = (
    <>
      <span className={styles.needIcon}><SaraIcon decorative name={icon} size="sm" /></span>
      <span className={styles.needText}>
        <span className={styles.needTitle}>{title}</span>
        <span className={styles.needLine}>{line}</span>
      </span>
      {target ? <SaraIcon decorative name="navigation.chevronRight" size="sm" /> : null}
    </>
  )
  return <li>{target ? <ProjectLink className={styles.needRow} href={target}>{body}</ProjectLink> : <span className={styles.needRow}>{body}</span>}</li>
}

function NeedsRow({ item }: { item: NeedsYouItem }) {
  const t = useTranslations('tasks.project')
  const { href, url } = useProject()
  const { ago } = useWorkDates()
  const target =
    item.kind === 'order' ? href({ ...url, taskId: item.id })
      : item.kind === 'topic' ? href({ view: 'topic', topicId: item.id })
        : item.kind === 'milestone' ? href({ view: 'table', milestoneId: item.id })
          : null
  return (
    <NeedLink
      icon={NEED_ICON[item.reason]}
      line={<>{t(`needs.${item.reason}`)}{item.number ? <span className={styles.number}>{item.number}</span> : null}{item.since ? <span>{ago(item.since)}</span> : null}</>}
      target={target}
      title={item.title}
    />
  )
}

/** Many releases of one kind are one line that unfolds, so they never push the rest away. */
function ReleaseGroup({ kind, items }: { kind: 'topic' | 'milestone'; items: readonly NeedsYouItem[] }) {
  const t = useTranslations('tasks.project')
  if (items.length <= 1) return items.map((item) => <NeedsRow item={item} key={item.id} />)
  return (
    <li>
      <Accordion collapsible type="single" variant="plain">
        <AccordionItem value={kind}>
          <AccordionTrigger>
            <span className={styles.needRow}>
              <span className={styles.needIcon}><SaraIcon decorative name={NEED_ICON.release} size="sm" /></span>
              <span className={styles.needTitle}>{t(`needs.releases.${kind}`, { count: items.length })}</span>
            </span>
          </AccordionTrigger>
          <AccordionContent><ul className={styles.rows}>{items.map((item) => <NeedsRow item={item} key={item.id} />)}</ul></AccordionContent>
        </AccordionItem>
      </Accordion>
    </li>
  )
}

/** Questions first, then danger, then the inbox, then everything else; releases in one line. */
function NeedsYou({ items }: { items: readonly NeedsYouItem[] | undefined }) {
  const t = useTranslations('tasks.project')
  const { project, href } = useProject()
  const counted = [usePinnedTag(project.id, 'questions', NOT_CLOSED), usePinnedTag(project.id, 'danger', NOT_CLOSED)]
  /* Drawn once and complete: a line that arrives later would move the others under the thumb. */
  if (!items || counted.some((entry) => entry.pending)) return <RowsSkeleton rows={3} />
  const pinned = counted.filter((entry) => (entry.total ?? 0) > 0)
  const inbox = items.find((item) => item.reason === 'inbox')
  const approve = items.find((item) => item.reason === 'approve')
  const rest = items.filter((item) => !['inbox', 'approve'].includes(item.reason) && (item.reason !== 'release' || item.kind === 'order'))
  const releases = (kind: NeedsYouItem['kind']) => items.filter((item) => item.reason === 'release' && item.kind === kind)
  if (items.length === 0 && pinned.length === 0) return <p className={styles.quiet}>{t('needs.empty')}</p>
  return (
    <ul className={styles.rows}>
      {pinned.map((entry) => (
        <NeedLink
          icon={entry.tag === 'questions' ? 'navigation.help' : 'status.danger'}
          key={entry.tag}
          line={t(`needs.${entry.tag}Line`)}
          target={href(entry.tag === 'questions' || entry.onlyInbox ? { view: 'inbox', tagId: entry.tagId } : { view: 'table', tagId: entry.tagId, states: NOT_CLOSED })}
          title={t(`needs.${entry.tag}`, { count: entry.total ?? 0 })}
        />
      ))}
      {approve ? <NeedLink icon={NEED_ICON.approve} line={t('needs.approveLine')} target={href({ view: 'table', states: ['accepted'] })} title={t('needs.approve', { count: approve.count ?? 0 })} /> : null}
      {inbox ? <NeedLink icon={NEED_ICON.inbox} line={t('needs.inboxLine')} target={href({ view: 'inbox' })} title={t('needs.inbox', { count: inbox.count ?? 0 })} /> : null}
      {rest.map((item) => <NeedsRow item={item} key={`${item.reason}:${item.id}`} />)}
      <ReleaseGroup items={releases('topic')} kind="topic" />
      <ReleaseGroup items={releases('milestone')} kind="milestone" />
    </ul>
  )
}

/** Prepared and off. Only the owner sees and changes it; it starts nobody. */
function AutomaticAcceptance() {
  const t = useTranslations('tasks.project')
  const { project } = useProject()
  const write = useProjectWrite()
  const client = useQueryClient()
  const on = project.automaticAcceptance === true
  /* The switch belongs to the project itself, and that comes from the list of projects. */
  const change = (next: boolean) => write.mutate(async () => {
    await workApi.setAutomaticAcceptance(project.id, next)
    await client.invalidateQueries({ queryKey: projectKeys.list })
  })
  return (
    <PanelCard title={t('automatic.title')}>
      <div className={styles.switchRow}>
        <p className={styles.quiet} id="automatic-acceptance">{t(on ? 'automatic.on' : 'automatic.off')}</p>
        <Switch aria-describedby="automatic-acceptance" aria-label={t('automatic.title')} checked={on} disabled={write.isPending} onCheckedChange={change} />
      </div>
    </PanelCard>
  )
}

export function OverviewPane() {
  const t = useTranslations('tasks.project')
  const { project, openForm } = useProject()
  const query = useProjectOverview(project.id)
  const counts = useProjectCounts(project.id)
  const own = useIsOwner()
  if (query.isError) return <ReadFailure error={query.error} onRetry={() => void query.refetch()} />
  const data = query.data
  return (
    <div className={`${styles.page} ${styles.overview}`} data-sara-project-pane="overview">
      <div className={styles.columns}>
        <div className={styles.areaNeeds}>
          <PanelCard title={t('needs.title')}>
            <NeedsYou items={data?.needsYou} />
          </PanelCard>
          <div className={styles.areaWork}>
          <PanelCard aside={counts ? t('work.total', { inbox: counts.inbox, count: activeCount(counts) + counts.closed }) : undefined} title={t('work.title')}>
            {counts ? <StateDistribution counts={counts} /> : <RowsSkeleton rows={2} />}
          </PanelCard>
          </div>
        </div>
        <div className={styles.areaSide}>
          <div className={styles.areaRunning}>
          <RunningCard overview={data} />
          </div>
        </div>
      </div>
      <div className={styles.areaTopics}>
      <PanelCard
        aside={own ? <Button leadingIcon="action.create" onClick={() => openForm({ kind: 'topic' })} size="sm" variant="ghost">{t('addTopic')}</Button> : null}
        title={t('topics')}
      >
        {!data ? <RowsSkeleton rows={8} /> : data.topics.length === 0 ? <p className={styles.quiet}>{t('tree.empty')}</p> : <TopicTree topics={data.topics} withoutTopic={data.withoutTopic} />}
      </PanelCard>
      </div>
      {own && data ? <div className={styles.areaLast}><AutomaticAcceptance /></div> : null}
    </div>
  )
}
