'use client'

/**
 * The Eingang: proposals grouped by Thema, each readable where it stands. A decision leaves the
 * proposal in its place as one line with an undo, so nothing jumps under the thumb.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'

import { AlertDialog, AlertDialogContent, Badge, Button, Checkbox, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Input, SaraIcon, StateNotice, type IconName } from '@/design-system'
import { toast } from '@/lib/toast'
import { workApi, type OrderRow } from '@/lib/api/work-orders'

import { useProjectOrders, useProjectTags, useProjectTopics, useProjectWrite } from '../data/use-project'
import { BriefNote, BriefText } from './Brief'
import { isQuestion } from './brief-text'
import { InboxFilters } from './InboxFilters'
import { inboxFilters } from './order-states'
import { PINNED_TAGS } from './pinned-tags'
import { PathText, ReadFailure, RowsSkeleton } from './parts'
import { useProject } from './ProjectContext'
import { projectHref } from './project-url'
import { usePhone } from './use-phone'
import styles from './project.module.css'
import { ProjectLink } from './ProjectLink'
import { QuestionBox } from './QuestionBox'

/** A question card says it once: these tags repeat it or only matter where the work is sorted. */
const HIDDEN_ON_QUESTIONS: ReadonlySet<string> = new Set([PINNED_TAGS.questions, 'Frage aus Übernahme', 'Neubau'])
const PINNED_ICON: Record<string, IconName> = { [PINNED_TAGS.questions]: 'navigation.help', [PINNED_TAGS.danger]: 'status.danger' }
type Decision = 'accepted' | 'dropped'

/** What "Mehr" unfolds: what, how, checks, note and the old cards. */
function ProposalMore({ brief }: { brief: NonNullable<OrderRow['brief']> }) {
  const t = useTranslations('tasks.project')
  const { checks } = brief
  return (
    <div className={styles.proposalBody}>
      {(['what', 'how'] as const).map((key) => brief[key] ? (
        <section className={styles.part} key={key}>
          <h4 className={styles.partLabel}>{t(`order.${key}`)}</h4>
          <BriefText text={brief[key]} />
        </section>
      ) : null)}
      {checks.length > 0 ? (
        <section className={styles.part}>
          <h4 className={styles.partLabel}>{t('order.checks')}</h4>
          <ul className={styles.plainList}>{checks.map((check) => <li key={check.id}>{check.text}</li>)}</ul>
        </section>
      ) : null}
      <BriefNote note={brief.origin.note} />
      {brief.origin.cards.length > 0 ? (
        <section className={styles.part}>
          <h4 className={styles.partLabel}>{t('inboxPage.cards')}</h4>
          <ul className={styles.plainList}>{brief.origin.cards.map((card) => <li key={card.id}><span className={styles.number}>{card.id}</span> {card.title ?? ''}</li>)}</ul>
        </section>
      ) : null}
    </div>
  )
}

interface ProposalProps {
  href: string
  order: OrderRow
  selected: boolean
  busy: boolean
  /** A wide screen has the room to show everything from the start. */
  wide: boolean
  onAccept: (order: OrderRow) => void
  onChange: (orderId: string) => void
  onDrop: (order: OrderRow) => void
  onSelect: (orderId: string, on: boolean) => void
  /** An answered question leaves the filter it was found with; its card stays for the decision. */
  onAnswered: (orderId: string) => void
}
/** Memoised: with two hundred proposals on one page, a decision must only draw the one it touches. */
const Proposal = memo(function Proposal({ order, href, selected, busy, wide, onAccept, onChange, onDrop, onSelect, onAnswered }: ProposalProps) {
  const t = useTranslations('tasks.project')
  const [unfolded, setUnfolded] = useState<boolean | null>(null)
  const more = unfolded ?? wide
  const size = wide ? 'sm' : 'md'
  const question = order.tags.some((tag) => tag.name === PINNED_TAGS.questions)
  const asking = isQuestion(order.title)
  const brief = order.brief
  const missing = brief ? [brief.why ? null : t('order.why'), brief.what ? null : t('order.what'), brief.checks.length > 0 ? null : t('order.checks')].filter((part): part is string => part !== null) : []
  return (
    <article className={styles.proposal} data-selected={selected || undefined}>
      <header className={styles.proposalHead}>
        <div className={styles.proposalTitle}>
          <span className={styles.number}>{order.number}</span>
          <h3 className={styles.orderTitle}><ProjectLink href={href} onOpen={() => onChange(order.id)}>{order.title}</ProjectLink></h3>
        </div>
        {asking || order.state !== 'inbox' ? null : <Checkbox aria-label={t('inboxPage.select', { title: order.title })} checked={selected} onCheckedChange={(next) => onSelect(order.id, next === true)} />}
      </header>
      {!brief ? <RowsSkeleton rows={2} /> : (
        <>
          <QuestionBox onAnswered={onAnswered} order={{ ...order, origin: brief.origin, answer: brief.answer }} />
          {brief.why ? <p className={styles.bodyText}>{brief.why}</p> : null}
          {missing.length > 0 ? <p className={styles.quiet}>{missing.length === 3 ? t('inboxPage.notWorkedOut') : t('inboxPage.missing', { parts: missing.join(', ') })}</p> : null}
        </>
      )}
      <span className={styles.badges}>
        {order.tags.filter((tag) => !question || !HIDDEN_ON_QUESTIONS.has(tag.name)).map((tag) => <Badge icon={PINNED_ICON[tag.name] ?? false} key={tag.id} size="xs" tone={PINNED_ICON[tag.name] ? 'warning' : 'neutral'}>{tag.name}</Badge>)}
        {order.checks.total > 0 ? <span className={styles.quiet}>{t('inboxPage.checkCount', { count: order.checks.total })}</span> : null}
        {order.milestone ? <span className={styles.quiet}>{t('milestone')}: {order.milestone.name}</span> : null}
      </span>
      {more && brief ? <ProposalMore brief={brief} /> : null}
      <div className={styles.actionRow}>
        {order.state !== 'inbox' ? <Badge size="sm">{t(`state.${order.state}`)}</Badge> : asking ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button disabled={busy} size={size} trailingIcon="action.expand" variant="ghost">{t('inboxPage.asProposal')}</Button></DropdownMenuTrigger>
            <DropdownMenuContent align="start" density="compact">
              <DropdownMenuItem icon="action.approve" onSelect={() => onAccept(order)}>{t('inboxPage.accept')}</DropdownMenuItem>
              <DropdownMenuItem icon="action.close" onSelect={() => onDrop(order)}>{t('inboxPage.drop')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <>
            <Button disabled={busy} onClick={() => onAccept(order)} size={size}>{t('inboxPage.accept')}</Button>
            <Button disabled={busy} onClick={() => onDrop(order)} size={size} variant="secondary">{t('inboxPage.drop')}</Button>
          </>
        )}
        <span className={styles.rowEnd}>
        {more ? <Button onClick={() => onChange(order.id)} size={size} variant="ghost">{t('inboxPage.change')}</Button> : null}
        <Button aria-expanded={more} disabled={!brief} onClick={() => setUnfolded(!more)} size={size} trailingIcon={more ? 'navigation.chevronUp' : 'action.expand'} variant="ghost">{t(more ? 'inboxPage.less' : 'inboxPage.more')}</Button>
        </span>
      </div>
    </article>
  )
}, (before, after) => before.selected === after.selected && before.busy === after.busy && before.wide === after.wide && before.order === after.order)

export function InboxPane() {
  const t = useTranslations('tasks.project')
  const { project, url, openOrder } = useProject()
  const tags = useProjectTags()
  const asked = tags.data?.find((tag) => tag.id === url.tagId)?.name === PINNED_TAGS.questions
  const filters = useMemo(() => inboxFilters(url, tags.data), [asked, url.topicId, url.milestoneId, url.tagId, url.search, url.direct])
  const query = useProjectOrders(project.id, filters, url.tagId === null || !tags.isPending)
  const topics = useProjectTopics(project.id)
  const write = useProjectWrite()
  /* Decided proposals leave the server's list; their rows stay here until the page is left. */
  const [decided, setDecided] = useState<Record<string, { decision: Decision; order: OrderRow }>>({})
  /* Answered here while going through the questions: one quiet line each, the next question below. */
  const [answered, setAnswered] = useState<readonly string[]>([])
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [dropping, setDropping] = useState<readonly OrderRow[] | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [toggled, setToggled] = useState<Record<string, boolean>>({})
  const phone = usePhone()

  /* Everything is loaded, page after page, because the groups and the count must be complete. */
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage()
  }, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage])

  /* First-seen order is kept, so a proposal decided a moment ago keeps its place. */
  const seen = useRef(new Map<string, OrderRow>())
  const scope = JSON.stringify(filters)
  const seenScope = useRef(scope)
  if (seenScope.current !== scope) {
    seenScope.current = scope
    seen.current = new Map()
  }
  for (const order of query.items) seen.current.set(order.id, order)
  const live = new Set(query.items.map((order) => order.id))
  const rows = [...seen.current.values()].filter((order) => live.has(order.id) || decided[order.id] || answered.includes(order.id))

  const groups = useMemo(() => {
    const paths = new Map<string, { path: string[]; index: number }>()
    const byId = new Map((topics.data ?? []).filter((topic) => topic.isMainPlace).map((topic) => [topic.id, topic]))
    ;[...byId.values()].forEach((topic, index) => {
      const path: string[] = []
      for (let id: string | null = topic.id; id && path.length < 50; id = byId.get(id)?.parentId ?? null) path.unshift(byId.get(id)?.name ?? '')
      paths.set(topic.id, { path: path.filter(Boolean), index })
    })
    const map = new Map<string, { key: string; path: string[]; index: number; orders: OrderRow[] }>()
    for (const order of rows) {
      const key = order.topic?.id ?? ''
      const place = paths.get(key)
      const group = map.get(key) ?? { key, path: place?.path ?? [order.topic?.name ?? t('inboxPage.noTopic')], index: place?.index ?? Number.MAX_SAFE_INTEGER, orders: [] }
      group.orders.push(order)
      map.set(key, group)
    }
    return [...map.values()].sort((a, b) => a.index - b.index)
  }, [rows.map((order) => order.id).join(), topics.data, t])

  const decide = async (orders: readonly OrderRow[], decision: Decision, why = '') => {
    setBusy(true)
    const failed: OrderRow[] = []
    await write.mutateAsync(async () => {
      let lastError: unknown = null
      for (const order of orders) {
        try {
          await workApi.inbox(order.id, decision === 'accepted' ? { action: 'accept' } : { action: 'dismiss', ...(why.trim() ? { reason: why.trim() } : {}) })
          setDecided((current) => ({ ...current, [order.id]: { decision, order } }))
        } catch (error) {
          lastError = error
          failed.push(order)
        }
      }
      if (failed.length === 1 && orders.length === 1) throw lastError
    }).catch(() => undefined)
    setBusy(false)
    if (orders.length > 1) {
      const done = orders.length - failed.length
      if (failed.length > 0) toast.error({ title: t('inboxPage.bulkFailed', { failed: failed.length, total: orders.length }) })
      else toast.success({ title: t(decision === 'accepted' ? 'inboxPage.bulkDone' : 'inboxPage.bulkDropped', { count: done }) })
      setSelected(new Set(failed.map((order) => order.id)))
    } else setSelected((current) => new Set([...current].filter((id) => id !== orders[0]?.id)))
  }
  const undo = (order: OrderRow) =>
    write.mutate(() => workApi.inbox(order.id, { action: 'restore' }), {
      onSuccess: () => setDecided(({ [order.id]: _undone, ...rest }) => rest),
    })
  const toggle = (ids: readonly string[], on: boolean) =>
    setSelected((current) => {
      const next = new Set(current)
      for (const id of ids) if (on) next.add(id); else next.delete(id)
      return next
    })

  /* The cards are memoised, so they get callbacks that never change and read the latest here. */
  const latest = useRef({ decide, openOrder, asked })
  latest.current = { decide, openOrder, asked }
  const accept = useCallback((order: OrderRow) => void latest.current.decide([order], 'accepted'), [])
  const askDrop = useCallback((order: OrderRow) => { setReason(''); setDropping([order]) }, [])
  const select = useCallback((id: string, on: boolean) => toggle([id], on), [])
  const keep = useCallback((id: string) => latest.current.asked && setAnswered((current) => [...current.filter((entry) => entry !== id), id]), [])
  const lastAnswered = answered.at(-1)
  useEffect(() => {
    const line = lastAnswered ? document.getElementById(`answered-${lastAnswered}`) : null
    const scroller = line?.closest('[data-sara-scroll-owner]')
    /* Only the pane scrolls; scrollIntoView would also move the page behind the phone footer. */
    if (line && scroller) scroller.scrollTop += line.getBoundingClientRect().top - scroller.getBoundingClientRect().top - parseFloat(getComputedStyle(line).scrollMarginTop)
  }, [lastAnswered])
  const change = useCallback((id: string) => latest.current.openOrder(id), [])

  if (query.isError && rows.length === 0) return <ReadFailure error={query.error} onRetry={() => void query.refetch()} />
  if (query.isPending || topics.isPending) return <div className={styles.page}><RowsSkeleton rows={8} /></div>
  if (rows.length === 0) {
    const narrowed = Boolean(url.topicId || url.milestoneId || url.tagId || url.search)
    return <div className={styles.page}>{narrowed ? <InboxFilters /> : null}<div className={styles.notice}><StateNotice kind={narrowed && !asked ? 'filteredEmpty' : 'empty'} message={t(asked ? 'question.allAnswered' : narrowed ? 'inboxPage.emptyFiltered' : 'inboxPage.empty')} /></div></div>
  }
  /* A short answer is shown open; the whole inbox starts folded behind its first Thema. */
  const narrow = rows.length <= 12
  const chosen = rows.filter((order) => selected.has(order.id) && !decided[order.id])
  return (
    <div className={styles.page} data-sara-project-pane="inbox">
      <InboxFilters />
      {groups.map((group, index) => {
        const openIds = group.orders.filter((order) => !decided[order.id] && !answered.includes(order.id)).map((order) => order.id)
        const selectable = group.orders.filter((order) => openIds.includes(order.id) && order.state === 'inbox' && !isQuestion(order.title)).map((order) => order.id)
        const picked = selectable.filter((id) => selected.has(id)).length
        const unfolded = toggled[group.key] ?? (index === 0 || narrow || asked)
        const name = group.path.at(-1) ?? ''
        const flip = () => setToggled((current) => ({ ...current, [group.key]: !unfolded }))
        return (
          <section className={styles.group} key={group.key}>
            {asked && openIds.length === 0 ? null : <header className={styles.groupHead}>
              <Button aria-expanded={unfolded} aria-label={t(unfolded ? 'tree.collapse' : 'tree.expand', { name })} icon={unfolded ? 'action.expand' : 'action.collapse'} iconOnly onClick={flip} size="sm" variant="ghost" />
              <h3 className={styles.groupTitle} onClick={flip}><PathText path={group.path} /></h3>
              <span className={styles.number}>{openIds.length}</span>
              {selectable.length > 0 ? (
                <Checkbox aria-label={t('inboxPage.selectGroup', { topic: name })} checked={picked === 0 ? false : picked === selectable.length ? true : 'indeterminate'} onCheckedChange={(next) => toggle(selectable, next === true)} />
              ) : null}
            </header>}
            {unfolded ? group.orders.map((order) => {
              const done = decided[order.id]
              return !done && answered.includes(order.id) ? (
                <div className={styles.doneLine} id={`answered-${order.id}`} key={order.id} role="status">
                  <span className={styles.fixed}><SaraIcon decorative name="action.approve" size="sm" /></span>
                  <span className={styles.doneText}>{order.number}: {t(order.id === lastAnswered ? 'question.saved' : 'question.done')}</span>
                  <span className={styles.fixed}><Button onClick={() => openOrder(order.id)} size={phone ? 'md' : 'sm'} variant="ghost">{t('question.change')}</Button></span>
                </div>
              ) : done ? (
                <div className={styles.doneLine} key={order.id}>
                  <span className={styles.fixed}><SaraIcon decorative name={done.decision === 'accepted' ? 'action.approve' : 'action.close'} size="sm" /></span>
                  <span className={styles.doneText}>{t(`inboxPage.${done.decision}`)}: {order.title}</span>
                  <span className={styles.fixed}><Button disabled={write.isPending} onClick={() => undo(order)} size="sm" variant="ghost">{t('undo')}</Button></span>
                </div>
              ) : (
                <Proposal busy={busy} href={projectHref(project.boardId, { view: 'inbox', taskId: order.id })} key={order.id} onAccept={accept} onChange={change} onDrop={askDrop} onAnswered={keep} onSelect={select} order={order} selected={selected.has(order.id)} wide={!phone} />
              )
            }) : null}
          </section>
        )
      })}
      {asked && live.size === 0 ? <div className={styles.notice}><StateNotice kind="empty" message={t('question.allAnswered')} /></div> : null}
      {hasNextPage ? isFetchNextPageError ? <ReadFailure error={query.error} onRetry={() => void fetchNextPage()} /> : <RowsSkeleton rows={3} /> : null}
      {chosen.length > 0 ? (
        <div className={styles.bulkBar} role="toolbar" aria-label={t('inboxPage.selected', { count: chosen.length })}>
          <span className={styles.bulkCount}>{t('inboxPage.selected', { count: chosen.length })}</span>
          <Button disabled={busy} loading={busy} onClick={() => void decide(chosen, 'accepted')} size="sm">{t('inboxPage.accept')}</Button>
          <Button disabled={busy} onClick={() => { setReason(''); setDropping(chosen) }} size="sm" variant="secondary">{t('inboxPage.drop')}</Button>
          <Button aria-label={t('inboxPage.clear')} icon="action.close" iconOnly onClick={() => setSelected(new Set())} size="sm" variant="ghost" />
        </div>
      ) : null}
      <AlertDialog onOpenChange={(open) => (open ? undefined : setDropping(null))} open={dropping !== null}>
        <AlertDialogContent
          cancelLabel={t('cancel')}
          confirmLabel={t('inboxPage.drop')}
          consequence={t('inboxPage.dropHint')}
          onConfirm={() => { const orders = dropping ?? []; setDropping(null); void decide(orders, 'dropped', reason) }}
          target={dropping?.length === 1 ? dropping[0]?.title : t('inboxPage.selected', { count: dropping?.length ?? 0 })}
          title={t('inboxPage.dropMany', { count: dropping?.length ?? 0 })}
          verb={t('inboxPage.dropVerb')}
        >
          <Input aria-label={t('inboxPage.reason')} onChange={(event) => setReason(event.target.value)} placeholder={t('inboxPage.reason')} value={reason} />
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
