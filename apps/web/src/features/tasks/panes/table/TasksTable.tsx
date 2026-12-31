'use client'

/**
 * The list view (v7 prototype lines 1104-1186, logic 3517-3578).
 *
 * The prototype draws a quiet header row (11.5/600) and then the rows grouped by status: a group
 * line (chevron, status dot, 13.5/600 name, count) and the rows under it. Columns: Task (min 300,
 * takes the rest), Assignee 170, Due 100, Priority 84, Status 118, Milestone 116, Steps 62,
 * Changed 84.
 *
 * This is the design-system `Table`, unchanged: semantic rows, a visually hidden caption and real
 * sortable headers. Everything the prototype styles lives on this pane's own elements inside the
 * cells; the primitive's own padding, header fill and row rules stay as the primitive draws them
 * (see GAP in the round report: no sticky header, no grouped card sections in the primitive).
 *
 * Four properties are load-bearing here, each one asserted by a test rather than trusted:
 *
 * - **The rows are the server's order.** Nothing sorts, nothing filters, nothing searches. Rows are
 *   only grouped by status in the fixed workflow order, and inside a group they keep the order the
 *   server sent (6B.2). A header click writes a machine key and the read model answers again.
 * - **The header checkbox has three states, and the third one is the honest one.** Some-but-not-all
 *   is `indeterminate`, and the scope is the loaded page, never "all" (6B.3).
 * - **Every number under the table is either real or absent.** See `balance-footer.ts`; the totals
 *   come from `page_info`, and the segments that cannot be answered are not printed. The group
 *   counts are the loaded page's, and the pagination under the table says it is a page.
 * - **`control_state` is not here.** It is not on the view, it is not read, it is not branched on.
 *
 * Only display a task number when Core provides one.
 */

import { useState } from 'react'
import { TestMarkerInfo } from '@/design-system'
import { useLocale, useTranslations } from 'next-intl'

import { STATUS_TRANSLATION_KEY, TASK_WORKFLOW_STATUS_KEYS, type TaskSortKey, type TaskWorkflowStatusKey } from '@sara/contracts'

import {
  Avatar,
  Checkbox,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableGroup,
  TableHead,
  TableHeader,
  TableRow,
} from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'

import { assigneeAvatarSrc, type TaskCardView } from '../../model/read-model'
import { civilDayOf, dueDayOf, isClosedStatus, shortDayLabel } from '../timeline/civil-date'
import { taskBalanceView } from './balance-footer'
import type { TasksTableProps } from './contract'
import { TasksPagination } from './TasksPagination'
import styles from './TasksTable.module.css'

function isStatusKey(status: string): status is keyof typeof STATUS_TRANSLATION_KEY {
  return Object.prototype.hasOwnProperty.call(STATUS_TRANSLATION_KEY, status)
}

/**
 * The columns, in the order they are drawn.
 *
 * `sortKey` is the machine key a header writes, or null for a column the read model cannot order
 * by. Every member of `TASK_TABLE_SORTABLE_KEYS` appears exactly once; a test asserts it, because
 * a sortable key with no header is a sort the reader cannot reach and a header with a key nobody
 * offers is a request the backend rejects.
 */
export const TASK_TABLE_COLUMNS = [
  { key: 'select', sortKey: null },
  { key: 'title', sortKey: 'title' },
  { key: 'assignee', sortKey: null },
  { key: 'due_date', sortKey: 'due_date' },
  { key: 'priority', sortKey: 'priority' },
  { key: 'status', sortKey: 'status' },
  { key: 'milestone', sortKey: null },
  { key: 'progress', sortKey: null },
  { key: 'updated_at', sortKey: 'updated_at' },
] as const satisfies readonly { key: string; sortKey: TaskSortKey | null }[]

/** The truthful colspan for the empty body. */
export const TASK_TABLE_COLUMN_COUNT = TASK_TABLE_COLUMNS.length

/** Status groups in workflow order; inside a group the server's order is kept. */
function groupByStatus(items: readonly TaskCardView[]) {
  const groups = new Map<TaskWorkflowStatusKey, TaskCardView[]>()
  for (const item of items) groups.set(item.status, [...(groups.get(item.status) ?? []), item])
  return TASK_WORKFLOW_STATUS_KEYS.flatMap((status) => {
    const rows = groups.get(status)
    return rows ? [{ status, rows }] : []
  })
}

/** The v7 group line's 8px status dot, handed to `TableGroup` as its marker. */
function StatusMarker({ status }: { status: TaskWorkflowStatusKey }) {
  return <span aria-hidden="true" className={styles.groupDot} data-status={status} />
}

export function TasksTable({
  showTestData = false,
  items: allItems,
  sort,
  direction,
  onSortChange,
  onDirectionChange,
  activeTaskId,
  onOpenTask,
  selectedIds,
  onToggleSelected,
  onToggleLoadedPage,
  wholePageSelected,
  pageSelectionPartial,
  pageInfo,
  onPageChange,
  stale = false,
}: TasksTableProps) {
  const t = useTranslations('tasks')
  const root = useTranslations()
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const [closedGroups, setClosedGroups] = useState<ReadonlySet<TaskWorkflowStatusKey>>(() => new Set())

  const items = showTestData ? allItems : allItems.filter((item) => !item.isTest)
  const balance = taskBalanceView(items, pageInfo)
  const groups = groupByStatus(items)
  const today = civilDayOf(Date.now())

  /* The second click on the column already sorted reverses it, but only when the surface gave us
     a way to say so. Without `onDirectionChange` the header re-sorts by its own key and the
     direction stays where the query put it, which is honest if less useful. */
  const handleSort = (sortKey: TaskSortKey) => {
    if (sortKey === sort && onDirectionChange) {
      onDirectionChange(direction === 'asc' ? 'desc' : 'asc')
      return
    }
    onSortChange(sortKey)
  }

  const toggleGroup = (status: TaskWorkflowStatusKey) =>
    setClosedGroups((current) => {
      const next = new Set(current)
      if (next.has(status)) next.delete(status)
      else next.add(status)
      return next
    })

  const dayWord = (day: number) => {
    if (day === today) return t('table.day.today')
    if (day === today + 1) return t('table.day.tomorrow')
    if (day === today - 1) return t('table.day.yesterday')
    return shortDayLabel(locale, day)
  }

  const changedLabel = (updatedAt: string) => {
    const day = dueDayOf(updatedAt)
    if (day === null) return null
    const ago = today - day
    if (ago <= 0) return t('table.day.today')
    if (ago === 1) return t('table.day.yesterday')
    if (ago < 30) return t('table.day.daysAgo', { count: ago })
    return shortDayLabel(locale, day)
  }

  const statusLabel = (status: string) =>
    isStatusKey(status) ? root(STATUS_TRANSLATION_KEY[status]) : status

  const renderRow = (item: TaskCardView) => {
    const due = dueDayOf(item.dueDate)
    const closed = isClosedStatus(item.status)
    const changed = changedLabel(item.updatedAt)
    return (
      <TableRow
        interactive
        key={item.id}
        onClick={() => onOpenTask(item.id)}
        selected={activeTaskId === item.id}
      >
        <TableCell onClick={(event) => event.stopPropagation()}>
          <span className={styles.select}>
            <Checkbox
              aria-label={t('table.selectRow', { title: item.title })}
              checked={selectedIds.indexOf(item.id) >= 0}
              onCheckedChange={() => onToggleSelected(item.id)}
              size="sm"
            />
          </span>
        </TableCell>

        <TableCell>
          <span className={styles.titleBox}>
            {item.displayId ? <span className={styles.displayId}>{item.displayId}</span> : null}
            <button
              aria-label={t('table.openTask', { title: item.title })}
              className={styles.titleButton}
              data-closed={closed || undefined}
              onClick={(event) => {
                event.stopPropagation()
                onOpenTask(item.id)
              }}
              type="button"
            >
              {item.title}
            </button>
            {item.isTest ? (
              <TestMarkerInfo label={t('testData.label')} reasons={[item.testMarkerReason]} />
            ) : null}
          </span>
        </TableCell>

        <TableCell>
          <span className={styles.assigneeSlot}>
            {item.assignee.present ? (
              <>
                <Avatar
                  decorative
                  name={item.assignee.label}
                  size="2xs"
                  src={assigneeAvatarSrc(item.assignee)}
                />
                <span className={styles.cellText}>{item.assignee.label}</span>
              </>
            ) : (
              <>
                <span aria-hidden="true" className={styles.noAssignee} />
                <span className={styles.cellText} data-empty>
                  {root(item.assignee.placeholderKey)}
                </span>
              </>
            )}
          </span>
        </TableCell>

        <TableCell>
          <span
            className={styles.dueSlot}
            data-closed={closed || undefined}
            data-due-tone={item.dueTone ?? undefined}
          >
            {due === null ? (
              /* A rule, not a word: there is no due date. */
              <span aria-hidden="true" className={styles.empty}>—</span>
            ) : (
              dayWord(due)
            )}
          </span>
        </TableCell>

        <TableCell>
          <span className={styles.priority} data-priority={item.priority}>
            {t(`priority.${item.priority}`)}
          </span>
        </TableCell>

        <TableCell>
          <span className={styles.status}>
            <span aria-hidden="true" className={styles.statusDot} data-status={item.status} />
            <span className={styles.statusLabel}>{statusLabel(item.status)}</span>
          </span>
        </TableCell>

        <TableCell>
          <span className={styles.milestoneSlot}>
            {item.milestoneLabel ? <span className={styles.cellText}>{item.milestoneLabel}</span> : null}
          </span>
        </TableCell>

        <TableCell>
          <span className={styles.stepsSlot}>
            {item.progress.total > 0 ? (
              <>
                {/* v7 draws "2/5"; the backend's own sentence is what a screen reader hears. */}
                <span aria-hidden="true">{`${item.progress.completed}/${item.progress.total}`}</span>
                <span className={styles.srOnly}>
                  {root(item.progress.labelKey, item.progress.labelParams)}
                </span>
              </>
            ) : (
              <span aria-hidden="true" className={styles.empty}>—</span>
            )}
          </span>
        </TableCell>

        <TableCell>
          <span className={styles.changedSlot}>{changed}</span>
        </TableCell>
      </TableRow>
    )
  }

  return (
    <div className={styles.pane} data-sara-tasks-pane="table">
      {/* The primitive's own container is the one scroller (sticky header, both axes); the page body
          never scrolls sideways. The column widths below give the table its minimum width. */}
      <section aria-label={t('table.scrollRegion')} className={styles.region} data-stale={stale || undefined}>
          <Table appearance="quiet" density="compact" grouped stickyHeader>
            <TableCaption visuallyHidden>
              {stale ? t('table.captionRefreshing') : t('table.caption', { total: pageInfo.total })}
            </TableCaption>

            <colgroup>
              <col className={styles.colSelect} />
              <col />
              <col className={styles.colAssignee} />
              <col className={styles.colDue} />
              <col className={styles.colPriority} />
              <col className={styles.colStatus} />
              <col className={styles.colMilestone} />
              <col className={styles.colSteps} />
              <col className={styles.colChanged} />
            </colgroup>

            <TableHeader>
              <TableRow>
                {TASK_TABLE_COLUMNS.map((column) => {
                  if (column.key === 'select') {
                    return (
                      <TableHead key={column.key}>
                        <span className={styles.select}>
                          <Checkbox
                            aria-label={t('table.selectPage')}
                            checked={
                              wholePageSelected ? true : pageSelectionPartial ? 'indeterminate' : false
                            }
                            onCheckedChange={() => onToggleLoadedPage()}
                            size="sm"
                          />
                        </span>
                      </TableHead>
                    )
                  }

                  const sortKey: TaskSortKey | null = column.sortKey
                  const sorted = sortKey !== null && sortKey === sort

                  return (
                    <TableHead
                      key={column.key}
                      onSort={sortKey === null ? undefined : () => handleSort(sortKey)}
                      sortDirection={
                        sortKey === null
                          ? undefined
                          : sorted
                            ? direction === 'asc'
                              ? 'ascending'
                              : 'descending'
                            : 'none'
                      }
                    >
                      {t(`table.columns.${column.key}`)}
                    </TableHead>
                  )
                })}
              </TableRow>
            </TableHeader>

            {groups.length === 0 ? (
              <TableBody
                emptyColumnCount={TASK_TABLE_COLUMN_COUNT}
                emptyState={{
                  state: 'empty',
                  title: t('states.empty'),
                  description: t('states.emptyDetail'),
                }}
              />
            ) : (
              groups.map((group) => (
                <TableGroup
                  columnCount={TASK_TABLE_COLUMN_COUNT}
                  count={group.rows.length}
                  key={group.status}
                  label={statusLabel(group.status)}
                  marker={<StatusMarker status={group.status} />}
                  onOpenChange={() => toggleGroup(group.status)}
                  open={!closedGroups.has(group.status)}
                >
                  {group.rows.map(renderRow)}
                </TableGroup>
              ))
            )}
          </Table>
      </section>

      <div className={styles.footer}>
        {stale ? (
          <p className={styles.refreshing} role="status">
            {t('table.refreshing')}
          </p>
        ) : (
          <p className={styles.balance}>
            <span className={styles.balanceSegment}>
              {t('table.balance.total', { count: balance.total })}
            </span>
            {balance.withAgent === null ? null : (
              <span className={styles.balanceSegment}>
                {t('table.balance.withAgent', { count: balance.withAgent })}
              </span>
            )}
          </p>
        )}

        <TasksPagination onPageChange={onPageChange} pageInfo={pageInfo} stale={stale} />
      </div>
    </div>
  )
}
