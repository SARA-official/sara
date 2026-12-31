'use client'

/**
 * The Themen as a tree. A Thema stands at its main place with everything below it; at a further
 * place it is a pointer without children. Numbers include everything below and lead to those orders.
 */

import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'

import { Badge, Button } from '@/design-system'
import { WITHOUT, type OrderCounts, type TopicNode } from '@/lib/api/work-orders'

import { ACTIVE_STATES, ORDER_GROUPS, activeCount } from './order-states'
import { useTakenOver } from './first-paint'
import { useGroupLabel, useProject } from './ProjectContext'
import { ProjectLink } from './ProjectLink'
import styles from './project.module.css'

/** Which branches are open survives leaving the page and coming back, for this browser tab. */
function useOpenTopics(key: string) {
  const [changed, setOpen] = useState<ReadonlySet<string> | null>(null)
  /* The server does not know this tab; what it drew is opened right after the browser has taken over. */
  const own = useTakenOver()
  const kept = useMemo<ReadonlySet<string>>(() => {
    if (!own) return new Set()
    try {
      return new Set(JSON.parse(window.sessionStorage.getItem(key) ?? '[]') as string[])
    } catch {
      return new Set()
    }
  }, [key, own])
  const open = changed ?? kept
  const change = (next: ReadonlySet<string>) => {
    setOpen(next)
    try {
      window.sessionStorage.setItem(key, JSON.stringify([...next]))
    } catch {
      /* A full or blocked storage only costs the memory of open branches. */
    }
  }
  return [open, change] as const
}

export function TopicTree({ topics, rootId = null, withoutTopic }: { topics: readonly TopicNode[]; rootId?: string | null; withoutTopic?: OrderCounts }) {
  const t = useTranslations('tasks.project')
  const groupLabel = useGroupLabel()
  const { project, href } = useProject()
  const [open, setOpen] = useOpenTopics(`sara-topics:${project.id}`)
  const childrenOf = useMemo(() => {
    const map = new Map<string | null, TopicNode[]>()
    for (const topic of topics) map.set(topic.parentId, [...(map.get(topic.parentId) ?? []), topic])
    return map
  }, [topics])
  const roots = childrenOf.get(rootId) ?? []
  const branches: string[] = []
  const collect = (level: readonly TopicNode[]) => {
    for (const topic of level) {
      const kids = topic.isMainPlace && !branches.includes(topic.id) ? childrenOf.get(topic.id) : undefined
      if (!kids) continue
      branches.push(topic.id)
      collect(kids)
    }
  }
  collect(roots)
  const allOpen = branches.every((id) => open.has(id))

  const numbers = (topic: Pick<TopicNode, 'id' | 'name'>, totals: OrderCounts) => (
    <>
      {number(topic, totals.inbox, t('state.inbox'), href({ view: 'inbox', topicId: topic.id }), 'inbox')}
      {number(topic, activeCount(totals), t('state.active'), href({ view: 'table', topicId: topic.id, states: ACTIVE_STATES }), 'active')}
      {ORDER_GROUPS.slice(1).map((group) => (
        <span className={styles.wideCell} key={group.key}>
          {number(topic, totals[group.count], groupLabel(group.key), href({ view: 'table', topicId: topic.id, states: group.states }), group.key)}
        </span>
      ))}
    </>
  )
  const number = (topic: Pick<TopicNode, 'id' | 'name'>, count: number, label: string, target: string, column: string) =>
    count > 0 ? (
      <ProjectLink aria-label={t('countLink', { state: label, count, topic: topic.name })} className={styles.count} data-column={column} href={target}>
        {count}
      </ProjectLink>
    ) : (
      <span className={styles.count} data-column={column} data-zero="">{count}</span>
    )

  const renderRow = (topic: TopicNode, depth: number) => {
    const kids = topic.isMainPlace ? (childrenOf.get(topic.id) ?? []) : []
    const expanded = open.has(topic.id)
    return (
      <li key={`${topic.parentId}:${topic.id}`}>
        <div className={styles.treeRow} data-depth={Math.min(depth, 5)}>
          <span className={styles.treeToggle}>
            {kids.length > 0 ? (
              <Button
                aria-expanded={expanded}
                aria-label={t(expanded ? 'tree.collapse' : 'tree.expand', { name: topic.name })}
                icon={expanded ? 'action.expand' : 'action.collapse'}
                iconOnly
                onClick={() => {
                  const next = new Set(open)
                  if (!next.delete(topic.id)) next.add(topic.id)
                  setOpen(next)
                }}
                size="sm"
                variant="ghost"
              />
            ) : null}
          </span>
          <ProjectLink className={styles.treeName} href={href({ view: 'topic', topicId: topic.id })}>
            <span>{topic.name}</span>
            {topic.state === 'broken' || topic.archived || !topic.isMainPlace ? (
              <span className={styles.treeMarks}>
                {topic.state === 'broken' ? <Badge size="xs" tone="danger">{t('tree.broken')}</Badge> : null}
                {topic.archived ? <Badge icon="action.archive" size="xs">{t('tree.archived')}</Badge> : null}
                {topic.isMainPlace ? null : <Badge icon="field.relation" size="xs">{t('tree.further')}</Badge>}
              </span>
            ) : null}
          </ProjectLink>
          {numbers(topic, topic.totals)}
        </div>
        {expanded && kids.length > 0 ? <ul className={styles.treeList}>{kids.map((kid) => renderRow(kid, depth + 1))}</ul> : null}
      </li>
    )
  }

  return (
    <div className={styles.tree}>
      <div className={styles.treeHead}>
        <span className={styles.treeTools}>
          {branches.length > 0 ? (
            <Button appearance="link" onClick={() => setOpen(allOpen ? new Set([...open].filter((id) => !branches.includes(id))) : new Set([...open, ...branches]))} size="sm" variant="ghost">
              {t(allOpen ? 'tree.collapseAll' : 'tree.expandAll')}
            </Button>
          ) : null}
        </span>
        <span className={styles.headCell}>{groupLabel('inbox')}</span>
        <span className={styles.headCell} data-column="active">{t('state.active')}</span>
        {ORDER_GROUPS.slice(1).map((group) => (
          <span className={`${styles.wideCell} ${styles.headCell}`} key={group.key}>{groupLabel(group.key)}</span>
        ))}
      </div>
      <ul className={styles.treeList}>
        {roots.map((topic) => renderRow(topic, 1))}
        {withoutTopic && Object.values(withoutTopic).some((count) => count > 0) ? (
          <li>
            <div className={styles.treeRow} data-depth={1}>
              <span className={styles.treeToggle} />
              <ProjectLink className={styles.treeName} href={href({ view: 'table', topicId: WITHOUT })}>{t('inboxPage.noTopic')}</ProjectLink>
              {numbers({ id: WITHOUT, name: t('inboxPage.noTopic') }, withoutTopic)}
            </div>
          </li>
        ) : null}
      </ul>
    </div>
  )
}
