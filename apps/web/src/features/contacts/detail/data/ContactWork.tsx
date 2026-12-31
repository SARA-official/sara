'use client'

import { useEffect, useRef } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import type { ContactsClosedTasksPage } from '@/lib/api/contacts-activity'
import type { ContactProposalItem, ContactTaskItem } from '@/lib/api/contacts-relations'
import { sameRevision, useContactWork } from '@/lib/queries/contacts-relations'
import { useContactClosedTasks } from '@/lib/queries/contacts-activity'
import { SaraIcon } from '@/design-system'
import { CountValue, DetailCard, type DetailCount, TextAction } from '../DetailBlocks'
import { ReadStatus, formatDate, internalHref } from './LinkedSection'
import { activityHref, chainCount } from './activity-format'
import styles from '../detail.module.css'
import local from './data.module.css'

const TASK_STATUSES = ['todo', 'in_progress', 'review', 'backlog'] as const
const PROPOSAL_STATUSES = [
  'draft',
  'proposed',
  'accepted',
  'rejected',
  'executed',
  'cancelled',
] as const
const PROPOSAL_TYPES = [
  'draft_reply',
  'summary',
  'next_action',
  'email_draft',
  'action_plan',
  'response_strategy',
] as const

function known<T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value)
}

function TaskRow({ task }: { task: ContactTaskItem }) {
  const t = useTranslations('crm.contactsV2.relations2')
  const locale = useLocale()
  const href = internalHref(task.href)
  const due = formatDate(locale, task.dueAt)
  return (
    <li className={styles.row}>
      <SaraIcon name="entity.task" size="sm" decorative />
      <div className={styles.rowMain}>
        <p className={styles.rowTitle}>
          {href ? (
            <Link href={href} className={local.link}>
              {task.title}
            </Link>
          ) : (
            task.title
          )}
        </p>
        <p className={styles.rowMeta}>
          {[
            known(TASK_STATUSES, task.status) ? t(`work.taskStatus.${task.status}`) : task.status,
            due ? t('work.due', { date: due }) : null,
            task.ready ? null : t('work.paused'),
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
        {task.nextAction ? (
          <p className={`${styles.rowMeta} ${local.pre}`}>
            {t('work.nextAction', { value: task.nextAction })}
          </p>
        ) : null}
      </div>
    </li>
  )
}

function ProposalRow({ proposal }: { proposal: ContactProposalItem }) {
  const t = useTranslations('crm.contactsV2.relations2')
  const locale = useLocale()
  return (
    // The Overview links a ready proposal here by this anchor (Core's `href`).
    <li className={styles.row} id={`proposal-${proposal.id}`}>
      <SaraIcon name="entity.proposal" size="sm" decorative />
      <div className={styles.rowMain}>
        <p className={styles.rowTitle}>{proposal.title}</p>
        <p className={styles.rowMeta}>
          {[
            known(PROPOSAL_TYPES, proposal.type)
              ? t(`work.proposalType.${proposal.type}`)
              : proposal.type,
            known(PROPOSAL_STATUSES, proposal.status)
              ? t(`work.proposalStatus.${proposal.status}`)
              : proposal.status,
            formatDate(locale, proposal.createdAt),
            proposal.wasEdited ? t('work.edited') : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      </div>
    </li>
  )
}

type ClosedTask = ContactsClosedTasksPage['items'][number]

function ClosedTaskRow({ task }: { task: ClosedTask }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const locale = useLocale()
  const href = activityHref(task.href)
  const closed = formatDate(locale, task.completed_at ?? task.updated_at)
  return (
    <li className={styles.row}>
      <SaraIcon name="status.completed" size="sm" decorative />
      <div className={styles.rowMain}>
        <p className={styles.rowTitle}>
          {href ? (
            <Link href={href} className={local.link}>
              {task.title || t('taskUntitled')}
            </Link>
          ) : (
            task.title || t('taskUntitled')
          )}
        </p>
        <p className={styles.rowMeta}>
          {[
            t(`closedTaskStatus.${task.status}`),
            closed
              ? task.completed_at
                ? t('closedTaskCompleted', { date: closed })
                : t('closedTaskChanged', { date: closed })
              : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      </div>
    </li>
  )
}

/** Tasks behind the user — done or cancelled — from Core's own paged read. */
function ClosedTasks({ read }: { read: ContactsV2DetailRead }) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const tr = useTranslations('crm.contactsV2.relations2')
  const id = read.data?.id ?? ''
  const query = useContactClosedTasks(read, id, Boolean(read.data?.capability.read))
  const all = query.data?.pages ?? []
  const pages = sameRevision(all)
  const first = pages[0]
  const items = pages.flatMap((page) => page.items)
  return (
    <section
      className={local.subsection}
      aria-label={t('closedTasks')}
      data-feature-id="contacts.data.work.closedTasks"
    >
      <h3 className={local.sub}>
        {t('closedTasks')}
        {first ? (
          <span className={local.subCount}>
            <CountValue count={chainCount(pages)} />
          </span>
        ) : null}
      </h3>
      <ReadStatus query={query} hasData={Boolean(first)} />
      {pages.length !== all.length ? <p role="alert">{tr('changedWhileLoading')}</p> : null}
      {items.length ? (
        <ul className={styles.rows}>
          {items.map((task) => (
            <ClosedTaskRow key={task.id} task={task} />
          ))}
        </ul>
      ) : null}
      {first && !items.length && first.count.relation === 'exact' ? (
        <p className={styles.muted}>{t('closedTasksNone')}</p>
      ) : null}
      {first && first.count.relation === 'unknown' ? (
        <p className={styles.muted}>{t('activityUnavailable')}</p>
      ) : null}
      {query.hasNextPage && pages.length === all.length ? (
        <TextAction
          className={local.more}
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {t('closedTasksLoadMore')}
        </TextAction>
      ) : null}
    </section>
  )
}

/**
 * The Overview's "See all" and a ready proposal link here with an anchor (`#contact-tasks`,
 * `#contact-proposals`, `#proposal-<id>`); once the rows are rendered, bring it into view once.
 */
function useAnchorScroll(ready: boolean) {
  const done = useRef(false)
  useEffect(() => {
    if (!ready || done.current || typeof window === 'undefined') return
    const hash = window.location.hash.slice(1)
    if (!/^(contact-tasks|contact-proposals|proposal-[0-9a-f-]{36})$/i.test(hash)) return
    const target = document.getElementById(hash)
    if (!target) return
    done.current = true
    target.scrollIntoView({ block: 'start' })
  }, [ready])
}

/** Core's total with its coverage: exact, a lower bound, or unknown — never a bare 0 when unknown. */
function workCount(
  first: { total: number; coverage: { quality: 'complete' | 'partial' | 'unknown' } } | undefined
): DetailCount | null {
  if (!first) return null
  if (first.coverage.quality === 'complete') return { value: first.total, relation: 'exact' }
  if (first.coverage.quality === 'partial') return { value: first.total, relation: 'lower_bound' }
  return { value: null, relation: 'unknown' }
}

/** `GET /api/contacts/:id/work?source=tasks|proposals`; writes stay with the task and proposal owners. */
export function ContactWork({ read }: { read: ContactsV2DetailRead }) {
  const t = useTranslations('crm.contactsV2.relations2')
  const td = useTranslations('crm.contactsV2.detail3.data')
  const id = read.data?.id ?? ''
  const readable = Boolean(read.data?.capability.read)
  const tasks = useContactWork(read, id, 'tasks', readable)
  const proposals = useContactWork(read, id, 'proposals', readable)
  const taskPages = tasks.data?.pages ?? []
  const proposalPages = proposals.data?.pages ?? []
  const taskItems = taskPages.flatMap((page) => (page.source === 'tasks' ? page.items : []))
  const proposalItems = proposalPages.flatMap((page) =>
    page.source === 'proposals' ? page.items : []
  )
  const taskFirst = taskPages[0]
  const proposalFirst = proposalPages[0]
  // Core reports `coverage.quality` per source; a `total` gathered from a partial or unknown
  // source is a lower bound or unknown, and the count must say so instead of asserting it.
  const taskMeta = !taskFirst
    ? undefined
    : taskFirst.coverage.quality === 'complete'
      ? t('work.openCount', { count: taskFirst.total })
      : taskFirst.coverage.quality === 'partial'
        ? t('work.openCountAtLeast', { count: taskFirst.total })
        : t('work.openCountUnknown')
  const proposalMeta = !proposalFirst
    ? undefined
    : proposalFirst.coverage.quality === 'complete'
      ? t('work.proposalCount', { count: proposalFirst.total })
      : proposalFirst.coverage.quality === 'partial'
        ? t('work.proposalCountAtLeast', { count: proposalFirst.total })
        : t('work.proposalCountUnknown')
  useAnchorScroll(Boolean(taskFirst && proposalFirst))

  return (
    <DetailCard title={td('work')}>
      <section
        id="contact-tasks"
        className={local.subsection}
        aria-label={t('work.tasksTitle')}
        data-feature-id="contacts.data.work.tasks"
      >
        <h3 className={local.sub}>
          {t('work.tasksTitle')}
          {taskFirst ? (
            <span className={local.subCount} title={taskMeta}>
              <CountValue count={workCount(taskFirst)} reason={taskMeta} />
            </span>
          ) : null}
        </h3>
        <ReadStatus query={tasks} hasData={Boolean(taskFirst)} />
        {taskFirst && !taskItems.length && taskFirst.coverage.quality === 'complete' ? (
          <p className={styles.muted}>{t('work.noTasks')}</p>
        ) : null}
        {taskItems.length ? (
          <ul className={styles.rows}>
            {taskItems.map((task) => (
              <TaskRow key={task.id} task={task} />
            ))}
          </ul>
        ) : null}
        {tasks.hasNextPage ? (
          <TextAction
            className={local.more}
            loading={tasks.isFetchingNextPage}
            onClick={() => void tasks.fetchNextPage()}
          >
            {t('work.loadMoreTasks')}
          </TextAction>
        ) : null}
      </section>
      <ClosedTasks read={read} />
      <section
        id="contact-proposals"
        className={local.subsection}
        aria-label={t('work.proposalsTitle')}
        data-feature-id="contacts.data.work.proposals"
      >
        <h3 className={local.sub}>
          {t('work.proposalsTitle')}
          {proposalFirst ? (
            <span className={local.subCount} title={proposalMeta}>
              <CountValue count={workCount(proposalFirst)} reason={proposalMeta} />
            </span>
          ) : null}
        </h3>
        <ReadStatus query={proposals} hasData={Boolean(proposalFirst)} />
        {proposalFirst && !proposalItems.length && proposalFirst.coverage.quality === 'complete' ? (
          <p className={styles.muted}>{t('work.noProposals')}</p>
        ) : null}
        {proposalItems.length ? (
          <ul className={styles.rows}>
            {proposalItems.map((proposal) => (
              <ProposalRow key={proposal.id} proposal={proposal} />
            ))}
          </ul>
        ) : null}
        {proposals.hasNextPage ? (
          <TextAction
            className={local.more}
            loading={proposals.isFetchingNextPage}
            onClick={() => void proposals.fetchNextPage()}
          >
            {t('work.loadMoreProposals')}
          </TextAction>
        ) : null}
      </section>
      <section
        className={local.subsection}
        aria-label={td('opportunities')}
        data-feature-id="contacts.data.opportunities"
      >
        <h3 className={local.sub}>{td('opportunities')}</h3>
        {/* No opportunity is stored anywhere yet (no domain owner); say that, not "none". */}
        <p className={styles.muted}>{td('opportunitiesAbsent')}</p>
      </section>
    </DetailCard>
  )
}
