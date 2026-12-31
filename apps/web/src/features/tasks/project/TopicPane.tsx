'use client'

/** One Thema: goal, who is responsible, Stand, milestones with their value, sub-Themen, orders, places. */

import { useState } from 'react'
import { useTranslations } from 'next-intl'

import {
  Accordion, AccordionContent, AccordionItem, AccordionTrigger, Badge, Button, Combobox, Dialog, DialogContent, DialogFooter, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, PanelCard, SaraIcon, StateNotice, ToastAction,
} from '@/design-system'
import { MarkdownBody } from '@/features/chat/panes/conversation/MarkdownBody'
import { toast } from '@/lib/toast'
import { ORDER_CLOSED_STATES, workApi, type TopicDetail, type WorkMilestone } from '@/lib/api/work-orders'

import { toTaskAppError } from '../data/api-errors'
import { useProjectTopics, useProjectWrite, useTopic, useTopicStands } from '../data/use-project'
import { ACTIVE_STATES, activeCount } from './order-states'
import { OrderRowLine, ReadFailure, RowsSkeleton, StateDistribution } from './parts'
import { useIsOwner, useProject, useWorkDates } from './ProjectContext'
import { releaseRuleValue } from './release-rule'
import { ProjectLink } from './ProjectLink'
import { RulePicker, RulesCard } from './TopicRules'
import { TopicTree } from './TopicTree'
import { descendantsOf, topicOptions } from './topic-options'
import styles from './project.module.css'

function StandCard({ detail }: { detail: TopicDetail }) {
  const t = useTranslations('tasks.project')
  const own = useIsOwner()
  const { openForm } = useProject()
  const { date } = useWorkDates()
  const [history, setHistory] = useState('')
  const earlier = useTopicStands(detail.topic.id, history !== '')
  const stand = detail.stand
  return (
    <PanelCard
      aside={own ? (
        <Button leadingIcon="action.edit" onClick={() => openForm({ kind: 'stand', topicId: detail.topic.id, body: stand?.body ?? '', version: stand?.version ?? 0 })} size="sm" variant="ghost">
          {t('stand.write')}
        </Button>
      ) : null}
      title={t('stand.title')}
    >
      {stand ? (
        <>
          <MarkdownBody content={stand.body} density="compact" images="alt" />
          <p className={styles.quiet}>{t('stand.byline', { name: stand.by?.name ?? t('nobody'), date: date(stand.at), version: stand.version })}</p>
          {stand.version > 1 ? (
            <Accordion collapsible onValueChange={setHistory} type="single" value={history} variant="plain">
              <AccordionItem value="earlier">
                <AccordionTrigger>{t('stand.earlier')}</AccordionTrigger>
                <AccordionContent>
                  {earlier.isError ? <ReadFailure error={earlier.error} onRetry={() => void earlier.refetch()} /> : !earlier.data ? <RowsSkeleton rows={2} /> : (
                    <ul className={styles.rows}>
                      {earlier.data.filter((entry) => entry.version !== stand.version).map((entry) => (
                        <li className={styles.history} key={entry.version}>
                          <MarkdownBody content={entry.body} density="compact" images="alt" />
                          <p className={styles.quiet}>{t('stand.byline', { name: entry.by?.name ?? t('nobody'), date: date(entry.at), version: entry.version })}</p>
                        </li>
                      ))}
                    </ul>
                  )}
                </AccordionContent>
              </AccordionItem>
            </Accordion>
          ) : null}
        </>
      ) : (
        <p className={styles.quiet}>{t('stand.empty')}</p>
      )}
    </PanelCard>
  )
}

/** A release is one tap; the line that says it was done carries the way back, so there is no second question first. */
function useReleaseWithUndo(write: ReturnType<typeof useProjectWrite>, doneText: string) {
  const t = useTranslations('tasks.project')
  return (run: (released: boolean) => Promise<unknown>) =>
    write.mutate(async () => {
      await run(true)
      toast.success({
        title: doneText,
        action: <ToastAction altText={t('undo')} onClick={() => write.mutate(() => run(false))}>{t('undo')}</ToastAction>,
      })
    })
}

function MilestoneRow({ milestone, topicId }: { milestone: WorkMilestone; topicId: string }) {
  const t = useTranslations('tasks.project')
  const { href, openForm } = useProject()
  const { date } = useWorkDates()
  const write = useProjectWrite()
  const release = useReleaseWithUndo(write, t('ms.releasedDone'))
  const own = useIsOwner()
  const { inbox } = milestone.counts
  const orders = activeCount(milestone.counts) + milestone.counts.closed
  const done = milestone.status === 'done'
  return (
    <li className={styles.milestone}>
      <div className={styles.milestoneHead}>
        <h3 className={styles.itemTitle}>{milestone.title}</h3>
        <span className={styles.badges}>
          <Badge icon={done ? 'status.completed' : undefined} size="xs" tone={done ? 'success' : milestone.status === 'blocked' ? 'warning' : 'neutral'}>{t(`ms.status.${milestone.status}`)}</Badge>
          {done ? null : <Badge icon={milestone.released ? 'action.approve' : 'action.lock'} size="xs" tone={milestone.released ? 'success' : 'neutral'}>{t(milestone.released ? 'topicPage.released' : 'topicPage.notReleased')}</Badge>}
        </span>
      </div>
      {milestone.description ? <p className={styles.bodyText}>{milestone.description}</p> : null}
      <dl className={styles.measure}>
        <div>
          <dt>{t('ms.current')}</dt>
          <dd>{milestone.current ?? <span className={styles.quiet}>{t('ms.noCurrent')}</span>}</dd>
          {milestone.current && milestone.currentAt ? <dd className={styles.quiet}>{t('ms.measured', { date: date(milestone.currentAt) })}</dd> : null}
        </div>
        <div>
          <dt>{t('ms.target')}</dt>
          <dd>{milestone.target ?? <span className={styles.quiet}>{t('ms.noTarget')}</span>}</dd>
          {milestone.dueDate ? <dd className={styles.quiet}>{t('ms.due', { date: date(milestone.dueDate) })}</dd> : null}
        </div>
      </dl>
      <div className={styles.actionRow}>
        {orders > 0 ? <ProjectLink className={styles.inlineLink} href={href({ view: 'table', milestoneId: milestone.id, states: [...ACTIVE_STATES, ...ORDER_CLOSED_STATES] })}>{t('ms.orders', { count: orders })}</ProjectLink> : null}
        {inbox > 0 ? <ProjectLink className={styles.inlineLink} href={href({ view: 'inbox', milestoneId: milestone.id })}>{t('ms.inbox', { count: inbox })}</ProjectLink> : null}
        {orders + inbox === 0 ? <span className={styles.quiet}>{t('ms.noOrders')}</span> : null}
        <span className={styles.push} />
        {done || !own ? null : milestone.released ? (
          <Button disabled={write.isPending} onClick={() => write.mutate(() => workApi.finishMilestone(milestone.id))} size="sm" variant="secondary">{t('ms.finish')}</Button>
        ) : (
          <Button disabled={write.isPending} onClick={() => release((released) => workApi.releaseMilestone(milestone.id, released))} size="sm" variant="secondary">{t('topicPage.release')}</Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button aria-label={`${t('more')}: ${milestone.title}`} icon="action.more" iconOnly size="sm" variant="ghost" /></DropdownMenuTrigger>
          <DropdownMenuContent align="end" density="compact">
            {own ? <DropdownMenuItem icon="action.edit" onSelect={() => openForm({ kind: 'milestone', topicId, milestone })}>{t('edit')}</DropdownMenuItem> : null}
            <DropdownMenuItem icon="action.create" onSelect={() => openForm({ kind: 'order', topicId, milestoneId: milestone.id })}>{t('addOrder')}</DropdownMenuItem>
            {own && milestone.released && !done ? <DropdownMenuItem icon="action.lock" onSelect={() => write.mutate(() => workApi.releaseMilestone(milestone.id, false))}>{t('topicPage.unrelease')}</DropdownMenuItem> : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </li>
  )
}

function PlacesCard({ detail }: { detail: TopicDetail }) {
  const t = useTranslations('tasks.project')
  const { project, href } = useProject()
  const topics = useProjectTopics(project.id)
  const write = useProjectWrite()
  const [adding, setAdding] = useState(false)
  const own = useIsOwner()
  const blocked = new Set([...descendantsOf(topics.data ?? [], detail.topic.id), ...detail.places.map((place) => place.parent.id)])
  return (
    <PanelCard aside={own ? <Button leadingIcon="action.create" onClick={() => setAdding(true)} size="sm" variant="ghost">{t('topicPage.addPlace')}</Button> : null} title={t('topicPage.places')}>
      {detail.places.length === 0 ? <p className={styles.quiet}>{t('topicPage.topLevel')}</p> : (
        <ul className={styles.rows}>
          {detail.places.map((place) => (
            <li className={styles.placeRow} key={place.parent.id}>
              <ProjectLink className={styles.inlineLink} href={href({ view: 'topic', topicId: place.parent.id })}>{place.path.join(' › ')}</ProjectLink>
              {place.isMain ? <Badge icon="action.favourite" size="xs">{t('topicPage.mainPlace')}</Badge> : null}
              <span className={styles.push} />
              {own ? <DropdownMenu>
                <DropdownMenuTrigger asChild><Button aria-label={`${t('more')}: ${place.parent.name}`} icon="action.more" iconOnly size="sm" variant="ghost" /></DropdownMenuTrigger>
                <DropdownMenuContent align="end" density="compact">
                  {place.isMain ? null : <DropdownMenuItem icon="action.favourite" onSelect={() => write.mutate(() => workApi.makeMainPlace(detail.topic.id, place.parent.id))}>{t('topicPage.makeMain')}</DropdownMenuItem>}
                  <DropdownMenuItem icon="action.close" onSelect={() => write.mutate(() => workApi.removePlace(detail.topic.id, place.parent.id))}>{t('topicPage.removePlace')}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu> : null}
            </li>
          ))}
        </ul>
      )}
      {adding ? (
        <Combobox
          emptyMessage={t('noMatch')}
          label={t('topicPage.addPlaceLabel')}
          onValueChange={(parentId) => {
            setAdding(false)
            if (parentId) write.mutate(() => workApi.addPlace(detail.topic.id, parentId, false))
          }}
          options={topicOptions(topics.data ?? []).filter((option) => !blocked.has(option.value))}
          placeholder={t('topicPage.addPlaceLabel')}
          searchLabel={t('search')}
          searchPlaceholder={t('search')}
          value={null}
        />
      ) : null}
    </PanelCard>
  )
}

/** Where the Thema stands, every level a link. Read from the tree, so it is there at once. */
export function TopicPath({ topicId }: { topicId: string }) {
  const t = useTranslations('tasks.project')
  const { project, href } = useProject()
  const topics = useProjectTopics(project.id).data ?? []
  const byId = new Map(topics.filter((node) => node.isMainPlace).map((node) => [node.id, node]))
  const parents: { id: string; name: string }[] = []
  for (let id = byId.get(topicId)?.parentId ?? null; id && parents.length < 50; id = byId.get(id)?.parentId ?? null) {
    const node = byId.get(id)
    if (node) parents.unshift(node)
  }
  return (
    <nav aria-label={t('topicPage.places')} className={styles.path}>
      <span className={styles.pathPart}><ProjectLink href={href({ view: 'overview' })}>{t('topics')}</ProjectLink></span>
      {parents.map((parent) => (
        <span className={styles.pathPart} key={parent.id}>
          <SaraIcon decorative name="navigation.chevronRight" size="xs" />
          <ProjectLink href={href({ view: 'topic', topicId: parent.id })}>{parent.name}</ProjectLink>
        </span>
      ))}
    </nav>
  )
}

export function TopicPane({ topicId }: { topicId: string }) {
  const t = useTranslations('tasks.project')
  const { project, href, openForm } = useProject()
  const query = useTopic(topicId)
  const topics = useProjectTopics(project.id)
  const own = useIsOwner()
  const write = useProjectWrite()
  const [refused, setRefused] = useState(false)
  const [linking, setLinking] = useState(false)
  const release = useReleaseWithUndo(write, t('topicPage.releasedDone'))
  if (query.isError) {
    if (toTaskAppError(query.error).code !== 'WORK_TOPIC_NOT_FOUND') return <ReadFailure error={query.error} onRetry={() => void query.refetch()} />
    return <div className={styles.notice}><StateNotice kind="empty" message={t('topicPage.notFound')} /><ProjectLink className={styles.inlineLink} href={href({ view: 'overview' })}>{t('topicPage.backToOverview')}</ProjectLink></div>
  }
  const detail = query.data
  if (!detail) return <div className={styles.page}><RowsSkeleton rows={10} /></div>
  const { topic } = detail
  const patch = (change: { state?: 'ok' | 'broken'; archived?: boolean }) => write.mutate(() => workApi.updateTopic(topic.id, { rowVersion: topic.rowVersion, ...change }))
  /* Core refuses to archive a Thema with open orders; the answer here names them and leads to them instead of saying it in general. */
  const archive = () =>
    write.mutate(async () => {
      try {
        await workApi.updateTopic(topic.id, { rowVersion: topic.rowVersion, archived: true })
      } catch (error) {
        if (toTaskAppError(error).code !== 'WORK_TOPIC_HAS_OPEN_ORDERS') throw error
        setRefused(true)
      }
    })
  /* An accepted order has its result, so it does not hold the archive back. */
  const openOrders = detail.orders.filter((order) => order.state !== 'accepted' && !(ORDER_CLOSED_STATES as readonly string[]).includes(order.state))
  const addMilestone = () => openForm({ kind: 'milestone', topicId: topic.id })
  const addOrder = () => openForm({ kind: 'order', topicId: topic.id })
  /* What is there comes first; what is missing is one card of short lines, not one empty box each. */
  const empty = [
    topic.goal ? null : { text: t('topicPage.noGoal'), action: t('edit'), icon: 'action.edit' as const, onClick: () => openForm({ kind: 'topic', topicId: topic.id }) },
    detail.stand ? null : { text: t('stand.empty'), action: t('stand.write'), icon: 'action.edit' as const, onClick: () => openForm({ kind: 'stand', topicId: topic.id, body: '', version: 0 }) },
    detail.rules.items.length + detail.rules.missing > 0 ? null : { text: t('rules.none'), action: t('rules.link'), icon: 'action.create' as const, onClick: () => setLinking(true) },
    detail.milestones.length > 0 ? null : { text: t('topicPage.noMilestones'), action: t('add'), icon: 'action.create' as const, onClick: addMilestone },
    detail.orders.length > 0 ? null : { text: t('topicPage.noOrders'), action: t('add'), icon: 'action.create' as const, onClick: addOrder },
    detail.children.length > 0 ? null : { text: t('topicPage.noSubtopics'), action: t('addSubtopic'), icon: 'action.create' as const, onClick: () => openForm({ kind: 'topic', parentId: topic.id }) },
  ].filter((entry) => entry !== null)
    .map((entry) => ({ ...entry, may: own || entry.onClick === addOrder }))
  const work = <PanelCard title={t('work.title')}><StateDistribution counts={topic.totals} topicId={topic.id} /></PanelCard>
  const subtopics = detail.children.length > 0 ? (
    <PanelCard aside={own ? <Button leadingIcon="action.create" onClick={() => openForm({ kind: 'topic', parentId: topic.id })} size="sm" variant="ghost">{t('add')}</Button> : null} title={t('topicPage.subtopics')}>
      <div className={styles.narrowTree}>
        <TopicTree rootId={topic.id} topics={[...detail.children.map((child) => ({ ...child, parentId: topic.id })), ...(topics.data ?? []).filter((node) => node.parentId !== topic.id)]} />
      </div>
    </PanelCard>
  ) : null
  /* Nothing written yet and nothing below: where the work stands is all there is to say. */
  const bare = !subtopics && !detail.stand && detail.milestones.length === 0 && detail.orders.length === 0
  return (
    <div className={styles.page} data-sara-project-pane="topic">
      <Dialog onOpenChange={setRefused} open={refused}>
        <DialogContent closeLabel={t('close')} description={t('topicPage.archiveRefusedHint')} title={t('topicPage.archiveRefused', { count: openOrders.length })}>
          <ul className={styles.rows}>
            {openOrders.map((order) => (
              <li className={styles.orderRow} key={order.id}>
                <ProjectLink className={styles.orderLink} href={href({ view: 'topic', topicId: topic.id, taskId: order.id })} onClick={() => setRefused(false)}>
                  <span className={styles.orderHead}><span className={styles.number}>{order.number}</span></span>
                  <span className={styles.orderTitle}>{order.title}</span>
                </ProjectLink>
              </li>
            ))}
          </ul>
          <DialogFooter><Button onClick={() => setRefused(false)} variant="neutral">{t('close')}</Button></DialogFooter>
        </DialogContent>
      </Dialog>
      {linking ? <RulePicker detail={detail} onClose={() => setLinking(false)} /> : null}
      <header className={styles.topicHead}>
        <span className={styles.badges}>
          {topic.label ? <Badge icon={false} size="sm">{topic.label}</Badge> : null}
          {topic.state === 'broken' ? <Badge size="sm" tone="danger">{t('tree.broken')}</Badge> : null}
          {topic.archived ? <Badge icon="action.archive" size="sm">{t('tree.archived')}</Badge> : null}
          <Badge icon={topic.released ? 'action.approve' : 'action.lock'} size="sm" tone={topic.released ? 'success' : 'neutral'}>{t(topic.released ? 'topicPage.released' : 'topicPage.notReleased')}</Badge>
          {topic.tags.map((tag) => <Badge icon={false} key={tag.id} size="sm">{tag.name}</Badge>)}
        </span>
        {topic.goal ? <p className={styles.goal}>{topic.goal}</p> : null}
        {topic.description && topic.description !== topic.goal ? <p className={styles.bodyText}>{topic.description}</p> : null}
        <dl className={styles.facts}>
          <div><dt>{t('topicPage.responsible')}</dt><dd>{topic.responsible?.name ?? t('nobody')}</dd></div>
          <div><dt>{t('topicPage.acceptor')}</dt><dd>{topic.acceptorRule.topic ? t('releaseRule.from', { answer: topic.acceptor?.name ?? project.owner.name, topic: topic.acceptorRule.topic.name }) : topic.acceptor?.name ?? project.owner.name}</dd></div>
          <div><dt>{own ? t('releaseRule.label') : t('releaseRule.labelOf', { name: project.owner.name })}</dt><dd>{releaseRuleValue(t, topic.releaseRule)}</dd></div>
        </dl>
        {own ? <div className={styles.actionRow}>
          <Button leadingIcon="action.edit" onClick={() => openForm({ kind: 'topic', topicId: topic.id })} size="sm" variant="secondary">{t('edit')}</Button>
          {topic.released ? null : (
            <Button disabled={write.isPending} onClick={() => release((released) => workApi.releaseTopic(topic.id, released))} size="sm" title={t('topicPage.releaseHint')} variant="secondary">{t('topicPage.release')}</Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button aria-label={t('more')} icon="action.more" iconOnly size="sm" variant="ghost" /></DropdownMenuTrigger>
            <DropdownMenuContent align="end" density="compact">
              <DropdownMenuItem icon="action.create" onSelect={() => openForm({ kind: 'topic', parentId: topic.id })}>{t('addSubtopic')}</DropdownMenuItem>
              {topic.released ? <DropdownMenuItem icon="action.lock" onSelect={() => write.mutate(() => workApi.releaseTopic(topic.id, false))}>{t('topicPage.unrelease')}</DropdownMenuItem> : null}
              <DropdownMenuItem icon={topic.state === 'broken' ? 'action.approve' : 'status.danger'} onSelect={() => patch({ state: topic.state === 'broken' ? 'ok' : 'broken' })}>{t(topic.state === 'broken' ? 'topicPage.markOk' : 'topicPage.markBroken')}</DropdownMenuItem>
              <DropdownMenuItem icon="action.archive" onSelect={() => (topic.archived ? patch({ archived: false }) : archive())}>{t(topic.archived ? 'topicPage.unarchive' : 'topicPage.archive')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div> : null}
      </header>
      <div className={styles.columns}>
        <div className={styles.areaMain}>
          {subtopics}
          {detail.stand ? <StandCard detail={detail} /> : null}
          {detail.milestones.length > 0 ? (
            <PanelCard aside={own ? <Button leadingIcon="action.create" onClick={addMilestone} size="sm" variant="ghost">{t('add')}</Button> : null} title={t('milestones')}>
              <ul className={styles.rows}>{detail.milestones.map((milestone) => <MilestoneRow key={milestone.id} milestone={milestone} topicId={topic.id} />)}</ul>
            </PanelCard>
          ) : null}
          {detail.orders.length > 0 ? (
            <PanelCard aside={<Button leadingIcon="action.create" onClick={addOrder} size="sm" variant="ghost">{t('add')}</Button>} title={t('orders')}>
              <ul className={styles.rows}>{detail.orders.map((order) => <OrderRowLine key={order.id} order={order} showTopic={false} />)}</ul>
            </PanelCard>
          ) : null}
          {bare ? work : null}
        </div>
        <div className={styles.areaSide}>
          {bare ? null : work}
          {detail.rules.items.length + detail.rules.missing > 0 ? <RulesCard detail={detail} onAdd={() => setLinking(true)} /> : null}
          {empty.length > 0 ? (
            <PanelCard title={t('topicPage.stillEmpty')}>
              <ul className={styles.rows}>
                {empty.map((entry) => (
                  <li className={styles.placeRow} key={entry.text}>
                    <span className={styles.quiet}>{entry.text}</span>
                    <span className={styles.push} />
                    {entry.may ? <span className={styles.fixed}><Button leadingIcon={entry.icon} onClick={entry.onClick} size="sm" variant="ghost">{entry.action}</Button></span> : null}
                  </li>
                ))}
              </ul>
            </PanelCard>
          ) : null}
          <PlacesCard detail={detail} />
          {detail.links.length > 0 ? (
            <PanelCard title={t('topicPage.links')}>
              <ul className={styles.rows}>{detail.links.map((link) => <li className={styles.bodyText} key={link.id}>{link.object.title ?? link.object.type}</li>)}</ul>
            </PanelCard>
          ) : null}
          <PanelCard title={t('topicPage.knowledgeTitle')}><p className={styles.quiet}>{t('topicPage.knowledge', { count: detail.knowledge.count })}</p></PanelCard>
        </div>
      </div>
    </div>
  )
}
