'use client'

/** Small shared pieces of the project surfaces: state mark, count links, order rows, states. */

import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import { Avatar, Badge, SaraIcon, Skeleton, StackedBar, StackedBarSwatch, StateNotice } from '@/design-system'
import type { OrderCounts, OrderRow, OrderState } from '@/lib/api/work-orders'

import { FALLBACK_ERROR_MESSAGE_KEY, isForbiddenError, toTaskAppError } from '../data/api-errors'
import { useWorkErrorText } from '../data/use-project'
import { ORDER_GROUPS, OUTCOME_LOOK, toneOf } from './order-states'
import { useGroupLabel, useIsOwner, useProject } from './ProjectContext'
import { ProjectLink } from './ProjectLink'
import styles from './project.module.css'

export function OrderStateMark({ state }: { state: OrderState }) {
  const t = useTranslations('tasks.project')
  const look = OUTCOME_LOOK[state]
  if (look) return <Badge icon={look.icon} size="xs" tone={look.tone}>{t(`state.${state}`)}</Badge>
  return (
    <span className={styles.stateMark}>
      <StackedBarSwatch tone={toneOf(state)} />
      {t(`state.${state}`)}
    </span>
  )
}

/** What the state alone does not say: which run, who checks, who accepted, who released. null: nothing more. */
export function useStateLine(): (order: Pick<OrderRow, 'state' | 'run' | 'checkedBy' | 'acceptedBy' | 'releasedBy' | 'ownerRelease' | 'withdrawn'>) => string | null {
  const t = useTranslations('tasks.project')
  const { project } = useProject()
  const own = useIsOwner()
  return (order) => {
    const by = (key: 'checkedBy' | 'acceptedBy' | 'releasedBy') => ({ name: order[key]?.name ?? t('nobody') })
    if (order.state === 'in_progress') return order.run > 1 ? t('line.rework', { run: order.run }) : null
    if (order.state === 'in_review') return order.run > 1 ? t('line.run', { run: order.run }) : null
    if (order.state === 'in_acceptance') return order.run > 1 ? `${t('line.checkedBy', by('checkedBy'))}, ${t('line.run', { run: order.run })}` : t('line.checkedBy', by('checkedBy'))
    if (order.state === 'accepted') return t('line.acceptedBy', by('acceptedBy'))
    if (order.withdrawn) return t('line.withdrawn')
    if (order.state !== 'finished') return null
    if (order.ownerRelease === 'not_needed') return t(own ? 'line.withoutRelease' : 'line.withoutReleaseOf', { ...by('acceptedBy'), owner: project.owner.name })
    return order.releasedBy ? t('line.releasedBy', by('releasedBy')) : null
  }
}

/** Who has to answer, and what: "Wartet auf Fabian: Blau oder grün?" */
export function useWaitingLine(): (order: Pick<OrderRow, 'waitingOn' | 'waitingFor'>) => string | null {
  const t = useTranslations('tasks.project')
  return ({ waitingOn, waitingFor }) =>
    waitingFor && waitingOn && waitingOn !== waitingFor.name ? t('line.waitsFor', { name: waitingFor.name, what: waitingOn })
      : waitingOn || waitingFor ? t('list_.waitingOn', { name: waitingOn ?? waitingFor?.name ?? '' }) : null
}

/** A failed or refused read of one pane. A denial never looks like emptiness and offers no retry. */
export function ReadFailure({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const t = useTranslations('tasks')
  const text = useWorkErrorText()
  const appError = toTaskAppError(error)
  const forbidden = isForbiddenError(appError)
  return (
    <div className={styles.notice}>
      <StateNotice
        action={forbidden ? null : { label: t('actions.retry'), onAction: onRetry }}
        kind={forbidden ? 'forbidden' : 'error'}
        message={forbidden ? t('project.noAccess') : appError.messageKey === FALLBACK_ERROR_MESSAGE_KEY ? t('project.loadFailed') : text(error)}
        supportLabel={t('states.supportDetail')}
        traceId={appError.traceId ?? null}
        warnPrefix="tasks"
      />
    </div>
  )
}

export function RowsSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div aria-busy="true" className={styles.skeletonRows}>
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton key={index} />
      ))}
    </div>
  )
}

/** The bar with its legend. Every number of the legend leads to exactly the orders it counts. */
export function StateDistribution({ counts, topicId = null, direct = false }: { counts: OrderCounts; topicId?: string | null; direct?: boolean }) {
  const t = useTranslations('tasks.project')
  const groupLabel = useGroupLabel()
  const { href } = useProject()
  return (
    <div className={styles.distribution}>
      <StackedBar label={t('work.bar')} segments={ORDER_GROUPS.map((group) => ({ key: group.key, label: groupLabel(group.key), tone: group.tone, count: counts[group.count] }))} />
      <ul className={styles.legend}>
        {ORDER_GROUPS.map((group) => {
          const count = counts[group.count]
          const content = (
            <>
              <StackedBarSwatch tone={group.tone} />
              <span className={styles.legendLabel}>{groupLabel(group.key)}</span>
              <span className={styles.number}>{count}</span>
            </>
          )
          return (
            <li key={group.key}>
              {count > 0 ? (
                <ProjectLink className={styles.legendItem} href={href({ view: group.key === 'inbox' ? 'inbox' : 'table', topicId, direct, states: group.key === 'inbox' ? [] : group.states })}>
                  {content}
                </ProjectLink>
              ) : (
                <span className={styles.legendItem} data-zero="">{content}</span>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/** One order as a row: number, whole title, what it waits for, checks, who. Never cuts the title. */
export function OrderRowLine({ order, showTopic = true, showState = true, active = false, leading = null }: { order: OrderRow; showTopic?: boolean; showState?: boolean; active?: boolean; leading?: ReactNode }) {
  const t = useTranslations('tasks.project')
  const { href, url } = useProject()
  const line = useStateLine()(order)
  const waits = useWaitingLine()(order)
  return (
    <li className={styles.orderRow} data-active={active || undefined}>
      {leading}
      <div className={styles.orderMain}>
        <ProjectLink className={styles.orderLink} href={href({ ...url, taskId: order.id })}>
          <span className={styles.orderHead}>
            <span className={styles.number}>{order.number}</span>
            {showState ? <OrderStateMark state={order.state} /> : null}
            {order.incident ? <Badge icon="status.urgency" size="xs" tone="warning">{t('list_.incident')}</Badge> : null}
          </span>
          <span className={styles.orderTitle}>{order.title}</span>
          <span className={styles.orderMeta}>
            {line ? <span>{line}</span> : null}
            {waits ? <span data-attention="">{waits}</span> : null}
            {order.held ? <span data-attention="">{t('held.short')}</span> : null}
            {order.blockedBy.map((blocker) => (
              <span key={blocker.id}>{t(blocker.afterRelease ? 'list_.afterRelease' : 'list_.after', { number: blocker.number })}</span>
            ))}
            {showTopic && order.topic ? <span>{order.topic.name}</span> : null}
            {order.milestone ? <span>{order.milestone.name}</span> : null}
            {order.checks.total > 0 ? <span>{t('list_.checks', { met: order.checks.met, total: order.checks.total })}</span> : null}
            {order.tags.map((tag) => <span key={tag.id}>{tag.name}</span>)}
          </span>
        </ProjectLink>
        {order.successor ? (
          <ProjectLink className={styles.successor} href={href({ ...url, taskId: order.successor.id })}>
            {t('list_.takenOverBy', { number: order.successor.number })}
          </ProjectLink>
        ) : null}
      </div>
      {order.assignee ? <Avatar name={order.assignee.name} size="xs" title={order.assignee.name} /> : null}
    </li>
  )
}

/** Breadcrumb of names; the last one is the place the reader is at. */
export function PathText({ path }: { path: readonly string[] }) {
  return (
    <span className={styles.path}>
      {path.map((name, index) => (
        <span className={styles.pathPart} key={`${index}:${name}`}>
          {index > 0 ? <SaraIcon decorative name="navigation.chevronRight" size="xs" /> : null}
          <span>{name}</span>
        </span>
      ))}
    </span>
  )
}
