'use client'

/** Views, filter and search of an order project. The phone opens the first two from its footer. */

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'

import { Button, Field, MultiselectList, Popover, PopoverContent, PopoverTrigger, SearchField, SegmentedControl, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Sheet, SheetContent, type IconName } from '@/design-system'
import { ORDER_CLOSED_STATES, ORDER_OPEN_STATES, WITHOUT, type OrderState } from '@/lib/api/work-orders'

import { useProjectOrders, useProjectTags, useProjectTopics, useTopic } from '../data/use-project'
import { setTasksPhoneSheet, useTasksPhoneSheet } from '../panes/toolbar/phone-sheet-store'
import { MilestoneSelect, TopicPicker } from './ProjectForms'
import { PINNED, PINNED_TAGS } from './pinned-tags'
import { useProject } from './ProjectContext'
import { orderFilters, type BoardGroup, type ProjectUrl, type ProjectView } from './project-url'
import styles from './project.module.css'

export const PROJECT_VIEWS: readonly { key: Exclude<ProjectView, 'topic'>; icon: IconName; label: 'overview' | 'inbox' | 'board' | 'list' }[] = [
  { key: 'overview', icon: 'navigation.overview', label: 'overview' },
  { key: 'inbox', icon: 'navigation.inbox', label: 'inbox' },
  { key: 'board', icon: 'navigation.views', label: 'board' },
  { key: 'table', icon: 'navigation.list', label: 'list' },
]
const FILTERABLE: readonly OrderState[] = [...ORDER_OPEN_STATES, 'accepted', ...ORDER_CLOSED_STATES]
const ANY = 'any'

/** What narrows the shown orders, as removable chips. Shared with the footer's filter count. */
export function useFilterChips() {
  const t = useTranslations('tasks.project')
  const { project, url, go } = useProject()
  const topics = useProjectTopics(project.id)
  const tagName = useProjectTags().data?.find((tag) => tag.id === url.tagId)?.name
  const loaded = useProjectOrders(project.id, orderFilters(url), url.view !== 'overview' && url.view !== 'topic')
  if (url.view === 'overview' || url.view === 'topic') return []
  const chips: { key: string; label: string; clear: Partial<ProjectUrl> }[] = []
  if (url.topicId) chips.push({ key: 'topic', label: url.topicId === WITHOUT ? t('inboxPage.noTopic') : (topics.data?.find((topic) => topic.id === url.topicId)?.name ?? t('topic')), clear: { topicId: null, direct: false } })
  if (url.milestoneId) chips.push({ key: 'milestone', label: loaded.items.find((order) => order.milestone?.id === url.milestoneId)?.milestone?.name ?? t('milestone'), clear: { milestoneId: null } })
  if (url.view !== 'inbox' && url.states.length > 0) {
    const closed = ORDER_CLOSED_STATES.every((state) => url.states.includes(state))
    const rest = closed ? url.states.filter((state) => !(ORDER_CLOSED_STATES as readonly string[]).includes(state)) : url.states
    chips.push({ key: 'state', label: [...rest.map((state) => t(`state.${state}`)), ...(closed ? [t('group.closed')] : [])].join(', '), clear: { states: [] } })
  }
  if (url.tagId) chips.push({ key: 'tag', label: tagName ?? t('filter.tag'), clear: { tagId: null } })
  if (url.search) chips.push({ key: 'search', label: `„${url.search}“`, clear: { search: null } })
  /* The inbox draws these two as quick filters of its own; the chip would say it twice. */
  const isQuick = (key: string) => url.view === 'inbox' && ((key === 'tag' && PINNED.some((tag) => PINNED_TAGS[tag] === tagName)) || (key === 'topic' && topics.data?.some((topic) => topic.id === url.topicId && topic.isMainPlace && topic.parentId === null)))
  return chips.map((chip) => ({ ...chip, quick: isQuick(chip.key), onRemove: () => go({ ...url, ...chip.clear }) }))
}

function FilterFields() {
  const t = useTranslations('tasks.project')
  const { url, go } = useProject()
  const topic = useTopic(url.topicId ?? '')
  const tags = new Map((useProjectTags().data ?? []).map((tag) => [tag.id, tag.name]))
  return (
    <div className={styles.form}>
      <Field label={t('filter.topic')}><TopicPicker label={t('filter.topic')} onChange={(topicId) => go({ ...url, topicId, milestoneId: null })} value={url.topicId === WITHOUT ? null : url.topicId} /></Field>
      {url.topicId && (topic.data?.milestones.length ?? 0) > 0 ? (
        <Field label={t('filter.milestone')}><MilestoneSelect onChange={(milestoneId) => go({ ...url, milestoneId })} topicId={url.topicId} value={url.milestoneId} /></Field>
      ) : null}
      {url.view === 'inbox' ? null : (
        <MultiselectList allLabel={t('filter.any')} density="compact" emptyMessage={t('noMatch')} label={t('filter.state')} onValueChange={(next) => go({ ...url, states: next as OrderState[] })}
          options={FILTERABLE.map((state) => ({ value: state, label: t(`state.${state}`) }))} searchLabel={t('search')} searchMinOptions={99} searchPlaceholder={t('search')} value={url.states.filter((state) => state !== 'inbox')} />
      )}
      {tags.size > 0 ? (
        <Field label={t('filter.tag')}>
          <Select onValueChange={(next) => go({ ...url, tagId: next === ANY ? null : next })} value={url.tagId ?? ANY}>
            <SelectTrigger fill><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={ANY}>{t('filter.any')}</SelectItem>
              {[...tags].map(([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
            </SelectContent>
          </Select>
        </Field>
      ) : null}
    </div>
  )
}

/** Kanban only: one band per main Thema, or none. The choice is in the address. */
function GroupSelect({ sheet = false }: { sheet?: boolean }) {
  const t = useTranslations('tasks.project')
  const { url, go } = useProject()
  return (
    <div className={styles.groupBox}>
      <Select onValueChange={(next) => go({ ...url, group: next as BoardGroup })} value={url.group}>
        <SelectTrigger aria-label={t('kanban.group')} fill={sheet} size={sheet ? 'md' : 'sm'}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="none">{t('kanban.groupNone')}</SelectItem>
          <SelectItem value="topic">{t('kanban.groupTopic')}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  )
}

function SearchBox() {
  const t = useTranslations('tasks.project')
  const { url, go } = useProject()
  const [value, setValue] = useState(url.search ?? '')
  useEffect(() => setValue(url.search ?? ''), [url.search])
  useEffect(() => {
    const next = value.trim() || null
    if (next === url.search) return
    const timer = window.setTimeout(() => go({ ...url, search: next }), 350)
    return () => window.clearTimeout(timer)
  }, [value])
  return <div className={styles.searchBox}><SearchField aria-label={t('search')} clearLabel={t('filter.reset')} onChange={setValue} placeholder={t('search')} value={value} /></div>
}

export function ProjectToolbar({ phone }: { phone: boolean }) {
  const t = useTranslations('tasks.project')
  const { url, go } = useProject()
  const sheet = useTasksPhoneSheet()
  const chips = useFilterChips().filter((chip) => !chip.quick)
  const orders = url.view === 'inbox' || url.view === 'board' || url.view === 'table'
  /* Switching between inbox, board and list keeps the Thema; the state belongs to one view only. */
  const show = (view: ProjectView) => go(view === 'overview' ? { view } : { ...url, view, states: [], taskId: null })
  useEffect(() => () => setTasksPhoneSheet(null), [])
  return (
    <>
      {phone && !orders ? null : (
        <div className={styles.toolbar} role="toolbar" aria-label={t('views')}>
          {phone ? null : (
            <SegmentedControl label={t('views')} onValueChange={(next) => show(next as ProjectView)} options={PROJECT_VIEWS.map((view) => ({ value: view.key, label: t(view.label), icon: view.icon }))} semantics="group" size="sm" value={url.view} />
          )}
          {orders ? <SearchBox /> : null}
          {chips.length > 0 ? (
            <ul aria-label={t('filter.title')} className={styles.chips}>
              {chips.map((chip) => (
                <li className={styles.chip} key={chip.key}>
                  <span>{chip.label}</span>
                  <Button aria-label={`${t('remove')}: ${chip.label}`} icon="action.close" iconOnly onClick={chip.onRemove} shape="pill" size="3xs" variant="ghost" />
                </li>
              ))}
            </ul>
          ) : null}
          {url.view === 'board' && !phone ? <GroupSelect /> : null}
          {orders && !phone ? (
            <Popover>
              <PopoverTrigger asChild><Button appearance="toolbar" leadingIcon="action.filterList" variant="neutral">{t('filter.title')}</Button></PopoverTrigger>
              <PopoverContent align="end" aria-label={t('filter.title')} collisionPadding={16} width="xl"><FilterFields /></PopoverContent>
            </Popover>
          ) : null}
        </div>
      )}
      <Sheet onOpenChange={(open) => (open ? undefined : setTasksPhoneSheet(null))} open={sheet === 'view'}>
        <SheetContent closeLabel={t('close')} side="bottom" size="sm" mobileFit="content" title={t('viewSheet')}>
          <div className={styles.sheetList}>
            {PROJECT_VIEWS.map((view) => (
              <Button align="start" aria-pressed={url.view === view.key} key={view.key} leadingIcon={view.icon} onClick={() => { setTasksPhoneSheet(null); show(view.key) }} size="lg" trailingIcon={url.view === view.key ? 'action.approve' : undefined} variant="ghost">{t(view.label)}</Button>
            ))}
          </div>
          {url.view === 'board' ? <div className={styles.sheetGroup}><GroupSelect sheet /></div> : null}
        </SheetContent>
      </Sheet>
      <Sheet onOpenChange={(open) => (open ? undefined : setTasksPhoneSheet(null))} open={sheet === 'filter'}>
        <SheetContent closeLabel={t('close')} side="bottom" title={t('filter.title')}>
          <FilterFields />
          <div className={styles.formFooter}>
            <Button onClick={() => go({ view: url.view })} variant="neutral">{t('filter.reset')}</Button>
            <Button onClick={() => { setTasksPhoneSheet(null); if (!orders) go({ ...url, view: 'table' }) }}>{t('filter.apply')}</Button>
          </div>
        </SheetContent>
      </Sheet>
    </>
  )
}
