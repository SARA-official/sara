'use client'

/** The orders of the project: the existing board with the order states as lanes, and the list. */

import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import { Button, Checkbox, StackedBarSwatch, StateNotice, ToastAction } from '@/design-system'
import { WITHOUT, workApi, type OrderRow } from '@/lib/api/work-orders'
import { AuthContext } from '@/lib/supabase/auth-context'
import { toast } from '@/lib/toast'

import { recall, remember } from '../data/remembered'
import { useProjectCounts, useProjectOrders, useProjectOverview, useProjectWrite } from '../data/use-project'
import { DEFAULT_TASK_BOARD_LAYOUT } from '../model/board-layout'
import { TASK_RELATION_PLACEHOLDER_KEY, type TaskCardView } from '../model/read-model'
import { TaskBoard } from '../panes/board/TaskBoard'
import type { TaskBoardConfiguration, TaskBoardDisplayLayout } from '../panes/board/contract'
import tasksStyles from '../TasksScreen.module.css'
import { cardsOfLane, cellTotal, columnKey, countIn, DEFAULT_FOLDED, lanesOf, laneResolver, parseColumnKey, sumOf, type Lane } from './kanban'
import { groupOf, ORDER_GROUPS, type OrderGroup } from './order-states'
import { OrderRowLine, OrderStateMark, ReadFailure, RowsSkeleton, useStateLine, useWaitingLine } from './parts'
import { useGroupLabel, useIsOwner, useProject } from './ProjectContext'
import { orderFilters } from './project-url'
import styles from './project.module.css'

/** An order on the canonical card. What the card says about it comes from the order, in `meta`. */
function toCard(order: OrderRow, boardId: string): TaskCardView {
  const absent = (kind: keyof typeof TASK_RELATION_PLACEHOLDER_KEY) => ({ present: false as const, placeholderKey: TASK_RELATION_PLACEHOLDER_KEY[kind] })
  return {
    id: order.id, title: order.title, displayId: order.number, status: 'todo', priority: 'medium', priorityMark: 'none', dueDate: null, waitingForPersonName: null, dueTone: null, labelKeys: [],
    progress: { completed: 0, total: 0, percent: 0, labelKey: 'tasks.progress.completed', labelParams: { completed: 0, total: 0, percent: 0 } },
    assignee: order.assignee ? { present: true, kind: order.assignee.kind === 'person' ? 'user' : 'agent', id: order.assignee.id, label: order.assignee.name, avatarUrl: null, agentKey: null } : absent('assignee'),
    board: { present: true, id: boardId, label: '' }, project: absent('project'), company: null, initiative: absent('initiative'), parentTaskId: null, childTaskCount: 0, person: null, updatedAt: order.updatedAt,
  }
}

/** Rows drawn per group at a time. The head always names the exact total, "load more" the rest. */
const STEP = 40

/** A column the overview knows to be empty: nothing to ask Core for. */
const NOTHING = { items: [], total: 0, isPending: false, isError: false, hasNextPage: false, isFetchingNextPage: false } as const

/** Every state group with its own query, exact total and paging; a state filter hides the others. */
function useOrderGroups() {
  const { project, url } = useProject()
  const known = useProjectCounts(project.id)
  const scope = JSON.stringify(orderFilters(url))
  const [drawn, setDrawn] = useState<{ scope: string; counts: Partial<Record<OrderGroup, number>> }>({ scope, counts: {} })
  const counts = drawn.scope === scope ? drawn.counts : {}
  return ORDER_GROUPS.map((group) => {
    const states = url.states.length > 0 ? group.states.filter((state) => url.states.includes(state)) : group.states
    const shown = states.length > 0
    // eslint-disable-next-line react-hooks/rules-of-hooks -- ORDER_GROUPS is a constant list
    const read = useProjectOrders(project.id, orderFilters(url, states), shown && known?.[group.count] !== 0)
    const query = known?.[group.count] === 0 ? { ...read, ...NOTHING } : read
    const limit = counts[group.key] ?? STEP
    return {
      ...group, shown, query,
      items: query.items.slice(0, limit),
      hasMore: query.items.length > limit || Boolean(query.hasNextPage),
      loadMore: () => {
        setDrawn({ scope, counts: { ...counts, [group.key]: limit + STEP } })
        if (query.items.length < limit + STEP && query.hasNextPage) void query.fetchNextPage()
      },
    }
  })
}
type Groups = ReturnType<typeof useOrderGroups>

const isNarrowed = (url: ReturnType<typeof useProject>['url']) => Boolean(url.topicId || url.milestoneId || url.tagId || url.search || url.states.length > 0)

function useEmptyNotice(groups: Groups) {
  const t = useTranslations('tasks.project')
  const { url, go } = useProject()
  const shown = groups.filter((group) => group.shown)
  const failed = shown.find((group) => group.query.isError && group.query.items.length === 0)
  if (failed) return <ReadFailure error={failed.query.error} onRetry={() => shown.forEach((group) => void group.query.refetch())} />
  if (shown.every((group) => group.query.total === 0)) {
    const narrowed = isNarrowed(url)
    return (
      <div className={styles.notice}>
        <StateNotice action={narrowed ? { label: t('filter.reset'), onAction: () => go({ view: url.view }) } : null} kind={narrowed ? 'filteredEmpty' : 'empty'} message={t(narrowed ? 'list_.emptyFiltered' : 'list_.empty')} />
      </div>
    )
  }
  return null
}

/** The list starts with what waits for the owner, then the work itself; proposals and finished orders follow. */
const LIST_ORDER: readonly OrderGroup[] = ['accepted', 'in_progress', 'in_review', 'waiting', 'open', 'inbox', 'closed']

export function OrdersList() {
  const t = useTranslations('tasks.project')
  const { project, url } = useProject()
  const groupLabel = useGroupLabel()
  const own = useIsOwner()
  const groups = useOrderGroups()
  const notice = useEmptyNotice(groups)
  const write = useProjectWrite()
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  if (notice) return notice
  /* Only what is still there: a released order leaves the group, and with it the selection. */
  const waiting = groups.find((group) => group.key === 'accepted')?.items ?? []
  const chosen = waiting.filter((order) => selected.has(order.id))
  const select = (ids: readonly string[], on: boolean) => setSelected((current) => new Set(on ? [...current, ...ids] : [...current].filter((id) => !ids.includes(id))))
  const release = () => write.mutate(async () => {
    await workApi.release(project.id, chosen.map((order) => order.id))
    toast.success({ title: t('approve.done', { count: chosen.length }) })
    setSelected(new Set())
  })
  return (
    <div className={styles.table} data-sara-project-pane="list">
      {[...groups].sort((a, b) => LIST_ORDER.indexOf(a.key) - LIST_ORDER.indexOf(b.key)).filter((group) => group.shown && group.query.total !== 0).map((group) => (
        <section className={styles.listGroup} key={group.key}>
          <h3 className={styles.listHead}>
            <StackedBarSwatch tone={group.tone} />
            {groupLabel(group.key)}
            <span className={styles.number}>{group.query.total}</span>
            {group.key === 'accepted' && own ? (
              <Checkbox aria-label={t('approve.selectAll')} checked={chosen.length === 0 ? false : chosen.length === waiting.length ? true : 'indeterminate'} onCheckedChange={(next) => select(waiting.map((order) => order.id), next === true)} />
            ) : null}
          </h3>
          <div className={styles.listCard}>
            {group.query.isPending ? <RowsSkeleton rows={3} /> : (
              <ul className={styles.rows}>{group.items.map((order) => (
                <OrderRowLine active={url.taskId === order.id} key={order.id} order={order} showState={group.states.length > 1}
                  leading={group.key === 'accepted' && own ? <Checkbox aria-label={t('inboxPage.select', { title: order.title })} checked={selected.has(order.id)} onCheckedChange={(next) => select([order.id], next === true)} /> : null} />
              ))}</ul>
            )}
          </div>
          {group.hasMore ? (
            <Button loading={group.query.isFetchingNextPage} onClick={group.loadMore} size="sm" variant="ghost">{t('loadMore')}</Button>
          ) : null}
        </section>
      ))}
      {chosen.length > 0 ? (
        <div className={styles.bulkBar} role="toolbar" aria-label={t('inboxPage.selected', { count: chosen.length })}>
          <span className={styles.bulkCount}>{t('inboxPage.selected', { count: chosen.length })}</span>
          <Button loading={write.isPending} onClick={release} size="sm">{t('approve.release')}</Button>
          <Button aria-label={t('inboxPage.clear')} icon="action.close" iconOnly onClick={() => setSelected(new Set())} size="sm" variant="ghost" />
        </div>
      ) : null}
    </div>
  )
}

const LANE_COLOR: Record<OrderGroup, string> = {
  inbox: 'hsl(var(--sara-color-status-info-border))',
  open: 'hsl(var(--sara-color-border-strong))',
  in_progress: 'hsl(var(--sara-color-agent-accent))',
  waiting: 'hsl(var(--sara-color-status-warning-icon))',
  in_review: 'hsl(var(--sara-color-workflow-review))',
  accepted: 'hsl(var(--sara-color-status-success-icon))',
  closed: 'hsl(var(--sara-color-action-primary))',
}
/** Where a card may be put by hand. Eingang is left by accepting, never entered; "Deine Freigabe" is reached by an acceptance only; results come from a question. */
const MOVABLE: readonly OrderGroup[] = ['open', 'in_progress', 'waiting', 'in_review']
const DROP_TARGETS: readonly OrderGroup[] = [...MOVABLE, 'closed']

/** What this browser remembers of one project's Kanban view: which columns and bands are folded. */
interface KanbanMemory {
  folded?: OrderGroup[]
  lanes?: string[]
}
function useKanbanMemory(boardId: string) {
  const userId = useContext(AuthContext)?.user?.id
  const name = `kanban:${boardId}`
  const [memory, setMemory] = useState<KanbanMemory>(() => recall<KanbanMemory>(userId, name) ?? {})
  useEffect(() => setMemory(recall<KanbanMemory>(userId, name) ?? {}), [userId, name])
  const update = (patch: KanbanMemory) =>
    setMemory((current) => {
      const next = { ...current, ...patch }
      remember(userId, name, next)
      return next
    })
  return [memory, update] as const
}

function LaneHeading({ name, count, folded, onToggle }: { name: string; count: number | null; folded: boolean; onToggle: () => void }) {
  const t = useTranslations('tasks.project')
  return (
    <div className={styles.laneHead}>
      <Button aria-expanded={!folded} aria-label={t(folded ? 'kanban.unfoldLane' : 'kanban.foldLane', { name })} appearance="toolbar" icon={folded ? 'action.collapse' : 'action.expand'} iconOnly onClick={onToggle} variant="ghost" />
      <h3 className={styles.laneName}>{name}</h3>
      {count !== null ? <span className={styles.number}>{count}</span> : null}
    </div>
  )
}

export function OrdersBoard({ onAskWaiting, onAskResult, onAskReturn }: { onAskWaiting: (order: OrderRow) => void; onAskResult: (order: OrderRow) => void; onAskReturn: (order: OrderRow) => void }) {
  const t = useTranslations('tasks.project')
  const { project, url, go, openOrder, openForm } = useProject()
  const groups = useOrderGroups()
  const overview = useProjectOverview(project.id).data
  const write = useProjectWrite()
  const [memory, remembered] = useKanbanMemory(project.boardId)
  const [movingId, setMovingId] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState<string | null>(null)
  const [scrollLeft, setScrollLeft] = useState(0)
  const scope = JSON.stringify(orderFilters(url))
  const [drawn, setDrawn] = useState<{ scope: string; counts: Record<string, number> }>({ scope, counts: {} })
  const cellLimits = drawn.scope === scope ? drawn.counts : {}

  /* Eingang starts folded; a state filter that names it opens it, for as long as that filter lasts. */
  const inboxNamed = url.states.includes('inbox')
  const [inboxFoldedWhileNamed, setInboxFoldedWhileNamed] = useState(false)
  useEffect(() => setInboxFoldedWhileNamed(false), [inboxNamed])
  const folded = new Set<OrderGroup>(memory.folded ?? DEFAULT_FOLDED)
  if (inboxNamed) {
    folded.delete('inbox')
    if (inboxFoldedWhileNamed) folded.add('inbox')
  }
  const foldGroup = (group: OrderGroup, fold: boolean) => {
    if (group === 'inbox' && inboxNamed) return setInboxFoldedWhileNamed(fold)
    const next = new Set(memory.folded ?? DEFAULT_FOLDED)
    if (fold) next.add(group)
    else next.delete(group)
    remembered({ folded: [...next] })
  }
  const foldedLanes = new Set(memory.lanes ?? [])
  const foldLane = (lane: string) => {
    const next = new Set(foldedLanes)
    if (!next.delete(lane)) next.add(lane)
    remembered({ lanes: [...next] })
  }

  const topics = overview?.topics
  const laneOf = useMemo(() => laneResolver(topics ?? []), [topics])
  const shown = groups.filter((group) => group.shown)
  const narrowed = isNarrowed(url)
  const completeGroup = (group: (typeof groups)[number]) => !group.query.hasNextPage && group.query.items.length >= (group.query.total ?? 0)
  const everyGroupComplete = shown.every(completeGroup)
  const noTopicName = t('inboxPage.noTopic')

  const lanes = useMemo<Lane[]>(() => {
    if (url.group !== 'topic' || !overview) return []
    return lanesOf(overview.topics, overview.withoutTopic, noTopicName).filter((lane) => {
      const loaded = shown.some((group) => cardsOfLane(group.query.items, laneOf, lane.key).length > 0)
      if (narrowed && everyGroupComplete) return loaded
      return loaded || sumOf(lane.totals, shown.map((group) => group.key)) > 0
    })
  }, [url.group, overview, noTopicName, shown, laneOf, narrowed, everyGroupComplete])
  const grouped = lanes.length > 0

  /* One cell: the cards of one band in one column, with the number it may claim. */
  const cells = new Map<string, { items: OrderRow[]; total: number | null; hasMore: boolean; loading: boolean; more: () => void }>()
  if (grouped) {
    for (const lane of lanes) {
      for (const group of shown) {
        const key = columnKey(lane.key, group.key)
        const all = cardsOfLane(group.query.items, laneOf, lane.key)
        const limit = cellLimits[key] ?? STEP
        const total = cellTotal({ narrowed, overview: countIn(lane.totals, group.key), columnComplete: completeGroup(group), inCell: all.length })
        cells.set(key, {
          items: all.slice(0, limit),
          total,
          hasMore: all.length > limit || Boolean(group.query.hasNextPage && (total === null || all.length < total)),
          loading: Boolean(group.query.isFetchingNextPage),
          more: () => {
            setDrawn({ scope, counts: { ...cellLimits, [key]: limit + STEP } })
            if (all.length < limit + STEP && group.query.hasNextPage) void group.query.fetchNextPage()
          },
        })
      }
    }
  }

  const orders = new Map(groups.flatMap((group) => group.query.items.map((order) => [order.id, order] as const)))
  const stateLabel = useGroupLabel()
  const stateLine = useStateLine()
  const waitingLine = useWaitingLine()
  const configuration = useMemo<TaskBoardConfiguration<string>>(() => {
    const keys = grouped ? lanes.flatMap((lane) => shown.map((group) => columnKey(lane.key, group.key))) : shown.map((group) => group.key)
    const groupOfKey = (key: string): OrderGroup => (grouped ? parseColumnKey(key).group : (key as OrderGroup))
    const laneNameOf = (key: string) => lanes.find((lane) => lane.key === key)?.name ?? key
    const loadMore: NonNullable<TaskBoardConfiguration<string>['loadMore']> = {
      label: t('loadMore'),
      hasMore: (key) => (grouped ? Boolean(cells.get(key)?.hasMore) : Boolean(groups.find((group) => group.key === key)?.hasMore)),
      loading: (key) => (grouped ? Boolean(cells.get(key)?.loading) : Boolean(groups.find((group) => group.key === key)?.query.isFetchingNextPage)),
      onLoad: (key) => (grouped ? cells.get(key)?.more() : groups.find((group) => group.key === key)?.loadMore()),
    }
    return {
      labels: Object.fromEntries(keys.map((key) => [key, stateLabel(groupOfKey(key))])),
      createLabel: t('addOrder'),
      plainCards: true,
      selectable: false,
      wholeTitles: true,
      flatMoveMenu: true,
      colors: Object.fromEntries(keys.map((key) => [key, LANE_COLOR[groupOfKey(key)]])),
      destinationKeys: keys.filter((key) => DROP_TARGETS.includes(groupOfKey(key))),
      /* Every open order can be moved; a finished one only back to work (it is reopened). */
      canMove: () => true,
      onCreateInLane: (key) => {
        const { lane, group } = grouped ? parseColumnKey(key) : { lane: null, group: key as OrderGroup }
        const topicId = lane ? (lane === WITHOUT ? undefined : lane) : url.topicId && url.topicId !== WITHOUT ? url.topicId : undefined
        openForm({ kind: 'order', ...(topicId ? { topicId } : {}), ...(url.milestoneId ? { milestoneId: url.milestoneId } : {}), toInbox: group === 'inbox' })
      },
      loadMore,
      ...(grouped
        ? {
            lanes: {
              of: (key: string) => parseColumnKey(key).lane,
              label: laneNameOf,
              collapsed: (lane: string) => foldedLanes.has(lane),
              header: (lane: string) => {
                const found = lanes.find((entry) => entry.key === lane)
                const cellTotals = shown.map((group) => cells.get(columnKey(lane, group.key))?.total ?? null)
                const count = cellTotals.some((total) => total === null) ? null : cellTotals.reduce<number>((sum, total) => sum + (total ?? 0), 0)
                return <LaneHeading count={count} folded={foldedLanes.has(lane)} name={found?.name ?? lane} onToggle={() => foldLane(lane)} />
              },
            },
            /* Same Thema: the other columns. Same column: the other Themen. A proposal or a finished order
               has no other Thema to go to here; it changes Thema in its drawer. */
            moveTargets: (key: string) => {
              const { lane, group } = parseColumnKey(key)
              const states = shown.filter((entry) => entry.key !== group && DROP_TARGETS.includes(entry.key)).map((entry) => ({ key: columnKey(lane, entry.key), label: stateLabel(entry.key) }))
              const topics = MOVABLE.includes(group) ? lanes.filter((entry) => entry.key !== lane).map((entry) => ({ key: columnKey(entry.key, group), label: entry.name, section: 'topic' })) : []
              return [...states, ...topics]
            },
            sectionLabels: { topic: t('kanban.moveToTopic') },
          }
        : {}),
      renderCardMeta: (item) => {
        const order = orders.get(item.id)
        if (!order) return null
        const fields: { key: string; label?: string; value: ReactNode }[] = []
        if (order.incident) fields.push({ key: 'incident', value: t('list_.incident') })
        /* Where one column holds several states, the card says which; the line says who and which run. */
        if ((ORDER_GROUPS.find((group) => group.key === groupOf(order.state))?.states.length ?? 0) > 1) fields.push({ key: 'state', value: <OrderStateMark state={order.state} /> })
        const line = stateLine(order)
        if (line) fields.push({ key: 'line', value: <span className={styles.wholeName}>{line}</span> })
        /* The card is one button: the link to the successor is in the list row and in the drawer. */
        if (order.successor) fields.push({ key: 'successor', value: t('list_.takenOverBy', { number: order.successor.number }) })
        if (order.topic) fields.push({ key: 'topic', value: <span className={styles.wholeName}>{order.topic.name}</span> })
        if (order.milestone) fields.push({ key: 'milestone', value: <span className={styles.wholeName}>{order.milestone.name}</span> })
        const waits = waitingLine(order)
        if (waits) fields.push({ key: 'waiting', value: <span className={styles.wholeName}>{waits}</span> })
        if (order.held) fields.push({ key: 'held', value: t('held.short') })
        for (const blocker of order.blockedBy) fields.push({ key: blocker.id, value: t(blocker.afterRelease ? 'list_.afterRelease' : 'list_.after', { number: blocker.number }) })
        if (order.checks.total > 0) fields.push({ key: 'checks', label: t('order.checks'), value: `${order.checks.met}/${order.checks.total}` })
        return { id: order.number, fields }
      },
    }
  }, [groups, orders, openForm, t, url.topicId, url.milestoneId, grouped, lanes, cells, foldedLanes])

  const failed = shown.find((group) => group.query.isError && group.query.items.length === 0)
  if (failed) return <ReadFailure error={failed.query.error} onRetry={() => shown.forEach((group) => void group.query.refetch())} />
  const nothing = shown.every((group) => group.query.total === 0)

  const move = (id: string, to: string) => {
    const order = orders.get(id)
    if (!order) return
    const target = grouped ? parseColumnKey(to) : { lane: null, group: to as OrderGroup }
    const here = groupOf(order.state)
    const laneChange = target.lane !== null && target.lane !== laneOf(order.topic?.id)
    if (here === target.group && !laneChange) return
    /* A milestone ties an order to its Thema: Core refuses the change, so say why instead of trying. */
    if (laneChange && order.milestone) return void toast.error({ title: t('kanban.milestoneHolds', { number: order.number, milestone: order.milestone.name }) })
    const topicId = laneChange ? (target.lane === WITHOUT ? null : target.lane) : undefined
    const stateChange = here !== target.group
    const intoState = target.group as 'open' | 'in_progress' | 'in_review'
    /* Built and back to work, or accepted and back to work: that is a return, and a return says what is missing. */
    const returned = target.group === 'in_progress' && (here === 'in_review' || here === 'accepted')
    const released = here === 'accepted' && target.group === 'closed'
    const asked = stateChange && !released && (target.group === 'closed' || target.group === 'waiting' || returned)
    const ended = here === 'closed' || here === 'accepted'
    setMovingId(id)
    write.mutate(async () => {
      if (topicId !== undefined) await workApi.updateOrder(id, { topicId })
      if (!stateChange || asked) return
      /* Out of Eingang means accepted; a finished order is reopened first. */
      if (released) return void await workApi.release(project.id, [id])
      if (order.state === 'inbox') await workApi.inbox(id, { action: 'accept' })
      else if (ended) await workApi.reopen(id)
      const reopened = ended || order.state === 'inbox' ? 'open' : here
      if (reopened !== intoState) await workApi.updateOrder(id, { state: intoState })
    }, {
      onSuccess: () => {
        const parts: string[] = []
        if (stateChange && !asked) parts.push(t(order.state === 'inbox' ? 'kanban.nowAccepted' : released ? 'kanban.nowReleased' : ended ? 'kanban.nowReopened' : 'kanban.nowState', { state: stateLabel(target.group) }))
        if (topicId !== undefined) parts.push(topicId === null ? t('kanban.nowNoTopic') : t('kanban.nowTopic', { topic: lanes.find((lane) => lane.key === target.lane)?.name ?? '' }))
        const sentence = `${order.title}: ${parts.join(', ')}`
        if (parts.length > 0) setAnnouncement(sentence)
        const back = async () => {
          if (stateChange && !asked) {
            if (order.state === 'inbox') await workApi.inbox(id, { action: 'restore' })
            else if (!ended) await workApi.updateOrder(id, { state: here as 'open' | 'in_progress' | 'waiting' | 'in_review', ...(order.state === 'waiting' && order.waitingOn ? { waitingOn: order.waitingOn } : {}) })
          }
          if (topicId !== undefined) await workApi.updateOrder(id, { topicId: order.topic?.id ?? null })
        }
        const undoable = parts.length > 0 && !(stateChange && !asked && ended)
        if (parts.length > 0) toast.success({ title: sentence, ...(undoable ? { action: <ToastAction altText={t('undo')} onClick={() => write.mutate(back)}>{t('undo')}</ToastAction> } : {}) })
        if (asked) (target.group === 'closed' ? onAskResult : returned ? onAskReturn : onAskWaiting)(order)
      },
      onSettled: () => setMovingId(null),
    })
  }

  const columns = grouped
    ? lanes.flatMap((lane) => shown.map((group) => {
        const key = columnKey(lane.key, group.key)
        const cell = cells.get(key)
        return { status: key, items: (cell?.items ?? []).map((order) => toCard(order, project.boardId)), count: cell?.total ?? null }
      }))
    : shown.map((group) => ({ status: group.key as string, items: group.items.map((order) => toCard(order, project.boardId)), count: group.query.total }))
  const collapsedColumns = grouped ? lanes.flatMap((lane) => shown.filter((group) => folded.has(group.key)).map((group) => columnKey(lane.key, group.key))) : shown.filter((group) => folded.has(group.key)).map((group) => group.key as string)
  const layout: TaskBoardDisplayLayout<string> = { ...DEFAULT_TASK_BOARD_LAYOUT, columnOrder: undefined, collapsedColumns, expandedTestColumns: [], scrollLeft }
  const layoutChange = (patch: Partial<TaskBoardDisplayLayout<string>>) => {
    if (patch.scrollLeft !== undefined) setScrollLeft(patch.scrollLeft)
    if (!patch.collapsedColumns) return
    const before = new Set(collapsedColumns)
    for (const key of patch.collapsedColumns) if (!before.has(key)) foldGroup(grouped ? parseColumnKey(key).group : (key as OrderGroup), true)
    const after = new Set(patch.collapsedColumns)
    for (const key of collapsedColumns) if (!after.has(key)) foldGroup(grouped ? parseColumnKey(key).group : (key as OrderGroup), false)
  }
  return (
    <div className={tasksStyles.board} data-sara-tasks-board-shell>
      {nothing && isNarrowed(url) ? (
        <div className={styles.notice}>
          <StateNotice action={{ label: t('filter.reset'), onAction: () => go({ view: url.view }) }} kind="filteredEmpty" message={t('list_.emptyFiltered')} />
        </div>
      ) : null}
      <TaskBoard<string>
        activeTaskId={url.taskId}
        columns={columns}
        composerFocusRequest={0}
        configuration={configuration}
        excludedCount={0}
        layout={layout}
        moveAnnouncement={announcement}
        movingTaskIds={movingId ? [movingId] : []}
        onCreateTask={() => undefined}
        onLayoutChange={layoutChange}
        onMoveTask={move}
        onOpenTask={openOrder}
        onShowList={() => undefined}
        onToggleSelected={() => undefined}
        selectedIds={[]}
      />
    </div>
  )
}
